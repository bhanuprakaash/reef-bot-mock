import { execFile, execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { createSdkMcpServer, query, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import * as cards from "./approvals.ts";
import { cursorParam, fail, paged, text } from "./tools.ts";

const root = path.join(import.meta.dirname, "..");
const maxRunning = 3;

// coding.json, one file for every bot: { "repos": ["/abs/path"], "model": "sonnet", "verifierModel": "opus" }.
type Coding = { repos: string[]; model: string; verifierModel?: string };
const codingFile = () => process.env.CODING ?? path.join(root, "coding.json");
const loadCoding = (): Coding | undefined => (fs.existsSync(codingFile()) ? JSON.parse(fs.readFileSync(codingFile(), "utf8")) : undefined);
const notSetUp = `Coding isn't set up: there is no coding.json (${codingFile()}) listing the repos a job may use and its model.`;
const real = (p: string) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};

const briefShape = {
  goal: z.string().describe("what the job must achieve, written so it needs no other context"),
  repo: z.string().describe("absolute path of the repository; only repos the owner listed in coding.json are allowed"),
  ref: z.string().optional().describe("branch, tag or commit to start from; default the repo's current HEAD"),
  paths_forbidden: z.array(z.string()).optional().describe("paths the job must not change"),
  done_when: z.array(z.string()).optional().describe("acceptance lines: what must be true when it is done"),
  check: z.array(z.string()).optional().describe("commands that prove it, e.g. npm test"),
  limits: z.object({ minutes: z.number().optional(), usd: z.number().optional() }).optional().describe("stop the job after this many minutes or dollars"),
};
export type Brief = z.infer<z.ZodObject<typeof briefShape>>;

export type Job = {
  id: string; start_key: string; brief: string; repo: string; state: string; session_id: string | null; worktree: string; branch: string; base: string;
  run_no: number; usd: number; last_activity: string | null; report: string | null; error: string | null; verdict: string | null; checks: string | null; verifier: string | null; remote_url: string | null; created_at: number; updated_at: number; last_event_at: number;
};

const reportRule =
  "Commit your work on the current branch; never push (the owner pushes after review). End your final message with a report under exactly these headings: ## Status (one of: success, partial, blocked), ## What I did, ## Verification, ## Notes. If you need the owner's answer to go on, set Status to blocked and put the question under Notes.";
const restarted = `The server restarted while you were working. Continue where you left off. ${reportRule}`;

const execAsync = promisify(execFile);
const sh = async (cmd: string, args: string[]) => {
  try {
    return (await execAsync(cmd, args, { encoding: "utf8", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }, timeout: 120_000 })).stdout;
  } catch (e: any) {
    throw new Error(String(e.stderr || e.message).trim());
  }
};
const githubRepo = (url: string) => url.match(/^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([^/]+\/[^/]+?)(?:\.git)?\/?$/)?.[1];
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "pipe"] });
const gitError = (e: any) => String(e.stderr || e.message).trim();
const short = (s: unknown, n: number) => String(s).replace(/\s+/g, " ").slice(0, n);
const age = (ms: number) => (ms < 60_000 ? `${Math.round(ms / 1000)}s` : ms < 3_600_000 ? `${Math.round(ms / 60_000)}m` : ms < 172_800_000 ? `${Math.round(ms / 3_600_000)}h` : `${Math.round(ms / 86_400_000)}d`);

type Run = { ac: AbortController; reason?: "stopped" | "stuck" | "limited" };

export type JobEnd = { id: string; state: string; run_no: number };

// onEnd hears every end except the owner's own stop: done, failed, stuck, limited, needs_input.
export function openJobs(dataDir: string, onEnd: (end: JobEnd) => void) {
  const db = new DatabaseSync(path.join(dataDir, "jobs.db"));
  db.exec(`
    PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY, start_key TEXT UNIQUE NOT NULL, brief TEXT NOT NULL, repo TEXT NOT NULL, state TEXT NOT NULL, session_id TEXT,
      worktree TEXT NOT NULL, branch TEXT NOT NULL, base TEXT NOT NULL, run_no INTEGER NOT NULL DEFAULT 1, usd REAL NOT NULL DEFAULT 0,
      last_activity TEXT, report TEXT, error TEXT, verdict TEXT, checks TEXT, verifier TEXT, remote_url TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, last_event_at INTEGER NOT NULL
    );
  `);
  if (!(db.prepare("PRAGMA table_info(jobs)").all() as { name: string }[]).some((c) => c.name === "remote_url")) db.exec("ALTER TABLE jobs ADD COLUMN remote_url TEXT");
  fs.mkdirSync(path.join(dataDir, "jobs"), { recursive: true });
  const logFile = (id: string) => path.join(dataDir, "jobs", `${id}.log`);
  const get = (id: string) => db.prepare("SELECT * FROM jobs WHERE id = ?").get(id) as Job | undefined;
  const running = () => (db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE state = 'running'").get() as { n: number }).n;
  const update = (id: string, cols: Record<string, unknown>) =>
    db.prepare(`UPDATE jobs SET ${Object.keys(cols).map((k) => `${k} = ?`).join(", ")}, updated_at = ? WHERE id = ?`).run(...(Object.values(cols) as any[]), Date.now(), id);
  const log = (id: string, line: string) => fs.appendFileSync(logFile(id), `${new Date().toISOString().slice(11, 19)} ${line}\n`);
  const aborts = new Map<string, Run>();
  const cardStore = { dir: path.join(dataDir, "approvals") };

  const prompt = (j: Job) => {
    const b: Brief = JSON.parse(j.brief);
    const list = (title: string, items?: string[]) => (items?.length ? `${title}\n${items.map((i) => `- ${i}`).join("\n")}` : "");
    return [
      `Goal: ${b.goal}`,
      `You work in a git worktree of ${j.repo} on branch ${j.branch}, started from ${b.ref ?? "HEAD"} (${j.base.slice(0, 12)}).`,
      list("Do not change these paths:", b.paths_forbidden),
      list("Done when:", b.done_when),
      list("Check your work with:", b.check),
      b.limits ? `Limits: ${[b.limits.minutes && `${b.limits.minutes} minutes`, b.limits.usd && `$${b.limits.usd}`].filter(Boolean).join(", ")}.` : "",
      reportRule,
    ].filter(Boolean).join("\n\n");
  };

  // Queued jobs start, oldest first, while fewer than maxRunning run.
  function pump() {
    for (const j of db.prepare("SELECT * FROM jobs WHERE state = 'queued' ORDER BY created_at, rowid LIMIT ?").all(Math.max(0, maxRunning - running())) as Job[]) launch(j, prompt(j));
  }

  const noReport = (id: string, why: string, ms: number) => `No report from the job (${why}). Last activity: ${get(id)!.last_activity ?? "none"}. This run took ${age(ms)}.`;

  // The job's session and the verifier's: the same sandbox, settings and permission callback.
  const sessionOptions = (cwd: string, model: string, abortController: AbortController) => {
    const H = os.homedir();
    return {
      cwd,
      model,
      abortController,
      settingSources: ["user", "project", "local"] as ("user" | "project" | "local")[],
      permissionMode: "acceptEdits" as const,
      env: { PATH: process.env.PATH, HOME: H, USER: process.env.USER, npm_config_cache: `/tmp/claude-${process.getuid!()}/npm-cache` },
      sandbox: {
        enabled: true,
        failIfUnavailable: true,
        allowUnsandboxedCommands: false,
        autoAllowBashIfSandboxed: true,
        network: { deniedDomains: ["github.com", "*.github.com", "api.github.com", "*.githubusercontent.com", "ghcr.io"] },
        credentials: {
          files: [`${H}/.ssh`, `${H}/.config/gh`, `${H}/.git-credentials`].map((p) => ({ path: p, mode: "deny" as const })),
          envVars: ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_PERSONAL_ACCESS_TOKEN"].map((name) => ({ name, mode: "deny" as const })),
        },
      },
      settings: {
        disableAllHooks: true,
        autoMemoryEnabled: false,
        disableClaudeAiConnectors: true,
        enabledPlugins: { "slack@anthropic-plugin-directory": false, "github@synced": false },
      },
      // Only the owner's allowlisted host: the keychain's GitHub token is readable inside the sandbox.
      canUseTool: async (name: string, input: Record<string, unknown>) =>
        name === "Skill" || (name === "SandboxNetworkAccess" && input.host === "registry.npmjs.org")
          ? { behavior: "allow" as const, updatedInput: input }
          : { behavior: "deny" as const, message: "Not allowed in a coding job." },
    };
  };

  // Our git never runs inside a job's worktree or checkout: the job can point its .git (or its gitdir's commondir) at a
  // config of its own, and core.fsmonitor would then run its command outside the sandbox. Only the owner repo and refs.
  // The files the job committed since its base that sit in or under a forbidden path; uncommitted ones are never pushed.
  function touched(j: Job, forbidden: string[] = []) {
    if (!forbidden.length) return [];
    const files = git(j.repo, "diff", "--name-only", "--no-renames", "-z", `${j.base}...refs/heads/${j.branch}`).split("\0");
    const entries = forbidden.map((e) => e.replace(/^\.\//, "").replace(/\/+$/, ""));
    return [...new Set(files)].filter((f) => f && entries.some((e) => f === e || f.startsWith(`${e}/`) || path.matchesGlob(f, e)));
  }

  // A fresh session on verifierModel in its own detached checkout of the job's commit. Our code reads each check's exit
  // code from the Bash results; the verifier's words give only the verdict. Never throws: what it can't do is blocked.
  async function verify(j: Job, brief: Brief, coding: Coding, run: Run, beat: () => void) {
    const checks: Record<string, number | null> = Object.fromEntries((brief.check ?? []).map((c) => [c.trim(), null]));
    let verdict = "blocked";
    let summary: string;
    let usd = 0;
    let sha: string | undefined;
    if (!coding.verifierModel || coding.verifierModel === coding.model)
      return { verdict, checks, usd, summary: `Not verified: verifierModel in coding.json is ${coding.verifierModel ? `the same as model (${coding.model})` : "missing"}; the verifier must run on a different model.` };
    const dir = path.join(dataDir, "verify", `${j.id}-${j.run_no}`);
    try {
      sha = git(j.repo, "rev-parse", `refs/heads/${j.branch}`).trim();
      fs.rmSync(dir, { recursive: true, force: true });
      git(j.repo, "worktree", "prune");
      git(j.repo, "worktree", "add", "--detach", dir, sha);
      update(j.id, { last_activity: "verifying" });
      const list = (title: string, items?: string[]) => (items?.length ? `${title}\n${items.map((i) => `- ${i}`).join("\n")}` : "");
      const q = query({
        prompt: [
          `You verify another agent's work on this goal: ${brief.goal}`,
          `You are in a checkout of its commit ${sha.slice(0, 12)}. Never edit a file and never commit.`,
          list("First run every one of these commands exactly as written, each in its own Bash call, before anything else:", brief.check),
          list("Then check that each of these lines is true:", brief.done_when),
          "End your final message with ## Verdict, then on its own line pass, fail or blocked (blocked when you couldn't run or see what you needed), then what you ran and saw.",
        ].filter(Boolean).join("\n\n"),
        options: { ...sessionOptions(dir, coding.verifierModel, run.ac), title: `verify ${j.id}`, disallowedTools: ["Edit", "Write", "NotebookEdit"] },
      });
      const commands = new Map<string, string>();
      let result: any;
      for await (const m of q as AsyncIterable<any>) {
        beat();
        if (m.type === "assistant")
          for (const b of m.message.content)
            if (b.type === "tool_use") {
              log(j.id, `verifier ${b.name} ${short(b.input.command ?? b.input.file_path ?? b.input.pattern ?? b.input.path ?? JSON.stringify(b.input), 100)}`);
              if (b.name === "Bash" && !b.input.run_in_background) commands.set(b.id, String(b.input.command).trim());
            }
        if (m.type === "user" && Array.isArray(m.message.content))
          for (const b of m.message.content)
            if (b.type === "tool_result") {
              const out = typeof b.content === "string" ? b.content : (b.content ?? []).map((c: any) => c.text ?? "").join("");
              log(j.id, `  verifier -> ${short(out, 200)}`);
              const cmd = commands.get(b.tool_use_id);
              if (cmd !== undefined && cmd in checks) {
                // A result that isn't an exit code (timeout, denial) leaves the check not run; a non-zero run always counts.
                const code = b.is_error ? (out.match(/^Exit code (\d+)/)?.[1] ?? null) : 0;
                const before = checks[cmd];
                checks[cmd] = before === null || before === 0 ? (code === null ? before : Number(code)) : before;
              }
            }
        if (m.type === "result") {
          result = m;
          usd = m.total_cost_usd;
        }
      }
      const out = result?.subtype === "success" && !result.is_error ? String(result.result) : "";
      const at = out.search(/^## Verdict/m);
      const word = out.slice(at).match(/^## Verdict\W*(\w+)/)?.[1]?.toLowerCase();
      if (word === "pass" || word === "fail" || word === "blocked") verdict = word;
      summary = at >= 0 ? out.slice(at).trim() : `The verifier ended without a verdict (${result ? String(result.result || result.subtype) : "no result"}).`;
      const unrun = Object.keys(checks).filter((c) => checks[c] === null);
      if (unrun.length) {
        verdict = "blocked";
        summary += `\nCheck never ran: ${unrun.join("; ")}`;
      } else if (verdict === "pass" && Object.values(checks).some((c) => c !== 0)) verdict = "fail";
      if (git(j.repo, "rev-parse", `refs/heads/${j.branch}`).trim() !== sha) {
        verdict = "blocked";
        summary += "\nThe job's branch moved during verification.";
      }
    } catch (err: any) {
      verdict = "blocked";
      summary = `The verifier could not run: ${gitError(err)}`;
    } finally {
      try {
        git(j.repo, "worktree", "remove", "--force", dir);
      } catch {
        fs.rmSync(dir, { recursive: true, force: true });
        git(j.repo, "worktree", "prune");
      }
    }
    return { verdict, checks, summary, usd, sha };
  }

  function launch(j: Job, words: string, resume?: string) {
    update(j.id, { state: "running", error: null, last_event_at: Date.now() });
    const run: Run = { ac: new AbortController() };
    const started = Date.now();
    aborts.set(j.id, run);
    runJob(j, words, resume, run)
      .catch((err) => {
        const error = String(err?.message ?? err);
        update(j.id, { state: "failed", error, report: noReport(j.id, error, Date.now() - started) });
        onEnd({ id: j.id, state: "failed", run_no: get(j.id)!.run_no });
      })
      .finally(() => {
        aborts.delete(j.id);
        pump();
      });
  }

  async function runJob(j: Job, words: string, resume: string | undefined, run: Run) {
    const coding = loadCoding();
    if (!coding) throw new Error(notSetUp);
    const brief: Brief = JSON.parse(j.brief);
    const started = Date.now();
    const stuckMs = Number(process.env.STUCK_MIN ?? 15) * 60_000;
    let last = started;
    let result: any;
    let limited = false;
    let thrown: string | undefined;
    const watch = setInterval(() => {
      const reason = Date.now() - last > stuckMs ? "stuck" : brief.limits?.minutes && Date.now() - started > brief.limits.minutes * 60_000 ? "limited" : undefined;
      if (reason && !run.reason) {
        run.reason = reason;
        run.ac.abort();
      }
    }, 1000);
    try {
      const q = query({
        prompt: words,
        options: {
          ...sessionOptions(j.worktree, coding.model, run.ac),
          resume,
          title: `job ${j.id}`,
          ...(brief.limits?.usd ? { maxBudgetUsd: brief.limits.usd } : {}),
        },
      });
      for await (const m of q as AsyncIterable<any>) {
        last = Date.now();
        db.prepare("UPDATE jobs SET last_event_at = ? WHERE id = ?").run(last, j.id);
        if (m.type === "system" && m.subtype === "init") {
          update(j.id, { session_id: m.session_id });
          log(j.id, `init model=${m.model} tools=${m.tools.join(",")} mcp_servers=${m.mcp_servers.map((s: any) => s.name).join(",")}`);
        }
        if (m.type === "rate_limit_event" && m.rate_limit_info.status === "rejected") limited = true;
        if (m.type === "assistant") {
          if (m.error === "rate_limit") limited = true;
          for (const b of m.message.content)
            if (b.type === "tool_use") {
              const line = `${b.name} ${short(b.input.command ?? b.input.file_path ?? b.input.pattern ?? b.input.path ?? JSON.stringify(b.input), 100)}`;
              update(j.id, { last_activity: line });
              log(j.id, line);
            }
        }
        if (m.type === "user" && Array.isArray(m.message.content))
          for (const b of m.message.content)
            if (b.type === "tool_result") log(j.id, `  -> ${short(typeof b.content === "string" ? b.content : (b.content ?? []).map((c: any) => c.text ?? "").join(""), 200)}`);
        if (m.type === "result") {
          result = m;
          update(j.id, { usd: m.total_cost_usd });
        }
      }
    } catch (err: any) {
      thrown = String(err?.message ?? err);
    }

    const ok = result?.subtype === "success" && !result.is_error;
    const now = get(j.id)!;
    const none = (why: string) => noReport(j.id, why, Date.now() - started);
    const body = ok ? String(result.result) : "";
    const at = body.search(/^## Status/m);
    const status = body.slice(at).match(/^## Status\s+(\w+)/)?.[1]?.toLowerCase();
    let forbidden: string[] = [];
    let verified: Awaited<ReturnType<typeof verify>> | undefined;
    try {
      // Done is our code's call: only a success report is checked, and the watch keeps running meanwhile.
      if (ok && status === "success") {
        forbidden = touched(j, brief.paths_forbidden);
        if (!forbidden.length) verified = await verify(j, brief, coding, run, () => (last = Date.now()));
      }
    } finally {
      clearInterval(watch);
    }
    let state: string;
    let error: string | null = null;
    let report: string;
    if (run.reason) {
      state = run.reason;
      report = none(run.reason === "stuck" ? `no message for ${age(stuckMs)}, so it was stopped` : run.reason === "limited" ? `its ${brief.limits!.minutes} minute limit passed` : "the owner stopped it");
    } else if (result?.subtype === "error_max_budget_usd" || (limited && !ok)) {
      state = "limited";
      report = none(result?.subtype === "error_max_budget_usd" ? "its cost limit was reached" : "the rate limit was reached");
    } else if (!ok) {
      state = "failed";
      error = result ? String(result.result || result.errors?.join("; ") || result.subtype) : thrown ?? "the session ended without a result";
      report = none(error);
    } else {
      state = at < 0 ? "failed" : status === "success" ? "done" : status === "blocked" ? "needs_input" : "failed";
      if (at < 0) error = "no report";
      report = at < 0 ? none("it ended without the report headings") : body.slice(at).trim();
      if (forbidden.length) {
        state = "failed";
        error = `changed forbidden paths: ${forbidden.join(", ")}`;
      } else if (verified && verified.verdict !== "pass") {
        state = "failed";
        const bad = Object.entries(verified.checks).filter(([, c]) => c !== 0).map(([cmd, c]) => `check "${cmd}" ${c === null ? "never ran" : `exited ${c}`}`);
        error = [...bad, `verifier verdict ${verified.verdict}`].join("; ");
      }
    }
    const kept = run.reason ? undefined : verified;
    update(j.id, {
      state, error, report, usd: now.usd + (verified?.usd ?? 0),
      verdict: kept?.verdict ?? null, checks: kept ? JSON.stringify(kept.checks) : null, verifier: kept?.summary ?? null,
    });
    if (state === "done" && kept?.sha && get(j.id)!.remote_url)
      cards.proposePush(cardStore, `push-${j.id}-${now.run_no}`, { job: j.id, branch: j.branch, sha: kept.sha, verdict: kept.verdict, text: brief.goal });
    if (state !== "stopped") onEnd({ id: j.id, state, run_no: now.run_no });
  }

  // Coding is set up, and the run holds a message from the owner (what lets a job start or continue).
  function refuse(owner: number[], act: string) {
    if (!loadCoding()) return fail(notSetUp);
    if (!owner.length) return fail(`Can't ${act}: this run has no message from the owner. Propose it in your message; if the owner says yes, that message starts the next run and you can do it then.`);
  }

  // Why a start can't go, whether it runs now or is only a card the owner hasn't answered.
  function check(owner: number[], brief: Brief) {
    const refused = refuse(owner, "start a job");
    if (refused) return refused;
    const { repos } = loadCoding()!;
    if (!repos.some((r) => real(r) === real(brief.repo))) return fail(`${brief.repo} isn't one of the repos in coding.json: ${repos.join(", ")}. Tell the owner; don't use another repo.`);
  }

  return {
    check,
    // Jobs left running by a server that died become interrupted, then each resumes its session.
    recover() {
      db.prepare("UPDATE jobs SET state = 'interrupted', updated_at = ? WHERE state = 'running'").run(Date.now());
      for (const j of db.prepare("SELECT * FROM jobs WHERE state = 'interrupted'").all() as Job[]) {
        log(j.id, `server restarted: interrupted${j.session_id ? `, resuming session ${j.session_id}` : ", no session to resume, starting again"}`);
        launch(j, j.session_id ? restarted : prompt(j), j.session_id ?? undefined);
      }
      pump();
    },

    start(owner: number[], brief: Brief) {
      const refused = check(owner, brief);
      if (refused) return refused;
      const repo = real(brief.repo);
      const key = crypto.createHash("sha1").update(`${[...owner].sort((a, b) => a - b).join(",")}\n${repo}`).digest("hex");
      const old = db.prepare("SELECT * FROM jobs WHERE start_key = ?").get(key) as Job | undefined;
      if (old) return text(`Job ${old.id} was already started from this message (${old.state}); no new job.`);
      const ref = brief.ref ?? "HEAD";
      let base: string;
      try {
        if (ref.startsWith("-")) throw new Error("not a ref");
        base = git(repo, "rev-parse", "--verify", `${ref}^{commit}`).trim();
      } catch (e) {
        return fail(`can't use ref ${ref} in ${repo}: ${gitError(e)}`);
      }
      const id = `j${crypto.randomBytes(3).toString("hex")}`;
      const worktree = path.join(dataDir, "worktrees", id);
      try {
        git(repo, "worktree", "add", "-b", `reef/${id}`, worktree, base);
      } catch (e) {
        return fail(`can't make a worktree in ${repo}: ${gitError(e)}`);
      }
      const now = Date.now();
      // Taken now, before the job runs: the click pushes to this address, whatever the job's git config says by then.
      let remote: string | null = null;
      try {
        remote = git(repo, "remote", "get-url", "--push", "origin").trim() || null;
      } catch {}
      db.prepare("INSERT INTO jobs (id, start_key, brief, repo, state, worktree, branch, base, remote_url, created_at, updated_at, last_event_at) VALUES (?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?)").run(
        id, key, JSON.stringify({ ...brief, repo }), repo, worktree, `reef/${id}`, base, remote, now, now, now,
      );
      pump();
      return text(`Job ${id} is ${get(id)!.state}${get(id)!.state === "queued" ? ` (${maxRunning} jobs are already running; it starts when one ends)` : ""}. It works in its own branch ${`reef/${id}`} and never pushes. Read its progress with jobs.`);
    },

    followUp(owner: number[], id: string, words: string) {
      const refused = refuse(owner, "send this to the job");
      if (refused) return refused;
      const j = get(id);
      if (!j) return fail(`no job ${id}`);
      if (j.state === "running" || aborts.has(id)) return fail(`Job ${id} is running. Wait for it to end, or stop it first.`);
      if (j.state === "queued") return fail(`Job ${id} hasn't started yet (queued).`);
      if (!j.session_id) return fail(`Job ${id} has no session to continue.`);
      if (running() >= maxRunning) return fail(`${maxRunning} jobs are already running; try again when one ends.`);
      update(id, { run_no: j.run_no + 1 });
      cards.voidPush(cardStore, id);
      launch(j, `${words}\n\n${reportRule}`, j.session_id);
      return text(`Job ${id} is running again (run ${j.run_no + 1}) with your message.`);
    },

    stop(id: string) {
      const j = get(id);
      if (!j) return fail(`no job ${id}`);
      if (j.state !== "running" && j.state !== "queued") return text(`Job ${id} is ${j.state}; nothing to stop.`);
      update(id, { state: "stopped" });
      const run = aborts.get(id);
      if (run) {
        run.reason = "stopped";
        run.ac.abort();
      }
      return text(`Job ${id} is stopped.`);
    },

    list() {
      const rows = db.prepare("SELECT * FROM jobs ORDER BY created_at, rowid").all() as Job[];
      return text(rows.length ? rows.map((j) => `- ${j.id} ${j.state}: ${short(JSON.parse(j.brief).goal, 80)} (${age(Date.now() - j.created_at)} ago)`).join("\n") : "no jobs");
    },

    // What the owner's click on a push card runs. Nothing is looked up again here: the commit and the address were
    // fixed when the job's verifier ran and when it started, so the job's later writes to git can't change them.
    push: {
      stale(card: cards.Card) {
        const j = get(card.job!);
        if (!j || j.state !== "done") return `the job is ${j?.state ?? "gone"}, not done`;
        let tip = "";
        try {
          tip = git(j.repo, "rev-parse", "--verify", `refs/heads/${j.branch}`).trim();
        } catch {}
        if (tip !== card.sha) return `${j.branch} moved after the verifier checked ${card.sha!.slice(0, 12)}`;
      },
      async run(card: cards.Card) {
        const j = get(card.job!)!;
        const url = j.remote_url!;
        await sh("git", ["-C", j.repo, "-c", "core.hooksPath=/dev/null", "push", url, `${card.sha}:refs/heads/${j.branch}`]);
        const slug = githubRepo(url);
        if (!slug) return "pushed, no PR (the remote isn't GitHub)";
        try {
          const b: Brief = JSON.parse(j.brief);
          const heads = b.ref ? await sh("git", ["-C", j.repo, "ls-remote", "--heads", url, `refs/heads/${b.ref}`]) : "";
          const base = b.ref && heads.includes(`\trefs/heads/${b.ref}\n`) ? b.ref : (await sh("git", ["-C", j.repo, "ls-remote", "--symref", url, "HEAD"])).match(/^ref: refs\/heads\/(\S+)\tHEAD$/m)![1];
          const checks = Object.entries(JSON.parse(j.checks ?? "{}")).map(([cmd, c]) => `- ${cmd}: ${c === null ? "never ran" : `exit ${c}`}`);
          const body = [`Goal: ${b.goal}`, `Verifier verdict: ${card.verdict}`, checks.length ? `Checks:\n${checks.join("\n")}` : ""].filter(Boolean).join("\n\n");
          const pr = (await sh("gh", ["pr", "create", "--repo", slug, `--head=${j.branch}`, `--base=${base}`, `--title=${short(b.goal, 70)}`, `--body=${body}`])).trim();
          return `pushed, PR ${pr}`;
        } catch (e: any) {
          return `pushed, PR not opened: ${e.message}`;
        }
      },
    },

    repos: () => loadCoding()?.repos ?? [],

    show(id: string, part?: "diff" | "log", cursor?: string) {
      const j = get(id);
      if (!j) return fail(`no job ${id}`);
      if (part === "log") return fs.existsSync(logFile(id)) ? paged(fs.readFileSync(logFile(id), "utf8"), cursor) : text("the job has no log yet");
      if (part === "diff")
        try {
          return paged(git(j.repo, "diff", `${j.base}...refs/heads/${j.branch}`) || "no committed changes yet", cursor);
        } catch (e) {
          return fail(`can't read the diff: ${gitError(e)}`);
        }
      return text(describe(j, cards.list(cardStore).filter((c) => c.kind === "push" && c.job === id).at(-1)));
    },
  };
}
export type Jobs = ReturnType<typeof openJobs>;

// What jobs shows for one job; test/run.ts shows its scripted jobs with it too.
export function describe(j: Job, push?: cards.Card) {
  const ago = (ms: number) => `${age(Date.now() - ms)} ago`;
  return [
    `${j.id}: ${j.state} (run ${j.run_no})`,
    `goal: ${JSON.parse(j.brief).goal}`,
    `branch ${j.branch} in ${j.repo}, from ${j.base.slice(0, 12)}`,
    `created ${ago(j.created_at)}; last event ${ago(j.last_event_at)}; updated ${ago(j.updated_at)}; cost $${j.usd.toFixed(4)}`,
    `last activity: ${j.last_activity ?? "none yet"}`,
    j.error ? `error: ${j.error}` : "",
    j.report ? `report:\n${j.report}` : "report: none yet",
    j.verdict ? `verdict: ${j.verdict}` : "",
    j.checks ? `checks:\n${Object.entries(JSON.parse(j.checks)).map(([cmd, c]) => `- ${cmd}: ${c === null ? "never ran" : `exit ${c}`}`).join("\n")}` : "",
    j.verifier ? `verifier:\n${j.verifier}` : "",
    push ? `push card: ${push.status}${push.status === "pending" ? " (the owner decides in the chat; you can't push)" : push.result ? `: ${push.result}` : ""}` : "",
    "Report to the owner only what this shows; don't claim more than the report and state say.",
  ].filter(Boolean).join("\n");
}


// The bot's coding tools. Built for every chat and timer run so the tool list never changes; ownerEvents are
// the ids of the owner's messages in this run (none in a timer run), which is what lets a job start.
export function jobsServer(jobs: Pick<Jobs, "start" | "show" | "list" | "followUp" | "stop" | "repos">, ownerEvents: number[]) {
  const repos = jobs.repos();
  return createSdkMcpServer({
    name: "jobs",
    alwaysLoad: true,
    tools: [
      tool(
        "start",
        "Hand a coding task to a coding agent that works in its own git branch and never pushes. You write the brief and never code yourself. It works only in a run that holds a message from the owner; in any other run, propose the job in your message and the owner's yes starts it next run. After you have read Slack or email in this run, it shows the owner a card and returns \"not started yet\": the job starts when they click Start, after your turn. Don't retry, and don't say it started. Otherwise it returns the job id at once; the job runs on in the background, for minutes or longer. Never put secrets in the brief.",
        { ...briefShape, repo: briefShape.repo.describe(`absolute path of the repository: ${repos.length ? `one of ${repos.join(", ")}` : "none is set up yet"} (the owner's coding.json); no other repo is allowed`) },
        async (brief) => jobs.start(ownerEvents, brief),
      ),
      tool(
        "jobs",
        "With no id: one line per coding job. With an id: its state, times, cost, last activity, report, the verifier's verdict and the state of its push card (our code makes it when the job is done; only the owner pushes). `part: \"diff\"` is what it committed, `part: \"log\"` its tool calls; both come in pages.",
        { id: z.string().optional(), part: z.enum(["diff", "log"]).optional(), cursor: cursorParam },
        async ({ id, part, cursor }) => (id ? jobs.show(id, part, cursor) : jobs.list()),
      ),
      tool(
        "follow_up",
        "Send the owner's words to a coding job that isn't running (e.g. the answer to the question it ended on): its session continues with them. Same rule as start: only in a run with a message from the owner.",
        { id: z.string(), text: z.string() },
        async ({ id, text: words }) => jobs.followUp(ownerEvents, id, words),
      ),
      tool("stop", "Stop a running or queued coding job when the owner asks. It does not wake you.", { id: z.string() }, async ({ id }) => jobs.stop(id)),
    ],
  });
}

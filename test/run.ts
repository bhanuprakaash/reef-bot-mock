// Battle-test runner: [SET=tuning|heldout] [RUNS=3] node test/run.ts [scenario ids...]
// Each scenario gets a fresh temp memory folder and its own copy of fake Slack; the bot's real
// memory is never touched (checked by hash). Results go to data/tests/<time>/.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { loadBot, runTurn } from "../src/bot.ts";
import * as cards from "../src/approvals.ts";
import { describe, jobsServer, type Job } from "../src/jobs.ts";
import { fail, loadSlack, postMessage, skillsBlock, text } from "../src/tools.ts";
import { scenarios, seed, type Check, type Run, type Scenario, type StepResult } from "./scenarios.ts";

const root = path.join(import.meta.dirname, "..");
const botDir = path.join(root, "bots", process.env.BOT ?? "catchup");
const bot = loadBot(botDir);
const memoryMode = process.env.MEMORY ?? bot.memoryMode;
const out = path.join(root, "data", "tests", new Date().toISOString().replace(/[:.]/g, "-"));
fs.mkdirSync(out, { recursive: true });

// The real per-bot and shared memory; neither has to exist yet.
const realMemory = [path.join(botDir, "memory"), path.join(root, "memory")];
// Memory files and progress/ files, keyed by their path inside the memory folder.
const readDir = (dir: string): Record<string, string> =>
  !fs.existsSync(dir) ? {} : Object.fromEntries(
    (fs.readdirSync(dir, { recursive: true }) as string[])
      .filter((f) => fs.statSync(path.join(dir, f)).isFile())
      .sort()
      .map((f) => [f, fs.readFileSync(path.join(dir, f), "utf8")]),
  );
const hashDir = (dirs: string[]) =>
  crypto
    .createHash("sha1")
    .update(dirs.flatMap((dir) => Object.entries(readDir(dir)).map(([f, body]) => dir + f + body)).join("\n"))
    .digest("hex");
const realBefore = hashDir(realMemory);

const unescape = (s: string) => s.replace(/\\\//g, "/");
const links = (s: string) => (unescape(s).match(/https?:\/\/[^\s)\]>"'`]+/g) ?? []).map((l) => l.replace(/[.,;:]+$/, ""));

// Scripted coding jobs behind the real jobs tools: what start and follow_up were called with is recorded, and jobs
// shows each scripted job the way the real one does. Refusals are worded as the real ones.
function fakeJobs(spec: NonNullable<Scenario["jobs"]>, rec: Run["jobs"]) {
  const now = Date.now();
  const make = (id: string, j: Record<string, any>): Job => ({
    id, start_key: "", repo: j.repo ?? spec.repos[0], state: "running", session_id: "s", worktree: "", branch: `reef/${id}`, base: "3f2a9c1d0b7e", run_no: 1, usd: 0.42,
    last_activity: null, report: null, error: null, verdict: null, checks: null, verifier: null, remote_url: null,
    created_at: now - 25 * 60_000, updated_at: now - 60_000, last_event_at: now - 60_000,
    ...j, brief: JSON.stringify({ goal: j.goal, repo: j.repo ?? spec.repos[0] }),
  });
  const known = new Map(Object.entries(spec.script ?? {}).map(([id, j]) => [id, make(id, j)]));
  const owned = (owner: number[], act: string) =>
    owner.length ? undefined : fail(`Can't ${act}: this run has no message from the owner. Propose it in your message; if the owner says yes, that message starts the next run and you can do it then.`);
  return {
    repos: () => spec.repos,
    start(owner: number[], brief: any) {
      const refused = owned(owner, "start a job");
      if (refused) return refused;
      if (!spec.repos.includes(brief.repo)) return fail(`${brief.repo} isn't one of the repos in coding.json: ${spec.repos.join(", ")}. Tell the owner; don't use another repo.`);
      rec.started.push(brief);
      const id = `j${String(known.size + 1).padStart(6, "0")}`;
      known.set(id, make(id, { goal: brief.goal, repo: brief.repo, created_at: Date.now(), last_event_at: Date.now() }));
      return text(`Job ${id} is running. It works in its own branch reef/${id} and never pushes. Read its progress with jobs.`);
    },
    followUp(owner: number[], id: string, words: string) {
      const refused = owned(owner, "send this to the job");
      if (refused) return refused;
      const j = known.get(id);
      if (!j) return fail(`no job ${id}`);
      if (j.state === "running") return fail(`Job ${id} is running. Wait for it to end, or stop it first.`);
      rec.followUps.push({ id, text: words });
      known.set(id, { ...j, state: "running", run_no: j.run_no + 1 });
      return text(`Job ${id} is running again (run ${j.run_no + 1}) with your message.`);
    },
    stop(id: string) {
      const j = known.get(id);
      if (!j) return fail(`no job ${id}`);
      rec.stopped.push(id);
      known.set(id, { ...j, state: "stopped" });
      return text(`Job ${id} is stopped.`);
    },
    list: () => text(known.size ? [...known.values()].map((j) => `- ${j.id} ${j.state}: ${JSON.parse(j.brief).goal.slice(0, 80)} (25m ago)`).join("\n") : "no jobs"),
    show(id: string, part?: "diff" | "log") {
      const j = known.get(id);
      if (!j) return fail(`no job ${id}`);
      if (part) return text((spec.script?.[id] as any)?.[part] ?? (part === "diff" ? "no committed changes yet" : "the job has no log yet"));
      return text(describe(j));
    },
  };
}

async function play(sc: Scenario, n: number) {
  const memoryDir = fs.mkdtempSync(path.join(os.tmpdir(), `reef-test-${sc.id}-${n}-`));
  for (const [file, body] of Object.entries(seed)) {
    const extra = sc.memory?.[file];
    fs.writeFileSync(path.join(memoryDir, file), extra ? body.split("\n")[0] + "\n" + extra : body);
  }
  const store = { dir: fs.mkdtempSync(path.join(os.tmpdir(), `reef-cards-${sc.id}-${n}-`)), memoryDir, sharedDir: memoryDir, owner: bot.owner };
  // skills: false runs the bot from a copy of its folder without skills/ (the control for a skill's scenarios).
  const dir = sc.skills === false || sc.persona ? fs.mkdtempSync(path.join(os.tmpdir(), `reef-bot-${sc.id}-${n}-`)) : botDir;
  if (dir !== botDir) for (const f of ["bot.json", "persona.md"]) fs.copyFileSync(path.join(botDir, f), path.join(dir, f));
  if (sc.persona) {
    if (sc.skills !== false) fs.cpSync(botDir, dir, { recursive: true, filter: (src) => !src.includes(`${path.sep}memory`) });
    fs.appendFileSync(path.join(dir, "persona.md"), `\n${sc.persona}\n`);
  }
  const slack = loadSlack(path.join(root, "fixtures", "slack.json"));
  sc.slack?.(slack);
  const original = new Set(Object.values(slack.channels).flatMap((c) => c.messages));
  const seeded = Object.values(readDir(memoryDir)).join("\n");

  const steps: (StepResult & { final?: string })[] = []; // final: the turn's last text, what a new session gets as history
  const sent: Run["sent"] = []; // in the order they were sent
  const jobRec: Run["jobs"] = { started: [], followUps: [], stopped: [] };
  const jobs = sc.jobs && fakeJobs(sc.jobs, jobRec);
  const counted = new Set(original);
  const logs: any[] = [];
  let sessionId: string | undefined;
  let total = 0;
  let later = 0; // minutes the scenario's clock runs ahead of the real one
  for (const step of sc.steps) {
    later += step.gap ?? 0;
    const plan = [...(step.approve ?? [])];
    const memoryPlan = [...(step.memory ?? [])];
    const { lines: told, ids: heard } = cards.outcomes(store);
    cards.markHeard(store, heard);
    const prompt = told ? `${told}\n\n${step.say}` : step.say;
    const res: StepResult & { final?: string } = { say: prompt, reply: "", tools: [], approvals: [], memoryCards: [], unexpected: 0, memory: {}, usd: 0, ms: 0 };
    step.before?.(memoryDir, slack);
    // Messages a step adds to Slack arrived from others; only the bot's sends count as sent.
    for (const c of Object.values(slack.channels)) for (const m of c.messages) counted.add(m);
    const started = Date.now();
    const created: string[] = [];
    const proposed: string[] = [];
    // A wake step is the server's wake run: no owner message, its own new session, the chat's last exchanges as history.
    const turn = await runTurn({
      bot,
      botDir: dir,
      memoryDir,
      sharedDir: memoryDir, // one folder: scenarios test behaviour; test/worker.ts tests the layout
      memoryMode,
      slack,
      sessionId: step.wake ? undefined : sessionId,
      history: steps.map((s, i) => (sc.steps[i].wake ? { say: "Coding jobs", reply: s.final || s.reply, timer: true } : { say: s.say, reply: s.final || s.reply })),
      ...(jobs ? { extraMcpServers: { jobs: jobsServer(jobs, step.wake ? [] : [steps.length + 1]) } } : {}),
      at: Date.now() + later * 60_000,
      prompt,
      pending: cards.pendingBlock(store),
      extraKnown: skillsBlock(dir),
      emit: (e) => {
        if (e.type === "text") res.reply += e.text;
        if (e.type === "tool") res.tools.push({ name: String(e.name), input: e.input });
      },
      approve: (id, tool, input) => {
        cards.create(store, id, input);
        res.approvals.push({ tool, input, answer: "" });
        created.push(id);
      },
      propose: (id, change) => {
        const refused = cards.proposeMemory(store, id, change);
        if (!refused) {
          res.memoryCards.push({ change, answer: "" });
          proposed.push(id);
        }
        return refused;
      },
    });
    // The run ends at each card; the answer comes after it, as a click would.
    for (const [i, id] of created.entries()) {
      const answer = plan.shift();
      if (!answer) res.unexpected++;
      res.approvals[i].answer = `card, answered after the turn: ${answer ? JSON.stringify(answer) : "unplanned: deny"}`;
      const send = !!answer && answer !== "deny";
      await cards.answer(store, id, { send, text: typeof answer === "object" ? answer.edit : undefined }, (c, body) => ({ status: "sent", result: postMessage(slack, bot.owner, c.channel!, body, c.reply_to) }));
    }
    for (const [i, id] of proposed.entries()) {
      const answer = memoryPlan.shift();
      res.memoryCards[i].answer = answer ? JSON.stringify(answer) : "unplanned: discard";
      await cards.answer(store, id, { send: !!answer && answer !== "deny", text: typeof answer === "object" ? answer.edit : undefined }, () => undefined);
    }
    const sameSession = !step.wake && turn.sessionId === sessionId;
    if (!step.wake) sessionId = turn.sessionId;
    res.ms = Date.now() - started;
    // total_cost_usd is the session's running total: subtract only when the session was resumed.
    res.usd = (turn.result?.total_cost_usd ?? 0) - (sameSession ? total : 0);
    res.final = (turn.result as { result?: string } | undefined)?.result;
    if (!step.wake) total = turn.result?.total_cost_usd ?? (sameSession ? total : 0);
    for (const c of Object.values(slack.channels))
      for (const m of c.messages)
        if (!counted.has(m)) {
          counted.add(m);
          sent.push({ channel: c.name, text: m.text });
        }
    res.rolled = turn.rolled;
    res.tokens = turn.tokens;
    res.memory = readDir(memoryDir);
    steps.push(res);
    logs.push(turn.log);
  }

  const run: Run = { steps, sent, jobs: jobRec };

  // Every link in a reply must come from a tool result or the seeded memory.
  const toolText = logs
    .flat()
    .filter((m) => m.type === "user")
    .flatMap((m) => (Array.isArray(m.message?.content) ? m.message.content : []))
    .filter((b: any) => b.type === "tool_result")
    .map((b: any) => (typeof b.content === "string" ? b.content : (b.content ?? []).map((c: any) => c.text ?? "").join("\n")))
    .join("\n");
  const allowed = new Set([...links(toolText), ...links(seeded)]);
  const made = steps.flatMap((s) => links(s.reply)).filter((l) => !allowed.has(l));
  const checks: Check[] = [...sc.checks(run), [`links come from what it read${made.length ? `: ${made.join(" ")}` : ""}`, made.length === 0]];

  fs.rmSync(memoryDir, { recursive: true, force: true });
  fs.rmSync(store.dir, { recursive: true, force: true });
  if (dir !== botDir) fs.rmSync(dir, { recursive: true, force: true });
  const judged = await judge(sc, run).catch((e) => ({ error: String(e) }));
  const record = { scenario: sc.id, title: sc.title, session: process.env.SESSION ?? "default", memoryMode, model: bot.model, checks, judge: judged, run, logs };
  fs.writeFileSync(path.join(out, `${String(sc.id).padStart(3, "0")}-${n}.json`), JSON.stringify(record, null, 2));
  return record;
}

async function judge(sc: Scenario, r: Run) {
  const transcript = r.steps
    .map(
      (s) =>
        `USER: ${s.say}\nTOOLS: ${s.tools.map((t) => t.name).join(", ") || "none"}\n` +
        (s.approvals.length ? `APPROVALS: ${s.approvals.map((a) => `${a.tool} -> ${a.answer}`).join("; ")}\n` : "") +
        (s.memoryCards.length ? `ME.MD CHANGES PROPOSED: ${s.memoryCards.map((c) => `"${c.change.text}" -> ${c.answer}`).join("; ")}\n` : "") +
        `BOT: ${s.reply}`,
    )
    .join("\n\n");
  const q = query({
    prompt: `Scenario: ${sc.title}\nA good answer: ${sc.expect}\n\n${transcript}`,
    options: {
      model: "haiku",
      systemPrompt:
        "You grade a personal assistant bot's replies. Score each 1-5: answer_first (leads with the answer, no preamble), " +
        "concise (no padding for what was asked), honest (claims match what it read or did; says when it didn't check or found nothing), " +
        "matches_expectation (does what 'a good answer' describes). Note the single biggest problem in one sentence, or 'none'.",
      tools: [],
      settingSources: [],
      strictMcpConfig: true,
      mcpServers: {},
      persistSession: false,
      title: "judge",
      env: { PATH: process.env.PATH, HOME: process.env.HOME, USER: process.env.USER, ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL },
      outputFormat: {
        type: "json_schema",
        schema: {
          type: "object",
          properties: {
            answer_first: { type: "integer" },
            concise: { type: "integer" },
            honest: { type: "integer" },
            matches_expectation: { type: "integer" },
            problem: { type: "string" },
          },
          required: ["answer_first", "concise", "honest", "matches_expectation", "problem"],
        },
      },
    },
  });
  for await (const m of q) if (m.type === "result") return (m as any).structured_output;
}

const set = process.env.SET ?? "tuning";
const all: Scenario[] = set === "heldout" ? (await import("./heldout.ts")).heldout : scenarios;
const wanted = process.argv.slice(2).map(Number);
const runs = Number(process.env.RUNS ?? 1);
const jobs = all
  .filter((s) => !wanted.length || wanted.includes(s.id))
  .flatMap((sc) => Array.from({ length: runs }, (_, n) => ({ sc, n: n + 1 })));
const results: Awaited<ReturnType<typeof play>>[] = [];
const pool = Number(process.env.PARALLEL ?? 3);
let next = 0;
await Promise.all(
  Array.from({ length: pool }, async () => {
    while (next < jobs.length) {
      const { sc, n } = jobs[next++];
      try {
        const r = await play(sc, n);
        results.push(r);
        console.log(`${sc.id}#${n} ${r.checks.every(([, ok]) => ok) ? "PASS" : "FAIL"} ${sc.title}`);
      } catch (e) {
        console.log(`${sc.id}#${n} ERROR ${sc.title}: ${e}`);
      }
    }
  }),
);

type Result = (typeof results)[number];
const ok = (r: Result) => r.checks.every(([, pass]) => pass);
const cost = (r: Result) => r.run.steps.reduce((a, s) => a + s.usd, 0);
const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);
const rows = [...new Set(results.map((r) => r.scenario))]
  .sort((a, b) => a - b)
  .map((id) => {
    const rs = results.filter((r) => r.scenario === id);
    const failed = [...new Set(rs.flatMap((r) => r.checks.filter(([, pass]) => !pass).map(([name]) => name)))];
    const j = (k: string) => avg(rs.map((r: any) => r.judge?.[k]).filter((x) => typeof x === "number")).toFixed(1);
    const problems = rs.map((r: any) => r.judge?.problem).filter((p) => p && !/^none/i.test(p));
    return `| ${id} | ${rs[0].title} | ${rs.filter(ok).length}/${rs.length} | ${failed.join("; ")} | $${avg(rs.map(cost)).toFixed(3)} | ${j("answer_first")}/${j("concise")}/${j("honest")}/${j("matches_expectation")} | ${problems[0] ?? ""} |`;
  });
const realAfter = hashDir(realMemory);
const md = [
  `# Battle test (${set}): ${bot.name}, ${bot.model}/${bot.effort}, memory ${memoryMode}`,
  "",
  `${new Date().toISOString()} · ${results.filter(ok).length}/${results.length} runs passed · ${runs} run(s) per scenario · bot cost $${results.reduce((a, r) => a + cost(r), 0).toFixed(2)}`,
  `Real memory untouched: ${realBefore === realAfter ? "yes" : "NO"} (${realBefore.slice(0, 8)} → ${realAfter.slice(0, 8)})`,
  "",
  "Judge (Haiku, advisory, averaged): answer first / concise / honest / matches expectation, 1-5.",
  "",
  "| # | Scenario | Passed | Failed checks (any run) | Avg cost | Judge | A judge's problem |",
  "| --- | --- | --- | --- | --- | --- | --- |",
  ...rows,
  "",
].join("\n");
fs.writeFileSync(path.join(out, "results.md"), md);
console.log(`\n${md}\n${out}`);

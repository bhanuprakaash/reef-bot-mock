import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { discoverConnectors, interval, loadBot, localDate, nextSlot, runSend, runTurn, stamp, type Emit } from "./bot.ts";
import * as cards from "./approvals.ts";
import { jobsServer, openJobs, type Brief } from "./jobs.ts";
import { ensureMemory, followupError, loadGmail, loadSlack, meDuplicates, notifyServer, postMessage, saveTidyHashes, scheduleFollowup, skillFile, skillLead, skillNames, skillsBlock, tidyChanged, tidyCode, timersBlock, timersServer, unknownSkill, type Followup, type Staged } from "./tools.ts";

const root = path.join(import.meta.dirname, "..");
const botDir = process.env.BOT_DIR ?? path.join(root, "bots", process.env.BOT ?? "catchup");
const dataDir = process.env.DATA ?? path.join(root, "data", path.basename(botDir));
const bot = loadBot(botDir);
const memoryDir = process.env.BOT_MEMORY_DIR ?? path.join(botDir, "memory");
const sharedDir = process.env.SHARED_MEMORY_DIR ?? path.join(root, "memory");
ensureMemory({ shared: sharedDir, bot: memoryDir });
for (const name of skillNames(botDir)) {
  const size = fs.readFileSync(skillFile(botDir, name), "utf8").length;
  if (size > 8_000) console.error(`warning: skill ${name}: SKILL.md is ${size} characters, over 8000; move detail to other files in its folder`);
}
const store = { dir: path.join(dataDir, "approvals"), memoryDir, sharedDir, owner: bot.owner };
const memoryMode: string = process.env.MEMORY ?? bot.memoryMode;
const runsFile = path.join(dataDir, "runs.jsonl");
fs.mkdirSync(dataDir, { recursive: true });

const db = new DatabaseSync(path.join(dataDir, "bot.db"));
db.exec(`
  PRAGMA journal_mode=WAL;
  CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY, source TEXT, source_id TEXT, payload TEXT, status TEXT, run_id TEXT,
    attempts INTEGER DEFAULT 0, error TEXT, created_at INTEGER, updated_at INTEGER, UNIQUE (source, source_id)
  );
  CREATE TABLE IF NOT EXISTS outbox (
    id INTEGER PRIMARY KEY, run_id TEXT UNIQUE, prompt TEXT, reply TEXT, meta TEXT, created_at INTEGER, target TEXT DEFAULT 'web'
  );
`);
// bot.db files from before timers: add the new columns; everything so far came from and went to the web chat.
const addColumn = (table: string, column: string, fallback = "'web'", type = "TEXT") => {
  if (!(db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some((c) => c.name === column))
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type} DEFAULT ${fallback}`);
};
addColumn("outbox", "target");
addColumn("outbox", "delivery_status", "NULL"); // slack_dm rows only: sending, sent, failed, maybe_sent, not_sent
addColumn("outbox", "bookmarks", "NULL"); // JSON [source, since] pairs a slack_dm brief moves when it is sent
addColumn("events", "surface");
addColumn("events", "not_before", "NULL", "INTEGER"); // epoch ms: a pending event waits until then (rate limit, server error); NULL = now

// Timers: the owner's routines (bot.json) and the bot's follow-ups (schedule_followup). Times are UTC
// epoch ms, worked out in the owner's time zone. enabled = 0: a follow-up that ran or was cancelled, or
// a routine taken out of bot.json.
db.exec(`CREATE TABLE IF NOT EXISTS timers (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL, prompt TEXT NOT NULL, schedule TEXT,
  target TEXT DEFAULT 'web', next_run_at INTEGER, enabled INTEGER DEFAULT 1, created_at INTEGER NOT NULL, last_run_at INTEGER
)`);
addColumn("timers", "skills", "NULL"); // JSON array of skill names, or NULL
const tidySchedule = "daily 03:00";
type Timer = { id: string; kind: "routine" | "followup" | "system"; name: string; prompt: string; schedule: string | null; target: string; next_run_at: number; enabled: number; skills: string | null };
{
  const now = Date.now();
  const ids = new Set<string>();
  for (const r of bot.routines ?? []) {
    const missing = (r.skills ?? []).find((s) => !skillNames(botDir).includes(s));
    if (missing !== undefined) throw new Error(`routine ${r.name}: ${unknownSkill(botDir, missing)}`);
    const id = `routine:${r.name}`;
    ids.add(id);
    const old = db.prepare("SELECT schedule, enabled FROM timers WHERE id = ?").get(id) as { schedule: string; enabled: number } | undefined;
    // A routine keeps its next time unless its schedule changed or it was off.
    const next = old && old.schedule === r.schedule && old.enabled ? undefined : nextSlot(r.schedule, now, bot.timezone);
    db.prepare(
      `INSERT INTO timers (id, kind, name, prompt, schedule, target, next_run_at, enabled, created_at, skills) VALUES (?, 'routine', ?, ?, ?, ?, ?, 1, ?, ?)
       ON CONFLICT (id) DO UPDATE SET prompt = excluded.prompt, schedule = excluded.schedule, target = excluded.target, skills = excluded.skills, enabled = 1,
         next_run_at = COALESCE(?, next_run_at)`,
    ).run(id, r.name, r.prompt, r.schedule, r.target ?? "web", next ?? 0, now, r.skills?.length ? JSON.stringify(r.skills) : null, next ?? null);
  }
  for (const { id } of db.prepare("SELECT id FROM timers WHERE kind = 'routine' AND enabled = 1").all() as { id: string }[])
    if (!ids.has(id)) db.prepare("UPDATE timers SET enabled = 0 WHERE id = ?").run(id);
  // The platform's own timer, not the owner's (not in bot.json, hidden from list_timers): the daily memory tidy.
  db.prepare(
    "INSERT OR IGNORE INTO timers (id, kind, name, prompt, schedule, target, next_run_at, enabled, created_at) VALUES ('system:tidy-memory', 'system', 'tidy-memory', '', ?, 'web', ?, 1, ?)",
  ).run(tidySchedule, nextSlot(tidySchedule, now, bot.timezone), now);
}
if (process.env.FRESH) db.exec("DELETE FROM events; DELETE FROM outbox");
// Left "running" by a server that died: run again, or give up after 3 tries.
db.prepare(
  `UPDATE events SET status = IIF(attempts >= 3, 'failed', 'pending'), run_id = IIF(attempts >= 3, run_id, NULL),
     error = IIF(attempts >= 3, 'gave up after 3 attempts', error), updated_at = ? WHERE status = 'running'`,
).run(Date.now());
// A brief whose send was cut off by a crash: possibly in the DM, so never sent again.
db.prepare("UPDATE outbox SET delivery_status = 'maybe_sent' WHERE delivery_status = 'sending'").run();
cards.recover(store);
const jobs = openJobs(dataDir, ({ id, state, run_no }) => {
  const now = Date.now();
  db.prepare("INSERT OR IGNORE INTO events (source, source_id, payload, status, attempts, created_at, updated_at) VALUES ('job', ?, ?, 'pending', 0, ?, ?)").run(
    `${id}:${run_no}`, JSON.stringify({ job: id, state, run_no }), now, now,
  );
  for (const c of cards.list(store)) if (c.kind === "push" && c.job === id && c.status === "pending") broadcast({ type: "approval", id: c.id, tool: "push", input: c });
  work().catch(console.error);
});
jobs.recover();

// CONNECTORS names a file { "<our source>": "<Claude Code connector name>" } of what the app may use;
// the bot uses those its bot.json `connectors` lists. Configs stay in memory (they can carry headers).
const connectors: Record<string, any> = {};
if (process.env.CONNECTORS) {
  const allowed: Record<string, string> = JSON.parse(fs.readFileSync(process.env.CONNECTORS, "utf8"));
  const wanted = (bot.connectors ?? []).filter((name) => name in allowed);
  const found = wanted.length ? await discoverConnectors() : {};
  for (const name of wanted) {
    if (found[allowed[name]]) connectors[name] = found[allowed[name]];
    else console.error(`connector ${name}: ${allowed[name]} is not in Claude Code's list; skipped`);
  }
}
const realSlack = "slack" in connectors;
const ownerSlack = process.env.SLACK_USER ?? bot.slackUser;
const slack = realSlack ? null : loadSlack(process.env.SLACK_FIXTURE ?? path.join(root, "fixtures", "slack.json")); // SLACK_FIXTURE: tests change Slack
const gmail = realSlack ? undefined : loadGmail(process.env.GMAIL_FIXTURE ?? path.join(root, "fixtures", "gmail.json"));
// Bookmarks: per source, the time a routine reads from. Set by the worker (in the run's commit, or when its brief is sent), never by the bot.
db.exec("CREATE TABLE IF NOT EXISTS bookmarks (source TEXT PRIMARY KEY, since INTEGER NOT NULL, updated_at INTEGER NOT NULL)");
const sources = gmail ? ["slack", "gmail"] : ["slack"];
// The ledger: what timer runs reported, per item, and whether it's still open. Written only in a run's commit.
db.exec(`CREATE TABLE IF NOT EXISTS ledger (
  source TEXT NOT NULL, stable_id TEXT NOT NULL, summary TEXT NOT NULL, status TEXT NOT NULL,
  first_reported INTEGER NOT NULL, last_reported INTEGER NOT NULL, PRIMARY KEY (source, stable_id)
)`);
let session: { id: string; usd: number } | undefined; // the SDK session and its cost so far
let current: { runId: string; abort: AbortController } | undefined;

const clients = new Set<http.ServerResponse>();
const broadcast = (m: Record<string, unknown>) => {
  for (const c of clients) c.write(`data: ${JSON.stringify(m)}\n\n`);
};

const channel = (i: any) => (i?.channel ? `#${String(i.channel).replace(/^#/, "")}` : "a channel");
const sentences: Record<string, (i: any) => string> = {
  read_channel: (i) => `Checking ${channel(i)}…`,
  read_thread: (i) => `Reading the thread in ${channel(i)}…`,
  search: (i) => `Searching Slack for "${i?.query}"…`,
  list_channels: () => "Looking at your channels…",
  read_memory: () => "Checking your notes…",
  remember: () => "Updating your notes…",
  edit_memory: () => "Updating your notes…",
  read_progress: () => "Opening a saved draft…",
  read_skill: () => "Opening one of your skills…",
  save_progress: () => "Saving a draft…",
  drop_progress: () => "Removing a draft…",
  send_message: (i) => `Preparing a message to ${channel(i)} for your approval…`,
  schedule_followup: () => "Setting a follow-up…",
  list_timers: () => "Checking your routines and follow-ups…",
  cancel_followup: () => "Cancelling a follow-up…",
  notify_owner: () => "Writing to you…",
  resolve_item: () => "Closing an item…",
  list_emails: () => "Checking your email…",
  read_email: () => "Reading an email…",
  start: () => "Starting a coding job…",
  jobs: () => "Checking your coding jobs…",
  follow_up: () => "Sending a coding job your answer…",
  stop: () => "Stopping a coding job…",
};
const sentence = (name: string, input: unknown) => sentences[name.split(".").pop()!.replace(/^slack_/, "")]?.(input) ?? "Working…";

const transaction = (fn: () => void) => {
  db.exec("BEGIN");
  try {
    fn();
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
};

type Row = { id: number; source: string; payload: string };
type Unsettled = { id: number; reply: string; created_at: number };
let working = false;
async function work() {
  if (working) return;
  working = true;
  try {
    for (;;) {
      const runId = crypto.randomUUID();
      let rows: Row[] = [];
      // The owner's messages first, all waiting ones together. Otherwise every ended coding job together, or one
      // timer, alone in its own new session: neither is the owner talking, so they mustn't join their messages or
      // take over the chat's session.
      transaction(() => {
        const ready = `status = 'pending' AND COALESCE(not_before, 0) <= ${Date.now()}`;
        rows = db.prepare(`SELECT id, source, payload FROM events WHERE ${ready} AND source = 'chat' ORDER BY id`).all() as Row[];
        if (!rows.length) rows = db.prepare(`SELECT id, source, payload FROM events WHERE ${ready} AND source = 'job' ORDER BY id`).all() as Row[];
        if (!rows.length) rows = db.prepare(`SELECT id, source, payload FROM events WHERE ${ready} AND source = 'timer' ORDER BY id LIMIT 1`).all() as Row[];
        const mark = db.prepare("UPDATE events SET status = 'running', run_id = ?, attempts = attempts + 1, updated_at = ? WHERE id = ?");
        for (const r of rows) mark.run(runId, Date.now(), r.id);
      });
      if (!rows.length) return;
      await run(runId, rows);
    }
  } finally {
    working = false;
  }
}

// A run that ended in an error, told apart by the typed fields in its log, never by its message. Anything
// else is neither. resetsAt is in ms, 0 when the log has none.
const waits = [30_000, 120_000, 600_000]; // before each retry after a server error
function outage(log: any[]): { kind: "rate_limit"; resetsAt: number } | { kind: "server_error" } | undefined {
  const limit = log.find((m) => m.type === "rate_limit_event" && m.rate_limit_info?.status === "rejected");
  const errors = log.filter((m) => m.type === "assistant").map((m) => m.error);
  if (limit || errors.includes("rate_limit")) return { kind: "rate_limit", resetsAt: (limit?.rate_limit_info?.resetsAt ?? 0) * 1000 };
  if (errors.some((e) => e === "server_error" || e === "overloaded")) return { kind: "server_error" };
}

async function run(runId: string, rows: Row[]) {
  const abort = new AbortController();
  current = { runId, abort };
  const timer: TimerPayload | undefined = rows[0].source === "timer" ? JSON.parse(rows[0].payload) : undefined;
  if (timer?.kind === "system") return tidy(runId, abort);
  const wake = rows[0].source === "job";
  const apart = !!timer || wake; // not the owner's chat: its own session, never the chat's
  const label = timer ? `${timer.kind === "routine" ? "Routine" : "Follow-up"} "${timer.name}"` : wake ? "Coding jobs" : undefined;
  broadcast({ type: "run_start", run_id: runId, events: rows.map((r) => r.id), ...(label ? { label } : {}) });
  const started = Date.now();
  let reply = "";
  const log: any[] = [];
  const staged: Staged = { notes: [], items: [], resolved: [] };
  let committed: { ids: string[]; text: string; meta: Record<string, unknown> } | undefined;
  const emit: Emit = (e) => {
    if (e.type === "text") {
      reply += e.text;
      if (timer) return; // a timer run's final message isn't shown
    }
    if (e.type === "tool") broadcast({ type: "status", text: sentence(String(e.name), e.input) });
    else if (e.type !== "update") broadcast(e);
  };
  try {
    // Card outcomes are for the chat session; a timer run's new session would take them and drop them.
    const { lines, ids } = apart ? { lines: "", ids: [] } : cards.outcomes(store);
    const unsettled = timer?.kind === "routine" ? (db.prepare("SELECT id, reply, created_at FROM outbox WHERE target = 'slack_dm' AND delivery_status = 'maybe_sent' ORDER BY id").all() as Unsettled[]) : [];
    const texts = timer ? timerPrompt(timer, unsettled) : wake ? wakePrompt(rows) : rows.map((r) => JSON.parse(r.payload).text).join("\n\n");
    const prompt = lines ? `${lines}\n\n${texts}` : texts;
    const prev = apart ? undefined : session;
    // What the bot already told the owner: chat replies and what timer runs sent, on any surface.
    const history = (db.prepare("SELECT prompt, reply, meta FROM outbox ORDER BY id DESC LIMIT 5").all() as { prompt: string; reply: string; meta: string }[])
      .reverse()
      .map((r) => {
        const { label } = JSON.parse(r.meta);
        return label ? { say: label, reply: r.reply, timer: true } : { say: r.prompt, reply: r.reply };
      });
    const open = timer ? openItems() : [];
    const { sessionId, result, rolled } = await runTurn({
      log,
      bot,
      botDir,
      memoryDir,
      sharedDir,
      memoryMode,
      slack,
      connectors,
      gmail: timer ? gmail : undefined,
      sessionId: prev?.id,
      history,
      prompt,
      pending: cards.pendingBlock(store),
      extraKnown: timersBlock(db, bot.timezone) + skillsBlock(botDir, timer?.skills) + (timer?.kind === "routine" ? bookmarksBlock(started) : "") + (timer ? ledgerBlock(open) : ""),
      emit,
      signal: abort.signal,
      cacheTtl: apart ? "5m" : "1h",
      extraMcpServers: { timers: timersServer(db, botDir, bot.timezone, emit), jobs: jobsServer(jobs, apart ? [] : rows.map((r) => r.id)), ...(timer ? { owner: notifyServer(bot.owner, staged, open.map((r) => r.stable_id)) } : {}) },
      approve: (id, tool, input) => {
        if (tool === "send_message") cards.create(store, id, input);
        else {
          const events = apart ? [] : rows.map((r) => r.id);
          const refused = (tool === "start" ? jobs.check(events, input as Brief)?.content[0].text : followupError(botDir, bot.timezone, input as Followup)) ?? cards.proposeAct(store, id, tool as "start", input, events);
          if (refused) return refused;
        }
        emit({ type: "approval", id, tool, input });
      },
      propose: (id, change) => {
        const refused = cards.proposeMemory(store, id, change);
        if (!refused) emit({ type: "approval", id, tool: "edit_memory", input: change });
        return refused;
      },
    });
    // total_cost_usd is the session's running total: subtract only when the session was resumed.
    const usd = (result?.total_cost_usd ?? 0) - (sessionId === prev?.id ? prev.usd : 0);
    // memory: bytes per file after the run, to measure growth (test/stats.ts).
    const memory = { shared: bytes(sharedDir), bot: bytes(memoryDir) };
    // Skills loaded: the timer's own, and those read_skill was called for.
    const calls = log.flatMap((m) => (m.type === "assistant" ? m.message.content : [])).filter((b: any) => b.type === "tool_use" && b.name === "mcp__skills__read_skill").map((b: any) => b.input.name);
    const skills = [...new Set([...(timer?.skills ?? []), ...calls])].filter((n) => skillNames(botDir).includes(n)).sort();
    fs.appendFileSync(runsFile, JSON.stringify({ at: new Date().toISOString(), run_id: runId, source: rows[0].source, session: sessionId, prompt, memoryMode, model: bot.model, usd, rolled, memory, skills, log }) + "\n");
    if (abort.signal.aborted) throw new Error("stopped");
    if (result?.subtype !== "success") throw new Error(result?.subtype ?? "no result");
    if (result.is_error) throw new Error(result.result || "error");
    const meta = { usd, ms: Date.now() - started, turns: result.num_turns, ...(label ? { label } : {}) };
    const { read, failed, half, expired } = reads(log);
    // A source that couldn't be read is never a quiet day: the worker says so, after the brief or alone.
    const unread = [...failed].map((s) => sourceName[s]).join(" and ");
    const failedLine = timer && unread ? `Couldn't read ${unread} this time, so this doesn't cover it${timer.kind === "routine" ? "; the next brief will" : ""}.` : "";
    const partial = timer?.kind === "routine" ? [...half].filter((s) => !failed.has(s)).map((s) => sourceName[s]).join(" and ") : "";
    const halfLine = partial ? `${partial} had more than I read this time; the next brief picks up the rest.` : "";
    // A connector whose sign-in ran out is Claude Code's to fix: the line says where, and our code never touches the credentials.
    const signIn = [...expired].map((c) => `${sourceName[c] ?? c}'s sign-in expired: sign in again in Claude Code (/mcp).`).join("\n\n");
    // A timer run says only what it passed to notify_owner; one that passed nothing is silent: no row.
    const text: string = [timer ? staged.notes.join("\n\n") : result.result || reply, failedLine, halfLine, signIn].filter(Boolean).join("\n\n");
    const target = timer?.target ?? "web";
    // A brief that goes to the DM moves its bookmarks only once it is sent (deliver); they wait on its outbox row.
    const moves = timer?.kind === "routine" ? [...read].filter((s) => !failed.has(s) && !half.has(s)).map((s) => [s, started]) : [];
    const held = target === "slack_dm" && !!text;
    const dm = timer?.kind === "routine" ? dmReads(log) : [];
    transaction(() => {
      if (timer?.kind === "routine")
        for (const source of sources) db.prepare("INSERT OR IGNORE INTO bookmarks (source, since, updated_at) VALUES (?, ?, ?)").run(source, started - firstWindow, Date.now());
      if (!held) moveBookmarks(moves);
      if (dm.length)
        for (const r of unsettled) db.prepare("UPDATE outbox SET delivery_status = ? WHERE id = ?").run(dm.some((t) => told(t, r.reply)) ? "sent" : "not_sent", r.id);
      const now = Date.now();
      for (const i of staged.items)
        db.prepare(
          `INSERT INTO ledger (source, stable_id, summary, status, first_reported, last_reported) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (source, stable_id) DO UPDATE SET summary = excluded.summary, status = excluded.status, last_reported = excluded.last_reported`,
        ).run(i.id.split(":")[0], i.id, i.summary, i.status, now, now);
      for (const id of staged.resolved) db.prepare("UPDATE ledger SET status = 'resolved' WHERE source = ? AND stable_id = ?").run(id.split(":")[0], id);
      if (text)
        db.prepare("INSERT INTO outbox (run_id, prompt, reply, meta, created_at, target, delivery_status, bookmarks) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
          runId, prompt, text, JSON.stringify(meta), Date.now(), target, target === "slack_dm" ? "sending" : null, held ? JSON.stringify(moves) : null,
        );
      const { changes } = db.prepare("UPDATE events SET status = 'done', updated_at = ? WHERE run_id = ?").run(Date.now(), runId);
      if (changes !== rows.length) throw new Error(`committed ${changes} of ${rows.length} events`);
    });
    if (sessionId && !apart) session = { id: sessionId, usd: result.total_cost_usd };
    committed = { ids, text, meta };
  } catch (err) {
    if (!apart) session = undefined;
    const trouble = abort.signal.aborted ? undefined : outage(log);
    const { tries } = db.prepare("SELECT MAX(attempts) AS tries FROM events WHERE run_id = ?").get(runId) as { tries: number };
    const now = Date.now();
    // A rate limit waits for its reset and doesn't count as a try; a server error waits as long as waits says, then fails.
    const wait = trouble?.kind === "rate_limit" ? (trouble.resetsAt > now ? trouble.resetsAt - now : 60_000) : trouble && tries <= waits.length ? waits[tries - 1] : undefined;
    if (wait !== undefined) {
      db.prepare("UPDATE events SET status = 'pending', run_id = NULL, attempts = attempts - ?, not_before = ?, updated_at = ? WHERE run_id = ? AND status = 'running'").run(trouble?.kind === "rate_limit" ? 1 : 0, now + wait, now, runId);
      broadcast({ type: "run_end", run_id: runId });
    } else {
      const error = abort.signal.aborted ? "stopped" : trouble ? "Claude's servers kept failing; try again later." : err instanceof Error ? err.message : String(err);
      db.prepare("UPDATE events SET status = 'failed', error = ?, updated_at = ? WHERE run_id = ? AND status = 'running'").run(error, now, runId);
      if (trouble && timer) {
        const reply = `Couldn't run ${label}: Claude's servers kept failing${timer.kind === "routine" ? "; it runs again at its next time" : ""}.`;
        db.prepare("INSERT INTO outbox (run_id, prompt, reply, meta, created_at) VALUES (?, '', ?, ?, ?)").run(runId, reply, JSON.stringify({ label }), now);
        broadcast({ type: "commit", run_id: runId, reply, target: "web", label });
      } else broadcast({ type: "failed", run_id: runId, error });
    }
  } finally {
    current = undefined;
  }
  if (!committed) return;
  cards.markHeard(store, committed.ids);
  if (!committed.text) return broadcast({ type: "run_end", run_id: runId }); // silent: nothing posted, the page stops its status line
  await deliver({ run_id: runId, reply: committed.text, target: timer?.target ?? "web", ...committed.meta });
}

// The daily memory tidy. The code pass runs every time; the model only when a tidied file changed since
// the last tidy, with memory tools only. Nothing reaches the owner but a me.md card; no outbox row.
async function tidy(runId: string, abort: AbortController) {
  broadcast({ type: "run_start", run_id: runId, label: "Memory tidy" });
  const dirs = { shared: sharedDir, bot: memoryDir };
  const prompt = (files: string[]) =>
    tidyPrompt.replaceAll("{owner}", bot.owner).replace("{files}", files.join(", "));
  try {
    const files = await tidyChanged(dirs);
    await tidyCode(dirs, Date.now(), bot.timezone);
    const repeated = meDuplicates(dirs);
    if (repeated && !cards.proposeMemory(store, `tidy-${runId}`, { file: "me.md", ...repeated, date: localDate(Date.now(), bot.timezone) }))
      broadcast({ type: "approval", id: `tidy-${runId}`, tool: "edit_memory", input: { file: "me.md", ...repeated } });
    let log: any[] = [];
    let usd = 0;
    if (files.length) {
      const turn = await runTurn({
        bot, botDir, memoryDir, sharedDir, memoryMode, slack, memoryOnly: true,
        prompt: prompt(files),
        pending: cards.pendingBlock(store),
        emit: (e) => e.type !== "text" && e.type !== "update" && broadcast(e.type === "tool" ? { type: "status", text: sentence(String(e.name), e.input) } : e),
        signal: abort.signal,
        cacheTtl: "5m",
        approve: () => {},
        propose: (id, change) => {
          const refused = cards.proposeMemory(store, id, change);
          if (!refused) broadcast({ type: "approval", id, tool: "edit_memory", input: change });
          return refused;
        },
      });
      log = turn.log;
      usd = turn.result?.total_cost_usd ?? 0;
      if (abort.signal.aborted) throw new Error("stopped");
      if (turn.result?.subtype !== "success" || turn.result.is_error) throw new Error(turn.result?.result || turn.result?.subtype || "no result");
    }
    await saveTidyHashes(dirs);
    const memory = { shared: bytes(sharedDir), bot: bytes(memoryDir) };
    fs.appendFileSync(runsFile, JSON.stringify({ at: new Date().toISOString(), run_id: runId, source: "timer", label: "Memory tidy", tidy: { files }, prompt: files.length ? prompt(files) : "", memoryMode, model: bot.model, usd, rolled: false, memory, skills: [], log }) + "\n");
    db.prepare("UPDATE events SET status = 'done', updated_at = ? WHERE run_id = ?").run(Date.now(), runId);
    broadcast({ type: "run_end", run_id: runId });
  } catch (err) {
    const error = abort.signal.aborted ? "stopped" : err instanceof Error ? err.message : String(err);
    db.prepare("UPDATE events SET status = 'failed', error = ?, updated_at = ? WHERE run_id = ? AND status = 'running'").run(error, Date.now(), runId);
    broadcast({ type: "failed", run_id: runId, error });
  } finally {
    current = undefined;
  }
}

// Built by code, judged on the tidy held-out set (test/worker.ts), not on the tests it was written with.
const tidyPrompt = `[Memory tidy. {owner} isn't in the chat and nothing you write is shown to them: the result of this
run is the files themselves.]

Tidy these memory files: {files}. Read each before changing it.

Every later run reads these files, so each line should say one thing, once, in the fewest words that
keep it useful.

- Merge lines that say the same thing into one. Keep the newest fact, and the earliest date of a
  promise or request: the wait is counted from it.
- Where a line copies something that can be looked up again (a message, a thread), keep what it is,
  who, by when, and its link.
- people.md holds one line per person: \`- Full name: role or team; how to reach them; what they
  own.\` When two lines disagree, the later date wins. Remove a temporary note whose end date has
  passed. Two people who share a name stay two lines.
- Change wording, not meaning. Every open promise, name, date, link and \`[stale …]\` mark stays. You
  can't check Slack in this run, so don't decide that something is finished.
- me.md is {owner}'s own: a change there becomes a proposal they approve. Propose one only for a
  repeated line or two lines that contradict each other.

A file that is already tidy is left as it is.`;

const bytes = (dir: string) =>
  Object.fromEntries((fs.readdirSync(dir, { recursive: true }) as string[]).filter((f) => f.endsWith(".md")).sort().map((f) => [f, fs.statSync(path.join(dir, f)).size]));

const firstWindow = 86_400_000;
const moveBookmarks = (moves: (string | number)[][]) => {
  for (const [source, since] of moves) db.prepare("INSERT OR REPLACE INTO bookmarks (source, since, updated_at) VALUES (?, ?, ?)").run(source, since, Date.now());
};
function bookmarksBlock(started: number) {
  const since = (source: string) => (db.prepare("SELECT since FROM bookmarks WHERE source = ?").get(source) as { since: number } | undefined)?.since ?? started - firstWindow;
  return (
    "\n<bookmarks>\nRead each source from its time; what came before was covered by an earlier run:\n" +
    sources.map((s) => `- ${s}: since ${new Date(since(s)).toISOString().slice(0, 16)}Z (${stamp(since(s), bot.timezone)})`).join("\n") +
    "\n</bookmarks>"
  );
}

const openItems = () => db.prepare("SELECT stable_id, summary, first_reported, last_reported FROM ledger WHERE status = 'open' ORDER BY first_reported").all() as any[];
function ledgerBlock(open: any[]) {
  const date = (ms: number) => localDate(ms, bot.timezone);
  const asked = (r: any) => {
    const ts = r.stable_id.match(/^slack:[^:]+:(\d{4}-\d\d-\d\dT\d\d:\d\d)/)?.[1];
    return ts ? `asked ${date(Date.parse(`${ts}Z`))}` : `first reported ${date(r.first_reported)}`;
  };
  return open.length
    ? "\n<ledger>\nOpen items earlier runs reported:\n" +
        open.map((r) => `- ${r.stable_id}: ${asked(r)}, last reported ${date(r.last_reported)}: ${r.summary}`).join("\n") +
        "\n</ledger>"
    : "";
}

// A source is failed when its server didn't connect, or any of its tools errored with something other
// than an answer (matched at the start, so a channel named timeout-alerts can't count). One failed call
// keeps the bookmark, even if a retry worked: the retry may have read less. A wrong freeze reads again; a
// wrong advance loses messages. A source counts as read only through a tool that reads messages. A source is
// half-read when the last result of a read (same tool and input but the cursor) ends at has_more: it keeps the
// bookmark like a failed one, and is told apart because part of it was read.
// Real Slack's MCP puts "execution_failed: " before the code.
const answer = /^(execution_failed: )?(channel_not_found|not_in_channel|thread_not_found|can't read since)/;
const reading = /^(read_channel|read_thread|search|list_emails|read_email)/;
function reads(log: any[]) {
  const read = new Set<string>();
  const failed = new Set<string>();
  const expired = new Set<string>();
  const calls = new Map<string, { source: string; tool: string; key: string }>();
  const more = new Map<string, { source: string; more: boolean }>();
  for (const m of log) {
    if (m.type === "system" && m.subtype === "init") {
      for (const source of sources) if (m.mcp_servers.find((s: any) => s.name === source)?.status !== "connected") failed.add(source);
      for (const name of Object.keys(connectors)) if (m.mcp_servers.find((s: any) => s.name === name)?.status === "needs-auth") expired.add(name);
    }
    if (m.type === "assistant")
      for (const b of m.message.content) {
        if (b.type !== "tool_use") continue;
        const [, source, tool = ""] = b.name.split("__");
        const { cursor, ...input } = b.input;
        if (sources.includes(source) && !/send_message/.test(b.name)) calls.set(b.id, { source, tool: tool.replace(/^slack_/, ""), key: `${b.name} ${JSON.stringify(input)}` });
      }
    if (m.type === "user" && Array.isArray(m.message.content))
      for (const b of m.message.content) {
        const call = b.type === "tool_result" && calls.get(b.tool_use_id);
        if (!call) continue;
        const body = typeof b.content === "string" ? b.content : (b.content ?? []).map((c: any) => c.text ?? "").join("");
        if (b.is_error && !answer.test(body)) failed.add(call.source);
        else if (reading.test(call.tool)) read.add(call.source);
        if (!b.is_error) more.set(call.key, { source: call.source, more: /^paging: \{.*"has_more":true/.test(body.trimEnd().split("\n").at(-1)!) });
      }
  }
  return { read, failed, expired, half: new Set([...more.values()].filter((m) => m.more).map((m) => m.source)) };
}
const sourceName: Record<string, string> = { slack: "Slack", gmail: "Gmail" };

function dmReads(log: any[]) {
  const calls = new Set<string>();
  const texts: string[] = [];
  for (const m of log) {
    if (m.type === "assistant")
      for (const b of m.message.content)
        if (b.type === "tool_use" && /^mcp__slack__(slack_)?read_channel$/.test(b.name) && [b.input.channel, b.input.channel_id].includes(ownerSlack)) calls.add(b.id);
    if (m.type === "user" && Array.isArray(m.message.content))
      for (const b of m.message.content)
        if (b.type === "tool_result" && calls.has(b.tool_use_id) && !b.is_error) texts.push(typeof b.content === "string" ? b.content : (b.content ?? []).map((c: any) => c.text ?? "").join(""));
  }
  return texts;
}
// Tool results arrive JSON-escaped: unescape, then drop markdown marks and whitespace differences before comparing.
const plain = (s: string) => s.replace(/\\(u[0-9a-f]{4}|.)/gi, (_, c) => (c[0] === "u" ? String.fromCharCode(parseInt(c.slice(1), 16)) : ({ n: "\n", t: "\t" } as Record<string, string>)[c] ?? c)).replace(/[*_~`]/g, "").replace(/\s+/g, " ").trim();
const told = (result: string, brief: string) => {
  const start = plain(brief.split("\n").find((l) => l.trim()) ?? "").slice(0, 40);
  return !!start && plain(result).includes(start);
};

// Where a committed message goes. web: the chat page over SSE. slack_dm: the page shows it too, and it goes
// to the owner's DM, through the narrow send run in real mode; fake Slack's stub (data/slack_dm.jsonl) counts as sent
// at once. Its bookmark moves are applied only when the outcome is sent.
async function deliver(row: { run_id: string; reply: string; target: string } & Record<string, unknown>) {
  broadcast({ type: "commit", ...row });
  if (row.target !== "slack_dm") return;
  let status = "sent";
  if (realSlack) status = (await runSend(connectors.slack, "mcp__slack__slack_send_message", { channel_id: ownerSlack, message: row.reply })).status;
  else {
    fs.appendFileSync(path.join(dataDir, "slack_dm.jsonl"), JSON.stringify({ at: new Date().toISOString(), to: ownerSlack, text: row.reply }) + "\n");
    console.log(`slack_dm (stub) to ${ownerSlack}: ${row.reply.slice(0, 80)}`);
  }
  transaction(() => {
    db.prepare("UPDATE outbox SET delivery_status = ? WHERE run_id = ?").run(status, row.run_id);
    if (status === "sent") moveBookmarks(JSON.parse((db.prepare("SELECT bookmarks FROM outbox WHERE run_id = ?").get(row.run_id) as { bookmarks: string }).bookmarks ?? "[]"));
  });
}

// ---- Scheduler -----------------------------------------------------------------------------------

type TimerPayload = { timer_id: string; kind: "routine" | "followup" | "system"; name: string; prompt: string; target: string; skills?: string[]; scheduled_at: number; fired_at: number };
const grace = Number(process.env.TIMER_GRACE_MIN ?? 5) * 60_000;

// Due timers become events, in one transaction with moving each timer on. No backfill: a routine fires
// once for its latest missed slot and moves to the next slot after now. A routine more than half its
// interval past that slot is skipped (a morning brief waking at 11 pm). A follow-up always fires.
function fireDue(now: number) {
  let added = 0;
  transaction(() => {
    for (const t of db.prepare("SELECT * FROM timers WHERE enabled = 1 AND next_run_at <= ? ORDER BY next_run_at").all(now) as Timer[]) {
      let slot = t.next_run_at;
      if (t.schedule) for (let n; (n = nextSlot(t.schedule, slot, bot.timezone, slot)) <= now; ) slot = n;
      if (t.schedule && now - slot > interval(t.schedule) / 2) console.log(`skipped ${t.id}: due ${new Date(slot).toISOString()}, too late`);
      else {
        const payload: TimerPayload = { timer_id: t.id, kind: t.kind, name: t.name, prompt: t.prompt, target: t.target, ...(t.skills ? { skills: JSON.parse(t.skills) } : {}), scheduled_at: slot, fired_at: now };
        added += Number(
          db
            .prepare("INSERT OR IGNORE INTO events (source, source_id, payload, status, attempts, created_at, updated_at) VALUES ('timer', ?, ?, 'pending', 0, ?, ?)")
            .run(`${t.id}:${slot}`, JSON.stringify(payload), now, now).changes,
        );
        db.prepare("UPDATE timers SET last_run_at = ? WHERE id = ?").run(now, t.id);
      }
      if (t.schedule) db.prepare("UPDATE timers SET next_run_at = ? WHERE id = ?").run(nextSlot(t.schedule, now, bot.timezone, slot), t.id);
      else db.prepare("UPDATE timers SET enabled = 0 WHERE id = ?").run(t.id);
    }
  });
  return added;
}

// A wake run's message: one line per ended job.
function wakePrompt(rows: Row[]) {
  return rows
    .map((r) => {
      const { job, state } = JSON.parse(r.payload);
      return state === "needs_input"
        ? `[Job ${job} is waiting for ${bot.owner}'s answer. Read it with jobs before telling ${bot.owner}.]`
        : `[Job ${job} ended: ${state}. Read it with jobs before telling ${bot.owner}.]`;
    })
    .join("\n");
}

// A timer run's message: a late notice when it fired late, then how this run reaches the owner, then the
// SKILL.md of each skill the timer names, then the timer's own prompt.
function timerPrompt(p: TimerPayload, unsettled: Unsettled[]) {
  const late =
    p.fired_at - p.scheduled_at > grace
      ? `[Scheduled for ${stamp(p.scheduled_at, bot.timezone)}; running late at ${stamp(p.fired_at, bot.timezone)} (Mac was asleep/offline). Mention briefly that this is late.]\n`
      : "";
  const how = `[${p.kind === "routine" ? "Routine" : "Follow-up"} "${p.name}". ${bot.owner} isn't in the chat: call notify_owner only when there is something worth telling them; if nothing changed, finish without calling it.]`;
  const cut = unsettled
    .map((r) => `[Your brief from ${stamp(r.created_at, bot.timezone)} may not have reached ${bot.owner}'s Slack DM: its send was cut off. Read the DM (channel ${ownerSlack}) since ${new Date(r.created_at).toISOString().slice(0, 16)}Z before writing this brief, and leave out what it already told them.]\n`)
    .join("");
  const skills = (p.skills ?? []).map((n) => `${skillLead(bot.owner)}\n<skill name="${n}">\n${fs.readFileSync(skillFile(botDir, n), "utf8").trim()}\n</skill>\n`).join("");
  return `${late}${how}\n${cut}${skills}${p.prompt}`;
}

// On start and every TIMER_POLL_MS (10 s); after the Mac sleeps, the first tick on wake catches up.
const tick = () => {
  const now = Date.now();
  if (fireDue(now) || db.prepare("SELECT 1 FROM events WHERE status = 'pending' AND not_before <= ?").get(now)) work().catch(console.error);
};
setInterval(() => {
  try {
    tick();
  } catch (err) {
    console.error(err);
  }
}, Number(process.env.TIMER_POLL_MS ?? 10_000)).unref();

function snapshot() {
  const events = db.prepare("SELECT payload, status, error, created_at FROM events WHERE source = 'chat' ORDER BY id DESC LIMIT 40").all() as any[];
  const replies = db
    .prepare(
      `SELECT reply, meta, target, COALESCE((SELECT MAX(created_at) FROM events WHERE run_id = outbox.run_id AND source = 'chat'), created_at) AS created_at
       FROM outbox ORDER BY id DESC LIMIT 40`,
    )
    .all() as any[];
  const messages = [
    ...events.map((e) => ({ who: "you", text: JSON.parse(e.payload).text, status: e.status, error: e.error, at: e.created_at })),
    ...replies.map((r) => ({ who: "bot", reply: r.reply, meta: { ...JSON.parse(r.meta), target: r.target }, at: r.created_at })),
  ]
    .sort((a, b) => a.at - b.at)
    .slice(-40);
  return { type: "snapshot", messages, cards: cards.list(store).filter((c) => c.status === "pending"), running: current?.runId ?? null };
}

const readBody = (req: http.IncomingMessage) =>
  new Promise<any>((resolve) => {
    let s = "";
    req.on("data", (c) => (s += c));
    req.on("end", () => {
      try {
        resolve(JSON.parse(s || "{}") ?? {});
      } catch {
        resolve({});
      }
    });
  });
const json = (res: http.ServerResponse, body: unknown, status = 200) =>
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));

http
  .createServer(async (req, res) => {
    if (req.method === "POST" && req.url === "/chat") {
      const { id, text } = await readBody(req);
      if (typeof text !== "string" || !text.trim() || (id !== undefined && typeof id !== "string")) return json(res, { error: "text must be a non-empty string; id a string" }, 400);
      const sourceId = id ?? crypto.randomUUID();
      const now = Date.now();
      const { changes } = db
        .prepare("INSERT OR IGNORE INTO events (source, source_id, payload, status, attempts, created_at, updated_at) VALUES ('chat', ?, ?, 'pending', 0, ?, ?)")
        .run(sourceId, JSON.stringify({ text }), now, now);
      const { id: event } = db.prepare("SELECT id FROM events WHERE source = 'chat' AND source_id = ?").get(sourceId) as { id: number };
      if (changes) {
        broadcast({ type: "event", event, source_id: sourceId, text, at: now });
        work().catch(console.error);
      }
      return json(res, { event, duplicate: !changes });
    }
    if (req.method === "POST" && req.url === "/stop") {
      const { run_id } = await readBody(req);
      const hit = !!current && current.runId === run_id;
      if (hit) current!.abort.abort();
      return json(res, { stopped: hit });
    }
    if (req.url === "/stream") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write(`data: ${JSON.stringify(snapshot())}\n\n`);
      clients.add(res);
      req.on("close", () => clients.delete(res));
      return;
    }
    if (req.method === "POST" && req.url === "/approve") {
      const { id, action, text } = await readBody(req);
      let card;
      try {
        card = await cards.answer(store, id, { send: action !== "discard", text: action === "edit" ? text : undefined }, (c, body) =>
          slack
            ? { status: "sent", result: postMessage(slack, bot.owner, c.channel!, body, c.reply_to) }
            : runSend(connectors.slack, "mcp__slack__slack_send_message", { channel_id: c.channel, message: body, ...(c.reply_to ? { thread_ts: c.reply_to } : {}) }),
          jobs.push,
          { start: (c) => jobs.start(c.events!, c.input as Brief), schedule_followup: (c) => scheduleFollowup(db, botDir, bot.timezone, broadcast, c.input as Followup) },
        );
      } catch (err) {
        return json(res, { error: err instanceof Error ? err.message : String(err) }, 503); // memory busy: try again
      }
      if (card) broadcast({ type: "card_updated", card });
      return json(res, card ?? null, card ? 200 : 404);
    }
    if (req.url === "/bot") return json(res, { name: bot.name, memoryMode, slack: realSlack ? "real, read-only" : "fake", connectors: Object.keys(connectors) });
    res.writeHead(200, { "content-type": "text/html" }).end(fs.readFileSync(path.join(root, "index.html")));
  })
  .listen(Number(process.env.PORT ?? 4700), "127.0.0.1", () => {
    console.log(`${bot.name} on http://127.0.0.1:${process.env.PORT ?? 4700}`);
    tick();
    work().catch(console.error);
  });

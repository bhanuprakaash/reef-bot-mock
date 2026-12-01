import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { loadBot, runTurn, type Emit } from "./bot.ts";
import * as cards from "./approvals.ts";
import { ensureMemory, loadSlack, postMessage } from "./tools.ts";

const root = path.join(import.meta.dirname, "..");
const dataDir = process.env.DATA ?? path.join(root, "data");
const botDir = process.env.BOT_DIR ?? path.join(root, "bots", process.env.BOT ?? "catchup");
const bot = loadBot(botDir);
const memoryDir = path.join(botDir, "memory");
ensureMemory(memoryDir);
const store = { dir: path.join(dataDir, "approvals"), memoryDir, owner: bot.owner };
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
    id INTEGER PRIMARY KEY, run_id TEXT UNIQUE, prompt TEXT, reply TEXT, meta TEXT, created_at INTEGER
  );
`);
if (process.env.FRESH) db.exec("DELETE FROM events; DELETE FROM outbox");
// Left "running" by a server that died: run again, or give up after 3 tries.
db.prepare(
  `UPDATE events SET status = IIF(attempts >= 3, 'failed', 'pending'), run_id = IIF(attempts >= 3, run_id, NULL),
     error = IIF(attempts >= 3, 'gave up after 3 attempts', error), updated_at = ? WHERE status = 'running'`,
).run(Date.now());
cards.recover(store);

const realSlack = process.env.SLACK === "real";
const slack = realSlack ? null : loadSlack(path.join(root, "fixtures", "slack.json"));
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
  save_progress: () => "Saving a draft…",
  drop_progress: () => "Removing a draft…",
  send_message: (i) => `Preparing a message to ${channel(i)} for your approval…`,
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

let working = false;
async function work() {
  if (working) return;
  working = true;
  try {
    for (;;) {
      const runId = crypto.randomUUID();
      let rows: { id: number; payload: string }[] = [];
      transaction(() => {
        rows = db.prepare("SELECT id, payload FROM events WHERE status = 'pending' ORDER BY id").all() as typeof rows;
        db.prepare("UPDATE events SET status = 'running', run_id = ?, attempts = attempts + 1, updated_at = ? WHERE status = 'pending'").run(runId, Date.now());
      });
      if (!rows.length) return;
      await run(runId, rows);
    }
  } finally {
    working = false;
  }
}

async function run(runId: string, rows: { id: number; payload: string }[]) {
  const abort = new AbortController();
  current = { runId, abort };
  broadcast({ type: "run_start", run_id: runId, events: rows.map((r) => r.id) });
  const started = Date.now();
  let reply = "";
  let committed: { ids: string[]; text: string; meta: Record<string, number> } | undefined;
  const emit: Emit = (e) => {
    if (e.type === "text") reply += e.text;
    if (e.type === "tool") broadcast({ type: "status", text: sentence(String(e.name), e.input) });
    else if (e.type !== "update") broadcast(e);
  };
  try {
    const { lines, ids } = cards.outcomes(store);
    const texts = rows.map((r) => JSON.parse(r.payload).text).join("\n\n");
    const prompt = lines ? `${lines}\n\n${texts}` : texts;
    const prev = session;
    const history = (db.prepare("SELECT prompt, reply FROM outbox ORDER BY id DESC LIMIT 5").all() as { prompt: string; reply: string }[])
      .reverse()
      .map((r) => ({ say: r.prompt, reply: r.reply }));
    const { sessionId, log, result } = await runTurn({
      bot,
      botDir,
      memoryDir,
      memoryMode,
      slack,
      sessionId: prev?.id,
      history,
      prompt,
      pending: cards.pendingBlock(store),
      emit,
      signal: abort.signal,
      approve: (id, tool, input) => {
        cards.create(store, id, input);
        emit({ type: "approval", id, tool, input });
      },
    });
    // total_cost_usd is the session's running total: subtract only when the session was resumed.
    const usd = (result?.total_cost_usd ?? 0) - (sessionId === prev?.id ? prev.usd : 0);
    fs.appendFileSync(runsFile, JSON.stringify({ at: new Date().toISOString(), run_id: runId, prompt, memoryMode, model: bot.model, usd, log }) + "\n");
    if (abort.signal.aborted) throw new Error("stopped");
    if (result?.subtype !== "success") throw new Error(result?.subtype ?? "no result");
    if (result.is_error) throw new Error(result.result || "error");
    const meta = { usd, ms: Date.now() - started, turns: result.num_turns };
    const text: string = result.result || reply;
    transaction(() => {
      db.prepare("INSERT INTO outbox (run_id, prompt, reply, meta, created_at) VALUES (?, ?, ?, ?, ?)").run(runId, prompt, text, JSON.stringify(meta), Date.now());
      const { changes } = db.prepare("UPDATE events SET status = 'done', updated_at = ? WHERE run_id = ?").run(Date.now(), runId);
      if (changes !== rows.length) throw new Error(`committed ${changes} of ${rows.length} events`);
    });
    if (sessionId) session = { id: sessionId, usd: result.total_cost_usd };
    committed = { ids, text, meta };
  } catch (err) {
    session = undefined;
    const error = abort.signal.aborted ? "stopped" : err instanceof Error ? err.message : String(err);
    db.prepare("UPDATE events SET status = 'failed', error = ?, updated_at = ? WHERE run_id = ? AND status = 'running'").run(error, Date.now(), runId);
    broadcast({ type: "failed", run_id: runId, error });
  } finally {
    current = undefined;
  }
  if (!committed) return;
  cards.markHeard(store, committed.ids);
  broadcast({ type: "commit", run_id: runId, reply: committed.text, ...committed.meta });
}

function snapshot() {
  const events = db.prepare("SELECT payload, status, error, created_at FROM events ORDER BY id DESC LIMIT 40").all() as any[];
  const replies = db.prepare("SELECT reply, meta, created_at FROM outbox ORDER BY id DESC LIMIT 40").all() as any[];
  const messages = [
    ...events.map((e) => ({ who: "you", text: JSON.parse(e.payload).text, status: e.status, error: e.error, at: e.created_at })),
    ...replies.map((r) => ({ who: "bot", reply: r.reply, meta: JSON.parse(r.meta), at: r.created_at })),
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
      const card = cards.answer(store, id, { send: action !== "discard", text: action === "edit" ? text : undefined }, (c, body) =>
        postMessage(slack!, bot.owner, c.channel, body, c.reply_to),
      );
      return json(res, card ?? null, card ? 200 : 404);
    }
    if (req.url === "/cards") return json(res, cards.list(store).filter((c) => c.status === "pending"));
    if (req.url === "/bot") return json(res, { name: bot.name, memoryMode, slack: realSlack ? "real, read-only" : "fake" });
    res.writeHead(200, { "content-type": "text/html" }).end(fs.readFileSync(path.join(root, "index.html")));
  })
  .listen(Number(process.env.PORT ?? 4700), "127.0.0.1", () => {
    console.log(`${bot.name} on http://127.0.0.1:${process.env.PORT ?? 4700}`);
    work().catch(console.error);
  });

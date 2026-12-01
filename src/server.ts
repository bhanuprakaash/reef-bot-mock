import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { loadBot, runTurn, type Emit, type Exchange } from "./bot.ts";
import * as cards from "./approvals.ts";
import { ensureMemory, loadSlack, postMessage } from "./tools.ts";

const root = path.join(import.meta.dirname, "..");
const botDir = path.join(root, "bots", process.env.BOT ?? "catchup");
const bot = loadBot(botDir);
const memoryDir = path.join(botDir, "memory");
ensureMemory(memoryDir);
const store = { dir: path.join(root, "data", "approvals"), memoryDir, owner: bot.owner };
cards.recover(store);
const memoryMode: string = process.env.MEMORY ?? bot.memoryMode;
const runsFile = path.join(root, "data", "runs.jsonl");
fs.mkdirSync(path.dirname(runsFile), { recursive: true });

const realSlack = process.env.SLACK === "real";
const slack = realSlack ? null : loadSlack(path.join(root, "fixtures", "slack.json"));
const sessions = new Map<string, { id: string; usd: number }>(); // thread id -> SDK session, its cost so far
const histories = new Map<string, Exchange[]>(); // thread id -> its exchanges, for a new session

async function chat(thread: string, text: string, emit: Emit, signal: AbortSignal) {
  const told = cards.outcomes(store);
  const prompt = told ? `${told}\n\n${text}` : text;
  const started = Date.now();
  const prev = sessions.get(thread);
  const history = histories.get(thread) ?? [];
  let reply = "";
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
    emit: (e) => {
      if (e.type === "text") reply += e.text;
      emit(e);
    },
    signal,
    approve: (id, tool, input) => {
      cards.create(store, id, thread, input);
      emit({ type: "approval", id, tool, input });
    },
  });
  // total_cost_usd is the session's running total: subtract only when the session was resumed.
  const usd = (result?.total_cost_usd ?? 0) - (sessionId === prev?.id ? prev.usd : 0);
  if (sessionId) sessions.set(thread, { id: sessionId, usd: result?.total_cost_usd ?? 0 });
  histories.set(thread, [...history, { say: prompt, reply: (result as { result?: string } | undefined)?.result || reply }]);
  emit({ type: "done", ok: result?.subtype === "success", ms: Date.now() - started, usd, turns: result?.num_turns });
  fs.appendFileSync(runsFile, JSON.stringify({ at: new Date().toISOString(), thread, prompt, memoryMode, model: bot.model, usd, log }) + "\n");
}

const readBody = (req: http.IncomingMessage) =>
  new Promise<any>((resolve) => {
    let s = "";
    req.on("data", (c) => (s += c));
    req.on("end", () => resolve(s ? JSON.parse(s) : {}));
  });

http
  .createServer(async (req, res) => {
    if (req.method === "POST" && req.url === "/chat") {
      const { thread, text } = await readBody(req);
      res.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-cache" });
      const abort = new AbortController();
      res.on("close", () => abort.abort());
      const emit = (e: Record<string, unknown>) => res.write(JSON.stringify(e) + "\n");
      try {
        await chat(thread, text, emit, abort.signal);
      } catch (err) {
        emit({ type: "error", message: err instanceof Error ? err.message : String(err) });
      }
      res.end();
      return;
    }
    if (req.method === "POST" && req.url === "/approve") {
      const { id, action, text } = await readBody(req);
      const card = cards.answer(store, id, { send: action !== "discard", text: action === "edit" ? text : undefined }, (c, body) =>
        postMessage(slack!, bot.owner, c.channel, body, c.reply_to),
      );
      res.writeHead(card ? 200 : 404, { "content-type": "application/json" }).end(JSON.stringify(card ?? null));
      return;
    }
    if (req.url === "/cards") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(cards.list(store).filter((c) => c.status === "pending")));
      return;
    }
    if (req.url === "/bot") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ name: bot.name, memoryMode, slack: realSlack ? "real, read-only" : "fake" }));
      return;
    }
    res.writeHead(200, { "content-type": "text/html" }).end(fs.readFileSync(path.join(root, "index.html")));
  })
  .listen(Number(process.env.PORT ?? 4700), "127.0.0.1", () => console.log(`${bot.name} on http://127.0.0.1:${process.env.PORT ?? 4700}`));

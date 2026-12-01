// Worker tests: node test/worker.ts
// Starts src/server.ts as a child on temp data and bot folders, and drives it over HTTP and SSE with
// real model calls. The bot's real memory is never touched (checked by hash).
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { seed } from "./scenarios.ts";

const root = path.join(import.meta.dirname, "..");
const realBot = path.join(root, "bots", "catchup");
const realMemory = path.join(realBot, "memory");

const hashDir = (dir: string) => {
  const h = crypto.createHash("sha1");
  if (fs.existsSync(dir))
    for (const f of (fs.readdirSync(dir, { recursive: true }) as string[]).sort())
      if (fs.statSync(path.join(dir, f)).isFile()) h.update(f + fs.readFileSync(path.join(dir, f), "utf8"));
  return h.digest("hex");
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const temps: string[] = [];
const servers = new Set<ChildProcess>();

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => resolve(port));
    });
  });

// A temp data folder and a temp copy of the catch-up bot with seeded memory.
function folders() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "reef-worker-"));
  temps.push(dir);
  const bot = path.join(dir, "bot");
  fs.mkdirSync(path.join(bot, "memory"), { recursive: true });
  for (const f of ["bot.json", "persona.md"]) fs.copyFileSync(path.join(realBot, f), path.join(bot, f));
  for (const [f, body] of Object.entries(seed)) fs.writeFileSync(path.join(bot, "memory", f), body);
  return { data: path.join(dir, "data"), bot };
}
type Folders = ReturnType<typeof folders>;

// Detached, so the whole process group (the claude child too) can be killed at once.
async function start(f: Folders) {
  const port = await freePort();
  const env = { ...process.env };
  for (const k of ["SLACK", "FRESH", "MEMORY", "DATA", "BOT_DIR", "PORT"]) delete env[k];
  const child = spawn("node", [path.join(root, "src", "server.ts")], {
    detached: true,
    env: { ...env, PORT: String(port), DATA: f.data, BOT_DIR: f.bot },
    stdio: ["ignore", "ignore", "inherit"],
  });
  servers.add(child);
  for (let i = 0; i < 100; i++) {
    if (await fetch(`http://127.0.0.1:${port}/bot`).then((r) => r.ok, () => false)) break;
    await sleep(100);
  }
  const url = (p: string) => `http://127.0.0.1:${port}${p}`;
  const post = async (p: string, body: unknown = {}) => (await fetch(url(p), { method: "POST", body: JSON.stringify(body) })).json() as Promise<any>;
  const msgs: any[] = [];
  const abort = new AbortController();
  fetch(url("/stream"), { signal: abort.signal })
    .then(async (res) => {
      let buf = "";
      for await (const chunk of res.body!.pipeThrough(new TextDecoderStream()) as any) {
        buf += chunk;
        for (let i; (i = buf.indexOf("\n\n")) >= 0; buf = buf.slice(i + 2)) msgs.push(JSON.parse(buf.slice(buf.indexOf("data: ") + 6, i)));
      }
    })
    .catch(() => {});
  // The nth message of a type, once it has arrived.
  const next = async (type: string, n = 1, ms = 180_000) => {
    for (const t = Date.now(); Date.now() - t < ms; await sleep(50)) {
      const hits = msgs.filter((m) => m.type === type);
      if (hits.length >= n) return hits[n - 1];
    }
    throw new Error(`no ${type} #${n} within ${ms / 1000}s`);
  };
  const kill = () => {
    abort.abort();
    try {
      process.kill(-child.pid!, "SIGKILL");
    } catch {}
    servers.delete(child);
  };
  return { url, post, msgs, next, kill, child };
}

// Reads bot.db straight from disk.
function rows(f: Folders, sql: string): any[] {
  const db = new DatabaseSync(path.join(f.data, "bot.db"), { readOnly: true });
  try {
    return db.prepare(sql).all() as any[];
  } finally {
    db.close();
  }
}
const status = (f: Folders) => rows(f, "SELECT id, status, attempts FROM events ORDER BY id");

async function until(fn: () => boolean, ms = 180_000) {
  for (const t = Date.now(); Date.now() - t < ms; await sleep(100)) if (fn()) return;
  throw new Error("timed out");
}

const tests: [string, () => Promise<void>][] = [
  [
    "batching: a message sent during a run waits, then runs with the others",
    async () => {
      const f = folders();
      const s = await start(f);
      const a = await s.post("/chat", { id: "a", text: "What did I promise Priya?" });
      const run1 = await s.next("run_start", 1);
      assert.deepEqual(run1.events, [a.event]);
      const b = await s.post("/chat", { id: "b", text: "Who is Priya?" });
      const c = await s.post("/chat", { id: "c", text: "Keep it short." });
      assert.deepEqual(
        status(f).map((e) => e.status),
        ["running", "pending", "pending"],
      );
      assert.equal(rows(f, "SELECT id FROM outbox").length, 0);
      await s.next("commit", 2);
      assert.deepEqual((await s.next("run_start", 2)).events, [b.event, c.event]);
      await sleep(1500);
      assert.equal(s.msgs.filter((m) => m.type === "run_start").length, 2);
      assert.equal(rows(f, "SELECT id FROM outbox").length, 2);
      assert.deepEqual(status(f).map((e) => e.status), ["done", "done", "done"]);
      assert.match(rows(f, "SELECT prompt FROM outbox ORDER BY id")[1].prompt, /Who is Priya\?\n\nKeep it short\./);
      s.kill();
    },
  ],
  [
    "crash: a run killed before its commit runs again, one reply",
    async () => {
      const f = folders();
      let s = await start(f);
      await s.post("/chat", { id: "k", text: "What did I promise Priya?" });
      await s.next("text");
      s.kill();
      assert.equal(rows(f, "SELECT id FROM outbox").length, 0);
      assert.equal(status(f)[0].status, "running");
      s = await start(f);
      await until(() => status(f)[0].status === "done");
      assert.equal(rows(f, "SELECT id FROM outbox").length, 1);
      assert.equal(status(f)[0].attempts, 2);
      s.kill();
    },
  ],
  [
    "duplicates: the same id twice is one event and one run",
    async () => {
      const f = folders();
      const s = await start(f);
      const first = await s.post("/chat", { id: "d", text: "What did I promise Priya?" });
      const second = await s.post("/chat", { id: "d", text: "What did I promise Priya?" });
      assert.equal(first.duplicate, false);
      assert.equal(second.duplicate, true);
      assert.equal(second.event, first.event);
      await s.next("commit");
      await sleep(1500);
      assert.equal(rows(f, "SELECT id FROM events").length, 1);
      assert.equal(s.msgs.filter((m) => m.type === "run_start").length, 1);
      assert.equal(rows(f, "SELECT id FROM outbox").length, 1);
      s.kill();
    },
  ],
  [
    "stop: a stopped run is failed and never retried",
    async () => {
      const f = folders();
      let s = await start(f);
      await s.post("/chat", { id: "x", text: "What did I promise Priya?" });
      const { run_id } = await s.next("run_start");
      await s.next("status");
      assert.equal((await s.post("/stop", { run_id })).stopped, true);
      await s.next("failed", 1, 5000);
      await sleep(1500);
      const after = s.msgs.slice(s.msgs.findIndex((m) => m.type === "failed") + 1);
      assert.deepEqual(after.filter((m) => ["text", "status", "commit"].includes(m.type)), []);
      assert.equal(status(f)[0].status, "failed");
      assert.equal(rows(f, "SELECT id FROM outbox").length, 0);
      s.kill();
      s = await start(f);
      await sleep(3000);
      assert.equal(status(f)[0].status, "failed");
      assert.equal(s.msgs.filter((m) => m.type === "run_start").length, 0);
      assert.equal(rows(f, "SELECT id FROM outbox").length, 0);
      s.kill();
    },
  ],
  [
    "update: an approval outcome survives a crash and is told once",
    async () => {
      const f = folders();
      fs.mkdirSync(path.join(f.data, "approvals"), { recursive: true });
      const cardFile = path.join(f.data, "approvals", "c1.json");
      const card = () => JSON.parse(fs.readFileSync(cardFile, "utf8"));
      fs.writeFileSync(cardFile, JSON.stringify({ id: "c1", at: new Date().toISOString(), channel: "#eng", text: "x", status: "discarded", told: false }));
      let s = await start(f);
      await s.post("/chat", { id: "u", text: "What did I promise Priya?" });
      await s.next("text");
      s.kill();
      assert.equal(card().told, false);
      s = await start(f);
      await s.next("commit");
      assert.match(rows(f, "SELECT prompt FROM outbox")[0].prompt, /\[Update:/);
      assert.equal(card().told, true);
      s.kill();
    },
  ],
  [
    "attempts: an event left running a 3rd time fails without a model call",
    async () => {
      const f = folders();
      let s = await start(f);
      s.kill();
      const db = new DatabaseSync(path.join(f.data, "bot.db"));
      db.prepare("INSERT INTO events (source, source_id, payload, status, run_id, attempts, created_at, updated_at) VALUES ('chat', 'g', ?, 'running', 'old', 3, 1, 1)").run(JSON.stringify({ text: "x" }));
      db.close();
      s = await start(f);
      await sleep(2000);
      assert.equal(status(f)[0].status, "failed");
      assert.match(rows(f, "SELECT error FROM events")[0].error, /3 attempts/);
      assert.equal(s.msgs.filter((m) => m.type === "run_start").length, 0);
      s.kill();
    },
  ],
  [
    "bad input: a /chat body without text, or not JSON, is a 400 and stores nothing",
    async () => {
      const f = folders();
      const s = await start(f);
      for (const body of ["{}", "{nope"]) assert.equal((await fetch(s.url("/chat"), { method: "POST", body })).status, 400);
      assert.equal((await fetch(s.url("/bot"))).status, 200);
      assert.equal(rows(f, "SELECT id FROM events").length, 0);
      s.kill();
    },
  ],
];

const before = hashDir(realMemory);
let failed = 0;
try {
  for (const [name, fn] of tests) {
    try {
      await fn();
      console.log(`PASS ${name}`);
    } catch (e) {
      failed++;
      console.log(`FAIL ${name}: ${e instanceof Error ? e.message : e}`);
    }
  }
} finally {
  for (const s of servers) {
    try {
      process.kill(-s.pid!, "SIGKILL");
    } catch {}
  }
  for (const d of temps) fs.rmSync(d, { recursive: true, force: true });
}
if (hashDir(realMemory) !== before) {
  failed++;
  console.log("FAIL real memory changed");
} else console.log("PASS real memory untouched");
process.exit(failed ? 1 : 0);

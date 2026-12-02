// Replays the owner's last days of real Slack, read-only: node test/replay.ts [days=7] [--tidy]
// Each day: the morning brief at 08:30, one chat at 18:30, and with --tidy the memory tidy after it. Every
// message says what time it stands for and asks for reads that end then. The server restarts each day,
// so each day starts new sessions. Its own folders under data/replay/ (git-ignored, never committed);
// the real memory is hashed before and after.
import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { loadBot, localDate, stamp, zoned } from "../src/bot.ts";

const root = path.join(import.meta.dirname, "..");
const days = Number(process.argv[2] ?? 7);
const tidy = process.argv.includes("--tidy");
const realBot = path.join(root, "bots", "catchup");
const tz = loadBot(realBot).timezone;
const out = path.join(root, "data", "replay", `${tidy ? "tidy" : "plain"}-${new Date().toISOString().replace(/[:.]/g, "-")}`);
const data = path.join(out, "data");
const botDir = path.join(out, "bot");
const shared = path.join(out, "shared");
fs.mkdirSync(path.join(botDir, "memory"), { recursive: true });
fs.copyFileSync(path.join(realBot, "persona.md"), path.join(botDir, "persona.md"));
const json = JSON.parse(fs.readFileSync(path.join(realBot, "bot.json"), "utf8"));
const brief = json.routines.find((r: any) => r.name === "morning-brief").prompt;

const hashDirs = (...dirs: string[]) => {
  const h = crypto.createHash("sha1");
  for (const dir of dirs)
    if (fs.existsSync(dir))
      for (const f of (fs.readdirSync(dir, { recursive: true }) as string[]).sort())
        if (fs.statSync(path.join(dir, f)).isFile()) h.update(dir + f + fs.readFileSync(path.join(dir, f)));
  return h.digest("hex");
};
const real = [path.join(realBot, "memory"), path.join(root, "memory")];
const before = hashDirs(...real);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const freePort = () =>
  new Promise<number>((resolve) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => resolve(port));
    });
  });
const sql = (q: string, ...args: any[]) => {
  const db = new DatabaseSync(path.join(data, "bot.db"));
  try {
    return /^\s*select/i.test(q) ? (db.prepare(q).all(...args) as any[]) : (db.prepare(q).run(...args), []);
  } finally {
    db.close();
  }
};
// Waits until n events are finished (done or failed).
const finished = async (n: number) => {
  for (const t = Date.now(); Date.now() - t < 900_000; await sleep(1000))
    if (sql("SELECT COUNT(*) AS n FROM events WHERE status IN ('done', 'failed')")[0].n >= n) return;
  throw new Error(`event ${n} didn't finish`);
};

async function start() {
  const port = await freePort();
  const env = { ...process.env };
  for (const k of ["FRESH", "MEMORY", "SESSION", "SLACK_FIXTURE", "GMAIL_FIXTURE", "BOT_TZ", "TIMER_GRACE_MIN"]) delete env[k];
  const child: ChildProcess = spawn("node", [path.join(root, "src", "server.ts")], {
    detached: true,
    env: { ...env, CONNECTORS: path.join(root, "connectors.json"), PORT: String(port), DATA: data, BOT_DIR: botDir, SHARED_MEMORY_DIR: shared, BOT_MEMORY_DIR: path.join(botDir, "memory"), TIMER_POLL_MS: "500" },
    stdio: ["ignore", "ignore", "inherit"],
  });
  for (let i = 0; i < 100 && !(await fetch(`http://127.0.0.1:${port}/bot`).then((r) => r.ok, () => false)); i++) await sleep(100);
  return { port, kill: () => process.kill(-child.pid!, "SIGKILL") };
}

const note = (at: number) =>
  `[Replay: it is ${stamp(at, tz)}. Treat that as now, not the date the system gives. Read only what happened before then: pass latest (Slack ts ${Math.floor(at / 1000)}.000000) to reads and before (${Math.floor(at / 1000)}) to searches.]`;

let events = 0;
let prevBrief: number | undefined;
try {
  for (let i = days; i >= 1; i--) {
    const day = localDate(Date.now() - i * 86_400_000, tz);
    const briefAt = zoned(`${day} 08:30`, tz)!;
    const eveningAt = zoned(`${day} 18:30`, tz)!;
    fs.writeFileSync(path.join(botDir, "bot.json"), JSON.stringify({ ...json, routines: [{ name: "morning-brief", schedule: "daily 08:30", prompt: `${note(briefAt)}\n${brief}` }] }));
    const s = await start();
    sql("INSERT OR REPLACE INTO bookmarks (source, since, updated_at) VALUES ('slack', ?, ?)", prevBrief ?? briefAt - 86_400_000, Date.now());
    prevBrief = briefAt;
    sql("UPDATE timers SET next_run_at = ? WHERE id = 'routine:morning-brief'", Date.now());
    await finished(++events);
    await fetch(`http://127.0.0.1:${s.port}/chat`, {
      method: "POST",
      body: JSON.stringify({ id: `replay-${day}`, text: `${note(eveningAt)}\nWhat's still waiting on me, and what did I promise that's due soon?` }),
    });
    await finished(++events);
    if (tidy) {
      sql("UPDATE timers SET next_run_at = ? WHERE id = 'system:tidy-memory'", Date.now());
      await finished(++events);
    }
    s.kill();
    console.log(`${day}: ${sql("SELECT status FROM events ORDER BY id").slice(-(tidy ? 3 : 2)).map((e) => e.status).join(", ")}`);
  }
} finally {
  const after = hashDirs(...real);
  console.log(`real memory untouched: ${after === before ? "yes" : "NO"}`);
}

// Per run: the day it stands for, peak tokens (largest model call), cost; memory after it.
const rows = fs.readFileSync(path.join(data, "runs.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
const sent = (u: any) => u.input_tokens + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
const total = (m: Record<string, number>) => Object.values(m).reduce((a, b) => a + b, 0);
console.log(`\n${out}\nrun                     peak tokens   usd   shared bytes  bot bytes  me.md  people.md  loops.md  done.md`);
rows.forEach((r, n) => {
  const what = r.label ?? (r.source === "timer" ? "brief" : "chat");
  const peak = Math.max(0, ...r.log.filter((m: any) => m.type === "assistant" && m.message?.usage).map((m: any) => sent(m.message.usage)));
  const m = r.memory;
  console.log(
    `${String(n + 1).padStart(2)} ${what.padEnd(20)} ${String(peak).padStart(8)} ${r.usd.toFixed(3).padStart(7)} ${String(total(m.shared)).padStart(10)} ${String(total(m.bot)).padStart(10)} ${String(m.shared["me.md"] ?? 0).padStart(6)} ${String(m.shared["people.md"] ?? 0).padStart(10)} ${String(m.bot["loops.md"] ?? 0).padStart(9)} ${String(m.bot["done.md"] ?? 0).padStart(8)}`,
  );
});

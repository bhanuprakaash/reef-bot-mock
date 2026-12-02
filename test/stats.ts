// Numbers from a stored run log: node test/stats.ts [runs.jsonl] (default data/real/runs.jsonl).
// Peak tokens per run (the largest model call, not the last), runs over ROLL_TOKENS, memory by day.
import fs from "node:fs";
import path from "node:path";

const file = process.argv[2] ?? path.join(import.meta.dirname, "..", "data", "real", "runs.jsonl");
const limit = Number(process.env.ROLL_TOKENS ?? 40_000);
const rows = fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));

// Tokens sent on one model call, counted as src/bot.ts counts a session's size.
const sent = (u: any) => u.input_tokens + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
const peak = (r: any) => Math.max(0, ...(r.log ?? []).filter((m: any) => m.type === "assistant" && m.message?.usage).map((m: any) => sent(m.message.usage)));
const total = (files: Record<string, number> = {}) => Object.values(files).reduce((a, b) => a + b, 0);
const when = (r: any) => r.at.slice(0, 16).replace("T", " ");

const over = rows.filter((r) => peak(r) > limit).length;
const out = [`${file}: ${rows.length} runs, ${over} over ROLL_TOKENS (${limit})`, "", "Peak tokens per run (max over its model calls):"];
for (const r of rows)
  out.push(`${when(r)}  ${String(r.source ?? "-").padEnd(6)}${(r.rolled ? "rolled" : "").padEnd(7)}${String(peak(r)).padStart(6)}${peak(r) > limit ? "  over" : ""}`);

// Rows from before the memory field are left out; a day shows its last run.
const days = new Map<string, any>();
for (const r of rows) if (r.memory) days.set(r.at.slice(0, 10), r.memory);
out.push("", "Memory by day (bytes, the day's last run):", `${"day".padEnd(10)}${"shared".padStart(8)}${"bot".padStart(7)}${"me.md".padStart(7)}`);
for (const [day, m] of days) out.push(`${day}${String(total(m.shared)).padStart(8)}${String(total(m.bot)).padStart(7)}${String(m.shared?.["me.md"] ?? 0).padStart(7)}`);
console.log(out.join("\n"));

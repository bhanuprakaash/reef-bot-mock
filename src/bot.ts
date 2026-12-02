import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { findChannel, gmailServer, knownBlock, memoryFiles, memoryPath, memoryServer, progressBlock, progressServer, sendServer, skillsServer, slackServer, unseen, type Gmail, type Slack } from "./tools.ts";

export type Bot = {
  name: string;
  owner: string;
  slackUser: string;
  model: string;
  effort: string;
  memoryMode: string;
  timezone: string; // the owner's; default: this machine's
  connectors?: string[]; // which of the app's connectors (CONNECTORS file) this bot uses
  routines?: Routine[];
};
export type Routine = { name: string; schedule: string; prompt: string; target?: string; skills?: string[] }; // schedule: "daily 08:30", "weekdays 09:00", "every 30m"
export type Emit = (e: Record<string, unknown>) => void;
// Shows the owner a card; the click does it. Returns why there is no card (a job or follow-up that couldn't go), or nothing.
export type Approve = (id: string, tool: string, input: Record<string, unknown>) => string | void;
// A me.md change as a card; returns why it can't be proposed (the owner declined the same one), or nothing.
export type Propose = (id: string, change: { file: string; old?: string; text: string; date: string }) => string | undefined;

const root = path.join(import.meta.dirname, "..");
// Outside any repo: the SDK's environment block names this folder and its git state.
const workDir = path.join(os.tmpdir(), "reef-bot-work");
fs.mkdirSync(workDir, { recursive: true });

export const loadBot = (botDir: string): Bot => {
  const bot = JSON.parse(fs.readFileSync(path.join(botDir, "bot.json"), "utf8"));
  return { ...bot, timezone: process.env.BOT_TZ ?? bot.timezone ?? systemZone() };
};

// ---- The owner's clock: dates and times in their time zone (bot.json `timezone`) ------------------

export const systemZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
const parts = (ms: number, tz: string) =>
  Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", weekday: "short", hourCycle: "h23" })
      .formatToParts(ms)
      .map((p) => [p.type, p.value]),
  );
// The owner's calendar date, e.g. 2026-12-01. A UTC date is a day off in an early-morning run east of UTC.
export const localDate = (ms: number, tz: string) => {
  const p = parts(ms, tz);
  return `${p.year}-${p.month}-${p.day}`;
};
export const localTime = (ms: number, tz: string) => {
  const p = parts(ms, tz);
  return `${p.hour}:${p.minute}`;
};
// "Tue, Dec 1, 2026, 08:05 GMT+5:30 (Asia/Kolkata)"
export const stamp = (ms: number, tz: string) => {
  const day = new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short", month: "short", day: "numeric", year: "numeric" }).format(ms);
  const zone = new Intl.DateTimeFormat("en-US", { timeZone: tz, timeZoneName: "short" }).formatToParts(ms).find((p) => p.type === "timeZoneName")?.value;
  return `${day}, ${localTime(ms, tz)} ${zone} (${tz})`;
};
const offset = (ms: number, tz: string) => {
  const p = parts(ms, tz);
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - Math.floor(ms / 1000) * 1000;
};
// "2026-12-02 09:00" (or ISO without a zone) in the owner's zone, or ISO with a zone → epoch ms. Undefined if unreadable.
export function zoned(local: string, tz: string) {
  const m = local.trim().match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?$/);
  if (!m) {
    const t = /(Z|[+-]\d{2}:?\d{2})$/.test(local.trim()) ? Date.parse(local) : NaN;
    return Number.isNaN(t) ? undefined : t;
  }
  const guess = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
  return guess - offset(guess - offset(guess, tz), tz);
}
// A schedule's slot length, for the stale cap: a day for daily and weekdays, N minutes for "every Nm".
export const interval = (schedule: string) => (/^every (\d+)m$/.test(schedule) ? Number(schedule.match(/\d+/)![0]) * 60_000 : 86_400_000);
// The first slot of `schedule` strictly after `after`. "every Nm" counts from `from` (its last slot).
export function nextSlot(schedule: string, after: number, tz: string, from = after) {
  const every = schedule.match(/^every (\d+)m$/);
  if (every) {
    const n = Number(every[1]) * 60_000;
    return from + (Math.floor((after - from) / n) + 1) * n;
  }
  const m = schedule.match(/^(daily|weekdays) (\d{2}:\d{2})$/);
  if (!m) throw new Error(`bad schedule: ${schedule}`);
  const [y, mo, d] = localDate(after, tz).split("-").map(Number);
  for (let i = 0; i < 9; i++) {
    const day = new Date(Date.UTC(y, mo - 1, d + i)).toISOString().slice(0, 10);
    const t = zoned(`${day} ${m[2]}`, tz)!;
    if (t <= after || (m[1] === "weekdays" && ["Sat", "Sun"].includes(parts(t, tz).weekday))) continue;
    return t;
  }
  throw new Error(`no slot for ${schedule}`);
}

// Real Slack is the user's Claude Code connector (reuses its stored sign-in). The bot only reads it; a send is a card.
// Known writes are hidden from the model; anything else not on the read list is denied.
const slackReads = new Set(
  "read_channel read_thread read_canvas read_file read_list read_list_comments read_user_profile search_channels search_emojis search_public search_public_and_private search_users list_user_channels list_channel_members get_reactions"
    .split(" ")
    .map((t) => `mcp__slack__slack_${t}`),
);
const slackWrites =
  "send_message send_message_draft schedule_message add_reaction add_list_comment add_list_record create_canvas create_conversation create_list update_canvas update_list update_list_comment update_list_record get_file_upload_url complete_file_upload"
    .split(" ")
    .map((t) => `mcp__slack__slack_${t}`);
// The user's Claude Code connectors (plugins, MCP servers) and their configs, by Claude Code's name.
// The first init message comes before any model call, so stopping there costs no tokens. Configs can carry
// headers: keep them in memory.
export async function discoverConnectors(): Promise<Record<string, any>> {
  const q = query({
    prompt: "hi",
    options: { settingSources: ["user"], tools: [], cwd: workDir, env: { PATH: process.env.PATH, HOME: process.env.HOME, USER: process.env.USER } },
  });
  try {
    for await (const m of q) {
      if (m.type !== "system" || m.subtype !== "init") continue;
      const found = Object.fromEntries((await q.mcpServerStatus()).map((s) => [s.name, s.config]));
      await q.interrupt();
      return found;
    }
  } finally {
    q.close();
  }
  throw new Error("Claude Code reported no connectors");
}
export type SendOutcome = { status: "sent" | "failed" | "maybe_sent"; result: unknown };
export const sameInput = isDeepStrictEqual;
// The owner's click on a send card: one narrow run over the Slack connector's config that may call `tool` once, with
// exactly `input`. The outcome comes from the stream, never from what the model says.
export async function runSend(config: any, tool: string, input: Record<string, unknown>): Promise<SendOutcome> {
  let allowed: string | undefined; // the tool_use id of the one call let through
  let refused = false;
  let reply: { text: string; error: boolean } | undefined;
  const q = query({
    prompt: `Call the tool ${tool} exactly once with exactly this JSON input, then stop. Call nothing else.\n${JSON.stringify(input)}`,
    options: {
      model: "haiku",
      title: "send",
      tools: [],
      settingSources: [],
      strictMcpConfig: true,
      mcpServers: { slack: { ...config, alwaysLoad: true } }, // the one tool must be in the prompt, not behind tool search
      cwd: workDir,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, USER: process.env.USER, ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL },
      canUseTool: async (name, given, { toolUseID }) => {
        if (allowed || name !== tool || !sameInput(given, input)) {
          refused = true;
          return { behavior: "deny", message: "Refused: only the one call the prompt gives is allowed." };
        }
        allowed = toolUseID;
        return { behavior: "allow", updatedInput: given };
      },
    },
  });
  try {
    for await (const m of q) {
      if (m.type === "user" && Array.isArray(m.message.content))
        for (const b of m.message.content)
          if (b.type === "tool_result" && b.tool_use_id === allowed)
            reply = { text: typeof b.content === "string" ? b.content : (b.content ?? []).map((c: any) => c.text ?? "").join("\n"), error: !!b.is_error };
      if (reply || (refused && !allowed)) break;
    }
  } catch {
    // The run ended with an error: what the stream showed so far decides.
  } finally {
    await q.interrupt().catch(() => {});
    q.close();
  }
  if (reply) return { status: reply.error ? "failed" : "sent", result: reply.text };
  if (allowed) return { status: "maybe_sent", result: "the send run ended before Slack answered; check Slack" };
  return { status: "failed", result: "the send run tried a different channel or text, or made no call; nothing was sent" };
}
const needsApproval = new Set(["mcp__slack__send_message", "mcp__send__send_message"]);
// Once a run has read Slack or email, what it starts or schedules may come from someone else's words: these wait for a click.
const heldAfterReading: Record<string, string> = {
  mcp__jobs__start: "Not started yet. This run has read Slack or email, so a card with this job is waiting for {owner}'s answer, and it starts when they click Start. Don't retry, and don't say it started.",
  mcp__timers__schedule_followup: "Not set yet. This run has read Slack or email, so a card with this follow-up is waiting for {owner}'s answer, and it is set when they click Set. Don't retry, and don't say it is set.",
};

// Memory starts a new session's first message, not the system prompt: the SDK caches the system prompt
// as one block, so a memory change there re-bills core and persona. MEMORY_AT=system puts it back.
const memoryAt = process.env.MEMORY_AT ?? "message";
// SESSION=auto: resume the chat's SDK session while it is recent and small; otherwise start a new one
// with memory and the last few exchanges as plain text. The others force one behaviour, to compare:
// resume (always), recent (a new session per message), fresh (a new session per message, memory only).
const sessionMode = process.env.SESSION ?? "auto";
// The prompt cache lasts an hour: after that a resume re-pays for the whole transcript.
const idleLimit = Number(process.env.ROLL_IDLE_MIN ?? 60) * 60_000;
// Tokens sent on the session's last model call. A starting number: every call re-reads all of it.
const sizeLimit = Number(process.env.ROLL_TOKENS ?? 40_000);

function systemPrompt(bot: Bot, botDir: string, memory: string) {
  // No date here: the system prompt is cached for an hour and must not change at midnight. A session's
  // first message carries the time instead ([Now: …], runTurn).
  const fill = (s: string) => s.replaceAll("{owner}", bot.owner);
  return fill(fs.readFileSync(path.join(root, "core.md"), "utf8"))
    .replace("{persona}", fill(fs.readFileSync(path.join(botDir, "persona.md"), "utf8")).trim())
    .replace("{memory}", memory);
}

export type Exchange = { say: string; reply: string; timer?: boolean }; // timer: a routine or follow-up run, not the owner speaking

// What we know about each session: the memory it last saw (something else, a routine or another chat,
// can change memory while it sits idle), when it last ran, how big it was, and the owner's date then.
// No record (a restart): start a new session.
const seen = new Map<string, { files: Record<string, string>; at: number; tokens: number; day: string }>();

export type Turn = {
  bot: Bot;
  botDir: string;
  memoryDir: string; // the bot's own memory
  sharedDir: string; // me.md and people.md, shared by every bot
  memoryMode: string;
  slack: Slack | null; // null: real Slack
  connectors?: Record<string, any>; // the connectors this bot may use, by our source name; configs from discoverConnectors
  gmail?: Gmail; // fake Gmail; none: no email tools
  sessionId?: string;
  history?: Exchange[]; // earlier exchanges in this chat, for a new session
  at?: number; // when this message arrived (default: now); tests move it to let time pass
  prompt: string;
  pending: string; // cards waiting for the owner, for <known>
  emit: Emit;
  approve: Approve;
  propose: Propose;
  signal?: AbortSignal;
  // "5m" for a run nobody resumes (a routine, a follow-up): a 1-hour cache write costs more and no later
  // run reads it. Default "1h", the SDK's.
  cacheTtl?: "5m" | "1h";
  extraMcpServers?: Record<string, any>; // timers, notify_owner
  extraKnown?: string; // more index blocks for <known> (<timers>)
  memoryOnly?: boolean; // the memory tidy: memory tools only, no Slack, progress or others
  log?: any[]; // the SDK messages go here as they come, so a caller can read them after a run that threw
};

// One user message through the bot. Returns the session to resume and the SDK messages.
export async function runTurn(t: Turn) {
  const log: any[] = t.log ?? [];
  let sessionId = t.sessionId;
  const real = t.slack === null;
  const dirs = { shared: t.sharedDir, bot: t.memoryDir };
  const memory = knownBlock(dirs, t.memoryMode) + (t.memoryOnly ? "" : progressBlock(t.memoryDir)) + t.pending + (t.extraKnown ?? "");
  const inMessage = memoryAt === "message";
  const startedAt = Date.now();
  const now = t.at ?? startedAt;
  const touched = new Set<string>(); // memory and progress files this turn's own tools wrote
  let outside = false; // a Slack or Gmail tool has returned a result (not an error) in this run
  const last = t.sessionId ? seen.get(t.sessionId) : undefined;
  // Every file, not only what <known> shows: a file read on demand can change too (scenario 21).
  const files = memoryFiles(dirs);
  const changed = [...new Set([...Object.keys(files), ...Object.keys(last?.files ?? {})])].filter((f) => files[f] !== last?.files[f]).sort();
  // A new day starts a new session: its first message carries the new date.
  const today = localDate(now, t.bot.timezone);
  const live =
    sessionMode === "resume" || (sessionMode === "auto" && !!last && now - last.at < idleLimit && last.tokens < sizeLimit && last.day === today);
  const resume = live ? t.sessionId : undefined;
  const recent =
    !resume && sessionMode !== "fresh" && t.history?.length
      ? `<recent_chat>\nThe last messages of this chat:\n\n${t.history
          .slice(-5)
          .map((e) => (e.timer ? `(${e.say})\nYou: ${e.reply.trim()}` : `${t.bot.owner}: ${e.say}\nYou: ${e.reply.trim()}`))
          .join("\n\n")}\n</recent_chat>\n\n`
      : "";
  const known = !inMessage
    ? ""
    : !resume
      ? `<known>\n${memory}\n</known>\n\n`
      : changed.length
        ? `<known>\nChanged since you last saw them: ${changed.join(", ")}. This copy replaces the earlier one; read a changed file again before relying on what you read before:\n${memory}\n</known>\n\n`
        : "";
  const run = query({
    prompt: `${known}${recent}${resume ? "" : `[Now: ${stamp(now, t.bot.timezone)}]\n`}${t.prompt}`,
    options: {
      model: t.bot.model,
      effort: t.bot.effort as any,
      thinking: { type: "adaptive" },
      systemPrompt: inMessage
        ? systemPrompt(t.bot, t.botDir, "").replace(/\s*<known>\s*<\/known>\s*$/, "\n")
        : systemPrompt(t.bot, t.botDir, memory),
      title: "chat", // our own title: stops the SDK's extra title-generation call
      tools: [],
      settingSources: [],
      strictMcpConfig: true,
      mcpServers: t.memoryOnly
        ? { memory: memoryServer(dirs, t.memoryMode, t.emit, touched, t.bot.timezone) }
        : {
            ...(t.slack ? { slack: slackServer(t.slack, t.bot.slackUser) } : { send: sendServer() }),
            ...(t.gmail ? { gmail: gmailServer(t.gmail) } : {}),
            ...t.connectors,
            memory: memoryServer(dirs, t.memoryMode, t.emit, touched, t.bot.timezone),
            progress: progressServer(t.memoryDir, t.emit, touched),
            skills: skillsServer(t.botDir, t.bot.owner),
            ...t.extraMcpServers,
          },
      disallowedTools: real ? slackWrites : [],
      cwd: workDir,
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        USER: process.env.USER,
        ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL, // set to capture requests (proxy.ts)
        ...(t.cacheTtl === "5m" ? { CLAUDE_CODE_PROMPT_CACHE_TTL: "5m", CLAUDE_CODE_MESSAGES_PROMPT_CACHE_TTL: "5m" } : {}),
      },
      resume,
      includePartialMessages: true,
      hooks: { PostToolUse: [{ matcher: "^mcp__(slack|gmail)__", hooks: [async () => { outside = true; return {}; }] }] },
      canUseTool: async (name, input, { toolUseID }) => {
        if (real && name.startsWith("mcp__slack__") && !slackReads.has(name))
          return { behavior: "deny", message: "Slack is read-only in this test." };
        // me.md is the owner's own: a write to it becomes a card they approve, applied by the click.
        const me = memoryPath(dirs, "me.md");
        if (/^mcp__memory__(remember|edit_memory)$/.test(name) && memoryPath(dirs, String(input.file ?? "")) === me) {
          const edit = name.endsWith("edit_memory");
          if (edit) {
            const count = (fs.existsSync(me) ? fs.readFileSync(me, "utf8") : "").split(String(input.old)).length - 1;
            if (count !== 1) return { behavior: "deny", message: `"old" matched ${count} times in me.md; it must match exactly once` };
          }
          const refused = t.propose(toolUseID, {
            file: "me.md",
            ...(edit ? { old: String(input.old) } : {}),
            text: edit ? String(input.new) : String(input.line).replace(/^- /, ""),
            date: localDate(now, t.bot.timezone),
          });
          if (refused) return { behavior: "deny", message: refused };
          return {
            behavior: "deny",
            message: `Proposed, not written yet: me.md is ${t.bot.owner}'s own, so a change to it is a card they approve, and it's applied when they do. Don't retry.${unseen}`,
          };
        }
        if (outside && name in heldAfterReading) {
          const refused = t.approve(toolUseID, name.replace(/^mcp__\w+__/, ""), input);
          return { behavior: "deny", message: refused ?? heldAfterReading[name].replace("{owner}", t.bot.owner) };
        }
        if (!needsApproval.has(name)) return { behavior: "allow", updatedInput: input };
        // A card is only for a send that can go: the owner shouldn't approve one that then fails.
        if (!real && !findChannel(t.slack!, String(input.channel)))
          return { behavior: "deny", message: `channel_not_found: ${input.channel}. Look it up with list_channels.` };
        t.approve(toolUseID, name.replace(/^mcp__\w+__/, ""), input);
        return {
          behavior: "deny",
          message: `Not sent yet. A card with this message is waiting for ${t.bot.owner}'s answer, and it goes out when they click Send. Don't retry.`,
        };
      },
    },
  });
  t.signal?.addEventListener("abort", () => run.interrupt().catch(() => {}));

  let result: any;
  let tokens = 0;
  for await (const m of run) {
    log.push(m);
    if (m.type === "assistant" && m.message.usage) {
      const u = m.message.usage;
      tokens = u.input_tokens + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
    }
    if (m.type === "system" && m.subtype === "init") sessionId = m.session_id;
    if (m.type === "stream_event" && m.event.type === "content_block_delta" && m.event.delta.type === "text_delta")
      t.emit({ type: "text", text: m.event.delta.text });
    if (m.type === "assistant")
      for (const b of m.message.content)
        if (b.type === "tool_use") t.emit({ type: "tool", name: b.name.replace(/^mcp__/, "").replace("__", "."), input: b.input });
        // Progress updates (thinking display "updates"): the model treats them as seen, so show them.
        else if (b.type === "thinking" && b.thinking) t.emit({ type: "update", text: b.thinking });
    if (m.type === "result") result = m;
  }
  // What the session saw: memory as the turn started, plus the bot's own writes (already in the session as
  // tool calls). A change by another chat during the turn stays unseen. A turn cut off before its first
  // model reply keeps the earlier size. `at` is when the turn ended, not when its message arrived.
  if (sessionId) {
    const after = memoryFiles(dirs);
    const saw = { ...files };
    for (const f of touched) if (f in after) saw[f] = after[f]; else delete saw[f];
    const at = now + (Date.now() - startedAt);
    seen.set(sessionId, { files: saw, at, tokens: tokens || (last?.tokens ?? 0), day: resume && last ? last.day : today });
  }
  return { sessionId, log, result, rolled: !!t.sessionId && !resume, tokens };
}

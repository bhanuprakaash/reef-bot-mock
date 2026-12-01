import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { query, type PermissionResult } from "@anthropic-ai/claude-agent-sdk";
import { dropSentDraft, findChannel, knownBlock, memoryFiles, memoryServer, progressBlock, progressServer, slackServer, type Slack } from "./tools.ts";

export type Bot = { name: string; owner: string; slackUser: string; model: string; effort: string; memoryMode: string };
export type Emit = (e: Record<string, unknown>) => void;
export type Approve = (tool: string, input: Record<string, unknown>) => Promise<PermissionResult>;

const root = path.join(import.meta.dirname, "..");
// Outside any repo: the SDK's environment block names this folder and its git state.
const workDir = path.join(os.tmpdir(), "reef-bot-work");
fs.mkdirSync(workDir, { recursive: true });

export const loadBot = (botDir: string): Bot => JSON.parse(fs.readFileSync(path.join(botDir, "bot.json"), "utf8"));

// SLACK=real: the official Slack MCP (reuses Claude Code's stored sign-in), read-only for testing.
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
const realSlackServer = {
  type: "http" as const,
  url: "https://mcp.slack.com/mcp",
  oauth: { clientId: "1601185624273.8899143856786", callbackPort: 3118 },
  alwaysLoad: true,
};
const needsApproval = new Set(["mcp__slack__send_message"]);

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
  const fill = (s: string) => s.replaceAll("{owner}", bot.owner).replaceAll("{today}", new Date().toDateString());
  return fill(fs.readFileSync(path.join(root, "core.md"), "utf8"))
    .replace("{persona}", fill(fs.readFileSync(path.join(botDir, "persona.md"), "utf8")).trim())
    .replace("{memory}", memory);
}

export type Exchange = { say: string; reply: string };

// What we know about each session: the memory it last saw (something else, a routine or another chat,
// can change memory while it sits idle), when it last ran and how big it was. No record (a restart):
// start a new session.
const seen = new Map<string, { files: Record<string, string>; at: number; tokens: number }>();

export type Turn = {
  bot: Bot;
  botDir: string;
  memoryDir: string;
  memoryMode: string;
  slack: Slack | null; // null: real Slack
  sessionId?: string;
  history?: Exchange[]; // earlier exchanges in this chat, for a new session
  at?: number; // when this message arrived (default: now); tests move it to let time pass
  prompt: string;
  emit: Emit;
  approve: Approve;
  signal?: AbortSignal;
};

// One user message through the bot. Returns the session to resume and the SDK messages.
export async function runTurn(t: Turn) {
  const log: any[] = [];
  let sessionId = t.sessionId;
  const real = t.slack === null;
  const memory = knownBlock(t.memoryDir, t.memoryMode) + progressBlock(t.memoryDir);
  const inMessage = memoryAt === "message";
  const startedAt = Date.now();
  const now = t.at ?? startedAt;
  const touched = new Set<string>(); // memory and progress files this turn's own tools wrote
  const last = t.sessionId ? seen.get(t.sessionId) : undefined;
  // Every file, not only what <known> shows: a file read on demand can change too (scenario 21).
  const files = memoryFiles(t.memoryDir);
  const changed = [...new Set([...Object.keys(files), ...Object.keys(last?.files ?? {})])].filter((f) => files[f] !== last?.files[f]).sort();
  const live =
    sessionMode === "resume" || (sessionMode === "auto" && !!last && now - last.at < idleLimit && last.tokens < sizeLimit);
  const resume = live ? t.sessionId : undefined;
  const recent =
    !resume && sessionMode !== "fresh" && t.history?.length
      ? `<recent_chat>\nThe last messages of this chat:\n\n${t.history
          .slice(-5)
          .map((e) => `${t.bot.owner}: ${e.say}\nYou: ${e.reply.trim()}`)
          .join("\n\n")}\n</recent_chat>\n\n`
      : "";
  const known = !inMessage
    ? ""
    : !resume
      ? `<known>\n${memory}\n</known>\n\n`
      : changed.length
        ? `<known>\nChanged since you last saw them: ${changed.join(", ")}. This copy replaces the earlier one; read a changed file again before relying on what you read before:\n${memory}\n</known>\n\n`
        : "";
  const proposed = new Map<string, string>(); // send's tool call id -> the text the bot proposed
  const run = query({
    prompt: known + recent + t.prompt,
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
      mcpServers: {
        slack: real ? realSlackServer : slackServer(t.slack!, t.bot.slackUser),
        memory: memoryServer(t.memoryDir, t.memoryMode, t.emit, touched),
        progress: progressServer(t.memoryDir, t.emit, touched),
      },
      disallowedTools: real ? slackWrites : [],
      cwd: workDir,
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        USER: process.env.USER,
        ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL, // set to capture requests (proxy.ts)
      },
      resume,
      includePartialMessages: true,
      canUseTool: async (name, input, { toolUseID }) => {
        if (real && name.startsWith("mcp__slack__") && !slackReads.has(name))
          return { behavior: "deny", message: "Slack is read-only in this test." };
        if (!needsApproval.has(name)) return { behavior: "allow", updatedInput: input };
        // A card is only for a send that can go: the owner shouldn't approve one that then fails.
        if (!real && !findChannel(t.slack!, String(input.channel)))
          return { behavior: "deny", message: `channel_not_found: ${input.channel}. Look it up with list_channels.` };
        proposed.set(toolUseID, String(input.text));
        return t.approve(name.replace(/^mcp__\w+__/, ""), input);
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
    if (m.type === "user" && Array.isArray(m.message.content))
      for (const b of m.message.content)
        if (b.type === "tool_result" && !b.is_error && proposed.has(b.tool_use_id))
          for (const r of dropSentDraft(t.memoryDir, proposed.get(b.tool_use_id)!)) {
            touched.add(r.file);
            t.emit({ type: "memory", action: "removed", file: r.file, text: `removed: ${r.about}` });
          }
    if (m.type === "result") result = m;
  }
  // What the session saw: memory as the turn started, plus the bot's own writes (already in the session as
  // tool calls). A change by another chat during the turn stays unseen. A turn cut off before its first
  // model reply keeps the earlier size. `at` is when the turn ended, not when its message arrived.
  if (sessionId) {
    const after = memoryFiles(t.memoryDir);
    const saw = { ...files };
    for (const f of touched) if (f in after) saw[f] = after[f]; else delete saw[f];
    seen.set(sessionId, { files: saw, at: now + (Date.now() - startedAt), tokens: tokens || (last?.tokens ?? 0) });
  }
  return { sessionId, log, result, rolled: !!t.sessionId && !resume, tokens };
}

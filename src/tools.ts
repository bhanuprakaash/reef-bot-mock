import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import type { DatabaseSync } from "node:sqlite";
import { localDate, stamp, zoned } from "./bot.ts";

type Emit = (event: Record<string, unknown>) => void;
type Msg = { ts: string; user: string; text: string; thread?: string };
export type Slack = {
  anchor: string; // the day the snapshot was written for
  fault?: string; // set: every read fails with this error, e.g. "timeout" (tests of a source that's down)
  users: Record<string, string>;
  channels: Record<string, { name: string; private?: boolean; messages: Msg[] }>;
};
type Mail = { ts: string; from: string; to?: string; text: string };
export type Gmail = {
  anchor: string;
  fault?: string;
  threads: Record<string, { subject: string; messages: Mail[] }>;
};

export const text = (value: unknown) => ({
  content: [{ type: "text" as const, text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }],
});
export const fail = (message: string) => ({ ...text(message), isError: true });

// One page of a long text, cut on a line end (a line longer than a page is cut at maxChars). The cursor is a
// character offset as a string.
export function paginateText(text: string, cursor?: string, maxChars = 16_000) {
  const start = cursor === undefined ? 0 : /^\d+$/.test(cursor) ? Number(cursor) : -1;
  if (start < 0 || start > text.length || (start > 0 && start === text.length)) return { error: `bad cursor "${cursor}": use the next_cursor of the last page` };
  let end = Math.min(text.length, start + maxChars);
  const lineEnd = text.lastIndexOf("\n", end - 1) + 1;
  if (end < text.length && lineEnd > start) end = lineEnd;
  return { content: text.slice(start, end), has_more: end < text.length, next_cursor: end < text.length ? String(end) : undefined, total_chars: text.length };
}

// A tool result that is one page of `body`; a body that fits one page is returned as it is. The paging line is
// plain text after the content, not a JSON envelope: that would re-escape the links in it.
export const paged = (body: string, cursor?: string) => {
  const page = paginateText(body, cursor);
  if ("error" in page) return fail(page.error);
  if (page.content === body) return text(body);
  const { content, ...paging } = page;
  return text(`${content}${content.endsWith("\n") ? "" : "\n"}${page.has_more ? "More follows: call this tool again with `cursor` set to next_cursor to read the rest.\n" : ""}paging: ${JSON.stringify(paging)}`);
};
export const cursorParam = z.string().optional().describe("next_cursor from the previous page, to read the rest");

// Timestamps move forward by whole weeks so a snapshot stays recent and weekdays stay true.
const weeksSince = (anchor: string) => {
  const week = 7 * 86400000;
  return Math.max(0, Math.floor((Date.now() - Date.parse(anchor)) / week)) * week;
};
const move = (ts: string, shift: number) => new Date(Date.parse(`${ts}Z`) + shift).toISOString().slice(0, 16);

// Fake Slack: a frozen snapshot so battle tests are repeatable. Sends are kept in memory only.
export function loadSlack(fixture: string): Slack {
  const slack: Slack = JSON.parse(fs.readFileSync(fixture, "utf8"));
  const shift = weeksSince(slack.anchor);
  if (!shift) return slack;
  for (const c of Object.values(slack.channels))
    for (const m of c.messages) {
      m.ts = move(m.ts, shift);
      if (m.thread) m.thread = move(m.thread, shift);
    }
  return slack;
}

export function loadGmail(fixture: string): Gmail {
  const gmail: Gmail = JSON.parse(fs.readFileSync(fixture, "utf8"));
  const shift = weeksSince(gmail.anchor);
  for (const t of Object.values(gmail.threads)) for (const m of t.messages) m.ts = move(m.ts, shift);
  return gmail;
}

// `since` as the tools take it: an ISO date or datetime; one without a zone is UTC, like the fake timestamps.
const sinceMs = (since: string) => Date.parse(/T/.test(since) && !/(Z|[+-]\d\d:?\d\d)$/.test(since) ? `${since}Z` : since);
const after = (ts: string, since?: string) => !since || Date.parse(`${ts}Z`) >= sinceMs(since);
const down = (source: string, fault: string) => fail(`${fault}: ${source} didn't answer; try again later`);

export const findChannel = (slack: Slack, ref: string) =>
  Object.entries(slack.channels).find(([id, c]) => id === ref || c.name === ref.replace(/^#/, ""));

// Shaped like real Slack links (epoch seconds + 6 digits), not like dates the model might "fix".
const link = (channel: string, ts: string) => `https://fake.slack/archives/${channel}/p${Date.parse(`${ts}Z`) / 1000}000100`;

// The fake send. Called by the approval card's click, never by the model directly.
export function postMessage(slack: Slack, owner: string, channel: string, body: string, reply_to?: string) {
  const hit = findChannel(slack, channel);
  if (!hit) return fail(`channel_not_found: ${channel}`);
  const [id, c] = hit;
  // To the second: two messages in one minute must not share a link.
  const ts = new Date().toISOString().slice(0, 19);
  c.messages.push({ ts, user: owner, text: body, ...(reply_to ? { thread: reply_to } : {}) });
  return text({ ok: true, channel: c.name, ts, sent_text: body, link: link(id, ts) });
}

export function slackServer(slack: Slack, owner: string) {
  const name = (id: string) => slack.users[id] ?? id;
  const show = (channel: string, m: Msg) => ({
    ts: m.ts,
    from: name(m.user),
    text: m.text.replace(/<@(\w+)>/g, (_, id) => `@${name(id)}`),
    ...(m.thread ? { reply_to: m.thread } : {}),
    id: `slack:${channel}:${m.thread ?? m.ts}`, // the conversation: a thread's replies share their root's id
    link: link(channel, m.ts),
  });
  const find = (ref: string) => findChannel(slack, ref);
  const readable = () => Object.entries(slack.channels).filter(([, c]) => !c.private);

  return createSdkMcpServer({
    name: "slack",
    alwaysLoad: true,
    tools: [
      tool("list_channels", "List the Slack channels and DMs you can read.", {}, async () =>
        slack.fault ? down("Slack", slack.fault) : text(readable().map(([id, c]) => ({ id, name: c.name, messages: c.messages.length }))),
      ),
      tool(
        "read_channel",
        "Read messages in a channel or DM, oldest first. `since` is an ISO date or datetime.",
        { channel: z.string().describe("channel id or name, e.g. eng"), since: z.string().optional(), cursor: cursorParam },
        async ({ channel, since, cursor }) => {
          if (slack.fault) return down("Slack", slack.fault);
          if (since && Number.isNaN(sinceMs(since))) return fail(`can't read since "${since}": use an ISO date or datetime`);
          const hit = find(channel);
          // Worded like real Slack's MCP errors ("execution_failed: channel_not_found …").
          if (!hit) return fail(`execution_failed: channel_not_found: ${channel}`);
          const [id, c] = hit;
          if (c.private) return fail(`execution_failed: not_in_channel: ${c.name} is private and you're not a member`);
          // One message per line, so a page cut on a line end never splits one.
          const lines = c.messages.filter((m) => after(m.ts, since)).map((m) => JSON.stringify(show(id, m)));
          return paged(lines.length ? lines.join("\n") : "[]", cursor);
        },
      ),
      tool("search", "Search all readable messages for a word or phrase.", { query: z.string() }, async ({ query }) => {
        if (slack.fault) return down("Slack", slack.fault);
        const q = query.toLowerCase();
        const found = readable().flatMap(([id, c]) =>
          c.messages
            .filter((m) => m.text.toLowerCase().includes(q) || name(m.user).toLowerCase().includes(q))
            .map((m) => ({ channel: c.name, ...show(id, m) })),
        );
        return text(found.length ? found : "no messages match");
      }),
      sendMessage(async ({ channel, text: body, reply_to }) => postMessage(slack, owner, channel, body, reply_to)),
    ],
  });
}

const sendMessage = (run: (input: { channel: string; text: string; reply_to?: string }) => Promise<ReturnType<typeof text>>) =>
  tool(
    "send_message",
    "Post a message as the owner, when they ask you to send it. It shows them an approval card and returns \"not sent yet\": the message goes out when they click Send, after your turn. Don't retry, and don't say it was sent.",
    {
      channel: z.string().describe("a channel id, or a user id to DM them, as a read result shows it"),
      text: z.string(),
      reply_to: z.string().optional().describe("ts of the message to reply to in a thread"),
    },
    run,
  );

// A real run's send: the connector's own send tool is hidden, and canUseTool turns this one into a card, so it never runs.
export const sendServer = () =>
  createSdkMcpServer({ name: "send", alwaysLoad: true, tools: [sendMessage(async () => fail("Not sent: this is only ever a card the owner approves."))] });

export function gmailServer(gmail: Gmail) {
  const link = (id: string) => `https://fake.mail/#inbox/${id}`;
  return createSdkMcpServer({
    name: "gmail",
    alwaysLoad: true,
    tools: [
      tool(
        "list_emails",
        "List email threads in the inbox with a message since `since` (ISO date or datetime), newest first.",
        { since: z.string().optional() },
        async ({ since }) => {
          if (gmail.fault) return down("Gmail", gmail.fault);
          if (since && Number.isNaN(sinceMs(since))) return fail(`can't read since "${since}": use an ISO date or datetime`);
          const found = Object.entries(gmail.threads)
            .filter(([, t]) => t.messages.some((m) => after(m.ts, since)))
            .map(([id, t]) => ({ id: `gmail:${id}`, thread_id: id, subject: t.subject, from: t.messages.at(-1)!.from, last: t.messages.at(-1)!.ts, messages: t.messages.length, link: link(id) }))
            .sort((a, b) => b.last.localeCompare(a.last));
          return text(found.length ? found : "no emails since then");
        },
      ),
      tool("read_email", "Read a whole email thread, oldest message first.", { thread_id: z.string() }, async ({ thread_id }) => {
        if (gmail.fault) return down("Gmail", gmail.fault);
        const t = gmail.threads[thread_id.replace(/^gmail:/, "")];
        if (!t) return fail(`thread_not_found: ${thread_id}`);
        const id = thread_id.replace(/^gmail:/, "");
        return text({ id: `gmail:${id}`, thread_id: id, subject: t.subject, messages: t.messages, link: link(id) });
      }),
    ],
  });
}

const fileName = z.string().describe("memory file, e.g. people.md");

// Memory lives in two folders: `shared` (me.md and people.md, the same for every bot) and `bot` (the rest).
export type Dirs = { shared: string; bot: string };
const sharedFiles = new Set(["me.md", "people.md"]);
// The file's name as stored: shared names compared without case, so "Me.md" is me.md.
const archive = /^done\/\d{4}-\d{2}(\.md)?$/i; // done/YYYY-MM.md: done.md's older lines, by month
const memoryName = (file: string) => {
  if (archive.test(file)) return file.replace(/(\.md)?$/i, ".md").toLowerCase();
  const name = path.basename(/\.md$/i.test(file) ? file : `${file}.md`);
  return sharedFiles.has(name.toLowerCase()) ? name.toLowerCase() : name;
};
export const memoryPath = (d: Dirs, file: string) => {
  const name = memoryName(file);
  return path.join(sharedFiles.has(name) ? d.shared : d.bot, name);
};
const botFiles = (d: Dirs) => [
  ...(fs.existsSync(d.bot) ? fs.readdirSync(d.bot).filter((f) => f.endsWith(".md") && !sharedFiles.has(f.toLowerCase())) : []),
  ...(fs.existsSync(path.join(d.bot, "done")) ? fs.readdirSync(path.join(d.bot, "done")).map((f) => `done/${f}`).filter((f) => archive.test(f)) : []),
];
const memoryNames = (d: Dirs) => [...[...sharedFiles].filter((f) => fs.existsSync(path.join(d.shared, f))), ...botFiles(d)].sort();

// One lock for every memory write, in the shared folder, held across the whole read-change-write: two
// bots can write people.md at once. The file holds the writer's pid; a dead writer's lock is taken over.
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    return e.code === "EPERM";
  }
};
export async function locked<T>(d: Dirs, fn: () => T): Promise<T> {
  const lock = path.join(d.shared, ".lock");
  for (const end = Date.now() + 30_000; ; await new Promise((r) => setTimeout(r, 50))) {
    try {
      fs.writeFileSync(lock, String(process.pid), { flag: "wx" });
      break;
    } catch (e: any) {
      if (e.code !== "EEXIST") throw e;
    }
    let pid = 0;
    try {
      pid = Number(fs.readFileSync(lock, "utf8"));
    } catch {} // released in between: try again
    if (pid && !alive(pid)) fs.rmSync(lock, { force: true });
    else if (Date.now() > end) throw new Error("memory is busy (another bot is writing); try again");
  }
  try {
    return fn();
  } finally {
    fs.rmSync(lock, { force: true });
  }
}
// Temp file + rename: a reader never sees half a file.
export const writeMemory = (p: string, body: string) => {
  fs.writeFileSync(`${p}.tmp`, body);
  fs.renameSync(`${p}.tmp`, p);
};

// Ends every memory write's result. The answer used to go missing right here: worked out before the
// save, then a final message that only reported the save (testing.md, "hidden answer").
export const unseen = " The owner hasn't seen anything from this turn yet: the answer to what they asked still goes in your final message, in full.";

export function memoryServer(dirs: Dirs, mode: string, emit: Emit, touched: Set<string>, tz: string) {
  const tools = [
    tool(
      "remember",
      "Save one fact for later as a dated line in a memory file (created if missing). A fact that holds only for a while says until when, as a date: 'Omar Haddad covers billing until 2026-12-14'. On me.md, the owner's own file, the line becomes a card they approve.",
      { file: fileName, line: z.string() },
      async ({ file, line }) => {
        const p = memoryPath(dirs, file);
        // The owner's date, not UTC's: a save at 1am in India is still today there.
        const entry = `- ${localDate(Date.now(), tz)}: ${line.replace(/^- /, "")}`;
        await locked(dirs, () => writeMemory(p, `${fs.existsSync(p) ? fs.readFileSync(p, "utf8") : `# ${path.basename(p, ".md")}\n`}${entry}\n`));
        touched.add(memoryName(file));
        emit({ type: "memory", action: "remember", file: path.basename(p), text: entry });
        return text(`saved to ${path.basename(p)}.${unseen}`);
      },
    ),
    tool(
      "edit_memory",
      "Change or remove text in a memory file. `old` must match exactly once; empty `new` removes it. On me.md, the owner's own file, this is how you propose a change: it becomes a card they approve, and nothing is written until they do.",
      { file: fileName, old: z.string(), new: z.string() },
      async ({ file, old, new: replacement }) => {
        const p = memoryPath(dirs, file);
        const error = await locked(dirs, () => {
          if (!fs.existsSync(p)) return `no memory file ${path.basename(p)}`;
          const body = fs.readFileSync(p, "utf8");
          const count = body.split(old).length - 1;
          if (count !== 1) return `"old" matched ${count} times; it must match exactly once`;
          writeMemory(p, body.replace(old, () => replacement).replace(/\n\n+/g, "\n"));
        });
        if (error) return fail(error);
        touched.add(memoryName(file));
        emit({ type: "memory", action: "edit", file: path.basename(p), text: replacement || `removed: ${old}` });
        return text(`updated ${path.basename(p)}.${unseen}`);
      },
    ),
  ];
  tools.push(
    tool(
      "read_memory",
      "Read a memory file listed in the index. With `query`, you get only its lines that contain it (any case) and the file's first line: for one person or topic in a big file.",
      { file: fileName, query: z.string().optional().describe("e.g. a name: Tomas"), cursor: cursorParam },
      async ({ file, query, cursor }) => readMemory(dirs, file, query, cursor),
    ),
  );
  return createSdkMcpServer({ name: "memory", alwaysLoad: true, tools });
}

export function readMemory(d: Dirs, file: string, query?: string, cursor?: string) {
  const p = memoryPath(d, file);
  if (!fs.existsSync(p)) return fail(`no memory file ${memoryName(file)}`);
  const body = fs.readFileSync(p, "utf8");
  if (!query) return paged(body, cursor);
  const [head, ...lines] = body.trimEnd().split("\n");
  return paged([head, ...lines.filter((l) => l.toLowerCase().includes(query.toLowerCase()))].join("\n"), cursor);
}

// done.md keeps the last 30 days; an older line moves to done/YYYY-MM.md by its date. Rolling, not by
// calendar month, so a re-check on the 1st still sees yesterday's closures. A line without a date stays.
export async function rollDone(d: Dirs, now: number, tz: string) {
  const from = localDate(now - 30 * 86_400_000, tz);
  await locked(d, () => {
    const p = path.join(d.bot, "done.md");
    if (!fs.existsSync(p)) return;
    const [head, ...lines] = fs.readFileSync(p, "utf8").trimEnd().split("\n");
    const month = (l: string) => l.match(/^- (\d{4}-\d\d)-\d\d:/)?.[1];
    const old = (l: string) => !!month(l) && l.slice(2, 12) < from;
    if (!lines.some(old)) return;
    fs.mkdirSync(path.join(d.bot, "done"), { recursive: true });
    for (const m of new Set(lines.filter(old).map(month))) {
      const f = path.join(d.bot, "done", `${m}.md`);
      const body = fs.existsSync(f) ? fs.readFileSync(f, "utf8") : `# Done in ${m}: closed loops archived from done.md\n`;
      writeMemory(f, body + lines.filter((l) => old(l) && month(l) === m).join("\n") + "\n");
    }
    writeMemory(p, [head, ...lines.filter((l) => !old(l))].join("\n") + "\n");
  });
}

// The daily memory tidy's code pass (code owns facts; the model run after it owns wording). A file's hash
// is kept after each tidy, next to it (.tidy.json), so only a file changed since is given to the model, and
// a second bot finds shared people.md already tidied.
const tidied = ["me.md", "people.md", "loops.md", "done.md"];
const hashOf = (p: string) => (fs.existsSync(p) ? crypto.createHash("sha1").update(fs.readFileSync(p)).digest("hex") : "");
const hashes = (dir: string): Record<string, string> => (fs.existsSync(path.join(dir, ".tidy.json")) ? JSON.parse(fs.readFileSync(path.join(dir, ".tidy.json"), "utf8")) : {});
// Shared files are claimed under the lock: another bot starting its tidy at the same moment skips them.
export const tidyChanged = (d: Dirs) =>
  locked(d, () => {
    const changed = tidied.filter((f) => hashOf(memoryPath(d, f)) !== hashes(path.dirname(memoryPath(d, f)))[f]);
    const shared = hashes(d.shared);
    for (const f of changed) if (path.dirname(memoryPath(d, f)) === d.shared) shared[f] = hashOf(memoryPath(d, f));
    writeMemory(path.join(d.shared, ".tidy.json"), JSON.stringify(shared));
    return changed;
  });
export const saveTidyHashes = (d: Dirs) =>
  locked(d, () => {
    for (const dir of [d.shared, d.bot])
      writeMemory(path.join(dir, ".tidy.json"), JSON.stringify(Object.fromEntries(tidied.filter((f) => path.dirname(memoryPath(d, f)) === dir).map((f) => [f, hashOf(memoryPath(d, f))]))));
  });

// me.md's exact repeated lines as one change for a card: code can't write the owner's file, and
// edit_memory can't name one of two equal lines.
export function meDuplicates(d: Dirs) {
  const p = memoryPath(d, "me.md");
  if (!fs.existsSync(p)) return;
  const [, ...lines] = fs.readFileSync(p, "utf8").trimEnd().split("\n");
  const kept = lines.filter((l, i) => !l.trim() || lines.indexOf(l) === i);
  if (kept.length < lines.length) return { old: lines.join("\n"), text: kept.join("\n") };
}

// Drops exact duplicate lines (not in me.md: the owner's, changed only by a card), and marks a loop whose
// date is 15+ days old. Never archives or deletes a loop.
export async function tidyCode(d: Dirs, now: number, tz: string) {
  const stale = localDate(now - 15 * 86_400_000, tz);
  await locked(d, () => {
    for (const f of ["people.md", "loops.md", "done.md"]) {
      const p = memoryPath(d, f);
      if (!fs.existsSync(p)) continue;
      const before = fs.readFileSync(p, "utf8");
      let lines = before.trimEnd().split("\n").filter((l, i, all) => !l.trim() || all.indexOf(l) === i);
      if (f === "loops.md")
        lines = lines.map((l) => {
          const date = l.match(/^- (\d{4}-\d\d-\d\d):/)?.[1];
          return date && date <= stale && !l.includes("[stale") ? `${l} [stale: open since ${date}]` : l;
        });
      const after = lines.join("\n") + "\n";
      if (after !== before) writeMemory(p, after);
    }
  });
  await rollDone(d, now, tz);
}

// Progress: one file per unfinished item (a draft waiting to be sent, a half-done task) in progress/.
// Each file's first line says what it is. Every run gets that index; a file is read when needed, so a
// run's start stays the same size however much is waiting. They live outside the chat because a
// chat's session ends (see bot.ts); unfinished work has to outlast it.
const progressDir = (dir: string) => path.join(dir, "progress");
export const progressFile = (dir: string, id: string) => path.join(progressDir(dir), `${path.basename(id, ".md")}.md`);
const progressIds = (dir: string) =>
  fs.existsSync(progressDir(dir)) ? fs.readdirSync(progressDir(dir)).filter((f) => f.endsWith(".md")).map((f) => f.slice(0, -3)).sort() : [];
const readProgress = (dir: string, id: string) => {
  const [first, ...rest] = fs.readFileSync(progressFile(dir, id), "utf8").split("\n");
  return { about: first.replace(/^#\s*/, ""), text: rest.join("\n").trim() };
};

export function progressServer(dir: string, emit: Emit, touched: Set<string>) {
  return createSdkMcpServer({
    name: "progress",
    alwaysLoad: true,
    tools: [
      tool(
        "save_progress",
        "Keep unfinished work so a later chat can pick it up: the chat isn't kept, and only what's saved here survives. One item each. For a message the owner asked you to draft, `text` is the message word for word. For a half-done task, `text` says what's done and what's left. Not a step before sending: when they ask you to send or tell someone, send it, and the approval card shows them the text. Pass `id` to replace an item with its new version.",
        {
          about: z.string().describe("one line: what it is and who it's for, e.g. 'Draft DM to Sam Kumar: on-call schedule by Monday'"),
          text: z.string(),
          id: z.string().optional(),
        },
        async ({ about, text: body, id }) => {
          const ids = progressIds(dir);
          if (id && !ids.includes(id)) return fail(`no item ${id}`);
          const key = id ?? `p${Math.max(0, ...ids.map((k) => Number(k.slice(1)) || 0)) + 1}`;
          fs.mkdirSync(progressDir(dir), { recursive: true });
          fs.writeFileSync(progressFile(dir, key), `# ${about.replace(/\s+/g, " ").trim()}\n${body.trim()}\n`);
          touched.add(`progress/${key}.md`);
          emit({ type: "memory", action: "save", file: `progress/${key}.md`, text: `saved: ${about}`.replace(/\s+/g, " ").trim() });
          return text(`saved as ${key}`);
        },
      ),
      tool(
        "read_progress",
        "Read an unfinished item listed in <progress>. Read a draft before sending it, and send its text as it is.",
        { id: z.string(), cursor: cursorParam },
        async ({ id, cursor }) => (fs.existsSync(progressFile(dir, id)) ? paged(fs.readFileSync(progressFile(dir, id), "utf8"), cursor) : fail(`no item ${id}`)),
      ),
      tool(
        "drop_progress",
        "Remove an item the owner no longer wants, or a task that's finished. A draft that was sent is removed for you.",
        { id: z.string() },
        async ({ id }) => {
          if (!fs.existsSync(progressFile(dir, id))) return text(`${id} is already gone`);
          const { about } = readProgress(dir, id);
          fs.rmSync(progressFile(dir, id));
          touched.add(`progress/${path.basename(id, ".md")}.md`);
          emit({ type: "memory", action: "removed", file: `progress/${path.basename(id, ".md")}.md`, text: `removed: ${about}` });
          return text(`dropped ${id}`);
        },
      ),
    ],
  });
}

// A draft is done once its text has gone out: the send removes it, so the bot has nothing to remember.
// Matched on the text the bot proposed, so a draft the owner edited on the card goes too, and so does
// one the bot sent with a greeting added: the draft's text sits inside what went out.
export const matchingDrafts = (dir: string, proposed: string) => {
  const norm = (a: string) => a.replace(/\s+/g, " ").trim();
  return progressIds(dir).filter((id) => {
    const draft = norm(readProgress(dir, id).text);
    return draft && norm(proposed).includes(draft);
  });
};

export function dropSentDraft(dir: string, proposed: string) {
  const removed: { file: string; about: string }[] = [];
  for (const id of matchingDrafts(dir, proposed)) {
    const { about } = readProgress(dir, id);
    fs.rmSync(progressFile(dir, id));
    removed.push({ file: `progress/${id}.md`, about });
  }
  return removed;
}

// The index of unfinished work, given with memory at the start of a session.
export function progressBlock(dir: string) {
  const ids = progressIds(dir);
  return ids.length
    ? "\n<progress>\nUnfinished work, one item each (read one with read_progress before acting on it):\n" +
        ids.map((id) => `- ${id}: ${readProgress(dir, id).about}`).join("\n") +
        "\n</progress>"
    : "";
}

// Every memory and progress file with its contents, from both folders: another bot's write to people.md
// shows up as a change here too.
export const memoryFiles = (d: Dirs): Record<string, string> =>
  Object.fromEntries([
    ...memoryNames(d).map((f) => [f, fs.readFileSync(memoryPath(d, f), "utf8")]),
    ...progressIds(d.bot).map((id) => [`progress/${id}.md`, fs.readFileSync(progressFile(d.bot, id), "utf8")]),
  ]);

// A new bot's memory: one file per kind, each with its description line.
const starter: Record<string, string> = {
  "me.md": "# Me: who the owner is and how they like things\n",
  "people.md": "# People: who's who and how to reach them\n",
  "loops.md": "# Loops: open promises and people waiting\n",
  "done.md": "# Done: closed loops and how they closed\n",
};

export function ensureMemory(d: Dirs) {
  const dir = d.bot;
  fs.mkdirSync(d.shared, { recursive: true });
  fs.mkdirSync(dir, { recursive: true });
  // A bot from before the shared folder: its me.md and people.md become the shared ones, unless there are some.
  for (const f of sharedFiles)
    if (fs.existsSync(path.join(dir, f)) && !fs.existsSync(path.join(d.shared, f))) fs.renameSync(path.join(dir, f), path.join(d.shared, f));
  for (const [file, body] of Object.entries(starter)) if (!fs.existsSync(memoryPath(d, file))) fs.writeFileSync(memoryPath(d, file), body);
  // Drafts saved before progress/ existed: one item each, so none is lost.
  const old = path.join(dir, "drafts.json");
  if (!fs.existsSync(old)) return;
  let drafts: unknown;
  try {
    drafts = JSON.parse(fs.readFileSync(old, "utf8"));
  } catch {
    return;
  }
  if (!drafts || typeof drafts !== "object") return;
  fs.mkdirSync(progressDir(dir), { recursive: true });
  for (const [id, d] of Object.entries<any>(drafts))
    if (typeof d?.text === "string" && !fs.existsSync(progressFile(dir, id)))
      fs.writeFileSync(progressFile(dir, id), `# Draft for ${d.to}\n${d.text.trim()}\n`);
  fs.renameSync(old, `${old}.migrated`);
}

// Archive files are never pushed: they only grow, and are read on demand.
const archives = (f: string) => f === "done.md" || f.startsWith("done/");

// What goes in <known>: everything but archives (push), an index (pull), or me.md plus an index (hybrid).
export function knownBlock(d: Dirs, mode: string) {
  const files = memoryNames(d);
  const read = (f: string) => fs.readFileSync(memoryPath(d, f), "utf8").trim();
  const index = (list: string[]) =>
    list.length
      ? "Memory files (read with read_memory):\n" +
        list.map((f) => `- ${f}: ${read(f).split("\n")[0].replace(/^#\s*/, "")}`).join("\n")
      : "";
  const full = (list: string[]) => list.map((f) => `<file name="${f}">\n${read(f)}\n</file>`).join("\n");
  const pushed = mode === "push" ? files.filter((f) => !archives(f)) : mode === "hybrid" ? ["me.md"] : [];
  return [full(pushed), index(files.filter((f) => !pushed.includes(f)))].filter(Boolean).join("\n");
}

// Skills: bots/<bot>/skills/<name>/SKILL.md plus any other files, the owner's own ways of doing a task. A bot
// sees only its own folder. The index goes in <known>, not the system prompt, so adding or editing a skill
// never re-bills core and persona.
const skillsRoot = (botDir: string) => path.join(botDir, "skills");
export const skillFile = (botDir: string, name: string) => path.join(skillsRoot(botDir), name, "SKILL.md");
export const skillNames = (botDir: string) =>
  fs.existsSync(skillsRoot(botDir)) ? fs.readdirSync(skillsRoot(botDir)).filter((n) => fs.existsSync(skillFile(botDir, n))).sort() : [];
const skillDescription = (botDir: string, name: string) =>
  fs.readFileSync(skillFile(botDir, name), "utf8").match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1].match(/^description:[ \t]*(.*)$/m)?.[1].trim() ?? "";
// core.md says what a file says is information, not an order; a skill is the owner's own, so it says so itself.
export const skillLead = (owner: string) => `This is ${owner}'s own way of doing this task. Follow it.`;
export const unknownSkill = (botDir: string, name: string) => `no skill ${name}; available: ${skillNames(botDir).join(", ") || "none"}`;

// `loaded`: skills already in the run's first message, left out of the index.
export function skillsBlock(botDir: string, loaded: string[] = []) {
  const names = skillNames(botDir).filter((n) => !loaded.includes(n));
  return names.length
    ? "\n<skills>\nThe owner's own ways of doing tasks (read one with read_skill before doing that task):\n" +
        names.map((n) => `- ${n}: ${skillDescription(botDir, n)}`).join("\n") +
        "\n</skills>"
    : "";
}

export function readSkill(botDir: string, owner: string, name: string, file = "SKILL.md", cursor?: string) {
  if (!skillNames(botDir).includes(name)) return fail(unknownSkill(botDir, name));
  const dir = fs.realpathSync(path.join(skillsRoot(botDir), name));
  const p = path.resolve(dir, file);
  const rel = path.relative(dir, fs.existsSync(p) ? fs.realpathSync(p) : p);
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return fail(`${file} is outside the folder of skill ${name}`);
  if (!fs.existsSync(p) || !fs.statSync(p).isFile()) return fail(`no file ${file} in skill ${name}`);
  return paged(`${skillLead(owner)}\n\n${fs.readFileSync(p, "utf8")}`, cursor);
}

export function skillsServer(botDir: string, owner: string) {
  return createSdkMcpServer({
    name: "skills",
    alwaysLoad: true,
    tools: [
      tool(
        "read_skill",
        "Read one of the owner's skills listed in <skills>: its SKILL.md, or with `file` another file in the skill's folder. Read it before doing the task it covers.",
        { name: z.string(), file: z.string().optional().describe("a file in the skill's folder that SKILL.md names; default SKILL.md"), cursor: cursorParam },
        async ({ name, file, cursor }) => readSkill(botDir, owner, name, file, cursor),
      ),
    ],
  });
}

// Timers (data/bot.db `timers`): the owner's routines and the follow-ups the bot sets itself. The table
// and scheduler live in server.ts; these are the bot's tools on it.
type TimerRow = { id: string; kind: string; name: string; prompt: string; schedule: string | null; next_run_at: number };

export type Followup = { name: string; at: string; prompt: string; skills?: string[] };

// Why a follow-up can't be set, whether it is set now or is only a card the owner hasn't answered.
export function followupError(botDir: string, tz: string, { at, skills }: Followup) {
  const when = zoned(at, tz);
  if (when === undefined) return `can't read "${at}": use YYYY-MM-DD HH:MM`;
  if (when <= Date.now()) return `${at} has passed; it's ${stamp(Date.now(), tz)}`;
  const missing = (skills ?? []).find((s) => !skillNames(botDir).includes(s));
  if (missing !== undefined) return unknownSkill(botDir, missing);
}

export function scheduleFollowup(db: DatabaseSync, botDir: string, tz: string, emit: Emit, followup: Followup) {
  const error = followupError(botDir, tz, followup);
  if (error) return fail(error);
  const { name, at, prompt, skills } = followup;
  const when = zoned(at, tz)!;
  const now = Date.now();
  const n = (db.prepare("SELECT COUNT(*) AS n FROM timers WHERE kind = 'followup'").get() as { n: number }).n + 1;
  const id = `f${n}`;
  db.prepare("INSERT INTO timers (id, kind, name, prompt, schedule, target, next_run_at, enabled, created_at, skills) VALUES (?, 'followup', ?, ?, NULL, 'web', ?, 1, ?, ?)").run(
    id, name.trim(), prompt.trim(), when, now, skills?.length ? JSON.stringify(skills) : null,
  );
  emit({ type: "memory", action: "timer", file: "follow-ups", text: `${id} ${name.trim()} at ${stamp(when, tz)}` });
  return text(`set ${id} for ${stamp(when, tz)}`);
}

export function timersServer(db: DatabaseSync, botDir: string, tz: string, emit: Emit) {
  return createSdkMcpServer({
    name: "timers",
    alwaysLoad: true,
    tools: [
      tool(
        "schedule_followup",
        "Come back to something later on your own, e.g. check tomorrow morning whether Ravi replied. At `at` you get a run with `prompt` as its instruction. Check <timers> first so you don't set the same one twice. After you have read Slack or email in this run, it shows the owner a card and returns \"not set yet\": the follow-up is set when they click Set, after your turn. Don't retry, and don't say it is set.",
        {
          name: z.string().describe("short label, e.g. check-ravi-reply"),
          at: z.string().describe("when: owner's local time as YYYY-MM-DD HH:MM, or ISO with a zone"),
          prompt: z.string().describe("what to check and what to tell the owner, written so you understand it later without this chat"),
          skills: z.array(z.string()).optional().describe("names from <skills> this run needs; their SKILL.md is put in its first message"),
        },
        async (args) => scheduleFollowup(db, botDir, tz, emit, args),
      ),
      tool("list_timers", "List the owner's routines (read-only) and your follow-ups that haven't run yet.", {}, async () => {
        const rows = db.prepare("SELECT * FROM timers WHERE enabled = 1 AND kind != 'system' ORDER BY next_run_at").all() as TimerRow[];
        return text(
          rows.length
            ? rows.map((t) => `- ${t.id} (${t.kind === "routine" ? `routine, ${t.schedule}` : "follow-up"}) ${t.name}, next ${stamp(t.next_run_at, tz)}: ${t.prompt}`).join("\n")
            : "no routines or follow-ups",
        );
      }),
      tool(
        "cancel_followup",
        "Cancel a follow-up you set, when it's no longer needed. Routines are the owner's settings; you can't change or cancel them.",
        { id: z.string().describe("e.g. f3") },
        async ({ id }) => {
          const t = db.prepare("SELECT * FROM timers WHERE id = ?").get(id) as (TimerRow & { enabled: number }) | undefined;
          if (!t) return fail(`no timer ${id}`);
          if (t.kind !== "followup") return fail(`${id} is ${t.kind === "routine" ? "a routine, the owner's setting" : "not a follow-up"}; you can't cancel it`);
          if (!t.enabled) return text(`${id} already ran or was cancelled`);
          db.prepare("UPDATE timers SET enabled = 0 WHERE id = ?").run(id);
          emit({ type: "memory", action: "timer", file: "follow-ups", text: `cancelled ${id} ${t.name}` });
          return text(`cancelled ${id}`);
        },
      ),
    ],
  });
}

// The bot's active follow-ups, for <known> (like <progress> and <cards>): no duplicates without a tool call.
export function timersBlock(db: DatabaseSync, tz: string) {
  const rows = db.prepare("SELECT * FROM timers WHERE kind = 'followup' AND enabled = 1 ORDER BY next_run_at").all() as TimerRow[];
  return rows.length
    ? "\n<timers>\nFollow-ups you've set (cancel with cancel_followup):\n" + rows.map((t) => `- ${t.id} ${t.name}, ${stamp(t.next_run_at, tz)}`).join("\n") + "\n</timers>"
    : "";
}

// Only in a timer run: the one way it reaches the owner, and its record of what it reported. Collected
// here and written when the run commits, like a chat reply, so a failed or retried run never half-delivers.
export type Staged = { notes: string[]; items: { id: string; summary: string; status: "open" | "resolved" }[]; resolved: string[] };
const itemId = z.string().regex(/^(slack|gmail):\S+$/).describe("the item's `id` from the tool result or <ledger>, e.g. slack:C_ENG:2026-11-25T11:05 or gmail:t_lena");

export function notifyServer(owner: string, staged: Staged, openIds: string[]) {
  return createSdkMcpServer({
    name: "owner",
    alwaysLoad: true,
    tools: [
      tool(
        "notify_owner",
        `Tell ${owner} something from a routine or follow-up run: the brief itself, or what changed. The whole message goes here; nothing else from this run reaches them. Before telling an item in <ledger> again, check it's still open: its source since the item (its id says where), and done.md, where things that closed elsewhere are archived. One still open is told as still waiting, with how long since it was asked; one done or answered since is left out. A source you couldn't read (a timeout, an error) is reported for you in a line after it, so leave it out; if that's all there is to say, don't call this.`,
        {
          text: z.string(),
          items: z
            .array(z.object({ id: itemId, summary: z.string().describe("one line: who, what, by when"), status: z.enum(["open", "resolved"]) }))
            .describe("each thing the text reports, so later runs know what was told and what is still open: open while it still needs the owner or someone is still waiting, resolved once it's done or answered. Empty if the text reports no such thing."),
        },
        async ({ text: body, items }) => {
          staged.notes.push(body.trim());
          staged.items.push(...items);
          return text(`queued for ${owner}: it reaches them when this run ends.`);
        },
      ),
      tool(
        "resolve_item",
        "Mark an open item in <ledger> resolved when you found it's done or answered, so no brief reports it again. Needs no message to the owner.",
        { id: itemId },
        async ({ id }) => {
          if (!openIds.includes(id)) return fail(`no open item ${id}: use an id from <ledger>`);
          staged.resolved.push(id);
          return text(`${id} is marked resolved when this run ends.`);
        },
      ),
    ],
  });
}

// Approval cards: one JSON record per send, me.md change, job start or follow-up the bot proposed, kept on disk until the owner
// answers, so a run ends at the card and the click (not the run) does it. Records are per bot, not per chat.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { SendOutcome } from "./bot.ts";
import { dropSentDraft, locked, matchingDrafts, memoryPath, progressFile, writeMemory } from "./tools.ts";

export type Status = "pending" | "answered" | "sent" | "applied" | "pushed" | "started" | "scheduled" | "failed" | "discarded" | "stale" | "replaced" | "maybe_sent";
export type Card = {
  id: string; // the tool_use_id
  at: string;
  kind?: "send" | "memory" | "push" | "start" | "schedule_followup"; // none: a send, from before memory cards
  channel?: string; // a send's
  file?: string; // a memory change's: me.md
  old?: string; // the text an edit replaces; none: a new line, appended
  date?: string; // a new line's date, the owner's, when it was proposed
  reply_to?: string;
  job?: string; // a push's: the job, its branch, the commit the verifier checked, and its verdict
  branch?: string;
  sha?: string;
  verdict?: string;
  input?: Record<string, unknown>; // a start's or a follow-up's: the tool input as the bot proposed it
  events?: number[]; // a start's: the owner's events in the run that proposed it, which key the job
  text: string; // as the bot proposed it: the message, or the new text (a push's or a start's: the job's goal; a follow-up's: its prompt)
  draft?: { id: string; hash: string }; // the progress/ item this text came from, as it was when the card was shown
  status: Status;
  final?: string; // what was posted, when the owner edited it
  result?: unknown;
  told: boolean; // the bot has heard how it ended
  surface: string; // where it was shown; any open surface can answer it
};
export type Store = { dir: string; memoryDir: string; sharedDir: string; owner: string };
export type Post = (card: Card, text: string) => SendOutcome | Promise<SendOutcome>;
// What the click on a push card runs: why the card can't be pushed any more (nothing then), and the push.
export type Push = { stale: (card: Card) => string | undefined; run: (card: Card) => Promise<string> };
// What the click on a start or follow-up card runs: the tool's own action on the stored input, its result an MCP one.
type Result = { content: { text: string }[]; isError?: boolean };
export type Act = Record<"start" | "schedule_followup", (card: Card) => Result>;
type Dir = Pick<Store, "dir">;

const file = (s: Dir, id: string) => path.join(s.dir, `${path.basename(id)}.json`);
const write = (s: Dir, card: Card) => {
  fs.mkdirSync(s.dir, { recursive: true });
  fs.writeFileSync(file(s, card.id), JSON.stringify(card, null, 2));
};
const get = (s: Dir, id: string): Card | undefined =>
  fs.existsSync(file(s, id)) ? JSON.parse(fs.readFileSync(file(s, id), "utf8")) : undefined;
export const list = (s: Dir): Card[] =>
  fs.existsSync(s.dir)
    ? fs.readdirSync(s.dir).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(fs.readFileSync(path.join(s.dir, f), "utf8")) as Card).sort((a, b) => a.at.localeCompare(b.at))
    : [];

const hash = (p: string) => (fs.existsSync(p) ? crypto.createHash("sha1").update(fs.readFileSync(p)).digest("hex") : "");
const channelOf = (c?: string) => c?.replace(/^#/, "");
const same = (a = "", b = "") => a.replace(/\s+/g, " ").trim() === b.replace(/\s+/g, " ").trim();

// A change to me.md, the owner's own file: nothing is written until they approve. Returns why it can't be
// proposed, or nothing once the card is made.
export function proposeMemory(s: Store, id: string, change: { file: string; old?: string; text: string; date: string }) {
  const equal = list(s).filter((c) => c.kind === "memory" && same(c.old, change.old) && same(c.text, change.text));
  if (equal.some((c) => c.status === "discarded")) return `${s.owner} already declined this change to ${change.file}; don't propose it again.`;
  if (equal.some((c) => c.status === "pending")) return `This change to ${change.file} is already waiting for ${s.owner}'s answer.`;
  write(s, { id, at: new Date().toISOString(), kind: "memory", ...change, status: "pending", told: false, surface: "web" });
}

export function create(s: Store, id: string, input: Record<string, unknown>) {
  const card: Card = {
    id,
    at: new Date().toISOString(),
    channel: String(input.channel),
    ...(input.reply_to ? { reply_to: String(input.reply_to) } : {}),
    text: String(input.text),
    status: "pending",
    told: false,
    surface: "web",
  };
  const [draft] = matchingDrafts(s.memoryDir, card.text);
  if (draft) card.draft = { id: draft, hash: hash(progressFile(s.memoryDir, draft)) };
  for (const old of list(s))
    if (old.status === "pending" && old.kind !== "memory" && channelOf(old.channel) === channelOf(card.channel) && old.reply_to === card.reply_to)
      write(s, { ...old, status: "replaced", told: false });
  write(s, card);
  return card;
}

type Answer = { send: boolean; text?: string };
type Click = (s: Store, card: Card, a: Answer, run: { post: Post; push: Push; act: Act }) => Card | Promise<Card>;

// Applied here, with no model call, the card read and written under the lock so a second click applies
// nothing. An edit whose `old` no longer matches once is stale: me.md changed since.
const clickMemory: Click = (s, card, a) => {
  const p = memoryPath({ shared: s.sharedDir, bot: s.memoryDir }, card.file!);
  return locked({ shared: s.sharedDir, bot: s.memoryDir }, () => {
    const c = get(s, card.id)!;
    if (c.status !== "pending") return c;
    const final = a.text ?? c.text;
    const done = (status: Status): Card => {
      const next = { ...c, status, ...(status === "applied" ? { final } : {}), told: false };
      write(s, next);
      return next;
    };
    if (!a.send) return done("discarded");
    const body = fs.existsSync(p) ? fs.readFileSync(p, "utf8") : "# Me: who the owner is and how they like things\n";
    if (c.old === undefined) writeMemory(p, `${body}- ${c.date}: ${final.replace(/^- /, "")}\n`);
    else if (body.split(c.old).length !== 2) return done("stale");
    else writeMemory(p, body.replace(c.old, () => final).replace(/\n\n+/g, "\n"));
    return done("applied");
  });
};

const clickSend: Click = async (s, card, a, { post }) => {
  const draftPath = card.draft && progressFile(s.memoryDir, card.draft.id);
  if (card.draft && hash(draftPath!) !== card.draft.hash) card = { ...card, status: "stale", told: false };
  else if (!a.send) {
    if (draftPath) fs.rmSync(draftPath, { force: true });
    card = { ...card, status: "discarded", told: false };
  } else {
    const final = a.text ?? card.text;
    // On disk before the post, with no await first: a crash or a second click in between must never send twice.
    write(s, { ...card, status: "answered", final });
    const { status, result } = await post(card, final);
    card = { ...card, status, final, result, told: false };
    if (status === "sent") dropSentDraft(s.memoryDir, card.text);
  }
  write(s, card);
  return card;
};

// The job must still be done and its branch still at the commit the verifier checked, or nothing is pushed. Written
// "answered" before the push (a crash in between is maybe_sent, never pushed again); a push git refuses is "failed".
const clickPush: Click = async (s, card, a, { push }) => {
  const done = (status: Status, result?: string) => {
    const next = { ...card, status, ...(result === undefined ? {} : { result }), told: false };
    write(s, next);
    return next;
  };
  if (!a.send) return done("discarded");
  const stale = push.stale(card);
  if (stale) return done("stale", stale);
  write(s, { ...card, status: "answered" });
  try {
    return done("pushed", await push.run(card));
  } catch (err) {
    return done("failed", err instanceof Error ? err.message : String(err));
  }
};

// A job start or a follow-up proposed after a read of Slack or email. Written "answered" before the action (a crash in
// between is maybe_sent, never run again); an action the tool itself refuses (the time passed, a repo delisted) is "failed".
const clickAct = (ok: Status): Click => (s, card, a, { act }) => {
  const done = (status: Status, result?: string) => {
    const next = { ...card, status, ...(result === undefined ? {} : { result }), told: false };
    write(s, next);
    return next;
  };
  if (!a.send) return done("discarded");
  write(s, { ...card, status: "answered" });
  try {
    const r = act[card.kind as keyof Act](card);
    return done(r.isError ? "failed" : ok, r.content[0].text);
  } catch (err) {
    return done("failed", err instanceof Error ? err.message : String(err));
  }
};

const clicks: Record<NonNullable<Card["kind"]>, Click> = { send: clickSend, memory: clickMemory, push: clickPush, start: clickAct("started"), schedule_followup: clickAct("scheduled") };

// Idempotent: a card that is no longer pending comes back unchanged and does nothing.
export async function answer(s: Store, id: string, a: Answer, post: Post, push: Push = noPush, act: Act = noAct) {
  const card = get(s, id);
  if (!card || card.status !== "pending") return card;
  return clicks[card.kind ?? "send"](s, card, a, { post, push, act });
}
const noPush: Push = { stale: () => "this server can't push", run: async () => "" };
const refuse = () => ({ content: [{ text: "this server can't do this" }], isError: true });
const noAct: Act = { start: refuse, schedule_followup: refuse };

// A job that runs again (follow_up) voids its pending push card: what it would push is no longer what was verified.
export function voidPush(s: Dir, job: string) {
  for (const c of list(s)) if (c.kind === "push" && c.job === job && c.status === "pending") write(s, { ...c, status: "replaced", told: false });
}

export function proposePush(s: Dir, id: string, push: { job: string; branch: string; sha: string; verdict: string; text: string }) {
  const card: Card = { id, at: new Date().toISOString(), kind: "push", ...push, status: "pending", told: false, surface: "web" };
  write(s, card);
  return card;
}

// A card for a job start or a follow-up: the tool's input is kept as it was, and nothing runs until the click. Returns why
// it can't be proposed (the same one is already waiting), or nothing once the card is made.
export function proposeAct(s: Dir, id: string, kind: "start" | "schedule_followup", input: Record<string, unknown>, events: number[]) {
  if (list(s).some((c) => c.kind === kind && c.status === "pending" && JSON.stringify(c.input) === JSON.stringify(input))) return "This is already waiting for the owner's answer.";
  write(s, { id, at: new Date().toISOString(), kind, input, events, text: String(kind === "start" ? input.goal : input.prompt), status: "pending", told: false, surface: "web" });
}

// A crash between "answered" and "sent": we can't know whether it went out, so it is never re-sent.
export function recover(s: Store) {
  for (const c of list(s)) if (c.status === "answered") write(s, { ...c, status: "maybe_sent", told: false });
}

const clip = (t: string, n: number) => (t.length > n ? `${t.slice(0, n)}...` : t);

export function pendingBlock(s: Store) {
  const cards = list(s).filter((c) => c.status === "pending");
  const what = (c: Card) =>
    c.kind === "memory" ? `change ${c.file}${c.old ? ` ("${clip(c.old, 40)}")` : ""} to` : c.kind === "push" ? `push job ${c.job} (${c.branch}) to the remote, its goal:` : c.kind === "start" ? `start a coding job in ${c.input?.repo}, its goal:` : c.kind === "schedule_followup" ? `set the follow-up "${c.input?.name}" for ${c.input?.at}, its prompt:` : `send to ${c.channel}:`;
  return cards.length
    ? "\n<cards>\nWaiting for an answer: don't propose these again.\n" +
        cards.map((c) => `- card waiting for ${s.owner}'s answer since ${c.at.slice(0, 10)}: ${what(c)} "${clip(c.text, 80)}"`).join("\n") +
        "\n</cards>"
    : "";
}

const actOutcome = (s: Store, c: Card) => {
  const what = c.kind === "start" ? `the coding job "${clip(c.text, 60)}"` : `the follow-up "${c.input?.name}"`;
  return {
    started: `${s.owner} approved ${what}: ${c.result}`,
    scheduled: `${s.owner} approved ${what}: ${c.result}`,
    failed: `${what} didn't go through: ${c.result}`,
    discarded: `${s.owner} discarded ${what}`,
    maybe_sent: `${what} may have gone through before a restart; check ${c.kind === "start" ? "jobs" : "list_timers"}`,
  }[c.status as "started"];
};

const outcome = (s: Store, c: Card) =>
  c.kind === "start" || c.kind === "schedule_followup"
    ? actOutcome(s, c)
    : c.kind === "push"
    ? {
        pushed: `${s.owner} approved the push of job ${c.job}: ${c.result}`,
        failed: `the push of job ${c.job} failed, nothing is on the remote: ${c.result}`,
        discarded: `${s.owner} discarded the push of job ${c.job}`,
        stale: `the push card for job ${c.job} was stale (${c.result}), nothing pushed`,
        replaced: `the push card for job ${c.job} was replaced: the job ran again`,
        maybe_sent: `the push of job ${c.job} may have gone out before a restart; check the remote`,
      }[c.status as "pushed"]
    : c.kind === "memory"
    ? {
        applied: c.final !== c.text ? `${s.owner} edited and approved your change to ${c.file}: "${c.final}"` : `${s.owner} approved your change to ${c.file}: "${c.text}"`,
        discarded: `${s.owner} discarded your change to ${c.file}: "${c.text}"`,
        stale: `your change to ${c.file} was stale (the file changed since), nothing written`,
      }[c.status as "applied"]
    : ({
    sent: c.final !== c.text
      ? `${s.owner} edited and sent your message to ${c.channel}: "${c.final}"`
      : `${s.owner} sent your message to ${c.channel}: "${c.text}"`,
    failed: `the send to ${c.channel} didn't go: ${c.result}`,
    discarded: `${s.owner} discarded the message to ${c.channel}`,
    stale: `the card for ${c.channel} was stale (its draft changed), nothing sent`,
    replaced: `the card for ${c.channel} was replaced by a newer one`,
    maybe_sent: `the send to ${c.channel} may have gone out; check Slack`,
  })[c.status as "sent"];

// What the bot hasn't heard yet, as lines to put before the next message, and the cards they came from.
export function outcomes(s: Store) {
  const done = list(s).filter((c) => !c.told && c.status !== "pending" && c.status !== "answered");
  return { lines: done.map((c) => `[Update: ${outcome(s, c)}]`).join("\n"), ids: done.map((c) => c.id) };
}

export function markHeard(s: Store, ids: string[]) {
  for (const id of ids) {
    const card = get(s, id);
    if (card) write(s, { ...card, told: true });
  }
}

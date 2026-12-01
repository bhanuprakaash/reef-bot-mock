// Approval cards: one JSON record per send the bot proposed, kept on disk until the owner answers, so
// a run ends at the card and the click (not the run) does the send. Records are per bot, not per chat.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { dropSentDraft, matchingDrafts, progressFile } from "./tools.ts";

export type Status = "pending" | "answered" | "sent" | "discarded" | "stale" | "replaced" | "maybe_sent";
export type Card = {
  id: string; // the send's tool_use_id
  at: string;
  channel: string;
  reply_to?: string;
  text: string; // as the bot proposed it
  draft?: { id: string; hash: string }; // the progress/ item this text came from, as it was when the card was shown
  status: Status;
  final?: string; // what was posted, when the owner edited it
  result?: unknown;
  told: boolean; // the bot has heard how it ended
  surface: string; // where it was shown; any open surface can answer it
};
export type Store = { dir: string; memoryDir: string; owner: string };
export type Post = (card: Card, text: string) => unknown;

const file = (s: Store, id: string) => path.join(s.dir, `${path.basename(id)}.json`);
const write = (s: Store, card: Card) => {
  fs.mkdirSync(s.dir, { recursive: true });
  fs.writeFileSync(file(s, card.id), JSON.stringify(card, null, 2));
};
const get = (s: Store, id: string): Card | undefined =>
  fs.existsSync(file(s, id)) ? JSON.parse(fs.readFileSync(file(s, id), "utf8")) : undefined;
export const list = (s: Store): Card[] =>
  fs.existsSync(s.dir)
    ? fs.readdirSync(s.dir).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(fs.readFileSync(path.join(s.dir, f), "utf8")) as Card).sort((a, b) => a.at.localeCompare(b.at))
    : [];

const hash = (p: string) => (fs.existsSync(p) ? crypto.createHash("sha1").update(fs.readFileSync(p)).digest("hex") : "");
const channelOf = (c: string) => c.replace(/^#/, "");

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
    if (old.status === "pending" && channelOf(old.channel) === channelOf(card.channel) && old.reply_to === card.reply_to)
      write(s, { ...old, status: "replaced", told: false });
  write(s, card);
  return card;
}

// Idempotent: a card that is no longer pending comes back unchanged and posts nothing.
export function answer(s: Store, id: string, a: { send: boolean; text?: string }, post: Post) {
  let card = get(s, id);
  if (!card || card.status !== "pending") return card;
  const draftPath = card.draft && progressFile(s.memoryDir, card.draft.id);
  if (card.draft && hash(draftPath!) !== card.draft.hash) card = { ...card, status: "stale", told: false };
  else if (!a.send) {
    if (draftPath) fs.rmSync(draftPath, { force: true });
    card = { ...card, status: "discarded", told: false };
  } else {
    const final = a.text ?? card.text;
    // On disk before the post: a crash in between must never send twice.
    write(s, { ...card, status: "answered", final });
    const result = post(card, final);
    card = { ...card, status: "sent", final, result, told: false };
    dropSentDraft(s.memoryDir, card.text);
  }
  write(s, card);
  return card;
}

// A crash between "answered" and "sent": we can't know whether it went out, so it is never re-sent.
export function recover(s: Store) {
  for (const c of list(s)) if (c.status === "answered") write(s, { ...c, status: "maybe_sent", told: false });
}

const clip = (t: string, n: number) => (t.length > n ? `${t.slice(0, n)}...` : t);

export function pendingBlock(s: Store) {
  const cards = list(s).filter((c) => c.status === "pending");
  return cards.length
    ? "\n<cards>\nWaiting for an answer: don't propose these again.\n" +
        cards.map((c) => `- card waiting for ${s.owner}'s answer since ${c.at.slice(0, 10)}: send to ${c.channel}: "${clip(c.text, 80)}"`).join("\n") +
        "\n</cards>"
    : "";
}

const outcome = (s: Store, c: Card) =>
  ({
    sent: c.final !== c.text
      ? `${s.owner} edited and sent your message to ${c.channel}: "${c.final}"`
      : `${s.owner} sent your message to ${c.channel}: "${c.text}"`,
    discarded: `${s.owner} discarded the message to ${c.channel}`,
    stale: `the card for ${c.channel} was stale (its draft changed), nothing sent`,
    replaced: `the card for ${c.channel} was replaced by a newer one`,
    maybe_sent: `the send to ${c.channel} may have gone out before a restart; check Slack`,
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

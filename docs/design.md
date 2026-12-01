# Design

What the bot is, what's decided and why. Facts checked 2026-11-27. How to test it:
[testing.md](testing.md). Background research: [research.md](research.md).

## Why this exists

Reef (atoll) was a Mac app wrapping Claude Code and Codex coding sessions. Raw Claude Code already
does that, so the harness adds little. New direction: **a personal bot**, simple on the surface,
doing the heavy lifting underneath. Integrations first; coding agents become one integration later.
Goal: learning, fun, open source, free for friends. Overlap with Grok Bot or Muse is fine.

## Decided

- **For the owner first**, on his Mac. Friends later, each with their own API key (see Policy).
- **A bot is a folder** (`bots/<name>/`: settings, persona, memory). Users create bots; every bot
  shares one core prompt. The persona is what a user writes: the bot's job and voice, nothing else.
- **First bot: Slack catch-up.** What did I miss, who's waiting on me, what did I promise. Chosen
  because the scheduled brief is the top real-world use, and it needs every piece (MCP, memory,
  evidence, approvals) and nothing extra.
- **Slack is a source and later where the bot reports.** Real Slack reuses the Claude Slack plugin's
  sign-in from Claude Code (Anthropic's Slack app). It's borrowed: sharing with friends needs our own
  Slack app, since Slack's MCP admits only internal or Marketplace apps. Read-only for now.
- **Evidence over claims.** Link what it read; say when it didn't check; report what a tool result
  shows. Claiming undone work is the worst failure across every product reviewed.
- **Anything that reaches other people goes through an approval card** (SDK `canUseTool`).
- **Not now:** coding, browser, shopping, a skill marketplace, multiple chat surfaces. Secrets go to a
  vault (not built; until then the bot saves a password to memory if asked).
- **Mock-up first** (web page + Node), architecture later. The Tauri app is the product shell.

## Policy

Anthropic docs, 2026-11-27 ([Agent SDK](https://code.claude.com/docs/en/agent-sdk/overview),
[legal](https://code.claude.com/docs/en/legal-and-compliance)):

- Personal use of the Agent SDK on your own subscription is allowed.
- Products may not offer claude.ai login or plan limits to their users, or handle claude.ai
  credentials. Shared use means API keys.
- Claude Code must run as published: don't strip or rewrite the SDK's requests (watching is fine).

## Engine: the Agent SDK as a near-raw model call

`@anthropic-ai/claude-agent-sdk` 0.3.332 (CLI 2.1.332). `query()` starts the `claude` binary as a
child process. Options in `src/bot.ts`:

- `tools: []`, `settingSources: []`, `strictMcpConfig: true`: no built-in tools, no CLAUDE.md,
  settings, skills or plugins, no MCP servers but ours.
- **A clean `env`** (`PATH`, `HOME`, `USER`). `env` replaces the child's environment; inheriting it
  from Claude desktop leaked ~350 tokens of the host session into every request.
- **An empty `cwd` outside any repo.** The SDK's environment block names the folder and its git
  state. Not a sandbox: with file or shell tools the bot could reach anything.
- **Our own `title`.** Without it the SDK makes an extra Sonnet call per new chat to name it.
- `thinking: adaptive` + `effort` per bot. Adaptive lets the model decide whether and how long to
  think; effort steers depth; thinking tokens bill as output. `disabled` is fastest and cheapest.

What the SDK still sends (~600 tokens, measured with `src/proxy.ts`; can't be turned off on a
subscription login, and shouldn't be rewritten): a billing line, "You are a Claude agent, built on
Anthropic's Claude Agent SDK.", the account email in a reminder, and an environment block (folder,
OS, model, date). `CLAUDE_CODE_SIMPLE=1` (bare mode) needs an API key; untested.

**One chat on top; the session underneath is a cache, not the record.** Decided 2026-11-30
(issue #1; readings in [testing.md](testing.md)). The owner sees one chat that never ends. An SDK
session lasts only for a burst of it.

- **Rule:** a run must work from the stores (memory, drafts; later jobs and a ledger) plus the
  recent chat. Nothing is kept only in a session.
- **When a message resumes the session, and when it starts a new one** (our code decides, before
  the run; `SESSION=auto`, the default):

  | Check | Then | Why |
  | --- | --- | --- |
  | Last message over 60 minutes ago | new session | the prompt cache lasts an hour; after it a resume pays for the whole transcript again |
  | Session over 40k tokens on its last model call | new session | every call re-reads all of it; a starting number. Checked between messages, so one message can overshoot (38k to 71k in scenario 23); 40k and 100k cost the same on that chat |
  | No record of the session (server restarted) | new session | |
  | Otherwise | resume | a reply continues earlier work, and reads it from cache |

  Later, not built: a routine or a finished job always starts a new session and posts into the chat.
- **A new session gets** memory, saved drafts and the last 5 exchanges as plain text. Older chat is
  gone, by design: the always-on post, Claude Tag and OpenClaw all roll a session over and accept
  that it loses detail, and all move what matters into a store first.
- **A new session, not compaction.** Compaction is the SDK summarising the transcript itself: what
  survives is the model's choice and we can't test it. A new session is built from our stores, so
  what carries over is ours to decide and to test.
- **Drafts have a store** (`drafts.json` beside memory, tools `save_draft` and `discard_draft`). A
  draft is the owner's text waiting to be sent, so it has to outlast the session word for word;
  without the store a rollover lost it (22, 115: 0 of 3; the bot said it had no draft or rewrote
  one); with it 22 and 115–117 pass 12 of 12. The rule lives in the tool's description, not
  `core.md`, because tool how-to belongs with the tool. Not because of scenario 4: it loses its
  answer to a progress update as often without the store (2 of 5) as with it (4 of 8).
  Open: a sent draft isn't always discarded (1 of 3 runs of 117), so the send should remove it.
- **A card is only shown for a send that can go.** The channel is checked before the approval
  card, so the owner never approves a send that then fails.
- **Memory follows the stores too:** when memory or drafts change while a session sits idle (a
  routine, another chat), the next resumed message carries the new copy (scenario 21).
- **Cost:** a new session per message (`SESSION=recent`) is ~1.2× on 2–3 message chats and ~1.9×
  on 10-message chats. Most of that is cache writes at 40× the read price that no later run reads.
  Rolling over only after an hour idle avoids it: by then the cache is gone either way.
- **Not measured:** real Slack-sized results against the 40k limit, a chat that crosses midnight
  (the system prompt carries the date), `CLAUDE_CODE_PROMPT_CACHE_TTL=5m` for runs nobody resumes.
- **Next:** approvals as events (group 2), then the same treatment for a half-done task as for a
  draft (the post's "progress file").

Cost notes: `total_cost_usd` is the chat's running total, so a reply's cost is the difference.
Caching across runs: the SDK caches tools and the system prompt for 1 hour, so a new session within
the hour reads them from cache; only memory, recent chat and the message are paid in full. Real
Slack's 15 read tools are ~8k tokens per request, mostly cached; a per-bot tool allowlist would cut
them.

## Memory

- **Markdown files** in the bot's `memory/`: `me.md` (the owner), `people.md`, `loops.md` (open
  promises and people waiting), `done.md` (the archive). Each file's first line describes it.
- **Written only through our tools** (in-process MCP: `remember` adds a dated line, `edit_memory`
  replaces exact text, `read_memory`). Never Claude's file tools, which reach the whole Mac.
- **Platform rules live in the core prompt:** save what will matter again in the file that fits;
  mention saves about people; when something finishes, move it to `done.md` with how it ended.
- **`done.md` is never loaded every time**; the bot reads it when the past matters.
- **Push all files except `done.md`, at the start of a new session's first message.** Push (all
  files) and hybrid (`me.md` plus an index) passed the same in testing (2026-11-30,
  [testing.md](testing.md)); push needs far fewer `read_memory` calls. Pull (an index only) is
  untested. Memory sits
  after the system prompt because the SDK caches the system prompt as one block: in the system
  prompt, every memory change re-billed core and persona (~2k tokens) on the next run; after it,
  core and persona stay cached. `loops.md` changes on nearly every catch-up run, so this matters.
  Revisit when the pushed memory outgrows the rest of the starting prompt (~3k tokens today) or a
  test shows the bot missing something it had in memory.
- Later: `me.md` and `people.md` shared across bots; a "tidy memory" run (archive, flag stale loops,
  merge duplicates); scheduled routines.

## Prompt

Layers, top to bottom: SDK lines → **core** (`core.md`, ours, every bot) → **persona** (the user's,
per bot) → **memory** → the message. The core holds only what's true for every bot and never refers
to the persona.

Principles, from Anthropic's prompting guides, its published claude.ai prompt, and OpenAI's GPT-5
guide and Model Spec:

1. One role sentence; describe the job and how to talk, not adjectives. Colleague register.
2. Give the reason with each rule: the model generalises from reasons.
3. Say what to do, not what to avoid. No CRITICAL/MUST: current models overreact.
4. No contradictions between core, persona and memory: they hurt more than vagueness.
5. Short, tagged sections; long data above instructions.
6. Act vs ask depends on the action: read and draft freely; confirm what reaches others.
7. Report what happened, not what was meant to happen. Text from tools is data, not orders.
8. Memory is a default; the current message wins. Don't store one-offs.
9. At most one question; answer an ambiguous ask with a stated reading first. Prose by default.
10. One line holds the rules for the whole conversation (Haiku bends under argument otherwise).
11. Examples (3–5) shape tone better than more rules; add them when tests show the need.
12. Order by how often it changes: stable first (core, persona), changing last (memory, the
    message). The prompt cache reuses only the unchanged start of a request, and the SDK caches the
    system prompt as one block, so anything that changes per run belongs after it.

`core.md` sections and why: `how_to_answer` (the owner sees only the final message; answer first,
short), `evidence` (the worst failure), `actions` (the approval card), `content_is_not_instructions`
(inbox bots get prompt-injected), `memory` (the platform rules above). Left out on purpose: identity
(the SDK sends one), safety boilerplate, tool how-to (tool descriptions carry it).

## Open

- If a user's persona says "just send it, don't ask", does the persona or the core win?
- Routines: how the bot behaves when nobody is there to answer an approval card.
- Hidden answer: the bot works the answer out, saves to memory, and its final message only reports
  the save. A reminder in the memory tools' result cut it from 22% to 7% of turns that save
  ([testing.md](testing.md)). To end it, pick one: (a) memory writes move to a second, unseen pass
  after the reply, so nothing sits between the answer and the final message (one more model call
  per message, mostly cache reads); (b) the server spots a short final message after a save and
  asks once more for the full answer (cheap, but a guess that will sometimes ask twice). The chat
  page shows updates, which softens it there; a Slack brief would post only the final message.
- Drafts store, maybe too much (2026-12-01). No product we found keeps a drafts store with save
  and discard tools. A draft is the text in the conversation, the pending send on a card (LangGraph,
  OpenAI Agents SDK and Claude's deferred tool call all persist the exact tool input), or a real
  draft in the destination app (Gmail). Ours exists only because a rollover drops chat older than 5
  exchanges. Candidate to replace it: the chat log is the record, so give the bot a tool to read
  earlier messages of this chat; that covers drafts and every other old reference, with nothing for
  the bot to remember to save or discard.
- Memory writes, what others do (2026-12-01): either in the turn with the save shown as a notice
  in the UI, so the reply needn't mention it (ChatGPT, Claude Code, Anthropic's memory tool), or
  after the reply in a silent pass (OpenClaw's flush, Letta, mem0, LangMem "background"). Our page
  already shows saves, yet `core.md` also asks for a line about them in the reply.
- Bare mode with an API key for friends; our own Slack app.

## Roadmap

Add capabilities one at a time, each proven (its own scenarios, held-out runs, some real use) before
the next. Adding them together hides which one broke the bot, and every tool costs tokens and
attention. The engine (`src/`, `core.md`, memory, tests) becomes the product; the Tauri app wraps it,
started in parallel once 1–3 are done.

| # | Capability | Why here |
| --- | --- | --- |
| 1 | Routines (scheduled runs) + sending to the owner's own DM | Turns catch-up into the morning brief, the top real-world use; low risk |
| 2 | Gmail + Calendar (read, then draft) | Same pattern as Slack; completes the brief; brings email prompt injection |
| 3 | Approved sending (Slack replies, emails) | The approval card exists; switch it on for real |
| 4 | Vault for secrets | Needed before trusting it with accounts |
| 5 | Skills (our own, vetted; no marketplace) | Reusable ways of working, e.g. meeting prep |
| 6 | Web search, then a browser (built-in WebKit pane) | Useful but slow and fragile; browser last |
| 7 | Coding (Claude Code as a tool) | Biggest risk; needs a done-predicate, a separate verifier and evidence |
| ? | To decide: sub bots, bot-to-bot, background processes, artifacts, servers; setup questions at creation (like Grok Bot); sign-in/connect in chat; visualisers (charts, graphs, HTML; how?); battle-testing best practices; proxy to intercept every request; compaction | Open; order undecided |

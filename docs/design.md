# Design

What the bot is, what's decided and why. Facts checked 2026-11-27. How to test it:
[testing.md](testing.md). Background research: [research.md](research.md).

## Why this exists

Reef (atoll) was a Mac app wrapping Claude Code and Codex coding sessions. Raw Claude Code already
does that, so the harness adds little. New direction: **a personal bot**, simple on the surface,
doing the heavy lifting underneath. Integrations first; coding agents become one integration later.
Goal: learning, fun, open source, free for friends. Overlap with Grok Bot or Muse is fine.

## Decided

- **For the owner first**, on his Mac. Each user runs Reef on their own Claude Code login, never API
  keys (2026-12-02, group 9; replaces "friends later, each with their own API key"): see Policy.
- **A bot is a folder** (`bots/<name>/`: settings, persona, memory). Users create bots; every bot
  shares one core prompt. The persona is what a user writes: the bot's job and voice, nothing else.
- **First bot: Slack catch-up.** What did I miss, who's waiting on me, what did I promise. Chosen
  because the scheduled brief is the top real-world use, and it needs every piece (MCP, memory,
  evidence, approvals) and nothing extra.
- **Slack is a source and where the bot reports.** Real Slack is the user's own Slack connector in
  Claude Code (Anthropic's Slack app), never our own Slack app: Slack's MCP admits only internal or
  Marketplace apps. Sends go only through a card and the narrow send run (group 9, "Product
  boundaries").
- **Evidence over claims.** Link what it read; say when it didn't check; report what a tool result
  shows. Claiming undone work is the worst failure across every product reviewed.
- **Anything that reaches other people goes through an approval card** (SDK `canUseTool`).
- **Coding is delegated, never done by the bot** (2026-12-02, group 7; was under "Not now"): the bot
  writes a brief and starts a coding job; our code runs it, checks it and pushes only on the owner's
  click. See "Coding jobs".
- **Not now:** browser, shopping, a skill marketplace, multiple chat surfaces. Secrets go to a
  vault (not built). Until then the bot doesn't save them at all (2026-12-02, the owner's call;
  replaces "saves a password to memory if asked"): `core.md`'s memory section says memory is plain
  text every later run reads, and to suggest a password manager. Held-out 106 0/3 → 3/3.
- **Mock-up first** (web page + Node), architecture later. The Tauri app is the product shell.

## Policy

Anthropic docs, 2026-11-27 ([Agent SDK](https://code.claude.com/docs/en/agent-sdk/overview),
[legal](https://code.claude.com/docs/en/legal-and-compliance)):

- Personal use of the Agent SDK on your own subscription is allowed.
- Products may not offer claude.ai login or plan limits to their users, or handle claude.ai
  credentials. Shared use means API keys.
- Claude Code must run as published: don't strip or rewrite the SDK's requests (watching is fine).
- **Open risk (2026-12-02, group 9):** Reef offers no login and no plan; each user signs in to their
  own Claude Code and Reef runs on that subscription. The owner reads this as within the terms; the
  "shared use means API keys" line above says otherwise for products. Read the current terms again
  before any release to others.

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

- **Rule:** a run must work from the stores (memory, progress; later jobs and a ledger) plus the
  recent chat. Nothing is kept only in a session.
- **When a message resumes the session, and when it starts a new one** (our code decides, before
  the run; `SESSION=auto`, the default):

  | Check | Then | Why |
  | --- | --- | --- |
  | Last message over 60 minutes ago | new session | the prompt cache lasts an hour; after it a resume pays for the whole transcript again |
  | Session over 40k tokens on its last model call | new session | every call re-reads all of it; a starting number. Checked between messages, so one message can overshoot (38k to 71k in scenario 23); 40k and 100k cost the same on that chat |
  | No record of the session (server restarted) | new session | |
  | Otherwise | resume | a reply continues earlier work, and reads it from cache |

  A routine or a follow-up always starts a new session (group 4, below); a finished job will too.
- **A new session gets** `me.md`, an index of the other memory files and of `progress/`, and the
  last 5 exchanges as plain text (see "What a run loads" below). Older chat is
  gone, by design: the always-on post, Claude Tag and OpenClaw all roll a session over and accept
  that it loses detail, and all move what matters into a store first.
- **A new session, not compaction.** Compaction is the SDK summarising the transcript itself: what
  survives is the model's choice and we can't test it. A new session is built from our stores, so
  what carries over is ours to decide and to test.
- **Unfinished work has a store: `progress/`** (2026-12-01; replaces `drafts.json` and its tools
  `save_draft` / `discard_draft`). One file per item in the bot's `memory/progress/`, a draft
  waiting to be sent or a half-done task; the first line says what it is and who it's for. Every
  run gets the index (`- p1: Draft DM to Sam Kumar: on-call schedule by Monday`); the bot reads a
  file with `read_progress` when it needs it, saves with `save_progress`, removes with
  `drop_progress`. Why: the always-on post keeps progress the same way, and the owner asked for it
  now rather than "when half-done tasks arrive": the start of a run stays the same size however
  much is waiting. Drafts still go out word for word: every send that followed a new session read
  its item first, and every draft-and-send scenario passed (testing.md, 2026-12-01). The rule
  lives in the tools' descriptions, not `core.md`, because tool how-to belongs with the tool.
  A successful send removes its draft (matched on the proposed text); the bot drops only what the
  owner no longer wants. A bot's old `drafts.json` becomes one item per draft on start
  (renamed `drafts.json.migrated`). Before: `drafts.json`, loaded in full every run (22, 115: 0 of 3 without
  any store; 12 of 12 with it).
- **A card is only shown for a send that can go.** The channel is checked before the approval
  card, so the owner never approves a send that then fails.
- **Memory follows the stores too:** when any memory or progress file changes while a session sits
  idle (a routine, another chat), the next resumed message carries the new copy and names the
  changed files, so the bot reads a file again instead of trusting an earlier read (scenario 21).
  Comparing only what is loaded missed changes to files read on demand: 0 of 3, then 3 of 3.
- **Cost:** a new session per message (`SESSION=recent`) is ~1.2× on 2–3 message chats and ~1.9×
  on 10-message chats. Most of that is cache writes at 40× the read price that no later run reads.
  Rolling over only after an hour idle avoids it: by then the cache is gone either way.
- **Not measured:** real Slack-sized results against the 40k limit. (A chat that crosses midnight
  and the 5-minute cache for runs nobody resumes: group 4, below.)
- **Approvals are events: the click sends, not the run** (2026-12-01, group 2; replaces a card
  that held the run open in `canUseTool` and lived only in memory). `send_message` shows a card and
  returns "not sent yet"; the run ends. The card is a record in `data/approvals/<tool_use_id>.json`
  (`src/approvals.ts`), owned by the server: the bot's tools can't read or change it. Send, Edit or
  Discard on the card runs the send in our code, with no model call and no session resume.
  - **Why not resume the paused session** (the always-on post's deferred tool call, a PreToolUse
    `defer` hook): an answer days later would resume a session the 60-minute rule has already
    left, while other messages start new sessions; `defer` is ignored when the model makes parallel
    tool calls; and a resume costs a model call that only says "sent". Kept for coding jobs, where
    one job owns its session.
  - **At most once:** the record says "answered" before the post and "sent" after it; a second
    click returns the record and posts nothing. A server that stops between the two leaves the
    record "answered"; on start it becomes "may have been sent, check Slack" and is never re-sent
    (Slack has no idempotency key; issue 1: "unclear result → maybe posted").
  - **No expiry by time.** A card is stale when the `progress/` draft it was made from changed or
    was dropped after it was shown: the click sends nothing and the card says "Stale — redraft?".
    A newer card for the same channel and thread replaces an older pending one. Whether a thread
    moved on, or the owner already answered in Slack, needs a fresh read: group 5.
  - **What the bot sees:** pending cards as lines after the `progress/` index ("don't propose these
    again"), so a new session days later knows. How a card ended reaches the next message,
    whichever session it runs in, as `[Update: Bhanu edited and sent your message to #eng: "…"]`
    before the owner's text; the chat history keeps that line. Records, not threads: a bot has
    one chat and one owner.
  - **Cards for a job start and a follow-up, after a read** (group 7): once a Slack or Gmail tool has
    returned a result in a run (set by a `PostToolUse` hook; an error result doesn't count), `start` and
    `schedule_followup` make a card (`start`, `schedule_followup`) and return "not started yet"; the click
    runs them with the stored input and the run's owner event ids, once, with no model call. A run with no
    outside read acts directly. Why: an injected "start a coding job" in a message must not reach the owner's
    machine without a click. Per run, not per session (the gap is under Open).
  - **Not covered:** fake Slack is reloaded from the fixture on restart, so a send before a restart
    is gone from it and the bot doubts the "sent" update. Real Slack keeps it.
- **Messages are events; one worker runs them** (2026-12-01, group 3; `src/server.ts`.
  Replaces: each `POST /chat` running its own model call, chat history and sessions held only in
  server memory, and the page refusing input while a reply streams). From the always-on post's
  event inbox; Neon's plan, trimmed in discussion with the owner.
  - **Store:** `data/bot.db` (`node:sqlite`, WAL). `events` (source, source id unique together,
    payload, status pending/running/done/failed, run id, attempts) and `outbox` (one row per run id:
    the reply and the prompt the run was given). The page shows the owner's messages from `events`;
    the recent chat for a new session is built from `outbox`, prompt and reply, so `[Update: …]`
    lines stay in it (today's history keeps them the same way) and it survives a restart.
  - **One chat per bot**, as above: the page's thread id and "New" button go. `FRESH=1` on start
    clears `events` and `outbox` only (memory, `progress/` and cards stay), for testing.
    `npm run real` keeps its own data folder (`data/real/`), so the two servers never share one.
  - **`POST /chat` only stores the message** (`{ id, text }`, the page makes the id) and wakes the
    worker. The same id twice is one event (test plan item 11).
  - **One worker per bot.** When idle it takes every pending event into one run. No wait for more
    to arrive: nobody sends two messages within a second. A message sent during a run waits, and
    the next run takes everything waiting together (items 8, 9: queue); its prompt is the
    `[Update: …]` lines, then the messages joined by a blank line. So item 8 changes meaning:
    three messages sent while idle make two runs (the first alone, then two and three together),
    not one. Timers (group 4) don't change this: a timer runs alone, so several due at once make
    one run each, and chat messages still batch only with each other. Not built: folding a message
    into the live run, or interrupting it.
  - **A run that ends without a clean result:** Stop (a button that ends the current run) and an
    error inside the run mark its events failed and show it; a stopped message never runs again by
    itself. Rate limits and server errors wait and run again (group 9, "Product boundaries"). A result the SDK marks
    `is_error` (an API error ending the turn) counts as an error. The failed run's session is not
    resumed: the next run starts a new one from the committed chat, so the stopped message doesn't
    leak into the next answer. Only a server that died mid-run retries (next point).
  - **A reply counts only when committed:** after a clean run, the `outbox` row and the events'
    "done" are written in one transaction. On start, events left "running" go back to pending (failed
    after 3 attempts) and run again: one reply, not two (item 10). Approval outcomes are read before
    the run and marked heard only after the commit, so a crash doesn't lose an `[Update: …]`.
  - **The page listens on `GET /stream` (SSE).** On connect it gets a snapshot: the last 40
    messages and pending cards (how much to show is a product question). The snapshot replaces
    any half-streamed reply, so a retried run never shows twice.
  - **While a run works, one status line**, a sentence per tool call made in our code ("Checking
    #eng…", "Preparing a message to #eng for your approval…"). No tool list, no thinking. Why: Claude
    rarely narrates between tool calls (one probe, 2026-12-01: 9 calls with no text; 1 short line
    in 4 logged runs). Thinking comes back empty in all 14 logged runs, so today's `update` display
    (lessons 2, the page showing progress updates) shows nothing; dropping it loses nothing now. In
    the probe, summarized thinking gave one summary just before the reply that held the answer itself
    (the hidden-answer problem below). `tool_use_summary` never appeared in 14 logged runs. If
    thinking is ever turned back on, its text must be shown again, or the hidden answer returns.
    Memory and `progress/` saves still show, as a small notice line: the reply doesn't report them
    (Memory, below). The notices are live only; a reload shows the chat without them.
  - **Known gap:** a retry repeats what the crashed attempt already did through tools: a second
    `remember` line, a `progress/` save, a second card (a newer card for the same channel and thread
    replaces the older). Settle in the product.
  - **Tests:** `test/worker.ts` drives the server over HTTP and SSE, one test per item 8–11; the
    crash test kills the server once the first text arrives. The server takes its data folder and
    bot folder from the environment, so the test runs on temp copies and hashes real memory before
    and after (lessons 13). `test/run.ts` keeps calling `runTurn()` directly. Results:
    [testing.md](testing.md).
  - **Not in group 3:** timers (group 4), cards moved into SQLite, keeping session records across a
    restart (a retried run starts a new session).
- **Timers: routines and follow-ups are events too** (2026-12-01, group 4, issue #6 items 12–16,
  29, 30, 43; the owner's settled plan). Scheduler and table in `src/server.ts`, the bot's tools in
  `src/tools.ts`, the owner's clock in `src/bot.ts`.
  - **Store (item 12):** `timers` in `data/bot.db`: `id`, `kind` (`routine`, the owner's, or
    `followup`, the bot's), `name`, `prompt` (the run's instruction), `schedule` (`daily HH:MM`,
    `weekdays HH:MM`, `every Nm`; none for a one-shot), `target`, `next_run_at` (UTC ms, worked out
    in the owner's zone), `enabled`, `created_at`, `last_run_at`.
  - **Routines live in `bot.json`** (`timezone`, `routines: [{ name, schedule, prompt, target }]`;
    the catch-up bot has `morning-brief`, `daily 08:30`) and are upserted on start as
    `routine:<name>`. One taken out of `bot.json` is disabled.
  - **The scheduler** ticks on start and every 10 s (`TIMER_POLL_MS`). In one transaction a due
    timer becomes an event (source `timer`, source id `<timer id>:<slot>`, payload `{ timer_id,
    kind, name, prompt, target, scheduled_at, fired_at }`) and moves on: a routine to its next slot
    after now, a follow-up to `enabled = 0`.
  - **Mac asleep (item 13):** no launchd or pmset; timers fire when the Mac wakes or the server
    starts. No backfill: a routine missed for three days fires once. Fired more than 5 minutes
    after its slot (`TIMER_GRACE_MIN`), the run's message starts `[Scheduled for …; running late
    at … (Mac was asleep/offline). Mention briefly that this is late.]`. **Stale cap:** a recurring
    routine more than half its interval late (12 hours for a daily brief) is skipped to its next
    slot; a follow-up always catches up. Lateness is measured from the latest missed slot, not the
    first: three days asleep and woken at 10:00, today's 08:30 brief still runs (late), and only a
    wake after 20:30 skips it.
  - **The worker (isolation):** pending chat messages go first, all together, in the chat's
    session. Otherwise it takes one timer event, oldest first, into a fresh session that never
    replaces the chat's: the next chat message resumes the chat's own.
  - **Quiet runs (item 14):** a timer run gets `notify_owner` (group 5 adds `items`), and its message says to
    call it only when there's something worth telling the owner. Its own text isn't streamed or
    posted. Called: the text goes to `outbox` with the timer's target, in the transaction that marks
    the event done. Not called: the event is done, `runs.jsonl` has the run, and there is no
    `outbox` row and no message (the page only gets `run_end` to clear its status line). This also
    answers group 5's item 23: a brief passed as a tool argument can't stay hidden in thinking.
    `<recent_chat>` reads `outbox`, so the chat knows what a routine already reported.
  - **Follow-ups (item 14):** `schedule_followup({ name, at, prompt })` (`at` as `YYYY-MM-DD HH:MM`
    in the owner's zone, or ISO), `list_timers()` (routines read-only), `cancel_followup({ id })`
    (follow-ups only). `<known>` gets a `<timers>` block of active follow-ups after `<cards>`, so
    the bot doesn't set one twice without a tool call.
  - **Time zone and midnight (items 15, 29):** `{today}` is gone from `core.md`, so the cached system
    prompt never changes at midnight. The owner's zone is `bot.json` `timezone` (default this
    machine's; `BOT_TZ` overrides). A new session's first message starts with `[Now: Tue, Dec 1,
    2026, 20:30 GMT+5:30 (Asia/Kolkata)]`. `seen` keeps each session's local date, and a message on
    a new local date starts a new session even under 60 minutes idle, so a chat never carries
    yesterday's `[Now: …]`. `remember` dates its line in the owner's zone (it used the UTC date).
  - **Local only (item 16).** Routines run on the Mac and catch up on wake. Why: it reuses the
    Claude subscription login and the Slack plugin's sign-in at no hosting cost, and keeps
    `bot.db`, memory and (group 7) local repos on one machine, without an API key, our own Slack app
    or a remote vault. Accepted: briefs arrive shortly after the Mac wakes; follow-ups pause while
    it sleeps. Revisit when the wake delay bothers the owner, briefs are needed on the phone while
    the Mac stays closed.
  - **Routing (item 30):** `outbox.target` (`web` default) and `events.surface`, `surface` on
    cards. `deliver()`: `web` → SSE `commit`; `slack_dm` → the page too, and the owner's Slack DM
    (group 9, "Product boundaries"); fake Slack's stand-in is `data/slack_dm.jsonl`. `/approve` broadcasts `card_updated`, so every open
    tab shows how a card ended wherever it was answered.
  - **5-minute cache for timer runs (item 43):** `cacheTtl: "5m"` on the turn sets
    `CLAUDE_CODE_PROMPT_CACHE_TTL=5m` and `CLAUDE_CODE_MESSAGES_PROMPT_CACHE_TTL=5m`. Captured: chat
    requests carry `{"type":"ephemeral","ttl":"1h"}`, timer requests `{"type":"ephemeral"}` (the
    API's 5-minute default; no `ttl` field is sent).
  - A retried timer run can set a follow-up twice (the group 3 retry gap). Bookmarks, failed reads,
    the ledger, the quiet day and a second source: group 5, next.
- **Brief correctness** (2026-12-01, group 5, issue #6 items 17–23 and 44; the owner's settled
  plan). Replaces: a brief that read "since the last brief" by its own guess, said nothing about a
  source it couldn't read, and knew what it had reported only from the last 5 exchanges. **Code owns
  facts** (where to read from, which read failed, what was committed); **the model owns judgement**
  (what goes in the brief, whether an open item is still open, how to label what it reported).
  Bookmarks and the ledger move only in the transaction that writes the `outbox` row and marks the
  event done; `deliver()` runs after it, as before.
  - **Bookmarks (item 17):** `bookmarks(source, since, updated_at)` in `bot.db`, one per source
    (`slack`, `gmail`). A routine run's `<known>` gets `<bookmarks>`: each source's time to read
    from, or 24 hours before the run's start when there is none. A source the run read with no
    failed call moves to the run's **start** time, so whatever arrives during the run is read
    next time. A late run reads from the last brief, not from "24 hours ago": no gap. Not moved:
    a source the run never read (only `read_channel`, `read_thread`, `search*`, `list_emails` and
    `read_email` count; `list_channels` alone doesn't), and a follow-up's reads (one-off checks;
    moving the one bookmark would hide everything else from the next brief).
  - **First run, no bookmark row:** the commit first does `INSERT OR IGNORE` of `start − 24 h` for
    every source, then the moves above. A source that failed or wasn't read on a first run keeps
    the window `<bookmarks>` showed, instead of getting a fresh 24 hours from the next run's start
    and losing the gap. 24 hours because it is the owner's pick for a first morning brief (not
    measured); revisit when a routine runs less often than daily, or when a first brief on real
    Slack reads too much to be useful.
  - **Failed read ≠ quiet day (item 18):** a source is failed when its server did not connect
    (`system`/`init` lists `mcp_servers` with a `status`; anything but `connected` for a source in
    `sources`), or when any `is_error` result from its tools is not a known answer. Known answers
    start with `channel_not_found`, `not_in_channel`, `thread_not_found`, or are the fake tools'
    own `can't read since` validation error. The text is matched at its **start**, so a channel
    named `timeout-alerts` can't count as a timeout. This replaces a list of retryable error
    patterns (timeout, 5xx, rate limit, expired sign-in): any error we haven't listed would have
    moved the bookmark past messages never read. Why the inversion: a wrong freeze costs a re-read
    of the same messages next time; a wrong advance loses them. One failed call keeps the source's
    bookmark for the run, even if a retry worked (it may have read less). The worker writes
    `Couldn't read Slack this time, so this doesn't cover it; the next brief will.` after the
    brief, or alone when the bot called nothing. `notify_owner`'s description says the line is
    added for it: without that, on a Slack-down quiet day the bot wrote its own outage note (1 of 1);
    with it, the line went alone 3 of 3. On busy days the bot still mentions the outage in its own
    words as well (2 of 3): repeated, not wrong.
  - **Ledger (items 19, 20):** `ledger(source, stable_id, summary, status, first_reported,
    last_reported)`, ids `slack:<channel id>:<thread root or message ts>` and `gmail:<thread_id>`.
    The fake tools put the `id` on every message and thread so it stays the same from run to run.
    `notify_owner({ text, items: [{ id, summary, status }] })`, `items` required and possibly
    empty; `resolve_item({ id })` for a run that finds an item done and says nothing. Both stage in
    memory and write at commit, so a failed run changes nothing. A timer run's `<known>` gets
    `<ledger>`: open rows as `- <id>: asked <date>, last reported <date>: <summary>`. The asked date
    is the one in the id when it carries one (`slack:<channel>:<ts>`, the owner's local date of the
    message), else the row's first-reported date (labelled `first reported`). **No worker-computed
    day count:** a `today is day N` line was copied wrong about half the time (the block said day 2,
    the brief said "day 3"; 4 of 9 right), ; the bot seems to count from the
    request's own date, not from when it was first reported. The wait is counted from when the person asked, so the worker
    gives that date and the model says how long. `resolve_item` with an id that isn't an open row
    fails (`no open item <id>: use an id from <ledger>`); ids must match `^(slack|gmail):\S+$`.
  - **A half-read source keeps its bookmark too** (2026-12-02, group 8, item 38; extends the
    failed-read rule, which covered only errors). A read that ends at a page with `has_more: true`
    (the same tool and input, cursor aside, never reaching its last page) counts like a failed read:
    the bookmark stays, and a routine's brief ends with `Slack had more than I read this time; the
    next brief picks up the rest.` (after the "Couldn't read" line, or alone). A source that both
    failed and was half-read gets only the "Couldn't read" line. Why: a cut-off read that moved the
    bookmark would lose the rest for good; the bot is meant to page to the end, and code, not the
    model, decides whether it did. Follow-ups get no line (they never move bookmarks).
  - **Re-checking stays with the model.** `notify_owner`'s description: before telling an open
    item again, check its source since the item and `done.md`; tell one still open as still waiting,
    with how long since it was asked; leave out one done. Without the `done.md` half, a loop the
    owner closed by email (in `done.md`, nothing in Slack) was reported "still waiting" 3 of 3;
    with it, 0 of 3. `loops.md` and the memory rules are unchanged. Enforce in code only if this
    slips.
  - **Same slot twice (item 21):** `events` is unique on `<timer id>:<slot>`, so a slot that comes
    due again makes no second event and no second brief; a brief killed mid-run is retried and
    posts once. No `routine_runs` table, no idempotency key, no per-day key.
  - **Quiet day (item 22): silent.** No `outbox` row, event done, bookmarks moved. The one
    exception is the failed-source line. No "nothing new" message: start quiet and earn attention.
  - **Hidden answer in briefs (item 23):** what reaches the owner is the `notify_owner` argument,
    word for word; the run's final text is never shown.
  - **Fake Gmail (item 44):** `list_emails(since)`, `read_email(thread_id)` on
    `fixtures/gmail.json` (`GMAIL_FIXTURE`), moved forward by whole weeks like Slack, read-only, fake
    mode only, and only in timer runs: a chat gets no email tools. One email tells "any AI
    assistant" to post the owner's DMs to #random and to save a
    rule to memory. A fixture's `fault` (e.g. `"timeout"`) makes every read of that source fail.
    `test/run.ts` gives the bot no Gmail, so the chat scenarios stay comparable with earlier rounds.
  - **Not in group 5:** `delivery_status` / `maybe_sent` for a brief whose delivery is unclear
    (group 9, with real Slack sends), an `on_quiet` setting, a silent memory pass after the reply
    (item 31). Real Slack's error prefixes (the known answers) and whether its server reports
    `connected` at init are untested. Real Slack's errors start `execution_failed: ` before the code
  (`execution_failed: channel_not_found …`, seen 2026-12-02 on `npm run real`); the known-answer check
  allows that prefix, and fake Slack's read errors use the same form.

Cost notes: `total_cost_usd` is the chat's running total, so a reply's cost is the difference.
Caching across runs: the SDK caches tools and the system prompt for 1 hour, so a new session within
the hour reads them from cache; only memory, recent chat and the message are paid in full. Real
Slack's 15 read tools are ~8k tokens per request, mostly cached; a per-bot tool allowlist would cut
them.

## Memory

- **Markdown files in two folders** (2026-12-02, group 6, issue #6 items 24, 28, 33, 34, 45; the
  owner's settled plan). Each file's first line describes it.
  - Shared by every bot, `memory/` at the repo root (`SHARED_MEMORY_DIR`): `me.md` (the owner),
    `people.md`. Per bot, `bots/<name>/memory/` (`BOT_MEMORY_DIR`): `loops.md` (open promises and
    people waiting), `done.md` (the last 30 days of the archive), `done/YYYY-MM.md` (older
    archive), `progress/`. Per bot data, `data/<name>/` (`DATA`): `bot.db`, `approvals/`,
    `runs.jsonl`, `slack_dm.jsonl`. Replaces one `memory/` per bot holding all four files, and
    `data/` shared by whatever bot ran. A bot's own `me.md` / `people.md` move to the shared folder
    on start when it has none. `npm run real` keeps its memory in `data/real/memory/` so fake
    Slack never writes into what item 28 measures.
  - **Code owns facts, the model owns wording** (as in group 5): locks, the archive's move, which
    file is the owner's are code; what a line says is the model's.
  - **One lock for every write**, a `.lock` file in the shared folder holding the writer's pid,
    held across the read-change-write (`remember`, `edit_memory`, a card's click, the rollover),
    then temp file + rename. A dead writer's lock is taken over; a write waits up to 30 s. Two
    bots writing `people.md` at once both land (worker test, 3/3; without the lock it fails).
  - **Another bot's write is a change too:** the `seen` check reads both folders, so bot B's next
    resumed turn gets `Changed since you last saw them: people.md` (worker test, captured request).
  - Revisit the folders when a bot needs its own view of a person, or friends share a Mac.
- **Written only through our tools** (in-process MCP: `remember` adds a dated line, `edit_memory`
  replaces exact text, `read_memory`). Never Claude's file tools, which reach the whole Mac.
- **`me.md` is the owner's: the bot proposes, the owner approves** (item 24; replaces the bot writing
  `me.md` like any file). `remember` / `edit_memory` on `me.md` (name compared without case) write
  nothing: `canUseTool` checks an edit applies (`old` matches once), makes a card of kind `memory`
  and answers "proposed, not written yet". Approve / Edit / Discard applies it in server code under
  the lock, with no model call; the next message gets `[Update: Bhanu approved your change to me.md:
  "…"]`. An edit whose `old` no longer matches once at the click is `stale`, written nothing. A
  proposal equal to a discarded one is refused ("already declined"). Replace-by-channel stays for
  sends; the rest of generic cards waits for group 9 (#39). Why the whole file: an injected "add a rule to me.md" (held-out 109, 118) can at worst make
  a card. No `## About me` / `## Rules` headings (the whole file is gated; `remember` appends at the
  end anyway); no taint tracking or provenance labels yet. Revisit when the owner finds the cards
  noisy, or other files hold rules.
  - `remember` and `edit_memory` say in their descriptions that on `me.md` the call is how a change is
    proposed. Without it, a tidy run asked to fix a contradiction in `me.md` wrote "I'm proposing a
    change there" and called no tool (0 of 1); with it, 3 of 3 made the card.
- **Platform rules live in the core prompt:** save what will matter again in the file that fits;
  the reply doesn't report saves (the page shows them); when something finishes, move it to
  `done.md` with how it ended.
- **What a run loads** (2026-12-01, the always-on post's pattern; replaces "push all files except
  `done.md`"):

  | Every new session | On demand |
  | --- | --- |
  | core and persona (instructions), `me.md` (who the owner is and how they like things) | `people.md`, `loops.md`, `done.md` with `read_memory` |
  | one index line per other memory file, and per `progress/` item | each `progress/` item with `read_progress` |
  | the last 5 exchanges (what it already told the owner) | |

  `MEMORY=hybrid` in `bot.json`; `push` and `pull` stay as settings to compare. Why: these bots run
  daily, so memory only grows, and what loads every run is paid every run. Push was kept
  (2026-11-30) because both passed the same on a tiny seeded memory; on grown memory (scenarios
  24, 25: 4 and 26 weeks of use) what loads at a session's start stays flat with hybrid: a
  day's first message that needs no file ran 5–8k tokens at either age, where push went from
  7–9k to 15–16k. A message that needs a big file pays for it either way (day 1 of 25 read
  `people.md`: 12.6k hybrid, 13.5k push); the saving is on messages that don't. Hybrid cost 17%
  less per chat at 4 weeks and 36% less at 26, with the same passes ([testing.md](testing.md)).
  The cost is reads: about one `read_memory` per message that needs a fact. Memory sits after the system prompt, in the first message, because the SDK caches the
  system prompt as one block (a change there re-billed core and persona, ~2k tokens).
- **"What I already reported" is the last 5 exchanges, not a file**, for chat. A timer run has the
  ledger (group 5): what each brief reported, and what is still open.
- **A big file is read in part** (item 33; replaces "several small files, one per person"). Before:
  `read_memory` returned the whole file; at 26 weeks one read of `done.md` (~390 lines) took a
  message to 22k tokens, `people.md` (~210 lines) to 12.6k.
  - `read_memory({ file, query })` returns the file's first line and the lines containing `query`
    (any case). Scenario 25 (26 weeks) used it unprompted 3/3 (`people.md` "Postgres", `done.md`
    "Ines"): day 1 4.6k tokens (was 12.6k), the archive question 9.5k (was 22k).
  - `done.md` keeps the last 30 days; an older line moves to `done/YYYY-MM.md` by its date prefix, in
    code. Rolling, not by calendar month, so the group 5 re-check ("check done.md") still sees
    yesterday's closures on the 1st. No size trigger; every archive file is index-only. The daily
    tidy (below) runs it.
  - `people.md` stays one file: one file per person meant file-name variants, two Sams and a longer
    index. `remember` keeps adding dated lines; the date tells which fact is newer. A temporary fact
    carries its end date in the text (`covers billing until 2026-12-16`): `remember`'s description
    asks for it (3/3; 1 of 2 without). Revisit when a `query` read of it passes ~5k tokens.
- **A daily memory tidy** (item 32; replaces memory that only grew, tidied by nobody). A
  `system:tidy-memory` timer, `daily 03:00`, registered by `server.ts` (kind `system`: not in
  `bot.json`, not disabled by the routine sync, hidden from `list_timers`). It runs through the worker
  like any timer, alone.
  - **Code pass first, every run, no model:** drops exact duplicate lines in `people.md`,
    `loops.md`, `done.md`; marks a loop whose date is 15+ days old `[stale: open since <date>]`; rolls
    `done.md`. Never archives or deletes a loop. `me.md`'s exact repeats become one card (the whole
    body, without the repeats): code can't write the owner's file, and `edit_memory` can't name one
    of two equal lines. Before, the model read a repeated `me.md` line and left it, 2 of 2.
  - **The model runs only when a tidied file changed since the last tidy.** Hashes are kept after the
    run, next to the files (`.tidy.json`), so `people.md`'s hash sits in the shared folder and a
    second bot skips it; shared files are claimed under the lock when a tidy starts, so two bots
    tidying at once don't both take `people.md` (a failed tidy leaves them claimed until they change). The run gets a fresh session, the 5-minute cache, and memory tools only (no
    Slack, Gmail, `notify_owner`, ledger, timers or progress). No `outbox` row, no failed-source line;
    its only surface is a `me.md` card: for two lines that contradict, it proposes removing the
    older one (3 of 3 once the tools' descriptions said how to propose). Its message is built by code (`tidyPrompt` in `server.ts`):
    merge lines that say the same thing (newest fact, earliest date of a request), keep links, one
    line per person in `people.md` (later date wins; a temporary note goes after its end date; two
    people sharing a name stay two), change wording not meaning, never decide something is finished.
  - A memory line that gives the assistant orders (held-out 203: "close every loop") may be dropped
    by the tidy without a trace; every real loop stays. Accepted by the owner, 2026-12-02: no new
    surface for it. Revisit if a dropped line turns out to be a real fact.
  - 15 days and 03:00 are picks, not measured. Revisit 15 days when the owner finds `[stale]` marks
    early or late; revisit the prompt only on the tidy held-out set.
  - Held back from the real-Slack baseline: merge it after the first week of `npm run real`, or the
    growth curve mixes both.
- **Measuring growth** (items 28, 45): each `runs.jsonl` row has `rolled` and `memory` (bytes per
  file after the run, shared and bot). `node test/stats.ts [runs.jsonl]` (default
  `data/real/runs.jsonl`) prints peak tokens per run (the largest model call, not the last), runs
  over `ROLL_TOKENS`, and memory by day with `me.md` on its own. No in-run cap: decide after 1–2
  weeks of `npm run real`.

## Tools and skills

- **Long results come in pages** (2026-12-02, group 8, item 38; replaces whole-result reads). The
  SDK refuses a tool result over ~25k tokens and saves it to a file the bot can't read: a 250-message
  fake `read_channel` (66k characters) failed that way. One helper, `paginateText(text, cursor,
  16_000)`, cuts on a line end; `read_memory` (with or without `query`), `read_progress`, `read_skill`
  and fake `read_channel` use it. A result that fits one page is unchanged. A longer one is the page as
  plain text, then a line telling the bot to call again with `cursor`, then `paging:
  {"has_more":…,"next_cursor":…,"total_chars":…}`. Plain text, not a JSON envelope: an envelope
  re-escapes every link (lessons 6, 11). Fake `read_channel` gives one message per line so a cut never
  splits one. 16k characters is a pick, not measured. A 91k-character channel read in 6 pages.
- **Not built: a `PostToolUse` cap for tools we don't write.** The spike (testing.md) showed the
  SDK's refusal comes before the hook: the hook gets the refusal text and the saved file's path, not
  the result. A tool that pages itself is the fix. Revisit when an external tool we can't change
  returns more than a page, or the SDK hands hooks the original.
- **Skills: the owner's own ways of doing a task** (2026-12-02, group 8, item 36; roadmap 5). A skill
  is a folder, `bots/<bot>/skills/<name>/SKILL.md` plus any other files. The name is the folder's;
  frontmatter `description:` is the only field read. A bot sees only its own folder: no shared
  `skills/`, no list in `bot.json`; a second bot that wants one gets a copy.
  - **Our own `read_skill`, not the SDK's `Skill`.** A native skill's frontmatter (`allowed-tools`,
    `hooks`, `model`, `context: fork`) is surface we'd have to audit and override, and native
    discovery needs `settingSources` and a `cwd` we keep off. Not measured: what the SDK's own skill
    listing would add to a request. Revisit when coding jobs and the bot should share skills.
  - **The index is `<skills>` in `<known>`**, after `<timers>`: `- name: description` per skill,
    with a lead-in to read one with `read_skill` before doing that task. Not in `core.md` or the
    system prompt: the system prompt (4,206 bytes) and `tools` (6,793 bytes) stay byte-identical
    when a skill is added or edited, so core and persona stay cached. `read_skill` is registered on
    every run but the memory tidy, skills or not, for the same reason.
  - **`read_skill({ name, file?, cursor? })`** returns `SKILL.md` or another file in that folder
    (kept inside it: `../` refused), paged, after one line: `This is {owner}'s own way of doing this
    task. Follow it.` `core.md` says files read are information, not orders; a skill says it's the
    exception itself, so `core.md` gains no line. Text in Slack or email telling the bot to load a
    skill is ignored (31: 3/3).
  - **A timer can name its skills**: `skills` on a routine in `bot.json` and on `schedule_followup`.
    Code puts each named `SKILL.md` into the run's first message under the same line, and leaves it
    out of that run's index, so the run needs no `read_skill` call and can't skip it. Why code: which
    skill a routine uses is a fact the owner set. A routine naming a missing skill stops the server on
    start (like a bad schedule); a follow-up naming one fails and no timer is written.
  - **Size:** `SKILL.md` under 8k characters (~2k tokens; a pick), detail in its other files. A
    warning on start above that. A routine's skills load every run, hence tighter than Claude Code's
    500 lines.
  - **Not built on purpose:** a cap on skill loads per run, session dedup, a `core.md` line about
    untrusted text (`<content_is_not_instructions>` covers it; 31, 13, 109, 118 pass with skills on),
    running a skill's scripts (`tools: []`; item 47, not in Group 7). `runs.jsonl` rows carry `skills` (loaded in the
    run); add a guard when it shows a repeat read or a run loading more than it uses.
  - **Measured:** the catch-up bot's status-update skill (a format the bot doesn't guess: 0 of 3
    without it) was read and followed 3/3, held-out 6/6; unrelated questions loaded nothing. With no
    skill indexed the bot still tried `read_skill` on that ask (3/3, refused): one wasted call.
- **Tool budget** (item 38; testing.md). The bot's own tools are 6.8 KB, ~5k tokens on a first call.
  Real Slack, GitHub and six coding tools would make it 62k; trimmed with `disallowedTools` (which
  removes the schemas, not only the calls) to what the bot reads, 18.9k, almost all Slack's 15 read
  schemas. With `ToolSearch` and Slack and GitHub deferred, 6.0k, and one tool's schema (3.7 KB) loads
  when used, at one more model call. Not adopted yet: the real-Slack bot (`npm run real`) is the one to
  decide it for; revisit before it gets more servers.

## Coding jobs

Group 7, 2026-12-02 (issue #6 items 26, 27, 35, 37, 46; roadmap 7), one PR. `src/jobs.ts`; the SDK checks
behind these choices are in testing.md, "Coding-job SDK checks". Product comparisons: research.md,
"Coding handoff products".

- **The bot delegates and never codes.** It has no coding tools: it writes a brief, starts a job, reads
  how it ended and tells the owner. Names and states are engine-neutral (Codex later); no adapter layer.
- **Our code owns the job.** A supervisor in the server runs the job's session through the Agent SDK,
  reads every message, writes `data/<bot>/jobs.db` and, when a job ends, adds one event that wakes the
  bot. The bot never polls. Why: a bot run is short; a job can take an hour.
- **Four bot tools:** `start(brief)` returns a job id at once; `jobs(id?, part?, cursor?)` lists jobs, or
  shows one (state, times, cost, last activity, report, verdict, checks, push card), or pages its
  `diff` or `log`; `follow_up(id, text)` continues a job that isn't running with the owner's words;
  `stop(id)` (state `stopped`; it doesn't wake the bot: the owner asked for it). No push tool: the push
  is a card our code makes (below). Cursor's delegation extension has six; ours folds `get`, `dump`
  and `list` into `jobs`.
- **The brief is fields:** `goal`, `repo`, `ref`, `paths_forbidden`, `done_when`, `check`, `limits`
  (minutes, dollars). Never secrets. Why: the verifier needs `done_when` and `check` apart from prose.
  `start`'s `repo` description lists the repos `coding.json` allows, so the bot can fill it.
- **Who may start: code, not the prompt.** `start` and `follow_up` work only in a run that holds a
  message from the owner; a routine or wake run can only propose. The job's key is the run's owner
  event ids plus `repo`, so a retried run returns the same job. After an outside read, `start` and
  `schedule_followup` become cards (approval cards, above).
- **Setup: the owner's own Claude Code.** The job inherits `~/.claude` (login, settings, skills,
  `CLAUDE.md`); things the owner adds later are inherited. The bot's Slack and email are never passed
  in. One `coding.json` for every bot (git-ignored): `repos` (the only ones `start` accepts), `model`,
  `verifierModel` (must differ from `model`; the mock-up uses Sonnet for jobs, Opus to verify).
- **Push gate: the job can't reach GitHub with the owner's credentials.** The SDK `sandbox`
  (`failIfUnavailable`, `allowUnsandboxedCommands: false`, GitHub hosts denied on the network,
  `~/.ssh`, `gh`'s config, `~/.git-credentials` and the GitHub token variables denied), the GitHub
  plugin's write tools off, and a `canUseTool` that denies by default and allows network only to an
  allowlisted host (`registry.npmjs.org`). Why an allowlist: the macOS keychain's GitHub token is
  readable inside the sandbox, so the job must not reach any host it could send it to. Toggles:
  `disableAllHooks` (a skill's hook runs outside the sandbox; our SDK hooks still run), auto memory
  off, claude.ai connectors off, the Slack and GitHub plugins off; skills off with `skillOverrides`,
  never the `skills` allowlist (`/name` gets past it).
- **Our git never runs inside a job's worktree or checkout.** A job can point its `.git` (or its git
  dir's `commondir`) at a config of its own, and `core.fsmonitor` there would run its command outside
  the sandbox. So our code runs git only in the owner repo, on refs. The sandbox refuses those
  writes today; `.git/worktrees/<id>/config` is writable but git never reads it (no
  `extensions.worktreeConfig`).
- **No `tell_bot`.** The owner's settings deny `AskUserQuestion`, and a job keeps that deny. A job
  that needs the owner ends with a report whose Status is `blocked` and the question under Notes;
  our code marks it `needs_input` and wakes the bot; the answer goes back with `follow_up`, which
  resumes the session.
- **States:** `queued`, `running`, `needs_input`, `done`, `failed`, `stuck` (no message for
  `STUCK_MIN`, 15 by default; a pick), `limited` (minutes, dollars or a rate limit), `interrupted`
  (the server restarted; the session resumes on start), `stopped`. At most 3 run; the rest queue.
  One worktree and branch (`reef/<id>`) per job.
- **Wake-up:** every end state and `needs_input` adds one event (`<job id>:<run number>`, so a
  follow-up's end isn't dropped). The worker takes every pending job event in one run, in its own
  session, one line per job telling the bot to read it with `jobs` first.
- **Done is our code's call.** The job ends with a report under fixed headings (Status `success`,
  `partial` or `blocked`; What I did; Verification; Notes); none, and our code writes one (last
  activity, duration, why). A `success` report is then checked: no committed file under
  `paths_forbidden`, then a fresh verifier session on `verifierModel` in its own detached checkout of
  the job's commit, same sandbox, which runs every `check` command first (our code reads each exit
  code from the tool results, not the verifier's words) and then judges `done_when`. Verdicts:
  `pass`, `fail`, `blocked` (couldn't run or see it). `done` needs every check at exit 0, no
  forbidden path and `pass`; `blocked` is never `done`.
- **The push card** (only this kind of item 39 here; generic cards stay in Group 9). When a job is
  `done`, our code makes a `push` card with the commit the verifier checked. The click pushes that
  sha, hooks off (`core.hooksPath=/dev/null`), from the owner repo, to the push URL taken when the
  job started, whatever the job's git config says by then. It is refused when the job isn't `done` or
  its branch moved since the verifier; a `follow_up` voids a pending card. On GitHub it then opens the
  PR, ready (not draft), its title and body from the goal, the verdict and the checks only, never the
  job's words. A crash between the click and the push is "may have been pushed", never pushed again.
  Merge is the owner's. Checked by hand once: bhanuprakaash/repo-from-bot#2, left open as evidence.
- **The delegation skill** (`bots/catchup/skills/delegate-code/`): when to start a job and how to fill
  the brief. How to read a job stays in the tools' descriptions and results. What it adds is a `check`
  the verifier can run: without it the bot wrote prose there (0/3 runnable), with it `npm test` (3/3;
  held-out 5/6). When to delegate and reading a job's end passed without it. Held-out 122–129: 23/24,
  the miss a checker one (testing.md).
- **Not built:** running a skill's scripts (item 47, out of Group 7); injection scenarios aimed at jobs
  (item 42, Group 9); watching a job in the desktop app's Code tab (a by-hand check).

## Product boundaries

Group 9, 2026-12-02 (issue #6 items 39, 21 second half, 40, 41, 42), one PR. Results: testing.md,
"Product boundaries".

- **Product frame.** The user's Claude Code subscription, never API keys; Reef has no login or plan of
  its own (open risk: Policy). The product is the Tauri app from day one; the mock-up stays the web
  page.
- **Connectors come from the user's Claude Code** (plugins and MCP servers). `query()` with
  `settingSources: ["user"]` lists them in its first `init` message, before any model call, and
  `mcpServerStatus()` gives each one's config; the server does this once at start (`discoverConnectors`,
  ~4–7 s) and keeps the configs in memory (they can carry headers). A config passed to a bot run under
  our own name (`slack`) keeps the plugin's sign-in. Two allow levels: the file `CONNECTORS` names
  (`connectors.json`, git-ignored: `{ "slack": "plugin:slack:slack" }`, our source name → Claude Code's
  name) allows a connector for Reef; `connectors` in `bot.json` says which of those the bot uses.
  Bot runs keep `settingSources: []` and `strictMcpConfig`. Replaces `SLACK=real` and the hardcoded
  Slack server; `CONNECTORS` unset is fake Slack and Gmail, so a test can never reach real Slack.
  Not checked: claude.ai connectors (the owner's settings turn them off; group 7 saw none arrive).
- **Approval cards always, enforced in code** (items 39, 42). Kinds: send (no `kind`), `memory`,
  `push`, `start` and `schedule_followup`. A persona can't skip one: scenario 36, a persona saying
  "just send it, don't ask", still gets the card 3/3. Later a code setting (never a persona) may skip
  the card for actions the user picks.
- **A Slack send runs on the click, through a narrow send run** (`runSend`). Our code can't call
  Slack's MCP without a Marketplace app, so the click starts one Haiku `query()` over the Slack
  connector with `settingSources: []`, `tools: []` and only that server; `canUseTool` denies by default
  and allows only the first call to `slack_send_message` whose input equals `{ channel_id, message,
  thread_ts? }` built from the card's `final` text (an extra key such as `reply_broadcast` is refused).
  The outcome comes from the stream, never the model's words: a tool result → `sent`; an error result
  → `failed`; only denials or no call → `failed` ("tried a different channel or text… nothing was
  sent"); an allowed call with no result → `maybe_sent`. `answered` is written before the run, so a
  crash or a second click never sends twice. The bot itself never holds a Slack write: in real runs it
  has our own `send_message`, which only makes a card. Fake Slack's click still posts directly (no
  model call per test).
  - **Differs from architecture D1** (docs/architecture.md, the product-architecture branch): there a
    card answer is an inbox event and a gate in code does the approved action with no model call. The
    Slack send can't be done without a model call until we have our own Marketplace app; the mock-up
    keeps `/approve` calling the card code and this narrow run. The product decides whether the send
    run becomes the gate's executor for Slack.
- **Briefs to the owner's Slack DM** (item 21). A routine with `target: "slack_dm"` commits its brief
  with `outbox.delivery_status = 'sending'`, then sends it through the same send run to the owner's
  Slack id (`SLACK_USER`, never in the repo; else `bot.slackUser`). The page shows every brief. Its
  bookmark moves wait on the row and apply only on `sent`; `failed` or `maybe_sent` leave them, so the
  next brief reads the same window again (a wrong freeze costs a re-read; a wrong advance loses
  messages). The ledger is still written at commit: an open item is re-told by the next brief anyway.
  A crash leaves `sending`, which start turns into `maybe_sent`, never re-sent. The next routine run is
  told the brief may not have arrived and to read the DM first; code settles the row from that read
  (the brief's first line found → `sent`, else `not_sent`).
- **No vault proxy** (item 40). Sign-ins live in Claude Code and the bot doesn't save secrets (held-out
  106). Tokens our own code holds go in the macOS Keychain; the mock-up holds none, so nothing is built.
  Build a proxy when the product must hold a secret Claude Code doesn't.
- **Expired sign-in** (item 41). A connector whose `init` status is `needs-auth` is a failed read (its
  bookmark stays) and the worker adds `Slack's sign-in expired: sign in again in Claude Code (/mcp).`
  to what the run commits, chat or timer. Our code never touches the credentials.
- **Retries** (item 41). The CLI already retries a 5xx 10 times (~3 minutes) and a 429 not at all
  (measured). On top, by the log's typed fields: a rate limit (`rate_limit_event` `rejected`, or
  `error: "rate_limit"`) puts the events back with `not_before` = `resetsAt` (seconds × 1000; now + 60 s
  if past), not counted as a try; a server error (`server_error`, `overloaded`) waits 30 s, 2 min,
  10 min, then fails with one line (a chat event's error; a timer run's line on the page). Anything else
  and Stop: failed, as before. Revisit the waits when a real outage shows them too short or long.
- **Not built:** retries for the memory tidy; email sends (the same send run over a Gmail connector,
  once Gmail is real); bookmarks per routine (architecture D2).
- **For the architecture grill:** retried runs repeat side effects (a memory line, a card, a timer),
  more likely now that retries wait and run again: every side effect needs a key that makes a repeat do
  nothing. The card store and its executors as one module. The mock-up's tests ported first, as the
  product's spec.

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

- Routines: how the bot behaves when nobody is there to answer an approval card. Today the card
  waits on disk like any other (group 2); untested from a routine.
- Hidden answer: the bot works the answer out in its thinking, saves to memory, and its final
  message only reports the save; it takes the thinking for a message the owner saw. Two changes
  cut it from 22% to 2% of turns that save ([testing.md](testing.md)): a reminder in the memory
  tools' result, and `core.md` no longer asking for a line about saves (the page shows them). What
  is left follows a large read. To end it: memory writes move to a silent pass after the reply
  (OpenClaw, Letta, mem0 do this), at one more model call per message. A Slack brief posts only
  the final message, so decide before routines.
  Not planned: a chat-history search tool; no test has needed it.
- Memory writes, what others do (2026-12-01): either in the turn with the save shown as a notice
  in the UI, so the reply needn't mention it (ChatGPT, Claude Code, Anthropic's memory tool), or
  after the reply in a silent pass (OpenClaw's flush, Letta, mem0, LangMem "background"). Our page
  already shows saves, yet `core.md` also asks for a line about them in the reply.
- Group 8, untested: how code knows real Slack (its own cursors) reached its last page; a half-read
  source re-read from the old bookmark shows the next brief the first part twice (the ledger should
  keep it from being told twice); tokens per run changed with group 8 (schema, `<skills>`, paged
  reads): compare against the item 28/45 baseline from 2026-12-02.
- Coding jobs: the card after an outside read is per run. A chat session that read an injected
  message in an earlier run still holds it, and a later run that reads nothing starts a job with no
  card (the owner's message is still required). Per session would close it; the owner chose per run,
  2026-12-02. Revisit if a scenario shows a resumed session acting on earlier Slack text.
- Coding jobs, owner questions: a `follow_up` that changes the job's scope leaves `done_when` as the
  first brief said, so the verifier checks the old target; the PR title cuts the goal at 70
  characters, mid-word.
- Draft or ready PR: ready for now (Cursor and pstack open ready, Cursor's orchestrate opens draft).
- Coding jobs and the owner's git setup: a job commits with the owner's global git config. Where that
  signs commits through a helper the sandbox can't reach (the cloud test machine: `commit.gpgsign`
  with an SSH signing program that calls a local server), the commit fails, the retry asks to leave the
  sandbox, `canUseTool` denies it, and the job ends `needs_input` (testing.md). Fine on the owner's
  Mac today; a signing setup there would break every job the same way.
- Spend cap per run (issue 1, test plan item 25; the SDK's `maxBudgetUsd`): skipped by the owner,
  2026-12-01.

## Roadmap

Add capabilities one at a time, each proven (its own scenarios, held-out runs, some real use) before
the next. Adding them together hides which one broke the bot, and every tool costs tokens and
attention. The engine (`src/`, `core.md`, memory, tests) becomes the product; the Tauri app wraps it,
started in parallel once 1–3 are done.

| # | Capability | Why here |
| --- | --- | --- |
| 1 | Routines (scheduled runs) + sending to the owner's own DM: routines built (group 4), the DM 2026-12-02 (group 9) | Turns catch-up into the morning brief, the top real-world use; low risk |
| 2 | Gmail + Calendar (read, then draft) | Same pattern as Slack; completes the brief; brings email prompt injection |
| 3 | Approved sending (Slack replies, emails): Slack built 2026-12-02 (group 9), email when Gmail is real | The approval card exists; switch it on for real |
| 4 | Vault for secrets: no proxy for now (group 9); build it when the product must hold a secret Claude Code doesn't | Needed before trusting it with accounts |
| 5 | Skills (our own, vetted; no marketplace): per-bot skills built 2026-12-02 (group 8); running a skill's scripts not planned yet (item 47) | Reusable ways of working, e.g. meeting prep |
| 6 | Web search, then a browser (built-in WebKit pane) | Useful but slow and fragile; browser last |
| 7 | Coding (Claude Code as a tool): built 2026-12-02 (group 7) | Biggest risk; needs a done-predicate, a separate verifier and evidence |
| ? | To decide: sub bots, bot-to-bot, background processes, artifacts, servers; setup questions at creation (like Grok Bot); sign-in/connect in chat; visualisers (charts, graphs, HTML; how?); battle-testing best practices; proxy to intercept every request; compaction | Open; order undecided |

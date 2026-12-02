# Product plan

Turning the mock-up into the product: what is decided and what is still to grill. All decisions
2026-12-02 unless dated. The mock-up is the reference for behaviour, UI and earlier decisions
([design.md](design.md)); its code is not carried as-is.

Each decision: **the rule**, then why, then what it replaces or when to revisit, if any.

## Settled

### Project and stack

- **A new repo**, `bhanuprakaash/reef-bot`, not atoll and not the mock-up (now `reef-bot-mock`).
  - Copy from atoll (`~/personal/atoll`): the Tauri shell, the sidecar start-up, the UI ideas, the
    product principles (atoll's `AGENTS.md` and owner-taste file: conversation first, one pending item
    shown once everywhere, plain words, evidence over claims, calm colour, own components, designed
    errors).
  - The mock-up is not maintained as a separate project.
- **Tauri (shell) + React (UI) + Go (backend) + a TypeScript engine (Claude only).**
  - Go owns all logic and state: worker, session decisions, timers, cards, jobs, SQLite, memory
    files, the HTTP + SSE API for React.
  - The engine is a thin TypeScript process that only runs the Agent SDK's `query()`. It holds no
    state: it streams every SDK message to Go and asks Go for every `canUseTool` and hook decision.
  - Our tools live in Go, served as an MCP server over local HTTP; the SDK reaches them with
    `mcpServers: { reef: { type: "http", url } }`. Memory, Slack, cards and jobs never cross into TS.
  - Go spawns the engine and talks to it over stdin/stdout, one JSON message per line. Go exiting
    closes stdin and the engine exits.
  - Why: Go for the product (atoll's code, tests and style carry over); the SDK for Claude (all the
    mock-up's behaviour was tested on it, and it has no Go version).
  - Replaces: "TypeScript backend, Go dropped" (a misreading, corrected by the owner the same day).
- **Engine: the Claude Agent SDK only.** Codex, if added, gets a small engine of its own the same way.
- **Engine runtime: Bun, compiled to one binary** (`bun build --compile`).
  - Spike 1 (Bun 1.4.5, SDK 0.3.332, macOS arm64): the 87 MB binary, run from another folder, ran
    one `query()` with the mock-up's options (`tools: []`, clean `env`, empty `cwd`), an in-process MCP
    tool and `canUseTool`.
  - Spike 2 (Go 1.25): a Go binary served one tool over MCP HTTP and spawned the compiled engine. The
    SDK reported the server `connected`; `canUseTool` and `PostToolUse` round-tripped to Go over
    stdio; the tool ran in Go; the run ended `success`; closing stdin stopped the engine in 3 ms.
    Whole run 5.3 s on Haiku.
  - Not tested: Tauri starting the Go binary (atoll does this).
- **The engine is told where `claude` is** (`pathToClaudeCodeExecutable`).
  - Why: the SDK's own CLI is a separate 368 MB package a compiled binary can't find ("Native CLI
    binary for darwin-arm64 not found"). The installed `claude` (2.1.325) and the SDK's (2.1.332)
    both worked. Which one ships: Distribution, under Still to grill.

### Storage

- **Everything local, under `~/.reef/`.**
  - Why not `~/Library/Application Support`: the owner opens and edits these files, as with `~/.claude`.
  - Revisit: if the app goes to the Mac App Store (its sandbox requires Application Support).
- **One SQLite database**: bots (settings and persona), events, outbox, timers, jobs, approval cards.
- **Files**: memory, `progress/`, skills, job logs, job worktrees.
  - Why: the bot reads and writes memory through its tools; a skill is a folder with more files.
- **Bot settings and persona in SQLite**, edited in the app.
  - Replaces: `bot.json` and `persona.md` ("a bot is a folder").
  - Why: the mock-up copies routines from `bot.json` into `timers` on start, two copies of one fact.
- **Approval cards are rows**: columns for what code queries (kind, state, ids, times), a JSON column
  for what differs by kind.
  - Why: a card changes in the same transaction as events and outbox.
  - Replaces: `data/approvals/*.json`.

### Backend ↔ UI

- **Contracts: Go structs are the source; TypeScript types are generated from them** (`tygo`), for
  requests, SSE events and cards. A check fails when the generated file is out of date.
  - Why: a shape changed on one side fails to compile on the other instead of breaking at runtime.
  - Replaces: one shared TypeScript file (no longer possible with a Go backend).
- **No wake-up ping from Tauri.**
  - Why: the scheduler checks every 10 seconds, so it catches up right after the Mac wakes.
- **Status line**: one line while a run works, one sentence per tool call, written by our code
  ("Checking #eng…"), sent over SSE, live only. As in the mock-up. Shown as three soft dots in the
  bot's own colour, pulsing, then the sentence in muted text ("Thinking", "Checking #releases");
  still under reduced motion. Replaces grey dots (owner, 2026-12-02).

### Bot behaviour

- **Memory saves happen in the turn and show as a notice**; the reply doesn't mention them. As in the
  mock-up. A silent memory pass after the reply is not planned.

### Connections

- **Two kinds, one shape.** Borrowed (from the cloud: Claude's connectors) and provided (Reef's own
  app). Each has a kind, how the bot reaches it (MCP server or our tools) and a sign-in state. Tokens
  in the macOS keychain.
- **For now: Slack borrowed, Gmail provided.** Slack through Claude's Slack connector, as in the
  mock-up. Gmail through our own Google app, not borrowed.
  - Gmail read is a restricted scope: our Google project stays in test mode, where sign-ins expire
    every 7 days.

### Coding

- **The coding agent is a part Reef provides**: on/off and its settings (models) in Settings.
- **No repo list.** The bot puts the repo path in the brief from what the owner said; code only checks
  it is a git repo, then makes the job's worktree from it.
  - Why: injected text is covered by the general approval feature (a `start` after an outside read
    is a card; design.md, "Approval cards").
  - Replaces: `coding.json` `repos`.
- **Questions about a repo go to a read-only `explore` job.** The bot has no file tools.
  - The job: same runner and sandbox, no edits or commit, no verifier, no push card. Its report wakes
    the bot, which answers.
  - Follow-ups: `follow_up` resumes the same job's session (cached an hour), so it doesn't explore
    again. The bot answers from the report when that's enough. A new job only for another repo or
    topic.
  - Why not file tools on the bot: they'd reach the whole Mac from a session holding Slack and email
    text, and repo reads would fill the chat session (40k roll-over).
  - Scope: a few questions. Deep analysis or a grilling session belongs in Claude Code itself.
  - Cost: an answer that needs the repo comes as a second message.
  - Others: Grok Bot has a cloud computer with a command line and files and hands coding to Cursor
    Cloud Agents (docs.grok.com, "How Grok Bot works"); our job's sandbox plays its cloud computer's
    part.

### Process lifecycle

- **Process tree: Tauri → one Go backend → one engine per run → `claude`.** A run is a bot run, a
  coding job's session or the verifier.
  - Why one per run: stopping a run is killing its process group; a crash hits one run; no
    multiplexing. Starting `claude` costs more than the engine anyway.
- **Start-up** (atoll's, with two changes):
  1. Tauri makes a per-launch token and starts Go with it (env) and `--exit-on-stdin-close`.
  2. Go locks `~/.reef`: one backend per database; a second app instance shows an error.
  3. Go migrates the database, then recovers: running events back to pending, running jobs to
     `interrupted`, answered cards to "may have been sent".
  4. Go binds port 0 (the OS picks), prints `{"ready":true,"port":N}`, starts the scheduler.
     Replaces atoll's fixed 4317, which broke updates with "port in use".
  5. Go serves the React app. Tauri opens `http://127.0.0.1:N/?token=…`; Go swaps the token for an
     HttpOnly cookie used by fetch and SSE (`EventSource` can't send an `Authorization` header).
- **Engines:** Go starts each in its own process group and kills the group on stop or timeout. The
  engine aborts `query()` (`abortController`) when its stdin closes. Stop closes stdin, then kills
  the group after 2 s.
  - Why, tested 2026-12-02: SIGTERM or SIGKILL of the engine mid-run left `claude` running, orphaned
    and spending tokens. Killing the group stopped both. Closing stdin with the abort stopped both in
    ~3 s; without the abort the engine kept running.
- **Closing the window doesn't quit**: the app stays in the tray so routines run. Quit: Go stops
  taking work, closes every engine's stdin, kills the groups after ~2 s, exits.
  - Runs cut off by a quit are retried on the next start, like a crash: quitting isn't the owner
    saying "don't answer". (The Stop button marks a run failed, not retried.)
  - Coding jobs become `interrupted` and resume on start, as in the mock-up.
- **Crashes:**
  - Engine or `claude`: the run ends with an error; its events fail, not retried (mock-up rule).
  - Go: its engines abort themselves; Tauri restarts Go (at most 3 times a minute, then a designed
    error); Go recovers on start.
  - Tauri: Go sees stdin close and shuts down cleanly.
- **Headless:** `reefd --home <dir>` on port 0, no Tauri: development (browser + Vite), end-to-end
  tests and verify skills. Same binary, same path.
- **Logs:** `~/.reef/logs/reefd.log`, rotated; each engine's stderr goes into it.
- **Sleep and wake:** nothing extra. The scheduler catches up within 10 s; a run cut off by sleep
  fails on the network and takes the normal error path.
- **Open:** a retried run repeats tool side effects (a second memory line or card), the mock-up's
  retry gap; fixed with idempotent tools under stores. App updates: Distribution.

### Product layout

Reference: a chat app like the owner's screenshot (2026-12-02): bubbles for both sides, cards as
rounded boxes, a sidebar of bots. Atoll's look underneath (tokens, Geist, creatures, calm colour,
designed errors); its threads and thread tabs go, since a bot has one chat.

- **Sidebar:** pinned bots as large creature tiles (three across), then the other bots as rows
  (creature, name, a one-line preview), search and New bot at the top, the owner and Settings at the
  bottom. No Now view.
- **A bot's chat:** both sides in bubbles (the owner's light, the bot's dark); routine posts
  labelled ("Morning brief · 8:30"); `[Update: …]` outcomes as quiet lines; day dividers; the status
  line while a run works; memory-save notices. Composer: message, then Send or Stop.
- **Cards** are rounded boxes in the chat: a muted kind line ("Needs your OK"), a title, a one-line
  detail, a primary light pill and a secondary outline pill (Send it / Edit first; Start / Not now;
  Push). Replying in chat also resolves a card. Job cards show state, then report, verdict and checks.
- **Header island:** the bot's creature and name, centred. It only shows which bot this is.
- **Bot drawer**, from an icon at the header's right: docked on the right like atoll's Bot settings
  (the chat narrows beside it, nothing covers it), at most 420 px, saves as you change it. Top: one
  large creature with previous/next arrows and dots, the name, colour swatches (atoll's 9). Tabs
  under it: Profile (name, persona, model, effort, time zone, which connections and coding jobs this
  bot can use, pin, delete), Work (routines, follow-ups, coding jobs), Memory (memory files, skills);
  small colour dots, the picked one ringed. Fields are
  grouped rows with the value on the right, atoll's style, not bare form inputs.
- **App Settings:** General (data folder, launch at login, updates), Claude (path, version, sign-in),
  Connections (borrowed: Slack; provided: Gmail), Coding agent (on/off, models), Shared memory
  (`me.md`, `people.md`), Usage (cost per bot and day).
- **Tray:** Open and Quit. **No notifications** for now.
- **New bot:** a short form (name, look and colour, persona, model).
- **First run:** check `claude` is installed and signed in, create `~/.reef`, offer the mock-up
  import, connect Slack, make the first bot from a catch-up template.
- **Before building, a visual mockup** in Reef's look, as an artifact.

### Carrying behaviour over

What the mock-up holds: `core.md`, the catch-up persona, two skills (`delegate-code`,
`status-update`), 17 tools' descriptions and result texts, the lines code adds to a run (`[Update: …]`,
`[Now: …]`, the late note, the failed-source line, the tidy prompt); 32 tuning scenarios, 29 held-out,
6 tidy held-out, ~70 worker tests, `replay.ts`; `fixtures/slack.json`, `fixtures/gmail.json`;
`design.md` and issue #6 items 8–47.

- **The mock-up is frozen as the reference once Group 9 lands**, tagged `mockup-final`.
- **Prompt text is copied word for word**: core, persona, skills, every tool description and result
  text, every line code adds. Why: their held-out pass rates depend on the wording.
- **A prompt diff proves it.** The same scripted conversation runs through the mock-up and the
  product; the fake API records each request (system prompt, tools, first message) and the two are
  compared. Every difference is a listed, deliberate change.
- **Fake Slack copies Claude's real Slack connector** (its tool names and result shapes), not the
  mock-up's fake. Why: the product uses the real connector. Cost: the evals get a new baseline.
- **The ~70 worker tests split by what they test:** system behaviour (queue, crash and retry,
  at-most-once cards, timers, bookmarks, ledger, locks) → Go end-to-end with scripted replies; model
  judgement → evals. Each becomes a `behaviours.md` line.
- **`behaviours.md` is seeded per feature as its slice starts**, from `design.md`, issue #6 and the
  worker tests; the owner approves each feature's lines then.
- **Parity bar:** every system behaviour test passes; held-out pass rates at least the mock-up's
  latest in `testing.md`, 3 runs. Known failures (tuning 4 and 8, held-out 101) may stay, not worse.
- **The owner's data is imported once:** `reefd import-mockup <path>` brings memory files, skills,
  bot settings and persona (into SQLite). Chat history, cards and jobs stay behind.
- **Known gaps** from issue #6 (retry side effects, session-size overshoot, clock drift) are fixed in
  the slice that touches them.

### Distribution

Atoll's setup as the base (its `tauri.conf.json` and release job).

- **v1 is for the owner only, Apple Silicon only.** Friends, Intel and API-key ("bare") mode later.
- **Ad-hoc signed, not notarized**, like atoll; first open needs System Settings › Open Anyway.
  - Revisit with a Developer ID when friends use it. Each update's new signature may make macOS ask
    for keychain access again (believed, not checked).
- **Releases are built locally:** `make release` builds the Go backend, the Bun engine, the Tauri app
  and `.dmg`, signs the update and publishes a GitHub release with `gh`. The updater key stays on the
  owner's Mac. (No CI yet.)
- **Updates:** Tauri's updater reading the latest GitHub release, as atoll. Settings › General shows
  "Update ready"; the owner clicks Install; the quit follows Process lifecycle (cut-off runs retry,
  jobs resume as `interrupted`).
- **The bundle:** Tauri shell, Go backend and Bun engine (`externalBin`). Not `claude`.
- **`claude`: the owner's installed one.** Found through the login shell's PATH (GUI apps get a bare
  one), overridable in Settings › Claude; a version below the SDK's tested minimum shows a designed
  error with the update command.
  - Why: already installed and signed in; coding jobs already inherit `~/.claude`; saves 368 MB.
  - Replaces: the open choice between installed and shipped.
- **Menu bar icon always** (Open, Quit); Dock icon only while a window is open. **Launch at login**
  (Tauri autostart, a LaunchAgent), on by default: routines run only while the app runs.
- **Database backup before migrations:** `reef.db` copied to `~/.reef/backups/`, last 3 kept; a
  failed migration shows a designed error and leaves the old database in place.
- **Versions:** `v0.x` tags; the app's version comes from the tag.
- **Name: Reef Bot; bundle id `dev.reefbot.app`.** Sits beside atoll's "Reef" (`dev.atoll.desktop`).
- **Repo: `bhanuprakaash/reef-bot`, public** (the updater reads public release URLs, no token).
  The mock-up moved to `bhanuprakaash/reef-bot-mock` (2026-12-02); its issues (#1, #6) and PRs went
  with it. Full links to the old `reef-bot` now open the new repo.

### Verification

Sources: Anthropic's verification essay ("How the Claude Code team thinks about verification",
claude.dev / Addy Osmani on X, 2026-11), Claude Code best practices and Code Review docs, the Rust
migration and Managed Agents posts; atoll's testing lessons (`docs/design.md` Testing,
`docs/e2e-workflow-proposal.md`); the mock-up's [lessons.md](lessons.md).

- **End-to-end first.** Why: they're hard to fool; unit tests can pass with the feature broken
  (essay). Levels:
  1. Backend end-to-end, the contract: the real Go binary, the real engine and `claude`, a temp
     `~/.reef`, a fake Anthropic API, fake Slack and Gmail. Driven over HTTP + SSE. Atoll's Go
     harness carries over.
  2. UI end-to-end: Playwright on React + the real backend + the fake API. A few flows per feature.
  3. Unit and property tests only for fiddly rules (timer slots, lateness, bookmarks, card states,
     paging). Property tests: Go `rapid`, TS fast-check.
  4. Static: Go `gofmt`, `golangci-lint` (includes `go vet`, staticcheck), `go test -race`, atoll's
     `go-style.md`; TS `tsc` + Biome (UI and engine); Rust `cargo clippy` (the shell).
  5. Real-model evals: the mock-up's scenarios and held-out set, 3 runs each, paid, before merging a
     prompt or tool change. The judge is advisory.
  6. Tauri shell: a short checklist by hand.
- **The model is faked at the API, scripted per test; no recordings.** Spike: the real SDK and
  `claude` ran against a 40-line fake Messages API (`ANTHROPIC_BASE_URL`, a fake key, a temp
  `CLAUDE_CONFIG_DIR`): tool call, `canUseTool`, SQLite write, no sign-in, no cost. The fake must
  answer any request (`claude` also calls `/api/hello` and one tool-less request).
  - Why not recordings: atoll's broke whenever a prompt changed.
  - Differential: the same scripted conversations run against the mock-up and the product; compare
    stores and outbox.
- **`behaviours.md` per feature, next to its code** (was "feature map"). One line per
  behaviour, with an id, in the user's words (`chat.queue.2 A message sent during a run waits, then
  runs with the next batch`). The owner approves the lines before code.
  - One session per ticket writes the tests and the code from it. No locked tests, no separate test
    session (owner: atoll's separate sessions forgot scenarios and rewrote tests mid-implementation).
  - A coverage script fails `check` when an id has no test.
  - The `behaviours.md` files and `REVIEW.md` are read from `main`, so a change can't edit what judges it.
- **`check`: one command, under 60 s**: static, unit/property, both end-to-end levels. A slow test
  is fixed or moved out, never skipped.
- **A `Stop` hook runs `check`**; exit 2 blocks the agent from finishing. Hook settings live in the
  owner's `~/.claude`, not the repo, so an agent can't edit them.
- **Verify skills next to their package or feature** (`backend/.claude/skills/verify/`): how to start
  and drive that piece on test data. Tested (`claude` 2.1.325): a nested skill appears once Claude
  touches a file in that folder, not before. The root CLAUDE.md says where they are.
- **Flaky tests:** no skip, sleep or retry. Fix the cause, or delete the test and write down why.
- **After 3 failed fix rounds, stop and ask the owner.**
- **One reviewer before the PR**: a subagent in the project's `.claude/agents/reviewer.md`, run by
  `ship`. It reads `REVIEW.md` from `main` (`git show main:REVIEW.md`): behaviour ids tested in
  substance, no weakened or deleted assertions, no secrets or Slack/email content in logs,
  migrations load older databases. Not Claude Code's Code Review service.
- **Rules grow from evidence:** a miss seen in two or more PRs that a diff can show becomes a check or
  a `REVIEW.md` rule, with the owner's approval. Rules, tests and docs are pruned from time to time.
  CLAUDE.md stays short (commands, gotchas).
- **Not adopted:** locked tests and a test guard, CODEOWNERS, off/observe/enforce gates, commit
  stamps, a diff-triggered checklist, mutation testing, Docker Compose (tests need one binary plus
  fakes the test starts itself; revisit if a fake becomes a separate service).

### CI

- **None at the start.** Set up the whole verification above, make it stable locally, then run the
  same `check` in CI (one job, a macOS runner).
  - Why: the essay and the verification-loops article run cheap checks locally first; atoll's CI
    went 39 of 60 runs red and stopped meaning anything.

### Later

- Group 9: decide after it lands in the mock-up.
- The roadmap "?" row (design.md): after this plan.

## Slices

Vertical: each ends in something the owner can use in the app, with its proof (end-to-end on the
fake API; held-out evals where a prompt or tool changes). Each starts by writing its `behaviours.md`
lines for the owner to approve, then splits into sub-items. The parity bar (Carrying behaviour over)
is checked after 3, 4, 5, 7 and 8.

1. **Walking skeleton, in Tauri.** The app opens (atoll's shell copied), starts the Go backend (port
   0, token cookie, `~/.reef` lock, migrations), one seeded bot; a message streams back through the
   Bun engine and `claude` with the coloured status dots; reload keeps the history; Stop works
   (process groups). Also builds the harness: `check`, the `Stop` hook, the fake API, the coverage
   script, the reviewer, a verify skill. Tauri goes in now because the sidecar start-up is the part
   not yet tested.
2. **Bots and the app layout** (sidebar, header island, bot drawer). Create a bot; Profile tab:
   creature, colour, name, persona, model, effort, in SQLite. Proof: the prompt diff against the
   mock-up (`core.md` and persona word for word).
3. **Sessions and memory.** Rollover rules, memory files and tools, save notices, `progress/`;
   backoff on 429/5xx (Group 9 item 41). Groups 1, 3, 6 behaviours; held-out.
4. **Slack and approval cards.** Read Slack through Claude's connector; send cards, at most once,
   stale; `me.md` proposals. Group 2; Group 9 items 39 (click executor) and 42 (injection).
5. **Routines and briefs.** Work › Routines, follow-ups, the morning brief, quiet days, bookmarks,
   ledger, failed-read line, Mac asleep, `delivery_status` (Group 9 item 21). Groups 4, 5; held-out.
6. **Gmail, provided.** Connect in Settings › Connections (our Google app, keychain); email in briefs;
   email injection scenarios.
7. **Skills and memory tidy.** Memory tab, routine skills, the daily tidy. Group 6 tidy held-out,
   Group 8.
8. **Coding jobs.** Start from chat, Work › Jobs, verifier, push card; explore jobs; Settings ›
   Coding agent. Group 7; held-out 122–129.
9. **Settings, usage, import.** The other Settings sections, Usage, `reefd import-mockup` (tested on
   a copy of `data/real`).
10. **Packaging.** Menu bar, launch at login, `make release`, updater, database backups. Proof: one
    release installed and updated to the next by hand.

Not in a slice: the vault (Group 9 item 40), as the mock-up's "Not now".


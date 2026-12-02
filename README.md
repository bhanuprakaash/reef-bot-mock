# Reef bot (mock-up)

A personal bot you chat with on your Mac: simple on the surface, Slack (and later more) underneath.
A mock-up to learn how a bot should behave before building the product. Why and what's decided:
[docs/design.md](docs/design.md).

## Run

Needs Node 22.6+ (runs TypeScript directly) and Claude Code signed in.

```sh
npm install
npm start          # fake Slack, http://127.0.0.1:4700
npm run real       # CONNECTORS=connectors.json: your real Slack; sends only by card, http://127.0.0.1:4701
npm test           # battle tests; see docs/testing.md
```

Settings: `BOT=catchup` (folder under `bots/`), `MEMORY=push|pull|hybrid`, `MEMORY_AT=message|system`,
`SESSION=auto|resume|recent|fresh`, `ROLL_IDLE_MIN`, `ROLL_TOKENS`, `PORT`, `TIMER_POLL_MS`,
`TIMER_GRACE_MIN`, `BOT_TZ`, `CODING` (default `coding.json`), `STUCK_MIN`, `SLACK_FIXTURE`, `GMAIL_FIXTURE` (a fixture's `fault`, e.g. `"timeout"`, makes every read of that source fail). Routines (each may name `skills`) and the owner's `timezone` go in `bot.json`; a skill is a folder `bots/<name>/skills/<skill>/` with a `SKILL.md` (see design.md, "Tools and skills"). `DATA` (default
`data/<BOT>`), `BOT_DIR` (default `bots/<BOT>`), `SHARED_MEMORY_DIR` (default `memory/`: `me.md` and
`people.md`, shared by every bot) and `BOT_MEMORY_DIR` (default `<BOT_DIR>/memory`) move the
server's folders; `npm run real` uses `data/real/` and `data/real/memory/`. `FRESH=1` clears the
saved messages and replies on start. `CONNECTORS` names a file of the connectors Reef may use (below);
unset, Slack and Gmail are the fakes.

`connectors.json` (git-ignored) is `{ "slack": "plugin:slack:slack" }`: our source name, then the
connector's name in your Claude Code (plugin, MCP server). `bot.json` says which of those a bot uses:
`"connectors": ["slack"]`. A connector needs both lists to reach a run; one missing from Claude Code is
skipped with a line at start. Real runs reuse Claude Code's sign-in; the configs stay in memory.
A card's click and a `slack_dm` brief send through a narrow run over the Slack connector; `SLACK_USER`
(your Slack user id, e.g. `U…`) is where `slack_dm` briefs go.

To see what goes to Anthropic: `npm run proxy`, then start `src/server.ts` with
`ANTHROPIC_BASE_URL=http://127.0.0.1:4600`. Requests land in `data/captures/` (`PROXY_PORT` and
`DATA` move them).

`coding.json` (git-ignored, one for every bot) is `{ "repos": ["/abs/path"], "model": "sonnet", "verifierModel": "opus" }`: the only repos a job may use, and the models. Without it the coding tools say coding isn't set up.

`data/` holds run logs and captures with your email and Slack content; `memory/` and
`bots/*/memory/` hold what the bots remember. All three are git-ignored. `node test/stats.ts
[runs.jsonl]` prints peak tokens per run, runs over `ROLL_TOKENS` and memory growth by day.

## Layout

```text
core.md            core prompt shared by every bot
memory/            me.md and people.md, shared by every bot
bots/<name>/       bot.json (model, effort, memory mode), persona.md, memory/ (loops.md, done.md, done/YYYY-MM.md, progress/), skills/<skill>/SKILL.md
data/<name>/       bot.db, jobs.db, jobs/ (a log per job), worktrees/ (one per job), approvals/, runs.jsonl, slack_dm.jsonl
src/bot.ts         one bot turn: query() with lean options, tools, approvals; the owner's clock
src/tools.ts       fake Slack and Gmail, memory, progress, skills, timer and notify_owner tools (in-process MCP servers); long results come in pages
src/jobs.ts        coding jobs: jobs.db, supervisor, the job's SDK options, the bot's start, jobs, follow_up and stop tools
src/server.ts      chat server: message inbox and timers (bot.db), scheduler, one worker, SSE stream, approval cards, run log
src/proxy.ts       capture proxy
index.html         chat page
test/              scenarios.ts (tuning), heldout.ts, run.ts (runner, checks, judge), worker.ts (server, timers, memory, tidy), tidy-heldout.ts, stats.ts
fixtures/          fake Slack and Gmail snapshots
docs/              design, testing, lessons, research
```

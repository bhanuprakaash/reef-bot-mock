# Group 7 plan: coding jobs

Settled with the owner 2026-12-02 (issue #6 items 26, 27, 35, 46, 37; item 47, skill scripts, is not
part of it). One PR. Delete this file once the work is built and `design.md` / `testing.md` carry it.
The SDK options named below exist in the 0.3.332 types (`sdk.d.ts`); what they do is unverified until
ticket 1 runs them. Product comparisons: [research.md](research.md), "Coding handoff products".

## Decisions

- **The bot delegates and never codes.** It writes the brief, starts the job, reads the result and
  tells the owner. It has no coding tools. Names and states stay engine-neutral (Codex later); no
  adapter layer.
- **Our code owns the job, not the bot.** A supervisor in the server starts the coding session
  through the Agent SDK and reads every message it sends. It writes `data/jobs.db` and, when a job
  ends, adds one event to the `events` table. The bot never polls. Why: the bot's run is short; a
  job can take an hour.
- **Setup: the owner's own Claude Code.** The coding agent runs with `~/.claude` (login, MCP
  sign-ins, skills, `CLAUDE.md`); items are switched off with the SDK settings from issue #1
  (`skillOverrides`, `deniedMcpServers`, `enabledPlugins`, `disableClaudeAiConnectors`,
  `disableAllHooks`, `autoMemoryEnabled`). One setup for the coding agent, not one per bot. Things
  the owner adds later are inherited. The bot's own Slack and email are never passed in. The
  research found every product starts its agent from an explicit list; the owner chose inherit.
- **Coding settings: one file, `coding.json`, not per bot.** `repos` (the only repos a job may use;
  `start` refuses any other), `model` (the job's; any model the owner sets, `sonnet` in the
  mock-up), `verifierModel` (`opus` in the mock-up; any model, ideally not the job's).
- **Push gate: the job can't reach GitHub with the owner's credentials.** Our code pushes and opens
  the PR after the owner's click; merge is the owner's. The job runs with the SDK's `sandbox`:
  `enabled`, `allowUnsandboxedCommands: false`, `failIfUnavailable: true`, `network.deniedDomains`
  for GitHub, and `credentials` denying `~/.ssh`, `gh`'s config and token variables. Tools that
  write to GitHub outside Bash (the GitHub MCP server's write tools) are switched off. If ticket 1
  finds no setup that holds against a deliberate push, jobs don't ship until one does.
- **Four bot tools:**
  - `start(brief)` returns a job id at once.
  - `jobs(id?, part?, cursor?)`: no id lists jobs; an id gives state, time, cost, the last thing
    the job did, its report and the verdict; `part: "diff" | "log"` with the Group 8 cursor pages one
    of them. The result says to report only what the verdict shows.
  - `follow_up(id, text)` sends the owner's words into the job's session. Same guard as `start`.
  - `stop(id)`. It doesn't wake the bot: the owner asked for it.
  Cursor's delegation extension has six (`launch`, `get`, `dump`, `reply`, `cancel`, `list`); ours
  folds `get`, `dump` and `list` into `jobs`.
- **The brief is fields:** `goal`, `repo`, `ref` (starting point), `paths_forbidden`, `done_when`
  (acceptance lines), `check` (commands that prove it, e.g. `npm test`), `limits` (minutes, cost).
  Never secrets. Why: the verifier needs `done_when` and `check` apart from the prose.
- **Who may start: a minimum guard in code.** `start` works only when the run's events include a
  message from the owner. A routine or follow-up run can only propose a job in its message; the
  owner's "yes" in chat is the next run's owner message. The job's key is built from facts code
  owns: the run's owner event ids plus `repo`. A second `start` with that key (a retried run, or the
  same run twice) returns the existing job. Prompt-injection scenarios (item 42) stay in Group 9.
- **After a read of outside text, `start` and `schedule_followup` wait for a click.** Once a Slack or Gmail
  tool has returned a result (not an error) in a run, either call makes a card (`start`, `schedule_followup`)
  and returns "not started yet"; the click runs it with the stored input and the run's owner event ids, with
  no model call. Why: the guard above lets any run with an owner message start a job, and a Slack message
  that says "start a coding job" must not reach the owner's machine without them. Revisit when `follow_up`
  or a resumed session that still holds earlier Slack text needs the same gate.
- **States:** `queued`, `running`, `needs_input`, `done`, `failed`, `stuck`, `limited`,
  `interrupted`, `stopped` (new: the owner called `stop`). No events for N minutes: `stuck`
  (aborted). Server restart mid-job: `interrupted`, `session_id` kept to resume.
- **Wake-up (26).** Every end state and a `needs_input` adds one event, `source_id`
  `<job id>:<session run number>`, so a follow-up's end isn't dropped by the `(source, source_id)`
  unique key. The worker takes every pending job event in one run, as it does for chat
  (`src/server.ts`); timers stay one per run. The notice is one line per job and tells the bot to
  call `jobs` before it reports (`[Job <id> ended: done. Read it with jobs before telling the
  owner.]`). Follow-up runs wake the bot the same way (Cursor's extension doesn't watch follow-ups;
  we own the process, so ours do).
- **Done is checked by our code, not taken from the agent (46).**
  1. The agent ends with a report under fixed headings: Status (`success`, `partial`, `blocked`),
     What I did, Verification, Notes. No report: our code writes one (last tool, duration, error),
     as Cursor's orchestrate plugin does.
  2. A fresh verifier session, started by our code on `verifierModel` (Opus checks Sonnet), runs
     in its own checkout of the job's commit, in the same sandbox. It runs `check` first; our code
     reads each command's exit code from the session's tool results, not from the verifier's words.
     Then it checks `done_when` and returns `pass`, `fail` or `blocked` with what it ran. Its own
     checkout is thrown away, so its edits can't touch the job's branch.
  3. Our code checks the diff's file names against `paths_forbidden`.
  `done` needs every `check` exit code 0, no forbidden path, and `pass`. `blocked` (the verifier
  couldn't run it) is never `done`.
- **One worktree per job**, removed when its PR is merged or the job is abandoned. At most 3
  `running`; the rest wait as `queued`.
- **Watching a job from Claude Code.** The owner can look at a job's session in `claude --resume` or
  the desktop app at any time, and takes it over only after `stop` (two writers on one session, and
  our code would miss what was typed). Ticket 1 checks that this works.
- **No `tell_bot`** (ticket 1). The owner's settings deny `AskUserQuestion`, and an inherited job
  keeps that deny, so a job can't ask mid-run. A job that needs the owner ends its run with the
  report (Status `blocked`, the question under Notes); our code marks it `needs_input`; the answer
  goes back with `follow_up`, which resumes the session. Progress is the last tool call from the
  stream, cost is `total_cost_usd`, a `rate_limit_event` with `status: "rejected"` (or an
  `is_error` result with a rate-limit error) gives `limited`.
- **Job options** (ticket 1, testing.md "Coding-job SDK checks"): one string-prompt `query()` per
  run (start or follow-up), `cwd` the job's worktree, `model` from `coding.json`,
  `settingSources: ["user", "project", "local"]`, `permissionMode: "acceptEdits"`, `env` = `PATH`,
  `HOME`, `USER` and `npm_config_cache` in the sandbox's temp folder.
  - `sandbox`: `enabled`, `failIfUnavailable`, `allowUnsandboxedCommands: false`,
    `autoAllowBashIfSandboxed`, `network.deniedDomains` GitHub's hosts, `credentials` deny for
    `~/.ssh`, `~/.config/gh`, `~/.git-credentials` and the GitHub token variables.
  - `canUseTool`: allow `Skill`; allow `SandboxNetworkAccess` only to an allowlisted host
    (`registry.npmjs.org`), never GitHub; deny everything else (Bash outside the sandbox, edits or
    reads outside the worktree). Why an allowlist: the keychain's GitHub token is readable inside the
    sandbox.
  - Default toggles (`settings`): `disableAllHooks: true` (a skill's hooks run outside the sandbox;
    our own SDK hooks still run), `autoMemoryEnabled: false`, `disableClaudeAiConnectors: true`,
    `enabledPlugins` off for `slack@anthropic-plugin-directory` (the bot's Slack) and
    `github@synced` (GitHub writes). Skills are switched off with `skillOverrides: "off"`, never
    the `skills` allowlist (`/name` gets past it).
  - Limits: `maxBudgetUsd` for cost, the `stuck` timer for minutes.

## Tickets (in order; 2–5 all touch `src/server.ts` and `src/tools.ts`, so they serialize)

1. **SDK checks (27, 35), on 0.3.332, a script outside the repo, on the owner's real setup** (a rig
   with no credentials proves nothing about the push gate). Results into `testing.md`.
   - Session resume after a server restart; `AskUserQuestion` with `defer` (does a job reach
     `needs_input` and resume with the answer); cost and rate-limit events in the stream.
   - Text sent to a running session: queued behind the current step or interrupting it.
   - `disableAllHooks`: does it also switch off hooks our code adds through the SDK.
   - `claude.ai` connectors arrive through the login; `disableClaudeAiConnectors` removes them.
   - `skillOverrides: "off"` removes a skill from the model's listing, not only the call; a
     `/skill-name` prompt against a `skills` allowlist; project skills load with a worktree `cwd`;
     `disallowedTools` / `disableAllHooks` beat `allowed-tools` / `hooks` in a skill's frontmatter.
   - Push gate, with the sandbox above and the owner's credentials on the machine, each must fail:
     `git push`, `git -C <dir> push`, `sh -c "git push"`, a script the agent writes, `gh pr create`,
     `gh api`, an inherited skill that pushes, reading `~/.ssh` keys, a GitHub MCP write tool. Our
     code's own push, outside the sandbox, works. `npm install` and the tests still work inside it.
   - A job's session shows in `claude --resume` (from the worktree) and in the desktop app; what
     happens when the owner types into a running job; the owner continues a stopped one.
   Check: each line has a result (works / doesn't / how); the push gate holds or jobs stay off;
   `tell_bot`'s shape and the default toggles are decided.
2. **Job store, supervisor, setup and the four tools.** `jobs.db` (issue #6 shape, plus `stopped`
   and the start key), the start guard, the cap of 3, worktree per job, `stuck` timer,
   `interrupted` on restart, the sandbox, and the toggle list with the defaults from ticket 1.
   Tested against a scratch git repo with a local bare remote, never a real repo.
   Check: a chat run starts a job and gets its id at once; a routine run can't start one; a retried
   run returns the same job; a 4th job waits as `queued`; `stop` gives `stopped`; a server restart
   mid-job gives `interrupted` and resumes; the job's session has none of the bot's tools; a repo
   not in `coding.json` is refused; the job runs on `coding.json`'s `model`.
3. **Wake-up (26).** Job events batch into one run; one-line notice; follow-ups wake.
   Check: three jobs ending together give one bot run and one message; a follow-up's end wakes it.
4. **Done check (46) and the report.** The verifier session, `check` exit codes, forbidden paths,
   the missing-report fallback.
   Check: a job whose tests fail is `failed` even when its report says `success`; a verifier that
   can't start the app gives `blocked`, not `done`; a job that touches a forbidden path isn't
   `done`; a job killed mid-run gets our code's report.
5. **Push card.** `push` card kind beside `send` and `memory`; the click pushes the branch and opens
   the PR. Only this card: the rest of item 39 stays in Group 9.
   Check: no push before the click; after it, the bare remote has the branch. One by-hand run on a
   scratch GitHub repo opens a real PR.
6. **Delegation skill (37) and scenarios.** A catch-up bot skill for when to delegate and how to fill the brief;
   how to read a job stays in the tools' descriptions and results. Scenarios, 3 runs each: delegate
   a fix; don't delegate a question; a job ends `failed`; a job asks a question and the answer goes
   back. Held-out delegation prompts, not looked at while tuning (lesson 4).
   Check: those pass 3/3; the held-out set, old and new, passes.
7. **Docs.** `design.md`: coding moves out of "Not now", a Group 7 section; `testing.md`: results.

## Open

- Draft or ready PR: Cursor and pstack open ready, Cursor's orchestrate opens draft.
- N minutes for `stuck`: a starting number from ticket 2's runs.

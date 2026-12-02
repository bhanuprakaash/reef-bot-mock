# Architecture

The real Reef product, built from this mock-up. Settled with the owner, one decision at a time.
What the mock-up decided and measured stays in [design.md](design.md) and [testing.md](testing.md);
this file links to them and doesn't restate them. Each decision says what it replaces and when to
revisit it ([lessons.md](lessons.md) 14).

Status words: **main** (built and merged in the mock-up), **planned G7** / **planned G9** (in the
unmerged plans `/Users/bhanuprakash/personal/reef-bot-group-7/docs/group-7-plan.md` and
`/Users/bhanuprakash/personal/reef-bot-group-9/docs/group-9-plan.md`), **product** (decided for the
product, not built anywhere).

The whole flow on one map, with one morning brief traced end to end (not tied to code; outside the
repo): `http://codewalk.localhost:47474/reef/architecture`, or
`~/.codewalk/.html/reef-architecture.html`. Source: `~/.codewalk/reef/architecture/index.map.json`.

## Inputs settled before this file

| # | Decision | Status | Source | Replaces | Revisit when |
| --- | --- | --- | --- | --- | --- |
| 1 | Runs only on the user's own Claude Code subscription; never API keys. Reef offers no login or plan of its own. | product | group-9-plan "Product frame" | design.md:15 (friends with their own API key), design.md:548 (bare mode with an API key for friends) | before a public release: re-read Anthropic's terms; design.md:39-40 says shared use means API keys (open risk) |
| 2 | The product is a Tauri app from day one. | product | group-9-plan "Product frame" | design.md:560-561 (Tauri started in parallel once roadmap 1–3 are done) | not set |
| 3 | Connectors (Slack, Gmail, others) come from the user's Claude Code. The app allows a connector for Reef; each bot opts in. | planned G9 | group-9-plan "Connectors come from Claude Code" | `SLACK=real` (src/bot.ts:92-109); our own Slack app (design.md:22-23) | not set |
| 4 | Approval cards are enforced in code; no persona can skip one. A later setting in code (never a persona) may skip cards for actions the user picks. | main (cards, `canUseTool` in src/bot.ts:232-264); planned G9 (generic kinds, persona test) | design.md:112-136; group-9-plan "Cards always, for now (42)" | — | not set |
| 4a | A Slack send's click starts a narrow SDK run over the user's Slack connector, only `send_message`, input must match the card. Other card kinds act in our code with no model call. | planned G9 | group-9-plan "Who acts on a click" | for sends only: "the click runs the send in our code, with no model call" (design.md:115-116) | not set |
| 5 | The mock-up's tests port first, as the product's spec. | product | group-9-plan "For the architecture grill" | — | not set |

Not settled, though a run log mentions it: whether the product is single-user. The Group 9 run marks
"single user" as a reading, not the owner's word.

## Known gaps to settle

- **A retried run repeats its side effects.** A run that dies before its commit runs again
  (src/server.ts:80-84) and repeats what its tools already did: a second `remember` line
  (src/tools.ts:258-270), a new `progress/` item (src/tools.ts:404-421), a second card (new
  `tool_use_id`), a second follow-up (`f{n}` ids, src/tools.ts:596-597). design.md:182-184 leaves
  it to the product; Group 9's planned retries with waits make it more likely.
- **The session-size limit is checked only between messages** (design.md:75; testing.md:261: one
  message took a session from 38k to 71k tokens).

## The spec to port

What exists on main today (Group 7 and 9 add more):

- `test/worker.ts`: 52 tests through the server (HTTP, SSE, temp folders): worker, timers, briefs,
  memory, cards, skills.
- `test/scenarios.ts` (tuning 1–31), `test/heldout.ts` (101–121), `test/tidy-heldout.ts` (201–206):
  model scenarios with automatic checks, 3 runs each (testing.md "How", "Practice").
- `lessons.md`: the rules for changing prompts and judging results.

## Decisions

### D1. Your answer to a card is an inbox event; the permissions gate acts on it (2026-12-02)

- **Shape:** every tool call a run makes passes a permissions gate in code: allow, deny, or ask
  you (a card; the run is told "not sent yet" and ends as before). Your click on a card stores an
  answer event in the event inbox, like a message. The worker takes answer events first, with no
  run and no model call, and hands each to the gate, which does exactly the approved action. Cards
  are the gate's records, not a path of their own.
- **Kept from the mock-up:** answered → sent, at most once, `maybe_sent` after a crash, no expiry,
  stale and replaced (design.md:122-128); no persona can skip a card; a Slack send is the narrow
  run of architecture.md input 4a.
- **Why:** one queue, one worker and one crash and retry path for everything that happens. Issue 6's
  settled diagram already lists "an approval answered" as an event, and the always-on post returns
  the user's answer as an inbox event.
- **Replaces:** the click calling the card code directly from the server's `/approve` handler,
  outside the inbox (design.md:115-116, src/server.ts:544-556).
- **Cost:** an answer given while a run is working waits for that run to end (at most one run,
  since answers go first).
- **Revisit when:** that wait bothers you in real use (a send held behind a long run).

### D2. Bookmarks are per routine and source; the ledger stays per bot (2026-12-02)

- **Shape:** a bookmark is keyed by (routine, source), e.g. (`morning-brief`, `slack`). A routine
  run reads each source from where that routine last stopped, and moves only its own bookmarks, by
  the same rules as now (clean, complete read; at commit; run start time). The ledger stays one
  per bot, shared by every timer run.
- **Why:** today one bookmark per source (`bookmarks.source` primary key, src/server.ts:91) is
  moved by any routine. A second routine reading Slack every 30 minutes would move it, and the next
  morning brief would read only the last 30 minutes and miss the night. Untested because the
  catch-up bot has one routine. The ledger is shared on purpose: two routines must not tell the
  same item twice.
- **Replaces:** one bookmark per source per bot (design.md:257-264).
- **Revisit when:** a bot needs two routines that must share one reading window (e.g. one routine
  should see only what another hasn't reported); the shared ledger already covers repeats.

### D3. Progress items keep ids made by code (2026-12-02)

- **Shape:** `progress/` items stay `p<n>`, assigned by code (src/tools.ts:415). What an item is
  lives in its first line, which is its index entry; the bot replaces an item by its id.
- **Why:** the id is only a handle; the bot and the owner read the first line. Names picked by the
  model would clash (a second `sam-draft` overwrites the first), drift (`sam-oncall` today,
  `oncall-reply-sam` tomorrow: two items for one draft), and need cleaning in code anyway.
- **Not this decision:** a retried run saving a second item. That goes with the other repeat-proof
  keys (known gaps).
- **Replaces:** nothing; the mock-up's choice was undocumented, now it has a reason.
- **Revisit when:** the app needs to show or search items by a name the first line can't give.

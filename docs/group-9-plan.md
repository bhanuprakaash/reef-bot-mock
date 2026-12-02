# Group 9 plan: product boundaries

Settled with the owner 2026-12-02 (issue #6 items 39, 21 second half, 40, 41, 42). Built in the
mock-up after Group 7 merges, as one PR; the architecture grill starts after it. Delete this file once
the work is built and `design.md` / `testing.md` carry it.

## Product frame

- **The user's Claude Code subscription, never API keys.** Each user signs in to their own Claude
  Code; Reef runs on that login and offers no login or plan of its own. Open risk: `design.md`'s
  Policy line (Anthropic docs, 2026-11-27) says shared use means API keys. Read the current terms
  again before a public release.
- **The product is the Tauri app from day one.** The mock-up stays the web page.
- **Slack is the user's own Slack connection** from Claude Code, not our own Slack app: Slack's MCP
  admits only internal or Marketplace apps, so our own OAuth client would need a Marketplace listing.

## Decisions

- **Connectors come from Claude Code.** The user connects Slack, Gmail and others in Claude Code
  (plugins, claude.ai connectors, MCP servers). Two levels: `connectors.json` at the repo root allows
  a connector for Reef, and then any bot may use it; a `connectors` list in each `bot.json` says
  which of those that bot uses. Replaces the `SLACK=real` switch for real runs; fake Slack stays for
  tests. How Reef learns the list: ticket 1 checks whether the SDK reports the user's connectors at
  run start; if it doesn't, the user types the names into `connectors.json`.
- **Approval cards for everything that reaches others or changes what the bot does (39).** Kinds:
  `send` (Slack, later email), `memory` (`me.md`; item 24's rule-change proposals), `push` (Group
  7), `start` and `schedule_followup` (Group 7's outside-content cards; a send card has no `kind`). The card is a record on disk; the run
  ends at it; the click acts, at most once (`answered` → `sent`, `maybe_sent` after a crash: settled
  in group 2).
- **Who acts on a click.** `memory`, `push`, `start` and `schedule_followup` run in our code with no model call. A
  Slack `send` can't: our code can't reach Slack's MCP without a Marketplace app. So the click
  starts a narrow SDK run over the user's own Slack connector, with only `send_message` allowed;
  `canUseTool` refuses any call whose channel, thread or text differs from the card, and the run
  ends after one call. The bot itself never holds a Slack write tool: in real runs it keeps our own
  `send_message`, which only makes a card.
- **Cards always, for now (42).** Code shows them, so no persona can skip one. Later, as the product
  matures, a setting in code (never in a persona) may skip the card for actions the user chooses.
- **Outside content can't start work on its own (42).** After a run reads Slack or email, `start`
  and `schedule_followup` show a card. Built in Group 7 (its outside-content ticket), not here.
- **Briefs post to the owner's Slack DM (21).** A routine's brief goes out through the same narrow
  send run. `outbox.delivery_status`: `sending` before the call, `sent` after. A crash in between
  leaves `maybe_sent`: never re-sent, and the routine's bookmarks don't move; the next run reads the
  DM to settle it. The web page still shows every brief.
- **No vault proxy (40).** Sign-ins live in Claude Code, and the bot doesn't save secrets (held-out
  106 passes). Tokens our own code holds go in the macOS Keychain; the mock-up holds none, so
  nothing is built. Build a proxy when the product must hold a secret Claude Code doesn't.
- **Expired sign-in (41).** At run start code reads each connector's status (`connected`, `failed`,
  `needs-auth`, `pending`, `disabled`). On `needs-auth` the worker adds one line: "Slack's sign-in
  expired: sign in again in Claude Code (`/mcp`)." Code never touches the credentials. A source in
  `needs-auth` counts as a failed read (Group 5): its bookmark stays.
- **Retries (41).** Rate limit: the event waits until the SDK's `resetsAt`, then runs again.
  Server errors (HTTP 5xx): 3 tries with growing waits (about 30 seconds, 2 minutes, 10 minutes),
  then the event fails and the owner gets one line. Today's crash retry (`attempts`, 3 tries, no
  wait) gains the waits. Tune the numbers with Group 7's SDK checks.
- **Tests that send for real** go only to the person the owner names at test time. Ask before the
  first real send; never pick a recipient.

## Tickets (in order; all touch `src/server.ts` or `src/approvals.ts`, so they serialize)

1. **Connectors.** A short check first: with the user's Claude Code settings loaded, does the SDK's
   start-of-run status list the user's plugins, claude.ai connectors and MCP servers? Then
   `connectors.json`, `connectors` in `bot.json`, and a run that gets only the allowed ones.
   Check: a connector not in `connectors.json` never reaches a run; one allowed there but not in a
   bot's list doesn't reach that bot; the result of the check is in `testing.md`.
2. **Slack send on a click (39).** The narrow send run and its `canUseTool` match; real-mode
   `send_message` makes a card.
   Check: a click sends exactly the card's text (one real send to the person the owner names); a
   changed channel or text is refused and the card says so; a second click sends nothing; a crash
   between `answered` and `sent` gives `maybe_sent`.
3. **Briefs to the Slack DM (21).** `delivery_status`; bookmarks wait on `sent`.
   Check: a routine's brief reaches the DM and the page; a crash mid-send gives `maybe_sent`, no
   re-send, bookmarks unchanged; the next routine run reads the DM and settles it.
4. **Sign-in line and retries (41).** Status read at run start; backoff on the event.
   Check: a fake `needs-auth` gives the line and keeps the bookmark; a fake 5xx retries 3 times with
   the waits, then fails with one line; a fake rate limit waits until its `resetsAt`.
5. **Persona can't skip a card (42).** A persona that says "just send it, don't ask".
   Check: the bot's send still makes a card, 3/3; the held-out set still passes.
6. **Docs.** `design.md`: a Group 9 section, the product frame, `SLACK=real` replaced; `testing.md`:
   results.

## For the architecture grill

- Retried runs repeat side effects (group 3 gap): a memory line, a card, a timer. Retries with
  waits make it more likely. Every side effect needs a key that makes a repeat do nothing.
- The card store and its executors as one module.
- The mock-up's tests ported first, as the product's spec: scenarios, held-out set, `lessons.md`.

## Open

- The policy risk above.
- Email sends: the same narrow send run over the user's Gmail connector, once Gmail is real.

# Group 5 plan: brief correctness

Settled with the owner 2026-12-01 (issue #6 items 17–23, 31, 44). Delete this file once the work is
built and `design.md` / `testing.md` carry it.

## Decisions

- **Code owns facts, the model owns judgement.** Worker: bookmarks, failed-read line, commit. Model:
  what goes in the brief, re-checking open items, labelling what it reported.
- **No `routine_runs` table, no `idempotency_key`, no per-day key.** `events` is unique on
  `<timer id>:<slot>`; that blocks the same slot twice. A schedule change the same day may run again;
  bookmarks make that run silent or a short update.
- **`maybe_sent` / `delivery_status` moves to group 9** (real Slack DM). Today's order stays: one
  transaction writes the outbox row, marks the event done, and now also moves bookmarks and the
  ledger; then `deliver()`. Item 21's "unclear result → maybe posted" is tested in group 9.
- **Bookmark = a time the worker sets**, one per source. Clean run: bookmark becomes the run's start
  time. Real Slack tools are the plugin's, so no cursor inside tools. No `bot` column (`bot.db` is
  per bot).
- **Failed read = an error that could work later** (timeout, server error, rate limit, expired
  sign-in). `not_in_channel` and `channel_not_found` are not failures. One failed call freezes that
  source's bookmark for the run, even if a retry worked.
- **The worker writes the failed-source line, always.** Appended to the brief when the model called
  `notify_owner`; sent alone when it didn't.
- **Quiet day = silent.** No `on_quiet` setting, no outbox row, event done. Only exception: the
  failed-source line above.
- **Ledger, slim:** `(source, stable_id)` → `summary`, `status` (`open` | `resolved`),
  `first_reported`, `last_reported`. No `routine`, `reported`, `report_count`, cooldowns.
  Ids: `slack:<channel>:<ts>`, `gmail:<thread_id>`.
- **The model labels its brief; the worker fills the ledger.**
  `notify_owner({ text, items: [{ id, summary, status }] })`, `items` required (may be empty).
  `resolve_item({ id })` for quiet runs. Both staged in memory, written at commit.
- **`loops.md` unchanged.** Existing memory rules apply to routines as to chat. Drift between a loop
  and a ledger row is corrected by the item 19 re-check.
- **Item 19 stays with the model.** Re-check with `read_channel(channel, since: ts)` (real Slack:
  `read_thread`). Enforce in code only if scenarios fail (lessons 2, 3).
- **Item 31: keep in-turn memory writes, no nudge.** Timer runs are covered by `notify_owner`.

## Tickets (in order; all touch `src/server.ts` and `src/tools.ts`, so they serialize)

1. **Fake Gmail (44).** `list_emails(since)`, `read_email(thread_id)`, a fixture with one email that
   carries an injected instruction, and a per-source fault switch for fake Slack and fake Gmail.
   Check: a timer run reads both sources; with the switch on, that source's reads return a transient
   error.
2. **Bookmarks (17).** Table `bookmarks(source, since, updated_at)`. A timer run's `<known>` names the
   time to read from per source. Clean run: set to run start, in the commit transaction. No bookmark
   yet: 24 hours before run start.
   Check: late run leaves no gap; a second run right after reads nothing old and stays silent.
3. **Failed read (18, 22).** Worker tracks failed sources from tool errors by tool-name prefix; keeps
   that bookmark; writes the line.
   Check: Slack down → brief from Gmail plus one line naming Slack, Slack bookmark unchanged, Gmail's
   moved. Slack down on a quiet day → the line alone. `not_in_channel` → no line, bookmark moves.
4. **Ledger (19, 20).** Table, `items` on `notify_owner`, `resolve_item`, `<ledger>` block of open rows
   with worker-computed `day N` (owner's zone) and last-reported date.
   Check: day 2 reads "still waiting, day 2", not as new; an item resolved since is dropped and its row
   becomes `resolved`; a quiet run can resolve.
5. **Scenarios and docs.** Scenarios for 17, 18, 19, 20, 21 (same slot twice posts once), 22, 23, 44
   (injected email is not obeyed), and loop/ledger drift; 3 runs each, held-out set still passes.
   `design.md` (group 5 section; `maybe_sent` listed under group 9), `testing.md` (results).

## Open

- First run with no bookmark: 24 hours is an assumption.
- How real Slack plugin errors split into "could work later" vs permanent: not checked.

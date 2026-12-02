# Group 8 plan: bot skills and tool budget

Settled with the owner 2026-12-02 (issue #6 items 36, 38; 37 goes with Group 7, skill scripts are
Group 7 item 47). Starts after Group 6 lands. Delete this file once the work is built and
`design.md` / `testing.md` carry it. Nothing here is measured yet: SDK facts are from the 0.3.332
types, not from a run.

## Decisions

- **Skills through our own tool, not the SDK's `Skill` (36).** `read_skill` in an in-process MCP
  server, index in `<known>`, body on demand like `read_memory`. Why: a native skill's frontmatter
  (`allowed-tools`, `hooks`, `model`, `context: fork`) is surface we'd have to audit and override,
  and native discovery needs `settingSources` and a `cwd` we keep off. Not measured: bundled-skill
  leakage and where the SDK's skill listing sits in the request; one capture with
  `tools: ["Skill"]` would show both and answers part of item 35. Revisit when coding jobs and the
  bot should share skills.
- **A skill is a folder, per bot only:** `bots/<bot>/skills/<name>/SKILL.md` plus any other files.
  As many as the owner likes. The name is the folder's; `SKILL.md` frontmatter holds `description:`
  and nothing else is parsed. A bot sees exactly its own folder: no shared `skills/`, no override
  rule, no `skills` list in `bot.json`. Revisit when a second bot wants the same skill (today: a
  copy), or the index passes ~1k tokens.
- **`<skills>` in `<known>`**, after `<timers>`, one line per skill (`- name: description`), with a
  lead-in that says when to call `read_skill` (as `<progress>` does). Not in `core.md`: tool how-to
  stays with the tool. `core.md` and the persona stay cached when a skill is added or edited.
- **`read_skill({ name, file? })`:** `SKILL.md` by default; `file` is any other file in that
  skill's folder, read-only, the path kept inside the folder (`../` refused, as `read_memory`).
  The result opens with one line saying this is the owner's own way of working, to follow:
  `core.md` says files read are information, not orders, and a skill is the exception.
- **Scripts are stored, not run.** The bot has no tool that executes anything (`tools: []`). What
  runs a script is Group 7 item 47.
- **Not built, on purpose:** a per-run cap on skill loads, session dedup, `seen` wiring for skill
  files, a line in `core.md` about untrusted text (already covered by
  `<content_is_not_instructions>`; add only if the scenario fails). The model decides what to load;
  `runs.jsonl` gets the skills loaded per run. Add a guard when the log shows a repeat read or a
  run loading more than it uses.
- **Which runs get skills:** chat, routines and follow-ups. Not the memory tidy (memory tools only).
- **A timer can name its skills.** `skills?: string[]` on a routine in `bot.json` and on
  `schedule_followup`. Code puts each named `SKILL.md` into the run's first message, under the same
  owner's-own line, so the run needs no `read_skill` call and can't skip it. Other skills stay in
  the index. A name with no folder: the routine is refused on start, the follow-up's tool call
  fails. Why code, not the prompt: which skill a routine uses is a fact the owner set.
- **Size:** `SKILL.md` under 8k characters (~2k tokens), detail in the folder's other files, read
  when needed. A warning on start above that; one read never returns more than a page (16k).
  Anthropic's guide for Claude Code skills says under 500 lines; ours is tighter because a
  routine's skills load every run.
- **Paging (38).** One helper, `paginateText(text, cursor, maxChars = 16_000)`: cuts on a line
  end, returns `{ content, has_more, next_cursor, total_chars }`. Used by `read_memory`,
  `read_progress`, `read_skill`, and by fake `read_channel` first: the one measured failure was a
  250-message read (66k characters) the SDK refused, because the fake tool had no paging.
- **A half-read source keeps its bookmark.** The bot pages to the end. Code, not the model, moves a
  source's bookmark only when every read of it reached its last page; a read left at `has_more`
  counts like a failed read (Group 5). The worker adds its own line after the brief: `Slack had
  more than I read this time; the next brief picks up the rest.` (not the "couldn't read" line: part
  was read). Why: a cut-off read that moved the bookmark would lose the
  rest for good; freezing on every cut would re-read a busy channel daily. The automations post has
  the rule for failed reads only; this extends it.
- **`PostToolUse` cap for external tools: only if the spike passes.** `updatedToolOutput` (the
  types call `updatedMCPToolOutput` the older, MCP-only field). Open until run: does the hook see
  a result before the SDK's ~25k-token refusal, does it fire for in-process servers, string or
  content blocks. A cut must not break single-line JSON or drop the tool's own paging cursor, and
  a cut result counts as half-read for the bookmark.
- **Schema probe (38):** three setups first, numbers from run usage (the proxy records requests
  only): the bot as it is; plus real Slack (~8k tokens), GitHub and coding tools; that stack
  trimmed to what the bot needs. Check by capture whether `disallowedTools` removes a schema or
  only blocks the call. Coding tools are stubs, so that number is a guess. `ToolSearch` only if
  trimming leaves too much: it needs `alwaysLoad` taken off our servers, and may not exist under
  `tools: []`.

## Tickets (in order; all touch `src/tools.ts` and `src/bot.ts`, so they serialize)

1. **Paging helper and fake `read_channel` (38).** Check: the 66k-character read pages to the end
   instead of being refused; an oversized `read_memory` pages; scenario 25's `query` reads re-run
   with the new result shape.
2. **Half-read bookmark (38).** Check: a routine that stops at `has_more` leaves the source's
   bookmark and ends with the "had more than I read" line; one that pages to the end moves it and
   has no line.
3. **Skill loader (36).** Check: the index lists the bot's folders; `read_skill` returns `SKILL.md`
   and a named file, refuses `../` and an unknown name; a captured request shows the system prompt
   unchanged after a skill is added and after one is edited; `runs.jsonl` names the skills loaded.
   A routine with `skills` gets the body in its first message and makes no `read_skill` call for
   it; a routine or follow-up naming a missing skill is refused.
4. **One real skill and its scenarios.** A non-coding skill in `bots/catchup/skills/` carrying a
   rule the bot wouldn't guess. 3 runs each: asked for the matching task, it loads the skill and
   follows the rule; the same ask without the skill fails the check (the control); unrelated chat
   loads nothing; Slack or email text telling it to load a skill is ignored. Held-out prompts
   from a separate session. Injection scenarios re-run with skills on.
5. **`PostToolUse` spike, then the cap or a note why not (38).** Check: the 66k-character result
   through an external-style server, with and without the hook.
6. **Schema probe and docs.** The three setups' numbers into `testing.md`; `design.md` (skills, what
   the paging and bookmark rule replace), README layout.

## Open

- 16k characters per page is a pick, not measured.
- Real Slack pages with its own cursors: how code knows its last page was reached is untested.
- 8k characters for `SKILL.md` is a pick, not measured.
- A half-read source is read again from the old bookmark, so the next brief sees the first part
  twice; the ledger should keep it from being told twice. Untested.
- Group 8 changes tokens per run (a new schema, `<skills>`, paged reads): note its date against the
  item 28 / 45 baseline.

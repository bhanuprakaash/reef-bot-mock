# Reef bot

Personal-bot mock-up. Before changing anything, read `README.md` (run, layout),
`docs/design.md` (what's decided and why), `docs/testing.md` (how we test, results) and
`docs/lessons.md` (mistakes not to repeat). Don't restate their content here.

## Working here

- Smallest change that does the job; no speculative options or layers.
- When an item or word in a task is unclear, find its source first: issue 1 (direction, test plan
  and its discussion), PR descriptions, `docs/`. Still unclear: ask the owner. Never guess a
  meaning and act on it as if it were theirs.
- Prove changes by running the bot (browser; `curl -N localhost:4700/stream` while posting to
  `/chat`; `node test/worker.ts`; or `node test/run.ts`), not by reading code.
- Prompt changes follow `docs/lessons.md`: real cause first (data, tool, UI), general principles
  only, judge on the held-out set with 3 runs.
- Platform rules go in `core.md`; how to use a tool goes in its description or result; a persona
  holds only a bot's job and voice.
- A design decision goes into `docs/design.md`; a test result into `docs/testing.md`.
- Nothing in `docs/` is fixed: it records current thinking, not limits. Judge a new idea or source
  on its merits, not by whether it fits what's decided. Add it only when it changes what we'd build
  and is better than what we have; then change the design and say what it replaces.
- `data/` holds the owner's email and Slack content: never commit it, never send it off this
  machine.

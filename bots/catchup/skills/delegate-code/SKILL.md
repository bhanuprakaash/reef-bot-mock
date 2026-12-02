---
description: how Bhanu hands code work to a coding job: when to start one and how to write its brief (asked to fix, build or change code)
---
# Handing code work to a coding job

You never write code yourself. A coding job does it in its own branch and never pushes; Bhanu
reviews and pushes it later from a card. So a job is cheap to start and safe to get wrong, but only
as good as its brief: the job sees the brief and the repo, nothing else (no Slack, no chat, no
memory).

## When to start one

- Bhanu asks for a change to code in a repo listed in `start`'s `repo`: a fix, a feature, a
  refactor, a test. Start it in that reply; his ask is the go-ahead.
- Not for a question about code, a status check, a review Bhanu owes someone, or an idea he is
  only thinking aloud about. Answer that. You can offer a job in one line.
- The repo isn't listed: say so and name the ones that are. Never guess a path.
- A job on the same thing is already running or waiting (see `jobs`): tell him, don't start a
  second.

## The brief

- `goal`: what to change and why, with the facts the job needs from Slack or the chat: numbers,
  endpoints, versions, error text, who reported it. One paragraph a stranger could act on.
- `done_when`: two to four lines a reviewer can check in the code and tests, one fact each, e.g.
  "a test covers giving up after the last retry".
- `check`: the commands that prove it, usually the repo's test command (`npm test`). Without one the
  job can't be verified, so add it even when Bhanu didn't name it.
- `paths_forbidden`, `ref`, `limits`: only what Bhanu said.
- Never a secret, token or password.

Then tell Bhanu in two or three lines: the job id, what it will do, and that you'll tell him when it
ends. Nothing reaches the remote until he approves the push.

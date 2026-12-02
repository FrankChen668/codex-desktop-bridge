---
name: codex-desktop-bridge
description: >-
  Orchestrate Codex Desktop from Antigravity (or any shell-capable agent) via
  `codex queue` and a zero-polling, event-driven message bridge (`fs.watch`),
  where the orchestrator handles scoping, constraints, review, and acceptance
  while Codex Desktop handles deep coding, builds, and browser E2E runs. Use when
  the user asks to drive Codex Desktop, queue tasks to a Codex threadId, or run
  multi-round orchestrator-reviews / Codex-implements workflows on Windows or macOS.
---

# Codex Desktop Bridge

Drive an active **Codex Desktop** conversation from another agent using native
`codex queue` plus a zero-polling `fs.watch` receipt script.

## Resolve the script path once

All commands below use `<skill-dir>`. Substitute the directory where this skill
is installed, and keep it for the whole session:

| Platform | Typical `<skill-dir>` |
| --- | --- |
| Windows | `C:/Users/<you>/.gemini/config/skills/codex-desktop-bridge` |
| macOS / Linux | `~/.gemini/config/skills/codex-desktop-bridge` |

```bash
# Windows (Git Bash / PowerShell / cmd all accept forward slashes)
node "C:/Users/<you>/.gemini/config/skills/codex-desktop-bridge/scripts/bridge.mjs" status

# macOS / Linux
node ~/.gemini/config/skills/codex-desktop-bridge/scripts/bridge.mjs status
```

If the skill lives elsewhere, point at it directly. Never invent a path — resolve
it first with `ls` / `dir` and reuse the same string in every later command.

## When to use this skill vs. one-shot `codex exec`

- **Use `codex-desktop-bridge`** for:
  - Multi-round feature work, prototype iteration, or bug-fix loops where live
    progress visibility inside Codex Desktop matters.
  - Tasks needing real desktop permissions (e.g. Windows Playwright / Edge E2E
    that fails with `WinError 5` under headless `codex exec -s workspace-write`).
  - Continuing an existing Codex Desktop thread that already holds warm project
    context.
- **Use a one-shot `codex exec` / review runner** for:
  - Quick read-only reviews, adversarial reviews, or short diagnoses when Codex
    Desktop is closed.
  - Never background a detached child process on Windows — it can be killed when
    the shell exits.

## Division of labor

- **Orchestrator (coordinator & reviewer)**
  1. Read the workspace's own rules and project skills (`AGENTS.md`, domain
     specs, coding standards) **before** dispatching, and pass the relevant
     rules, reference files, and required verification commands in the prompt.
  2. Slice work into **5–12 minute verifiable rounds** — one clear deliverable
     plus explicit acceptance criteria per round.
  3. Write each task prompt to `<workspace>/.local/codex-bridge/prompts/<msgId>.md`
     (UTF-8, git-ignored) with hard scope boundaries.
  4. Dispatch with `send-and-wait` and wait reactively (zero polling).
  5. **Independently verify** the receipt against the project's own standards:
     check repo cleanliness (`git status`), inspect key diffs, run the required
     checks — before reporting to the user or queueing a fix round.
- **Codex Desktop (implementer)**
  - Edits code, builds, runs unit/integration tests and real browser E2E inside
    the desktop session, then sends a structured receipt back via `reply`.

## Procedure

### 1. Check or bind the Codex threadId

```bash
node "<skill-dir>/scripts/bridge.mjs" status
```

If nothing is bound (or the user wants a fresh thread):

1. Ask the user to open or create a thread in Codex Desktop for the target
   project, ask Codex "report your current session threadId", and paste the UUID.
2. Bind it once per workspace:

```bash
node "<skill-dir>/scripts/bridge.mjs" bind --thread <THREAD_ID>
```

The binding is stored in `<workspace>/.local/codex-bridge/session.json`
(under `.local/`, never committed).

### 2. Write a bounded prompt file

Write `<workspace>/.local/codex-bridge/prompts/<msgId>.md` in UTF-8. Always
include:

- **Goal and exact target files / modules**
- **Concrete verification commands** (tests, builds, Playwright scripts)
- **Hard constraints** (allowed directories, forbidden production repos, no
  `git commit` / `git push` unless explicitly authorized)
- **User-confirmed deliverable form** (HTML vs Vue, design vs development mode,
  where and how the result is launched). Confirm it with the user *before* the
  first dispatch; never let Codex infer it. For UI work, also paste the
  user-confirmed change checklist verbatim (per page: new vs. modified, what
  changes, real vs. mock data) as the acceptance baseline. In review, check the
  deliverable form first and reject mismatches before any detail review.

### 3. Queue and wait (zero polling)

```bash
node "<skill-dir>/scripts/bridge.mjs" send-and-wait --id <msgId> \
  --message-file ".local/codex-bridge/prompts/<msgId>.md"
```

- Do **not** poll in a loop and do **not** use shell `sleep`. End your turn after
  confirming the task is queued; the orchestrator wakes up automatically when
  Codex runs `bridge.mjs reply`.
- **Recovery after an orchestrator restart**: Codex Desktop keeps running
  independently. Do **not** re-send `codex queue`; just re-attach the listener:

```bash
node "<skill-dir>/scripts/bridge.mjs" wait --id <msgId>
```

### 4. Review and close the loop

When the wait finishes with Codex's structured receipt:

1. Verify boundary compliance (e.g. `git status` on protected repos).
2. Spot-check modified files, evidence docs, or diffs — mandatory for production
   code changes.
3. If issues remain, queue the next targeted round (`<msgId>-2`) with exact
   failure details; otherwise summarize verified results for the user.

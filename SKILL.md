---
name: codex-desktop-bridge
description: >-
  Orchestrate Codex Desktop from Antigravity (or any shell-capable agent) via
  `codex queue` and a zero-polling event-driven message bridge (`fs.watch`),
  where the orchestrator handles scoping, constraints, review, and acceptance
  while Codex Desktop handles deep coding, builds, and browser E2E runs. Use when
  the user asks to drive Codex Desktop, queue tasks to a Codex threadId, or run
  multi-round orchestrator-reviews / Codex-implements workflows on Windows or macOS.
---

# Codex Desktop Bridge

Drive an active **Codex Desktop** conversation from Antigravity (or any agent
that can run shell commands) using native `codex queue` plus a zero-polling
`fs.watch` receipt script.

The bridge is strictly a **transport layer**: it delivers prompts and receipts
faithfully and never fakes verification on the caller's behalf.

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

Never invent a path — resolve it first with `ls` / `dir` and reuse the same
string in every later command.

## When to use this skill vs. a one-shot `codex exec` runner

- **Use `codex-desktop-bridge` (this skill)** for:
  - Multi-round feature implementation, prototype iteration, or bug-fix loops where live progress visibility in Codex Desktop matters.
  - Tasks that need local desktop permissions (e.g., Windows Playwright / Edge browser E2E tests that fail with `WinError 5` inside headless `codex exec -s workspace-write`).
  - Continuing an existing Codex Desktop thread that already holds warm project context.
- **Use a one-shot runner** for:
  - Quick, one-shot read-only code reviews (review / adversarial-review) or short read-only diagnoses when Codex Desktop is closed.
  - Never background a detached child process on Windows (it can be terminated when the shell exits).

## Division of labor

- **Orchestrator (coordinator & reviewer)**:
  1. Follow the active workspace's own rules and project-level skills (e.g., `AGENTS.md`, domain specs, frontend/backend standards) **before** dispatching, and pass the relevant project rules, reference files, and required verification commands explicitly in the task prompt.
  2. Slice large work into **5–12 minute verifiable rounds** (one clear deliverable + explicit verification criteria per round).
  3. Write the task prompt to `<workspace>/.local/codex-bridge/prompts/<msgId>.md` (UTF-8, git-ignored) with hard scope boundaries.
  4. Dispatch via `bridge.mjs send-and-wait` and wait reactively (zero polling).
  5. **Independently verify** Codex's receipt against the workspace's own standards and acceptance criteria: check repo cleanliness (`git status`), inspect key diffs or run the project's required checks before reporting to the user or queueing a fix round.
- **Codex Desktop (implementer)**:
  - Executes code edits, builds, unit/integration tests, and real browser E2E verification inside the desktop session, then sends a receipt back via `bridge.mjs reply`.

## Procedure

### 1. Check or bind the Codex Desktop `threadId`

Check bound threads, pending tasks, and recent receipts:

```bash
node "<skill-dir>/scripts/bridge.mjs" status
```

If no thread is bound (or the user opens a fresh thread):

- Ask the user to open or create a thread in Codex Desktop under the target project, ask Codex "report your current session threadId", and paste the UUID.
- Bind it as the default thread or under a lightweight alias (e.g., `impl`, `explore`):

```bash
node "<skill-dir>/scripts/bridge.mjs" bind --thread <THREAD_ID>
node "<skill-dir>/scripts/bridge.mjs" bind --thread <THREAD_ID> --alias explore
```

- **When to reuse vs. open a fresh thread**:
  - **Reuse** when iterating on the same module/feature where warm file context helps.
  - **Open a fresh thread** when switching work mode (e.g., heavy coding → open-ended exploration or independent critique), when a thread's context is bloated, or when an unbiased second opinion is needed.
- Passing a one-off `--thread <id>` to `send-and-wait` will **not** overwrite an existing default binding in `.local/codex-bridge/session.json`.

### 2. Choose the right handoff form and prompt style

Keep prompts concise (especially on Windows, where `codex queue --message` is
passed as a CLI argument):

- **Short / single-round task**: write directly to `<workspace>/.local/codex-bridge/prompts/<msgId>.md` (UTF-8).
- **Complex / multi-round task** (architecture review, multi-module build, long acceptance checklist): put the full specification in `<workspace>/.local/codex-bridge/specs/<topic>.md` and keep `prompts/<msgId>.md` as a short **5–10 line pointer prompt** (goal, spec path to read, hard redlines, expected report/receipt path). Avoid sending more than 6,000 characters inline via `--message`.

Match the prompt style to the task type:

- **Exploration / Critique (What-only)**: state the goal, key questions to answer, budget/safety redlines, and grant explicit freedom to explore and disagree with the coordinator's draft. Do **not** micromanage the *how*.
- **Implementation / Fix (Bounded Spec)**: state exact target files/modules, concrete verification commands, hard constraints (allowed directories, no `git commit` / `git push` unless authorized), and the **user-confirmed deliverable form** (e.g., HTML vs. Vue, design vs. dev mode, launch method). Confirm deliverable form with the user *before* the first dispatch; for UI work, paste the user-confirmed change checklist verbatim as the acceptance baseline.

### 3. Queue and wait (zero polling)

If your agent runtime distinguishes a short synchronous window from a long
background notification, give `send-and-wait` a few seconds of synchronous wait
and a long notification timeout (in Antigravity: `WaitMsBeforeAsync: 8000`,
`NotificationTimeoutSeconds: 900`):

```bash
node "<skill-dir>/scripts/bridge.mjs" send-and-wait --id <msgId> --message-file ".local/codex-bridge/prompts/<msgId>.md"
# Or target a named alias / one-off thread without changing the default:
node "<skill-dir>/scripts/bridge.mjs" send-and-wait --alias explore --id <msgId> --message-file ".local/codex-bridge/prompts/<msgId>.md"
```

- Do **not** poll in a loop and do **not** use shell `sleep`. End your turn after confirming the task is queued; the orchestrator wakes up automatically when Codex runs `bridge.mjs reply`.
- **Recovery after an orchestrator restart or timeout**: Codex Desktop keeps running independently. Run `bridge.mjs status` to inspect pending tasks and elapsed time; do **not** re-send `codex queue` while a task is still running — simply re-attach the zero-polling listener:

```bash
node "<skill-dir>/scripts/bridge.mjs" wait --id <msgId>
```

### 4. Review and close the loop

`bridge.mjs` is strictly a reliable transport layer (it never blocks receipts or
fakes git-boundary checks). The orchestrator owns independent acceptance:

1. Check deliverable form first and reject mismatches before detail review.
2. Verify boundary compliance directly (`git status` / `git diff` on protected repos).
3. Spot-check modified files, evidence docs, or rendered artifacts (mandatory for production code changes).
4. If issues remain, queue the next targeted round (`<msgId>-2`) with exact failure details; otherwise summarize verified results cleanly for the user.

# codex-desktop-bridge

A zero-polling message bridge that lets one AI agent **orchestrate** an active
**Codex Desktop** session: the orchestrator scopes work, writes bounded prompts,
and reviews receipts; Codex Desktop does the deep coding, builds, and real
browser E2E runs inside a live, human-visible session.

No daemon. No websocket. No token-burning polling loop. Just `codex queue` out
and `fs.watch` in.

```
┌──────────────────────────┐                     ┌──────────────────────────┐
│  Orchestrator            │  codex queue        │  Codex Desktop           │
│  (Antigravity / Gemini / │ ──────────────────▶ │  (live thread, real      │
│   Claude Code / any      │  --thread --resume  │   desktop permissions)   │
│   shell-capable agent)   │                     │                          │
│                          │                     │   edits · builds · tests │
│   writes prompt file     │                     │   · Playwright E2E       │
│                          │ ◀────────────────── │                          │
│   fs.watch on .done      │  bridge.mjs reply   │  writes receipt file     │
└──────────────────────────┘                     └──────────────────────────┘
```

## Why this exists

Agents are good at planning, scoping, and reviewing. They are less good at
grinding through a 40-minute build-test-fix loop, and headless sandboxes often
cannot do what a real desktop can — on Windows, `codex exec -s workspace-write`
frequently dies with `WinError 5` on Playwright/Edge launches, and there is no
visible progress for a human to supervise.

So split the roles:

| Role | Agent | Responsibility |
| --- | --- | --- |
| Coordinator & reviewer | your orchestrator | Read project rules, slice work into 5–12 min verifiable rounds, write bounded prompts, verify receipts independently, decide whether to accept or queue a fix round |
| Implementer | Codex Desktop | Edit code, build, run tests and browser E2E in a live session, report back a structured receipt |

The only thing missing was a reliable, cheap way for the two to talk. That is
this script.

## How it works

1. **Outbound.** `bridge.mjs send-and-wait` reads a prompt file, appends a
   *receipt contract* (what to write and how to signal completion), and pushes
   the whole thing into a live Codex thread with
   `codex queue --thread <id> --resume --message <text>`.
2. **Inbound.** It then blocks on `fs.watch` over the workspace's replies
   directory. Nothing is polled. The moment Codex writes `<msgId>.done`, the
   watcher fires and prints the receipt to stdout.
3. **Receipt.** Codex writes `<msgId>-draft.md` (changed files, commands run and
   their results, blockers, open boundaries) and calls
   `bridge.mjs reply --id <msgId> --file ...`, which writes `<msgId>.md` and
   touches `<msgId>.done`.

Because state lives on disk under `<workspace>/.local/codex-bridge/`, an
orchestrator restart is harmless: re-attach with `bridge.mjs wait --id <msgId>`
instead of re-queueing the task.

## Requirements

- **Node.js 18+**
- **Codex Desktop** running, with a thread open on the target project
- **`codex` CLI** on `PATH` (or set `CODEX_BIN`) with `codex queue` support
- macOS or Windows (Linux works if `codex` is available)

## Install

Drop the folder into your agent's skills directory.

```bash
# macOS / Linux
git clone https://github.com/FrankChen668/codex-desktop-bridge.git \
  ~/.gemini/config/skills/codex-desktop-bridge

# Windows (Git Bash)
git clone https://github.com/FrankChen668/codex-desktop-bridge.git \
  "$HOME/.gemini/config/skills/codex-desktop-bridge"
```

If you use Claude Code instead of Antigravity, `~/.claude/skills/` works the
same way. Nothing outside the skill directory is touched.

## Quick start

```bash
SKILL="$HOME/.gemini/config/skills/codex-desktop-bridge/scripts/bridge.mjs"

# 1. Is anything bound for this workspace?
node "$SKILL" status

# 2. Bind a Codex Desktop thread (ask Codex for its threadId first)
node "$SKILL" bind --thread 3f2a...-uuid

# 3. Write a bounded prompt
mkdir -p .local/codex-bridge/prompts
cat > .local/codex-bridge/prompts/r1.md <<'EOF'
Goal: make the settings page persist the theme to localStorage.
Target: src/pages/settings.tsx only. Do not touch other pages.
Verify: `npm run test -- settings` and `npm run build` must pass.
Constraints: no git commit, no git push, no dependency changes.
EOF

# 4. Queue it and block until Codex reports back
node "$SKILL" send-and-wait --id r1 --message-file .local/codex-bridge/prompts/r1.md
```

After an orchestrator restart, re-attach instead of re-sending:

```bash
node "$SKILL" wait --id r1
```

## Commands

| Command | Purpose |
| --- | --- |
| `bind --thread <id> [--cwd <dir>]` | Persist a Codex threadId for the workspace |
| `status [--cwd <dir>]` | Show the bound thread and recent receipts |
| `send-and-wait [--thread <id>] --id <msgId> --message-file <path>` | Queue a prompt, then block on the receipt event |
| `wait --id <msgId>` | Re-attach to an in-flight round (no re-queue) |
| `reply --id <msgId> [--file <path> \| --text <text>]` | Called by Codex to publish its receipt |

All commands accept `--cwd <dir>` and default to the process working directory.

### Environment

| Variable | Default | Meaning |
| --- | --- | --- |
| `CODEX_BIN` | auto-detected | Absolute path to the `codex` executable |
| `BRIDGE_LANG` | `en` | Language of the appended receipt contract: `en` or `zh` |

## State layout

Everything is per-workspace and git-ignored:

```
<workspace>/.local/codex-bridge/
├── session.json            # bound threadId + timestamp
├── prompts/<msgId>.md      # outbound prompts (you write these)
└── replies/
    ├── <msgId>-draft.md    # Codex's working receipt
    ├── <msgId>.md          # published receipt
    └── <msgId>.done        # completion marker (the fs.watch trigger)
```

Add `.local/` to your project `.gitignore`.

## Design notes

- **Zero polling.** `fs.watch` on the replies directory. A blocking wait costs
  nothing while Codex works, so the orchestrator can end its turn entirely and
  wake up on the event.
- **Idempotent rounds.** `send-and-wait` deletes stale `<msgId>.md` / `.done`
  before queueing, so reusing an id cannot return a previous round's receipt.
- **Crash tolerance.** State is plain files. Restart the orchestrator, run
  `wait`, keep going — Codex never noticed.
- **Contract, not vibes.** Every dispatch carries an explicit receipt contract:
  changed files, commands actually run, blockers, unconfirmed boundaries. The
  orchestrator reviews that, not a chat transcript.
- **Prompt files, not inline strings.** Long prompts survive shell quoting,
  encoding, and history truncation, and stay reviewable on disk.

## Safety

- The bridge never commits, pushes, or deploys. Codex is told not to either
  unless you explicitly authorize it in the prompt.
- Prompt files and receipts contain project details. Keep `.local/` out of git.
- Review receipts yourself. A confident receipt is not proof — check
  `git status` and the actual diff before accepting a round.

## 中文速览

一句话：让「负责拆任务和验收的 Agent」通过 `codex queue` 把活派给正在运行的
**Codex Desktop**，再用 `fs.watch` 等回执——不轮询、不起守护进程、不烧 token。

1. 把本目录放到 `~/.gemini/config/skills/codex-desktop-bridge`（Claude Code 用
   `~/.claude/skills/`）。
2. `bridge.mjs bind --thread <threadId>` 绑定一个 Codex 会话（threadId 问 Codex
   要，它会报当前会话 UUID）。
3. 把任务写成 `.local/codex-bridge/prompts/<msgId>.md`，只写一个可验证的交付物，
   带上必须执行的校验命令和硬边界。
4. `bridge.mjs send-and-wait --id <msgId> --message-file ...` 派发并阻塞等回执。
5. 收到回执后自己独立核对（`git status`、看 diff、跑校验），再决定验收还是补一轮
   `<msgId>-2`。

编排端重启不用重发任务，`bridge.mjs wait --id <msgId>` 重新挂上监听即可。
需要中文回执契约时设 `BRIDGE_LANG=zh`。

## License

MIT

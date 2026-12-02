#!/usr/bin/env node
/**
 * Zero-polling message bridge between an orchestrating agent (Antigravity /
 * Gemini / any shell-capable agent) and an active Codex Desktop thread.
 *
 * Outbound: `codex queue --thread <id> --resume --message <text>` pushes a task
 * into a live Codex Desktop conversation.
 * Inbound:  OS-level `fs.watch` on the replies directory, so the orchestrator
 * blocks on a filesystem event instead of burning tokens polling.
 *
 * Commands:
 *   bind          --thread <id> [--cwd <dir>]
 *   status        [--cwd <dir>]
 *   send-and-wait [--thread <id>] --id <msgId> --message-file <path> [--cwd <dir>]
 *   wait          --id <msgId> [--cwd <dir>]
 *   reply         --id <msgId> [--file <path> | --text <text>] [--cwd <dir>]
 *
 * Env:
 *   CODEX_BIN     Absolute path to the codex executable (optional).
 *   BRIDGE_LANG   Language of the receipt contract: `en` (default) | `zh`.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_PATH = fileURLToPath(import.meta.url);

function resolveCodexBin() {
  if (process.env.CODEX_BIN && fs.existsSync(process.env.CODEX_BIN)) {
    return process.env.CODEX_BIN;
  }
  if (process.platform === "win32") {
    const appData = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
    const winCandidates = [
      path.join(appData, "npm", "node_modules", "@openai", "codex", "node_modules", "@openai", "codex-win32-x64", "vendor", "x86_64-pc-windows-msvc", "bin", "codex.exe"),
      path.join(appData, "npm", "node_modules", "@openai", "codex", "node_modules", "@openai", "codex-win32-arm64", "vendor", "aarch64-pc-windows-msvc", "bin", "codex.exe")
    ];
    for (const c of winCandidates) {
      if (fs.existsSync(c)) return c;
    }
    const probe = spawnSync("where", ["codex.exe"], { encoding: "utf8" });
    if (probe.status === 0 && probe.stdout.trim()) {
      return probe.stdout.trim().split(/\r?\n/)[0].trim();
    }
  }
  return "codex";
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith("--")) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        args[key] = true;
      } else {
        args[key] = next;
        i++;
      }
    }
  }
  return args;
}

function statePaths(cwd) {
  const root = path.join(cwd, ".local", "codex-bridge");
  const repliesDir = path.join(root, "replies");
  const promptsDir = path.join(root, "prompts");
  const sessionFile = path.join(root, "session.json");
  fs.mkdirSync(repliesDir, { recursive: true });
  fs.mkdirSync(promptsDir, { recursive: true });
  return { root, repliesDir, promptsDir, sessionFile };
}

function replyFiles(repliesDir, msgId) {
  const safe = msgId.replace(/[^a-zA-Z0-9._-]/g, "_");
  return {
    body: path.join(repliesDir, `${safe}.md`),
    done: path.join(repliesDir, `${safe}.done`),
    draft: path.join(repliesDir, `${safe}-draft.md`)
  };
}

function readSession(sessionFile) {
  if (!fs.existsSync(sessionFile)) return null;
  try {
    return JSON.parse(fs.readFileSync(sessionFile, "utf8"));
  } catch {
    return null;
  }
}

function writeSession(sessionFile, threadId, cwd) {
  const data = {
    threadId,
    cwd,
    updatedAt: new Date().toISOString()
  };
  fs.writeFileSync(sessionFile, JSON.stringify(data, null, 2) + "\n", "utf8");
  return data;
}

function resolveThread(args, sessionFile) {
  if (args.thread && typeof args.thread === "string") {
    return args.thread.trim();
  }
  const session = readSession(sessionFile);
  if (session?.threadId) {
    return session.threadId;
  }
  return null;
}

function cmdBind(args, cwd) {
  const { sessionFile } = statePaths(cwd);
  if (!args.thread || typeof args.thread !== "string") {
    console.error("Usage: bridge.mjs bind --thread <threadId> [--cwd <dir>]");
    process.exit(1);
  }
  const saved = writeSession(sessionFile, args.thread.trim(), cwd);
  console.log(`Bound Codex Desktop thread ${saved.threadId} for ${cwd}`);
}

function cmdStatus(cwd) {
  const { sessionFile, repliesDir } = statePaths(cwd);
  const session = readSession(sessionFile);
  console.log(`Workspace: ${cwd}`);
  console.log(`Bound thread: ${session?.threadId ?? "(none)"}`);
  if (session?.updatedAt) {
    console.log(`Bound at: ${session.updatedAt}`);
  }
  const doneFiles = fs.readdirSync(repliesDir).filter((f) => f.endsWith(".done")).sort().reverse();
  console.log(`Completed receipts (${doneFiles.length}): ${doneFiles.slice(0, 10).map((f) => f.replace(/\.done$/, "")).join(", ") || "(none)"}`);
}

function cmdReply(args, cwd) {
  const msgId = args.id;
  if (!msgId) {
    console.error("Missing --id");
    process.exit(1);
  }
  let content = "";
  if (args.file) {
    content = fs.readFileSync(args.file, "utf8");
  } else if (typeof args.text === "string") {
    content = args.text;
  } else {
    content = fs.readFileSync(0, "utf8");
  }
  if (!content.trim()) {
    console.error("Refusing to record an empty reply.");
    process.exit(1);
  }
  const { repliesDir } = statePaths(cwd);
  const files = replyFiles(repliesDir, msgId);
  fs.writeFileSync(files.body, content, "utf8");
  fs.writeFileSync(files.done, new Date().toISOString() + "\n", "utf8");
  console.log(`Reply recorded for ${msgId}`);
}

function watchForReply(repliesDir, msgId) {
  const files = replyFiles(repliesDir, msgId);
  const doneBase = path.basename(files.done);
  let finished = false;
  let watcher = null;

  const complete = () => {
    if (finished) return;
    if (!fs.existsSync(files.done)) return;
    finished = true;
    if (watcher) watcher.close();
    const replyText = fs.existsSync(files.body) ? fs.readFileSync(files.body, "utf8") : "(empty reply)";
    process.stdout.write(replyText + (replyText.endsWith("\n") ? "" : "\n"));
    process.exit(0);
  };

  watcher = fs.watch(repliesDir, (_eventType, filename) => {
    if (!filename || filename === doneBase) {
      complete();
    }
  });

  return { watcher, complete };
}

function cmdWait(args, cwd) {
  const msgId = args.id;
  if (!msgId) {
    console.error("Usage: bridge.mjs wait --id <msgId> [--cwd <dir>]");
    process.exit(1);
  }
  const { repliesDir } = statePaths(cwd);
  const { complete } = watchForReply(repliesDir, msgId);
  console.error(`[bridge] Waiting for reply ${msgId} (zero polling)...`);
  complete();
}

function receiptContract(scriptPath, msgId, draftRel) {
  const lang = (process.env.BRIDGE_LANG || "en").toLowerCase();
  if (lang.startsWith("zh")) {
    return [
      "---",
      "【跨端回执契约（勿漏）】",
      `本轮全部完成后，请将结构化结果写入 \`${draftRel}\`（UTF-8），至少包含：1）改动文件清单；2）实际执行的校验命令与结果；3）修复的问题或发现的阻塞；4）仍待确认的边界。`,
      "随后执行一次下方命令通知编排端进入审查验收（不要轮询，执行一次即可）：",
      `\`node "${scriptPath}" reply --id ${msgId} --file "${draftRel}"\``
    ].join("\n");
  }
  return [
    "---",
    "## Receipt contract (do not skip)",
    `When this round is fully finished, write the structured result to \`${draftRel}\` (UTF-8). It must contain at least: 1) list of changed files; 2) the verification commands you actually ran and their results; 3) problems fixed or blockers found; 4) boundaries still unconfirmed.`,
    "Then run the command below exactly once so the orchestrator can start its review (do not poll):",
    `\`node "${scriptPath}" reply --id ${msgId} --file "${draftRel}"\``
  ].join("\n");
}

function cmdSendAndWait(args, cwd) {
  const { repliesDir, sessionFile } = statePaths(cwd);
  const thread = resolveThread(args, sessionFile);
  const msgId = args.id || `msg-${Date.now()}`;
  const msgFile = args["message-file"];

  if (!thread) {
    console.error("No Codex thread bound. Pass --thread <id> or run `bridge.mjs bind --thread <id>` first.");
    process.exit(1);
  }
  if (!msgFile) {
    console.error("Usage: bridge.mjs send-and-wait [--thread <id>] --id <msgId> --message-file <path> [--cwd <dir>]");
    process.exit(1);
  }

  // Persist bound thread automatically when explicitly supplied
  if (args.thread) {
    writeSession(sessionFile, thread, cwd);
  }

  const files = replyFiles(repliesDir, msgId);
  for (const f of [files.body, files.done]) {
    if (fs.existsSync(f)) fs.unlinkSync(f);
  }

  const userPrompt = fs.readFileSync(msgFile, "utf8").trim();
  const scriptForCmd = SCRIPT_PATH.replace(/\\/g, "/");
  const draftRel = `.local/codex-bridge/replies/${msgId.replace(/[^a-zA-Z0-9._-]/g, "_")}-draft.md`;

  const fullMessage = [userPrompt, "", receiptContract(scriptForCmd, msgId, draftRel)].join("\n");

  const { watcher, complete } = watchForReply(repliesDir, msgId);

  const codexBin = resolveCodexBin();
  const queueArgs = ["queue", "--thread", thread, "--resume", "--message", fullMessage];
  const res = spawnSync(codexBin, queueArgs, {
    cwd,
    encoding: "utf8"
  });

  if (res.status !== 0) {
    watcher.close();
    console.error(`codex queue failed (exit ${res.status}):`);
    if (res.stdout) console.error(res.stdout);
    if (res.stderr) console.error(res.stderr);
    process.exit(res.status || 1);
  }

  console.error(`[bridge] Queued ${msgId} to thread ${thread}; waiting for reply event (zero polling)...`);
  complete();
}

const [, , cmd, ...rest] = process.argv;
const args = parseArgs(rest);
const cwd = args.cwd ? path.resolve(args.cwd) : process.cwd();

if (cmd === "bind") {
  cmdBind(args, cwd);
} else if (cmd === "status") {
  cmdStatus(cwd);
} else if (cmd === "reply") {
  cmdReply(args, cwd);
} else if (cmd === "wait") {
  cmdWait(args, cwd);
} else if (cmd === "send-and-wait") {
  cmdSendAndWait(args, cwd);
} else {
  console.error("Unknown command. Use 'bind', 'status', 'send-and-wait', 'wait', or 'reply'.");
  process.exit(1);
}

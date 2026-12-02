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
 * The bridge is strictly a transport layer: it delivers prompts and receipts
 * faithfully and never fakes verification on the caller's behalf.
 *
 * Commands:
 *   bind          --thread <id> [--alias <name>] [--cwd <dir>]
 *   status        [--cwd <dir>]
 *   send-and-wait [--thread <id> | --alias <name>] --id <msgId> --message-file <path> [--cwd <dir>]
 *   wait          --id <msgId> [--cwd <dir>]
 *   reply         --id <msgId> [--file <path> | --text <text>] [--status <ok|blocked|partial>] [--cwd <dir>]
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

/** Long `--message` CLI args risk truncation on Windows; warn past this size. */
const MAX_INLINE_MESSAGE = 6000;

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
  const specsDir = path.join(root, "specs");
  const tasksDir = path.join(root, "tasks");
  const sessionFile = path.join(root, "session.json");
  fs.mkdirSync(repliesDir, { recursive: true });
  fs.mkdirSync(promptsDir, { recursive: true });
  fs.mkdirSync(specsDir, { recursive: true });
  fs.mkdirSync(tasksDir, { recursive: true });
  return { root, repliesDir, promptsDir, specsDir, tasksDir, sessionFile };
}

function safeId(msgId) {
  return msgId.replace(/[^a-zA-Z0-9._-]/g, "_");
}

function replyFiles(repliesDir, msgId) {
  const safe = safeId(msgId);
  return {
    body: path.join(repliesDir, `${safe}.md`),
    done: path.join(repliesDir, `${safe}.done`),
    draft: path.join(repliesDir, `${safe}-draft.md`)
  };
}

function taskFile(tasksDir, msgId) {
  return path.join(tasksDir, `${safeId(msgId)}.json`);
}

function writeFileAtomic(targetPath, content) {
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, content, "utf8");
  fs.renameSync(tmpPath, targetPath);
}

function readJsonSafe(filePath) {
  if (!fs.existsSync(filePath)) return null;
  try {
    const raw = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function readSession(sessionFile) {
  const raw = readJsonSafe(sessionFile);
  if (!raw || typeof raw !== "object") return null;
  const aliases = raw.aliases && typeof raw.aliases === "object" ? raw.aliases : {};
  return {
    threadId: typeof raw.threadId === "string" ? raw.threadId : null,
    aliases,
    cwd: raw.cwd,
    updatedAt: raw.updatedAt
  };
}

function writeSession(sessionFile, threadId, cwd, alias = null) {
  const existing = readSession(sessionFile);
  const aliases = { ...(existing?.aliases || {}) };
  let defaultThread = existing?.threadId || null;

  if (alias) {
    aliases[alias] = threadId;
    if (!defaultThread) {
      defaultThread = threadId;
    }
  } else {
    defaultThread = threadId;
  }

  const data = {
    threadId: defaultThread,
    aliases,
    cwd,
    updatedAt: new Date().toISOString()
  };
  writeFileAtomic(sessionFile, JSON.stringify(data, null, 2) + "\n");
  return data;
}

function resolveThread(args, sessionFile) {
  if (args.thread && typeof args.thread === "string") {
    return { threadId: args.thread.trim(), source: "flag" };
  }
  const session = readSession(sessionFile);
  if (args.alias && typeof args.alias === "string") {
    const alias = args.alias.trim();
    const mapped = session?.aliases?.[alias];
    if (mapped) {
      return { threadId: mapped, source: `alias:${alias}` };
    }
    return { threadId: null, error: `Unknown thread alias "${alias}". Run \`bridge.mjs bind --thread <id> --alias ${alias}\` first.` };
  }
  if (session?.threadId) {
    return { threadId: session.threadId, source: "default" };
  }
  return { threadId: null, error: "No Codex thread bound. Pass --thread <id> or run `bridge.mjs bind --thread <id>` first." };
}

function formatDuration(ms) {
  const sec = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return m > 0 ? `${m}m${s}s` : `${s}s`;
}

function cmdBind(args, cwd) {
  const { sessionFile } = statePaths(cwd);
  if (!args.thread || typeof args.thread !== "string") {
    console.error("Usage: bridge.mjs bind --thread <threadId> [--alias <name>] [--cwd <dir>]");
    process.exit(1);
  }
  const alias = typeof args.alias === "string" ? args.alias.trim() : null;
  const saved = writeSession(sessionFile, args.thread.trim(), cwd, alias);
  if (alias) {
    console.log(`Bound alias "${alias}" -> ${args.thread.trim()} (default: ${saved.threadId}) for ${cwd}`);
  } else {
    console.log(`Bound default Codex Desktop thread ${saved.threadId} for ${cwd}`);
  }
}

function cmdStatus(cwd) {
  const { sessionFile, repliesDir, tasksDir } = statePaths(cwd);
  const session = readSession(sessionFile);
  console.log(`Workspace: ${cwd}`);
  console.log(`Default thread: ${session?.threadId ?? "(none)"}`);
  const aliasEntries = Object.entries(session?.aliases || {});
  if (aliasEntries.length > 0) {
    console.log(`Aliases: ${aliasEntries.map(([k, v]) => `${k}=${v}`).join(", ")}`);
  }
  if (session?.updatedAt) {
    console.log(`Updated at: ${session.updatedAt}`);
  }

  const taskFiles = fs.readdirSync(tasksDir).filter((f) => f.endsWith(".json"));
  const pending = [];
  for (const tf of taskFiles) {
    const t = readJsonSafe(path.join(tasksDir, tf));
    if (!t || !t.msgId) continue;
    const files = replyFiles(repliesDir, t.msgId);
    if (!fs.existsSync(files.done)) {
      const elapsed = t.sentAt ? formatDuration(Date.now() - Date.parse(t.sentAt)) : "?";
      pending.push(`${t.msgId} (thread=${t.threadId || "?"}, elapsed=${elapsed})`);
    }
  }
  console.log(`Pending tasks (${pending.length}): ${pending.join("; ") || "(none)"}`);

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
  const { repliesDir, tasksDir } = statePaths(cwd);
  const files = replyFiles(repliesDir, msgId);
  const now = new Date().toISOString();
  const status = typeof args.status === "string" && args.status.trim() ? args.status.trim() : "ok";

  // Write body atomically before creating .done so fs.watch never reads a partial file.
  writeFileAtomic(files.body, content);
  writeFileAtomic(files.done, `${now} status=${status}\n`);

  const tf = taskFile(tasksDir, msgId);
  const existingTask = readJsonSafe(tf) || { msgId };
  writeFileAtomic(
    tf,
    JSON.stringify({ ...existingTask, status, completedAt: now }, null, 2) + "\n"
  );

  console.log(`Reply recorded for ${msgId} (status=${status})`);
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
      `本轮完成后，请将本轮结果摘要写入 \`${draftRel}\`（UTF-8，内容结构遵循主指令要求），随后执行一次下方命令通知编排端（不要轮询，执行一次即可）：`,
      `\`node "${scriptPath}" reply --id ${msgId} --file "${draftRel}"\``
    ].join("\n");
  }
  return [
    "---",
    "## Receipt contract (do not skip)",
    `When this round is complete, write the round summary to \`${draftRel}\` (UTF-8; structure the content as the main instruction above requires), then run the command below exactly once to notify the orchestrator (do not poll):`,
    `\`node "${scriptPath}" reply --id ${msgId} --file "${draftRel}"\``
  ].join("\n");
}

function cmdSendAndWait(args, cwd) {
  const { repliesDir, tasksDir, sessionFile } = statePaths(cwd);
  const resolved = resolveThread(args, sessionFile);
  const thread = resolved.threadId;
  const msgId = args.id || `msg-${Date.now()}`;
  const msgFile = args["message-file"];

  if (!thread) {
    console.error(resolved.error || "No Codex thread bound.");
    process.exit(1);
  }
  if (!msgFile) {
    console.error("Usage: bridge.mjs send-and-wait [--thread <id> | --alias <name>] --id <msgId> --message-file <path> [--cwd <dir>]");
    process.exit(1);
  }

  // Only initialize default binding if none exists yet; never silently overwrite an existing default thread.
  const existingSession = readSession(sessionFile);
  if (args.thread && !existingSession?.threadId) {
    writeSession(sessionFile, thread, cwd);
  }

  const files = replyFiles(repliesDir, msgId);
  if (fs.existsSync(files.done)) {
    console.error(`[bridge] Note: overwriting previous receipt for ${msgId}.`);
  }
  for (const f of [files.body, files.done]) {
    if (fs.existsSync(f)) fs.unlinkSync(f);
  }

  const userPrompt = fs.readFileSync(path.resolve(cwd, msgFile), "utf8").trim();
  const scriptForCmd = SCRIPT_PATH.replace(/\\/g, "/");
  const draftRel = `.local/codex-bridge/replies/${safeId(msgId)}-draft.md`;

  const fullMessage = [userPrompt, "", receiptContract(scriptForCmd, msgId, draftRel)].join("\n");

  if (fullMessage.length > MAX_INLINE_MESSAGE) {
    console.error(
      `[bridge] Warning: queued message is ${fullMessage.length} chars (>${MAX_INLINE_MESSAGE}). On Windows, long CLI args risk truncation; consider moving details into .local/codex-bridge/specs/<topic>.md and sending a short pointer prompt.`
    );
  }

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

  const sentAt = new Date().toISOString();
  writeFileAtomic(
    taskFile(tasksDir, msgId),
    JSON.stringify(
      {
        msgId,
        threadId: thread,
        threadSource: resolved.source,
        promptFile: path.relative(cwd, path.resolve(cwd, msgFile)).replace(/\\/g, "/"),
        sentAt,
        status: "pending"
      },
      null,
      2
    ) + "\n"
  );

  console.error(`[bridge] Queued ${msgId} to thread ${thread} (${resolved.source}); waiting for reply event (zero polling)...`);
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

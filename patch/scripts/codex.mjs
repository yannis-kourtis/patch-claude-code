// Codex: its transcripts and how to run it.
// DRAFT: written from Codex's docs, not yet run against a real Codex.

import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { CHILD_ENV_FLAG, EXTRACT_TIMEOUT_MS } from "./core.mjs";

/** Context Codex adds as user messages: not something the person said. */
const INJECTED_RE = /^\s*(<(environment_context|user_instructions|permissions instructions|instructions)\b|# AGENTS\.md instructions)/i;

function textOf(content) {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content
    .filter((block) => ["input_text", "output_text", "text"].includes(block?.type) && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n")
    .trim();
}

/**
 * Turn a Codex transcript into the same dialogue as Claude Code's. The format
 * isn't a stable interface, so this reads both known shapes: `response_item`
 * messages and, when those hold nothing from the person, `event_msg` ones.
 * A message can be logged as both; only one shape is used.
 */
export function parseTranscript(jsonl) {
  const items = [];
  const events = [];
  const add = (turns, role, text) => {
    if (text && !(role === "Person" && INJECTED_RE.test(text))) turns.push({ role, text });
  };
  for (const line of jsonl.split("\n")) {
    if (!line.trim()) continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    const p = rec?.payload ?? {};
    if (rec?.type === "response_item" && p.type === "message") {
      if (p.role === "user") add(items, "Person", textOf(p.content));
      else if (p.role === "assistant") add(items, "Agent", textOf(p.content));
    } else if (rec?.type === "response_item" && p.type === "function_call" && p.name) {
      add(items, "Agent", `[used ${p.name}]`);
    } else if (rec?.type === "event_msg" && p.type === "user_message") {
      add(events, "Person", textOf(p.message));
    } else if (rec?.type === "event_msg" && p.type === "agent_message") {
      add(events, "Agent", textOf(p.message));
    }
  }
  const turns = items.some((t) => t.role === "Person") ? items : events;
  return { turns, userTurns: turns.filter((t) => t.role === "Person").length };
}

/**
 * Ask Codex for the decisions: `codex exec` takes the prompt on stdin, runs
 * read-only on the person's own login, and writes its last message to a file.
 */
export function runCodex(prompt, model, env = process.env) {
  const dir = mkdtempSync(join(tmpdir(), "patch-codex-"));
  const replyFile = join(dir, "reply.txt");
  const args = ["exec", "--skip-git-repo-check", "--sandbox", "read-only", "--output-last-message", replyFile];
  if (model) args.push("--model", model);
  args.push("-");

  return new Promise((done, reject) => {
    const child = spawn("codex", args, { env: { ...env, [CHILD_ENV_FLAG]: "1" }, stdio: ["pipe", "ignore", "pipe"], cwd: dir });
    let err = "";
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      reject(new Error("codex exec timed out"));
    }, EXTRACT_TIMEOUT_MS);
    child.stderr.on("data", (d) => (err += d));
    child.stdin.on("error", () => {}); // Codex quit early: its exit code says why
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) reject(new Error(`codex exec exited ${code}: ${err.slice(-300)}`));
      else if (!existsSync(replyFile)) reject(new Error("codex exec gave no reply"));
      else done(readFileSync(replyFile, "utf8"));
    });
    child.stdin.end(prompt);
  }).finally(() => rmSync(dir, { recursive: true, force: true }));
}

/** The folder a transcript was recorded in, from its first line, without reading the rest. */
function recordedFolder(path) {
  const buffer = Buffer.alloc(256_000);
  const fd = openSync(path, "r");
  try {
    const head = buffer.toString("utf8", 0, readSync(fd, buffer, 0, buffer.length, 0));
    return JSON.parse(head.split("\n", 1)[0]).payload?.cwd ?? "";
  } catch {
    return "";
  } finally {
    closeSync(fd);
  }
}

/** Every transcript Codex kept for one folder. It keeps all folders together, by date. */
function sessionFiles(folder, root = join(process.env.CODEX_HOME || join(homedir(), ".codex"), "sessions")) {
  if (!existsSync(root)) return [];
  return readdirSync(root, { recursive: true })
    .filter((name) => /^rollout-.*\.jsonl$/.test(basename(name)))
    .map((name) => join(root, name))
    .filter((path) => {
      const recorded = recordedFolder(path);
      return recorded && resolve(recorded) === folder;
    })
    .map((path) => ({
      id: basename(path).match(/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl$/i)?.[1] ?? basename(path, ".jsonl"),
      path,
      modifiedAt: statSync(path).mtimeMs,
    }));
}

export const codex = {
  name: "Codex",
  speaker: "Codex",
  setupHelp: "Set PATCH_TOKEN and PATCH_PROJECT_ID first (see the plugin README), then open a new terminal.",
  parseTranscript,
  run: runCodex,
  sessionFiles,
  // A fixed place: a skill's command may not be told the plugin's data dir, and
  // the hook and the import must share it, or sessions would be read twice.
  resolveDataDir: (env = process.env) => env.PATCH_DATA_DIR || join(homedir(), ".patch", "codex"),
  storedToken: () => "",
};

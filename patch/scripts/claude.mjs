// Claude Code: its transcripts and how to run it.

import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { CHILD_ENV_FLAG, EXTRACT_TIMEOUT_MS } from "./core.mjs";

const NOISE_RE = /<(system-reminder|command-name|command-message|command-args|local-command-stdout|local-command-stderr)>[\s\S]*?<\/\1>/g;

function cleanText(text) {
  return String(text ?? "").replace(NOISE_RE, "").trim();
}

/**
 * Turn a Claude Code JSONL transcript into a compact readable dialogue.
 * Keeps what the person said and what the agent said; tool calls become one
 * short line; tool results, subagent (sidechain) and meta records are dropped.
 */
export function parseTranscript(jsonl) {
  const turns = [];
  let userTurns = 0;
  for (const line of jsonl.split("\n")) {
    if (!line.trim()) continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    if (rec.type !== "user" && rec.type !== "assistant") continue;
    if (rec.isSidechain || rec.isMeta) continue;
    const content = rec.message?.content;
    const parts = [];
    if (typeof content === "string") {
      parts.push(cleanText(content));
    } else if (Array.isArray(content)) {
      for (const block of content) {
        if (block?.type === "text") parts.push(cleanText(block.text));
        else if (block?.type === "tool_use" && rec.type === "assistant") parts.push(`[used ${block.name}]`);
        // tool_result, thinking, images: skipped on purpose
      }
    }
    const text = parts.filter(Boolean).join("\n").trim();
    if (!text) continue;
    if (rec.type === "user") userTurns += 1;
    turns.push({ role: rec.type === "user" ? "Person" : "Agent", text });
  }
  return { turns, userTurns };
}

export function runClaude(prompt, model) {
  return new Promise((resolve, reject) => {
    const child = spawn("claude", ["-p", "--output-format", "json", "--model", model || "sonnet"], {
      env: { ...process.env, [CHILD_ENV_FLAG]: "1" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      reject(new Error("claude -p timed out"));
    }, EXTRACT_TIMEOUT_MS);
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(`claude -p exited ${code}: ${(err || out).slice(0, 300)}`));
      try {
        const parsed = JSON.parse(out);
        resolve(typeof parsed.result === "string" ? parsed.result : out);
      } catch {
        resolve(out);
      }
    });
    child.stdin.end(prompt);
  });
}

/** How Claude Code names a folder under ~/.claude/projects. */
export function encodeProjectDir(cwd) {
  return cwd.replace(/[^a-zA-Z0-9]/g, "-");
}

/** Every transcript Claude Code kept for one folder. */
function sessionFiles(folder, root = join(homedir(), ".claude", "projects")) {
  const dir = join(root, encodeProjectDir(folder));
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith(".jsonl"))
    .map((name) => ({ id: basename(name, ".jsonl"), path: join(dir, name), modifiedAt: statSync(join(dir, name)).mtimeMs }));
}

/**
 * The plugin's data dir. Hooks get it as CLAUDE_PLUGIN_DATA; a command run
 * from a skill may not, so fall back to Claude Code's usual place for it. It
 * must be the same dir the SessionEnd hook uses, or sessions would be read twice.
 */
export function resolveDataDir(env = process.env, pluginsDataDir = join(homedir(), ".claude", "plugins", "data")) {
  if (env.CLAUDE_PLUGIN_DATA) return env.CLAUDE_PLUGIN_DATA;
  if (!existsSync(pluginsDataDir)) return "";
  const candidates = readdirSync(pluginsDataDir)
    .filter((name) => name === "patch" || name.startsWith("patch-"))
    .map((name) => join(pluginsDataDir, name))
    .filter((dir) => existsSync(join(dir, "token")) || existsSync(join(dir, "processed.json")))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  return candidates[0] ?? "";
}

/** The token save-token.mjs stored at session start, when it isn't in the environment. */
function storedToken(dataDir) {
  try {
    return readFileSync(join(dataDir, "token"), "utf8").trim();
  } catch {
    return "";
  }
}

export const claude = {
  name: "Claude Code",
  /** What the agent is called in a decision's text. */
  speaker: "Claude",
  setupHelp: "Set your Patch access token and project id in the plugin settings first (/plugin, then Patch).",
  parseTranscript,
  run: runClaude,
  sessionFiles,
  resolveDataDir,
  storedToken,
};

#!/usr/bin/env node
// Patch: import the decisions from past Claude Code sessions.
//
// Reads the transcripts Claude Code keeps in ~/.claude/projects for ONE folder
// (the one you run it from, by default), finds the decisions in
// each (the 10 most important) with the same extraction the SessionEnd hook uses, and saves each one
// as a capture in your Patch project.
// Sessions already read, by this import or by the SessionEnd hook, are skipped.
//
// Only one folder on purpose: sessions from different repos are often
// different clients, and they shouldn't land in one Patch project.
//
//   node import-sessions.mjs --list              which sessions would be imported
//   node import-sessions.mjs                     import them
//   node import-sessions.mjs --background        same, detached; progress in the log
//   options: --cwd <folder>  --limit <n> (default 20)  --dry-run

import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CHILD_ENV_FLAG,
  estimateTokens,
  extractDecisions,
  formatCapture,
  loadProcessed,
  logLine,
  parseTranscript,
  postCapture,
  readConfig,
  runClaude,
  saveProcessed,
  splitDialogue,
} from "./session-end.mjs";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const CONCURRENCY = 3;
/** A transcript written to this recently is probably the session running the import. */
const LIVE_SESSION_MS = 5 * 60_000;

// ---------- finding sessions ----------

/** How Claude Code names a folder under ~/.claude/projects. */
export function encodeProjectDir(cwd) {
  return cwd.replace(/[^a-zA-Z0-9]/g, "-");
}

/** The day a transcript started, or "" when it records no time. */
export function sessionDate(jsonl) {
  return jsonl.match(/"timestamp":\s*"(\d{4}-\d{2}-\d{2})T/)?.[1] ?? "";
}

/**
 * The newest sessions of one folder that are worth importing, at most `limit`.
 * Short ones are left out here, so they never use up the limit (the plugin's
 * own `claude -p` runs leave one-message transcripts in the same folder).
 */
export function findSessions({
  cwd,
  limit = DEFAULT_LIMIT,
  minUserTurns = 1,
  skipIds = [],
  claudeDir = join(homedir(), ".claude", "projects"),
  now = Date.now(),
}) {
  const folder = resolve(cwd);
  const dir = join(claudeDir, encodeProjectDir(folder));
  if (!existsSync(dir)) return [];

  const files = readdirSync(dir)
    .filter((name) => name.endsWith(".jsonl"))
    .map((name) => ({ id: basename(name, ".jsonl"), path: join(dir, name), modifiedAt: statSync(join(dir, name)).mtimeMs }))
    .filter((file) => now - file.modifiedAt >= LIVE_SESSION_MS && !skipIds.includes(file.id))
    .sort((a, b) => b.modifiedAt - a.modifiedAt);

  const sessions = [];
  for (const file of files) {
    if (sessions.length === limit) break;
    const jsonl = readFileSync(file.path, "utf8");
    const { turns, userTurns } = parseTranscript(jsonl);
    if (userTurns < minUserTurns) continue;
    sessions.push({
      id: file.id,
      parts: splitDialogue(turns),
      date: sessionDate(jsonl) || new Date(file.modifiedAt).toISOString().slice(0, 10),
      repo: basename(folder),
    });
  }
  return sessions;
}

// ---------- plugin settings ----------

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
function readStoredToken(dataDir) {
  try {
    return readFileSync(join(dataDir, "token"), "utf8").trim();
  } catch {
    return "";
  }
}

// ---------- importing ----------

/** Runs `work` over `items`, at most `limit` at a time. */
async function pool(items, limit, work) {
  const queue = [...items];
  const runner = async () => {
    while (queue.length > 0) await work(queue.shift());
  };
  await Promise.all(Array.from({ length: limit }, runner));
}

function parseArgs(argv) {
  const args = { cwd: process.cwd(), limit: DEFAULT_LIMIT, list: false, dryRun: false, background: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--cwd") args.cwd = argv[++i] ?? args.cwd;
    else if (a === "--limit") args.limit = Math.max(1, Math.min(MAX_LIMIT, Math.floor(Number(argv[++i])) || DEFAULT_LIMIT));
    else if (a === "--list") args.list = true;
    else if (a === "--dry-run") args.dryRun = true;
    else if (a === "--background") args.background = true;
  }
  return args;
}

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** One line about sessions long enough to cost noticeably more, or "". */
export function longSessionWarning(sessions) {
  const long = sessions.filter((s) => s.parts.length > 1);
  if (long.length === 0) return "";
  const tokens = estimateTokens(long.flatMap((s) => s.parts)).toLocaleString("en-US");
  return `Warning: ${plural(long.length, "long session")} (${long.map((s) => s.date).join(", ")}) will be read in parts and will use about ${tokens} tokens or more of your Claude usage.\n`;
}

export async function main({
  argv = process.argv.slice(2),
  env = process.env,
  extract = runClaude,
  post = postCapture,
  claudeDir,
  pluginsDataDir,
  now,
  out = (text) => process.stdout.write(text),
} = {}) {
  if (env[CHILD_ENV_FLAG]) return { skipped: "child run" };
  const args = parseArgs(argv);
  const dataDir = resolveDataDir(env, pluginsDataDir);
  const cfg = readConfig(dataDir ? { ...env, CLAUDE_PLUGIN_DATA: dataDir } : env);
  if (!cfg.token && dataDir) cfg.token = readStoredToken(dataDir);
  const dryRun = args.dryRun || cfg.dryRun;
  // The import prints its own progress, so the log goes to the file only.
  cfg.dryRun = false;

  if (!dryRun && !args.list && (!cfg.token || !cfg.projectId)) {
    out("Set your Patch access token and project id in the plugin settings first (/plugin, then Patch).\n");
    return { skipped: "not configured" };
  }

  const processed = loadProcessed(cfg);
  const sessions = findSessions({
    cwd: args.cwd,
    limit: args.limit,
    minUserTurns: cfg.minUserTurns,
    skipIds: processed.ids,
    claudeDir,
    now,
  });
  const folder = basename(resolve(args.cwd));

  if (sessions.length === 0) {
    out(`No new past sessions to import in ${folder}.\n`);
    return { sessions };
  }
  if (args.list) {
    const dates = sessions.map((s) => s.date).sort();
    out(`${plural(sessions.length, "past session")} to import in ${folder}, from ${dates[0]} to ${dates[dates.length - 1]}.\n`);
    out(longSessionWarning(sessions));
    return { sessions };
  }
  if (args.background) {
    const child = spawn(process.execPath, [SCRIPT_PATH, ...argv.filter((a) => a !== "--background")], {
      detached: true,
      stdio: "ignore",
      env,
    });
    child.unref();
    out(`Importing ${plural(sessions.length, "past session")} in the background. This takes a few minutes.\n`);
    return { background: true, sessions };
  }

  let saved = 0;
  let failed = 0;
  let done = 0;
  await pool(sessions, CONCURRENCY, async (session) => {
    let result;
    try {
      const meta = { sessionShort: session.id.slice(0, 8), repo: session.repo, date: session.date };
      const decisions = await extractDecisions(session.parts, cfg, extract);
      const captures = decisions.map((d) => formatCapture(d, meta));
      result = plural(captures.length, "decision");
      if (dryRun) {
        for (const c of captures) result += `\n\n${c.note}\n`;
      } else {
        let savedHere = 0;
        for (const c of captures) {
          try {
            await post(cfg, c);
            savedHere += 1;
          } catch (e) {
            logLine(cfg, `import error: ${session.id}: ${e.message}`);
          }
        }
        // Same rule as the hook: retry only when nothing could be saved, so a
        // retry never saves a decision twice.
        if (captures.length > 0 && savedHere === 0) throw new Error("could not save its decisions");
        saveProcessed(cfg, processed, session.id);
        saved += savedHere;
        if (savedHere < captures.length) result += `, only ${savedHere} saved`;
      }
    } catch (e) {
      failed += 1;
      result = `failed, ${e.message}`;
    }
    done += 1;
    const line = `[${done}/${sessions.length}] ${session.date} ${session.id.slice(0, 8)}: ${result}`;
    out(`${line}\n`);
    if (!dryRun) logLine(cfg, `import ${line}`);
  });

  out(
    dryRun
      ? "\nNothing saved (dry run).\n"
      : `\n${plural(saved, "decision")} saved to your Patch project.` +
          (failed ? ` ${plural(failed, "session")} failed and will be retried next time.` : "") +
          "\n",
  );
  return { sessions, saved, failed };
}

if (process.argv[1] && SCRIPT_PATH === process.argv[1]) {
  main().catch((e) => {
    process.stderr.write(`Import failed: ${e?.message ?? e}\n`);
    logLine(readConfig(), `import error: ${e?.message ?? e}`);
    process.exitCode = 1;
  });
}

#!/usr/bin/env node
// Patch auto-capture: the SessionEnd hook, for Claude Code and Codex.
//
// When a session ends, read its transcript, ask a headless run of the same
// agent for the decisions in it, and save the 10 most important, each as a
// capture in the person's Patch project (the create-capture endpoint). Hands
// off to the background, so it never delays the session closing.
//
// Never throws to the agent: every failure is logged to autocapture.log in
// the plugin's data dir and the process exits 0.
//
// Manual test (add --codex for a Codex transcript):
//   node session-end.mjs --transcript path/to/session.jsonl --dry-run

import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import { agentFrom } from "./agents.mjs";
import {
  CHILD_ENV_FLAG,
  configFor,
  estimateTokens,
  extractDecisions,
  formatCapture,
  loadProcessed,
  logLine,
  postCapture,
  saveProcessed,
  splitDialogue,
} from "./core.mjs";

async function readStdin() {
  if (process.stdin.isTTY) return "";
  let data = "";
  for await (const chunk of process.stdin) data += chunk;
  return data;
}

function parseArgs(argv) {
  const args = { transcript: "", dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--transcript") args.transcript = argv[++i] ?? "";
    else if (argv[i] === "--dry-run") args.dryRun = true;
  }
  return args;
}

export async function main({ argv = process.argv.slice(2), env = process.env, extract, post = postCapture, stdinText } = {}) {
  if (env[CHILD_ENV_FLAG]) return { skipped: "child run" };
  const agent = agentFrom(argv);

  const args = parseArgs(argv);
  const cfg = configFor(agent, env);
  if (args.dryRun) cfg.dryRun = true;

  let input = {};
  const raw = stdinText ?? (args.transcript ? "" : await readStdin());
  if (raw.trim()) {
    try {
      input = JSON.parse(raw);
    } catch {
      logLine(cfg, "skip: hook input was not JSON");
      return { skipped: "bad input" };
    }
  }
  const transcriptPath = args.transcript || input.transcript_path;
  const sessionId = input.session_id || basename(transcriptPath || "manual", ".jsonl");

  if (!cfg.autoCapture && !cfg.dryRun) return { skipped: "auto_capture off" };
  if (!cfg.dryRun && (!cfg.token || !cfg.projectId)) {
    logLine(cfg, `skip: ${agent.setupHelp}`);
    return { skipped: "not configured" };
  }
  if (!transcriptPath || !existsSync(transcriptPath)) {
    logLine(cfg, `skip: no transcript for ${sessionId}`);
    return { skipped: "no transcript" };
  }

  const processed = loadProcessed(cfg);
  if (!cfg.dryRun && processed.ids.includes(sessionId)) return { skipped: "already processed" };

  const { turns, userTurns } = agent.parseTranscript(readFileSync(transcriptPath, "utf8"));
  if (userTurns < cfg.minUserTurns) {
    logLine(cfg, `skip: ${sessionId} has ${userTurns} messages from you (min ${cfg.minUserTurns})`);
    return { skipped: "too short" };
  }

  const parts = splitDialogue(turns);
  if (parts.length > 1) {
    logLine(cfg, `long session: ${sessionId} is read in ${parts.length} parts, about ${estimateTokens(parts)} tokens`);
  }
  let decisions;
  try {
    decisions = await extractDecisions(parts, cfg, agent, extract);
  } catch (e) {
    logLine(cfg, `error: extraction failed for ${sessionId}: ${e.message}`);
    return { error: e.message };
  }

  const meta = {
    agent,
    sessionShort: String(sessionId).slice(0, 8),
    repo: input.cwd ? basename(input.cwd) : "",
    date: new Date().toISOString().slice(0, 10),
  };
  const captures = decisions.map((d) => formatCapture(d, meta));

  if (cfg.dryRun) {
    if (!captures.length) process.stdout.write(`0 decisions found in ${userTurns} messages from you. Nothing would be saved.\n`);
    else process.stdout.write(`${captures.length} decision(s) found\n\n${captures.map((c) => c.note).join("\n\n---\n\n")}\n`);
    return { dryRun: true, captures };
  }

  let saved = 0;
  for (const c of captures) {
    try {
      await post(cfg, c);
      saved += 1;
    } catch (e) {
      logLine(cfg, `error: ${sessionId}: ${e.message}`);
    }
  }
  // Retry next time if nothing could be saved (e.g. offline); otherwise never twice.
  if (saved > 0 || captures.length === 0) saveProcessed(cfg, processed, sessionId);
  logLine(cfg, `ok: ${sessionId}: ${decisions.length} decision(s), ${saved} saved`);
  return { saved, captures };
}

const isEntry = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
const DETACHED_FLAG = "PATCH_AUTOCAPTURE_DETACHED";
const INPUT_ENV = "PATCH_AUTOCAPTURE_INPUT";

if (isEntry) {
  const args = process.argv.slice(2);
  if (process.env[CHILD_ENV_FLAG]) {
    process.exit(0);
  } else if (!process.env[DETACHED_FLAG] && !args.includes("--transcript")) {
    // Called as the SessionEnd hook: hand the work to a detached copy of this
    // script and return at once, so extraction survives the agent exiting.
    readStdin()
      .then((stdinText) => {
        const child = spawn(process.execPath, [fileURLToPath(import.meta.url), ...args], {
          detached: true,
          stdio: "ignore",
          env: { ...process.env, [DETACHED_FLAG]: "1", [INPUT_ENV]: stdinText },
        });
        child.unref();
      })
      .catch((e) => logLine(configFor(agentFrom(process.argv)), `error: could not start: ${e?.message ?? e}`))
      .finally(() => process.exit(0));
  } else {
    main({ stdinText: process.env[INPUT_ENV] })
      .catch((e) => logLine(configFor(agentFrom(process.argv)), `error: ${e?.message ?? e}`))
      .finally(() => process.exit(0));
  }
}

// What every agent shares: settings, splitting a session, finding its
// decisions, the capture note, saving to Patch and remembering what was read.
// What differs per agent (its transcripts and how to run it) is in claude.mjs
// and codex.mjs.

import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const PROMPT_PATH = join(HERE, "..", "prompts", "extract-decisions.md");

/** Set on our own headless agent runs, so their SessionEnd hook does nothing. */
export const CHILD_ENV_FLAG = "PATCH_AUTOCAPTURE_CHILD";
export const EXTRACT_TIMEOUT_MS = 5 * 60_000;

/** The extraction lists every decision; only this many, the most important, are saved. */
const MAX_DECISIONS = 10;
/** Below this the extraction itself thinks it was talk, not a decision: drop it. */
const MIN_CONFIDENCE = 0.5;
/** About 40k tokens. A session longer than this is read in parts. */
const PART_CHARS = 150_000;
const MAX_TITLE = 80;
const PROCESSED_KEEP = 500;

// ---------- config ----------

export function readConfig(env = process.env) {
  const num = (v, d) => (v === undefined || v === "" || Number.isNaN(Number(v)) ? d : Number(v));
  const bool = (v, d) => (v === undefined || v === "" ? d : !/^(false|0|no|off)$/i.test(String(v)));
  return {
    token: env.CLAUDE_PLUGIN_OPTION_PATCH_TOKEN ?? env.PATCH_TOKEN ?? "",
    projectId: env.CLAUDE_PLUGIN_OPTION_PROJECT_ID ?? env.PATCH_PROJECT_ID ?? "",
    autoCapture: bool(env.CLAUDE_PLUGIN_OPTION_AUTO_CAPTURE, true),
    minUserTurns: num(env.CLAUDE_PLUGIN_OPTION_MIN_USER_TURNS, 4),
    apiBaseUrl: (env.CLAUDE_PLUGIN_OPTION_API_BASE_URL || env.PATCH_API_BASE_URL || "https://vkjdwdadejhyngswzprc.supabase.co").replace(/\/+$/, ""),
    // Empty means the agent's own default.
    model: env.PATCH_AUTOCAPTURE_MODEL || "",
    dataDir: env.CLAUDE_PLUGIN_DATA || join(HERE, "..", ".data"),
    dryRun: bool(env.PATCH_AUTOCAPTURE_DRY_RUN, false),
  };
}

/** The settings for one agent, with its data dir and stored token. */
export function configFor(agent, env = process.env) {
  const dataDir = agent.resolveDataDir(env);
  const cfg = readConfig(dataDir ? { ...env, CLAUDE_PLUGIN_DATA: dataDir } : env);
  if (!cfg.token && dataDir) cfg.token = agent.storedToken(dataDir);
  return cfg;
}

// ---------- dialogue ----------

/**
 * The dialogue as text, split into parts of at most `maxChars`. Nearly every
 * session is one part; a long one is read part by part so nothing is skipped.
 */
export function splitDialogue(turns, maxChars = PART_CHARS) {
  const parts = [];
  let current = "";
  for (const turn of turns) {
    let text = `${turn.role}: ${turn.text}`;
    if (current && current.length + text.length + 2 > maxChars) {
      parts.push(current);
      current = "";
    }
    // One message longer than a whole part (a pasted log, say).
    while (text.length > maxChars) {
      parts.push(text.slice(0, maxChars));
      text = text.slice(maxChars);
    }
    current = current ? `${current}\n\n${text}` : text;
  }
  if (current) parts.push(current);
  return parts;
}

/** Roughly how many tokens reading these parts takes, rounded to thousands. */
export function estimateTokens(parts) {
  const chars = parts.reduce((n, part) => n + part.length, 0);
  return Math.max(1, Math.round(chars / 4 / 1000)) * 1000;
}

// ---------- extraction ----------

/**
 * Every settled decision in a model reply, tolerating fences or stray prose.
 * Null when the reply can't be read, which is not the same as no decisions.
 */
export function parseDecisions(raw) {
  if (!raw) return null;
  let text = String(raw).trim();
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fenced) text = fenced[1];
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  let obj;
  try {
    obj = JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
  if (!Array.isArray(obj?.decisions)) return null;
  return obj.decisions
    .filter((d) => d && typeof d.decision === "string" && d.decision.trim())
    .map((d) => ({
      decision: d.decision.trim(),
      options: Array.isArray(d.options)
        ? d.options
            .filter((o) => o && typeof o.option === "string" && o.option.trim())
            .map((o) => ({
              option: o.option.trim(),
              outcome: ["chosen", "parked", "rejected"].includes(o.outcome) ? o.outcome : "rejected",
              reason: typeof o.reason === "string" ? o.reason.trim() : "",
            }))
        : [],
      why: typeof d.why === "string" ? d.why.trim() : "",
      ai_suggested: typeof d.ai_suggested === "string" ? d.ai_suggested.trim() : "",
      person_chose: typeof d.person_chose === "string" ? d.person_chose.trim() : "",
      // A reply without a confidence is unknown (null), never zero.
      confidence: Number.isFinite(Number(d.confidence)) && d.confidence !== "" && d.confidence !== null
        ? Math.min(1, Math.max(0, Number(d.confidence)))
        : null,
      importance: Number(d.importance) || 0,
    }))
    .filter((d) => d.confidence === null || d.confidence >= MIN_CONFIDENCE);
}

/**
 * The most important decisions of a session. Parts are read in order, each
 * with the decisions found so far, so one that was changed or repeated later
 * is updated instead of listed twice.
 */
export async function extractDecisions(parts, cfg, agent, extract = agent.run) {
  const instructions = readFileSync(PROMPT_PATH, "utf8");
  let decisions = [];
  for (const [index, dialogue] of parts.entries()) {
    const prompt = buildPrompt(dialogue, instructions, { agent, part: index + 1, total: parts.length, found: decisions });
    const found = parseDecisions(await extract(prompt, cfg.model));
    if (!found) throw new Error("could not read the extraction's reply");
    decisions = found;
  }
  // Equal ones stay in the reply's order.
  return decisions.sort((a, b) => b.importance - a.importance).slice(0, MAX_DECISIONS);
}

export function buildPrompt(dialogue, instructions, { agent, part = 1, total = 1, found = [] }) {
  let intro = `${instructions.trim()}\n\nAgent: ${agent.speaker}`;
  if (total > 1) {
    intro += `\n\nThis session is long, so you read it in parts. This is part ${part} of ${total}.`;
    if (part > 1) {
      intro +=
        " The decisions from the earlier parts are between the <found> markers. Return one full list:" +
        " keep every earlier decision, update one that this part changes, remove one that this part undoes," +
        " add the new ones, and score importance across the whole list." +
        `\n\n<found>\n${JSON.stringify({ decisions: found })}\n</found>`;
    }
  }
  return `${intro}\n\n<session>\n${dialogue}\n</session>\n`;
}

// ---------- capture ----------

/**
 * The capture note. First line doubles as the derived title in the app and
 * contains "Decided" so the keyword rules in captureDerivation.ts file it as
 * a decision.
 */
export function formatCapture(d, meta) {
  const title = d.decision.length > MAX_TITLE ? `${d.decision.slice(0, MAX_TITLE - 1).trimEnd()}…` : d.decision;
  const lines = [`Decided: ${d.decision}`];
  if (d.options.length) {
    lines.push("", "Options:");
    for (const o of d.options) lines.push(`- ${o.option} (${o.outcome}${o.reason ? `: ${o.reason}` : ""})`);
  }
  if (d.why) lines.push("", `Why: ${d.why}`);
  if (d.ai_suggested) lines.push("", `AI suggested: ${d.ai_suggested}`);
  if (d.person_chose) lines.push(`I chose: ${d.person_chose}`);
  lines.push("", `Source: ${meta.agent.name} session ${meta.sessionShort}${meta.repo ? ` in ${meta.repo}` : ""}, ${meta.date}`);
  return { title, note: lines.join("\n") };
}

export async function postCapture(cfg, payload) {
  const res = await fetch(`${cfg.apiBaseUrl}/functions/v1/create-capture`, {
    method: "POST",
    headers: { Authorization: `Bearer ${cfg.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ project_id: cfg.projectId, title: payload.title, note: payload.note }),
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`create-capture ${res.status}: ${body.slice(0, 200)}`);
  return JSON.parse(body);
}

// ---------- bookkeeping ----------

export function logLine(cfg, message) {
  if (cfg.dryRun) process.stderr.write(`${message}\n`);
  try {
    mkdirSync(cfg.dataDir, { recursive: true });
    appendFileSync(join(cfg.dataDir, "autocapture.log"), `${new Date().toISOString()} ${message}\n`);
  } catch {
    // logging must never fail the hook
  }
}

export function loadProcessed(cfg) {
  const file = join(cfg.dataDir, "processed.json");
  try {
    return { file, ids: JSON.parse(readFileSync(file, "utf8")) };
  } catch {
    return { file, ids: [] };
  }
}

export function saveProcessed(cfg, state, id) {
  try {
    mkdirSync(cfg.dataDir, { recursive: true });
    // Re-read first: the import and the SessionEnd hook can both be writing.
    let current = state.ids;
    try {
      current = JSON.parse(readFileSync(state.file, "utf8"));
    } catch {
      // first write
    }
    const ids = [...current.filter((x) => x !== id), id].slice(-PROCESSED_KEEP);
    writeFileSync(state.file, JSON.stringify(ids));
    state.ids = ids;
  } catch {
    // best effort
  }
}

// Run with: node --test patch/scripts/*.test.mjs
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { claude, encodeProjectDir, resolveDataDir } from "./claude.mjs";
import { findSessions, longSessionWarning, main, sessionDate } from "./import-sessions.mjs";

const REPO = "/Users/me/Projects/portfolio";
const OTHER = "/Users/me/Projects/client-x";
const HOUR = 3600_000;
const NOW = Date.parse("2026-11-28T12:00:00Z");
const REPLY = JSON.stringify({ decisions: [{ decision: "Use a bottom sheet", why: "Keeps the price visible" }, { decision: "Drop the sidebar" }] });

function transcript(cwd, day, userTurns = 4) {
  const lines = [JSON.stringify({ type: "summary", summary: "x" })];
  for (let i = 0; i < userTurns; i++) {
    lines.push(JSON.stringify({ type: "user", cwd, timestamp: `${day}T10:0${i}:00Z`, message: { role: "user", content: `message ${i}` } }));
    lines.push(JSON.stringify({ type: "assistant", cwd, message: { role: "assistant", content: [{ type: "text", text: "ok" }] } }));
  }
  return lines.join("\n");
}

function setup() {
  const root = mkdtempSync(join(tmpdir(), "patch-import-"));
  const claudeDir = join(root, "projects");
  const dataDir = join(root, "data");
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(dataDir, "token"), "patch_pat_test");
  const write = (cwd, id, day, ageHours, userTurns) => {
    const dir = join(claudeDir, encodeProjectDir(cwd));
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `${id}.jsonl`);
    writeFileSync(path, transcript(cwd, day, userTurns));
    const t = (NOW - ageHours * HOUR) / 1000;
    utimesSync(path, t, t);
  };
  write(REPO, "aaaaaaaa-old", "2026-11-20", 48);
  write(REPO, "bbbbbbbb-new", "2026-11-26", 2);
  write(REPO, "cccccccc-short", "2026-11-27", 1, 1);
  write(REPO, "dddddddd-live", "2026-11-28", 0.01); // the session running the import
  write(OTHER, "eeeeeeee-client", "2026-11-27", 1);

  const posts = [];
  const printed = [];
  const run = (options = {}, ...argv) =>
    main({
      argv: ["--cwd", REPO, ...argv],
      env: { CLAUDE_PLUGIN_DATA: dataDir, CLAUDE_PLUGIN_OPTION_PROJECT_ID: "p1" },
      sessionsRoot: claudeDir,
      now: NOW,
      extract: async () => REPLY,
      post: async (cfg, capture) => posts.push({ token: cfg.token, ...capture }),
      out: (text) => printed.push(text),
      ...options,
    });
  const processedIds = () => {
    try {
      return JSON.parse(readFileSync(join(dataDir, "processed.json"), "utf8")).sort();
    } catch {
      return [];
    }
  };
  return { claudeDir, dataDir, posts, printed, run, processedIds };
}

test("encodeProjectDir matches Claude Code's folder naming", () => {
  assert.equal(encodeProjectDir("/Users/me/Projects/my.site"), "-Users-me-Projects-my-site");
});

test("sessionDate reads the day the session started", () => {
  assert.equal(sessionDate(transcript(REPO, "2026-11-20")), "2026-11-20");
  assert.equal(sessionDate("{}"), "");
});

test("findSessions returns this folder's sessions newest first, without short, live or other folders' ones", () => {
  const { claudeDir } = setup();
  const find = (options) => findSessions({ agent: claude, cwd: REPO, sessionsRoot: claudeDir, now: NOW, minUserTurns: 4, ...options }).map((s) => s.id);
  assert.deepEqual(find(), ["bbbbbbbb-new", "aaaaaaaa-old"]);
  assert.deepEqual(find({ limit: 1 }), ["bbbbbbbb-new"], "a short session doesn't use up the limit");
  assert.deepEqual(find({ skipIds: ["bbbbbbbb-new"] }), ["aaaaaaaa-old"]);
});

test("--list says what would be imported and saves nothing", async () => {
  const { run, posts, printed } = setup();
  await run({}, "--list");
  assert.equal(posts.length, 0);
  assert.match(printed.join(""), /2 past sessions to import in portfolio, from 2026-11-20 to 2026-11-26/);
});

test("longSessionWarning speaks up only for sessions read in parts", () => {
  assert.equal(longSessionWarning([{ date: "2026-11-20", parts: ["short"] }], claude), "");
  const long = { date: "2026-11-26", parts: ["x".repeat(150_000), "x".repeat(50_000)] };
  assert.match(longSessionWarning([long], claude), /1 long session \(2026-11-26\).*about 50,000 tokens/);
});

test("import saves one capture per decision and never imports a session twice", async () => {
  const { run, posts, processedIds } = setup();
  assert.equal((await run()).saved, 4);
  assert.equal(posts.length, 4);
  assert.ok(posts.some((p) => p.title === "Use a bottom sheet" && p.note.includes("Source: Claude Code session aaaaaaaa in portfolio, 2026-11-20")));
  assert.equal(posts[0].token, "patch_pat_test");
  assert.deepEqual(processedIds(), ["aaaaaaaa-old", "bbbbbbbb-new"]);

  assert.equal((await run()).sessions.length, 0);
  assert.equal(posts.length, 4);
});

test("a session that fails to save is retried next time", async () => {
  const { run, posts, processedIds } = setup();
  const first = await run({
    post: async () => {
      throw new Error("offline");
    },
  });
  assert.deepEqual([first.saved, first.failed], [0, 2]);
  assert.deepEqual(processedIds(), []);
  await run();
  assert.equal(posts.length, 4);
});

test("a session without decisions is not saved and not read again", async () => {
  const { run, posts, processedIds } = setup();
  await run({ extract: async () => '{"decisions": []}' });
  assert.equal(posts.length, 0);
  assert.equal(processedIds().length, 2);
});

test("--dry-run prints the decisions and saves nothing", async () => {
  const { run, posts, printed, processedIds } = setup();
  await run({}, "--dry-run");
  assert.equal(posts.length, 0);
  assert.deepEqual(processedIds(), []);
  assert.match(printed.join(""), /Decided: Use a bottom sheet/);
});

test("without a project id it explains what to set and reads nothing", async () => {
  const { run, dataDir, printed } = setup();
  const result = await run({ env: { CLAUDE_PLUGIN_DATA: dataDir } });
  assert.equal(result.skipped, "not configured");
  assert.match(printed.join(""), /plugin settings/);
});

test("resolveDataDir finds the plugin's data dir when the env doesn't say", () => {
  const root = mkdtempSync(join(tmpdir(), "patch-data-"));
  mkdirSync(join(root, "patch-patch"), { recursive: true });
  writeFileSync(join(root, "patch-patch", "token"), "patch_pat_x");
  mkdirSync(join(root, "other-plugin"), { recursive: true });
  assert.equal(resolveDataDir({}, root), join(root, "patch-patch"));
  assert.equal(resolveDataDir({ CLAUDE_PLUGIN_DATA: "/x" }, root), "/x");
});

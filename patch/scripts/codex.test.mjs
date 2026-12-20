// Run with: node --test patch/scripts/*.test.mjs
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseTranscript, runCodex } from "./codex.mjs";
import { main as importMain } from "./import-sessions.mjs";
import { main as hookMain } from "./session-end.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const REPO = "/Users/me/Projects/shop";
const NOW = Date.parse("2026-12-13T12:00:00Z");
const SAID = ["Modal or bottom sheet?", "Go with the bottom sheet", "Keep the old copy", "Ship it"];
const REPLY = JSON.stringify({ decisions: [{ decision: "Use a bottom sheet", why: "The price stays visible" }] });
const id = (n) => `aaaaaaaa-0000-0000-0000-00000000000${n}`;

const line = (type, payload) => JSON.stringify({ timestamp: "2026-12-10T09:00:00Z", type, payload });
const message = (role, text) =>
  line("response_item", { type: "message", role, content: [{ type: role === "user" ? "input_text" : "output_text", text }] });

/** A transcript that logs each message twice, as newer versions do. */
function transcript(cwd, said = SAID) {
  return [
    line("session_meta", { id: id(1), cwd }),
    message("user", "<environment_context>\n  <cwd>/x</cwd>\n</environment_context>"),
    message("user", "# AGENTS.md instructions for /x\n\nUse pnpm."),
    ...said.flatMap((text) => [
      message("user", text),
      line("event_msg", { type: "user_message", message: text }),
      line("response_item", { type: "function_call", name: "shell", arguments: "{}" }),
      message("assistant", `ok: ${text}`),
    ]),
  ].join("\n");
}

test("parseTranscript keeps the dialogue once, without the context Codex adds", () => {
  const { turns, userTurns } = parseTranscript(transcript(REPO));
  assert.equal(userTurns, 4);
  assert.deepEqual(turns.filter((t) => t.role === "Person").map((t) => t.text), SAID);
  assert.equal(turns[1].text, "[used shell]");
});

test("parseTranscript falls back to event messages", () => {
  const jsonl = [
    line("session_meta", { cwd: REPO }),
    line("event_msg", { type: "user_message", message: "hi" }),
    line("event_msg", { type: "agent_message", message: "hello" }),
  ].join("\n");
  assert.deepEqual(parseTranscript(jsonl).turns, [{ role: "Person", text: "hi" }, { role: "Agent", text: "hello" }]);
});

test("the import reads only this folder's Codex sessions, once", async () => {
  const sessionsRoot = mkdtempSync(join(tmpdir(), "codex-sessions-"));
  const write = (day, n, body, ageHours) => {
    const path = join(sessionsRoot, "2026", "12", day, `rollout-2026-12-${day}T09-00-00-${id(n)}.jsonl`);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, body);
    const t = (NOW - ageHours * 3_600_000) / 1000;
    utimesSync(path, t, t);
  };
  write("10", 1, transcript(REPO), 48);
  write("11", 2, transcript("/Users/me/Projects/client-x"), 24);
  write("12", 3, transcript(REPO, ["our own extraction run"]), 10);
  write("13", 4, transcript(REPO), 0.01); // the session running the import

  const posts = [];
  const env = { PATCH_TOKEN: "patch_pat_x", PATCH_PROJECT_ID: "p1", PATCH_DATA_DIR: mkdtempSync(join(tmpdir(), "codex-data-")) };
  const run = () =>
    importMain({
      argv: ["--codex", "--cwd", REPO],
      env,
      sessionsRoot,
      now: NOW,
      extract: async () => REPLY,
      post: async (_cfg, capture) => posts.push(capture),
      out: () => {},
    });
  assert.deepEqual((await run()).sessions.map((s) => s.id), [id(1)]);
  assert.match(posts[0].note, /Source: Codex session aaaaaaaa in shop, 2026-12-10/);
  assert.equal((await run()).sessions.length, 0);
});

test("the SessionEnd hook reads a Codex transcript", async () => {
  const dir = mkdtempSync(join(tmpdir(), "codex-hook-"));
  const path = join(dir, "rollout.jsonl");
  writeFileSync(path, transcript(REPO));
  let prompt = "";
  const posts = [];
  const result = await hookMain({
    argv: ["--codex"],
    env: { PATCH_TOKEN: "patch_pat_x", PATCH_PROJECT_ID: "p1", PATCH_DATA_DIR: dir },
    stdinText: JSON.stringify({ session_id: id(1), transcript_path: path, cwd: REPO }),
    extract: async (p) => ((prompt = p), REPLY),
    post: async (_cfg, capture) => posts.push(capture),
  });
  assert.equal(result.saved, 1);
  assert.match(prompt, /Agent: Codex/);
  assert.match(posts[0].note, /Source: Codex session aaaaaaaa in shop/);
});

// A stand-in for the codex command: checks our side of the call, not Codex's.
test("runCodex sends the prompt on stdin, read-only, and returns the reply file", { skip: process.platform === "win32" }, async () => {
  const bin = mkdtempSync(join(tmpdir(), "fake-codex-"));
  writeFileSync(
    join(bin, "codex"),
    `#!/usr/bin/env node
const args = process.argv.slice(2);
const prompt = require("fs").readFileSync(0, "utf8");
require("fs").writeFileSync(args[args.indexOf("--output-last-message") + 1], JSON.stringify({ args, prompt, child: process.env.PATCH_AUTOCAPTURE_CHILD }));
`,
  );
  chmodSync(join(bin, "codex"), 0o755);
  const env = { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}` };
  const reply = JSON.parse(await runCodex("the prompt", "some-model", env));
  assert.equal(reply.prompt, "the prompt");
  assert.equal(reply.child, "1");
  assert.equal(reply.args[reply.args.indexOf("--sandbox") + 1], "read-only");
  assert.deepEqual(reply.args.slice(-3), ["--model", "some-model", "-"]);
});

test("both agents' plugin files have the same name and version, and Codex gets its own hooks", () => {
  const read = (path) => JSON.parse(readFileSync(join(ROOT, path), "utf8"));
  const claudePlugin = read("patch/.claude-plugin/plugin.json");
  const codexPlugin = read("patch/plugin.json");
  assert.deepEqual([codexPlugin.name, codexPlugin.version], [claudePlugin.name, claudePlugin.version]);
  const hooks = read(join("patch", codexPlugin.extensions["com.openai"].hooks));
  assert.match(hooks.hooks.SessionEnd[0].hooks[0].command, /--codex$/);
});

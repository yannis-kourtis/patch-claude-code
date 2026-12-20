// Run with: node --test patch/scripts/*.test.mjs
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { claude, parseTranscript } from "./claude.mjs";
import {
  extractDecisions,
  CHILD_ENV_FLAG,
  formatCapture,
  parseDecisions,
  splitDialogue,
} from "./core.mjs";
import { main } from "./session-end.mjs";

const rec = (o) => JSON.stringify(o);
const TRANSCRIPT = [
  rec({ type: "summary", summary: "x" }),
  rec({ type: "user", message: { role: "user", content: "Let's redesign the vehicle upgrade step" } }),
  rec({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "I suggest a modal with three cards." }, { type: "tool_use", name: "Edit", input: {} }] } }),
  rec({ type: "user", message: { role: "user", content: [{ type: "tool_result", content: "huge file dump" }] } }),
  rec({ type: "user", message: { role: "user", content: "No, a bottom sheet. Modals block the price summary.<system-reminder>ignore me</system-reminder>" } }),
  rec({ type: "user", isSidechain: true, message: { role: "user", content: "subagent chatter" } }),
  rec({ type: "user", isMeta: true, message: { role: "user", content: "meta" } }),
  rec({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Done, bottom sheet it is." }] } }),
  "not json",
].join("\n");

test("parseTranscript keeps dialogue and drops tool results, sidechains, meta and reminders", () => {
  const { turns, userTurns } = parseTranscript(TRANSCRIPT);
  assert.equal(userTurns, 2);
  const [text] = splitDialogue(turns);
  assert.match(text, /Person: Let's redesign/);
  assert.match(text, /\[used Edit\]/);
  assert.doesNotMatch(text, /huge file dump|subagent chatter|ignore me|meta/);
});

test("splitDialogue keeps a normal session whole and splits a long one without losing anything", () => {
  const turns = Array.from({ length: 400 }, (_, i) => ({ role: "Person", text: `message ${i} ${"x".repeat(300)}` }));
  assert.equal(splitDialogue(turns).length, 1);
  const parts = splitDialogue(turns, 20_000);
  assert.ok(parts.length > 1);
  assert.ok(parts.every((part) => part.length <= 20_000));
  assert.equal(parts.join("\n\n"), splitDialogue(turns)[0]);

  const huge = splitDialogue([{ role: "Person", text: "y".repeat(50_000) }], 20_000);
  assert.ok(huge.every((part) => part.length <= 20_000));
  assert.equal(huge.join(""), `Person: ${"y".repeat(50_000)}`);
});

test("extractDecisions reads a long session part by part and passes on what it found", async () => {
  const prompts = [];
  const replies = [["A"], ["A", "B"]];
  const extract = async (prompt) => {
    prompts.push(prompt);
    return JSON.stringify({ decisions: replies[prompts.length - 1].map((decision) => ({ decision })) });
  };
  const found = await extractDecisions(["first half", "second half"], {}, claude, extract);
  assert.deepEqual(found.map((d) => d.decision), ["A", "B"]);
  assert.match(prompts[0], /part 1 of 2/);
  assert.doesNotMatch(prompts[0], /<found>\n/);
  assert.match(prompts[1], /<found>\n\{"decisions":\[\{"decision":"A"/);
  assert.match(prompts[1], /second half/);
});

test("extractDecisions fails on a reply it can't read, so the session is retried", async () => {
  await assert.rejects(extractDecisions(["x"], {}, claude, async () => "Sorry, I can't do that."));
});

test("parseDecisions tolerates fences, keeps every decision and cleans fields", () => {
  const reply = "Here you go:\n```json\n" + JSON.stringify({
    decisions: [
      { decision: "Use a bottom sheet", options: [{ option: "Modal", outcome: "weird", reason: "blocks price" }, { option: "Bottom sheet", outcome: "chosen" }], why: "Keeps price visible" },
      { decision: "  " },
      { decision: "B" }, { decision: "C" }, { decision: "D" },
    ],
  }) + "\n```";
  const ds = parseDecisions(reply);
  assert.equal(ds.length, 4);
  assert.equal(ds[0].options[0].outcome, "rejected");
  assert.equal(ds[0].ai_suggested, "");
  assert.equal(parseDecisions("no json here"), null);
  assert.deepEqual(parseDecisions('{"decisions": []}'), []);
});

test("formatCapture writes a decision-typed note with a short title", () => {
  const { title, note } = formatCapture(
    { decision: "Use a bottom sheet for upgrades", options: [{ option: "Modal", outcome: "rejected", reason: "blocks price" }], why: "Price stays visible", ai_suggested: "A modal", person_chose: "A bottom sheet" },
    { agent: claude, sessionShort: "abcd1234", repo: "patchwork", date: "2026-11-23" },
  );
  assert.equal(title, "Use a bottom sheet for upgrades");
  assert.match(note, /^Decided: /);
  assert.match(note, /- Modal \(rejected: blocks price\)/);
  assert.match(note, /AI suggested: A modal\nI chose: A bottom sheet/);
  assert.match(note, /Source: Claude Code session abcd1234 in patchwork, 2026-11-23/);
  assert.equal(formatCapture({ decision: "x".repeat(120), options: [], why: "", ai_suggested: "", person_chose: "" }, { agent: claude, sessionShort: "", repo: "", date: "" }).title.length, 80);
});

test("parseDecisions drops what was only talk", () => {
  const ds = parseDecisions(JSON.stringify({
    decisions: [
      { decision: "Maybe drop the modal", confidence: 0.3 },
      { decision: "Guest checkout", confidence: 0.92 },
      { decision: "No confidence given" },
      { decision: "Out of range", confidence: 7 },
    ],
  }));
  assert.deepEqual(ds.map((d) => d.decision), ["Guest checkout", "No confidence given", "Out of range"]);
  assert.deepEqual(ds.map((d) => d.confidence), [0.92, null, 1]);
});

test("extractDecisions keeps the 10 most important decisions, most important first", async () => {
  const decisions = Array.from({ length: 12 }, (_, i) => ({ decision: `D${i + 1}`, importance: i + 1 }));
  const kept = await extractDecisions(["x"], {}, claude, async () => JSON.stringify({ decisions }));
  assert.deepEqual(kept.map((d) => d.decision), ["D12", "D11", "D10", "D9", "D8", "D7", "D6", "D5", "D4", "D3"]);
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "patch-ac-"));
  const transcript = join(dir, "s1.jsonl");
  writeFileSync(transcript, TRANSCRIPT);
  const env = {
    CLAUDE_PLUGIN_OPTION_PATCH_TOKEN: "patch_pat_test",
    CLAUDE_PLUGIN_OPTION_PROJECT_ID: "00000000-0000-0000-0000-000000000000",
    CLAUDE_PLUGIN_OPTION_MIN_USER_TURNS: "2",
    CLAUDE_PLUGIN_DATA: join(dir, "data"),
  };
  const stdinText = JSON.stringify({ session_id: "sess-1", transcript_path: transcript, cwd: "/x/patchwork" });
  return { env, stdinText };
}

const EXTRACT = async () => JSON.stringify({ decisions: [{ decision: "Use a bottom sheet", options: [], why: "Price stays visible" }] });

test("main posts each decision once per session", async () => {
  const { env, stdinText } = setup();
  const posted = [];
  const post = async (cfg, c) => posted.push({ cfg, c });
  const r1 = await main({ argv: [], env, stdinText, extract: EXTRACT, post });
  assert.equal(r1.saved, 1);
  assert.equal(posted[0].cfg.projectId, "00000000-0000-0000-0000-000000000000");
  assert.match(posted[0].c.note, /Source: Claude Code session sess-1 in patchwork/);
  const r2 = await main({ argv: [], env, stdinText, extract: EXTRACT, post });
  assert.equal(r2.skipped, "already processed");
  assert.equal(posted.length, 1);
});

test("main skips child runs, short sessions, missing config and disabled capture", async () => {
  const { env, stdinText } = setup();
  const never = async () => assert.fail("should not extract");
  assert.equal((await main({ env: { ...env, [CHILD_ENV_FLAG]: "1" }, stdinText, extract: never })).skipped, "child run");
  assert.equal((await main({ argv: [], env: { ...env, CLAUDE_PLUGIN_OPTION_MIN_USER_TURNS: "5" }, stdinText, extract: never })).skipped, "too short");
  assert.equal((await main({ argv: [], env: { ...env, CLAUDE_PLUGIN_OPTION_PATCH_TOKEN: "" }, stdinText, extract: never })).skipped, "not configured");
  assert.equal((await main({ argv: [], env: { ...env, CLAUDE_PLUGIN_OPTION_AUTO_CAPTURE: "false" }, stdinText, extract: never })).skipped, "auto_capture off");
});

test("main survives a failed extraction and a failed post", async () => {
  const { env, stdinText } = setup();
  const r = await main({ argv: [], env, stdinText, extract: async () => { throw new Error("boom"); } });
  assert.equal(r.error, "boom");
  const r2 = await main({ argv: [], env: { ...env, CLAUDE_PLUGIN_DATA: env.CLAUDE_PLUGIN_DATA + "2" }, stdinText, extract: EXTRACT, post: async () => { throw new Error("500"); } });
  assert.equal(r2.saved, 0);
  const posted = [];
  const r3 = await main({ argv: [], env: { ...env, CLAUDE_PLUGIN_DATA: env.CLAUDE_PLUGIN_DATA + "2" }, stdinText, extract: EXTRACT, post: async (_c, c) => posted.push(c) });
  assert.equal(r3.saved, 1, "a failed save is retried next time");
});

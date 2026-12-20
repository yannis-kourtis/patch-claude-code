# Patch for Claude Code

Saves the decisions you make in Claude Code to your Patch project, so you never have to reconstruct the why later.

- **Automatic:** when a session ends, Patch reads it in the background and saves the decisions it finds (the 10 most important, if there are more): what you decided, the options, why, what the AI suggested and what you chose. Talk that was never settled is dropped.
- **On demand:** say "save this to Patch" mid-session, or run `/patch:capture`.
- **Past sessions:** run `/patch:import` in a project folder to save the decisions from your last 20 sessions there.
- **Patch MCP tools** (`list_projects`, `create_capture`) are available in every session.

v0: everything is saved straight into the project as captures.

## Install

From a local clone of this repo, inside Claude Code:

```
/plugin marketplace add /path/to/patchwork-portfolio/integrations/claude-code
/plugin install patch@patch
```

Claude Code then asks for:

| Setting | What to enter |
| --- | --- |
| Patch access token | A `patch_pat_…` token from Patch: sidebar > Access tokens (app.getpatchapp.com/access-tokens) |
| Patch project id | The project decisions go to. Ask Claude "list my Patch projects" to find it |
| Save decisions when a session ends | On by default |
| Shortest session to read | Sessions with fewer of your messages are skipped (default 4) |

Change any of them later in `/config`.

## How auto-capture works

1. The `SessionEnd` hook starts `scripts/session-end.mjs` and returns at once, so closing a session is never slowed down.
2. The script reads the session transcript and keeps only what you and the agent said. Tool output, subagents and system text are dropped, and a very long session (over about 40,000 tokens) is read in parts, so nothing is missed. That uses more of your Claude usage, and the log says when it happens.
3. It runs `claude -p` with `prompts/extract-decisions.md` on your own Claude Code login. No extra API key is needed. The child run is flagged so it never triggers the hook again.
4. Each decision is posted to Patch's `create-capture` endpoint with your token. A session is never saved twice. If saving fails (for example, offline), it's retried the next time that session ends.

Logs: `~/.claude/plugins/data/patch-*/autocapture.log`.

## Import past sessions

`/patch:import` (or `node scripts/import-sessions.mjs`) reads the sessions Claude Code kept for the folder you're in, newest first. It finds the decisions in each (up to 10, the most important), the same way the end-of-session hook does, and saves each one as a capture in your Patch project. The note keeps the date of the session.

- Only the current folder, on purpose: other repos are often other clients. Use `--cwd <folder>` for another one.
- `--list` shows which sessions would be imported. `--limit <n>` imports more or fewer (default 20, max 100). `--dry-run` prints the decisions without saving.
- Skipped: short sessions, the session you're in, and sessions Patch already read (by the import or at the end of the session).
- Long sessions are read in parts. `--list` warns about them, with a rough token count, before anything is read.
- A session where nothing could be saved is retried the next time you run it.

## Try it without saving

```
node scripts/session-end.mjs --transcript ~/.claude/projects/<project>/<session>.jsonl --dry-run
```

This prints the decisions it would save. Set `PATCH_AUTOCAPTURE_MODEL` to try another model (default `sonnet`).

## Codex (draft, not tested yet)

The same plugin also has a Codex version. It's written from Codex's docs and hasn't run on a real Codex.

1. In Patch, open **Connect**, then Codex, and run the setup command. It sets `PATCH_TOKEN` and adds the Patch MCP server.
2. Set the project: add `export PATCH_PROJECT_ID="<project id>"` to your shell profile and open a new terminal.
3. Run `codex plugin marketplace add yannis-kourtis/patch-claude-code`, then install Patch from it.
4. Trust its hook in `/hooks`. Codex skips a plugin's hooks until you do.

To try it without saving: `node scripts/session-end.mjs --codex --dry-run --transcript ~/.codex/sessions/<yyyy>/<mm>/<dd>/rollout-….jsonl`

Logs and the list of sessions already read are in `~/.patch/codex`.

### How the code is split

- `scripts/core.mjs`: everything both agents share.
- `scripts/claude.mjs` and `scripts/codex.mjs`: how to read each agent's sessions and run it.
- `.claude-plugin/plugin.json` and `hooks/hooks.json` are for Claude Code, `plugin.json` and `hooks/codex.json` for Codex. Keep the versions the same (a test checks).

## Tests

```
node --test patch/scripts/*.test.mjs
```

## Known limits (v0)

- Capture type is still inferred from keywords in the note, so a decision whose note mentions a percentage is filed as a result. v1 sends an explicit type.
- There is no review step: every extracted decision lands in the project.
- Only Claude Code sessions are read. Other agents come later.

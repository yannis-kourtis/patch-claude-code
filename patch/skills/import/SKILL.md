---
name: import
description: Import decisions from the user's past sessions in this folder into their Patch project. Use when the user says "import my past sessions", "find decisions in my old sessions", "backfill Patch", or runs /patch:import.
---

# Import past sessions into Patch

Patch reads the user's past sessions in the current folder, finds the decisions in each, and saves the 10 most important, each as a capture in their Patch project. Short sessions, and sessions Patch already read, are skipped.

**In Codex**, the commands below are different. Run `node "<plugin folder>/scripts/import-sessions.mjs" --codex` with the same options; the plugin folder is two levels up from this file's folder. It has to run outside the sandbox, because it reads past sessions, runs `codex exec` and saves to Patch over the network, so ask for approval. The settings are the `PATCH_TOKEN` and `PATCH_PROJECT_ID` environment variables.

1. See what would be imported:

   ```
   CLAUDE_PLUGIN_OPTION_PROJECT_ID="${user_config.project_id}" node "${CLAUDE_PLUGIN_ROOT}/scripts/import-sessions.mjs" --list
   ```

   If the user asked for a number of sessions, add `--limit <n>` (default 20, max 100). If they want another folder, add `--cwd <folder>` and check that the project id is the right one for it.

2. If there is nothing to import, say so and stop. Otherwise tell the user in one line how many sessions it found and from which dates, and that up to 10 decisions from each are saved straight to their Patch project. If the output has a warning about long sessions, pass it on, with the token estimate. Ask once whether to go ahead.

3. On a yes, run it in the background with the same options:

   ```
   CLAUDE_PLUGIN_OPTION_PROJECT_ID="${user_config.project_id}" node "${CLAUDE_PLUGIN_ROOT}/scripts/import-sessions.mjs" --background
   ```

4. Tell the user in one line that the decisions will appear in their project over the next few minutes.

If the script says the token or project id is missing, tell the user to set them in the Patch plugin settings (`/plugin`, then Patch) and start a new session, so the token is stored. In Codex, point them to the plugin README.

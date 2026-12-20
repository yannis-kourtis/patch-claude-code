import { claude } from "./claude.mjs";
import { codex } from "./codex.mjs";

/** Which agent the plugin runs in: Codex's hook and skill pass --codex. */
export function agentFrom(argv) {
  return argv.includes("--codex") ? codex : claude;
}

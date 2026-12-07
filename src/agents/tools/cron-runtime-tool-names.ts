/**
 * Codex presents two OpenClaw tools under runtime-specific spellings. Map them
 * back to the canonical name that scheduled runs enforce.
 *
 * Design intent: this is a read-only matching fallback, never a grant source.
 * A mapped name still has to match an entry the creator turn actually captured,
 * so sending these spellings cannot widen cron authority. Only the two
 * documented spellings are folded; every other name passes through unchanged
 * to keep the existing fail-closed behavior for raw harness names.
 */
export function resolveCodexPresentedCronToolName(name: string): string {
  if (name === "exec_command") {
    return "exec";
  }
  if (name.startsWith("mcp__")) {
    const canonical = name.slice("mcp__".length);
    const separator = canonical.indexOf("__");
    // Accept mcp__<server>__<tool> only; both segments must be non-empty.
    if (separator > 0 && canonical.slice(separator + 2).length > 0) {
      return canonical;
    }
  }
  return name;
}

/**
 * Derive the Codex-presented spelling of a captured canonical MCP tool name.
 * Codex prefixes `mcp__` and replaces '-' with '_' in the server/tool fragments;
 * OpenClaw adds `mcp-`/`tool-` prefixes to digit-leading fragments when it
 * builds the canonical name. Matching is generated from the captured identity
 * only, so a raw request can never turn into an uncaptured grant.
 */
export function codexPresentedCronToolName(canonicalName: string): string | undefined {
  // A canonical name never begins with the Codex presentation prefix. If it
  // does, it is a literal server spelling; deriving a presentation would add a
  // second prefix and could match a request that was never captured.
  if (canonicalName.startsWith("mcp__")) {
    return undefined;
  }
  const separator = canonicalName.indexOf("__");
  if (separator <= 0 || canonicalName.length <= separator + 2) {
    return undefined;
  }
  const serverFragment = canonicalName.slice(0, separator);
  const toolFragment = canonicalName.slice(separator + 2);
  const server = /^mcp-\d/.test(serverFragment)
    ? serverFragment.slice("mcp-".length)
    : serverFragment;
  const tool = /^tool-\d/.test(toolFragment) ? toolFragment.slice("tool-".length) : toolFragment;
  if (server.length === 0 || tool.length === 0) {
    return undefined;
  }
  return `mcp__${server.replace(/-/g, "_")}__${tool.replace(/-/g, "_")}`;
}

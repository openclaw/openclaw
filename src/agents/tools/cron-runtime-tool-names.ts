/**
 * Codex presents two OpenClaw tools under runtime-specific spellings. Map them
 * back to the canonical name that scheduled runs enforce.
 *
 * Design intent: this is a read-only, one-way matching fallback, never a grant
 * source. A mapped name still has to match an entry the creator turn actually
 * captured, so sending these spellings cannot widen cron authority. Only the
 * two documented spellings are folded; every other name passes through
 * unchanged to keep the existing fail-closed behavior for raw harness names.
 *
 * A sanitized digit-leading MCP name (for example mcp__12306__2024_query) is
 * intentionally NOT reverse-derived from a canonical name. Canonical MCP names
 * are already sanitized and collision-suffixed (mcp-12306__tool-2024-query vs
 * mcp-12306-2__orders_query), so deriving a presentation from them is ambiguous
 * and can select the wrong server's capability. Real aliases must come from the
 * runtime's recorded final mapping; until that is available, such names fail
 * closed rather than risk selecting another server's grant.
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

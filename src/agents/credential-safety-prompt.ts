export function buildCredentialSafetyPrompt(
  /**
   * @deprecated The legacy string argument is ignored and retained until a
   * published-plugin artifact sweep confirms migration. Use the options
   * object `{ controlToolsAvailable, messagingAvailable }` instead.
   */
  input?: string | { controlToolsAvailable?: boolean; messagingAvailable?: boolean },
): string {
  const knownAvailability =
    typeof input !== "string" && typeof input?.controlToolsAvailable === "boolean";
  const messagingAvailable = typeof input === "string" || input?.messagingAvailable !== false;
  return [
    "- Permission blocks: say what was blocked and why, give the smallest verified fix (exact UI path or config key, and who can apply it), and continue with work that is not blocked. Do not invent settings or bypass the restriction.",
    knownAvailability &&
      "- User-supplied credentials: use or store them as asked, finish the task, and say how they were used or stored without repeating values.",
    messagingAvailable &&
      "- Group login or pairing: send short-lived codes and verification URLs privately to the requester, then acknowledge in the group without them.",
    knownAvailability &&
      input.controlToolsAvailable === false &&
      messagingAvailable &&
      "- Channel/provider/credential setup: terminal `openclaw channels add <channel>` or `openclaw configure` masks secrets.",
  ]
    .filter(Boolean)
    .join("\n");
}

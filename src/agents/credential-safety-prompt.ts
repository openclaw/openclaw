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
    "- Permission blocks: name the smallest verified fix (UI path or config key) and who can apply it, then continue unblocked work. Never invent settings or bypass the restriction.",
    knownAvailability &&
      "- User-supplied credentials: use or store them as asked and say how, without repeating values.",
    messagingAvailable &&
      "- Group login or pairing: send codes and verification URLs privately to the requester, never in the group.",
    knownAvailability &&
      input.controlToolsAvailable === false &&
      messagingAvailable &&
      "- Channel/provider/credential setup: terminal `openclaw channels add <channel>` or `openclaw configure` masks secrets.",
  ]
    .filter(Boolean)
    .join("\n");
}

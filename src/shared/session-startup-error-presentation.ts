const STARTUP_FAILURES = [
  {
    pattern: /^thread not loaded: \S+(?:$|\s*(?:\||: code=|\n))/u,
    diagnostic: "thread not loaded",
    category: "missingConversation",
    newConversation: true,
    title: "OpenClaw couldn't find the saved conversation data needed to continue.",
    recovery: "Start a new conversation and send your request again.",
  },
  {
    pattern:
      /^managed worktree allocation lease core:managed-worktrees:(?:create|mutation)\/\S+ (?:was lost|expired)(?:$|\s*(?:\(lease loss:|; retry the operation|\||: code=|\n))/u,
    diagnostic: "managed worktree allocation lease was lost",
    category: "workspaceSetup",
    newConversation: false,
    title: "Couldn't finish preparing the code workspace.",
    recovery: "Send your request again to retry workspace setup.",
  },
];

export function resolveSessionStartupErrorPresentation(error: string) {
  const normalized = error
    .trim()
    .replace(
      /^(?:(?:Error|CodexAppServerRpcError|OpenClawStateLeaseError):\s*|Your request couldn't be completed:\s*|This turn did not run:\s*)+/u,
      "",
    );
  for (const {
    pattern,
    title,
    recovery,
    category,
    diagnostic,
    newConversation,
  } of STARTUP_FAILURES) {
    const message = `${title} ${recovery}`;
    const channelMessage = newConversation
      ? `${title} Send /new to start a new conversation, then send your request again.`
      : message;
    if (normalized === message || normalized.startsWith(`${message}\n\n`)) {
      return {
        title,
        category,
        recovery,
        message,
        channelMessage,
        diagnostic,
        newConversation,
        display: error.trim(),
      };
    }
    if (normalized === diagnostic || pattern.test(normalized)) {
      return {
        title,
        category,
        recovery,
        message,
        channelMessage,
        diagnostic,
        newConversation,
        display: `${message}\n\n${error.trim()}`,
      };
    }
  }
  return undefined;
}

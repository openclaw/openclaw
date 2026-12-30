import { readMessageWorkContext } from "../../../../../src/chat/work-context.js";

export function visibleMessageContext(
  message: unknown,
  contextVisibility?: "references" | "hidden",
): ReturnType<typeof readMessageWorkContext> {
  if (contextVisibility === "hidden") {
    return undefined;
  }
  const context = readMessageWorkContext(message);
  if (!context || !contextVisibility) {
    return context;
  }
  const { page, title, detail, sessionKey, sessionId } = context.snapshot;
  if (!detail?.cardId?.trim() && !detail?.cardIds?.trim() && !detail?.questionId?.trim()) {
    return undefined;
  }
  return { snapshot: { page, detail, title: sessionKey || sessionId ? undefined : title } };
}

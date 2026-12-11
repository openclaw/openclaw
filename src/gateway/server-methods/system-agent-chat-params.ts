import { normalizeSystemAgentPluginReference } from "@openclaw/gateway-protocol/system-agent-context";
import { captureChatWorkContext, readChatWorkContext } from "../../chat/work-context.js";

const SYSTEM_AGENT_UI_CONTEXT_PAGE_PATTERN = /^[A-Za-z0-9/_-]{1,64}$/u;

export function sanitizeSystemAgentChatParams(params: unknown): unknown {
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    return params;
  }
  const record = params as Record<string, unknown>;
  const context = record.context;
  if (context === undefined) {
    return params;
  }
  const contextRecord =
    record.delegation === undefined &&
    context &&
    typeof context === "object" &&
    !Array.isArray(context)
      ? (context as Record<string, unknown>)
      : undefined;
  const page = typeof contextRecord?.page === "string" ? contextRecord.page.trim() : "";
  if (!contextRecord || !SYSTEM_AGENT_UI_CONTEXT_PAGE_PATTERN.test(page)) {
    const { context: _droppedContext, ...rest } = record;
    return rest;
  }
  const plugin = normalizeSystemAgentPluginReference(contextRecord.plugin);
  const work = readChatWorkContext(contextRecord.workContext);
  const workContext = work ? captureChatWorkContext(work) : undefined;
  return {
    ...record,
    context: {
      page,
      ...(plugin ? { plugin } : {}),
      ...(workContext?.page ? { workContext } : {}),
    },
  };
}

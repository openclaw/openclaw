import { createAdmittedRunOperatorAuthority as createTestOperatorAuthority } from "../../agents/admitted-run-context.js";
import type { SessionAcpMeta } from "../../config/sessions/types.js";
import type { SessionBindingBindInput } from "../../infra/outbound/session-binding.types.js";
import { createAcpTestSessionBinding as createSessionBinding } from "./test-fixtures/acp-runtime.js";
export function mainAgentAuthority() {
  return createTestOperatorAuthority({
    profileId: "restricted-acp-operator",
    assertCurrent: () => {},
    scopes: ["operator.admin"],
    rolePolicy: { sessionAccessCap: "write", sandboxRequired: false, agents: ["main"] },
  });
}

export const defaultAcpSessionKey = "agent:codex:acp:s1";
export const defaultThreadId = "thread-1";

export function createAcpMeta(overrides: Partial<SessionAcpMeta> = {}): SessionAcpMeta {
  return {
    backend: "acpx",
    agent: "codex",
    runtimeSessionName: "runtime-1",
    mode: "persistent",
    state: "idle",
    lastActivityAt: Date.now(),
    ...overrides,
  };
}

export function createBoundThreadSession(sessionKey: string = defaultAcpSessionKey) {
  return createSessionBinding({
    targetSessionKey: sessionKey,
    conversation: {
      channel: "discord",
      accountId: "default",
      conversationId: defaultThreadId,
      parentConversationId: "parent-1",
    },
  });
}

export function createAcpSessionEntry(options?: {
  sessionKey?: string;
  acp?: Partial<SessionAcpMeta>;
}) {
  const sessionKey = options?.sessionKey ?? defaultAcpSessionKey;
  return {
    sessionKey,
    storeSessionKey: sessionKey,
    entry: { sessionId: "sess-acp", updatedAt: Date.now(), label: "codex-main" },
    acp: createAcpMeta(options?.acp),
  };
}

export function createAcpThreadBinding(input: SessionBindingBindInput) {
  return createSessionBinding({
    targetSessionKey: input.targetSessionKey,
    conversation: {
      ...input.conversation,
      ...(input.placement === "child"
        ? {
            conversationId: "thread-created",
            parentConversationId: input.conversation.conversationId,
          }
        : {}),
    },
  });
}

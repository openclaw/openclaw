import { vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createChatRunState } from "./server-chat-state.js";
import type { ChatAbortSessionSnapshot } from "./server-methods/chat-aborted-partial.js";
import type { GatewayRequestContext } from "./server-methods/types.js";

export function forceKillTestContext(cfg: OpenClawConfig = {}): GatewayRequestContext {
  const context = {
    chatRunState: createChatRunState(),
    dedupe: new Map(),
    removeChatRun: vi.fn(() => undefined),
    agentRunSeq: new Map<string, number>(),
    getRuntimeConfig: () => cfg,
    broadcast: vi.fn(),
    nodeSendToSession: vi.fn(),
    logGateway: { info: vi.fn(), warn: vi.fn(), isEnabled: () => false },
  };
  // SAFETY: force-kill reads only the chat-abort fields above from the request context.
  return context as unknown as GatewayRequestContext;
}

export function admittedSessionSnapshot(params: {
  sessionKey: string;
  sessionId: string;
  storePath: string;
  agentId?: string;
  cfg?: OpenClawConfig;
}): ChatAbortSessionSnapshot {
  return {
    ok: true,
    value: {
      cfg: params.cfg ?? {},
      storePath: params.storePath,
      entry: { sessionId: params.sessionId, updatedAt: Date.now() },
      canonicalKey: params.sessionKey,
      agentId: params.agentId ?? "main",
    },
  };
}

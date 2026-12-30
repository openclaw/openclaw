import { onTestFinished, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createExecRequestOwner, withExecRequestTurn } from "../infra/exec-request-context.js";
import { captureSessionTarget } from "../sessions/session-controller.lifecycle.js";
import { createReplyOperation } from "../sessions/session-controller.operation.js";
import { createDeferredCore } from "../shared/deferred.js";
import { createChatRunState } from "./server-chat-state.js";
import * as sessionRead from "./server-methods/chat-aborted-partial.js";
import type { GatewayRequestContext } from "./server-methods/types.js";
import { forceKillSession } from "./session-force-kill.js";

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
}): sessionRead.ChatAbortSessionSnapshot {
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

export async function forceKillWithSnapshot(params: {
  context: GatewayRequestContext;
  sessionKey: string;
  snapshot: sessionRead.ChatAbortSessionSnapshot;
}) {
  const { context, sessionKey, snapshot } = params;
  using _ = vi
    .spyOn(sessionRead, "prepareChatAbortSessionSnapshot")
    .mockResolvedValueOnce(snapshot);
  return await forceKillSession({ context, sessionKey });
}

export function startForceKillTestTurn(sessionKey: string, sessionId: string, storePath: string) {
  const target = captureSessionTarget({
    storeScope: storePath,
    sessionKey,
    incarnation: sessionId,
    agentId: "main",
  });
  const operation = createReplyOperation({ sessionKey, sessionId, resetTriggered: false, target });
  onTestFinished(async () => {
    operation.complete();
    await operation.ownerSettlement;
  });
  return { operation, target };
}

export function startForceKillTestCommand(sessionKey: string, sessionId: string, runId?: string) {
  const identity = { sessionKey, sessionId, agentId: "main", runId };
  const owner = createExecRequestOwner(identity);
  const release = createDeferredCore();
  const turn = withExecRequestTurn({ identity, owners: [owner] }, () => release.promise);
  onTestFinished(async () => {
    release.resolve();
    await turn;
  });
  return owner;
}

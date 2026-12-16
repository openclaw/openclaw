import { OPENCLAW_AGENT_RUNTIME_ID } from "../../agents/agent-runtime-id.js";
import { isVisibleSpawnedSession } from "../../agents/subagents/spawn/subagent-capabilities.js";
import { resolveChannelResetConfig, resolveSessionResetType } from "../../config/sessions.js";
import {
  resolvePreparedSessionEntryResetFreshness,
  resolveSessionEntryResetFreshness,
} from "../../config/sessions/entry-freshness.js";
import type { SessionLifecycleTimestamps } from "../../config/sessions/lifecycle.types.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { hasGlobalHooks } from "../../plugins/hook-runner-global.js";
import {
  isSubagentSessionKey,
  isCronSessionKey,
  isIncognitoSessionKey,
} from "../../routing/session-key.js";
import { isAgentHarnessSessionKey } from "../../sessions/agent-harness-session-key.js";
import { isAcpSessionKey } from "../../sessions/session-key-utils.js";
import { sessionDeliveryChannel } from "../../utils/delivery-context.read.js";
import type { WorkerSessionPlacementRecord } from "../worker-environments/placement-record.js";
import type { WorkerSessionPlacementStore } from "../worker-environments/placement-store.js";
import { isAcpBridgeClient } from "./chat-origin-routing.js";
import type { ChatSendAdmissionParams } from "./chat-send-pre-admission.types.js";

export function requiresRuntimeApprovedChatInput(
  client: ChatSendAdmissionParams["client"],
): boolean {
  return hasGlobalHooks("before_agent_run") || isAcpBridgeClient(client);
}

export function isDirectChatSession(params: {
  goal?: boolean;
  entry?: SessionEntry;
  acpMeta: SessionEntry["acp"] | null;
  requestedSessionId?: string;
  sessionKey: string;
}): boolean {
  const entry = params.entry;
  return Boolean(
    entry?.sessionId &&
    params.sessionKey !== "global" &&
    (entry.abortedLastRun !== true || params.goal === true) &&
    entry.archivedAt === undefined &&
    entry.initializationPending !== true &&
    entry.pendingFinalDelivery === undefined &&
    entry.pluginOwnerId === undefined &&
    ((entry.spawnedBy === undefined && (entry.spawnDepth ?? 0) === 0) ||
      (params.goal === true && isVisibleSpawnedSession(params.sessionKey, { entry }))) &&
    entry.subagentRole === undefined &&
    params.acpMeta == null &&
    entry.cronRunContinuation === undefined &&
    !isSubagentSessionKey(params.sessionKey) &&
    !isCronSessionKey(params.sessionKey) &&
    !isAcpSessionKey(params.sessionKey) &&
    !isAgentHarnessSessionKey(params.sessionKey) &&
    (params.requestedSessionId === undefined || params.requestedSessionId === entry.sessionId),
  );
}

export function isLocalDirectChat(
  params: Parameters<typeof isDirectChatSession>[0] & {
    client: ChatSendAdmissionParams["client"];
    cfg: ChatSendAdmissionParams["session"]["cfg"];
    placement: WorkerSessionPlacementRecord | undefined;
  },
): boolean {
  return (
    !params.cfg.cloudWorkers?.requiredProfile &&
    !requiresRuntimeApprovedChatInput(params.client) &&
    (!params.placement || params.placement.state === "local") &&
    isDirectChatSession(params) &&
    (params.entry?.agentHarnessId === undefined ||
      params.entry.agentHarnessId === OPENCLAW_AGENT_RUNTIME_ID)
  );
}

export function isLocalChatInputAdmission(
  params: ChatSendAdmissionParams,
  current: {
    entry?: SessionEntry;
    canonicalKey: string;
    storePath: string;
    lifecycleTimestamps?: SessionLifecycleTimestamps;
  },
  initialEntry: SessionEntry | undefined,
  placement: WorkerSessionPlacementRecord | undefined,
  acpMeta: SessionEntry["acp"] | null,
): boolean {
  const { session, context } = params;
  const cfg = context.getRuntimeConfig();
  const entry = current.entry ?? initialEntry;
  if (
    !entry ||
    !isLocalDirectChat({
      cfg,
      client: params.client,
      entry,
      placement,
      acpMeta,
      sessionKey: current.canonicalKey,
      requestedSessionId: session.requestedSessionId,
    })
  ) {
    return false;
  }
  return initialEntry !== undefined || isChatSessionResetFresh(params, current, entry);
}

export function isChatSessionResetFresh(
  params: {
    session: Pick<ChatSendAdmissionParams["session"], "agentId">;
    context: Pick<ChatSendAdmissionParams["context"], "getRuntimeConfig">;
  },
  current: {
    entry?: SessionEntry;
    canonicalKey: string;
    storePath: string;
    lifecycleTimestamps?: SessionLifecycleTimestamps;
  },
  entry: SessionEntry,
): boolean {
  const { session, context } = params;
  const cfg = context.getRuntimeConfig();
  const freshnessScope = {
    agentId: session.agentId,
    now: Date.now(),
    resetOverride: resolveChannelResetConfig({
      sessionCfg: cfg.session,
      channel: sessionDeliveryChannel(current.entry),
    }),
    resetType: resolveSessionResetType({ sessionKey: current.canonicalKey }),
    sessionCfg: cfg.session,
    sessionKey: current.canonicalKey,
    storePath: current.storePath,
  };
  if (isIncognitoSessionKey(current.canonicalKey)) {
    return resolveSessionEntryResetFreshness(freshnessScope).state === "fresh";
  }
  if (!current.lifecycleTimestamps) {
    throw new Error("Chat session freshness was not prepared; retry.");
  }
  return (
    resolvePreparedSessionEntryResetFreshness(freshnessScope, entry, current.lifecycleTimestamps)
      .state === "fresh"
  );
}

export type PreparedChatPlacement = {
  sessionId: string;
  facts: Awaited<ReturnType<WorkerSessionPlacementStore["prepareSessionPlacement"]>>;
};

export async function withChatPlacement(
  service: NonNullable<ChatSendAdmissionParams["context"]["workerSessionPlacementService"]>,
  sessionId: string,
  consume: (prepared: PreparedChatPlacement) => Promise<void>,
): Promise<void> {
  if (!service.prepareSessionPlacement) {
    throw new Error("Worker placement admission reader is unavailable; retry.");
  }
  const facts = await service.prepareSessionPlacement(sessionId);
  try {
    await consume({ sessionId, facts });
  } finally {
    facts.release();
  }
}

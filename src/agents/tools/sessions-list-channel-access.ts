import pMap from "p-map";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  createSessionVisibilityDecisionChecker,
  type SessionCreatorReads,
} from "../../plugin-sdk/session-visibility-internal.js";
import type { AgentToAgentPolicy } from "../../plugin-sdk/session-visibility.js";
import { isIncognitoSessionKey } from "../../routing/session-key.js";
import type { AgentToolGatewayRequestCaller } from "./in-process-gateway.js";
import {
  resolveSessionToolTargetAgentId,
  runWithScopedSessionAccess,
} from "./scoped-session-access.js";
import {
  currentSessionChannelReadAccess,
  withCurrentSessionChannelReadAccess,
} from "./sessions-channel-read-result.js";
import {
  resolveDisplaySessionKey,
  resolveSessionToolAccess,
  resolveSessionToolChannelScope,
  type GatewaySessionListRow,
} from "./sessions-helpers.js";

export async function createSessionsListVisibleReference(params: {
  cfg: OpenClawConfig;
  visibility: "self" | "tree" | "channel" | "agent" | "all";
  requesterAgentId: string;
  requesterSessionKey: string;
  mainSessionKey?: string;
  sessionReadAgentOnly?: boolean;
  alias: string;
  mainKey: string;
  a2aPolicy: AgentToAgentPolicy;
  callGateway: AgentToolGatewayRequestCaller;
  creatorReads?: SessionCreatorReads;
}) {
  const requesterChannelScope = await resolveSessionToolChannelScope({
    visibility: params.visibility,
    sessionKey: params.requesterSessionKey,
    agentId: params.requesterAgentId,
    callGateway: params.callGateway,
  });
  const visibilityGuard = createSessionVisibilityDecisionChecker({
    requesterChannelScope,
    action: "list",
    defaultAgentId: params.requesterAgentId,
    requesterSessionKey: params.requesterSessionKey,
    mainSessionKey: params.mainSessionKey,
    sessionReadAgentOnly: params.sessionReadAgentOnly,
    visibility: params.visibility,
    a2aPolicy: params.a2aPolicy,
    creatorReads: params.creatorReads,
  });
  const visibleReference = (key: string, parentSessionKey?: string): string | undefined => {
    if (isIncognitoSessionKey(key)) {
      return undefined;
    }
    try {
      const agentId = resolveSessionToolTargetAgentId({
        cfg: params.cfg,
        targetSessionKey: key,
        requesterAgentId: params.requesterAgentId,
      });
      if (!visibilityGuard.check({ key, agentId, parentSessionKey }).allowed) {
        return undefined;
      }
      return resolveDisplaySessionKey({ key, alias: params.alias, mainKey: params.mainKey });
    } catch {
      return undefined;
    }
  };
  return { visibleReference, visibilityGuard };
}

type SessionCandidate = {
  entry: GatewaySessionListRow;
  agentId: string;
  offset: number;
};

type ChannelAccess = Extract<
  Awaited<ReturnType<typeof resolveSessionToolAccess>>,
  { allowed: true }
>;

export async function prepareSessionsListChannelAccess(params: {
  cfg: OpenClawConfig;
  visibility: "self" | "tree" | "channel" | "agent" | "all";
  sessions: SessionCandidate[];
  requesterAgentId: string;
  requesterSessionKey: string;
  mainSessionKey?: string;
  a2aPolicy: AgentToAgentPolicy;
  callGateway: AgentToolGatewayRequestCaller;
  allowArchivedMetadata: boolean;
  signal?: AbortSignal;
}) {
  const accessByEntry = new Map<GatewaySessionListRow, ChannelAccess>();
  const sessions =
    params.visibility === "channel"
      ? (
          await pMap(
            params.sessions,
            async (candidate) => {
              const access = await resolveSessionToolAccess({
                action: "history",
                displayAction: "list",
                requesterAgentId: params.requesterAgentId,
                requesterSessionKey: params.requesterSessionKey,
                mainSessionKey: params.mainSessionKey,
                targetAgentId: candidate.agentId,
                targetSessionKey: candidate.entry.key,
                requesterOwned: false,
                visibility: params.visibility,
                a2aPolicy: params.a2aPolicy,
                callGateway: params.callGateway,
              });
              if (!access.allowed) {
                return undefined;
              }
              accessByEntry.set(candidate.entry, access);
              return candidate;
            },
            { concurrency: 4, stopOnError: true },
          )
        ).filter((candidate): candidate is SessionCandidate => candidate !== undefined)
      : params.sessions;

  const revalidateCurrent = async (entry: GatewaySessionListRow, agentId: string) =>
    !accessByEntry.has(entry) ||
    (await withCurrentSessionChannelReadAccess(
      {
        requesterAgentId: params.requesterAgentId,
        requesterSessionKey: params.requesterSessionKey,
        a2aPolicy: params.a2aPolicy,
        allowArchivedMetadata: params.allowArchivedMetadata,
        targets: [{ key: entry.key, agentId, expectedSessionId: entry.sessionId }],
      },
      ([visible]) => visible === true,
    ));

  return {
    sessions,
    requesterSessionIdFor: (entry: GatewaySessionListRow) =>
      accessByEntry.get(entry)?.admittedRequesterSessionId,
    runWithCurrentAccess: async <T>(
      entry: GatewaySessionListRow,
      agentId: string,
      run: () => Promise<T>,
    ): Promise<T | undefined> => {
      const access = accessByEntry.get(entry);
      try {
        return access
          ? await runWithScopedSessionAccess({
              cfg: params.cfg,
              agentId,
              expectedSessionId: access.expectedSessionId,
              revalidateCurrent: access.revalidateCurrent,
              admissionIdentities: access.admissionIdentities,
              ...(params.signal ? { signal: params.signal } : {}),
              targetSessionKey: entry.key,
              run,
            })
          : await run();
      } catch (error) {
        // Omit withdrawn rows only after the current owner verifies withdrawal.
        // A transcript or RPC failure must not turn a real inventory into an empty one.
        if (await revalidateCurrent(entry, agentId)) {
          throw error;
        }
        return undefined;
      }
    },
  };
}

/** Apply channel and existing row-owner checks in the same synchronous publication. */
export async function finalizeSessionsListChannelRead<T>(params: {
  sessions: readonly SessionCandidate[];
  visibility: "self" | "tree" | "channel" | "agent" | "all";
  requesterAgentId: string;
  requesterSessionKey: string;
  a2aPolicy: AgentToAgentPolicy;
  allowArchivedMetadata: boolean;
  requireSessionReadOwner: boolean;
  requesterSessionIdFor: (entry: GatewaySessionListRow) => string | undefined;
  hasEnrichment: boolean;
  finalize: (visible: readonly boolean[]) => T;
}): Promise<T> {
  const channelRead = {
    requesterAgentId: params.requesterAgentId,
    requesterSessionKey: params.requesterSessionKey,
    a2aPolicy: params.a2aPolicy,
    channelAccess: "admitted" as const,
    allowArchivedMetadata: params.allowArchivedMetadata,
    targets: params.sessions.map(({ entry, agentId: sessionAgentId }) => ({
      key: entry.key,
      agentId: sessionAgentId,
      expectedSessionId: entry.sessionId,
      expectedRequesterSessionId: params.requesterSessionIdFor(entry),
    })),
  };
  if (!params.requireSessionReadOwner && !params.hasEnrichment) {
    return params.finalize(
      params.visibility === "channel"
        ? currentSessionChannelReadAccess(channelRead)
        : params.sessions.map(() => true),
    );
  }
  const { withCurrentSessionListRows } = await import("../../gateway/session-list-read-result.js");
  return withCurrentSessionListRows(
    params.sessions.map(({ entry }) => entry),
    (ownerVisible, read) => {
      if (params.visibility !== "channel") {
        return params.finalize(ownerVisible);
      }
      const currentVisible = currentSessionChannelReadAccess(channelRead, read);
      return params.finalize(
        ownerVisible.map((visible, index) => visible && currentVisible[index] === true),
      );
    },
    params.requireSessionReadOwner,
    params.visibility === "channel"
      ? [{ key: params.requesterSessionKey, agentId: params.requesterAgentId }]
      : [],
  );
}

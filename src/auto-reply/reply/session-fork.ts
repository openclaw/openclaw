import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import {
  forkSessionFromParentTranscript,
  resolveSessionParentForkDecision,
  type ForkSessionEntryFromParentTargetParams,
  type ForkSessionEntryFromParentTargetResult,
  type SessionParentForkDecision,
} from "../../config/sessions/session-accessor.js";
import {
  forkSessionEntryFromParentTargetWithPatch,
  prepareSessionForkTranscript,
} from "../../config/sessions/session-accessor.sqlite-parent-session.js";
import type { SessionEntryWithForkRequesterInput } from "../../config/sessions/session-entry-lineage.js";
import { decideParentForkFromTail } from "../../config/sessions/session-parent-fork.js";
import type { ParentForkEntryPatch } from "../../config/sessions/session-parent-fork.types.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  assertModelSelectionUnlocked,
  MODEL_SELECTION_LOCKED_PARENT_FORK_MESSAGE,
} from "../../sessions/model-overrides.js";

export { MODEL_SELECTION_LOCKED_PARENT_FORK_MESSAGE } from "../../sessions/model-overrides.js";

type ParentForkDecisionParams = {
  parentSessionKey?: string;
  parentEntry: SessionEntry;
  agentId?: string;
  config?: OpenClawConfig;
  storePath?: string;
};

type ForkSessionFromParentParams = ParentForkDecisionParams & {
  parentSessionKey: string;
  agentId: string;
  commitGuard?: () => void;
  sessionKey: string;
  targetSessionId?: string;
  forkFrom?: "last-completed";

  targetStorePath?: string;
};

type ForkSessionEntryFromParentParams = Omit<ForkSessionFromParentParams, "parentEntry"> &
  Pick<ForkSessionEntryFromParentTargetParams, "fallbackEntry"> & {
    entryPatch?: ParentForkEntryPatch & {
      forked?: Pick<SessionEntryWithForkRequesterInput, "forkRequesterUserEntryId">;
    };
    parentStoreKeys?: readonly string[];
    sessionStoreKeys?: readonly string[];
    signal?: AbortSignal;
  };

function resolveParentForkStorePath(
  params: Pick<ParentForkDecisionParams, "agentId" | "config" | "storePath">,
): string {
  return (
    params.storePath ??
    resolveSessionStorePathCore(params.config?.session?.store, { agentId: params.agentId })
  );
}

function usesOnlyModelContext(config: OpenClawConfig | undefined): boolean {
  return (config?.plugins?.slots?.contextEngine ?? "legacy") === "legacy";
}

export async function resolveParentForkDecision(
  params: ParentForkDecisionParams,
): Promise<SessionParentForkDecision> {
  assertModelSelectionUnlocked(params.parentEntry, MODEL_SELECTION_LOCKED_PARENT_FORK_MESSAGE);
  const planned = structuredClone({
    parentEntry: params.parentEntry,
    parentSessionKey: params.parentSessionKey,
    storePath: resolveParentForkStorePath(params),
  });
  return (
    (await decideParentForkFromTail({
      ...planned,
      fromContext: usesOnlyModelContext(params.config),
    })) ?? resolveSessionParentForkDecision(planned)
  );
}

function resolveParentForkParams(params: ForkSessionFromParentParams) {
  assertModelSelectionUnlocked(params.parentEntry, MODEL_SELECTION_LOCKED_PARENT_FORK_MESSAGE);
  return {
    agentId: params.agentId,
    ...(params.commitGuard ? { commitGuard: params.commitGuard } : {}),
    parentEntry: params.parentEntry,
    parentSessionKey: params.parentSessionKey,
    sessionKey: params.sessionKey,
    targetSessionId: params.targetSessionId,
    storePath: resolveParentForkStorePath(params),
    ...(params.forkFrom ? { forkFrom: params.forkFrom } : {}),
    ...(params.targetStorePath ? { targetStorePath: params.targetStorePath } : {}),
  };
}

export async function forkSessionFromParent(
  params: ForkSessionFromParentParams,
): Promise<{ sessionId: string; sessionFile: string } | null> {
  const fork = await forkSessionFromParentTranscript({
    ...resolveParentForkParams(params),
    contextOnly: usesOnlyModelContext(params.config),
  });
  return fork.status === "created" ? fork.transcript : null;
}

export type SessionForkAdmission =
  | { enforceTokenLimit: false }
  | { enforceTokenLimit: true; maxTokens?: number };

export async function prepareSessionForkFromParent(
  params: ForkSessionFromParentParams &
    SessionForkAdmission & { contextOnly?: boolean; failWhileRebuilding?: boolean },
) {
  const { commitGuard, ...source } = resolveParentForkParams(params);
  const decision = params.enforceTokenLimit
    ? await decideParentForkFromTail({
        ...source,
        maxTokens: params.maxTokens,
        checkSelectedHistory: params.contextOnly,
      })
    : undefined;
  commitGuard?.();
  if (decision?.status === "skip") {
    return { status: "too-large" as const, decision };
  }
  return await prepareSessionForkTranscript({
    ...source,
    commitGuard,
    contextOnly: params.contextOnly,
    failWhileRebuilding: params.failWhileRebuilding,
    enforceTokenLimit: params.enforceTokenLimit,
    ...(params.enforceTokenLimit ? { maxTokens: params.maxTokens } : {}),
  });
}

function normalizeForkTarget(
  canonicalKey: string,
  storeKeys?: readonly string[],
): {
  canonicalKey: string;
  storeKeys: string[];
} {
  return {
    canonicalKey,
    storeKeys: [
      ...new Set([canonicalKey, ...(storeKeys ?? [])].map((key) => key.trim()).filter(Boolean)),
    ],
  };
}

export async function forkSessionEntryFromParent(
  params: ForkSessionEntryFromParentParams,
): Promise<ForkSessionEntryFromParentTargetResult> {
  const storePath = resolveParentForkStorePath(params);
  return await forkSessionEntryFromParentTargetWithPatch(
    {
      agentId: params.agentId,
      commitGuard: params.commitGuard,
      contextOnly: usesOnlyModelContext(params.config),
      fallbackEntry: params.fallbackEntry,
      parentTarget: normalizeForkTarget(params.parentSessionKey, params.parentStoreKeys),
      sessionTarget: normalizeForkTarget(params.sessionKey, params.sessionStoreKeys),
      signal: params.signal,
      storePath,
    },
    params.entryPatch,
  );
}

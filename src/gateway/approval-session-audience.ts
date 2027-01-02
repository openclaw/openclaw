import { resolveDefaultAgentId } from "../agents/agent-scope.js";
import {
  buildLatestSubagentSessionListReadIndex,
  getLatestLiveSubagentRunByChildSessionKey,
} from "../agents/subagents/registry/subagent-registry-read.js";
import {
  getSubagentSessionListReadSnapshotIdentity,
  prepareOptionalSubagentSessionListReadCache,
} from "../agents/subagents/registry/subagent-registry-state.js";
import { getRuntimeConfig } from "../config/io.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { readHandoverSupervisor } from "../config/sessions/session-entry-lineage.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import { captureSessionEntryMetadataRead } from "../config/sessions/session-entry-source-authority.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { normalizeAgentId, parseAgentSessionKey } from "../routing/session-key.js";
import { getAsyncWorkSignal } from "../shared/async-work-scope.js";
import { isIncognitoSessionKey } from "../shared/incognito-session-key.js";
import { OPERATOR_APPROVAL_MAX_AUDIENCE_SESSION_KEYS } from "./operator-approval-store.js";
import { resolveSessionStoreAgentId, resolveSessionStoreKey } from "./session-store-key.js";

async function resolveApprovalSessionAudience(
  cfg: OpenClawConfig,
  persisted: boolean,
  source: string,
  sourceAgentId?: string | null,
  sourceMemory?: ReturnType<typeof captureSessionEntryMetadataRead>,
): Promise<string[]> {
  const canonicalize = (sessionKey: string | null | undefined, relativeToSessionKey?: string) => {
    const raw = sessionKey?.trim();
    if (!raw) {
      return null;
    }
    if (!relativeToSessionKey) {
      return canonicalizeApprovalSourceStreamKey(cfg, raw, sourceAgentId).trim() || null;
    }
    const relativeAgentId = resolveSessionStoreAgentId(cfg, relativeToSessionKey);
    const canonical = resolveSessionStoreKey({
      cfg,
      sessionKey: raw,
      storeAgentId: relativeAgentId,
    });
    return (
      (canonical ? resolveApprovalSourceStreamKey(canonical, relativeAgentId) : canonical).trim() ||
      null
    );
  };
  const sourceSessionKey = canonicalize(source);
  if (!sourceSessionKey) {
    return [];
  }
  const queued = new Set<string>([sourceSessionKey]);
  const pending = [sourceSessionKey];
  const enqueue = (sessionKey: string | null) => {
    if (
      !sessionKey ||
      queued.has(sessionKey) ||
      pending.length >= OPERATOR_APPROVAL_MAX_AUDIENCE_SESSION_KEYS
    ) {
      return;
    }
    queued.add(sessionKey);
    pending.push(sessionKey);
  };
  for (const sessionKey of pending) {
    const subagentLineage = persisted
      ? buildLatestSubagentSessionListReadIndex([sessionKey]).getLatestSubagentRun(sessionKey)
      : getLatestLiveSubagentRunByChildSessionKey(sessionKey);
    const registryParents = (
      canonicalize(subagentLineage?.controllerSessionKey, sessionKey) === sessionKey
        ? []
        : [subagentLineage?.controllerSessionKey, subagentLineage?.requesterSessionKey]
    )
      .map((parent) => canonicalize(parent, sessionKey))
      .filter((candidate): candidate is string => Boolean(candidate));
    for (const parentSessionKey of registryParents) {
      enqueue(parentSessionKey);
    }
    const parsed = parseAgentSessionKey(sessionKey);
    const target =
      parsed?.rest.toLowerCase() === "global"
        ? { agentId: normalizeAgentId(parsed.agentId), sessionKey: "global" }
        : { agentId: resolveSessionStoreAgentId(cfg, sessionKey), sessionKey };
    const memory = isIncognitoSessionKey(sessionKey)
      ? sessionKey === sourceSessionKey
        ? sourceMemory
        : captureSessionEntryMetadataRead(target, () => getAsyncWorkSignal()?.throwIfAborted())
      : undefined;
    const storedLineage = memory
      ? memory.readCurrent()
      : await readSessionEntryReadOnlyInWorker({
          ...target,
          storePath: resolveSessionStorePathCore(cfg.session?.store, { agentId: target.agentId }),
          clone: false,
          hydrateSkillPromptRefs: false,
        }).catch((error: unknown) => {
          if (registryParents.length === 0) {
            throw error;
          }
          return undefined;
        });
    enqueue(canonicalize(readHandoverSupervisor(storedLineage), sessionKey));
    if (registryParents.length > 0) {
      continue;
    }
    const parentSessionKey = storedLineage?.parentSessionKey?.trim()
      ? storedLineage.parentSessionKey
      : storedLineage?.spawnedBy;
    enqueue(canonicalize(parentSessionKey, sessionKey));
  }
  return pending;
}

function canonicalizeApprovalSourceStreamKey(
  cfg: OpenClawConfig,
  sessionKey: string,
  sourceAgentId?: string | null,
): string {
  const ownerAgentId = normalizeAgentId(sourceAgentId ?? resolveDefaultAgentId(cfg));
  const lowered = sessionKey.trim().toLowerCase();
  const scoped =
    parseAgentSessionKey(sessionKey) || lowered === "global" || lowered === "unknown"
      ? sessionKey
      : `agent:${ownerAgentId}:${sessionKey}`;
  const canonical = resolveSessionStoreKey({ cfg, sessionKey: scoped });
  return resolveApprovalSourceStreamKey(canonical, ownerAgentId);
}

export async function resolveApprovalSessionAudienceWithFallback(
  sourceSessionKey: string,
  sourceAgentId?: string | null,
): Promise<string[]> {
  const memory = captureSessionEntryMetadataRead(
    {
      sessionKey: sourceSessionKey,
      ...(sourceAgentId ? { agentId: sourceAgentId } : {}),
    },
    () => getAsyncWorkSignal()?.throwIfAborted(),
  );
  const initial = memory?.readCurrent();
  let persisted: boolean;
  do {
    persisted = await prepareOptionalSubagentSessionListReadCache();
    getAsyncWorkSignal()?.throwIfAborted();
  } while (persisted && !getSubagentSessionListReadSnapshotIdentity());
  if (memory) {
    const current = memory.readCurrent();
    if (
      current?.sessionId !== initial?.sessionId ||
      current?.lifecycleRevision !== initial?.lifecycleRevision
    ) {
      throw new Error("Approval source session changed during preparation");
    }
  }
  try {
    return await resolveApprovalSessionAudience(
      getRuntimeConfig(),
      persisted,
      sourceSessionKey,
      sourceAgentId,
      memory,
    );
  } catch {
    return [resolveApprovalFallbackAudienceSessionKey(sourceSessionKey, sourceAgentId)];
  }
}

function resolveApprovalFallbackAudienceSessionKey(
  sourceSessionKey: string,
  sourceAgentId?: string | null,
): string {
  try {
    return canonicalizeApprovalSourceStreamKey(getRuntimeConfig(), sourceSessionKey, sourceAgentId);
  } catch {
    return resolveApprovalSourceStreamKey(sourceSessionKey, sourceAgentId);
  }
}

export function resolveApprovalSourceStreamKey(
  sourceSessionKey: string,
  sourceAgentId?: string | null,
): string {
  const normalizedSessionKey = sourceSessionKey.trim();
  const lowered = normalizedSessionKey.toLowerCase();
  if (!sourceAgentId || lowered === "unknown" || parseAgentSessionKey(normalizedSessionKey)) {
    return normalizedSessionKey;
  }
  const agentId = normalizeAgentId(sourceAgentId);
  return lowered === "global"
    ? `agent:${agentId}:global`
    : `agent:${agentId}:${normalizedSessionKey}`;
}

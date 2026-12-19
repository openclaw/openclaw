import crypto from "node:crypto";
import { clearAllCliSessions } from "../../agents/cli-session.js";
import { getSubagentDepthFromEntryLookup } from "../../agents/subagents/spawn/subagent-depth-policy.js";
import { getSubagentDepthFromSessionStoreInWorker } from "../../agents/subagents/spawn/subagent-depth.js";
import { resolveSessionAuthProfileOverrideSource } from "../../config/sessions/auth-profile-override-provenance.js";
import { hasProviderOwnedSession } from "../../config/sessions/entry-freshness.js";
import { isInternalSessionEffectsKey } from "../../config/sessions/internal-session-key.js";
import {
  type resolveSessionLifecycleTimestamps,
  resolveSessionWorkStartError,
} from "../../config/sessions/lifecycle.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import {
  evaluateSessionFreshness,
  resolveSessionResetPolicy,
  type SessionFreshness,
} from "../../config/sessions/reset-policy.js";
import { readSessionEntriesFromStoreInWorker } from "../../config/sessions/session-accessor.js";
import {
  preserveSessionInheritedToolPolicy,
  preserveSqliteSameKeySessionRolloverLineage,
} from "../../config/sessions/session-entry-lineage.js";
import { preserveCreationStamp } from "../../config/sessions/session-entry-provenance.js";
import { readSessionEntryInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";
import { resolveCarriedCronModelSelection } from "./session-carried-model.js";

const FRESH_CRON_CARRIED_PREFERENCE_FIELDS = [
  "chatType",
  "thinkingLevel",
  "fastMode",
  "verboseLevel",
  "traceLevel",
  "reasoningLevel",
  "ttsAuto",
  "responseUsage",
  "pinnedAt",
  "sidebarRoot",
  "label",
  "displayName",
  "category",
  "icon",
  "color",
  "boardFace",
  "boardPresentation",
] as const satisfies readonly (keyof SessionEntry)[];

const AMBIENT_SESSION_CONTEXT_FIELDS = [
  "spawnedBy",
  "spawnDepth",
  "subagentRole",
  "subagentControlScope",
  "permissionMode",
  "sandboxMode",
  "sessionRoot",
  "spawnedWorkspaceDir",
  "spawnedCwd",
  "worktree",
  "projectId",
  "repositoryWorkspaceId",
  "elevatedLevel",
  "groupActivation",
  "groupActivationNeedsSystemIntro",
  "sendPolicy",
  "queueMode",
  "queueDebounceMs",
  "queueCap",
  "queueDrop",
  "groupId",
  "subject",
  "groupChannel",
  "space",
  "acp",
] as const satisfies readonly (keyof SessionEntry)[];

function copySessionFields<K extends keyof SessionEntry>(
  target: Partial<Pick<SessionEntry, K>>,
  entry: Pick<SessionEntry, K>,
  fields: readonly K[],
): void {
  for (const field of fields) {
    if (entry[field] !== undefined) {
      target[field] = globalThis.structuredClone(entry[field]);
    }
  }
}

function preserveUserAuthOverride(target: Partial<SessionEntry>, entry: SessionEntry): void {
  const source = resolveSessionAuthProfileOverrideSource(entry);
  if (source === "user" || source === "user-link") {
    if (entry.authProfileOverride !== undefined) {
      target.authProfileOverride = entry.authProfileOverride;
    }
    target.authProfileOverrideSource = source;
    if (entry.authProfileOverrideCompactionCount !== undefined) {
      target.authProfileOverrideCompactionCount = entry.authProfileOverrideCompactionCount;
    }
  }
}

function sanitizeFreshCronSessionEntry(
  entry: SessionEntry,
  options: { preserveAmbientContext: boolean },
): Partial<SessionEntry> {
  const next: Partial<SessionEntry> = {};

  copySessionFields(next, entry, FRESH_CRON_CARRIED_PREFERENCE_FIELDS);
  if (entry.skillLibrarySelections) {
    next.skillLibrarySelections = entry.skillLibrarySelections.map((selection) => ({
      ...selection,
    }));
  }
  if (options.preserveAmbientContext) {
    copySessionFields(next, entry, AMBIENT_SESSION_CONTEXT_FIELDS);
    Object.assign(next, preserveSessionInheritedToolPolicy(entry));
  }
  Object.assign(next, resolveCarriedCronModelSelection(entry));
  preserveUserAuthOverride(next, entry);

  return next;
}

export function loadCronSessionEntryLatest(
  storePath: string,
  sessionKey: string,
): Promise<SessionEntry | undefined> {
  return readSessionEntryInWorker({ sessionKey, storePath, readConsistency: "latest" });
}

type CronSessionParams = {
  cfg: OpenClawConfig;
  sessionKey: string;
  sourceSessionKey?: string;
  permissionSourceSessionKey?: string;
  depthSourceSessionKey?: string;
  creatorSpawnDepth?: number;
  skillLibrarySelections?: SessionEntry["skillLibrarySelections"];
  nowMs: number;
  agentId: string;
  forceNew?: boolean;
  exactRunSession?: boolean;
  hookExternalContentSource?: SessionEntry["hookExternalContentSource"];
};

export async function prepareCronSession(params: CronSessionParams) {
  const storePath = resolveSessionStorePathCore(params.cfg.session?.store, {
    agentId: params.agentId,
  });
  const sourceSessionKey = params.sourceSessionKey?.trim();
  const permissionSourceSessionKey = params.permissionSourceSessionKey?.trim();
  const depthSourceSessionKey = params.depthSourceSessionKey?.trim();
  const permissionAgent = parseAgentSessionKey(permissionSourceSessionKey)?.agentId;
  const foreignPermission =
    permissionSourceSessionKey && permissionAgent && permissionAgent !== params.agentId
      ? { agentId: permissionAgent, sessionKey: permissionSourceSessionKey }
      : undefined;
  const depthSourceAgent = parseAgentSessionKey(depthSourceSessionKey)?.agentId;
  const prepared = await readSessionEntriesFromStoreInWorker({
    agentId: params.agentId,
    storePath,
    sessionKeys: [
      ...new Set([
        params.sessionKey,
        ...(sourceSessionKey ? [sourceSessionKey] : []),
        ...(permissionSourceSessionKey ? [permissionSourceSessionKey] : []),
      ]),
    ].filter((key) => !isInternalSessionEffectsKey(key) && key !== foreignPermission?.sessionKey),
    lifecycleSessionKey: params.forceNew ? undefined : sourceSessionKey || params.sessionKey,
  });
  const foreignPermissionMode = foreignPermission
    ? (
        await readSessionEntryInWorker({
          ...foreignPermission,
          storePath: resolveSessionStorePathCore(params.cfg.session?.store, foreignPermission),
          projection: "list",
          readConsistency: "latest",
        })
      )?.permissionMode
    : undefined;
  const creatorSpawnDepth =
    params.forceNew && depthSourceSessionKey
      ? await getSubagentDepthFromSessionStoreInWorker(depthSourceSessionKey, {
          cfg: params.cfg,
          agentId: depthSourceAgent ?? params.agentId,
        })
      : undefined;
  return resolveCronSession({
    ...params,
    foreignPermissionMode,
    creatorSpawnDepth,
    store: Object.fromEntries(prepared.entries.map(({ sessionKey, entry }) => [sessionKey, entry])),
    lifecycleTimestamps: prepared.lifecycleTimestamps,
    storePath,
  });
}

export function resolveCronSession(
  params: CronSessionParams & {
    store: Record<string, SessionEntry>;
    foreignPermissionMode?: SessionEntry["permissionMode"];
    lifecycleTimestamps: ReturnType<typeof resolveSessionLifecycleTimestamps>;
    storePath?: string;
  },
) {
  const sessionCfg = params.cfg.session;
  const storePath =
    params.storePath ??
    resolveSessionStorePathCore(sessionCfg?.store, {
      agentId: params.agentId,
    });
  const store = params.store;
  const sourceSessionKey = params.sourceSessionKey?.trim();
  const permissionSourceSessionKey = params.permissionSourceSessionKey?.trim();
  const depthSourceSessionKey = params.depthSourceSessionKey?.trim();
  const creatorDepth =
    params.creatorSpawnDepth !== undefined
      ? params.creatorSpawnDepth
      : params.forceNew && depthSourceSessionKey
        ? getSubagentDepthFromEntryLookup(depthSourceSessionKey, (key) => store[key])
        : undefined;
  const sourceSessionDiffers = Boolean(sourceSessionKey && sourceSessionKey !== params.sessionKey);
  const targetEntry = store[params.sessionKey];
  const entry = store[sourceSessionKey || params.sessionKey];
  const sessionWorkStartError = resolveSessionWorkStartError(params.sessionKey, targetEntry);
  if (sessionWorkStartError) {
    throw new Error(sessionWorkStartError);
  }

  let sessionId: string;
  let isNewSession: boolean;
  let systemSent: boolean;
  let resetBoundaryPending: { reason: "cron-stale"; sessionFile: string } | undefined;

  if (!params.forceNew && entry?.sessionId) {
    const resetPolicy = resolveSessionResetPolicy({
      sessionCfg,
      resetType: "direct",
    });
    const skipImplicitExpiry = resetPolicy.configured !== true && hasProviderOwnedSession(entry);
    const freshness = skipImplicitExpiry
      ? ({ fresh: true } satisfies SessionFreshness)
      : evaluateSessionFreshness({
          updatedAt: entry.updatedAt,
          ...params.lifecycleTimestamps,
          now: params.nowMs,
          policy: resetPolicy,
        });

    if (freshness.fresh) {
      sessionId = entry.sessionId;
      isNewSession = false;
      systemSent = entry.systemSent ?? false;
    } else {
      sessionId = sourceSessionDiffers ? crypto.randomUUID() : entry.sessionId;
      isNewSession = true;
      systemSent = false;
      if (!sourceSessionDiffers) {
        resetBoundaryPending = { reason: "cron-stale", sessionFile: params.sessionKey };
      }
    }
  } else {
    sessionId = crypto.randomUUID();
    isNewSession = true;
    systemSent = false;
  }

  const previousSessionId =
    isNewSession && !sourceSessionDiffers && !resetBoundaryPending ? entry?.sessionId : undefined;

  const baseEntry = entry
    ? isNewSession
      ? sanitizeFreshCronSessionEntry(entry, { preserveAmbientContext: !params.forceNew })
      : entry
    : undefined;

  const reusedLifecycleRevision =
    !isNewSession && !sourceSessionDiffers && !params.exactRunSession
      ? entry?.lifecycleRevision
      : undefined;
  const lifecycleRevision = reusedLifecycleRevision ?? crypto.randomUUID();
  const permissionSourceEntry = permissionSourceSessionKey
    ? store[permissionSourceSessionKey]
    : undefined;
  const sessionEntry: SessionEntry = {
    ...baseEntry,
    communication: structuredClone(targetEntry?.communication),
    skillLibrarySelections: structuredClone(
      targetEntry?.skillLibrarySelections ??
        params.skillLibrarySelections ??
        baseEntry?.skillLibrarySelections,
    ),
    sessionId,
    lifecycleRevision,
    updatedAt: targetEntry?.updatedAt ?? params.nowMs,
    sessionStartedAt: isNewSession
      ? params.nowMs
      : (baseEntry?.sessionStartedAt ?? params.lifecycleTimestamps.sessionStartedAt),
    lastInteractionAt: isNewSession ? params.nowMs : baseEntry?.lastInteractionAt,
    ...(params.hookExternalContentSource
      ? { hookExternalContentSource: params.hookExternalContentSource }
      : {}),
    systemSent,
  };
  if (params.forceNew && creatorDepth !== undefined && creatorDepth > 0) {
    sessionEntry.spawnDepth = creatorDepth;
  }
  if ((params.foreignPermissionMode ?? permissionSourceEntry?.permissionMode) === "read-only") {
    sessionEntry.permissionMode = "read-only";
  }
  if (resetBoundaryPending) {
    clearAllCliSessions(sessionEntry);
    sessionEntry.agentHarnessId = undefined;
    sessionEntry.compactionCount = 0;
  }
  if (sourceSessionDiffers) {
    delete sessionEntry.usageFamilyKey;
    delete sessionEntry.usageFamilySessionIds;
  }
  if (targetEntry) {
    copySessionFields(sessionEntry, targetEntry, ["usageFamilyKey", "usageFamilySessionIds"]);
  }
  return {
    storePath,
    store,
    sessionEntry: preserveCreationStamp(
      targetEntry?.sessionId
        ? preserveSqliteSameKeySessionRolloverLineage({
            next: sessionEntry,
            previous: targetEntry,
            sessionKey: params.sessionKey,
          })
        : sessionEntry,
      targetEntry,
    ),
    lifecycleRevision,
    systemSent,
    isNewSession,
    previousSessionId,
    resetBoundaryPending,
    initialSessionEntry: targetEntry,
  };
}

import fs from "node:fs";
import { expectDefined } from "@openclaw/normalization-core";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { resolveSessionAgentId } from "../../agents/agent-scope.js";
import { readModelProfileReport } from "../../agents/system-prompt-profile-report.js";
import {
  listMemorySessionStoreTargets,
  type GatewayStoredSessionTarget,
} from "../../config/sessions/combined-store-gateway.js";
import {
  formatSqliteSessionFileMarker,
  parseSqliteSessionFileMarker,
} from "../../config/sessions/legacy-sqlite-marker.js";
import {
  resolveSessionFilePathCore,
  resolveSessionFilePathOptions,
} from "../../config/sessions/paths.js";
import { captureMemoryExactSessionReader } from "../../config/sessions/session-accessor.memory-exact-read.js";
import {
  resolveSessionCreatorActor,
  sessionCreatorProfileId,
} from "../../config/sessions/session-entry-provenance.js";
import { selectBySessionId } from "../../config/sessions/session-entry-view.js";
import { withSessionHistoryWorkerDatabases } from "../../config/sessions/session-transcript-worker-runtime.js";
import { captureSessionTranscriptStorageEnvironment } from "../../config/sessions/transcript-target-binding.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveUsageSessionSource } from "../../infra/session-cost-usage.js";
import { readDatabasePathIdentitySync } from "../../infra/sqlite-worker-identity.js";
import { isIncognitoSessionKey, parseAgentSessionKey } from "../../routing/session-key.js";
import {
  buildUsageSessionOwners,
  usageCreatorKey,
  usageSessionIdentity,
} from "../../sessions/usage-session-owners.js";
import { getAsyncWorkSignal } from "../../shared/async-work-scope.js";
import { UNKNOWN_USAGE_CREATOR_KEY } from "../../shared/usage-aggregates.js";
import type { SessionUsageCreator } from "../../shared/usage-types.js";
import { projectSessionActor, resolveSessionProfileId } from "../session-identity-projection.js";
import type { SessionRowProjection } from "../session-row-projection.js";
import { resolveStoredSessionKeyForAgentStore } from "../session-store-key.js";
import { resolveGatewaySessionDisplayName } from "../session-utils-display.js";
import { prepareSessionRowSelection } from "../session-utils-list.js";
import { findCanonicalStoreMatch } from "../session-utils-store-selection.js";
import { resolveGatewaySessionStoreTargetInWorker } from "../session-utils-store-worker.js";
import {
  discoverAllSessionsForUsage,
  type UsageSessionSummaryTarget,
} from "./usage-session-loading.js";

export class UsageSessionInvalidRequestError extends Error {}

type ResolvedSessionUsageTarget = {
  entry: SessionEntry | undefined;
  agentId: string;
  sessionId: string;
  sessionFile: string;
};

export async function resolveSessionUsageTarget(
  key: string,
  config: OpenClawConfig,
  agentIdHint?: string,
): Promise<ResolvedSessionUsageTarget | undefined> {
  const signal = getAsyncWorkSignal();
  const target = await resolveGatewaySessionStoreTargetInWorker({
    cfg: config,
    key,
    ...(agentIdHint ? { agentId: agentIdHint } : {}),
    assertActive: () => signal?.throwIfAborted(),
  });
  const { canonicalKey, storePath } = target;
  const entry = findCanonicalStoreMatch(target.store, target.storeKeys)?.entry;
  const parsed = parseAgentSessionKey(key);
  const agentId =
    parsed?.agentId ?? agentIdHint ?? resolveSessionAgentId({ config, sessionKey: key });
  const sessionId = entry?.sessionId ?? parsed?.rest ?? key;
  const source = await resolveUsageSessionSource({
    agentId,
    sessionId,
    ...(entry
      ? {
          sessionTarget: {
            agentId,
            sessionId,
            sessionKey: canonicalKey,
            storePath: target.readSource?.path ?? storePath,
          },
        }
      : {
          sessionFile: resolveSessionFilePathCore(
            sessionId,
            undefined,
            resolveSessionFilePathOptions({ storePath, agentId }),
          ),
        }),
  });
  signal?.throwIfAborted();
  return source
    ? { entry: source.entry, agentId, sessionId, sessionFile: source.sessionFile }
    : undefined;
}

export type UsageGroupingMode = "instance" | "family";

export type UsageSessionSelection = UsageSessionSummaryTarget & {
  key: string;
  label?: string;
  updatedAt: number;
  storeEntry?: SessionEntry;
  creatorEntry?: SessionEntry;
  scope?: "instance" | "family";
  sessionFamilyKey?: string;
  currentSessionId?: string;
  includedSessionIds?: string[];
  contextTarget?: { storeTarget: GatewayStoredSessionTarget["storeTarget"]; storedKey: string };
  contextWeight?: SessionEntry["systemPromptReport"];
  hasContextWeight?: boolean;
};

export function projectUsageCreator(
  session: UsageSessionSelection,
  profiles: Parameters<typeof resolveSessionProfileId>[1],
  config: OpenClawConfig,
): SessionUsageCreator {
  const entry = session.storeEntry ?? session.creatorEntry;
  const key = usageCreatorKey(entry, session.agentId, (id) =>
    resolveSessionProfileId(id, profiles),
  );
  if (key === UNKNOWN_USAGE_CREATOR_KEY) {
    return { key };
  }
  const actor = resolveSessionCreatorActor(entry?.createdActor);
  const projected = projectSessionActor(
    actor,
    profiles,
    config,
    Boolean(sessionCreatorProfileId(actor)),
  );
  return { key, ...(projected ? { actor: projected } : {}) };
}

type UsageSessionTarget = Pick<GatewayStoredSessionTarget, "agentId" | "storeTarget" | "storeKey">;
type StoredUsageSession = UsageSessionTarget & { key: string; entry: SessionEntry };
type UsageSessionVisibility = (
  key: string,
  entry: SessionEntry,
  target?: UsageSessionTarget,
) => boolean;

export async function selectUsageSessions(params: {
  config: OpenClawConfig;
  projection: SessionRowProjection;
  agentId?: string;
  specificKey: string | null;
  groupingMode: UsageGroupingMode;
  startMs: number;
  endMs: number;
  visibilityFilter?: UsageSessionVisibility;
}): Promise<UsageSessionSelection[]> {
  const {
    config,
    projection,
    agentId: effectiveAgentId,
    specificKey,
    groupingMode,
    startMs,
    endMs,
    visibilityFilter,
  } = params;
  const discoveredSessions =
    !specificKey || groupingMode === "family"
      ? await discoverAllSessionsForUsage({
          config,
          ...(effectiveAgentId ? { agentId: effectiveAgentId } : {}),
          startMs,
          endMs,
        })
      : [];
  await projection.prepareSelection({ metadataOnly: true });
  if (visibilityFilter) {
    await projection.prepareMembership();
  }
  const memoryRows: StoredUsageSession[] = [];
  for (const target of listMemorySessionStoreTargets()) {
    if (effectiveAgentId && target.agentId !== effectiveAgentId) {
      continue;
    }
    for (const { sessionKey, entry } of captureMemoryExactSessionReader(target)?.entries("list") ??
      []) {
      if (isIncognitoSessionKey(sessionKey) && entry.incognito === true) {
        memoryRows.push({ key: sessionKey, entry, agentId: target.agentId, storeTarget: target });
      }
    }
  }
  const targetsBySessionKey = new Map<string, StoredUsageSession>();
  const familyOwners = new Map<string, StoredUsageSession>();
  const resolvedFamilyIds = new Set<string>();
  function readCandidates(idsOrKeys: ReadonlySet<string>, includeHistory: boolean) {
    const candidates = new Map<string, StoredUsageSession>();
    if (!idsOrKeys.size) {
      return candidates;
    }
    const selection = prepareSessionRowSelection(
      projection,
      effectiveAgentId ? { agentId: effectiveAgentId } : {},
      { metadataPrepared: true, usageOwnerCandidates: { idsOrKeys, includeHistory } },
    );
    for (const [key, entry] of selection.entries("all")) {
      candidates.set(key, { ...selection.getTarget(key)!, key, entry });
    }
    for (const row of memoryRows) {
      if (
        idsOrKeys.has(row.key) ||
        idsOrKeys.has(row.entry.sessionId) ||
        (includeHistory && row.entry.usageFamilySessionIds?.some((id) => idsOrKeys.has(id)))
      ) {
        candidates.set(row.key, row);
      }
    }
    for (const [key, row] of candidates) {
      targetsBySessionKey.set(key, row);
      if (
        (effectiveAgentId && row.agentId !== effectiveAgentId) ||
        (visibilityFilter && !visibilityFilter(key, row.entry, row))
      ) {
        candidates.delete(key);
      }
    }
    return candidates;
  }
  function readOwners(idsOrKeys: ReadonlySet<string>, includeHistory: boolean) {
    const candidates = readCandidates(idsOrKeys, includeHistory);
    if (includeHistory) {
      const claimantIds = new Set<string>();
      for (const { entry } of candidates.values()) {
        if (
          !idsOrKeys.has(entry.sessionId) &&
          entry.usageFamilySessionIds?.some((id) => idsOrKeys.has(id))
        ) {
          claimantIds.add(entry.sessionId);
        }
      }
      for (const [key, row] of readCandidates(claimantIds, false)) {
        candidates.set(key, row);
      }
    }
    const owners = buildUsageSessionOwners(candidates, includeHistory ? idsOrKeys : undefined);
    if (includeHistory) {
      for (const [identity, owner] of owners.familyOwners) {
        familyOwners.set(identity, owner);
      }
      for (const id of idsOrKeys) {
        resolvedFamilyIds.add(id);
      }
    }
    return owners.storeByIdentity;
  }

  const discoveredByIdentity = new Map(
    discoveredSessions.map((session) => [
      usageSessionIdentity(session.agentId, session.sessionId),
      session,
    ]),
  );
  function readFamilyOwners(ids: Iterable<string>) {
    const pending = new Set<string>();
    for (const id of ids) {
      if (!resolvedFamilyIds.has(id)) {
        pending.add(id);
      }
    }
    if (pending.size) {
      readOwners(pending, true);
    }
  }
  const historicalIds = (entry?: SessionEntry) =>
    (entry?.usageFamilySessionIds ?? [])
      .map(normalizeOptionalString)
      .filter((id): id is string => Boolean(id));
  function withUsageGrouping(
    base: Omit<UsageSessionSelection, "instances">,
  ): UsageSessionSelection {
    const currentInstance = {
      sessionId: base.sessionId,
      sessionFile: base.sessionFile,
    };
    if (groupingMode !== "family") {
      return { ...base, instances: [currentInstance] };
    }
    const currentId = normalizeOptionalString(base.sessionId);
    const history = historicalIds(base.storeEntry);
    const historicalSessionIds = new Set(currentId ? [currentId, ...history] : history);
    const includeCurrent = historicalSessionIds.delete(base.sessionId);
    readFamilyOwners(historicalSessionIds);
    const includedSessionIds = includeCurrent ? [base.sessionId] : [];
    const instances = includeCurrent ? [currentInstance] : [];
    for (const id of historicalSessionIds) {
      const identity = usageSessionIdentity(base.agentId, id);
      if (!selectBySessionId(familyOwners.get(identity)?.entry, base.sessionId)) {
        continue;
      }
      includedSessionIds.push(id);
      const instance = discoveredByIdentity.get(identity);
      if (instance) {
        instances.push(instance);
      }
    }
    return {
      ...base,
      instances,
      scope: "family",
      sessionFamilyKey: base.storeEntry?.usageFamilyKey ?? base.key,
      currentSessionId: base.sessionId,
      includedSessionIds,
    };
  }
  const now = Date.now();

  const mergedEntries: UsageSessionSelection[] = [];

  if (specificKey) {
    const scopedSpecificKey = resolveStoredSessionKeyForAgentStore({
      cfg: config,
      agentId: expectDefined(effectiveAgentId, "specific session owner"),
      sessionKey: specificKey,
    });
    const scopedParsed = parseAgentSessionKey(scopedSpecificKey);
    const agentIdFromKey =
      scopedParsed?.agentId ?? expectDefined(effectiveAgentId, "specific session owner");
    const keyRest = scopedParsed?.rest ?? specificKey;

    const candidates = readCandidates(new Set([scopedSpecificKey, specificKey, keyRest]), false);
    const storeMatch = candidates.get(scopedSpecificKey) ?? candidates.get(specificKey);
    const byId = storeMatch ? undefined : buildUsageSessionOwners(candidates).storeByIdentity;
    const owner =
      storeMatch ??
      byId?.get(usageSessionIdentity(agentIdFromKey, keyRest)) ??
      byId?.get(usageSessionIdentity(agentIdFromKey, specificKey));
    const resolvedStoreKey = owner?.key ?? scopedSpecificKey;
    let storeEntry = owner?.entry;
    if (visibilityFilter && !storeEntry) {
      throw new UsageSessionInvalidRequestError(`Invalid session reference: ${specificKey}`);
    }
    const sessionId = storeEntry?.sessionId ?? keyRest;
    if (groupingMode === "family") {
      readFamilyOwners(historicalIds(storeEntry).filter((id) => id !== sessionId));
    }

    let sessionFile: string;
    if (storeEntry && !storeEntry.incognito) {
      sessionFile = formatSqliteSessionFileMarker({
        agentId: agentIdFromKey,
        sessionId,
        storePath: targetsBySessionKey.get(resolvedStoreKey)!.storeTarget.storePath,
      });
    } else {
      try {
        const resolved = await resolveSessionUsageTarget(resolvedStoreKey, config, agentIdFromKey);
        if (!resolved || resolved.agentId !== agentIdFromKey || resolved.sessionId !== sessionId) {
          throw new Error("session target mismatch");
        }
        if (
          visibilityFilter &&
          (!resolved.entry ||
            !visibilityFilter(
              resolvedStoreKey,
              resolved.entry,
              targetsBySessionKey.get(resolvedStoreKey),
            ))
        ) {
          throw new Error("session visibility changed");
        }
        sessionFile = resolved.sessionFile;
        storeEntry = resolved.entry;
      } catch {
        getAsyncWorkSignal()?.throwIfAborted();
        throw new UsageSessionInvalidRequestError(`Invalid session reference: ${specificKey}`);
      }
    }

    let updatedAt: number | undefined;
    if (parseSqliteSessionFileMarker(sessionFile)) {
      updatedAt = storeEntry?.updatedAt ?? now;
    } else {
      try {
        const stats = fs.statSync(sessionFile);
        if (stats.isFile()) {
          updatedAt = storeEntry?.updatedAt ?? stats.mtimeMs;
        }
      } catch {}
    }
    if (updatedAt !== undefined) {
      mergedEntries.push(
        withUsageGrouping({
          key: resolvedStoreKey,
          agentId: agentIdFromKey,
          sessionId,
          sessionFile,
          label: resolveGatewaySessionDisplayName(resolvedStoreKey, storeEntry),
          updatedAt,
          storeEntry,
        }),
      );
    }
  } else {
    const keys = new Set(discoveredSessions.map(({ sessionId }) => sessionId));
    if (!visibilityFilter) {
      for (const { agentId, sessionId } of discoveredSessions) {
        keys.add(`agent:${agentId}:${sessionId}`);
      }
    }
    const storeBySessionIdentity = readOwners(keys, true);
    if (groupingMode === "family") {
      const history = new Set<string>();
      for (const owner of new Set(familyOwners.values())) {
        for (const id of historicalIds(owner.entry)) {
          if (id !== owner.entry.sessionId) {
            history.add(id);
          }
        }
      }
      readFamilyOwners(history);
    }
    const selectedFamilies = new Set<string>();
    for (const discovered of discoveredSessions) {
      const identity = usageSessionIdentity(discovered.agentId, discovered.sessionId);
      const owner = (groupingMode === "family" ? familyOwners : storeBySessionIdentity).get(
        identity,
      );
      if (!owner) {
        if (!visibilityFilter) {
          mergedEntries.push({
            key: `agent:${discovered.agentId}:${discovered.sessionId}`,
            agentId: discovered.agentId,
            sessionId: discovered.sessionId,
            sessionFile: discovered.sessionFile,
            instances: [discovered],
            updatedAt: discovered.mtime,
            scope: "instance",
            creatorEntry: familyOwners.get(identity)?.entry,
          });
        }
        continue;
      }
      const { key } = owner;
      let entry = owner.entry;
      const familyIdentity = usageSessionIdentity(discovered.agentId, key);
      if (selectedFamilies.has(familyIdentity)) {
        continue;
      }
      let sessionFile = discoveredByIdentity.get(
        usageSessionIdentity(discovered.agentId, entry.sessionId),
      )?.sessionFile;
      if (!sessionFile) {
        if (entry.incognito) {
          const target = await resolveSessionUsageTarget(key, config, discovered.agentId);
          if (
            !target ||
            target.agentId !== discovered.agentId ||
            target.sessionId !== entry.sessionId
          ) {
            throw new UsageSessionInvalidRequestError(`Invalid session reference: ${key}`);
          }
          if (
            visibilityFilter &&
            (!target.entry || !visibilityFilter(key, target.entry, targetsBySessionKey.get(key)))
          ) {
            continue;
          }
          sessionFile = target.sessionFile;
          entry = target.entry ?? entry;
        } else {
          sessionFile = formatSqliteSessionFileMarker({
            agentId: discovered.agentId,
            sessionId: entry.sessionId,
            storePath: targetsBySessionKey.get(key)!.storeTarget.storePath,
          });
        }
      }
      mergedEntries.push(
        withUsageGrouping({
          key,
          agentId: discovered.agentId,
          sessionId: entry.sessionId,
          sessionFile,
          label: resolveGatewaySessionDisplayName(key, entry),
          updatedAt: entry.updatedAt ?? discovered.mtime,
          storeEntry: entry,
        }),
      );
      if (groupingMode === "family") {
        selectedFamilies.add(familyIdentity);
      }
    }
  }

  mergedEntries.sort((a, b) => b.updatedAt - a.updatedAt);

  for (const row of mergedEntries) {
    const target = targetsBySessionKey.get(row.key);
    if (!target) {
      continue;
    }
    row.contextTarget = { storeTarget: target.storeTarget, storedKey: target.storeKey ?? row.key };
  }

  return mergedEntries;
}

export async function loadUsageSessionContext(
  selected: UsageSessionSelection[],
  visibilityFilter?: UsageSessionVisibility,
): Promise<void> {
  const contextRows = new Map<
    GatewayStoredSessionTarget["storeTarget"],
    Array<{ row: UsageSessionSelection; storedKey: string }>
  >();
  for (const row of selected) {
    const target = row.contextTarget;
    if (target) {
      const rows = contextRows.get(target.storeTarget) ?? [];
      rows.push({ row, storedKey: target.storedKey });
      contextRows.set(target.storeTarget, rows);
    }
  }
  const groups = [...contextRows];
  const env = captureSessionTranscriptStorageEnvironment(process.env);
  const identities = groups.map(([target]) => readDatabasePathIdentitySync(target.storePath));
  await withSessionHistoryWorkerDatabases(
    groups.map(([target]) => ({ agentId: target.agentId, path: target.storePath, env })),
    async (owners) => {
      const reads = [];
      for (const [index, [, rows]] of groups.entries()) {
        reads.push(
          await owners[index]!.readExactEntries({
            env,
            expectedIdentity: identities[index],
            sessionKeys: [...new Set(rows.map(({ storedKey }) => storedKey))],
            projection: "exact",
            snapshotFields: ["systemPromptReport"],
          }),
        );
      }
      for (const owner of owners) {
        owner.assertCurrent();
      }
      for (const [index, [, rows]] of groups.entries()) {
        const entries = new Map(
          reads[index]!.entries.map(({ sessionKey, entry }) => [sessionKey, entry]),
        );
        for (const { row, storedKey } of rows) {
          const entry = entries.get(storedKey);
          if (
            entry?.sessionId === row.sessionId &&
            (!visibilityFilter ||
              visibilityFilter(
                row.key,
                entry,
                row.contextTarget && {
                  agentId: row.agentId,
                  storeTarget: row.contextTarget.storeTarget,
                  storeKey: row.contextTarget.storedKey,
                },
              ))
          ) {
            const report = entry.systemPromptReport;
            row.contextWeight = report
              ? { ...report, modelProfile: readModelProfileReport(report) }
              : undefined;
          }
        }
      }
    },
  );
}

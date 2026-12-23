import nodePath from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { pMapKeyed } from "p-map";
import { resolveSessionParentSessionKey } from "../../channels/plugins/session-conversation.js";
import { resolveStoredSessionKeyForAgentStore } from "../../gateway/session-store-key.js";
import { createGatewaySessionLineageReaderAsync } from "../../gateway/session-utils-store-lineage.js";
import { SESSION_TRANSCRIPT_FOREGROUND_WORKERS } from "../../infra/worker-pool-sizing.js";
import { normalizeAgentId, parseAgentSessionKey } from "../../routing/session-key.js";
import { readWithSessionStoreTopology } from "../../sessions/session-row-changes.js";
import { readAgentDatabaseReadAdmissionRefusal } from "../../state/agent-database-admission.js";
import { prepareAgentDatabaseDeletionSnapshotRead } from "../../state/agent-deletion-journal.read.js";
import { resolveOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import { cloneEnvWithPlatformSemantics } from "../config-env-vars.js";
import { captureRuntimeConfig } from "../runtime-source-projection.js";
import { resolveStateDir } from "../state-dir.js";
import type { OpenClawConfig } from "../types.openclaw.js";
import {
  applyGatewaySessionStoreAdmission,
  listMemorySessionStoreTargets,
  mergeCombinedSessionStore,
  type GatewayCombinedSessionStore,
  type GatewaySessionStoreOptions,
} from "./combined-store-gateway.js";
import type { GatewaySessionLineageReader } from "./combined-store-model-sources.js";
import { createGatewayRetainedStoreMatcher, storeTargetKey } from "./combined-store-paths.js";
import type {
  CombinedSessionStoreTopologyResult,
  GatewaySessionStoreDiscovery,
  PreparedCombinedSessionStore,
} from "./combined-store.types.js";
import { captureMemoryExactSessionReader } from "./session-accessor.memory-exact-read.js";
import type { SessionTranscriptInstance } from "./session-accessor.sqlite-contract.js";
import type { SessionEntrySummary } from "./session-accessor.types.js";
import { captureSessionActorStorageOwner } from "./session-actor-storage-binding.js";
import { readSessionEntryListing } from "./session-entry-read-pages.js";
import {
  captureSessionStoreReadCandidates,
  prepareSessionStoreTargetInventory,
} from "./session-store-target-inventory.js";
import {
  sessionStoreLane,
  withSessionHistoryWorkerReadCandidates,
} from "./session-transcript-worker-resources.js";
import { withSessionHistoryWorkerDatabases } from "./session-transcript-worker-runtime.js";
import { listConfiguredSessionStoreAgentIds, type SessionStoreTarget } from "./targets.js";
import type { SessionEntry } from "./types.js";

type CombinedReadOptions = Omit<GatewaySessionStoreOptions, "loadEntries" | "onStoreLoaded"> & {
  transcriptSelection?: {
    sessionKeys: readonly string[];
    sessionIds: readonly string[];
    includeAncestors?: boolean;
  };
};

type CombinedReadResult = GatewayCombinedSessionStore & {
  ancestors?: SessionTranscriptInstance[];
};

export async function loadCombinedSessionStoreForGatewayCoreAsync(
  cfg: OpenClawConfig,
  opts: CombinedReadOptions = {},
): Promise<CombinedReadResult> {
  const config = captureRuntimeConfig(cfg);
  const selected =
    opts.includeIncognito === false
      ? undefined
      : captureSessionActorStorageOwner({ env: opts.discovery?.env });
  const env = cloneEnvWithPlatformSemantics(
    opts.discovery?.env ??
      (selected
        ? { ...process.env, OPENCLAW_STATE_DIR: nodePath.resolve(selected.path, "../../../..") }
        : process.env),
  );
  env.OPENCLAW_STATE_DIR = resolveStateDir(env);
  const options = { ...opts, ...(opts.discovery && { discovery: { ...opts.discovery, env } }) };
  const read = async () => {
    const inventory = prepareSessionStoreTargetInventory(
      config,
      listConfiguredSessionStoreAgentIds(config),
      env,
      "recovery",
      "read",
    );
    const discovery = options.discovery ?? {
      env,
      snapshot: (
        await prepareAgentDatabaseDeletionSnapshotRead({ env }, "runtime-discovery").read()
      ).snapshot,
    };
    return loadCombinedSessionStore(inventory, { ...options, discovery });
  };
  return options.discovery ? read() : readWithSessionStoreTopology(read);
}

async function prepareCombinedSessionStoreLineage(
  cfg: OpenClawConfig,
  prepared: PreparedCombinedSessionStore,
  readEntries: (target: SessionStoreTarget) => SessionEntrySummary[],
  discovery?: GatewaySessionStoreDiscovery,
): Promise<
  GatewaySessionLineageReader & {
    readIncognitoEntries: (target: SessionStoreTarget) => SessionEntrySummary[];
  }
> {
  const incognitoEntries = new Map(
    prepared.targets.incognitoTargets.map((target) => [
      storeTargetKey(target),
      captureMemoryExactSessionReader(target)?.entries(prepared.projection) ?? [],
    ]),
  );
  const excluded = createGatewayRetainedStoreMatcher(cfg, discovery);
  const owners = new Set(prepared.targets.preparedAgentIds);
  const rows: Array<{ agentId: string; sessionKey: string; entry: SessionEntry }> = [];
  for (const { target, storeTarget } of prepared.reads) {
    const shared = prepared.targets.sharedStoreRowOwner;
    const rowAgentId =
      shared?.target.storePath === target.storePath && shared.target.agentId === target.agentId
        ? shared.agentId
        : target.agentId;
    owners.add(target.agentId);
    owners.add(storeTarget.agentId);
    owners.add(rowAgentId);
    for (const row of readEntries(storeTarget)) {
      const agentId = normalizeAgentId(parseAgentSessionKey(row.sessionKey)?.agentId ?? rowAgentId);
      if (excluded(storeTarget.storePath, agentId)) {
        continue;
      }
      owners.add(agentId);
      rows.push({ ...row, agentId });
    }
  }
  for (const target of prepared.targets.incognitoTargets) {
    for (const row of incognitoEntries.get(storeTargetKey(target)) ?? []) {
      rows.push({ ...row, agentId: target.agentId });
    }
  }
  const identity = (agentId: string, key: string) => JSON.stringify([agentId, key]);
  const stored = new Map<string, { owner: string; storedKey: string }>();
  const parents = new Map<string, { agentId: string; parentKey: string; storedId: string }>();
  for (const { agentId, sessionKey, entry } of rows) {
    for (const parent of [
      entry.parentSessionKey,
      entry.spawnedBy,
      resolveSessionParentSessionKey(sessionKey),
    ]) {
      const parentKey = parent?.trim();
      const parsed = parentKey ? parseAgentSessionKey(parentKey) : undefined;
      if (!parentKey || !parsed) {
        continue;
      }
      const owner = normalizeAgentId(parsed.agentId);
      if (
        !owners.has(owner) &&
        !readAgentDatabaseReadAdmissionRefusal(owner, { env: discovery?.env }) &&
        !excluded(resolveOpenClawAgentSqlitePath({ agentId: owner, env: discovery?.env }), owner)
      ) {
        const storedKey = resolveStoredSessionKeyForAgentStore({
          cfg,
          agentId: owner,
          sessionKey: parentKey,
          preserveQualifiedAddress: true,
        });
        const storedId = identity(owner, storedKey);
        stored.set(storedId, { owner, storedKey });
        parents.set(identity(agentId, parentKey), { agentId, parentKey, storedId });
      }
    }
  }
  const reader = createGatewaySessionLineageReaderAsync(cfg);
  const limit = { concurrency: SESSION_TRANSCRIPT_FOREGROUND_WORKERS };
  const entries = await pMapKeyed(
    stored,
    ({ owner, storedKey }) => reader.readStored(owner, storedKey),
    limit,
  );
  const aliases = await pMapKeyed(
    parents,
    ({ agentId, parentKey, storedId }) =>
      entries.get(storedId) === undefined ? reader.readAlias(parentKey, agentId) : undefined,
    limit,
  );
  return {
    readStored: (agentId, key) => entries.get(identity(agentId, key)),
    readAlias: (key, agentId) => aliases.get(identity(agentId, key)),
    readIncognitoEntries: (target) => incognitoEntries.get(storeTargetKey(target)) ?? [],
  };
}

export async function prepareCombinedSessionStoreForGatewayAsync(
  cfg: OpenClawConfig,
  options: CombinedReadOptions,
  scopeAgentIds?: readonly string[],
): Promise<CombinedSessionStoreTopologyResult> {
  const env = options.discovery?.env ?? process.env;
  const inventory = prepareSessionStoreTargetInventory(
    cfg,
    listConfiguredSessionStoreAgentIds(cfg),
    env,
    "recovery",
    "read",
  );
  return readCombinedSessionStoreTopology(inventory, options, scopeAgentIds);
}

async function readCombinedSessionStoreTopology(
  inventory: ReturnType<typeof prepareSessionStoreTargetInventory>,
  options: CombinedReadOptions,
  scopeAgentIds?: readonly string[],
): Promise<CombinedSessionStoreTopologyResult> {
  const { config, env } = inventory;
  const discovery = options.discovery ?? {
    env,
    snapshot: (await prepareAgentDatabaseDeletionSnapshotRead({ env }, "runtime-discovery").read())
      .snapshot,
  };
  const excluded = createGatewayRetainedStoreMatcher(config, discovery);
  const unavailable = inventory.recoveryExclusions;
  const unavailablePaths = new Set(unavailable?.databasePaths);
  const candidates = [
    ...inventory.candidates,
    ...(discovery.snapshot?.registeredAgentDatabases ?? []).flatMap(({ agentId, path }) =>
      unavailable?.agentIds.includes(agentId) ? [] : captureSessionStoreReadCandidates(path),
    ),
  ].filter(
    (candidate) =>
      candidate.scope !== "sibling-family" &&
      !unavailablePaths.has(candidate.path) &&
      !unavailablePaths.has(candidate.physicalPath) &&
      !excluded(candidate.path) &&
      !excluded(candidate.physicalPath),
  );
  return withSessionHistoryWorkerReadCandidates(
    candidates,
    async (owner) => {
      const result = await owner.readCombinedTopology({
        config,
        options: {
          ...options,
          includeIncognito: false,
          discovery: { ...discovery, recoveryExclusions: unavailable },
        },
        scopeAgentIds,
      });
      result.prepared.targets.incognitoTargets =
        options.includeIncognito === false
          ? []
          : listMemorySessionStoreTargets(env).filter(
              (target) =>
                !result.prepared.targets.requestedAgentId ||
                target.agentId === result.prepared.targets.requestedAgentId,
            );
      result.prepared.targets = applyGatewaySessionStoreAdmission(
        config,
        { ...options, discovery },
        result.prepared.targets,
      );
      result.prepared.reads = result.prepared.targets.durableTargets.map((target) => ({
        target,
        storeTarget: expectDefined(
          result.prepared.targets.physicalTargets.get(storeTargetKey(target)),
          "physical store",
        ),
      }));
      return result;
    },
    sessionStoreLane,
  );
}

async function loadCombinedSessionStore(
  inventory: ReturnType<typeof prepareSessionStoreTargetInventory>,
  options: CombinedReadOptions,
): Promise<CombinedReadResult> {
  const { config, env } = inventory;
  const { prepared } = await readCombinedSessionStoreTopology(inventory, options);
  const transferEnv = { ...env, OPENCLAW_STATE_DIR: env.OPENCLAW_STATE_DIR };
  return withSessionHistoryWorkerDatabases(
    prepared.reads.map(({ storeTarget }) => ({
      agentId: storeTarget.agentId,
      path: storeTarget.storePath,
      env,
    })),
    async (owners) => {
      const selection = options.transcriptSelection;
      const ancestors: SessionTranscriptInstance[] = [];
      const rows = await Promise.all(
        prepared.reads.map(async ({ storeTarget }, index) => {
          const source = expectDefined(owners[index], "retained session store");
          const readAliases = (sessionKeys: readonly string[], sessionIds: readonly string[]) =>
            source.readExactEntries({
              sessionKeys,
              selection: { kind: "transcript-aliases", sessionIds },
              projection: "list",
              env: transferEnv,
            });
          const { entries } = selection
            ? await readAliases(selection.sessionKeys, selection.sessionIds)
            : await readSessionEntryListing(
                { reader: source, assertCurrent: () => source.assertCurrent() },
                {
                  ...storeTarget,
                  env: transferEnv,
                  projection: prepared.projection,
                  clone: false,
                },
              );
          if (selection?.includeAncestors) {
            const missing = new Set(selection.sessionIds);
            for (const { entry } of entries) {
              missing.delete(entry.sessionId.trim());
            }
            if (missing.size) {
              const windows = await source.readTranscriptInstances({
                scope: {
                  ...storeTarget,
                  env: transferEnv,
                  projection: "list",
                  includeParticipants: false,
                },
                options: { sessionIds: [...missing], ancestorsOfCurrentOnly: true },
              });
              if (windows.length) {
                const keys = new Set(entries.map((row) => row.sessionKey));
                const aliases = await readAliases(
                  windows.map((row) => row.sessionKey),
                  [],
                );
                entries.push(...aliases.entries.filter((row) => !keys.has(row.sessionKey)));
                ancestors.push(...windows);
              }
            }
          }
          return [storeTargetKey(storeTarget), entries] as const;
        }),
      );
      const entries = new Map(rows);
      if (selection && prepared.reads.length > 1) {
        const selectedRows = rows.flatMap(([, selected]) => selected);
        const sessionKeys = [
          ...new Set([...selection.sessionKeys, ...selectedRows.map((row) => row.sessionKey)]),
        ];
        const sessionIds = [
          ...new Set([
            ...selection.sessionIds,
            ...selectedRows.map(({ entry }) => entry.sessionId.trim()).filter(Boolean),
          ]),
        ];
        await Promise.all(
          prepared.reads.map(async ({ storeTarget }, index) => {
            const result = await expectDefined(
              owners[index],
              "retained session store",
            ).readExactEntries({
              sessionKeys,
              selection: { kind: "transcript-aliases", sessionIds },
              projection: "list",
              env: transferEnv,
            });
            entries.set(storeTargetKey(storeTarget), result.entries);
          }),
        );
        const aliasKeys = [
          ...new Set(
            [...entries.values()].flatMap((selected) => selected.map((row) => row.sessionKey)),
          ),
        ];
        await Promise.all(
          prepared.reads.map(async ({ storeTarget }, index) => {
            const result = await expectDefined(
              owners[index],
              "retained session store",
            ).readExactEntries({
              sessionKeys: aliasKeys,
              projection: "list",
              env: transferEnv,
            });
            entries.set(storeTargetKey(storeTarget), result.entries);
          }),
        );
      }
      const readEntries = (target: SessionStoreTarget) =>
        expectDefined(entries.get(storeTargetKey(target)), "prepared session entries");
      const lineage =
        !selection && prepared.targets.preparedAgentIds
          ? await prepareCombinedSessionStoreLineage(
              config,
              prepared,
              readEntries,
              options.discovery,
            )
          : undefined;
      const readOptions = {
        ...options,
        discovery: { env, snapshot: options.discovery?.snapshot },
      };
      const result = mergeCombinedSessionStore(
        config,
        readOptions,
        prepared,
        readEntries,
        lineage,
        lineage?.readIncognitoEntries,
      );
      return ancestors.length ? { ...result, ancestors } : result;
    },
  );
}

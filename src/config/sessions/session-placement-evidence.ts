import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { resolveIdentityPathViaExistingAncestor } from "../../infra/path-existence.js";
import { isIncognitoSessionKey, normalizeAgentId } from "../../routing/session-key.js";
import { sessionChanges } from "../../sessions/session-row-changes.js";
import { matchesAgentDatabaseReadCandidatePath } from "../../state/openclaw-agent-db-resources.js";
import { retainOpenClawAgentDatabaseReadCandidates } from "../../state/openclaw-agent-db.js";
import { cloneEnvWithPlatformSemantics } from "../config-env-vars.js";
import { resolveStateDir } from "../state-dir.js";
import type { OpenClawConfig } from "../types.openclaw.js";
import { captureMemoryExactSessionReader } from "./session-accessor.memory-exact-read.js";
import type { SessionEntrySummary } from "./session-accessor.types.js";
import { captureSessionActorStorageOwner } from "./session-actor-storage-binding.js";
import { prepareCanonicalSessionReaderContinuation } from "./session-canonical-key.js";
import type {
  SessionIdentityEvidenceIdentity,
  SessionIdentityEvidenceResult,
} from "./session-entry-read-source.types.js";
import { resolveUnsuffixedSqliteTargetFromSessionStorePath } from "./session-sqlite-target-paths.js";
import { captureSessionStoreTargetInventory } from "./session-store-target-routing.js";
import { prepareSessionStoreTargetInventoryRead } from "./session-store-target-runtime.js";
import { prepareSessionStoreCandidatesInWorker } from "./session-transcript-worker-resources.js";
import { withSessionHistoryWorkerDatabases } from "./session-transcript-worker-runtime.js";
import { normalizeStoreSessionKey } from "./store-entry.js";

export type PlacementSessionIdentityProbe = {
  agentId: string;
  sessionId: string;
  sessionKey: string;
  ignoredSessionKey?: string;
};

export async function readPlacementSessionIdentityEvidence(
  cfg: OpenClawConfig,
  probes: readonly PlacementSessionIdentityProbe[],
  signal?: AbortSignal,
): Promise<SessionIdentityEvidenceResult[]> {
  signal?.throwIfAborted();
  const selected = captureSessionActorStorageOwner({});
  const capturedEnv = cloneEnvWithPlatformSemantics(
    selected
      ? { ...process.env, OPENCLAW_STATE_DIR: path.resolve(selected.path, "../../../..") }
      : process.env,
  );
  const env = { ...capturedEnv, OPENCLAW_STATE_DIR: resolveStateDir(capturedEnv) };
  const results: SessionIdentityEvidenceResult[] = probes.map(() => ({ status: "absent" }));
  const incognito = probes.flatMap((probe, index) =>
    isIncognitoSessionKey(probe.sessionKey) ? [{ probe, index }] : [],
  );
  const readIncognito = () => {
    const entriesByAgent = new Map<string, SessionEntrySummary[]>();
    for (const { probe, index } of incognito) {
      const agentId = normalizeAgentId(probe.agentId);
      let entries = entriesByAgent.get(agentId);
      if (!entries) {
        entries =
          captureMemoryExactSessionReader({ ...probe, agentId, env })?.entries("list") ?? [];
        entriesByAgent.set(agentId, entries);
      }
      const exact = entries.find(
        ({ sessionKey }) => sessionKey === normalizeStoreSessionKey(probe.sessionKey),
      );
      if (exact?.entry.sessionId === probe.sessionId) {
        results[index] = { status: "current", sessionKey: exact.sessionKey };
        continue;
      }
      const matches = entries.filter(({ entry }) => entry.sessionId === probe.sessionId);
      results[index] =
        matches.length > 1
          ? { status: "unknown", reason: "ambiguous" }
          : matches[0]
            ? { status: "current", sessionKey: matches[0].sessionKey }
            : { status: "absent" };
    }
  };
  const disk = probes.flatMap((probe, index) =>
    !isIncognitoSessionKey(probe.sessionKey) ? [{ probe, index }] : [],
  );
  if (disk.length === 0) {
    readIncognito();
    return results;
  }
  const prepareDisk = async () => {
    const captured = captureSessionStoreTargetInventory(
      cfg,
      disk.map(({ probe }) => probe.agentId),
      env,
    );
    const qualified = await prepareSessionStoreCandidatesInWorker({ inventory: true, ...captured });
    signal?.throwIfAborted();
    if (!qualified.inventory) {
      throw new Error("Session discovery worker did not return its prepared inventory");
    }
    const { candidates, ...prepared } = {
      ...qualified.inventory,
      config: captured.config,
      env: captured.env,
    };
    const inventoryRead = prepareSessionStoreTargetInventoryRead({ ...prepared, candidates });
    const nativeReaders = retainOpenClawAgentDatabaseReadCandidates(
      candidates.flatMap((candidate) => [
        candidate,
        { ...candidate, path: candidate.physicalPath },
      ]),
      env,
    );
    return { candidates, prepared, inventoryRead, nativeReaders };
  };
  let diskPreparation: Awaited<ReturnType<typeof prepareDisk>>;
  try {
    diskPreparation = await prepareDisk();
  } catch {
    signal?.throwIfAborted();
    for (const { index } of disk) {
      results[index] = { status: "unknown", reason: "read-failed" };
    }
    readIncognito();
    return results;
  }
  const { candidates, prepared, inventoryRead, nativeReaders } = diskPreparation;
  const continuations: Array<{
    path: string;
    owner: NonNullable<Awaited<ReturnType<typeof prepareCanonicalSessionReaderContinuation>>>;
  }> = [];
  const releaseContinuations = () => {
    for (const { owner } of continuations.toReversed()) {
      owner.release();
    }
    nativeReaders.release();
  };
  try {
    for (const database of nativeReaders.databases) {
      const physicalPath = await resolveIdentityPathViaExistingAncestor(database.path);
      signal?.throwIfAborted();
      const owner = await prepareCanonicalSessionReaderContinuation(database);
      if (owner) {
        continuations.push({ path: physicalPath, owner });
      }
      signal?.throwIfAborted();
    }
  } catch (error) {
    releaseContinuations();
    throw error;
  }
  let changed = false;
  const unsubscribe = sessionChanges.subscribe((change) => {
    if ("all" in change || !change.storePath) {
      changed = true;
      return;
    }
    const pathname = resolveUnsuffixedSqliteTargetFromSessionStorePath(change.storePath).path;
    changed ||= candidates.some(
      (candidate) =>
        matchesAgentDatabaseReadCandidatePath(candidate, pathname) ||
        matchesAgentDatabaseReadCandidatePath(
          { ...candidate, path: candidate.physicalPath },
          pathname,
        ),
    );
  });
  try {
    await inventoryRead.withRead(
      async (inventory, assertDiscoveryCurrent) => {
        const agents = new Map(inventory.agents.map((agent) => [agent.agentId, agent]));
        type IdentityRead = {
          database: Readonly<{ agentId: string; path: string }>;
          identities: SessionIdentityEvidenceIdentity[];
          indexes: number[];
        };
        const groups = new Map<string, IdentityRead>();
        for (const { probe, index } of disk) {
          const observed = agents.get(normalizeAgentId(probe.agentId));
          if (!observed || !observed.result.available) {
            results[index] =
              observed?.result.available === false && observed.result.reason === "database-missing"
                ? { status: "absent" }
                : { status: "unknown", reason: "read-failed" };
            continue;
          }
          for (const { database } of observed.reads) {
            const key = JSON.stringify(database);
            const group: IdentityRead = groups.get(key) ?? {
              database,
              identities: [],
              indexes: [],
            };
            group.identities.push({
              sessionId: probe.sessionId,
              sessionKey: normalizeStoreSessionKey(probe.sessionKey),
            });
            group.indexes.push(index);
            groups.set(key, group);
          }
        }
        const reads = [...groups.values()];
        return await withSessionHistoryWorkerDatabases(
          reads.map(({ database }) => ({ ...database, env })),
          async (owners) => {
            const assertCurrent = () => {
              assertDiscoveryCurrent();
              for (const owner of owners) {
                owner.assertCurrent();
              }
            };
            assertCurrent();
            for (const [index, group] of reads.entries()) {
              let evidence: SessionIdentityEvidenceResult[];
              try {
                evidence = await expectDefined(
                  owners[index],
                  "retained evidence reader",
                ).readIdentityEvidence(
                  {
                    identities: group.identities,
                    env: prepared.env,
                    continuation: continuations.find(
                      ({ path: continuationPath, owner }) =>
                        continuationPath === group.database.path &&
                        owner.receipt.agentId === group.database.agentId,
                    )?.owner.receipt,
                  },
                  signal,
                );
              } catch (error) {
                signal?.throwIfAborted();
                assertCurrent();
                if (error instanceof AggregateError) {
                  throw error;
                }
                evidence = group.identities.map(() => ({
                  status: "unknown",
                  reason: "read-failed",
                }));
              }
              assertCurrent();
              for (const [offset, evidenceResult] of evidence.entries()) {
                const resultIndex = expectDefined(group.indexes[offset], "evidence subject");
                const ignoredSessionKey = probes[resultIndex]?.ignoredSessionKey;
                if (
                  results[resultIndex]?.status !== "current" &&
                  evidenceResult.status !== "absent" &&
                  !(
                    evidenceResult.status === "current" &&
                    ignoredSessionKey !== undefined &&
                    evidenceResult.sessionKey === normalizeStoreSessionKey(ignoredSessionKey)
                  )
                ) {
                  results[resultIndex] = evidenceResult;
                }
              }
            }
            assertCurrent();
            return results;
          },
        );
      },
      undefined,
      signal,
    );
    await prepareSessionStoreCandidatesInWorker({ validate: { candidates, sources: [] } });
    for (const { owner } of continuations) {
      await owner.prepareCurrent();
    }
    signal?.throwIfAborted();
    inventoryRead.assertRegistryCurrent();
    for (const { owner } of continuations) {
      owner.assertCurrent();
    }
    if (changed) {
      for (const { index } of disk) {
        if (results[index]?.status === "absent") {
          results[index] = { status: "unknown", reason: "read-failed" };
        }
      }
    }
    readIncognito();
    return results;
  } finally {
    unsubscribe();
    releaseContinuations();
  }
}

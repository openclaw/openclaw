import { resolveIdentityPathViaExistingAncestor } from "../../infra/path-existence.js";
import {
  getSqliteDatabaseAdmissionSourceForPath,
  hasSqliteDatabaseSchemaAdmissionForIdentity,
} from "../../infra/sqlite-database-admission.js";
import { isArtifactPreservingStateRead } from "../../state/artifact-preserving-state-reads.js";
import type { AgentDatabaseRegistryChange } from "../../state/openclaw-agent-db-contract.js";
import { prepareOpenClawAgentDatabaseRegistrySnapshotRead } from "../../state/openclaw-agent-db-registry-listing.js";
import type { SessionStoreWorkerReadScope } from "./session-entry-read-runtime.types.js";
import { resolveUnsuffixedSqliteTargetFromSessionStorePath } from "./session-sqlite-target-paths.js";
import { needsNativeOwnerCheck, type SessionStoreRegistryRead } from "./session-sqlite-target.js";
import type { SessionStoreReadCustody } from "./session-store-read-candidates.js";
import type {
  SessionStoreTargetInventoryResult,
  SessionStoreTargetPreparationRequest,
  SessionStoreTargetReadRequest,
  SessionStoreTargetReadResult,
} from "./session-store-target-inventory.js";
import {
  captureSessionStoreTargetInventory,
  type CapturedSessionStoreTargetInventory,
  type SessionStoreTargetInventoryRequest,
} from "./session-store-target-routing.js";
import {
  sessionStoreLane,
  prepareSessionStoreCandidatesInWorker,
  withSessionHistoryWorkerReadCandidates,
  type SessionHistoryWorkerLane,
} from "./session-transcript-worker-resources.js";

type DeepReadonly<T> = { readonly [K in keyof T]: DeepReadonly<T[K]> };
type PreparedStoreTarget = DeepReadonly<
  Extract<SessionStoreTargetReadResult, { kind: "session-store-target" }>
>;
type StoreTargetReadOwner = {
  readCustody: SessionStoreReadCustody;
  assertCurrent: () => void;
  onRegistryChange: (change: AgentDatabaseRegistryChange) => void;
  refreshBeforeDispatch: (assertRetainedTarget: () => void) => Promise<void>;
  revalidateTarget: () => Promise<void>;
};

type PreparedInventory = DeepReadonly<
  Extract<SessionStoreTargetInventoryResult, { kind: "session-target-inventory" }>
>;

function readAdmittedPointInventory(captured: CapturedSessionStoreTargetInventory) {
  const [agentId] = captured.agentIds;
  const [storePath] = captured.logicalPaths;
  if (
    agentId &&
    storePath &&
    captured.agentIds.length === 1 &&
    captured.logicalPaths.length === 1 &&
    captured.paths.get(agentId)?.default === storePath &&
    !captured.config.session?.store &&
    !captured.selection &&
    !captured.recoveryExclusions &&
    !captured.retiredAgentIds.length &&
    !captured.preserveSourceArtifacts &&
    !isArtifactPreservingStateRead()
  ) {
    const target = resolveUnsuffixedSqliteTargetFromSessionStorePath(storePath);
    const admitted =
      target.agentId === agentId && getSqliteDatabaseAdmissionSourceForPath(target.path);
    if (
      admitted &&
      admitted.canonicalPath === target.path &&
      hasSqliteDatabaseSchemaAdmissionForIdentity(admitted.identity)
    ) {
      return {
        config: captured.config,
        env: captured.env,
        paths: captured.paths,
        agentIds: captured.agentIds,
        candidates: [
          {
            path: target.path,
            physicalPath: admitted.canonicalPath,
            identity: { ...admitted.identity, canonicalPath: admitted.canonicalPath },
          },
        ],
      };
    }
  }
  return undefined;
}

export async function prepareSessionStorePointInventory(
  request: Extract<SessionStoreTargetPreparationRequest, { agentIds: string[] }>,
  options: { reuseAdmittedStore?: boolean; pointRead?: true; signal?: AbortSignal },
): Promise<Omit<SessionStoreTargetInventoryRequest, "registeredDatabases">> {
  options.signal?.throwIfAborted();
  if (options.reuseAdmittedStore) {
    const admitted = readAdmittedPointInventory(
      "inventory" in request
        ? request
        : captureSessionStoreTargetInventory(request.config, request.agentIds, request.env),
    );
    if (admitted) {
      return admitted;
    }
  }
  const { inventory } = await prepareSessionStoreCandidatesInWorker(
    request,
    options.pointRead,
    options.signal,
  );
  if (!inventory) {
    throw new Error("Session discovery worker did not return its prepared inventory");
  }
  return inventory;
}

export function prepareSessionStoreTargetInventoryRead(
  request: Omit<SessionStoreTargetInventoryRequest, "registeredDatabases">,
  unchangedBy?: Parameters<typeof prepareOpenClawAgentDatabaseRegistrySnapshotRead>[1],
  registeredDatabases?: SessionStoreRegistryRead,
  registry = prepareOpenClawAgentDatabaseRegistrySnapshotRead({ env: request.env }, unchangedBy),
  pointRead?: true,
) {
  const { candidates, ...prepared } = request;
  const assertRegistryCurrent = unchangedBy
    ? registry.assertCurrent
    : registry.assertAdmissionCurrent;
  return {
    assertRegistryCurrent,
    followRegistration: registry.followRegistration,
    withRead<T>(
      operation: (inventory: PreparedInventory, assertCurrent: () => void) => Promise<T>,
      assertCallerCurrent?: () => void,
      signal?: AbortSignal,
    ) {
      return withSessionHistoryWorkerReadCandidates(
        candidates,
        async (discovery) => {
          const assertCurrent = () => {
            signal?.throwIfAborted();
            assertCallerCurrent?.();
            discovery.assertCurrent();
            assertRegistryCurrent();
          };
          let inventory = await discovery.readTargetInventory({
            ...prepared,
            registeredDatabases: registeredDatabases ?? { status: "deferred" },
          });
          if (inventory.kind === "session-target-registry-required") {
            const { result } = await registry.read(signal);
            inventory = await discovery.readTargetInventory({
              ...prepared,
              registeredDatabases:
                result.status === "available" ? result.entries : { status: "unavailable" },
            });
          }
          assertCurrent();
          if (inventory.kind !== "session-target-inventory") {
            throw new Error("Session store inventory requested registry rows twice");
          }
          return operation(inventory, assertCurrent);
        },
        sessionStoreLane,
        signal,
        pointRead,
      );
    },
  };
}

export async function withSessionStoreTarget<T>(
  request: Omit<SessionStoreTargetReadRequest, "registeredDatabases">,
  operation: (target: PreparedStoreTarget, owner: StoreTargetReadOwner) => Promise<T>,
  assertCallerCurrent?: () => void,
  onReadError?: (error: unknown, assertCurrent: () => void) => Promise<T>,
  signal?: AbortSignal,
  lane: SessionHistoryWorkerLane = sessionStoreLane,
  pointRead?: true,
): Promise<T> {
  assertCallerCurrent?.();
  const { candidates, ...targetRequest } = {
    ...request,
    ...(isArtifactPreservingStateRead("agent") ? { preserveSourceArtifacts: true as const } : {}),
  };
  const native = resolveUnsuffixedSqliteTargetFromSessionStorePath(request.storePath);
  const registry = prepareOpenClawAgentDatabaseRegistrySnapshotRead({
    env: request.env,
    includeIncompatibleSchemaVersions:
      native.agentId !== undefined &&
      needsNativeOwnerCheck(request.storePath, native.agentId, request.agentId),
  });
  return withSessionHistoryWorkerReadCandidates(
    candidates,
    async (discovery) => {
      const assertCurrent = () => {
        assertCallerCurrent?.();
        registry.assertAdmissionCurrent();
        discovery.assertCurrent();
      };
      let read = await discovery.readStoreTargetResult({
        ...targetRequest,
        registeredDatabases: { status: "deferred" },
      });
      if (read.ok && read.value.kind === "session-target-registry-required") {
        const { result } = await registry.read(signal);
        read = await discovery.readStoreTargetResult({
          ...targetRequest,
          registeredDatabases:
            result.status === "available" ? result.entries : { status: "unavailable" },
        });
      }
      assertCurrent();
      if (!read.ok) {
        if (onReadError) {
          return onReadError(read.error, assertCurrent);
        }
        throw read.error;
      }
      if (read.value.kind === "session-target-registry-required") {
        throw new Error("Session store target requested registry rows twice");
      }
      const target = read.value;
      return operation(target, {
        readCustody: { sourcePath: target.sourcePath, candidates },
        assertCurrent,
        onRegistryChange: registry.assertAdmissionCurrent,
        async refreshBeforeDispatch(assertRetainedTarget) {
          assertRetainedTarget();
          assertCurrent();
        },
        async revalidateTarget() {
          await prepareSessionStoreCandidatesInWorker(
            {
              validate: {
                readCustody: [{ sourcePath: target.sourcePath, candidates }],
                candidates: [],
                sources: [],
              },
            },
            pointRead,
            signal,
          );
          assertCurrent();
        },
      });
    },
    lane,
    signal,
    pointRead,
  );
}

export async function prepareSessionStoreReaderCandidates(
  storePath: string,
  options: {
    inspection: boolean;
    allowDirect: boolean;
    signal?: AbortSignal;
    pointRead?: true;
    preparedSource?: SessionStoreWorkerReadScope["preparedSource"];
  },
) {
  const target = resolveUnsuffixedSqliteTargetFromSessionStorePath(storePath);
  const source = options.preparedSource;
  if (source) {
    source.assertCurrent();
    return {
      target,
      direct: undefined,
      candidates: [
        {
          path: source.path,
          physicalPath: source.path,
          identity: {
            key: "file:" + source.databaseIdentity,
            canonicalPath: source.path,
            birthtime: source.databaseBirthtime,
          },
        },
      ],
    };
  }
  const candidates =
    !options.inspection && (target.agentId || target.shared)
      ? [
          {
            path: target.path,
            physicalPath: await resolveIdentityPathViaExistingAncestor(target.path),
          },
        ]
      : (
          await prepareSessionStoreCandidatesInWorker(
            {
              storePath,
              ...(!options.inspection ? { captureIdentity: false as const } : {}),
            },
            options.pointRead,
            options.signal,
          )
        ).candidates;
  const direct =
    !options.inspection && options.allowDirect && target.agentId
      ? candidates.find(
          (candidate) => !candidate.scope && candidate.path === candidate.physicalPath,
        )
      : undefined;
  return { target, direct, candidates };
}

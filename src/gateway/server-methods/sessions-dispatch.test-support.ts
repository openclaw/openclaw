import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, vi } from "vitest";
import type {
  SessionsDispatchParams,
  SessionsMoveParams,
  SessionsReclaimParams,
} from "../../../packages/gateway-protocol/src/schema/session-placement.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import type { AgentHarness } from "../../agents/harness/types.js";
import { managedWorktrees } from "../../agents/worktrees/service.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { applySessionEntryOperation } from "../../config/sessions/session-accessor.sqlite-entry.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { NodeWorkerSupervisorNodeProof } from "../node-registry-private.js";
import { findCanonicalStoreMatch } from "../session-utils-store-selection.js";
import * as sessionStoreWorker from "../session-utils-store-worker.js";
import * as sessionStore from "../session-utils-store.js";
import type { GatewaySessionStoreTargetWithStore } from "../session-utils-store.types.js";
import { releaseGatewaySessionStoreFixture } from "../test/server-sessions-resources.test-helpers.js";
import { bindDeviceWorkerAvailability } from "../worker-environments/device-provider.js";
import { createNodeWorkerBundleTestNode } from "../worker-environments/node-worker-bundle.test-support.js";
import type { WorkerSessionPlacementRecord } from "../worker-environments/placement-store.js";
import { localPlacement } from "../worker-environments/placement-suite.test-support.js";
import type { GatewayRequestContext, RespondFn, SessionMutationAuthorization } from "./types.js";

const dispatchTestMocks = vi.hoisted(() => ({
  findLiveByOwner: vi.fn(),
  runCommandWithTimeout: vi.fn(),
  resolveTarget: vi.fn(),
}));

const sessionTargets = new WeakMap<GatewaySessionStoreTargetWithStore, Promise<string>>();
const tempDirs = useAutoCleanupTempDirTracker((cleanup) => {
  afterEach(async () => {
    for (const dir of tempDirs.dirs) {
      await releaseGatewaySessionStoreFixture(dir);
    }
    cleanup();
  });
});
afterEach(() => clearRuntimeConfigSnapshot());

export const getDispatchTestMocks = () => dispatchTestMocks;

beforeEach(() => {
  const readFixtureEntry: typeof sessionStore.loadGatewaySessionEntryReadOnlyAsync = async (
    key,
    opts,
    cfg,
  ) => {
    const target = await dispatchTestMocks.resolveTarget({
      cfg,
      key,
      ...opts,
      exactRead: true,
      readOnly: true,
    });
    const match = findCanonicalStoreMatch(target.store, target.storeKeys);
    return {
      ...target,
      cfg,
      entry: match?.entry,
      legacyKey: match?.key !== target.canonicalKey ? match?.key : undefined,
    };
  };
  vi.spyOn(sessionStore, "loadGatewaySessionEntryReadOnlyAsync").mockImplementation(
    readFixtureEntry,
  );
  vi.spyOn(sessionStoreWorker, "loadGatewaySessionEntryReadOnlyInWorker").mockImplementation(
    async (params) => {
      params.assertActive?.();
      return readFixtureEntry(params.key, params, params.cfg);
    },
  );
  vi.spyOn(managedWorktrees, "findLiveByOwner").mockImplementation(async (...args) =>
    dispatchTestMocks.findLiveByOwner(...args),
  );
});

vi.mock("../../process/exec.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../process/exec.js")>();
  return {
    ...actual,
    runCommandWithTimeout: dispatchTestMocks.runCommandWithTimeout,
  };
});

vi.mock("../session-utils.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../session-utils.js")>();
  return {
    ...actual,
    resolveGatewaySessionStoreTargetInWorker: async (
      params: Parameters<typeof actual.resolveGatewaySessionStoreTargetInWorker>[0],
    ) => {
      const target: GatewaySessionStoreTargetWithStore =
        await dispatchTestMocks.resolveTarget(params);
      if (!params.onSelected || target.capturedReadSource) {
        return target;
      }
      let prepared = sessionTargets.get(target);
      if (!prepared) {
        prepared = (async () => {
          const storePath = path.join(tempDirs.make("openclaw-dispatch-session-"), "sessions.json");
          for (const [sessionKey, entry] of Object.entries(target.store)) {
            // Synthetic setup rows must not start reclamation while the real
            // dispatch worker admits the seeded store for reading.
            await applySessionEntryOperation(
              { agentId: target.agentId, storePath, sessionKey },
              { kind: "fields", patch: entry },
              { fallbackEntry: entry, replaceEntry: true, skipMaintenance: true },
            );
          }
          return storePath;
        })();
        sessionTargets.set(target, prepared);
      }
      // Workspace admission retains the real worker's publication and physical source.
      return actual.resolveGatewaySessionStoreTargetInWorker({
        ...params,
        cfg: { ...params.cfg, session: { ...params.cfg.session, store: await prepared } },
      });
    },
  };
});

import { sessionDispatchHandlers } from "./sessions-dispatch.js";

export const getSessionDispatchHandler = () =>
  expectDefined(
    sessionDispatchHandlers["sessions.dispatch"],
    'sessionDispatchHandlers["sessions.dispatch"] test invariant',
  );

export const dispatchTestSessionKey = "agent:main:cloud-test";
export const dispatchTestSessionId = "session-cloud-test";

export function makeReclaimedPlacement(): Extract<
  WorkerSessionPlacementRecord,
  { state: "reclaimed" }
> {
  return {
    ...localPlacement(dispatchTestSessionId),
    sessionKey: dispatchTestSessionKey,
    state: "reclaimed",
    environmentId: "environment-previous",
    generation: 4,
    activeOwnerEpoch: 1,
    workspaceBaseManifestRef: "manifest-previous",
    remoteWorkspaceDir: "/worker/session-cloud-test",
    workerBundleHash: "c".repeat(64),
    lastTranscriptAckCursor: 3,
    lastLiveEventAckCursor: 2,
    updatedAtMs: 2,
    stateChangedAtMs: 2,
  };
}

export function makeFailedPlacement(): Extract<WorkerSessionPlacementRecord, { state: "failed" }> {
  return {
    ...makeReclaimedPlacement(),
    state: "failed",
    recoveryError: "gateway restarted during worker dispatch",
  };
}

type DispatchSessionEntry = Pick<
  SessionEntry,
  | "sessionId"
  | "deviceFolder"
  | "worktree"
  | "agentHarnessId"
  | "agentRuntimeOverride"
  | "archivedAt"
  | "modelSelectionLocked"
  | "providerOverride"
  | "modelOverride"
  | "permissionMode"
  | "sessionRoot"
  | "sandbox"
>;

export function makeSessionTarget(entry?: DispatchSessionEntry) {
  // Avoid inheriting a Codex harness registered by a sibling test.
  const store: Record<string, DispatchSessionEntry> = {};
  if (entry) {
    store[dispatchTestSessionKey] = {
      providerOverride: "anthropic",
      modelOverride: "claude-test",
      ...entry,
    };
  }
  return {
    agentId: "main",
    storePath: "/tmp/openclaw-agent.sqlite",
    canonicalKey: dispatchTestSessionKey,
    storeKeys: [dispatchTestSessionKey],
    store,
  };
}

export function makeDispatchTestContext(
  overrides: Partial<GatewayRequestContext> = {},
): GatewayRequestContext {
  const workerEnvironmentService = overrides.workerEnvironmentService ?? {
    get: () => undefined,
    readMachineShape: () => undefined,
    machineShapeVersion: () => 0,
    inventoryVersion: () => 0,
    supportsExecutionMode: () => true,
  };
  if (!overrides.workerEnvironmentService) {
    bindDeviceWorkerAvailability(workerEnvironmentService, async (deviceId) => {
      const observed = overrides.nodeRegistry?.get?.(deviceId);
      const node: NodeWorkerSupervisorNodeProof = {
        ...createNodeWorkerBundleTestNode(),
        nodeId: deviceId,
        connId: observed?.connId ?? `conn-${deviceId}`,
        pairingIdentity: observed?.pairingIdentity ?? `identity-${deviceId}`,
        pairingGeneration: observed?.pairingGeneration ?? `generation-${deviceId}`,
        workerHost: {
          enabled: true,
          capacity: { total: 2, available: 2 },
          capturedExecPolicy: true,
          promptContext: 1,
        },
        commands: observed?.commands ?? ["system.run", "codex.exec-server.stdio.v1"],
      };
      return { available: true, node };
    });
  }
  const context = {
    getSessionEventSubscriberConnIds: () => new Set(),
    getRuntimeConfig: () => ({
      cloudWorkers: {
        profiles: {
          test: { provider: "fake", region: "test", size: "small" },
        },
      },
    }),
    // Dispatch replies project runner state through the canonical fenced
    // reader; the default stub mirrors the placement's bound device as live.
    workerPlacementRunnerAvailabilityReader: {
      read: (placement: { state?: string; environmentId?: string | null }) => {
        if (placement.state !== "active" && placement.state !== "draining") {
          return undefined;
        }
        const environmentId = placement.environmentId ?? "";
        const service = workerEnvironmentService as {
          get?: (environmentId: string) => { nodeDeviceId?: string } | undefined;
        };
        const deviceId =
          service.get?.(environmentId)?.nodeDeviceId ??
          (environmentId.startsWith("device-environment-")
            ? environmentId.slice("device-environment-".length)
            : undefined);
        return {
          kind: "device",
          status: "available",
          ...(deviceId ? { deviceId } : {}),
        };
      },
    },
    ...overrides,
    workerEnvironmentService: workerEnvironmentService as never,
  } as unknown as GatewayRequestContext;
  setRuntimeConfigSnapshot(context.getRuntimeConfig());
  return context;
}

export async function invokeSessionDispatch(
  context: GatewayRequestContext,
  target: Omit<SessionsDispatchParams, "key" | "agentId"> = { profileId: "test" },
  sessionMutationAuthorization?: SessionMutationAuthorization,
  signal?: AbortSignal,
) {
  return invokeSessionMethod("dispatch", context, target, sessionMutationAuthorization, signal);
}

export async function invokeSessionMove(
  context: GatewayRequestContext,
  params: Omit<SessionsMoveParams, "key" | "agentId">,
  sessionMutationAuthorization?: SessionMutationAuthorization,
) {
  return invokeSessionMethod("move", context, params, sessionMutationAuthorization);
}

export async function invokeSessionReclaim(
  context: GatewayRequestContext,
  sessionMutationAuthorization?: SessionMutationAuthorization,
  params: Omit<SessionsReclaimParams, "key"> = {},
) {
  return invokeSessionMethod("reclaim", context, params, sessionMutationAuthorization);
}

async function invokeSessionMethod(
  method: "dispatch" | "move" | "reclaim",
  context: GatewayRequestContext,
  params: Record<string, unknown>,
  sessionMutationAuthorization?: SessionMutationAuthorization,
  signal?: AbortSignal,
) {
  const respond = vi.fn<RespondFn>();
  await expectDefined(
    sessionDispatchHandlers[`sessions.${method}`],
    `sessionDispatchHandlers["sessions.${method}"] test invariant`,
  )({
    signal,
    req: { id: `${method}-request` } as never,
    params: { key: dispatchTestSessionKey, ...params },
    respond,
    context,
    client: null,
    isWebchatConnect: () => false,
    sessionMutationAuthorization,
  });
  return respond;
}

export function createCodexDeviceHarness(): AgentHarness {
  return {
    id: "codex",
    label: "Codex",
    autoSelection: { providerIds: ["codex", "openai"] },
    cloudPlacement: {
      mode: "remote-exec",
      devicePlacement: {
        requiredNodeCommands: ["codex.exec-server.stdio.v1"],
        consumesWorkerSlot: false,
      },
    },
    supports: () => ({ supported: true, priority: 10 }),
    async runAttempt() {
      throw new Error("not used");
    },
  };
}

import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { ErrorCodes } from "../../../packages/gateway-protocol/src/index.js";
import { registerAgentHarness } from "../../agents/harness/registry.js";
import type { AgentHarness } from "../../agents/harness/types.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { replaceSessionEntrySync } from "../../config/sessions/session-accessor.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import {
  getActivePluginRegistry,
  resetPluginRuntimeStateForTest,
  setActivePluginRegistry,
} from "../../plugins/runtime.js";
import { sessionChanges } from "../../sessions/session-row-changes.js";
import {
  createOpenClawTestState,
  withOpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import { handleGatewayRequest } from "../server-methods.js";
import { resolveGatewaySessionStoreTargetInWorker } from "../session-utils-store-worker.js";
import { createWorkerPlacementMoveService } from "../worker-environments/placement-move-service.js";
import { FORCED_WORKER_ABANDONMENT_ERROR } from "../worker-environments/placement-record.js";
import type { WorkerSessionPlacementRecord } from "../worker-environments/placement-store.js";
import type { WorkerPlacementDispatchRequest } from "../worker-environments/service-contract.js";
import { expectRpcError, expectRpcResult } from "./rpc-response.test-support.js";
import { flushPendingSessionsChangedEvents } from "./session-change-event.js";
import {
  dispatchTestSessionId as sessionId,
  dispatchTestSessionKey as sessionKey,
  getDispatchTestMocks,
  getSessionDispatchHandler,
  invokeSessionDispatch as invoke,
  invokeSessionMove,
  invokeSessionReclaim,
  makeDispatchTestContext as makeContext,
  makeFailedPlacement as failedPlacementRecord,
  makeReclaimedPlacement as reclaimedPlacementRecord,
  makeSessionTarget as targetWithEntry,
  createCodexDeviceHarness,
} from "./sessions-dispatch.test-support.js";
import type { GatewayRequestContext, RespondFn } from "./types.js";

const mocks = getDispatchTestMocks();
const originalPluginRegistry = getActivePluginRegistry();
const worktree = { id: "worktree-1", branch: "openclaw/cloud-test", repoRoot: "/repo" };
const moveSource = { generation: 4, environmentId: "environment-previous", ownerEpoch: 1 };
const projectProfiles = { "github.com/acme/app": "test" };

beforeAll(async () => {
  const state = await createOpenClawTestState({
    layout: "state-only",
    label: "sessions-dispatch",
  });
  return state.cleanup;
});

function useWorktreeSession(
  entry: Partial<NonNullable<Parameters<typeof targetWithEntry>[0]>> = {},
  worktreePath?: string,
): void {
  mocks.resolveTarget.mockReturnValue(
    targetWithEntry({
      sessionId,
      ...entry,
      worktree: { ...worktree },
    }),
  );
  mocks.findLiveByOwner.mockReturnValue({
    id: "worktree-1",
    ownerKind: "session",
    ownerId: sessionKey,
    ...(worktreePath === undefined ? {} : { path: worktreePath }),
  });
}

function activePlacementRecord(): Extract<WorkerSessionPlacementRecord, { state: "active" }> {
  return {
    ...reclaimedPlacementRecord(),
    state: "active",
    recoveryError: null,
    terminalReason: null,
    terminalAtMs: null,
  };
}

function dispatchContext(
  dispatch: NonNullable<GatewayRequestContext["workerPlacementDispatchService"]>["dispatch"],
  overrides: Partial<GatewayRequestContext> = {},
): GatewayRequestContext {
  return makeContext({
    workerPlacementDispatchService: { dispatch },
    workerSessionPlacementService: { getMany: () => new Map() },
    ...overrides,
  });
}

function capturePlacementChanges() {
  const changes = vi.fn();
  onTestFinished(
    sessionChanges.subscribe((change) => {
      if ("sessionKey" in change && change.agentId === undefined) {
        changes(change);
      }
    }),
  );
  return changes;
}

function expectMoveResult(respond: RespondFn, state: string, generation: number) {
  expectRpcResult(respond, {
    ok: true,
    key: sessionKey,
    sessionId,
    placement: { state, generation },
  });
}

function expectDispatchError(
  respond: RespondFn,
  message: unknown,
  code: string = ErrorCodes.INVALID_REQUEST,
) {
  expectRpcError(respond, { code, message });
}

function reclaimActivePlacement(): WorkerSessionPlacementRecord {
  return { ...activePlacementRecord(), generation: 3, updatedAtMs: 1 };
}

function reclaimContext(
  placement: () => WorkerSessionPlacementRecord,
  reclaim: NonNullable<GatewayRequestContext["workerPlacementDispatchService"]>["reclaim"],
  overrides: Partial<GatewayRequestContext> = {},
) {
  return makeContext({
    ...overrides,
    workerPlacementDispatchService: { dispatch: vi.fn(), reclaim },
    workerSessionPlacementService: {
      getMany: () => new Map([[sessionId, placement()]]),
    },
  });
}

function expectReclaimed(respond: unknown, state = "reclaimed") {
  expectRpcResult(
    respond,
    expect.objectContaining({ ok: true, placement: expect.objectContaining({ state }) }),
  );
}

describe("sessions.dispatch", () => {
  beforeEach(() => {
    setActivePluginRegistry(createEmptyPluginRegistry(), "sessions-dispatch-test", "default");
    const codexHarness: AgentHarness = createCodexDeviceHarness();
    registerAgentHarness(codexHarness);
    vi.clearAllMocks();
    mocks.runCommandWithTimeout.mockResolvedValue({
      code: 1,
      stdout: "",
      stderr: "",
    });
    mocks.resolveTarget.mockReturnValue(targetWithEntry());
  });

  afterEach(() => {
    if (originalPluginRegistry) {
      setActivePluginRegistry(originalPluginRegistry, "sessions-dispatch-test-restore", "default");
    } else {
      resetPluginRuntimeStateForTest();
    }
  });

  it.each([
    { name: "unconfigured dispatcher", configured: false },
    { name: "missing session" },
    {
      name: "unconfigured profile",
      params: { profileId: "missing" },
      message: "cloud worker profile is not configured: missing",
    },
    {
      name: "blank profile",
      entry: { sessionId },
      params: { profileId: " " },
      message: "worker dispatch target is missing",
    },
    {
      name: "missing workspace",
      entry: { sessionId },
      message:
        "sessions.dispatch requires a session-owned worktree, repository workspace, or device folder",
    },
    {
      name: "archived session",
      entry: { sessionId, archivedAt: 2 },
      message: expect.stringContaining("archived"),
    },
  ])("rejects $name before dispatch", async ({ configured, entry, params, message }) => {
    mocks.resolveTarget.mockReturnValue(targetWithEntry(entry));
    const dispatch = vi.fn();
    const respond = await invoke(
      configured === false ? makeContext() : dispatchContext(dispatch),
      params,
    );
    expect(dispatch).not.toHaveBeenCalled();
    expectRpcError(respond, {
      code: ErrorCodes.INVALID_REQUEST,
      ...(message === undefined ? {} : { message }),
    });
  });

  it("rejects a per-project mapping to an unknown profile as invalid", async () => {
    useWorktreeSession({}, "/repo/worktree");
    mocks.runCommandWithTimeout.mockResolvedValue({
      code: 0,
      stdout: "https://github.com/acme/app.git\n",
      stderr: "",
    });
    const dispatch = vi.fn();

    const respond = await invoke(
      dispatchContext(dispatch, {
        getRuntimeConfig: () => ({
          cloudWorkers: {
            profiles: { test: { provider: "fake" } },
            projectProfiles: { "github.com/acme/app": "missing" },
          },
        }),
      }),
      {},
    );

    expect(dispatch).not.toHaveBeenCalled();
    expectRpcError(respond, {
      code: ErrorCodes.INVALID_REQUEST,
      message:
        "cloudWorkers.projectProfiles mapping github.com/acme/app references unconfigured profile missing",
    });
  });

  it.each([
    ["has no matching mapping", { code: 0, stdout: "https://github.com/acme/other.git\n" }],
    ["has no origin remote", { code: 1, stdout: "" }],
  ])("keeps explicit-profile behavior when the worktree %s", async (_label, gitResult) => {
    useWorktreeSession({}, "/repo/worktree");
    mocks.runCommandWithTimeout.mockResolvedValue({ ...gitResult, stderr: "" });
    const dispatch = vi.fn();

    const respond = await invoke(
      dispatchContext(dispatch, {
        getRuntimeConfig: () => ({
          cloudWorkers: {
            profiles: { test: { provider: "fake" } },
            projectProfiles: { ...projectProfiles },
          },
        }),
      }),
      {},
    );

    expect(dispatch).not.toHaveBeenCalled();
    expectDispatchError(respond, "worker dispatch target is missing");
  });

  it.each([["codex", "openai", "remote-exec"]] as const)(
    "rejects %s before allocation when its profile does not support the selected mode",
    async (runtime, provider, executionMode) => {
      mocks.resolveTarget.mockReturnValue(
        targetWithEntry({
          sessionId,
          agentRuntimeOverride: runtime,
          providerOverride: provider,
          modelOverride: "model-test",
          worktree: { ...worktree },
        }),
      );
      const dispatch = vi.fn();
      const respond = await invoke(
        dispatchContext(dispatch, {
          workerEnvironmentService: {
            supportsExecutionMode: (_profileId: string, mode: "worker-turn" | "remote-exec") =>
              mode !== executionMode,
          } as never,
        }),
      );

      expect(dispatch).not.toHaveBeenCalled();
      expectDispatchError(
        respond,
        `runtime ${runtime} requires a cloud worker provider that supports ${executionMode}; choose a compatible provider, or select an agent/model route with agentRuntime.id "openclaw"`,
      );
    },
  );

  it("moves an abandoned session back to the Gateway with exact-source CAS", async () => {
    useWorktreeSession();
    const move = vi.fn().mockResolvedValue({ state: "local", generation: 7 });
    const source = { ...moveSource };
    const placement = {
      ...failedPlacementRecord(),
      recoveryError: FORCED_WORKER_ABANDONMENT_ERROR,
    };

    const respond = await invokeSessionMove(
      makeContext({
        workerPlacementDispatchService: { dispatch: vi.fn(), move } as never,
        workerSessionPlacementService: {
          getMany: () => new Map([[sessionId, placement]]),
        },
      }),
      {
        expected: source,
        target: { kind: "gateway" },
        abandonSource: true,
      },
    );

    expect(move).toHaveBeenCalledWith(
      {
        sessionId,
        sessionKey,
        agentId: "main",
        source,
        target: { kind: "gateway" },
        abandonSource: true,
      },
      expect.any(Function),
      undefined,
    );
    expectMoveResult(respond, "local", 7);
  });

  it("resolves a worker move through the canonical destination owner", async () => {
    useWorktreeSession();
    const move = vi.fn().mockResolvedValue({ state: "active", generation: 12 });

    await invokeSessionMove(
      makeContext({
        workerPlacementDispatchService: { dispatch: vi.fn(), move } as never,
        workerSessionPlacementService: {
          getMany: () => new Map([[sessionId, activePlacementRecord()]]),
        },
      }),
      {
        expected: { ...moveSource },
        target: { kind: "profile", profileId: "test", machineClass: "beast", os: "os-b" },
      },
    );

    expect(move).toHaveBeenCalledWith(
      expect.objectContaining({
        target: { kind: "profile", profileId: "test", machineClass: "beast", os: "os-b" },
      }),
      expect.any(Function),
      undefined,
    );
  });

  it.each([
    { state: "local", recoveryError: null, abandonSource: undefined },
    { state: "failed", recoveryError: "worker failed", abandonSource: true },
    { state: "failed", recoveryError: FORCED_WORKER_ABANDONMENT_ERROR, abandonSource: undefined },
  ] as const)(
    "rejects a $state move without an explicit forced-abandonment retry",
    async (source) => {
      mocks.resolveTarget.mockReturnValue(targetWithEntry({ sessionId }));
      const move = vi.fn();

      const respond = await invokeSessionMove(
        makeContext({
          workerPlacementDispatchService: { dispatch: vi.fn(), move } as never,
          workerSessionPlacementService: {
            getMany: () =>
              new Map([[sessionId, { ...failedPlacementRecord(), ...source } as never]]),
          },
        }),
        {
          expected: { ...moveSource },
          target: { kind: "gateway" },
          ...(source.abandonSource ? { abandonSource: true } : {}),
        },
      );

      expect(move).not.toHaveBeenCalled();
      expectDispatchError(respond, `session cannot move from placement ${source.state}`);
    },
  );

  it.each([
    [
      "fake",
      "failed",
      "cloud worker environment must be stopped before redispatch; use Stop cloud worker",
    ],
    [
      "device",
      "attached",
      "device worker placement must be abandoned before redispatch; use Continue on Gateway",
    ],
    [
      "unknown",
      "unavailable",
      "cloud worker environment must be stopped before redispatch; use Stop cloud worker",
    ],
  ])(
    "rejects failed-placement redispatch while its %s environment remains live",
    async (providerId, state, message) => {
      mocks.resolveTarget.mockReturnValue(targetWithEntry({ sessionId }));
      const dispatch = vi.fn();

      const respond = await invoke(
        dispatchContext(dispatch, {
          workerEnvironmentService: {
            readMachineShape: () => undefined,
            get: vi.fn(() => {
              if (state === "unavailable") {
                throw new Error("environment inventory unavailable");
              }
              return { state, leaseId: "lease-previous", ownerEpoch: 1, providerId };
            }),
            supportsExecutionMode: () => true,
          } as never,
          workerSessionPlacementService: {
            getMany: () => new Map([[sessionId, failedPlacementRecord()]]),
          },
        }),
      );

      expect(dispatch).not.toHaveBeenCalled();
      expectDispatchError(respond, message);
    },
  );

  it("rejects sessions assigned to a runtime without cloud placement support", async () => {
    const runtimeId = "test-harness";
    const modelRef = "anthropic/claude-test";
    mocks.resolveTarget.mockReturnValue(
      targetWithEntry({
        sessionId,
        providerOverride: "anthropic",
        modelOverride: "claude-test",
        worktree: { ...worktree },
      }),
    );
    const dispatch = vi.fn();
    const respond = await invoke(
      dispatchContext(dispatch, {
        getRuntimeConfig: () => ({
          cloudWorkers: {
            profiles: {
              test: { provider: "fake", region: "test", size: "small" },
            },
          },
          agents: {
            defaults: {
              models: {
                [modelRef]: { agentRuntime: { id: runtimeId } },
              },
            },
          },
        }),
      }),
    );

    expect(dispatch).not.toHaveBeenCalled();
    expectDispatchError(respond, expect.stringContaining(runtimeId));
  });

  it("classifies workspace preflight rejection as an invalid request", async () => {
    useWorktreeSession();
    const dispatch = vi.fn().mockRejectedValue(
      Object.assign(new Error("Cloud workspace inventory exceeds its entry limit"), {
        code: "invalid_state",
      }),
    );

    const respond = await invoke(dispatchContext(dispatch));

    expectDispatchError(respond, "Cloud workspace inventory exceeds its entry limit");
  });

  it.each(["test", "cloud"])(
    "dispatches a saved %s profile and projects placement",
    async (profileId) => {
      useWorktreeSession(
        {
          agentRuntimeOverride: "openclaw",
          permissionMode: "workspace",
          sessionRoot: "/repo/worktree",
        },
        "/repo/worktree",
      );
      const dispatchedPlacement: WorkerSessionPlacementRecord = {
        ...activePlacementRecord(),
        environmentId: "environment-1",
        generation: 5,
        activeOwnerEpoch: 2,
      };
      const provisioning: WorkerSessionPlacementRecord = {
        ...reclaimedPlacementRecord(),
        state: "provisioning",
        activeOwnerEpoch: null,
        workspaceBaseManifestRef: null,
        remoteWorkspaceDir: null,
        workerBundleHash: null,
        lastTranscriptAckCursor: null,
        lastLiveEventAckCursor: null,
        terminalReason: null,
        terminalAtMs: null,
      };
      const dispatch = vi.fn(
        async (
          _request: WorkerPlacementDispatchRequest,
          onTransition?: (placement: WorkerSessionPlacementRecord) => void,
        ) => {
          for (const state of [
            "requested",
            "provisioning",
            "syncing",
            "starting",
            "active",
          ] as const) {
            onTransition?.({ ...dispatchedPlacement, state } as WorkerSessionPlacementRecord);
          }
          return dispatchedPlacement;
        },
      );
      const context = dispatchContext(dispatch, {
        getRuntimeConfig: () => ({
          cloudWorkers: {
            profiles: {
              test: { provider: "fake" },
              mapped: { provider: "fake" },
              cloud: {
                provider: "crabbox",
                install: "bundle",
                suspendAfter: "45m",
                settings: {
                  provider: "aws",
                  target: "linux",
                  class: "standard",
                  ttl: "8h",
                  idleTimeout: "45m",
                  warmImage: true,
                },
              },
            },
            projectProfiles: { "github.com/acme/app": "mapped" },
          },
        }),
        getSessionEventSubscriberConnIds: () => new Set(),
        workerSessionPlacementService: { getMany: () => new Map([[sessionId, provisioning]]) },
      });
      const changes = capturePlacementChanges();
      const respond = await invoke(context, { profileId, machineClass: "large", os: "os-a" });
      expect(mocks.runCommandWithTimeout).not.toHaveBeenCalled();

      expect(dispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId,
          sessionKey,
          agentId: "main",
          executionMode: "remote-exec",
          profileId,
          machineClass: "large",
          os: "os-a",
          devicePlacement: {
            requiredNodeCommands: [],
            consumesWorkerSlot: false,
            sandboxExec: true,
          },
        }),
        expect.any(Function),
        expect.any(Function),
        undefined,
      );
      expect(changes.mock.calls).toEqual(Array.from({ length: 5 }, () => [{ sessionKey }]));
      expectRpcResult(
        respond,
        expect.objectContaining({
          ok: true,
          key: sessionKey,
          sessionId,
          placement: expect.objectContaining({
            state: "active",
            environmentId: "environment-1",
            activeOwnerEpoch: 2,
          }),
        }),
      );
    },
  );
  it("requires admin before resolving a configured project profile", async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const cfg = {
        session: { store: state.statePath("sessions.json") },
        cloudWorkers: {
          profiles: { mapped: { provider: "fake" } },
          projectProfiles: { "github.com/acme/app": "mapped" },
        },
      };
      setRuntimeConfigSnapshot(cfg);
      replaceSessionEntrySync(
        { agentId: "main", sessionKey, storePath: cfg.session.store },
        {
          sessionId,
          updatedAt: 1,
          providerOverride: "anthropic",
          modelOverride: "claude-test",
          worktree: { ...worktree },
        },
      );
      mocks.resolveTarget.mockImplementation(resolveGatewaySessionStoreTargetInWorker);
      mocks.findLiveByOwner.mockReturnValue({
        id: "worktree-1",
        ownerKind: "session",
        ownerId: sessionKey,
        path: "/repo/worktree",
      });
      mocks.runCommandWithTimeout.mockResolvedValue({
        code: 0,
        stdout: "git@github.com:Acme/App.git\n",
        stderr: "",
      });
      const dispatch = vi.fn().mockResolvedValue(activePlacementRecord());
      const context = dispatchContext(dispatch, {
        getRuntimeConfig: () => cfg,
        logGateway: { warn: vi.fn() } as never,
      });
      const controller = new AbortController();
      const request = async (scope: "operator.write" | "operator.admin") => {
        const respond = vi.fn();
        await handleGatewayRequest({
          signal: controller.signal,
          req: {
            type: "req",
            id: `configured-default-${scope}`,
            method: "sessions.dispatch",
            params: { key: sessionKey },
          },
          respond,
          client: {
            connId: `conn-${scope}`,
            connect: {
              role: "operator",
              scopes: [scope],
              client: { id: "test", version: "1", platform: "test", mode: "test" },
              minProtocol: 1,
              maxProtocol: 1,
            },
          } as Parameters<typeof handleGatewayRequest>[0]["client"],
          isWebchatConnect: () => false,
          context,
          extraHandlers: { "sessions.dispatch": getSessionDispatchHandler() },
        });
        return respond;
      };

      const writeRespond = await request("operator.write");

      expectRpcError(writeRespond, {
        code: ErrorCodes.FORBIDDEN,
        details: {
          code: "MISSING_SCOPE",
          missingScope: "operator.admin",
          requiredScopes: ["operator.admin"],
        },
      });
      expect(mocks.resolveTarget).not.toHaveBeenCalled();
      expect(mocks.runCommandWithTimeout).not.toHaveBeenCalled();
      expect(dispatch).not.toHaveBeenCalled();

      const adminRespond = await request("operator.admin");

      expect(mocks.runCommandWithTimeout).toHaveBeenCalledWith(
        ["git", "-C", "/repo/worktree", "config", "--get", "remote.origin.url"],
        { timeoutMs: 4_000, env: { GIT_NO_LAZY_FETCH: "1" } },
      );
      expect(dispatch).toHaveBeenCalledWith(
        expect.objectContaining({ profileId: "mapped" }),
        expect.any(Function),
        expect.any(Function),
        controller.signal,
      );
      expectRpcResult(
        adminRespond,
        expect.objectContaining({
          ok: true,
          key: sessionKey,
          sessionId,
          placement: expect.objectContaining({ state: "active" }),
        }),
      );
    });
  });
  it.each([
    { name: "starts an active abandonment", joined: false },
    { name: "joins an exact draining abandonment retry", joined: true },
  ])("$name and returns the committed local placement", async ({ joined }) => {
    useWorktreeSession({ agentRuntimeOverride: "openclaw" });
    const source = { ...moveSource };
    const active = activePlacementRecord();
    const draining = { ...active, state: "draining" as const, generation: 5 };
    const existing = joined ? draining : active;
    const local = {
      ...active,
      state: "local" as const,
      generation: 9,
      environmentId: null,
      activeOwnerEpoch: null,
      turnClaim: null,
    };
    const recordPlacementMoveError = vi.fn();
    const validateAbandonSource = vi.fn();
    const intent = {
      operationId: "move:v1:rpc-abandon",
      sessionId,
      source,
      target: { kind: "gateway" as const },
      abandonSource: true,
      lastError: null,
      createdAtMs: 1,
      updatedAtMs: 1,
    };
    const moves = createWorkerPlacementMoveService({
      placements: {
        beginPlacementMove: async () => ({ intent, placement: draining, joined }),
        getWithMoveAsync: async () => ({ placement: existing, move: joined ? intent : undefined }),
        getPlacementMoveAsync: async () => (joined ? intent : undefined),
        recordPlacementMoveError,
      } as never,
      environments: { get: () => undefined },
      runMoveBarrier: async (params) => {
        const begun = await params.begin();
        if (params.sourceDisposition !== "abandon") {
          throw new Error("placement move interrupted");
        }
        return begun;
      },
      dispatch: vi.fn(),
      reclaimSource: vi.fn(),
      validateAbandonSource,
      abandonSource: vi.fn(async () => local as never),
      resolveDestination: vi.fn(),
    });

    const context = makeContext({
      getSessionEventSubscriberConnIds: () => {
        throw new Error("session subscribers unavailable");
      },
      workerPlacementDispatchService: { dispatch: vi.fn(), move: moves.move } as never,
      workerSessionPlacementService: {
        getMany: () => new Map([[sessionId, existing]]),
      },
    });
    const changes = capturePlacementChanges();
    const respond = await invokeSessionMove(context, {
      expected: source,
      target: { kind: "gateway" },
      abandonSource: true,
    });

    expectMoveResult(respond, "local", 9);
    expect(validateAbandonSource).toHaveBeenCalledTimes(joined ? 0 : 1);
    expect(changes.mock.calls).toEqual([[{ sessionKey }], [{ sessionKey }]]);
    expect(recordPlacementMoveError).not.toHaveBeenCalled();
  });
  describe("sessions.reclaim", () => {
    beforeEach(() => useWorktreeSession());
    it("returns an unchanged reclaimed placement without publishing a change", async () => {
      const reclaimed = reclaimedPlacementRecord();
      const reclaim = vi.fn().mockResolvedValue(reclaimed);
      const context = reclaimContext(() => reclaimed, reclaim);
      const changes = capturePlacementChanges();
      const respond = await invokeSessionReclaim(context);

      expect(reclaim).toHaveBeenCalledWith(
        {
          sessionId,
          sessionKey,
          agentId: "main",
        },
        undefined,
      );
      expectReclaimed(respond);
      expect(changes).not.toHaveBeenCalled();
    });

    it("passes discard consent to the reclaim owner only when the Stop request carries it", async () => {
      const reclaimed = reclaimedPlacementRecord();
      const reclaim = vi.fn().mockResolvedValue(reclaimed);
      await invokeSessionReclaim(
        reclaimContext(() => reclaimed, reclaim),
        undefined,
        {
          discardUnsaved: { expectedGeneration: 4 },
        },
      );

      expect(reclaim).toHaveBeenCalledExactlyOnceWith(
        { sessionId, sessionKey, agentId: "main", discardUnsaved: { expectedGeneration: 4 } },
        undefined,
      );
    });

    it("delegates a failed placement's local recovery to the reclaim owner", async () => {
      const failed = {
        ...reclaimedPlacementRecord(),
        state: "failed",
        environmentId: null,
        activeOwnerEpoch: null,
        workspaceBaseManifestRef: null,
        remoteWorkspaceDir: null,
        workerBundleHash: null,
        recoveryError: "device worker is offline",
        terminalReason: "device worker is offline",
      } as WorkerSessionPlacementRecord;
      const local = {
        ...failed,
        state: "local",
        generation: failed.generation + 1,
        recoveryError: null,
        terminalReason: null,
        terminalAtMs: null,
      } as WorkerSessionPlacementRecord;
      const reclaim = vi.fn().mockResolvedValue(local);
      const recovery = { recoverToGateway: { expectedGeneration: failed.generation } };
      const respond = await invokeSessionReclaim(
        reclaimContext(() => failed, reclaim),
        undefined,
        recovery,
      );

      expect(reclaim).toHaveBeenCalledExactlyOnceWith(
        {
          sessionId,
          sessionKey,
          agentId: "main",
          ...recovery,
        },
        undefined,
      );
      expectReclaimed(respond, "local");
    });

    it("does not let session change reporting failure replace a committed reclaim", async () => {
      const context = reclaimContext(
        reclaimActivePlacement,
        vi.fn().mockResolvedValue(reclaimedPlacementRecord()),
        {
          getSessionEventSubscriberConnIds: () => {
            throw new Error("session subscribers unavailable");
          },
        },
      );

      const changes = capturePlacementChanges();
      const respond = await invokeSessionReclaim(context);

      expectReclaimed(respond);
      expect(changes).toHaveBeenCalledExactlyOnceWith({ sessionKey });
    });

    it.each(["success", "persisted failure"] as const)(
      "publishes a %s placement change to another session subscriber",
      async (outcome) => {
        await withOpenClawTestState({ scenario: "minimal" }, async () => {
          let placement = reclaimActivePlacement();
          const reclaimError = new Error("worker teardown failed after committing placement");
          const reclaim = vi.fn(async () => {
            if (outcome === "persisted failure") {
              placement = {
                ...placement,
                state: "failed",
                generation: placement.generation + 1,
                updatedAtMs: placement.updatedAtMs + 1,
                recoveryError: reclaimError.message,
              } as WorkerSessionPlacementRecord;
              throw reclaimError;
            }
            placement = reclaimedPlacementRecord();
            return placement;
          });
          const context = reclaimContext(() => placement, reclaim, {
            broadcastToConnIds: vi.fn(),
            getSessionEventSubscriberConnIds: () => new Set(["another-client"]),
          });
          const cfg = context.getRuntimeConfig();
          setRuntimeConfigSnapshot(cfg, cfg);

          try {
            const changes = capturePlacementChanges();
            const respond = await invokeSessionReclaim(context);

            expect(respond).toHaveBeenCalledWith(
              outcome === "success",
              outcome === "success" ? expect.objectContaining({ ok: true }) : undefined,
              outcome === "success"
                ? undefined
                : expect.objectContaining({ message: reclaimError.message }),
            );
            await flushPendingSessionsChangedEvents(context);
            expect(context.broadcastToConnIds).toHaveBeenCalledExactlyOnceWith(
              "sessions.changed",
              expect.objectContaining({ reason: "reclaim", sessionKey }),
              new Set(["another-client"]),
              expect.objectContaining({ agentId: "main", dropIfSlow: true }),
            );
            expect(changes).toHaveBeenCalledExactlyOnceWith({ sessionKey });
          } finally {
            await flushPendingSessionsChangedEvents(context);
          }
        });
      },
    );
  });
});

describe("device-folder placement constraints", () => {
  beforeEach(() => {
    mocks.resolveTarget.mockReturnValue(
      targetWithEntry({
        sessionId,
        deviceFolder: { deviceId: "folder-node", path: "/existing/non-git" },
      }),
    );
  });
  it.each([{ autoDevice: true as const }, { deviceId: "other-node" }, { profileId: "test" }, {}])(
    "rejects a non-pinned dispatch %j before provisioning",
    async (target) => {
      const dispatch = vi.fn();
      const respond = await invoke(dispatchContext(dispatch), target);
      expectDispatchError(respond, expect.stringContaining("dispatch explicitly to that device"));
      expect(dispatch).not.toHaveBeenCalled();
    },
  );
  it.each([false, true])("refuses Move/Continue on Gateway (abandon=%s)", async (abandon) => {
    const move = vi.fn();
    const respond = await invokeSessionMove(
      makeContext({
        workerPlacementDispatchService: { dispatch: vi.fn(), move },
        workerSessionPlacementService: { getMany: () => new Map() },
      }),
      {
        expected: { generation: 1, environmentId: "node-environment", ownerEpoch: 1 },
        target: { kind: "gateway" },
        ...(abandon ? { abandonSource: true as const } : {}),
      },
    );
    expectDispatchError(respond, expect.stringContaining("cannot move or Continue on Gateway"));
    expect(move).not.toHaveBeenCalled();
  });
  it("refuses recovery onto the Gateway before reclaim", async () => {
    const reclaim = vi.fn();
    const respond = await invokeSessionReclaim(
      reclaimContext(reclaimActivePlacement, reclaim),
      undefined,
      { recoverToGateway: { expectedGeneration: 3 } },
    );
    expectDispatchError(respond, expect.stringContaining("recovery to Gateway is unavailable"));
    expect(reclaim).not.toHaveBeenCalled();
  });
});

describe("required-sandbox placement", () => {
  beforeEach(() => {
    mocks.resolveTarget.mockReturnValue(targetWithEntry({ sessionId, sandbox: "required" }));
  });
  const getRuntimeConfig = () => ({
    cloudWorkers: {
      profiles: { paired: { provider: "device", settings: { device: "device-1" } } },
    },
  });
  it.each([{ autoDevice: true as const }, { deviceId: "device-1" }, { profileId: "paired" }])(
    "refuses a paired-device dispatch %j before provisioning",
    async (target) => {
      const dispatch = vi.fn();
      const respond = await invoke(
        dispatchContext(dispatch, { getRuntimeConfig } as never),
        target,
      );
      expectDispatchError(respond, expect.stringContaining("requires a sandbox"));
      expect(dispatch).not.toHaveBeenCalled();
    },
  );
  it("refuses a repository default profile on a paired device", async () => {
    useWorktreeSession({ sandbox: "required" }, "/repo/worktree");
    mocks.runCommandWithTimeout.mockResolvedValue({
      code: 0,
      stdout: "https://github.com/acme/app.git\n",
      stderr: "",
    });
    const dispatch = vi.fn();
    const respond = await invoke(
      dispatchContext(dispatch, {
        getRuntimeConfig: () => ({
          cloudWorkers: {
            ...getRuntimeConfig().cloudWorkers,
            projectProfiles: { "github.com/acme/app": "paired" },
          },
        }),
      } as never),
      {},
    );
    expectDispatchError(respond, expect.stringContaining("requires a sandbox"));
    expect(dispatch).not.toHaveBeenCalled();
  });
  it.each([
    { kind: "device" as const, deviceId: "device-1" },
    { kind: "profile" as const, profileId: "paired" },
  ])("refuses a move onto a paired device: %j", async (target) => {
    const move = vi.fn();
    const respond = await invokeSessionMove(
      makeContext({
        getRuntimeConfig,
        workerPlacementDispatchService: { dispatch: vi.fn(), move },
        workerSessionPlacementService: { getMany: () => new Map() },
      } as never),
      {
        expected: { generation: 1, environmentId: "cloud-environment", ownerEpoch: 1 },
        target,
      },
    );
    expectDispatchError(respond, expect.stringContaining("requires a sandbox"));
    expect(move).not.toHaveBeenCalled();
  });
});

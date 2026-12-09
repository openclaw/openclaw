/** Shared Gateway admission fixture for spawn and cancellation proofs. */
// Preserve module setup before modules that consume it.
// oxfmt-ignore
import { cleanupPreparedModelRuntimeHarness, getPreparedModelRuntimeMocks, resetPreparedModelRuntimeHarness } from "../../prepared-model-runtime.test-harness.js";
import { afterEach, beforeEach, expect, vi } from "vitest";
import {
  clearConfigCache,
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
  type OpenClawConfig,
} from "../../../config/config.js";
import {
  loadSessionEntry,
  upsertSessionEntryCore,
} from "../../../config/sessions/session-accessor.js";
import type { GatewayOperatorRoleDefinition } from "../../../config/types.gateway.js";
import { createAgentRuntimeApprovalAuthorityValidator } from "../../../gateway/agent-runtime-approval-authority.js";
import { readAgentRuntimeExecutionLineage } from "../../../gateway/agent-runtime-execution-lineage.js";
import type { AgentRuntimeIdentity } from "../../../gateway/agent-runtime-identity-token.js";
import { callGateway } from "../../../gateway/call.js";
import { createGatewayInstanceRuntime } from "../../../gateway/server-instance-runtime.js";
import { registerGatewayLifecycleRuntime } from "../../../gateway/server-lifecycle-runtime-context.js";
import { createRequestGatewayMethodRegistry } from "../../../gateway/server-methods.js";
import type { GatewayRequestContext } from "../../../gateway/server-methods/types.js";
import {
  loadGatewayModelCatalogSnapshot,
  readPreparedGatewayModelCatalog,
} from "../../../gateway/server-model-catalog.js";
import { GatewayScheduler } from "../../../infra/gateway-scheduler.js";
import {
  bindLegacyPluginSdkResourceHost,
  LegacyPluginSdkResourceHost,
} from "../../../plugins/legacy-sdk-resource-host.js";
import { getActivePluginRegistry } from "../../../plugins/runtime.js";
import { getRpcSource } from "../../../sessions/session-controller.rpc-sources.js";
import { prepareUserProfileCatalog } from "../../../state/user-profile-list.js";
import { ensureProfileForEmail } from "../../../state/user-profiles.js";
import { createTestRegistry } from "../../../test-utils/channel-plugins.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../../../test-utils/openclaw-test-state.js";
import type { AdmittedRunOperatorAuthority } from "../../admitted-run-context.js";
import { prepareOperatorModelPolicy } from "../../operator-model-policy.js";
import { refreshPreparedModelRuntimeSnapshots } from "../../prepared-model-runtime.js";
import { ModelRegistry } from "../../sessions/model-registry.js";
import { runSubagentAnnounceFlow } from "../announce/subagent-announce.js";
import { observeRootWork } from "../registry/subagent-registry.browser-cleanup.test-support.js";
import { settleSubagentRegistryPersistenceWork } from "../registry/subagent-registry.persistence.test-support.js";
import { resetSubagentRegistryForTests } from "../registry/subagent-registry.test-helpers.js";
import { createHeldModelRun } from "./subagent-spawn.held-model-run.test-support.js";
import { readBoundExecutionState } from "./subagent-spawn.production-boundary.diagnostics.test-support.js";
import {
  createEmbeddedRunWaiter,
  createSpawnBoundaryParent,
  createSpawnOperatorSource,
} from "./subagent-spawn.production-boundary.test-support.js";
import { createSpawnBoundaryConfig, throwBoundFailures } from "./subagent-spawn.test-helpers.js";

vi.mock("../announce/subagent-announce.js", { spy: true });
vi.mock("../../../gateway/call.js", { spy: true });
vi.mock("../registry/subagent-registry-state.js", { spy: true });

const runEmbeddedAgent = vi.hoisted(() =>
  vi.fn<typeof import("../../embedded-agent.js").runEmbeddedAgent>(),
);

// mock-isolation: the Gateway boundary fixture replaces the embedded producer while using real control owners.
vi.mock("../../embedded-agent.js", async () => {
  const { abortEmbeddedAgentRun } = await import("../../embedded-agent-runner/runs.js");
  const { waitForSessionRunEnd } =
    await import("../../../sessions/session-controller.native-runtime.js");
  const { isSessionRunActive } = await import("../../../sessions/session-controller.queries.js");
  return {
    abortEmbeddedAgentRun,
    isSessionRunActive,
    runEmbeddedAgent,
    waitForSessionRunEnd,
  };
});

export function installSpawnBoundaryFixture() {
  const parentSessionKey = "agent:main:subagent:production-boundary-parent";
  const parentRunId = "production-boundary-parent";
  let state: OpenClawTestState;
  let stateDir = "";
  let runtimeConfig: OpenClawConfig;
  let settleRootWork: ReturnType<typeof observeRootWork>;
  let releaseProfileCatalog: (() => void) | undefined;
  const gatewayResources: LegacyPluginSdkResourceHost[] = [];

  async function writeTestConfig(maxChildrenPerAgent?: number) {
    const config = createSpawnBoundaryConfig(stateDir, maxChildrenPerAgent);
    await state.writeConfig(config);
    clearConfigCache();
    setRuntimeConfigSnapshot(config);
    return config;
  }

  async function createBoundParent(
    operatorAuthority?: AdmittedRunOperatorAuthority,
    settings: { maxChildrenPerAgent?: number; guestProfileId?: string } = {},
  ) {
    const { maxChildrenPerAgent, guestProfileId } = settings;
    if (maxChildrenPerAgent !== undefined) {
      runtimeConfig = await writeTestConfig(maxChildrenPerAgent);
    }
    if (guestProfileId) {
      await upsertSessionEntryCore(
        { agentId: "main", sessionKey: parentSessionKey },
        {
          sessionId: "parent-session",
          sandbox: "required",
          createdActor: { type: "human", source: "profile", id: guestProfileId },
        },
      );
    }
    return await createSpawnBoundaryParent({
      stateDir,
      parentSessionKey,
      parentRunId,
      operatorAuthority,
      // These guest scenarios start with an authenticated human request, not just
      // an execution grant. Keep its causal facts separate from selected authority.
      requesterOrigin: guestProfileId
        ? { sessionKey: parentSessionKey, operatorProfileId: guestProfileId }
        : undefined,
    });
  }

  async function createBoundGateway(bound: Awaited<ReturnType<typeof createBoundParent>>) {
    const sdkHost = new LegacyPluginSdkResourceHost();
    sdkHost.bindScheduler(new GatewayScheduler());
    bindLegacyPluginSdkResourceHost(bound.resolveGatewayContext, sdkHost);
    gatewayResources.push(sdkHost);
    await refreshPreparedModelRuntimeSnapshots(bound.cfg, {
      gatewayLifecycle: true,
      catalogMode: "static",
      allowGatewaySubagentBinding: true,
      defaultWorkspaceDir: stateDir,
    });
    const context = bound.context as unknown as GatewayRequestContext;
    context.addChatRun = context.chatRunState.registry.add;
    context.removeChatRun = context.chatRunState.registry.remove;
    context.loadGatewayModelCatalogSnapshot = (request) =>
      loadGatewayModelCatalogSnapshot({ ...request, getConfig: () => bound.cfg });
    context.loadGatewayModelCatalog = async (request) =>
      (await context.loadGatewayModelCatalogSnapshot(request)).entries;
    context.readPreparedGatewayModelCatalog = (request) =>
      readPreparedGatewayModelCatalog({ ...request, getConfig: () => bound.cfg });
    const validateRuntimeAuthority = createAgentRuntimeApprovalAuthorityValidator();
    const identities: AgentRuntimeIdentity[] = [];
    context.validateAgentRuntimeApprovalAuthority = (identity) => {
      identities.push(identity);
      return validateRuntimeAuthority(identity);
    };
    const methodRegistry = createRequestGatewayMethodRegistry();
    const instanceRuntime = createGatewayInstanceRuntime({
      getContext: () => context,
      getMethodRegistry: () => methodRegistry,
      isDispatchAvailable: () => true,
    });
    // This fixture stands in for the listening Gateway, which owns the process lifecycle runtime.
    const releaseLifecycleRuntime = registerGatewayLifecycleRuntime(instanceRuntime.lifecycle);
    const runtime = {
      ...instanceRuntime,
      close: () => {
        instanceRuntime.close();
        releaseLifecycleRuntime();
      },
    };
    context.createAgentTurnFacade = runtime.createAgentTurnFacade;
    context.lifecycleRuntime = runtime.lifecycle;
    vi.spyOn(runtime.lifecycle, "waitForAgent").mockResolvedValue({ status: "pending" });
    context.getGatewayMethodRegistry = () => methodRegistry;
    return { context, runtime, identities, readAgentRuntimeExecutionLineage };
  }

  const waitForEmbeddedRun = createEmbeddedRunWaiter(runEmbeddedAgent);
  const holdModelRun = createHeldModelRun(runEmbeddedAgent);
  type BoundParent = Awaited<ReturnType<typeof createBoundParent>>;

  function readSession(bound: BoundParent, sessionKey = parentSessionKey) {
    return loadSessionEntry({ storePath: bound.storePath, sessionKey });
  }

  async function closeBoundGateway(
    bound: Awaited<ReturnType<typeof createBoundParent>>,
    runtime: Awaited<ReturnType<typeof createBoundGateway>>["runtime"],
    childRunId?: string,
    releaseQueuedAuthority?: () => void,
  ) {
    const failures: unknown[] = [];
    try {
      bound.execution.beginClose();
      await vi.waitFor(
        () => {
          expect(bound.execution.hasPendingWork).toBe(false);
          if (childRunId) {
            expect(getRpcSource(childRunId)).toBeUndefined();
          }
          // Fence new work in the same turn that observes idle; never start an unbounded drain.
          return bound.execution.drain();
        },
        { timeout: 15_000 },
      );
    } catch (cause) {
      failures.push(
        new Error(
          `Gateway fixture cleanup failed: ${JSON.stringify(readBoundExecutionState(bound, childRunId))}`,
          { cause },
        ),
      );
    }
    for (const close of [
      () => runtime.close(),
      ...(releaseQueuedAuthority ? [releaseQueuedAuthority] : []),
      () => bound.admission.close(),
      () => bound.parent.cleanup(),
    ]) {
      try {
        close();
      } catch (error) {
        failures.push(error);
      }
    }
    return failures;
  }

  async function createGuestParent(audit = true) {
    const guestRole = {
      scopes: ["operator.sessions.write"],
      agents: ["main"],
      sessions: { others: "none" },
      sandbox: "required",
    } satisfies GatewayOperatorRoleDefinition;
    runtimeConfig = {
      ...runtimeConfig,
      logging: { audit: { enabled: audit, executionIdentity: audit } },
      gateway: { roles: { default: "guest", definitions: { guest: guestRole } } },
    };
    await state.writeConfig(runtimeConfig);
    clearConfigCache();
    setRuntimeConfigSnapshot(runtimeConfig);
    const modelPolicy = prepareOperatorModelPolicy({
      cfg: runtimeConfig,
      policy: { sourceAgent: "main", allow: ["custom/test-model"] },
    });
    const guest = ensureProfileForEmail("spawn-guest@example.test");
    releaseProfileCatalog = (await prepareUserProfileCatalog()).release;
    const source = createSpawnOperatorSource(guest.id, guestRole.scopes, {
      modelPolicy,
      rolePolicy: { sessionAccessCap: "none", sandboxRequired: true, agents: ["main"] },
      readCurrentRoleFacts: () => ({ assignedRole: "guest" }),
    });
    const bound = await createBoundParent(source.authority, {
      guestProfileId: source.authority.profileId,
    });
    expect(readSession(bound)).toMatchObject({
      sandbox: "required",
      createdActor: { type: "human", source: "profile", id: source.authority.profileId },
    });
    return { bound, source, modelPolicy, scopes: guestRole.scopes };
  }

  async function configure(
    next: OpenClawConfig | ((config: OpenClawConfig) => OpenClawConfig),
    useSnapshot = true,
  ) {
    runtimeConfig = typeof next === "function" ? next(runtimeConfig) : next;
    await state.writeConfig(runtimeConfig);
    clearConfigCache();
    if (useSnapshot) {
      setRuntimeConfigSnapshot(runtimeConfig);
    } else {
      clearRuntimeConfigSnapshot();
    }
  }

  beforeEach(async () => {
    state = await createOpenClawTestState({
      label: "spawn-production-boundary",
      prepareProfileCatalog: true,
    });
    await resetPreparedModelRuntimeHarness(state);
    runEmbeddedAgent.mockReset();
    stateDir = state.stateDir;
    runtimeConfig = await writeTestConfig();
    const preparedRuntime = getPreparedModelRuntimeMocks();
    preparedRuntime.modelRegistry.fork.mockImplementation((authStorage) =>
      ModelRegistry.inMemory(authStorage),
    );
    const model = {
      api: "openai-completions" as const,
      baseUrl: "https://example.invalid/v1",
      contextWindow: 4_096,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      id: "test-model",
      input: ["text" as const],
      maxTokens: 1_024,
      name: "Test model",
      provider: "custom",
      reasoning: false,
    };
    preparedRuntime.configuredAgentIds = ["main"];
    preparedRuntime.configuredAgentDirs.set("main", state.agentDir("main"));
    preparedRuntime.configuredWorkspaces.set("main", stateDir);
    preparedRuntime.buildPreparedModelCatalogSnapshot.mockResolvedValue({
      entries: [model],
      routeVariants: [model],
    });
    await resetSubagentRegistryForTests({ persist: false });
    preparedRuntime.loadAgentRuntimePluginRegistryHandle.mockImplementation(
      () => getActivePluginRegistry() ?? createTestRegistry([]),
    );
    vi.mocked(runSubagentAnnounceFlow).mockResolvedValue("delivered");
    vi.mocked(callGateway).mockImplementation(
      async <T>(request: Parameters<typeof callGateway>[0]) => {
        if (request.method !== "agent.wait") {
          throw new Error(`Unexpected registry RPC ${request.method}`);
        }
        return { status: "pending" } as T;
      },
    );
    settleRootWork = observeRootWork();
  });

  afterEach(async ({ task }) => {
    // Join finite completion tails before asserting that their registry roots retired.
    await settleSubagentRegistryPersistenceWork(() => settleRootWork());
    // Retire workspace observers before fixture cleanup removes their roots.
    const { closeSkillsWatchers } = await import("../../../skills/runtime/refresh.js");
    await closeSkillsWatchers(true);
    await resetSubagentRegistryForTests({ persist: false });
    for (const sdkHost of gatewayResources.splice(0)) {
      await sdkHost.scheduler.stop();
      await sdkHost.close();
    }
    vi.mocked(runSubagentAnnounceFlow).mockReset();
    vi.mocked(callGateway).mockReset();
    clearRuntimeConfigSnapshot();
    clearConfigCache();
    releaseProfileCatalog?.();
    releaseProfileCatalog = undefined;
    await cleanupPreparedModelRuntimeHarness(state, task.result?.state === "fail");
  });

  return {
    config: () => runtimeConfig,
    configure,
    holdModelRun,
    readSession,
    createBoundParent,
    createBoundGateway,
    closeBoundGateway,
    throwBoundFailures,
    runEmbeddedAgent,
    createGuestParent,
    stateDir: () => stateDir,
    waitForEmbeddedRun,
    settleRootWork: (keepObserving?: boolean) => settleRootWork(keepObserving),
    parentSessionKey,
    parentRunId,
    assertNoModelExecution: () => expect(runEmbeddedAgent).not.toHaveBeenCalled(),
  };
}

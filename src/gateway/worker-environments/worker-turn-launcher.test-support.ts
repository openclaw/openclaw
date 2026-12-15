import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { expect, onTestFinished, vi } from "vitest";
import {
  createOperationalRunInstanceRef,
  prepareAgentRunAdmission,
} from "../../agents/admitted-run-context.js";
import type { AgentRunTerminalReplySnapshot } from "../../agents/agent-run-terminal-reply.types.js";
import * as elicitation from "../../agents/mcp-client-elicitation.js";
import type { SessionPlacementTurnParams } from "../../agents/session-placement-admission.js";
import { SessionManager } from "../../agents/sessions/session-manager.js";
import { makeAgentAssistantMessage } from "../../agents/test-helpers/agent-message-fixtures.js";
import { CORE_WORKER_LAUNCH_TOOL_NAMES } from "../../agents/tool-catalog.js";
import { getGatewayToolCallerIdentity } from "../../agents/tools/gateway-caller-context.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../../config/io.js";
import { patchSessionEntryCore } from "../../config/sessions/session-accessor.js";
import { readTranscriptStorageRows } from "../../config/sessions/session-accessor.sqlite-read.js";
import {
  resolveSqliteReadScope,
  toDatabaseOptions,
} from "../../config/sessions/session-accessor.sqlite-scope.js";
import { resetAgentEventsForTest } from "../../infra/agent-events.js";
import type { SpawnResult } from "../../process/exec.js";
import { waitForSessionRunEnd } from "../../sessions/session-controller.native-runtime.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseByPathAsync,
  closeOpenClawStateDatabaseForTest,
  openOpenClawStateDatabase,
  type OpenClawStateDatabase,
} from "../../state/openclaw-state-db.js";
import { createCommandResult } from "../../test-utils/npm-spec-install-test-helpers.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import type {
  WorkerComputerLaunchDescriptor,
  WorkerLaunchPlan,
} from "../../worker/launch-descriptor.js";
import {
  publishNodeSessionPluginTools,
  removeConnectedNodePluginTools,
} from "../node-plugin-tool-snapshot.js";
import { makeNodeSession } from "../node-registry.test-helpers.js";
import { resolveGatewaySessionStoreTargetInWorker } from "../session-utils-store-worker.js";
import { resolveCanonicalSessionEntryFromStoreKeys } from "../session-utils-store.js";
import type { MintedWorkerCredential } from "./credential.js";
import { measureNodeWorkerLaunchBytes } from "./node-launch-adapter.js";
import { createDispatchEnvironmentFixtures } from "./placement-dispatch-test-fixtures.js";
import type {
  WorkerSessionPlacementDispatchIdentity,
  WorkerSessionPlacementIdentity,
  WorkerSessionPlacementRecord,
  WorkerSessionTurnClaim,
} from "./placement-record.js";
import {
  createWorkerSessionPlacementStore,
  type WorkerSessionPlacementStore,
} from "./placement-store.js";
import {
  advancePlacementFixtureToActive,
  seedAttachedPlacementEnvironment,
} from "./placement-test-fixtures.js";
import { createWorkerSessionPlacementGate } from "./placement-worker-gate.js";
import type { WorkerTunnelHandle } from "./tunnel-contract.js";

type WorkerTurnTunnelHandle = WorkerTunnelHandle & {
  launchTurn?: unknown;
  measureLaunchTurn?: (plan: WorkerLaunchPlan, claim: WorkerSessionTurnClaim) => number;
  readLaunchCapabilities?: () => Promise<{
    toolNames: readonly string[];
    localMcp: boolean;
    requesterProcessStop: boolean;
  }>;
};
import { createWorkerSessionTurnPlacementProvider as createRawWorkerSessionTurnPlacementProvider } from "./worker-turn-launcher.js";
import { createWorkerWorkspaceOperationCoordinator } from "./workspace-operation-coordinator.js";

export type WorkerTurnLauncherOptions = Parameters<
  typeof createRawWorkerSessionTurnPlacementProvider
>[0];
export type WorkerTurnEnvironmentService = WorkerTurnLauncherOptions["environments"];
type WorkerTurnEnvironmentRecord = NonNullable<ReturnType<WorkerTurnEnvironmentService["get"]>>;
const prepareGatewayTools: NonNullable<
  WorkerTurnEnvironmentService["createGatewayTools"]
> = async ({ prepareTools }) => prepareTools?.([]) ?? [];

export const SESSION_ID = "session-worker-turn";
export const SESSION_KEY = "agent:main:worker-turn";
export const ENVIRONMENT_ID = "environment-worker-turn";
export const OWNER_EPOCH = 3;
const BUNDLE_HASH = "a".repeat(64);
export const MANIFEST_REF = `sha256:${"b".repeat(64)}`;

export const workerTurnTerminalReplyCases: Array<{
  name: string;
  content: Parameters<typeof makeAgentAssistantMessage>[0]["content"];
  visibleText?: string;
  rawText?: string;
  terminalReply?: AgentRunTerminalReplySnapshot;
  costs?: { first: number; last: number; total: number };
}> = [
  {
    name: "visible final answer",
    costs: { first: 0.125, last: 0.25, total: 0.375 },
    content: [
      { type: "thinking", thinking: "Private reasoning" },
      {
        type: "text",
        text: "Working...",
        textSignature: JSON.stringify({ v: 1, id: "commentary", phase: "commentary" }),
      },
      {
        type: "text",
        text: "Usage reply",
        textSignature: JSON.stringify({ v: 1, id: "final", phase: "final_answer" }),
      },
    ],
    visibleText: "Usage reply",
    rawText: "Usage reply",
    terminalReply: { disposition: "visible", text: "Usage reply" },
  },
  {
    name: "mixed-case explicit silence",
    content: [{ type: "text", text: "No_Reply" }],
    visibleText: "",
    rawText: "No_Reply",
    terminalReply: { disposition: "silent" },
  },
  ...(
    [
      ["<think>Private reasoning</think>Usage reply", "Usage reply"],
      ["NO_REPLY.", "NO_REPLY."],
      ['"NO_REPLY"', '"NO_REPLY"'],
      ['{"reply":"NO_REPLY"}', '{"reply":"NO_REPLY"}'],
      ["NO_REPLY\nNO_REPLY", "NO_REPLY"],
      ["NO_REPLY\n<final></final>", ""],
      ["[[reply_to_current]]", "", false],
    ] satisfies Array<[string, string, boolean?]>
  ).map(([rawText, visibleText, preservesRawText = true]) => ({
    name: `prepared final ${JSON.stringify(rawText)}`,
    content: [{ type: "text" as const, text: rawText }],
    rawText: preservesRawText ? rawText : undefined,
    visibleText,
    terminalReply: visibleText
      ? { disposition: "visible" as const, text: visibleText }
      : { disposition: "empty" as const },
  })),
  {
    name: "reasoning-only completion",
    content: [{ type: "thinking", thinking: "Private reasoning" }],
  },
  {
    name: "tool-only completion",
    content: [{ type: "toolCall", id: "call-final", name: "read", arguments: {} }],
  },
  { name: "empty final answer", content: [] },
];

export const readLaunchCapabilities: NonNullable<
  WorkerTurnTunnelHandle["readLaunchCapabilities"]
> = async () => ({
  toolNames: CORE_WORKER_LAUNCH_TOOL_NAMES,
  localMcp: false,
  requesterProcessStop: true,
});

export const measureLaunchTurn: NonNullable<WorkerTurnTunnelHandle["measureLaunchTurn"]> = (
  plan,
  claim,
) =>
  measureNodeWorkerLaunchBytes("fixture-node", {
    environmentSession: 1,
    launchId: plan.assignment.turnId,
    gatewayNamespace: "fixture-gateway",
    expectedBundleHash: plan.admission.handshake.bundleHash,
    placementGeneration: claim.placementGeneration,
    descriptor: plan,
  });

export function createWorkerTurnTunnel<
  Overrides extends Pick<WorkerTurnTunnelHandle, "reconcileWorkspace"> &
    Partial<WorkerTurnTunnelHandle>,
>(overrides: Overrides): WorkerTurnTunnelHandle & Overrides {
  return {
    environmentId: ENVIRONMENT_ID,
    ownerEpoch: OWNER_EPOCH,
    runWorkspaceCommand: vi.fn(),
    quiesceWorkspace: vi.fn(async () => ({
      assertActive: vi.fn(async () => {}),
      resume: vi.fn(async () => {}),
    })),
    measureLaunchTurn,
    readLaunchCapabilities,
    syncWorkspace: vi.fn(async () => {
      throw new Error("unexpected workspace sync");
    }),
    stop: vi.fn(async () => {}),
    ...overrides,
  };
}

export const reconcileUnchangedLocalWorkspace: WorkerTurnTunnelHandle["reconcileWorkspace"] =
  async (request) => {
    if (request.source.kind !== "local") {
      throw new Error("expected a local workspace source");
    }
    await request.source.journal.commit(MANIFEST_REF);
    return {
      manifestRef: MANIFEST_REF,
      changed: false,
      verifyStable: async () => {},
      verifyLocalStable: async () => {},
      publishStagedResult: async () => {},
      discardPreparedStagedResult: async () => {},
    };
  };

export async function acknowledgeCompletedWorkerTurn(
  claim: WorkerSessionTurnClaim,
  transcriptLeafId: string | undefined,
  evidence: {
    cutoffOutcome?: "partial" | "summary";
    status?: "failed";
    reason?: "turn-failed";
    toolFailure?: { toolName: string; executionStarted: boolean; validationErrorSummary?: string };
    missingAnswer?: "missing" | "missing-after-side-effects" | "output-limit";
  } = {},
): Promise<SpawnResult> {
  const leafId = expectDefined(transcriptLeafId, "persisted worker transcript leaf");
  await createWorkerSessionPlacementGate(placements).updateAckCursors({
    claim,
    transcriptSeq: 2,
    liveSeq: 1,
  });
  return createCommandResult({
    stdout: JSON.stringify({
      status: "completed",
      transcriptLeafId: leafId,
      transcriptNextSeq: (placements.get(SESSION_ID)?.lastTranscriptAckCursor ?? 0) + 1,
      ...evidence,
    }),
  });
}

let testState: OpenClawTestState;
export let database: OpenClawStateDatabase;
let cleanupAdmissionSink: (() => void) | undefined;

export let root: string;
export let placements: WorkerSessionPlacementStore;
export let sessionFile: string;
export let sessionTarget: WorkerSessionPlacementIdentity & { storePath: string };

export async function setupWorkerTurnLauncherTest(): Promise<void> {
  testState = await createOpenClawTestState({
    label: "worker-turn",
    layout: "state-only",
  });
  root = testState.root;
  database = openOpenClawStateDatabase({ env: testState.env });
  placements = createWorkerSessionPlacementStore({ database });
  sessionTarget = {
    agentId: "main",
    sessionId: SESSION_ID,
    sessionKey: SESSION_KEY,
    storePath: path.join(root, "sessions.json"),
  };
  setRuntimeConfigSnapshot({ session: { store: sessionTarget.storePath } });
  const entry = {
    sessionId: SESSION_ID,
    updatedAt: Date.now(),
  };
  await patchSessionEntryCore(sessionTarget, () => entry, {
    fallbackEntry: entry,
    skipMaintenance: true,
  });
  sessionFile = SESSION_KEY;
}

export function cleanupWorkerTurnLauncherTest(): Promise<void>;
export function cleanupWorkerTurnLauncherTest(options: {
  reuseReadWorkers: boolean;
}): Promise<void>;
export async function cleanupWorkerTurnLauncherTest(
  options: { reuseReadWorkers?: boolean } = {},
): Promise<void> {
  await waitForSessionRunEnd(SESSION_ID, null);
  cleanupAdmissionSink?.();
  cleanupAdmissionSink = undefined;
  clearRuntimeConfigSnapshot();
  if (options.reuseReadWorkers) {
    await closeOpenClawStateDatabaseByPathAsync(database.path);
  } else {
    await closeOpenClawStateDatabaseAsync();
  }
  closeOpenClawStateDatabaseForTest();
  resetAgentEventsForTest();
  await testState.cleanup();
}

export function setWorkerTurnAdmissionCleanup(cleanup: () => void): void {
  cleanupAdmissionSink = cleanup;
}

export async function createWorkerTurnSessionRuntimeLoader() {
  await patchSessionEntryCore(
    sessionTarget,
    (entry) => ({
      ...entry,
      worktree: { id: "workspace", branch: "fixture", repoRoot: root },
    }),
    { skipMaintenance: true },
  );
  return async () => ({
    managedWorktrees: {
      findLiveByOwner: async () => ({
        id: "workspace",
        name: "fixture",
        repoFingerprint: "fixture",
        repoRoot: root,
        path: root,
        branch: "fixture",
        baseRef: "main",
        ownerKind: "session" as const,
        ownerId: SESSION_KEY,
        createdAt: 1,
        lastActiveAt: 1,
      }),
    },
    resolveGatewaySessionStoreTargetInWorker,
    resolveCanonicalSessionEntryFromStoreKeys,
  });
}

export function setWorkerTurnSessionTarget(target: typeof sessionTarget): typeof sessionTarget {
  sessionTarget = target;
  sessionFile = target.sessionKey;
  return target;
}

type DefaultedWorkerTurnLauncherOption =
  | "reconcileActivePlacement"
  | "waitForAdmissionNode"
  | "redispatchPlacement"
  | "resolveWorkspace"
  | "workspaceOperations";

export function createWorkerSessionTurnPlacementProvider(
  options: Omit<WorkerTurnLauncherOptions, DefaultedWorkerTurnLauncherOption> &
    Partial<Pick<WorkerTurnLauncherOptions, DefaultedWorkerTurnLauncherOption>>,
) {
  return createRawWorkerSessionTurnPlacementProvider({
    waitForAdmissionNode: async () => {},
    reconcileActivePlacement: async () => {
      throw new Error("unexpected active placement reconciliation");
    },
    redispatchPlacement: async () => {
      throw new Error("unexpected reclaimed placement redispatch");
    },
    resolveWorkspace: async () => ({ kind: "local" as const, path: root }),
    workspaceOperations: createWorkerWorkspaceOperationCoordinator(),
    ...options,
    environments: {
      createGatewayTools: prepareGatewayTools,
      ...options.environments,
    },
  });
}

export async function openSessionManager(): Promise<SessionManager> {
  return await SessionManager.openAsync(sessionTarget);
}

export async function appendWorkerReply(text: string, timestamp: number) {
  return (await openSessionManager()).appendMessageAsync(
    makeAgentAssistantMessage({ content: [{ type: "text", text }], timestamp }),
  );
}

export function workerTurnRequest(runId: string) {
  return { sessionId: SESSION_ID, sessionKey: SESSION_KEY, agentId: "main", runId };
}

export function workerTurnEnvironments(
  tunnel: WorkerTurnTunnelHandle,
  overrides: Partial<WorkerTurnEnvironmentService> = {},
): WorkerTurnEnvironmentService {
  return {
    ...unusedEnvironments(),
    get: attachedEnvironment,
    acquireTurnCredential: async () => credential(),
    startTunnel: async () => tunnel,
    ...overrides,
  };
}

export function readWorkerTurnTranscriptStorageRows() {
  const transcriptDatabase = openOpenClawAgentDatabase(
    toDatabaseOptions(resolveSqliteReadScope(sessionTarget)),
  );
  return readTranscriptStorageRows(transcriptDatabase, sessionTarget.sessionId);
}

export async function dispatchInitialWorkerPlacement(params: {
  database: OpenClawStateDatabase;
  placements: WorkerSessionPlacementStore;
  identity: WorkerSessionPlacementDispatchIdentity;
  workspace: string;
  onTransition: (placement: WorkerSessionPlacementRecord) => Promise<void>;
}) {
  let placement = await params.placements.startDispatch(params.identity);
  await params.onTransition(placement);
  seedAttachedPlacementEnvironment(params.database, {
    environmentId: ENVIRONMENT_ID,
    sessionId: params.identity.sessionId,
    ownerEpoch: OWNER_EPOCH,
  });
  for (const step of [
    { to: "provisioning", patch: { environmentId: ENVIRONMENT_ID } },
    { to: "syncing", patch: { workerBundleHash: BUNDLE_HASH } },
    {
      to: "starting",
      patch: {
        remoteWorkspaceDir: params.workspace,
        workspaceBaseManifestRef: MANIFEST_REF,
      },
    },
    { to: "active", patch: { activeOwnerEpoch: OWNER_EPOCH } },
  ] as const) {
    placement = await params.placements.transition({
      sessionId: params.identity.sessionId,
      from: placement.state,
      expectedGeneration: placement.generation,
      ...step,
    });
    await params.onTransition(placement);
  }
  if (placement.state !== "active") {
    throw new Error("setup fixture did not activate");
  }
  return placement;
}

export async function seedActivePlacement(
  executionMode: "worker-turn" | "remote-exec" = "remote-exec",
  remoteWorkspaceDir = "/worker/workspace",
  workspaceBaseManifestRef = MANIFEST_REF,
): Promise<void> {
  await advancePlacementFixtureToActive(
    placements,
    database,
    {
      sessionId: SESSION_ID,
      sessionKey: sessionTarget.sessionKey,
      agentId: sessionTarget.agentId,
      executionMode,
    },
    {
      environmentId: ENVIRONMENT_ID,
      ownerEpoch: OWNER_EPOCH,
      workerBundleHash: BUNDLE_HASH,
      remoteWorkspaceDir,
      workspaceBaseManifestRef,
    },
  );
}

export async function seedReclaimedPlacement() {
  await seedActivePlacement();
  const active = placements.get(SESSION_ID);
  if (active?.state !== "active") {
    throw new Error("expected active placement to reclaim");
  }
  const draining = await placements.startDrain({
    sessionId: SESSION_ID,
    environmentId: active.environmentId,
    ownerEpoch: active.activeOwnerEpoch,
    expectedGeneration: active.generation,
  });
  const reconciling = await placements.startReconcile({
    sessionId: SESSION_ID,
    environmentId: active.environmentId,
    ownerEpoch: active.activeOwnerEpoch,
    expectedGeneration: draining.generation,
  });
  const reclaimed = await placements.transition({
    sessionId: SESSION_ID,
    from: "reconciling",
    to: "reclaimed",
    expectedGeneration: reconciling.generation,
  });
  if (reclaimed.state !== "reclaimed") {
    throw new Error("expected reclaimed placement");
  }
  return reclaimed;
}

export function attachedEnvironment(): WorkerTurnEnvironmentRecord {
  const { attached } = createDispatchEnvironmentFixtures();
  return {
    ...attached,
    environmentId: ENVIRONMENT_ID,
    provisionOperationId: "provision-worker-turn",
    ownerEpoch: OWNER_EPOCH,
    attachedSessionIds: [SESSION_ID],
    leaseId: "lease-worker-turn",
    bootstrapReceipt: {
      ...attached.bootstrapReceipt,
      installKind: "bundle",
    },
    sshEndpoint: {
      ...attached.sshEndpoint,
      keyRef: { ...attached.sshEndpoint.keyRef, id: "/worker/key" },
    },
  };
}

export function browserEnvironment(): WorkerTurnEnvironmentRecord {
  return {
    ...attachedEnvironment(),
    desktop: {
      protocol: "rfb",
      port: 5900,
      apps: [
        {
          id: "browser",
          executablePath: "/usr/local/bin/openclaw-worker-browser",
          cdpPort: 9222,
        },
      ],
    },
    desktopAvailable: true,
    desktopApps: ["browser"],
  };
}

export function computerDescriptor(nodeId: string): WorkerComputerLaunchDescriptor {
  return {
    nodeId,
    computerUse: {
      contractVersion: 2,
      provider: { id: "fixture", label: "Fixture", generation: "generation-1" },
      actions: ["screenshot"],
      targets: ["screen"],
      deliveryModes: ["foreground"],
      observations: ["image"],
      features: { recording: false, agentCursor: false, multiDisplay: false },
    },
  };
}

export function credential(deliveryId = "c".repeat(43)): MintedWorkerCredential {
  return {
    credential: ["worker", "turn", "credential"].join("-"),
    deliveryId,
    environmentId: ENVIRONMENT_ID,
    bundleHash: BUNDLE_HASH,
    sessionId: SESSION_ID,
    rpcSetVersion: 1,
    ownerEpoch: OWNER_EPOCH,
    expiresAtMs: Date.now() + 60_000,
  };
}

export function unusedEnvironments(): WorkerTurnEnvironmentService {
  const unexpected = (): never => {
    throw new Error("unexpected worker environment call");
  };
  const unexpectedAsync = async () => unexpected();
  return {
    get: vi.fn(() => undefined),
    ensureRetainedRunning: vi.fn(unexpectedAsync),
    inspectTurnLease: vi.fn(async () => {}),
    createGatewayTools: prepareGatewayTools,
    resolveSshIdentity: vi.fn(unexpectedAsync),
    acquireTurnCredential: vi.fn(unexpectedAsync),
    acknowledgeCredentialDelivery: vi.fn(unexpected),
    startTunnel: vi.fn(unexpectedAsync),
    stopTunnel: vi.fn(unexpectedAsync),
    destroy: vi.fn(unexpectedAsync),
  };
}

export function turn(
  runId = "run-worker-turn",
  options: { executionIdentity?: boolean; extraPlugins?: readonly string[] } = {},
) {
  const config = {
    ...(options.executionIdentity
      ? { logging: { audit: { enabled: true, executionIdentity: true } } }
      : {}),
    plugins: { allow: ["openai", ...(options.extraPlugins ?? [])], slots: { memory: "none" } },
    models: {
      providers: {
        openai: {
          baseUrl: "https://api.openai.com/v1",
          apiKey: "synthetic-worker-api-key",
          models: [],
        },
      },
    },
    agents: {
      defaults: {
        userTimezone: "UTC",
        models: {
          "openai/gpt-5.6-luna": { agentRuntime: { id: "openclaw" } },
        },
      },
    },
  };
  return {
    preparedRunAdmission: prepareAgentRunAdmission({
      cfg: config,
      operationalRunInstance: createOperationalRunInstanceRef(runId),
      facts: {
        runId,
        agentId: sessionTarget.agentId,
        ingress: { kind: "worker", boundary: "test.worker-turn", state: "present" },
      },
    }),
    sessionId: SESSION_ID,
    sessionKey: sessionTarget.sessionKey,
    agentId: sessionTarget.agentId,
    messageChannel: "telegram",
    currentMessagingTarget: "chat-worker",
    agentAccountId: "worker-account",
    currentThreadTs: "thread-worker",
    sessionFile,
    sessionTarget,
    workspaceDir: root,
    permissionMode: "workspace" as const,
    sessionRoot: root,
    prompt: "Inspect this workspace",
    timeoutMs: 5_000,
    runId,
    provider: "openai",
    model: "gpt-5.6-luna",
    modelHasVision: true,
    config,
  };
}

export function registerWorkerMcpTestTools(options?: { localActionHasAction?: boolean }) {
  for (const [nodeId, names] of [
    ["local-node", ["local_search", "local_action", "local_denied"]],
    ["other-node", ["remote_search"]],
  ] as const) {
    const node = makeNodeSession(nodeId, {
      commands: ["mcp.tools.call.v1"],
      declaredNodePluginTools: names.map((name) => ({
        pluginId: "node-mcp",
        name,
        description: name,
        parameters: {
          type: "object",
          properties:
            name === "local_action" && options?.localActionHasAction !== false
              ? { action: { type: "string" } }
              : {},
        },
        command: "mcp.tools.call.v1",
        mcp: { server: "workspace", tool: name },
      })),
    });
    publishNodeSessionPluginTools(node, undefined, []);
    onTestFinished(() => removeConnectedNodePluginTools(nodeId));
  }
}

export function mockWorkerMcpQuestionAnswer(input: ReturnType<typeof turn>) {
  return vi
    .spyOn(elicitation, "createMcpClientElicitationHandler")
    .mockImplementation(({ assertCurrent }) => async () => {
      assertCurrent();
      expect(getGatewayToolCallerIdentity()).toMatchObject({
        sessionKey: input.sessionKey,
        agentId: input.agentId,
        turnSourceThreadId: input.currentThreadTs,
        workerTurnClaim: { runId: input.runId },
      });
      return { action: "accept" };
    });
}

export async function withWorkerCompactionAdoption<T>(
  runId: string,
  task: (
    adopt: (sessionId: string) => Promise<string | undefined>,
    turn: SessionPlacementTurnParams,
  ) => Promise<T>,
): Promise<T> {
  const { createEmbeddedRunCompactionRuntime } =
    await import("../../agents/embedded-agent-runner/run/compaction-runtime.js");
  const { createEmbeddedRunSessionPromptState } =
    await import("../../agents/embedded-agent-runner/run/session-prompt-state.js");
  const { claimAgentSessionWriter } =
    await import("../../agents/embedded-agent-runner/run/session-bootstrap.js");
  const { getAgentRunLifecycleGeneration } = await import("../../infra/agent-run-registry.js");
  const { preparedRunAdmission, ...params } = turn(runId);
  try {
    const admittedRunContext = await preparedRunAdmission.admit("embedded");
    const writerFence = await claimAgentSessionWriter(params);
    const runParams = {
      ...params,
      admittedRunContext,
      sessionTarget: { ...sessionTarget, ...writerFence },
    };
    await using sessionPromptState = await createEmbeddedRunSessionPromptState({
      runParams,
      sessionAgentId: sessionTarget.agentId,
      resolvedSessionKey: sessionTarget.sessionKey,
      lifecycleGeneration: getAgentRunLifecycleGeneration(),
      onInterrupt: () => {},
    });
    const unexpected = async (): Promise<never> => {
      throw new Error("unexpected context-engine execution during successor acceptance");
    };
    const runtime = createEmbeddedRunCompactionRuntime({
      runParams,
      contextEngine: {
        info: { id: "worker-successor-fixture", name: "Worker successor fixture" },
        ingest: unexpected,
        assemble: unexpected,
        compact: unexpected,
      },
      hookRunner: null,
      hookContext: {
        agentId: sessionTarget.agentId,
        sessionId: SESSION_ID,
        sessionKey: sessionTarget.sessionKey,
        workspaceDir: params.workspaceDir,
      },
      sessionPromptState,
    });
    return await task(
      (sessionId) =>
        runtime.adoptCompactionTranscript({
          ok: true,
          compacted: true,
          result: {
            summary: "Engine-owned successor context",
            tokensBefore: 4_096,
            tokensAfter: 2_048,
            sessionId,
            sessionTarget: { ...sessionTarget, sessionId },
          },
        }),
      runParams,
    );
  } finally {
    preparedRunAdmission.close();
  }
}

export function hasLoneSurrogate(value: string): boolean {
  return Array.from(value).some((char) => {
    const codePoint = char.codePointAt(0) ?? 0;
    return codePoint >= 0xd800 && codePoint <= 0xdfff;
  });
}

// Remote-exec helpers (nsb-launcher-b).
import { runCommandWithTimeout as runRemoteExecFixtureCommand } from "../../process/exec.js";

export function runWorkspaceCommandIn(
  directory: string,
): WorkerTunnelHandle["runWorkspaceCommand"] {
  return async (command) => {
    command.assertCurrent?.();
    return await runRemoteExecFixtureCommand([...command.argv], {
      cwd: directory,
      input: command.input,
      timeoutMs: 10_000,
      signal: command.signal,
    });
  };
}

export const discoverNoSkillResources: WorkerTunnelHandle["runWorkspaceCommand"] = async (
  command,
) => {
  command.assertCurrent?.();
  if (command.input !== JSON.stringify({ op: "discover" })) {
    throw new Error("unexpected remote-exec workspace command");
  }
  return createCommandResult();
};

export function createRemoteExecTunnel<Overrides extends Partial<WorkerTunnelHandle>>(
  overrides: Overrides = {} as Overrides,
): WorkerTunnelHandle & Overrides {
  return {
    environmentId: ENVIRONMENT_ID,
    ownerEpoch: OWNER_EPOCH,
    runWorkspaceCommand: vi.fn(discoverNoSkillResources),
    quiesceWorkspace: vi.fn(async () => ({
      assertActive: vi.fn(async () => {}),
      resume: vi.fn(async () => {}),
    })),
    syncWorkspace: vi.fn(async () => {
      throw new Error("unexpected workspace sync");
    }),
    reconcileWorkspace: vi.fn(reconcileUnchangedLocalWorkspace),
    stop: vi.fn(async () => {}),
    ...overrides,
  };
}

export function localReply(text: string, timestamp = Date.now()) {
  return async () => {
    await appendWorkerReply(text, timestamp);
    return { payloads: [{ text }], meta: { durationMs: 1 } };
  };
}

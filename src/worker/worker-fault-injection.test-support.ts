import { once } from "node:events";
import fs from "node:fs/promises";
import { createServer, type Server } from "node:http";
import path from "node:path";
import { rawDataToString } from "@openclaw/gateway-client/websocket-data";
import { expectDefined } from "@openclaw/normalization-core";
import { WebSocket, type RawData } from "ws";
import { WebSocketServer } from "../../packages/gateway-client/src/websocket.test-support.js";
import {
  type WorkerLiveEventParams,
  WORKER_PROTOCOL_FEATURES,
  WORKER_PUBLIC_INGRESS_PATH,
  WORKER_RPC_SET_VERSION,
} from "../../packages/gateway-protocol/src/schema/worker-admission.js";
import type { WorkerInferenceTerminalOutcome } from "../../packages/gateway-protocol/src/schema/worker-inference.js";
import { createDeferred } from "../../test/helpers/promise.js";
import { createZeroUsageFixture } from "../agents/test-helpers/usage-fixtures.js";
import * as configRuntime from "../config/runtime-snapshot.js";
import {
  resolveSessionTranscriptRuntimeTarget,
  upsertSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import {
  captureSessionTranscriptTargetBinding,
  type CapturedSessionTranscriptTargetBinding,
} from "../config/sessions/transcript-target-binding.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { GatewayConnectionWork } from "../gateway/server-connection-work.js";
import { gatewayTestTextTransport } from "../gateway/server/connection-transport.test-support.js";
import * as workerServer from "../gateway/server/ws-connection/worker-connection.js";
import type { GatewayWsClient } from "../gateway/server/ws-types.js";
import type { WorkerInstallationArtifact } from "../gateway/worker-environments/bundle.js";
import type {
  WorkerConnectionIdentity,
  WorkerInferenceExecutor,
} from "../gateway/worker-environments/connection-identity.js";
import { hashWorkerCredential } from "../gateway/worker-environments/credential.js";
import { createWorkerInferenceStore } from "../gateway/worker-environments/inference-store.js";
import { createWorkerChatProjection } from "../gateway/worker-environments/live-chat.test-support.js";
import * as liveEvents from "../gateway/worker-environments/live-events.js";
import { projectWorkerSessionTurnClaim } from "../gateway/worker-environments/placement-record.js";
import * as placements from "../gateway/worker-environments/placement-store.js";
import {
  createWorkerSessionPlacementGate,
  type WorkerSessionPlacementGate,
} from "../gateway/worker-environments/placement-worker-gate.js";
import * as workerEnv from "../gateway/worker-environments/service.js";
import * as envStore from "../gateway/worker-environments/store.js";
import { createWorkerTranscriptCommitStore } from "../gateway/worker-environments/transcript-commit-ledger.js";
import { createWorkerTranscriptCommitter } from "../gateway/worker-environments/transcript-commit.js";
import { onAgentRuntimeEvent } from "../infra/agent-events.js";
import type { WorkerProvider, WorkerSshEndpoint } from "../plugins/types.js";
import * as stateDb from "../state/openclaw-state-db.js";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import { cleanupSessionStateForTest } from "../test-utils/session-state-cleanup.js";
import { buildWorkerConnectParams, type WorkerLaunchDescriptor } from "./launch-descriptor.js";
import { createWorkerConnection } from "./worker-connection.js";
import {
  seedFaultAttachedEnvironment,
  WorkerFaultPlacementLifecycle,
} from "./worker-fault-placement-lifecycle.test-support.js";
import { bindWorkerFixtureTurnSource } from "./worker-fault-session-target.test-support.js";
import { createWorkerLaunchDescriptorForTest } from "./worker-process.test-support.js";
import { WorkerInferenceProxyClient } from "./worker-rpc-inference-client.js";
import { WorkerLiveEventClient } from "./worker-rpc-live-event-client.js";
import { WorkerTranscriptCommitClient } from "./worker-rpc-transcript-client.js";

export const SESSION_ID = "fault-session";
export const SESSION_KEY = "agent:main:fault-session";
export const ENVIRONMENT_ID = "fault-environment";
export const RUN_ID = "fault-run";
const BUNDLE_HASH = "a".repeat(64);
const CREDENTIAL = ["worker", "fault", "fixture"].join("-");
const MODEL_REF = { provider: "fake", model: "fault-model" } as const;
const SSH_ENDPOINT: WorkerSshEndpoint = {
  host: "worker.example.test",
  port: 22,
  user: "openclaw",
  hostKey: [["ssh", "ed25519"].join("-"), "AAAA"].join(" "),
  keyRef: { source: "file", provider: "worker-fixtures", id: "/development-key" },
};
const BUNDLE_ARTIFACT = {
  install: "bundle" as const,
  bundleHash: BUNDLE_HASH,
  openclawVersion: "fault-test",
  protocolFeatures: [...WORKER_PROTOCOL_FEATURES],
  tarballBytes: 1,
  tarballSha256: "b".repeat(64),
  tarballPath: "/gateway/cache/worker-bundle.tgz",
};
const PROVIDER: WorkerProvider = {
  id: "fake",
  resolveAllocation: async () => ({ leaseId: "lease-fault", sharedHost: false }),
  provision: async () => ({ leaseId: "lease-fault", ssh: SSH_ENDPOINT }),
  inspect: async () => ({ status: "active" }),
  destroy: async () => {},
};
const workerHandshake = (artifact: WorkerInstallationArtifact) => ({
  bundleHash: artifact.bundleHash,
  openclawVersion: artifact.openclawVersion,
  protocolFeatures: [...artifact.protocolFeatures],
});

type Deferred<T> = ReturnType<typeof createDeferred<T>>;

type WorkerDoneMessage = Extract<WorkerInferenceTerminalOutcome, { type: "done" }>["message"];

export function doneMessage(text: string): WorkerDoneMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "openai-responses",
    ...MODEL_REF,
    usage: { ...createZeroUsageFixture(), input: 1, output: 1, totalTokens: 2 },
    stopReason: "stop",
    timestamp: 1,
  };
}

export const doneOutcome = (text: string): WorkerInferenceTerminalOutcome => ({
  type: "done",
  message: doneMessage(text),
});

type FaultRule =
  | { kind: "drop-response"; method: string; restart: boolean }
  | { kind: "partition-after-inference-event"; seq: number };

type Gate = {
  entered: Deferred<void>;
  release: Deferred<void>;
};
function enterGate({ entered, release }: Gate): Promise<void> {
  entered.resolve();
  return release.promise;
}
type TranscriptGate = Gate & { phase: "before-apply" | "after-apply" };
type LiveEventGate = Gate & {
  stage: "before-service" | "after-service";
  target: "preview" | "finishing";
  claimed: boolean;
};

type ProviderPlan =
  | { kind: "immediate"; text: string; outcome?: WorkerInferenceTerminalOutcome }
  | {
      kind: "live-preview";
      nextRelease: Deferred<void>;
      produced: Deferred<void>;
      text: string;
    }
  | {
      kind: "partitioned";
      firstRelease: Deferred<void>;
      secondRelease: Deferred<void>;
      started: Deferred<void>;
      text: string;
    }
  | { kind: "pending"; release: Deferred<WorkerInferenceTerminalOutcome>; started: Deferred<void> };

export type WorkerClients = Awaited<ReturnType<ComposedGatewayHarness["createClients"]>>;

type WorkerClientOptions = {
  executeInference?: WorkerInferenceExecutor;
  admissionProof?: string;
  epoch?: number;
  baseLeafId?: string | null;
  initialSeq?: number;
  initialAckedSeq?: number;
  runId?: string;
  modelRef?: WorkerLaunchDescriptor["assignment"]["modelRef"];
};

type TurnSource = Awaited<ReturnType<typeof bindWorkerFixtureTurnSource>>;

export class ComposedGatewayHarness {
  readonly socketPath: string;
  readonly cfg: OpenClawConfig;
  readonly placementStore: placements.WorkerSessionPlacementStore;
  readonly requests: Array<{ method: string; params: unknown }> = [];
  readonly admissions: WorkerConnectionIdentity[] = [];
  readonly liveDeltas: string[] = [];
  readonly chat: ReturnType<typeof createWorkerChatProjection>;
  readonly abandonedServices: workerEnv.WorkerEnvironmentService[] = [];
  providerCalls = 0;
  replacementProviderCalls = 0;
  connectionCount = 0;
  withholdReply?: (method: string) => boolean;
  transcriptGate: TranscriptGate | undefined;
  providerPlan: ProviderPlan = { kind: "immediate", text: "done" };

  private readonly httpServer: Server;
  private readonly webSocketServer: WebSocketServer;
  private readonly connectionWork = new GatewayConnectionWork();
  private readonly sockets = new Set<WebSocket>();
  private readonly socketCleanups = new Set<() => void>();
  private readonly requestMethods = new Map<string, string>();
  private readonly faults: FaultRule[] = [];
  private readonly liveEventGates: LiveEventGate[] = [];
  serviceValue!: workerEnv.WorkerEnvironmentService;
  private liveEventsValue!: liveEvents.WorkerLiveEventReceiver;
  private readonly placementLifecycle: WorkerFaultPlacementLifecycle;
  private placementGateValue: WorkerSessionPlacementGate;
  private useReplacementExecutor = false;
  private connectionsPaused = false;
  private unsubscribeLive: (() => void) | undefined;
  private readonly turnSources = new Map<string, TurnSource>();
  private tcpUrl: string | undefined;

  static async create(
    root: string,
    artifact: WorkerInstallationArtifact = BUNDLE_ARTIFACT,
    nodeDeviceId?: string,
  ): Promise<ComposedGatewayHarness> {
    const target = {
      agentId: "main",
      sessionId: SESSION_ID,
      sessionKey: SESSION_KEY,
      storePath: path.join(root, "agents", "main", "sessions", "sessions.json"),
    };
    await upsertSessionEntryCore(target, { sessionId: SESSION_ID, updatedAt: 1 });
    const sessionTarget = captureSessionTranscriptTargetBinding(
      await resolveSessionTranscriptRuntimeTarget(target),
    );
    const database = stateDb.openOpenClawStateDatabase({
      env: { OPENCLAW_STATE_DIR: path.join(root, "state") },
    });
    const store = await envStore.createWorkerEnvironmentStore({ database });
    await seedFaultAttachedEnvironment(store, {
      environmentId: ENVIRONMENT_ID,
      sessionId: SESSION_ID,
      credential: CREDENTIAL,
      sshEndpoint: SSH_ENDPOINT,
      nodeDeviceId,
      handshake: {
        ...workerHandshake(artifact),
        ...(nodeDeviceId && artifact.install === "bundle" ? { installKind: artifact.install } : {}),
      },
      rpcSetVersion: WORKER_RPC_SET_VERSION,
    });
    return new ComposedGatewayHarness(root, sessionTarget, database, store, artifact);
  }

  private constructor(
    readonly root: string,
    readonly sessionTarget: CapturedSessionTranscriptTargetBinding,
    readonly database: stateDb.OpenClawStateDatabase,
    readonly store: envStore.WorkerEnvironmentStore,
    private readonly artifact: WorkerInstallationArtifact,
  ) {
    // Leave room for Vitest temp nesting within Darwin's Unix socket pathname limit.
    this.socketPath = path.join(root, "s");
    this.cfg = {
      agents: { entries: { main: {} } },
      session: {
        mainKey: "main",
        store: path.join(root, "agents", "{agentId}", "sessions", "sessions.json"),
      },
      cloudWorkers: {
        profiles: { development: { provider: "fake", settings: { region: "test" } } },
      },
    };
    this.placementStore = placements.createWorkerSessionPlacementStore({ database });
    this.liveEventsValue = liveEvents.createWorkerLiveEventReceiver();
    this.placementLifecycle = new WorkerFaultPlacementLifecycle({
      agentId: "main",
      bundleHash: this.artifact.bundleHash,
      environmentId: ENVIRONMENT_ID,
      environmentStore: this.store,
      getLiveEvents: () => this.liveEventsValue,
      getOwnerEpoch: () => this.epoch,
      placementStore: this.placementStore,
      rpcSetVersion: WORKER_RPC_SET_VERSION,
      sessionId: SESSION_ID,
      sessionKey: SESSION_KEY,
    });
    this.placementGateValue = createWorkerSessionPlacementGate(this.placementStore);
    this.serviceValue = this.createService();
    this.httpServer = createServer();
    this.webSocketServer = new WebSocketServer({ server: this.httpServer });
    this.webSocketServer.on("connection", (socket) => this.accept(socket));
    this.chat = createWorkerChatProjection(SESSION_KEY);
    this.unsubscribeLive = onAgentRuntimeEvent((event) => {
      if (typeof event.data.delta === "string") {
        this.liveDeltas.push(event.data.delta);
      }
    });
  }

  get epoch(): number {
    return expectDefined(this.store.get(ENVIRONMENT_ID), "fault environment missing").ownerEpoch;
  }

  get connectionEndpoint(): WorkerLaunchDescriptor["connectionEndpoint"] {
    return this.tcpUrl
      ? { kind: "websocket", url: this.tcpUrl }
      : { kind: "unix", socketPath: this.socketPath };
  }

  async start(transport: "unix" | "tcp" = "unix"): Promise<void> {
    configRuntime.setRuntimeConfigSnapshot(this.cfg);
    if (transport === "tcp") {
      const { listenLoopback } = await import("../../test/helpers/gateway-integration-fixtures.js");
      this.tcpUrl =
        (await listenLoopback(this.httpServer)).replace(/^http:/u, "ws:") +
        WORKER_PUBLIC_INGRESS_PATH;
      return;
    }
    // ws forwards bind errors first; wait there so failed binds reject setup.
    const listening = once(this.webSocketServer, "listening");
    this.httpServer.listen(this.socketPath);
    await listening;
  }

  addFault(rule: FaultRule): void {
    this.faults.push(rule);
  }

  planPending() {
    const plan = {
      kind: "pending" as const,
      release: createDeferred<WorkerInferenceTerminalOutcome>(),
      started: createDeferred(),
    };
    this.providerPlan = plan;
    return plan;
  }

  addLiveEventGate(stage: LiveEventGate["stage"], target: LiveEventGate["target"]): LiveEventGate {
    const gate = {
      stage,
      target,
      entered: createDeferred(),
      release: createDeferred(),
      claimed: false,
    };
    this.liveEventGates.push(gate);
    return gate;
  }

  async settleRun(runId: string): Promise<void> {
    await this.placementLifecycle.settleRun(runId);
    for (const [claimId, source] of this.turnSources) {
      if (source.operationalRunInstance.runId === runId) {
        await source.dispose();
        this.turnSources.delete(claimId);
      }
    }
  }

  async createDescriptor(params: WorkerClientOptions = {}): Promise<WorkerLaunchDescriptor> {
    const epoch = params.epoch ?? this.epoch;
    const credential = params.admissionProof ?? CREDENTIAL;
    const runId = params.runId ?? RUN_ID;
    const claim = await this.placementLifecycle.prepareRun(runId, credential);
    if (claim.owner.ownerEpoch !== epoch) {
      throw new Error("fault descriptor epoch does not match its exact placement claim");
    }
    let source = this.turnSources.get(claim.claimId);
    if (!source) {
      source = await bindWorkerFixtureTurnSource(
        this.placementStore,
        claim,
        this.sessionTarget,
        params.executeInference ?? this.executeInference,
        params.modelRef,
      );
      this.turnSources.set(claim.claimId, source);
    }
    const descriptor = createWorkerLaunchDescriptorForTest({
      connectionEndpoint: this.connectionEndpoint,
      admission: {
        environmentId: ENVIRONMENT_ID,
        credential,
        sessionId: SESSION_ID,
        ownerEpoch: epoch,
        handshake: workerHandshake(this.artifact),
      },
      assignment: {
        agentId: "worker-agent",
        runId,
        operationalRunInstance: source.operationalRunInstance,
        agentRuntimeIdentityToken: "test-agent-runtime-token",
        turnId: "fault-turn",
        prompt: "fault injection",
        workspaceDir: this.root,
        modelRef: params.modelRef ?? MODEL_REF,
        transcript: { baseLeafId: params.baseLeafId ?? null, nextSeq: params.initialSeq ?? 1 },
        liveEvents: {
          ackedSeq: params.initialAckedSeq ?? 0,
          nextSeq: (params.initialAckedSeq ?? 0) + 1,
        },
        toolAuthority: {
          allowedToolNames: ["read", "write", "edit", "apply_patch", "exec", "process"],
        },
      },
    });
    source.setToolAssignment(descriptor.assignment);
    return descriptor;
  }

  async createClients(params: WorkerClientOptions = {}) {
    const descriptor = await this.createDescriptor(params);
    const { admission, assignment, connectionEndpoint } = descriptor;
    const connection = createWorkerConnection({
      endpoint: connectionEndpoint,
      connectParams: buildWorkerConnectParams(descriptor),
      admissionTimeoutMs: 1_000,
      admissionDeadlineMs: 5_000,
      reconnectBackoff: { initialMs: 1, maxMs: 1, factor: 1, jitter: 0 },
    });
    const transcript = new WorkerTranscriptCommitClient(connection, {
      runEpoch: admission.ownerEpoch,
      baseLeafId: assignment.transcript.baseLeafId,
      initialSeq: assignment.transcript.nextSeq,
    });
    return {
      connection,
      async start() {
        await connection.start();
        const response = await connection.rpc.request("turn-admission", {
          runEpoch: admission.ownerEpoch,
          systemPrompt: assignment.systemPrompt ?? "",
          prompt: typeof assignment.prompt === "string" ? assignment.prompt : "fault injection",
          messages: [],
        });
        if (!response.ok || response.payload.outcome !== "allow") {
          throw new Error("Fault fixture input admission rejected");
        }
        transcript.admitInput(response.payload.baseLeafId);
      },
      transcript,
      live: new WorkerLiveEventClient(connection, {
        runEpoch: admission.ownerEpoch,
        initialAckedSeq: assignment.liveEvents.ackedSeq,
      }),
      inference: new WorkerInferenceProxyClient(connection),
    };
  }

  hardRestart(): void {
    this.chat.state.clear();
    this.abandonedServices.push(this.serviceValue);
    this.liveEventsValue.clear();
    this.liveEventsValue = liveEvents.createWorkerLiveEventReceiver();
    const placement = this.placementStore.get(SESSION_ID);
    this.placementGateValue = createWorkerSessionPlacementGate(this.placementStore, {
      recoveryPlacements: placement ? [placement] : [],
    });
    this.useReplacementExecutor = true;
    this.serviceValue = this.createService();
    this.terminateSockets();
  }

  partition(): void {
    this.terminateSockets();
  }

  pauseConnections(): () => void {
    this.connectionsPaused = true;
    this.terminateSockets();
    return () => {
      this.connectionsPaused = false;
    };
  }

  async reclaimWithCredential(credential: string, runId: string): Promise<number> {
    const placement = this.placementStore.get(SESSION_ID);
    const staleClaim = placement ? projectWorkerSessionTurnClaim(placement) : undefined;
    if (
      !placement ||
      placement.state !== "active" ||
      !staleClaim ||
      staleClaim.owner.kind !== "worker"
    ) {
      throw new Error("fault placement has no active worker claim to reclaim");
    }
    await this.settleRun(staleClaim.runId);
    await this.placementLifecycle.reclaimPlacement(placement, staleClaim.owner.ownerEpoch);
    const attached = this.store.get(ENVIRONMENT_ID);
    if (!attached || attached.state !== "attached") {
      throw new Error("fault environment is not attached");
    }
    const idle = await this.store.transition({
      environmentId: ENVIRONMENT_ID,
      from: "attached",
      to: "idle",
      expectedOwnerEpoch: attached.ownerEpoch,
    });
    const next = await this.store.transition({
      environmentId: ENVIRONMENT_ID,
      from: "idle",
      to: "attached",
      expectedOwnerEpoch: idle.ownerEpoch,
      patch: {
        attachedSessionIds: [SESSION_ID],
        credential: {
          credentialHash: hashWorkerCredential(credential),
          sessionId: SESSION_ID,
          rpcSetVersion: WORKER_RPC_SET_VERSION,
          expiresAtMs: Date.now() + 60_000,
        },
      },
    });
    this.liveEventsValue.clearEnvironment(ENVIRONMENT_ID);
    await this.placementLifecycle.prepareRun(runId, credential);
    return next.ownerEpoch;
  }

  requestParams(method: string): unknown[] {
    return this.requests
      .filter((request) => request.method === method)
      .map((request) => structuredClone(request.params));
  }

  async close(): Promise<void> {
    this.transcriptGate?.release.resolve();
    for (const gate of this.liveEventGates) {
      gate.release.resolve();
    }
    if (this.providerPlan.kind === "live-preview") {
      this.providerPlan.nextRelease.resolve();
    } else if (this.providerPlan.kind === "partitioned") {
      this.providerPlan.firstRelease.resolve();
      this.providerPlan.secondRelease.resolve();
    } else if (this.providerPlan.kind === "pending") {
      this.providerPlan.release.resolve({
        type: "error",
        reason: "provider-error",
        message: "fixture released during cleanup",
      });
    }
    this.terminateSockets();
    for (const cleanup of this.socketCleanups) {
      cleanup();
    }
    this.socketCleanups.clear();
    this.connectionWork.beginClose();
    await this.connectionWork.drain();
    await this.serviceValue.stop();
    for (const service of this.abandonedServices) {
      await service.stop();
    }
    this.liveEventsValue.clear();
    for (const source of this.turnSources.values()) {
      await source.dispose();
    }
    this.turnSources.clear();
    this.unsubscribeLive?.();
    this.unsubscribeLive = undefined;
    await this.chat.dispose();
    for (const server of [this.webSocketServer, this.httpServer]) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
    // Session writes can retain maintenance workers after their request settles.
    // Join this fixture's database owners before removing their files.
    await cleanupSessionStateForTest({
      stateDir: path.join(this.root, "state"),
      rootPath: this.root,
    }).finally(configRuntime.clearRuntimeConfigSnapshot);
    await fs.rm(this.root, { recursive: true, force: true });
  }

  private executeInference: WorkerInferenceExecutor = async (params) => {
    if (this.useReplacementExecutor) {
      this.replacementProviderCalls += 1;
    } else {
      this.providerCalls += 1;
    }
    const plan = this.providerPlan;
    if (plan.kind === "immediate") {
      return structuredClone(plan.outcome ?? doneOutcome(plan.text));
    }
    if (plan.kind === "pending") {
      plan.started.resolve();
      return await plan.release.promise;
    }
    if (plan.kind === "live-preview") {
      params.emit({
        type: "start",
        resolvedModel: { api: "openai-responses", ...MODEL_REF },
        timestamp: Date.now(),
      });
      params.emit({ type: "text_start", contentIndex: 0 });
      params.emit({ type: "text_delta", contentIndex: 0, delta: "preview " });
      await plan.nextRelease.promise;
      params.emit({ type: "text_delta", contentIndex: 0, delta: "reply" });
      params.emit({ type: "text_end", contentIndex: 0 });
      plan.produced.resolve();
      return doneOutcome(plan.text);
    }
    plan.started.resolve();
    params.emit({ type: "text_delta", contentIndex: 0, delta: "first" });
    await plan.firstRelease.promise;
    params.emit({ type: "text_delta", contentIndex: 0, delta: "second" });
    await plan.secondRelease.promise;
    return doneOutcome(plan.text);
  };

  private createService(): workerEnv.WorkerEnvironmentService {
    const committer = createWorkerTranscriptCommitter({
      store: createWorkerTranscriptCommitStore({ database: this.database }),
    });
    return workerEnv.createWorkerEnvironmentService({
      scheduler: createTestGatewayScheduler(),
      store: this.store,
      getConfig: () => this.cfg,
      resolveProvider: (providerId) => (providerId === PROVIDER.id ? PROVIDER : undefined),
      prepareInstallation: async () => this.artifact,
      bootstrapWorker: async () => workerHandshake(this.artifact),
      resolveSshIdentity: async () => ({ kind: "path", path: "/keys/worker" }),
      applyTranscriptCommit: async (params) => {
        const gate = this.transcriptGate;
        if (gate?.phase === "before-apply") {
          await enterGate(gate);
        }
        const result = await committer.commit(params);
        if (gate?.phase === "after-apply") {
          await enterGate(gate);
        }
        return result;
      },
      liveEvents: this.liveEventsValue,
      inferenceStore: createWorkerInferenceStore({ path: this.database.path }),
      placementStore: this.placementGateValue,
    });
  }

  private matchesLiveEventGate(gate: LiveEventGate, request: WorkerLiveEventParams): boolean {
    if (gate.target === "preview") {
      return request.event.kind === "assistant" || request.event.kind === "thinking";
    }
    return request.event.kind === "lifecycle" && request.event.payload.phase === "finishing";
  }

  private accept(socket: WebSocket): void {
    this.connectionCount += 1;
    if (this.connectionsPaused) {
      socket.terminate();
      return;
    }
    this.sockets.add(socket);
    const connId = `fault-connection-${this.connectionCount}`;
    let client: GatewayWsClient | null = null;
    let closed = false;
    const observe = (data: RawData) => {
      const parsed = JSON.parse(rawDataToString(data)) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return;
      }
      const request = parsed as { id?: unknown; method?: unknown; params?: unknown };
      if (typeof request.id !== "string" || typeof request.method !== "string") {
        return;
      }
      this.requestMethods.set(request.id, request.method);
      this.requests.push({ method: request.method, params: structuredClone(request.params) });
    };
    socket.on("message", observe);
    const service = this.serviceValue;
    const cleanup = workerServer.attachWorkerWsMessageHandler({
      socket,
      transport: gatewayTestTextTransport(socket),
      connectionWork: this.connectionWork,
      connId,
      service: {
        ...service,
        pushLiveEvent: async (identity, request) => {
          const gate = this.liveEventGates.find(
            (candidate) => !candidate.claimed && this.matchesLiveEventGate(candidate, request),
          );
          if (gate) {
            gate.claimed = true;
          }
          if (gate?.stage === "before-service") {
            await enterGate(gate);
          }
          const result = await service.pushLiveEvent(identity, request);
          if (gate?.stage === "after-service") {
            await enterGate(gate);
          }
          return result;
        },
      } as workerServer.WorkerConnectionService,
      publicAdmission: { clientIp: "127.0.0.1", rateLimiter: undefined },
      send: (frame) => this.send(socket, frame),
      close: (code = 1000, reason = "") => socket.close(code, reason),
      isClosed: () => closed || socket.readyState === WebSocket.CLOSED,
      clearHandshakeTimer: () => {},
      getClient: () => client,
      setClient: (next) => {
        client = next;
        if (next.worker) {
          this.admissions.push(next.worker);
        }
        return true;
      },
      setHandshakeState: () => {},
      advanceHandshakePhase: () => {},
      setCloseCause: () => {},
      setLastFrameMeta: () => {},
      logGateway: { warn: () => {}, debug: () => {}, isEnabled: () => false },
      logWsControl: { warn: () => {} },
    });
    this.socketCleanups.add(cleanup);
    socket.on("close", () => {
      closed = true;
      socket.off("message", observe);
      cleanup();
      this.socketCleanups.delete(cleanup);
      this.sockets.delete(socket);
    });
  }

  private send(socket: WebSocket, frame: unknown) {
    const response =
      frame && typeof frame === "object" && !Array.isArray(frame)
        ? (frame as { event?: unknown; id?: unknown; payload?: { seq?: unknown } })
        : undefined;
    const method =
      typeof response?.id === "string" ? this.requestMethods.get(response.id) : undefined;
    // Hold only the selected acknowledgements. Transcript and terminal replies must still pass.
    if (method && this.withholdReply?.(method)) {
      return { kind: "sent" } as const;
    }
    const faultIndex = this.faults.findIndex((fault) => {
      if (fault.kind === "drop-response") {
        return method === fault.method;
      }
      return response?.event === "worker.inference.event" && response.payload?.seq === fault.seq;
    });
    const fault = faultIndex >= 0 ? this.faults.splice(faultIndex, 1)[0] : undefined;
    if (fault?.kind === "drop-response") {
      if (fault.restart) {
        this.hardRestart();
      } else {
        socket.terminate();
      }
      return { kind: "unavailable" } as const;
    }
    if (socket.readyState !== WebSocket.OPEN) {
      return { kind: "unavailable" } as const;
    }
    const encoded = JSON.stringify(frame);
    if (fault?.kind === "partition-after-inference-event") {
      socket.send(encoded, () => socket.terminate());
    } else {
      socket.send(encoded);
    }
    return { kind: "sent" } as const;
  }

  private terminateSockets(): void {
    for (const socket of this.sockets) {
      socket.terminate();
    }
  }
}

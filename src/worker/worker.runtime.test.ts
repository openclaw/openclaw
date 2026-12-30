import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { rawDataToString } from "@openclaw/gateway-client/websocket-data";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import { validateWorkerComputerParams } from "../../packages/gateway-protocol/src/index.js";
import { RequestFrameSchema } from "../../packages/gateway-protocol/src/schema/frames.js";
import {
  type WorkerConnectRequestFrame,
  WorkerConnectRequestFrameSchema,
  type WorkerHeartbeatRequestFrame,
  WorkerHeartbeatRequestFrameSchema,
  type WorkerLiveEventParams,
  type WorkerLiveEventRequestFrame,
  WorkerLiveEventRequestFrameSchema,
  WORKER_PROTOCOL_FEATURES,
  type WorkerTranscriptCommitParams,
  type WorkerTranscriptCommitRequestFrame,
  WorkerTranscriptCommitRequestFrameSchema,
} from "../../packages/gateway-protocol/src/schema/worker-admission.js";
import type { WorkerComputerParams } from "../../packages/gateway-protocol/src/schema/worker-computer.js";
import {
  validateWorkerGatewayToolInvokeParams,
  type WorkerGatewayToolInvokeParams,
  type WorkerToolSurface,
} from "../../packages/gateway-protocol/src/schema/worker-gateway-tool.js";
import {
  type WorkerInferenceCancelRequestFrame,
  WorkerInferenceCancelRequestFrameSchema,
  type WorkerInferenceEventFrame,
  type WorkerInferenceStartParams,
  type WorkerInferenceStartRequestFrame,
  WorkerInferenceStartRequestFrameSchema,
  type WorkerInferenceTerminalFrame,
  type WorkerInferenceTerminalOutcome,
} from "../../packages/gateway-protocol/src/schema/worker-inference.js";
import * as workerTurnAdmission from "../../packages/gateway-protocol/src/schema/worker-turn-admission.js";
import {
  fixtureReceiptClientSource,
  openFixtureReceiptChannel,
  type FixtureReceiptChannel,
} from "../../test/helpers/fixture-receipts.js";
import { createNoisyPngBuffer, createSolidPngBuffer } from "../../test/helpers/image-fixtures.js";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
  withTestTimeout,
} from "../../test/helpers/promise.js";
import { createOperationalRunInstanceRef } from "../agents/admitted-run-context.js";
import { listRunningSessions, waitForExecScope } from "../agents/bash-process-registry.js";
import { runExecProcess } from "../agents/bash-tools.exec-runtime.js";
import { hasModelFallbackStop } from "../agents/failover-error.js";
import { prepareCoreToolPolicy } from "../agents/prepared-tool-surface.js";
import { AgentSession } from "../agents/sessions/agent-session.js";
import { createUsageFixture } from "../agents/test-helpers/usage-fixtures.js";
import { createToolSurfacePresentationForTest } from "../agents/tool-surface-plan.test-support.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { formatErrorMessage } from "../infra/errors.js";
import { saveExecApprovals } from "../infra/exec-approvals-store.test-support.js";
import { runExec } from "../process/exec.js";
import { closeAgentAndStateDatabasesForTest } from "../state/openclaw-agent-db-lifecycle.test-support.js";
import { withEnvAsync } from "../test-utils/env.js";
import * as workerTranscriptRuntime from "./embedded-agent-transcript.runtime.js";
import { parseWorkerLaunchDescriptor, type WorkerLaunchDescriptor } from "./launch-descriptor.js";
import { WorkerAdmissionDeadlineExceededError } from "./worker-connection-contract.js";
import type { createWorkerConnection } from "./worker-connection.js";
import { createManagedWorkerCommandForTest } from "./worker-managed-command.test-support.js";
import { createWorkerLaunchDescriptorForTest } from "./worker-process.test-support.js";
import { WorkerInferenceProxyClient } from "./worker-rpc-inference-client.js";
import { WorkerLiveEventClient } from "./worker-rpc-live-event-client.js";
import { WorkerTranscriptCommitClient } from "./worker-rpc-transcript-client.js";
import {
  registerWorkerBackgroundExecLifecycleTests,
  registerWorkerExecEnvironmentFinalizationTests,
  registerWorkerManagedExecLifecycleTests,
} from "./worker-runtime-background-exec.suite.js";
import { registerWorkerGitHubFailureTests } from "./worker-runtime-github-failures.suite.js";
import { registerWorkerNativeInferenceTests } from "./worker-runtime-native-inference.suite.js";
import { registerWorkerPermissionTests } from "./worker-runtime-permissions.suite.js";
import { registerWorkerPromptTests } from "./worker-runtime-prompt.suite.js";
import { registerWorkerReplayWindowTests } from "./worker-runtime-replay.suite.js";
import {
  registerWorkerGatewayToolAvailabilityTests,
  registerWorkerGatewayToolRpcTests,
  createWorkerToolSurfaceForTest,
  createWorkerHelloForTest,
  createWorkerConnectionForTest,
  buildWorkerExecToolCall,
  WorkerExecApprovalFixture,
  type WorkerExecFixtureOptions,
} from "./worker-tool-surface.test-support.js";
import { createWorkerRuntimeEnvironment, runWorkerDescriptor } from "./worker.runtime.js";

const browserRuntimeMocks = vi.hoisted(() => ({
  createWorkerBrowserToolRuntime: vi.fn(),
  dispose: vi.fn(),
}));

vi.mock("./browser-runtime.js", () => {
  browserRuntimeMocks.createWorkerBrowserToolRuntime.mockImplementation(async () => ({
    tool: {
      name: "browser",
      label: "Browser",
      description: "Control the attached worker browser.",
      parameters: Type.Object({}),
      execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
    },
    dispose: browserRuntimeMocks.dispose,
  }));
  return { createWorkerBrowserToolRuntime: browserRuntimeMocks.createWorkerBrowserToolRuntime };
});

await Promise.all([import("./embedded-agent.runtime.js"), import("../agents/bash-tools.js")]);

function waitForFast<T>(
  callback: () => T | Promise<T>,
  options: { timeout?: number; interval?: number } = {},
) {
  return vi.waitFor(callback, { interval: 1, ...options });
}

const SESSION_ID = "worker-session";
const RUN_ID = "worker-run";
const OWNER_EPOCH = 4;
const MODEL_REF = { provider: "openai", model: "gpt-5.6-luna" } as const;
const BUNDLE_HASH = Array.from({ length: 64 }, () => "a").join("");
const CREDENTIAL = ["worker", "fixture", "admission"].join("-");
const WORKER_INFERENCE_START_TIMEOUT_MS = 90_000;
const BROWSER = {
  cdpUrl: "http://127.0.0.1:9222",
  launcherPath: "/usr/local/bin/openclaw-worker-browser",
};
function computerDescriptor(): NonNullable<WorkerLaunchDescriptor["assignment"]["computer"]> {
  return {
    nodeId: "worker-desktop",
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

const RECONNECT_BACKOFF = { initialMs: 1, maxMs: 1, factor: 1, jitter: 0 };
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const githubProfileDir = (stateDir: string, turnId: string) =>
  path.join(stateDir, "github-profiles", sha256(turnId).slice(0, 16));
const workerSessions = () =>
  listRunningSessions().filter((session) => session.scopeKey === `worker:${SESSION_ID}`);

type ToolCallPlan = { args: Record<string, unknown>; toolCallId: string; toolName: string };
const toolCall = (
  toolName: string,
  toolCallId: string,
  args: Record<string, unknown>,
): ToolCallPlan => ({ toolName, toolCallId, args });
const TOOL_PLANS = {
  "read-image": toolCall("read", "read-attachment", { path: "attachment.png" }),
  computer: toolCall("computer", "worker-screenshot", { action: "screenshot" }),
  // Missing the required command, so validation rejects it before execution.
  "invalid-exec": toolCall("exec", "worker-invalid-exec", {}),
  // Runs and fails: the workspace has no such file.
  "failing-read": toolCall("read", "worker-failing-read", { path: "missing-input.txt" }),
};
const TEXT_PLANS = {
  "settled-echo":
    "Your turn ended without a final reply. Give results, not progress. Note unfinished work. If already answered, answer exactly NO_REPLY. Do not repeat completed tool calls or restart from scratch. Answer from the results already recorded.",
  "read-echo":
    "Your turn ended before completing the task. Continue from the current transcript, using tools for any remaining work, then produce the final reply. Do not repeat completed tool calls or restart from scratch.",
  text: "worker reply",
  length: "worker reply",
  "media-text": "MEDIA:./reply.txt",
  "voice-media-text": "[[audio_as_voice]]\nMEDIA:./reply.txt",
  "voice-tag-text": "[[audio_as_voice]]",
  "silent-text": "NO_REPLY",
};
type TextPlan = keyof typeof TEXT_PLANS | "burst-text" | "oversized-text" | "oversized-error";
type InferencePlan =
  | TextPlan
  | keyof typeof TOOL_PLANS
  | "tool"
  | "safe-tool"
  | "background-tool"
  | "process-poll"
  | "process-kill"
  | "hold"
  | "fence"
  | "error"
  | "cancelled"
  | "empty-terminal"
  | "empty-length"
  | "overflow-length"
  | ToolCallPlan;
type WorkerDoneMessage = Extract<WorkerInferenceTerminalOutcome, { type: "done" }>["message"];
type InferenceOutput = {
  event: (event: WorkerInferenceEventFrame["payload"]["event"]) => void;
  finish: (outcome: WorkerInferenceTerminalOutcome) => void;
};
const USAGE = createUsageFixture(2, 3, 5);

type FakeGatewayOptions = WorkerExecFixtureOptions & {
  onFirstTranscript?: (accept: () => void, reject: () => void) => void;
  onTurnAdmission?: (reply: (outcome: "allow" | "block") => void) => void;
  replyExpectation?: "optional" | "required" | "result-required";
  admissionFailure?: "gateway-unavailable" | "invalid-credential" | "owner-epoch-mismatch";
  execApprovals?: Parameters<typeof saveExecApprovals>[0];
  inferencePlans?: InferencePlan[];
  outageOnInferenceCancel?: boolean;
  ignoreFirstAdmission?: boolean;
  ignoreHeartbeat?: boolean;
  silenceFirstRpcResponses?: boolean;
  dropSessionToolResponses?: number;
  liveFailure?: "capacity-exceeded";
  heartbeatFailure?: "credential-expired";
  heartbeatIntervalMs?: number;
  computerSnapshot?: string;
  computerCleanupFailure?: boolean;
  onComputerClose?: () => void;
};

function assistantMessage(
  content: WorkerDoneMessage["content"],
  stopReason: WorkerDoneMessage["stopReason"],
): WorkerDoneMessage {
  return {
    role: "assistant",
    content,
    api: "openai-responses",
    provider: MODEL_REF.provider,
    model: MODEL_REF.model,
    usage: structuredClone(USAGE),
    stopReason,
    timestamp: Date.now(),
  };
}

class FakeWorkerGateway extends WorkerExecApprovalFixture {
  config?: OpenClawConfig;
  toolSurface!: () => WorkerToolSurface;
  private readonly httpServer: Server;
  private readonly webSocketServer: WebSocketServer;
  private readonly clients = new Set<WebSocket>();
  private rootDir: string | undefined;
  private inferencePlanIndex = 0;
  private unavailable = false;
  private ignoredAdmission = false;
  private readonly inferenceStarted = createDeferred();

  socketPath = "";
  connectionCount = 0;
  readonly methods: string[] = [];
  readonly transcriptRequests: WorkerTranscriptCommitParams[] = [];
  readonly acceptedTranscriptRequests: WorkerTranscriptCommitParams[] = [];
  readonly liveEventRequests: WorkerLiveEventParams[] = [];
  readonly inferenceRequests: WorkerInferenceStartParams[] = [];
  readonly turnAdmissionRequests: workerTurnAdmission.WorkerTurnAdmissionParams[] = [];
  readonly gatewayToolRequests: WorkerGatewayToolInvokeParams[] = [];
  readonly computerRequests: WorkerComputerParams[] = [];
  readonly applicationOrder: string[] = [];

  sendTurnSteer(
    event: "worker.turn.steer" | "worker.turn.steer.withdraw",
    payload: { runEpoch: number; runId: string; steerIdentity: string; text?: string },
  ): void {
    for (const client of this.clients) {
      this.send(client, { type: "event", event, payload });
    }
  }

  get messages() {
    return this.acceptedTranscriptRequests.flatMap((request) => request.messages);
  }

  waitForInferenceStart(): Promise<void> {
    return withTestTimeout(
      this.inferenceStarted.promise,
      WORKER_INFERENCE_START_TIMEOUT_MS,
      "worker inference start did not reach the fake Gateway",
    );
  }

  constructor(private readonly options: FakeGatewayOptions = {}) {
    super(options);
    this.httpServer = createServer();
    this.webSocketServer = new WebSocketServer({ server: this.httpServer });
    this.webSocketServer.on("connection", (socket) => this.accept(socket));
  }

  async start(): Promise<void> {
    this.rootDir = await mkdtemp(path.join(tmpdir(), "oc-wg-"));
    this.socketPath = path.join(this.rootDir, "gateway.sock");
    const listening = once(this.webSocketServer, "listening");
    this.httpServer.listen(this.socketPath);
    await listening;
  }

  async stop(): Promise<void> {
    this.disconnectClients();
    this.clients.clear();
    await new Promise<void>((resolve) => {
      this.webSocketServer.close(() => resolve());
    });
    await new Promise<void>((resolve) => {
      this.httpServer.close(() => resolve());
    });
    if (this.rootDir) {
      await rm(this.rootDir, { recursive: true, force: true });
    }
  }

  disconnectClients(): void {
    for (const client of this.clients) {
      client.terminate();
    }
  }

  private accept(socket: WebSocket): void {
    this.connectionCount += 1;
    this.clients.add(socket);
    socket.on("close", () => this.clients.delete(socket));
    socket.on("message", (data: RawData) => this.handleMessage(socket, data));
  }

  private handleMessage(socket: WebSocket, data: RawData): void {
    const parsed = JSON.parse(rawDataToString(data)) as unknown;
    if (Value.Check(WorkerConnectRequestFrameSchema, parsed)) {
      return this.handleConnect(socket, parsed);
    }
    if (Value.Check(WorkerHeartbeatRequestFrameSchema, parsed)) {
      return this.handleHeartbeat(socket, parsed);
    }
    if (Value.Check(WorkerTranscriptCommitRequestFrameSchema, parsed)) {
      return this.handleTranscript(socket, parsed);
    }
    if (Value.Check(WorkerLiveEventRequestFrameSchema, parsed)) {
      return this.handleLiveEvent(socket, parsed);
    }
    if (Value.Check(WorkerInferenceStartRequestFrameSchema, parsed)) {
      return this.handleInference(socket, parsed);
    }
    if (Value.Check(WorkerInferenceCancelRequestFrameSchema, parsed)) {
      return this.handleInferenceCancel(socket, parsed);
    }
    if (Value.Check(RequestFrameSchema, parsed)) {
      if (
        parsed.method === workerTurnAdmission.WORKER_TURN_ADMISSION_METHOD &&
        workerTurnAdmission.validateWorkerTurnAdmissionParams(parsed.params)
      ) {
        this.methods.push(parsed.method);
        this.turnAdmissionRequests.push(structuredClone(parsed.params));
        this.applicationOrder.push("admission");
        const lastTranscript = this.acceptedTranscriptRequests.at(-1);
        const reply = (outcome: "allow" | "block") =>
          this.reply(
            socket,
            parsed.id,
            outcome === "block"
              ? { outcome }
              : {
                  outcome,
                  baseLeafId: lastTranscript ? `leaf-${lastTranscript.seq}` : "leaf-base",
                  ...(this.options.replyExpectation
                    ? { replyExpectation: this.options.replyExpectation }
                    : {}),
                },
          );
        if (this.options.onTurnAdmission) {
          this.options.onTurnAdmission(reply);
        } else {
          reply("allow");
        }
        return;
      }
      if (parsed.method === "worker.turn.steer.receipt" && isRecord(parsed.params)) {
        this.methods.push(parsed.method);
        this.applicationOrder.push(
          `receipt:${String(parsed.params.steerIdentity)}:${String(parsed.params.state)}`,
        );
        this.reply(socket, parsed.id, { recorded: true });
        return;
      }
      if (this.handleExecApproval(parsed, (id, payload) => this.reply(socket, id, payload))) {
        return;
      }
      if (parsed.method === "worker.gatewayTool.cancel") {
        this.methods.push(parsed.method);
        this.reply(socket, parsed.id, { cancelled: false });
        return;
      }
      if (parsed.method === "worker.computer" && validateWorkerComputerParams(parsed.params)) {
        this.computerRequests.push(parsed.params);
        const closing = parsed.params.command === "computer.act";
        this.applicationOrder.push(closing ? "computer:close" : "computer:snapshot");
        if (closing) {
          this.options.onComputerClose?.();
        }
        if (this.options.computerCleanupFailure && closing) {
          this.send(socket, {
            type: "res",
            id: parsed.id,
            ok: false,
            error: {
              code: "UNAVAILABLE",
              message: "fixture desktop cleanup failed",
              details: { reason: "gateway-unavailable" },
            },
          });
        } else {
          this.reply(socket, parsed.id, {
            resultJson: JSON.stringify(
              closing
                ? { ok: true }
                : {
                    format: "png",
                    base64: this.options.computerSnapshot,
                    width: 512,
                    height: 512,
                    displayFrameId: "worker-frame",
                    screenIndex: 0,
                  },
            ),
          });
        }
        return;
      }
      if (
        parsed.method === "worker.gatewayTool.invoke" &&
        validateWorkerGatewayToolInvokeParams(parsed.params)
      ) {
        this.handleGatewayTool(socket, parsed.id, parsed.params);
        return;
      }
    }
    if (isRecord(parsed) && typeof parsed.method === "string") {
      this.methods.push(parsed.method);
    }
    socket.close(1008, "invalid-frame");
  }

  private handleConnect(socket: WebSocket, frame: WorkerConnectRequestFrame): void {
    this.methods.push(frame.method);
    if (this.unavailable) {
      socket.terminate();
      return;
    }
    if (this.options.ignoreFirstAdmission && !this.ignoredAdmission) {
      this.ignoredAdmission = true;
      return;
    }
    if (this.options.admissionFailure) {
      this.reject(
        socket,
        frame.id,
        "worker fixture rejected",
        { reason: this.options.admissionFailure },
        true,
      );
      return;
    }
    this.reply(
      socket,
      frame.id,
      createWorkerHelloForTest(
        frame.params.admission,
        this.toolSurface(),
        this.options.heartbeatIntervalMs,
      ),
    );
  }

  private handleHeartbeat(socket: WebSocket, frame: WorkerHeartbeatRequestFrame): void {
    this.methods.push(frame.method);
    if (this.options.ignoreHeartbeat) {
      return;
    }
    if (this.options.heartbeatFailure) {
      this.reject(socket, frame.id, "worker heartbeat rejected", {
        reason: this.options.heartbeatFailure,
      });
      return;
    }
    this.reply(socket, frame.id, {
      receivedAtMs: Date.now(),
      status: "ok",
      ownerEpoch: OWNER_EPOCH,
    });
  }

  private handleInferenceCancel(socket: WebSocket, frame: WorkerInferenceCancelRequestFrame): void {
    this.methods.push(frame.method);
    if (this.options.outageOnInferenceCancel) {
      this.unavailable = true;
      socket.terminate();
      return;
    }
    this.reply(socket, frame.id, { status: "cancelled" });
  }

  private handleGatewayTool(
    socket: WebSocket,
    id: string,
    request: WorkerGatewayToolInvokeParams,
  ): void {
    this.methods.push("worker.gatewayTool.invoke");
    this.gatewayToolRequests.push(structuredClone(request));
    if (this.gatewayToolRequests.length <= (this.options.dropSessionToolResponses ?? 0)) {
      socket.terminate();
      return;
    }
    this.reply(
      socket,
      id,
      request.toolId === "presence"
        ? {
            content: [{ type: "text", text: "Ada is online" }],
            details: { status: "ok", people: [{ name: "Ada" }] },
          }
        : {
            content: [{ type: "text", text: "child accepted" }],
            details: { status: "accepted", childSessionKey: "agent:main:cloud-child" },
          },
    );
  }

  private handleTranscript(socket: WebSocket, frame: WorkerTranscriptCommitRequestFrame): void {
    this.methods.push(frame.method);
    this.transcriptRequests.push(structuredClone(frame.params));
    if (this.options.silenceFirstRpcResponses && this.transcriptRequests.length === 1) {
      return;
    }
    let settled = false;
    const accept = () => {
      if (settled) {
        return;
      }
      settled = true;
      this.acceptedTranscriptRequests.push(structuredClone(frame.params));
      this.applicationOrder.push(`transcript:${frame.params.seq}`);
      this.reply(socket, frame.id, {
        entryIds: frame.params.messages.map(
          (_message, index) => `entry-${frame.params.seq}-${index}`,
        ),
        newLeafId: `leaf-${frame.params.seq}`,
      });
    };
    if (this.transcriptRequests.length === 1 && this.options.onFirstTranscript) {
      this.options.onFirstTranscript(accept, () => {
        if (settled) {
          return;
        }
        settled = true;
        this.send(socket, {
          type: "res",
          id: frame.id,
          ok: false,
          error: {
            code: "UNAVAILABLE",
            retryable: false,
            message: "Worker transcript commit failed; check Gateway logs.",
            details: { reason: "gateway-unavailable" },
          },
        });
      });
    } else {
      accept();
    }
  }

  private handleLiveEvent(socket: WebSocket, frame: WorkerLiveEventRequestFrame): void {
    this.methods.push(frame.method);
    this.liveEventRequests.push(structuredClone(frame.params));
    this.applicationOrder.push(
      frame.params.event.kind === "lifecycle"
        ? `live:lifecycle:${frame.params.event.payload.phase}`
        : `live:${frame.params.event.kind}`,
    );
    if (this.options.silenceFirstRpcResponses && this.liveEventRequests.length === 1) {
      return;
    }
    if (this.options.liveFailure) {
      this.reject(socket, frame.id, "worker live event rejected", {
        reason: this.options.liveFailure,
      });
      return;
    }
    this.reply(socket, frame.id, { ackedSeq: frame.params.seq });
  }

  private handleInference(socket: WebSocket, frame: WorkerInferenceStartRequestFrame): void {
    this.methods.push(frame.method);
    this.inferenceRequests.push(structuredClone(frame.params));
    this.applicationOrder.push("inference");
    if (this.inferencePlanIndex === 0 && this.options.execApprovals) {
      saveExecApprovals(this.options.execApprovals);
    }
    this.inferenceStarted.resolve();
    if (this.options.silenceFirstRpcResponses && this.inferenceRequests.length === 1) {
      return;
    }
    this.reply(socket, frame.id, { status: "accepted" });
    const plan = this.options.inferencePlans?.[this.inferencePlanIndex] ?? "text";
    this.inferencePlanIndex += 1;
    const output = this.inferenceOutput(socket, frame.params);
    if (typeof plan === "object") {
      this.sendToolCallTurn(output, plan);
      return;
    }
    if (
      plan === "read-image" ||
      plan === "computer" ||
      plan === "invalid-exec" ||
      plan === "failing-read"
    ) {
      return this.sendToolCallTurn(output, TOOL_PLANS[plan]);
    }
    if (plan === "hold") {
      return;
    }
    if (plan === "fence") {
      setTimeout(() => socket.close(1008, "owner-epoch-mismatch"), 5);
      return;
    }
    if (plan === "error" || plan === "cancelled") {
      output.finish({
        type: "error",
        reason: plan === "error" ? "provider-error" : "cancelled",
        message: plan === "error" ? "fixture provider failed" : "fixture inference cancelled",
      });
      return;
    }
    if (plan === "tool" || plan === "safe-tool" || plan === "background-tool") {
      return this.sendToolCallTurn(
        output,
        buildWorkerExecToolCall(this.options, {
          background: plan === "background-tool",
          safe: plan === "safe-tool",
        }),
      );
    }
    if (plan === "process-poll" || plan === "process-kill") {
      const processResult = this.messages.find(
        (message) => message.role === "toolResult" && message.toolName === "exec",
      );
      const details = processResult?.role === "toolResult" ? processResult.details : undefined;
      this.sendToolCallTurn(output, {
        args: {
          action: plan === "process-poll" ? "poll" : "kill",
          sessionId: isRecord(details) ? details.sessionId : undefined,
        },
        toolCallId: plan,
        toolName: "process",
      });
      return;
    }
    if (plan === "empty-terminal" || plan === "empty-length" || plan === "overflow-length") {
      const message = assistantMessage([], plan === "empty-terminal" ? "stop" : "length");
      if (plan === "overflow-length") {
        // A provider that truncates at the context window reports no output.
        message.usage = createUsageFixture(10_000_000, 0, 10_000_000);
      }
      this.sendTurn(
        output,
        [
          { type: "text_start", contentIndex: 0 },
          { type: "text_delta", contentIndex: 0, delta: "discarded draft" },
        ],
        () => ({ type: "done", message }),
      );
      return;
    }
    this.sendTextTurn(output, plan);
  }

  private sendTurn(
    output: InferenceOutput,
    events: WorkerInferenceEventFrame["payload"]["event"][],
    outcome: () => WorkerInferenceTerminalOutcome,
  ): void {
    output.event({
      type: "start",
      resolvedModel: { api: "openai-responses", ...MODEL_REF },
      timestamp: Date.now(),
    });
    events.forEach(output.event);
    output.finish(outcome());
  }

  private sendTextTurn(output: InferenceOutput, plan: TextPlan): void {
    const burst = plan === "burst-text" || plan === "oversized-text" || plan === "oversized-error";
    const chunks = burst
      ? Array.from({ length: plan === "burst-text" ? 1_100 : 1_700 }, (_, i) =>
          sha256(String(i)).slice(0, 40),
        )
      : [TEXT_PLANS[plan]];
    const events: WorkerInferenceEventFrame["payload"]["event"][] = [
      { type: "text_start", contentIndex: 0 },
    ];
    for (const delta of chunks) {
      events.push({ type: "text_delta", contentIndex: 0, delta });
    }
    if (!burst) {
      events.push({ type: "text_end", contentIndex: 0 });
    }
    this.sendTurn(output, events, () => {
      if (plan === "oversized-error") {
        return {
          type: "error",
          reason: "provider-error",
          message: "fixture provider failed after streaming",
        };
      }
      return {
        type: "done",
        message: assistantMessage(
          [{ type: "text", text: chunks.join("") }],
          plan === "length" ? "length" : "stop",
        ),
      };
    });
  }

  private sendToolCallTurn(output: InferenceOutput, tool: ToolCallPlan): void {
    const { args, toolCallId, toolName } = tool;
    const encodedArgs = JSON.stringify(args);
    this.sendTurn(
      output,
      [
        { type: "toolcall_start", contentIndex: 0, id: toolCallId, toolName },
        { type: "toolcall_delta", contentIndex: 0, delta: encodedArgs },
        { type: "toolcall_end", contentIndex: 0 },
      ],
      () => ({
        type: "done",
        message: assistantMessage(
          [{ type: "toolCall", id: toolCallId, name: toolName, arguments: args }],
          "toolUse",
        ),
      }),
    );
  }

  private inferenceOutput(socket: WebSocket, params: WorkerInferenceStartParams): InferenceOutput {
    const { runEpoch, sessionId, runId, turnId } = params;
    const identity = { runEpoch, sessionId, runId, turnId };
    let seq = 0;
    return {
      event: (event) =>
        this.send(socket, {
          type: "event",
          event: "worker.inference.event",
          payload: { ...identity, seq: ++seq, event },
        } satisfies WorkerInferenceEventFrame),
      finish: (outcome) =>
        this.send(socket, {
          type: "event",
          event: "worker.inference.terminal",
          payload: { ...identity, seq: ++seq, outcome },
        } satisfies WorkerInferenceTerminalFrame),
    };
  }

  private send(socket: WebSocket, frame: object): void {
    if (socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(frame));
    }
  }

  private reply(socket: WebSocket, id: string, payload: object): void {
    this.send(socket, { type: "res", id, ok: true, payload });
  }

  private reject(
    socket: WebSocket,
    id: string,
    message: string,
    details: object,
    retryable?: true,
  ): void {
    this.send(socket, {
      type: "res",
      id,
      ok: false,
      error: { code: "INVALID_REQUEST", message, details, ...(retryable ? { retryable } : {}) },
    });
  }
}

function descriptor(socketPath: string, workspaceDir: string): WorkerLaunchDescriptor {
  return createWorkerLaunchDescriptorForTest({
    connectionEndpoint: { kind: "unix", socketPath },
    admission: {
      environmentId: "worker-environment",
      credential: CREDENTIAL,
      sessionId: SESSION_ID,
      ownerEpoch: OWNER_EPOCH,
      handshake: {
        bundleHash: BUNDLE_HASH,
        openclawVersion: "worker-test",
        protocolFeatures: [...WORKER_PROTOCOL_FEATURES],
      },
    },
    assignment: {
      agentId: "worker-agent",
      runId: RUN_ID,
      operationalRunInstance: createOperationalRunInstanceRef(RUN_ID),
      agentRuntimeIdentityToken: "test-agent-runtime-token",
      turnId: "worker-turn",
      prompt: "Complete the worker turn.",
      workspaceDir,
      modelRef: MODEL_REF,
      inferenceOptions: { reasoning: "off" },
      transcript: { baseLeafId: "leaf-base", nextSeq: 3 },
      liveEvents: { ackedSeq: 0, nextSeq: 1 },
      toolAuthority: {
        allowedToolNames: ["read", "write", "edit", "apply_patch", "exec", "process"],
        exec: { host: "gateway", security: "full", ask: "off" },
      },
    },
  });
}

const gateways: FakeWorkerGateway[] = [];
const tempDirs: string[] = [];
let receipts: FixtureReceiptChannel;

beforeAll(async () => {
  receipts = await openFixtureReceiptChannel();
});
afterAll(async () => {
  await receipts.close();
});

async function setup(options?: FakeGatewayOptions): Promise<{
  gateway: FakeWorkerGateway;
  workspaceDir: string;
  launch: WorkerLaunchDescriptor;
}> {
  const gateway = new FakeWorkerGateway(options);
  gateways.push(gateway);
  await gateway.start();
  const workspaceDir = await mkdtemp(path.join(tmpdir(), "openclaw-worker-workspace-"));
  tempDirs.push(workspaceDir);
  const launch = descriptor(gateway.socketPath, workspaceDir);
  gateway.toolSurface = () =>
    createWorkerToolSurfaceForTest({
      assignment: launch.assignment,
      config: gateway.config,
      sessionId: SESSION_ID,
    });
  return { gateway, workspaceDir, launch };
}

async function withConnection(
  options: FakeGatewayOptions,
  run: (
    connection: ReturnType<typeof createWorkerConnection>,
    gateway: FakeWorkerGateway,
  ) => Promise<void>,
  connectionOptions: Partial<Parameters<typeof createWorkerConnection>[0]> = {},
) {
  const { gateway, launch } = await setup(options);
  const connection = createWorkerConnectionForTest(launch, connectionOptions);
  try {
    await run(connection, gateway);
  } finally {
    await connection.stop();
  }
}

function nextTurn(launch: WorkerLaunchDescriptor, gateway: FakeWorkerGateway, index: number) {
  const next = structuredClone(launch);
  next.assignment.runId = `worker-next-run-${index}`;
  next.assignment.turnId = `worker-next-turn-${index}`;
  next.assignment.operationalRunInstance = createOperationalRunInstanceRef(next.assignment.runId);
  next.assignment.agentRuntimeIdentityToken = `next-test-runtime-token-${index}`;
  next.admission.credential = `next-test-worker-credential-${index}`;
  next.assignment.initialMessages = gateway.messages;
  return next;
}

const managedCommand = () => createManagedWorkerCommandForTest(SESSION_ID);

registerWorkerBackgroundExecLifecycleTests({
  setup,
  waitForFast,
  bundleHash: BUNDLE_HASH,
  sessionId: SESSION_ID,
  inferenceStartTimeoutMs: WORKER_INFERENCE_START_TIMEOUT_MS,
});

afterEach(async () => {
  browserRuntimeMocks.createWorkerBrowserToolRuntime.mockClear();
  browserRuntimeMocks.dispose.mockClear();
  for (const gateway of gateways.splice(0)) {
    await gateway.stop();
  }
  await closeAgentAndStateDatabasesForTest();
  for (const tempDir of tempDirs.splice(0)) {
    await rm(tempDir, { recursive: true, force: true });
  }
});

it.each(["read", "exec", "read-then-exec"] as const)(
  "keeps a recovery echo out of worker delivery and preserves completed work after %s",
  async (scenario) => {
    const read = toolCall("read", "read-note", { path: "note.txt" });
    const echoPlan = scenario === "exec" ? "settled-echo" : "read-echo";
    const { gateway, workspaceDir, launch } = await setup({
      inferencePlans: [
        scenario === "exec" ? "safe-tool" : read,
        "empty-terminal",
        ...(scenario === "read-then-exec" ? (["safe-tool"] as const) : []),
        echoPlan,
        "text",
      ],
    });
    await writeFile(path.join(workspaceDir, "note.txt"), "test note");
    const result = await runWorkerDescriptor(launch);
    const echo = TEXT_PLANS[echoPlan];
    expect(JSON.stringify(gateway.inferenceRequests[2]?.context.messages)).toContain(echo);
    expect(JSON.stringify(gateway.liveEventRequests)).not.toContain(echo);
    const assistants = gateway.messages.filter((message) => message.role === "assistant");
    expect(JSON.stringify(assistants)).not.toContain(echo);
    const tools = gateway.messages.filter((message) => message.role === "toolResult");
    expect(tools.map((message) => message.toolName)).toEqual(
      scenario === "read-then-exec" ? ["read", "exec"] : [scenario],
    );
    expect(result.status).toBe("completed");
    expect(gateway.inferenceRequests).toHaveLength(scenario === "read-then-exec" ? 5 : 4);
    const retry = gateway.inferenceRequests.at(-1)?.context;
    expect(retry?.tools ?? []).toEqual([]);
    expect(
      JSON.stringify(retry?.messages.filter((message) => message.role === "assistant")),
    ).not.toContain(echo);
    expect(assistants.at(-1)?.content).toEqual([{ type: "text", text: "worker reply" }]);
  },
);

it.each([32_000, 200_000])("bounds a worker read for a %i-token context", async (tokens) => {
  const { gateway, workspaceDir, launch } = await setup({
    inferencePlans: [toolCall("read", "read-notes", { path: "notes.txt" }), "text"],
  });
  const data = "sample text\n".repeat(1_666).trimEnd();
  await writeFile(path.join(workspaceDir, "notes.txt"), data);
  const surface = gateway.toolSurface();
  surface.policy.modelContextWindowTokens = tokens;
  gateway.toolSurface = () => surface;
  const result = await runWorkerDescriptor(parseWorkerLaunchDescriptor(launch));
  expect(result.status).toBe("completed");
  const reply = gateway.inferenceRequests[1]?.context.messages.find((m) => m.role === "toolResult");
  expect(reply).toMatchObject({ role: "toolResult", toolName: "read", isError: false });
  const part = reply?.content[0];
  if (part?.type !== "text") {
    throw new Error("Expected text from read");
  }
  if (tokens === 200_000) {
    expect(part.text).toBe(data);
  } else {
    expect(part.text).toContain("sample text");
    expect(part.text.length).toBeLessThanOrEqual(16_000);
  }
});

it("settles a real image above 64 KiB through input and a tool result", async () => {
  const { gateway, workspaceDir, launch } = await setup({
    inferencePlans: ["read-image", "text"],
  });
  const png = createNoisyPngBuffer(256, 256);
  expect(png.length).toBeGreaterThan(64 * 1024);
  const image = { type: "image" as const, data: png.toString("base64"), mimeType: "image/png" };
  await writeFile(path.join(workspaceDir, "attachment.png"), png);
  launch.assignment.prompt = [image];
  launch.assignment.initialMessages = [{ role: "user", content: [image], timestamp: 1 }];

  const result = await runWorkerDescriptor(parseWorkerLaunchDescriptor(launch));

  expect(result.status).toBe("completed");
  expect(gateway.inferenceRequests).toHaveLength(2);
  expect(
    gateway.inferenceRequests[0]?.context.messages
      .filter((message) => message.role === "user")
      .map((message) => message.content),
  ).toEqual([[image], [image]]);
  const messages = gateway.messages;
  const toolResult = messages.find((message) => message.role === "toolResult");
  expect(toolResult).toMatchObject({ role: "toolResult", toolName: "read", isError: false });
  expect(toolResult?.content).toContainEqual(image);
  expect(gateway.inferenceRequests[1]?.context.messages).toContainEqual(toolResult);
  expect(messages.at(-1)?.role).toBe("assistant");
  expect(
    gateway.applicationOrder.findIndex((entry) => entry === "live:lifecycle:finishing"),
  ).toBeGreaterThan(
    gateway.applicationOrder.findLastIndex((entry) => entry.startsWith("transcript:")),
  );
});

registerWorkerPromptTests({ setup, modelRef: MODEL_REF });

it.each(["placement", "gateway"] as const)(
  "includes local shell facts only for tools executed at the worker (%s)",
  async (execution) => {
    const { gateway, launch } = await setup({ inferencePlans: ["text"] });
    const surface = gateway.toolSurface();
    const shellNames = new Set(["exec", "process"]);
    for (const entry of surface.tools) {
      if (shellNames.has(entry.definition.name)) {
        entry.execution = execution;
      }
    }
    if (execution === "gateway") {
      launch.assignment.toolAuthority.allowedToolNames =
        launch.assignment.toolAuthority.allowedToolNames.filter((name) => !shellNames.has(name));
    }
    gateway.toolSurface = () => surface;
    launch.assignment.runtimeContext = [{ kind: "conversation-data", text: "worker context" }];

    await expect(runWorkerDescriptor(parseWorkerLaunchDescriptor(launch))).resolves.toMatchObject({
      status: "completed",
    });
    const { context } = gateway.inferenceRequests[0]!;
    expect(context.tools?.map((tool) => tool.name)).toEqual(
      expect.arrayContaining(["exec", "process"]),
    );
    const messages = JSON.stringify(context.messages);
    expect(messages.includes("Active exec sessions at turn start (snapshot):")).toBe(
      execution === "placement",
    );
    if (process.platform === "win32") {
      expect(messages.includes("## Approved executables")).toBe(execution === "placement");
    }
  },
);

it.for(["allow", "block"] as const)(
  "overlaps tool preparation with admission but waits for %s before inference",
  async (outcome, context) => {
    const admission = createDeferred<(outcome: "allow" | "block") => void>();
    const browserStarted = createDeferred();
    const browserReady = createDeferred();
    const { gateway, launch } = await setup({ onTurnAdmission: admission.resolve });
    launch.assignment.browser = {
      cdpUrl: "http://127.0.0.1:9222",
      launcherPath: "/synthetic/browser",
    };
    launch.assignment.toolAuthority.allowedToolNames.push("browser");
    const dispose = vi.fn(async () => {});
    const controller = new AbortController();
    browserRuntimeMocks.createWorkerBrowserToolRuntime.mockImplementationOnce(async () => {
      browserStarted.resolve();
      await browserReady.promise;
      return {
        tool: {
          name: "browser",
          label: "Browser",
          description: "Fixture browser",
          parameters: Type.Object({}),
          execute: async () => ({ content: [] }),
        },
        dispose,
      };
    });
    const running = runWorkerDescriptor(launch, { signal: controller.signal });
    let reply: ((outcome: "allow" | "block") => void) | undefined;
    try {
      await withinTest(browserStarted.promise, context.signal);
      reply = await withinTest(admission.promise, context.signal);
      expect(gateway.inferenceRequests).toEqual([]);
      expect(gateway.transcriptRequests).toEqual([]);
      expect(gateway.liveEventRequests).toEqual([]);
      browserReady.resolve();
      reply(outcome);
      expect(await running).toMatchObject({ status: "completed" });
      expect(gateway.inferenceRequests).toHaveLength(outcome === "allow" ? 1 : 0);
      expect(dispose).toHaveBeenCalledOnce();
      if (outcome === "allow") {
        expect(
          gateway.inferenceRequests[0]?.context.tools?.some((tool) => tool.name === "browser"),
        ).toBe(true);
      } else {
        expect(gateway.transcriptRequests).toEqual([]);
      }
    } finally {
      browserReady.resolve();
      reply?.(outcome);
      controller.abort();
      await running.catch(() => {});
    }
  },
);

it("settles steering held by a blocked turn before its terminal", async (context) => {
  const admission = createDeferred<(outcome: "allow" | "block") => void>();
  const { gateway, launch } = await setup({ onTurnAdmission: admission.resolve });
  const running = runWorkerDescriptor(launch);
  const reply = await withinTest(admission.promise, context.signal);
  const target = { runEpoch: launch.admission.ownerEpoch, runId: launch.assignment.runId };
  gateway.sendTurnSteer("worker.turn.steer", { ...target, steerIdentity: "held", text: "held" });
  gateway.sendTurnSteer("worker.turn.steer", {
    ...target,
    steerIdentity: "cancelled",
    text: "cancelled",
  });
  gateway.sendTurnSteer("worker.turn.steer.withdraw", { ...target, steerIdentity: "cancelled" });
  await waitForFast(() =>
    expect(gateway.applicationOrder).toContain("receipt:cancelled:withdrawn"),
  );
  expect(gateway.applicationOrder.filter((entry) => entry.startsWith("receipt:"))).toEqual([
    "receipt:cancelled:withdrawn",
  ]);
  reply("block");

  expect(await running).toMatchObject({ status: "completed" });
  expect(gateway.inferenceRequests).toEqual([]);
  const order = gateway.applicationOrder;
  const terminal = order.findIndex(
    (entry) => entry.startsWith("live:lifecycle:") && entry !== "live:lifecycle:start",
  );
  expect(terminal).toBeGreaterThan(-1);
  expect(order.filter((entry) => entry.startsWith("receipt:"))).toEqual([
    "receipt:cancelled:withdrawn",
    "receipt:held:refused",
  ]);
  expect(order.indexOf("receipt:held:refused")).toBeLessThan(terminal);
});

it.for(["accepted", "failed"] as const)(
  "pipelines initial input before its ACK (%s commit)",
  async (outcome, context) => {
    const firstCommit = createDeferred<{ accept: () => void; reject: () => void }>();
    const { gateway, launch } = await setup({
      inferencePlans: [outcome === "failed" ? "hold" : "text"],
      onFirstTranscript: (accept, reject) => firstCommit.resolve({ accept, reject }),
    });
    launch.assignment.runtimeContext = [{ kind: "conversation-data", text: "fixture context" }];
    let completed = false;
    const running = runWorkerDescriptor(launch).then(
      (value) => {
        completed = true;
        return { kind: "completed", value };
      },
      (error: unknown) => {
        completed = true;
        return { kind: "failed", error };
      },
    );
    const commit = await withinTest(firstCommit.promise, context.signal);
    try {
      await withinTest(gateway.waitForInferenceStart(), context.signal);
      expect(completed).toBe(false);
      expect(gateway.transcriptRequests).toHaveLength(1);
      expect(gateway.transcriptRequests[0]?.messages.map((message) => message.role)).toEqual([
        "user",
        "custom",
      ]);
      commit[outcome === "accepted" ? "accept" : "reject"]();
      const result = await running;
      expect(gateway.inferenceRequests).toHaveLength(1);
      if (outcome === "failed") {
        expect(result).toMatchObject({
          kind: "failed",
          error: { message: "Worker transcript commit failed; check Gateway logs." },
        });
        expect(
          gateway.methods.filter((method) => method === "worker.inference.cancel"),
        ).toHaveLength(1);
        expect(gateway.acceptedTranscriptRequests).toEqual([]);
        expect(gateway.transcriptRequests).toHaveLength(1);
      } else {
        expect(result).toMatchObject({ kind: "completed", value: { status: "completed" } });
        expect(gateway.messages.filter((message) => message.role === "assistant")).toHaveLength(1);
        expect(gateway.liveEventRequests.at(-1)?.event).toMatchObject({
          kind: "lifecycle",
          payload: { phase: "finishing" },
        });
      }
    } finally {
      commit[outcome === "accepted" ? "accept" : "reject"]();
      await running;
    }
  },
);

registerWorkerGatewayToolAvailabilityTests({ setup });

it("settles Browser, computer, and transcript owners concurrently before finishing", async () => {
  const browserRelease = createDeferred();
  let browserPending = false;
  let overlappingComputerClose = false;
  let overlappingTranscriptSettlement = false;
  const { gateway, launch } = await setup({
    inferencePlans: ["computer", "text"],
    computerSnapshot: createSolidPngBuffer(512, 512, { r: 0, g: 128, b: 255 }).toString("base64"),
    onComputerClose: () => {
      overlappingComputerClose = browserPending;
      browserRelease.resolve();
    },
  });
  browserRuntimeMocks.dispose.mockImplementationOnce(async () => {
    browserPending = true;
    await browserRelease.promise;
    browserPending = false;
    gateway.applicationOrder.push("browser:disposed");
  });
  const createTranscript = workerTranscriptRuntime.createWorkerTranscriptRuntime;
  const transcriptSpy = vi
    .spyOn(workerTranscriptRuntime, "createWorkerTranscriptRuntime")
    .mockImplementation((client, signal) => {
      const runtime = createTranscript(client, signal);
      const settle = runtime.withSessionWriteSettlement;
      runtime.withSessionWriteSettlement = (operation) => {
        overlappingTranscriptSettlement ||= browserPending;
        return settle(operation);
      };
      return runtime;
    });
  launch.assignment.toolAuthority.allowedToolNames = ["browser", "computer"];
  launch.assignment.browser = { ...BROWSER };
  launch.assignment.computer = computerDescriptor();
  try {
    await expect(runWorkerDescriptor(launch)).resolves.toMatchObject({ status: "completed" });
  } finally {
    browserRelease.resolve();
    transcriptSpy.mockRestore();
  }

  expect(gateway.inferenceRequests[0]?.context.tools?.map((tool) => tool.name)).toEqual([
    "browser",
    "computer",
  ]);
  expect(browserRuntimeMocks.createWorkerBrowserToolRuntime).toHaveBeenCalledWith({
    descriptor: launch.assignment.browser,
    sessionKey: `agent:worker-agent:worker:${SESSION_ID}`,
    stateDir: expect.any(String),
    workspaceDir: await realpath(launch.assignment.workspaceDir),
  });
  expect(browserRuntimeMocks.dispose).toHaveBeenCalledOnce();
  expect(overlappingComputerClose).toBe(true);
  expect(overlappingTranscriptSettlement).toBe(true);
  expect(gateway.applicationOrder.indexOf("browser:disposed")).toBeLessThan(
    gateway.applicationOrder.indexOf("live:lifecycle:finishing"),
  );
  expect(gateway.applicationOrder.indexOf("computer:close")).toBeLessThan(
    gateway.applicationOrder.indexOf("live:lifecycle:finishing"),
  );
  expect(
    gateway.applicationOrder.findLastIndex((entry) => entry.startsWith("transcript:")),
  ).toBeLessThan(gateway.applicationOrder.indexOf("live:lifecycle:finishing"));
});

it.each(["error", "setup"] as const)(
  "retains browser disposal failure together with the %s outcome",
  async (outcome) => {
    const { gateway, launch } = await setup({
      inferencePlans: [outcome === "error" ? "error" : "text"],
    });
    launch.assignment.toolAuthority.allowedToolNames = ["browser"];
    launch.assignment.browser = { ...BROWSER };
    const setupFailure =
      outcome === "setup"
        ? vi.spyOn(AgentSession.prototype, "replaceCustomTools").mockImplementationOnce(() => {
            throw new Error("fixture setup failed");
          })
        : undefined;
    browserRuntimeMocks.dispose.mockRejectedValueOnce(new Error("fixture browser cleanup failed"));
    try {
      if (outcome === "setup") {
        const error = await runWorkerDescriptor(launch).catch((cause: unknown) => cause);
        expect(formatErrorMessage(error)).toContain("fixture setup failed");
        expect(formatErrorMessage(error)).toContain("fixture browser cleanup failed");
        expect(hasModelFallbackStop(error)).toBe(true);
        expect(gateway.liveEventRequests).toHaveLength(0);
      } else {
        await expect(runWorkerDescriptor(launch)).resolves.toMatchObject({ status: "failed" });
        expect(gateway.liveEventRequests.at(-1)?.event.payload).toMatchObject({
          phase: "finishing",
          stopReason: "error",
          error: expect.stringContaining("fixture browser cleanup failed"),
          replayInvalid: true,
        });
        expect(gateway.liveEventRequests.at(-1)?.event.payload).toMatchObject({
          error: expect.stringContaining("fixture provider failed"),
        });
      }
      expect(browserRuntimeMocks.dispose).toHaveBeenCalledOnce();
    } finally {
      setupFailure?.mockRestore();
    }
  },
);

it.each(["error", "cancelled"] as const)(
  "keeps desktop images through RPC, transcript, and inference before failed cleanup (%s)",
  async (terminal) => {
    const computerSnapshot = createNoisyPngBuffer(512, 512).toString("base64");
    expect(computerSnapshot.length).toBeGreaterThan(64 * 1024);
    const { gateway, launch } = await setup({
      inferencePlans: ["computer", terminal],
      computerSnapshot,
      computerCleanupFailure: true,
    });
    launch.assignment.toolAuthority.allowedToolNames = ["computer"];
    launch.assignment.computer = computerDescriptor();

    await expect(runWorkerDescriptor(launch)).resolves.toMatchObject({
      status: "failed",
    });

    expect(gateway.computerRequests.map((request) => request.command)).toEqual([
      "screen.snapshot",
      "computer.act",
    ]);
    expect(JSON.parse(gateway.computerRequests[1]!.paramsJson)).toMatchObject({
      action: "__close_execution",
    });
    const screenshot = gateway.messages.find(
      (message) => message.role === "toolResult" && message.toolName === "computer",
    );
    expect(screenshot).toMatchObject({
      isError: false,
      content: expect.arrayContaining([expect.objectContaining({ type: "image" })]),
    });
    if (screenshot?.role !== "toolResult") {
      throw new Error("Expected computer tool result");
    }
    const image = screenshot.content.find((part) => part.type === "image");
    expect(image?.type === "image" && image.data.length).toBeGreaterThan(64 * 1024);
    expect(gateway.inferenceRequests[1]?.context.messages).toContainEqual(screenshot);
    const computer = gateway.inferenceRequests[0]?.context.tools?.find(
      (tool) => tool.name === "computer",
    );
    expect(computer?.parameters).not.toHaveProperty("properties.node");
    expect(computer?.parameters).not.toHaveProperty("properties.gatewayToken");
    expect(gateway.applicationOrder.indexOf("computer:close")).toBeLessThan(
      gateway.applicationOrder.indexOf("live:lifecycle:finishing"),
    );
    const finalEvent = gateway.liveEventRequests.at(-1)?.event;
    expect(finalEvent).toMatchObject({
      kind: "lifecycle",
      payload: {
        phase: "finishing",
        replayInvalid: true,
        stopReason: terminal === "cancelled" ? "aborted" : "error",
      },
    });
    for (const text of terminal === "cancelled"
      ? ["fixture inference cancelled", "fixture desktop cleanup failed"]
      : [
          "fixture provider failed",
          "computer: session desktop cleanup failed | fixture desktop cleanup failed",
        ]) {
      expect(finalEvent?.payload).toHaveProperty("error", expect.stringContaining(text));
    }
  },
);

it.each([
  { authority: ["browser"] as const, browser: undefined },
  {
    authority: ["read"] as const,
    browser: BROWSER,
  },
])("fails before inference when Browser authority and descriptor disagree", async (testCase) => {
  const { gateway, launch } = await setup();
  launch.assignment.toolAuthority.allowedToolNames = [...testCase.authority];
  if (testCase.browser) {
    launch.assignment.browser = testCase.browser;
  } else {
    delete launch.assignment.browser;
  }

  await expect(runWorkerDescriptor(launch)).rejects.toThrow(
    "Worker Browser authority and launch descriptor must be provided together",
  );
  expect(gateway.inferenceRequests).toHaveLength(0);
});

registerWorkerGatewayToolRpcTests({ setup });

it.each([
  ["sessions_spawn", "call-durable-spawn", { task: "start a nested cloud child" }, true],
  ["portal", "call-portal-once", { action: "open", port: 3000 }, false],
] as const)(
  "respects %s replay policy after response loss",
  async (toolId, toolCallId, args, replay) => {
    await withConnection(
      { dropSessionToolResponses: replay ? 2 : 1 },
      async (connection, gateway) => {
        let readyCalls = 0;
        connection.onStateChange((state) => {
          if (state.kind === "ready") {
            readyCalls += 1;
          }
        });
        await connection.start();
        const request = { generation: "runtime-surface", toolId, toolCallId, arguments: args };
        if (replay) {
          await expect(
            connection.invokeGatewayTool(request, { replay: true }),
          ).resolves.toMatchObject({
            ok: true,
            payload: { content: [{ type: "text", text: "child accepted" }] },
          });
          expect({ connections: gateway.connectionCount, readyCalls }).toEqual({
            connections: 3,
            readyCalls: 3,
          });
          expect(gateway.gatewayToolRequests).toEqual([request, request, request]);
        } else {
          await expect(connection.invokeGatewayTool(request)).rejects.toMatchObject({
            name: "WorkerConnectionInterruptedError",
          });
          expect(gateway.gatewayToolRequests).toEqual([request]);
        }
      },
      { reconnectBackoff: RECONNECT_BACKOFF },
    );
  },
);

it("requires authoritative terminal delivery after degrading preview live events", async () => {
  const { gateway, launch } = await setup({ liveFailure: "capacity-exceeded" });

  await expect(runWorkerDescriptor(launch)).rejects.toThrow("worker live event rejected");

  expect(gateway.inferenceRequests).toHaveLength(1);
  expect(gateway.messages.map((message) => message.role)).toEqual(["user", "assistant"]);
  expect(gateway.liveEventRequests.length).toBeGreaterThanOrEqual(2);
  expect(gateway.liveEventRequests.at(-1)?.event).toMatchObject({
    kind: "lifecycle",
    payload: { phase: "finishing" },
  });
});

it("fails closed when worker admission is rejected", async () => {
  const { gateway, launch } = await setup({ admissionFailure: "invalid-credential" });

  await expect(runWorkerDescriptor(launch)).rejects.toThrow("worker admission rejected");
  expect(gateway.connectionCount).toBe(1);
});

it.each(["initial admission", "running turn"] as const)(
  "marks only an initial admission deadline as safe to re-arm: %s",
  async (phase) => {
    const workspaceDir = await mkdtemp(path.join(tmpdir(), "openclaw-worker-admission-"));
    tempDirs.push(workspaceDir);
    const launch = descriptor(path.join(workspaceDir, "gateway.sock"), workspaceDir);
    const connection = createWorkerConnectionForTest(launch);
    const deadline = new WorkerAdmissionDeadlineExceededError(
      "no admission after 3 attempts to gateway.sock: connect ECONNREFUSED",
    );
    const start = vi.spyOn(connection, "start");
    if (phase === "initial admission") {
      start.mockRejectedValue(deadline);
    } else {
      start.mockResolvedValue(
        createWorkerHelloForTest(launch.admission, {
          generation: "surface",
          presentation: createToolSurfacePresentationForTest(),
          tools: [],
          policy: prepareCoreToolPolicy({}),
        }),
      );
    }
    const connectionModule = await import("./worker-connection.js");
    const factory = vi
      .spyOn(connectionModule, "createWorkerConnection")
      .mockImplementation((options) => {
        options.onConnectionFailure?.(new Error("connect ECONNREFUSED"));
        return connection;
      });
    const embeddedRuntime = await import("./embedded-agent.runtime.js");
    const runTurn = vi.spyOn(embeddedRuntime, "runWorkerEmbeddedTurn").mockRejectedValue(deadline);
    try {
      if (phase === "initial admission") {
        await expect(runWorkerDescriptor(launch)).resolves.toEqual({
          status: "not-started",
          reason: "admission-deadline",
          errorText: expect.stringContaining("connect ECONNREFUSED"),
        });
        expect(runTurn).not.toHaveBeenCalled();
      } else {
        await expect(runWorkerDescriptor(launch)).rejects.toBe(deadline);
        expect(runTurn).toHaveBeenCalledOnce();
      }
    } finally {
      runTurn.mockRestore();
      factory.mockRestore();
      start.mockRestore();
      await connection.stop();
    }
  },
);

it("exits cleanly when admission observes a superseded owner epoch", async () => {
  const { launch } = await setup({ admissionFailure: "owner-epoch-mismatch" });

  await expect(runWorkerDescriptor(launch)).resolves.toEqual({
    status: "fenced",
    reason: "owner-epoch-mismatch",
  });
});

it("sends remote inference cancellation before stopping an active worker", async () => {
  const { gateway, launch } = await setup({ inferencePlans: ["hold"] });
  const controller = new AbortController();
  const result = runWorkerDescriptor(launch, { signal: controller.signal });
  await gateway.waitForInferenceStart();

  controller.abort(new Error("operator stopped worker"));

  await expect(result).rejects.toThrow("operator stopped worker");
  expect(gateway.methods).toContain("worker.inference.cancel");
  expect(gateway.liveEventRequests.at(-1)?.event).toMatchObject({
    kind: "lifecycle",
    payload: { phase: "finishing", aborted: true },
  });
});

registerWorkerNativeInferenceTests({ setup });

it("bounds shutdown when remote inference cancellation cannot settle", async () => {
  const { gateway, launch } = await setup({
    inferencePlans: ["hold"],
    outageOnInferenceCancel: true,
  });
  const controller = new AbortController();
  const result = runWorkerDescriptor(launch, { signal: controller.signal });
  await gateway.waitForInferenceStart();

  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const timeoutSpy = vi.spyOn(globalThis, "setTimeout");
  try {
    const rejected = expect(result).rejects.toThrow("operator stopped worker during outage");

    controller.abort(new Error("operator stopped worker during outage"));
    expect(timeoutSpy).toHaveBeenCalledWith(expect.any(Function), 1_000);
    await vi.advanceTimersByTimeAsync(1_000);

    await rejected;
    expect(gateway.methods).toContain("worker.inference.cancel");
  } finally {
    timeoutSpy.mockRestore();
    vi.useRealTimers();
  }
});

it("fails closed when a heartbeat is rejected without fencing", async () => {
  const { launch } = await setup({
    inferencePlans: ["hold"],
    heartbeatFailure: "credential-expired",
    heartbeatIntervalMs: 1,
  });

  await expect(runWorkerDescriptor(launch)).rejects.toThrow(
    "worker heartbeat rejected: credential-expired",
  );
});

it.each(["oversized-text", "oversized-error"] as const)(
  "preserves %s output above the control-frame budget",
  async (plan) => {
    const { gateway, launch } = await setup({ inferencePlans: [plan] });

    await expect(runWorkerDescriptor(launch)).resolves.toMatchObject({
      status: plan === "oversized-text" ? "completed" : "failed",
      ...(plan === "oversized-error" ? { reason: "turn-failed" } : {}),
      transcriptLeafId: expect.any(String),
      transcriptNextSeq: expect.any(Number),
    });
    const assistant = gateway.transcriptRequests
      .flatMap((request) => request.messages)
      .toReversed()
      .find((message) => message.role === "assistant");
    const text = Array.from({ length: 1_700 }, (_, i) => sha256(String(i)).slice(0, 40)).join("");
    expect(assistant).toMatchObject({
      role: "assistant",
      stopReason: plan === "oversized-text" ? "stop" : "error",
      content: [{ type: "text", text }],
    });
    if (plan === "oversized-text") {
      expect(assistant).toMatchObject({
        usage: USAGE,
      });
    }
    for (const request of gateway.transcriptRequests) {
      expect(Buffer.byteLength(JSON.stringify(request), "utf8")).toBeLessThan(25 * 1024 * 1024);
    }
  },
);

registerWorkerManagedExecLifecycleTests({
  setup,
  managedCommand,
  nextTurn,
  workerSessions,
  waitForFast,
});

registerWorkerExecEnvironmentFinalizationTests({
  runExecProcess,
  createWorkerRuntimeEnvironment,
});

it("revokes local tool handles when their worker turn closes", async () => {
  const { launch } = await setup();
  const adapter = await import("../agents/agent-tool-definition-adapter.js");
  const finalize = vi.spyOn(adapter, "toToolDefinitions");
  try {
    await expect(runWorkerDescriptor(launch)).resolves.toMatchObject({ status: "completed" });
    const tools = finalize.mock.calls.at(-1)![0];
    for (const [name, args] of [
      ["process", { action: "list" }],
      ["exec", { command: "echo stale-worker" }],
    ] as const) {
      const tool = tools.find((entry) => entry.name === name)!;
      await expect(tool.execute(`retained-${name}`, args)).rejects.toMatchObject({
        name: "AbortError",
      });
    }
  } finally {
    finalize.mockRestore();
  }
});

it("stops worker-scoped background processes when fenced", async () => {
  const { gateway, launch } = await setup({
    inferencePlans: ["background-tool", "fence"],
  });

  await expect(runWorkerDescriptor(launch)).resolves.toEqual({
    status: "fenced",
    reason: "owner-epoch-mismatch",
  });
  expect(gateway.inferenceRequests).toHaveLength(2);
  await waitForFast(() => expect(workerSessions()).toHaveLength(0), { timeout: 7_000 });
});

it("executes coding tools locally without reading the preexisting auth profile", async () => {
  const { gateway, workspaceDir, launch } = await setup({ inferencePlans: ["tool", "text"] });
  const trapStateDir = path.join(workspaceDir, "state-trap");
  const authDir = path.join(trapStateDir, "agents", "main", "agent");
  const configTrap = path.join(workspaceDir, "config-trap");
  await mkdir(authDir, { recursive: true });
  await writeFile(path.join(authDir, "auth-profiles.json"), "not valid json", "utf8");
  await mkdir(configTrap);
  await withEnvAsync(
    { OPENCLAW_STATE_DIR: trapStateDir, OPENCLAW_CONFIG_PATH: configTrap },
    async () => {
      await expect(runWorkerDescriptor(launch)).resolves.toMatchObject({ status: "completed" });
    },
  );

  await expect(readFile(path.join(workspaceDir, "local-proof.txt"), "utf8")).resolves.toBe(
    "worker-local",
  );
  expect(gateway.inferenceRequests).toHaveLength(2);
  expect(
    gateway.inferenceRequests[1]?.context.messages.some((message) => message.role === "toolResult"),
  ).toBe(true);
  expect(
    gateway.methods.every((method) => method.startsWith("worker.") || method === "connect"),
  ).toBe(true);
});

it.skipIf(process.platform === "win32")(
  "binds the turn GitHub identity and checkout to real exec without publishing its token",
  async () => {
    const { gateway, workspaceDir, launch } = await setup({
      inferencePlans: ["tool", "text"],
      execCommand: [
        'printf "%s" "$GH_TOKEN" | if command -v shasum >/dev/null; then shasum -a 256; else sha256sum; fi | cut -d " " -f1',
        'printf "github-token=%s\\n" "$GITHUB_TOKEN"',
        'printf "helpers-start\\n"',
        "git config --get-all credential.https://github.com.helper",
        'printf "helpers-end\\n"',
        "git config --show-scope --get-all credential.https://github.com.helper",
        "git symbolic-ref HEAD",
        "git remote get-url origin",
        'printf "profile=%s\\n" "$GH_CONFIG_DIR"',
      ].join("; "),
    });
    const binding = {
      token: "worker-turn-fixture-token",
      login: "worker-fixture",
      branch: "openclaw/session-fixture",
      remoteUrl: "https://github.com/openclaw/worker-fixture.git",
    };
    launch.assignment.github = binding;
    const environment = await createWorkerRuntimeEnvironment(SESSION_ID);
    try {
      const git = async (args: string[]) =>
        await runExec("git", ["-C", workspaceDir, ...args], {
          timeoutMs: 10_000,
          maxBuffer: 4_096,
          logOutput: false,
        });
      await git(["init", "--quiet", "--initial-branch=openclaw-worker"]);
      await git([
        "-c",
        "user.name=Worker Fixture",
        "-c",
        "user.email=worker@openclaw.invalid",
        "commit",
        "--quiet",
        "--allow-empty",
        "--no-gpg-sign",
        "-m",
        "Worker base",
      ]);
      const baseCommit = (await git(["rev-parse", "HEAD"])).stdout.trim();
      await writeFile(path.join(workspaceDir, ".git", "shallow"), `${baseCommit}\n`);

      await expect(
        runWorkerDescriptor(launch, { environmentStateDir: environment.stateDir }),
      ).resolves.toMatchObject({ status: "completed" });

      const toolResult = gateway.inferenceRequests[1]?.context.messages
        .filter((message) => message.role === "toolResult")
        .find((message) => message.toolName === "exec");
      expect(toolResult).toMatchObject({ isError: false });
      const profileDir = githubProfileDir(environment.stateDir, launch.assignment.turnId);
      const output =
        toolResult?.content
          .filter((block) => block.type === "text")
          .map((block) => block.text)
          .join("\n") ?? "";
      expect(output).toContain(
        [sha256(binding.token), "github-token=", "helpers-start"].join("\n"),
      );
      expect(output).toContain(
        [`refs/heads/${binding.branch}`, binding.remoteUrl, `profile=${profileDir}`].join("\n"),
      );
      expect(
        output
          .split("\n")
          .filter((line) => line.startsWith("command\t"))
          .map((line) => line.slice("command\t".length)),
      ).toEqual(["", "!gh auth git-credential"]);
      const helpers = output.split("helpers-start\n")[1]?.split("\nhelpers-end")[0]?.split("\n");
      expect(helpers?.slice(helpers.lastIndexOf(""))).toEqual(["", "!gh auth git-credential"]);
      expect((await stat(profileDir)).mode & 0o777).toBe(0o700);
      const hostsPath = path.join(profileDir, "hosts.yml");
      expect((await stat(hostsPath)).mode & 0o777).toBe(0o600);
      expect(await readFile(hostsPath, "utf8")).toContain(binding.login);
      expect(JSON.stringify(gateway.transcriptRequests)).not.toContain(binding.token);
      expect(JSON.stringify(gateway.liveEventRequests)).not.toContain(binding.token);
    } finally {
      await environment.close();
    }
  },
);

it.skipIf(process.platform === "win32")(
  "prevents retained processes from reading a later turn's GitHub profile",
  async ({ signal }) => {
    const { gateway, launch, workspaceDir } = await setup({
      inferencePlans: ["background-tool", "text", "tool", "text"],
      backgroundCommand: `exec '${process.execPath.replaceAll("'", "'\\''")}' retained-profile.mjs`,
      execCommand: "printf turn-b-completed",
    });
    const profilePath = path.join(workspaceDir, "retained-profile.txt");
    await writeFile(
      path.join(workspaceDir, "retained-profile.mjs"),
      [
        'import { execFile } from "node:child_process";',
        'import { writeFileSync } from "node:fs";',
        fixtureReceiptClientSource(receipts.endpoint),
        `writeFileSync(${JSON.stringify(profilePath)}, process.env.GH_CONFIG_DIR);`,
        `sendReceipt(${JSON.stringify(profilePath)}, "ready");`,
        "await new Promise((resolve, reject) => {",
        `  execFile("sh", ["-c", ${JSON.stringify(
          [
            "while [ ! -e retained-marker ]; do sleep 0.01; done",
            '{ cat "$GH_CONFIG_DIR/hosts.yml"; printf "exit=%s\\n" "$?"; } > retained-read.tmp 2>&1',
            "mv retained-read.tmp retained-read.txt",
          ].join("; "),
        )}], (error) => error ? reject(error) : resolve());`,
        "});",
      ].join("\n"),
    );
    launch.assignment.github = {
      login: "worker-a",
      token: "worker-turn-a-token",
      branch: "openclaw/session-fixture",
    };
    const { send, waitResults, results, idleReady, command, settled, scopeKey, close } =
      managedCommand();
    try {
      send(launch, true);
      await waitResults(1);
      expect(results[0]).toMatchObject({
        turnId: launch.assignment.turnId,
        result: { status: "completed" },
        retainWorker: true,
      });
      await withinTest(
        Promise.race([receipts.waitFor(profilePath, "ready"), waitForExecScope(scopeKey)]),
        signal,
      );
      const previousProfileDir = await readFile(profilePath, "utf8");
      expect(previousProfileDir).not.toBe("");
      const stateDir = process.env.OPENCLAW_STATE_DIR!;
      const next = nextTurn(launch, gateway, 2);
      next.assignment.github = {
        login: "worker-b",
        token: "worker-turn-b-token",
        branch: "openclaw/session-fixture",
      };
      send(next, true);
      await waitResults(2);
      expect(results[1]).toMatchObject({
        turnId: next.assignment.turnId,
        result: { status: "completed" },
        retainWorker: true,
      });
      const execResult = gateway.messages.findLast(
        (message) => message.role === "toolResult" && message.toolName === "exec",
      );
      expect(execResult).toMatchObject({
        isError: false,
        content: [{ type: "text", text: expect.stringContaining("turn-b-completed") }],
      });
      expect(settled).not.toHaveBeenCalled();

      const nextProfileDir = githubProfileDir(stateDir, next.assignment.turnId);
      const hosts = await readFile(path.join(nextProfileDir, "hosts.yml"), "utf8");
      expect(hosts).toContain("worker-b");
      expect(hosts).not.toContain("worker-a");
      expect(hosts).not.toContain(launch.assignment.github.token);
      await writeFile(path.join(workspaceDir, "retained-marker"), "read");
      expect(
        await withinTest(
          awaitGateBeforeSettlement(
            idleReady.promise,
            command,
            "worker command ended before the retained process became idle",
          ),
          signal,
        ),
      ).toBe(next.assignment.turnId);
      const retainedRead = await readFile(path.join(workspaceDir, "retained-read.txt"), "utf8");
      expect(retainedRead).toContain(launch.assignment.github.token);
      expect(retainedRead).not.toContain(next.assignment.github.token);
      expect(retainedRead).toMatch(/exit=0/u);
      await expect(stat(previousProfileDir)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(stat(nextProfileDir)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await close();
    }
  },
);

registerWorkerGitHubFailureTests({ setup, sessionId: SESSION_ID });

registerWorkerPermissionTests({ setup });

it("rejects a dot-dot workspace escape before worker connection", async () => {
  const { workspaceDir, launch } = await setup();
  const outside = await mkdtemp(path.join(tmpdir(), "openclaw-worker-outside-"));
  tempDirs.push(outside);
  launch.assignment.workspaceDir = path.join(workspaceDir, "..", path.basename(outside));
  launch.assignment.permissionMode = "workspace";
  launch.assignment.workerContainmentRoot = workspaceDir;

  await expect(runWorkerDescriptor(launch)).rejects.toThrow(
    "worker workspace path escapes its assigned containment root",
  );
});

registerWorkerReplayWindowTests({ setup, assistantMessage, modelRef: MODEL_REF });

describe("worker reconnect clients", () => {
  it("isolates ready listener failures while admitting the worker and starting heartbeats", async () => {
    await withConnection({ heartbeatIntervalMs: 1 }, async (connection, gateway) => {
      let healthyReadyCalls = 0;
      connection.onReady(() => {
        throw new Error("induced ready observer failure");
      });
      connection.onReady(() => {
        healthyReadyCalls += 1;
      });
      await expect(connection.start()).resolves.toMatchObject({ ownerEpoch: OWNER_EPOCH });
      expect(healthyReadyCalls).toBe(1);
      await waitForFast(() => expect(gateway.methods).toContain("worker.heartbeat"));
    });
  });

  it.each([
    ["admission", { ignoreFirstAdmission: true }, { admissionTimeoutMs: 25 }],
    ["heartbeat", { ignoreHeartbeat: true, heartbeatIntervalMs: 1 }, { requestTimeoutMs: 25 }],
  ] as const)("times out a silent %s and reconnects", async (_phase, gatewayOptions, options) => {
    await withConnection(
      gatewayOptions,
      async (connection, gateway) => {
        await expect(connection.start()).resolves.toMatchObject({ ownerEpoch: OWNER_EPOCH });
        await waitForFast(() => expect(gateway.connectionCount).toBeGreaterThanOrEqual(2));
      },
      { ...options, reconnectBackoff: RECONNECT_BACKOFF },
    );
  });

  it("replays exact RPC payloads after silent response timeouts", async () => {
    const { gateway, launch } = await setup({ silenceFirstRpcResponses: true });
    const connection = createWorkerConnectionForTest(launch, {
      requestTimeoutMs: 40,
      reconnectBackoff: RECONNECT_BACKOFF,
    });
    const transcript = new WorkerTranscriptCommitClient(connection, {
      runEpoch: OWNER_EPOCH,
      baseLeafId: "leaf-base",
      initialSeq: 8,
    });
    const live = new WorkerLiveEventClient(connection, { runEpoch: OWNER_EPOCH });
    const inference = new WorkerInferenceProxyClient(connection);
    try {
      await connection.start();
      await transcript.commit([
        {
          role: "user",
          content: [{ type: "text", text: "silent transcript" }],
          timestamp: 1,
        },
      ]);
      live.enqueuePreview(RUN_ID, {
        kind: "assistant",
        payload: { text: "silent live event", delta: "silent live event" },
      });
      await waitForFast(() => expect(gateway.liveEventRequests).toHaveLength(2));
      await live.emitTerminal(RUN_ID, {
        kind: "lifecycle",
        payload: { phase: "finishing", startedAt: 1, endedAt: 2 },
      });
      await inference.start({
        runEpoch: OWNER_EPOCH,
        sessionId: SESSION_ID,
        runId: RUN_ID,
        turnId: "silent-inference",
        modelRef: MODEL_REF,
        context: { messages: [] },
        options: {},
      });

      expect(gateway.transcriptRequests).toHaveLength(2);
      expect(gateway.transcriptRequests[1]).toEqual(gateway.transcriptRequests[0]);
      expect(gateway.liveEventRequests).toHaveLength(3);
      expect(gateway.liveEventRequests[1]).toEqual(gateway.liveEventRequests[0]);
      expect(gateway.inferenceRequests).toHaveLength(2);
      expect(gateway.inferenceRequests[1]).toEqual(gateway.inferenceRequests[0]);
      expect(gateway.connectionCount).toBeGreaterThanOrEqual(4);
    } finally {
      inference.dispose();
      live.dispose();
      await connection.stop();
    }
  });
});

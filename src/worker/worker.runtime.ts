import { chmod, mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  type WorkerHelloOk,
  WORKER_TOOL_ATTEMPTS_PROTOCOL_FEATURE,
} from "../../packages/gateway-protocol/src/schema/worker-admission.js";
import { WORKER_GATEWAY_TOOLS_PROTOCOL_FEATURE } from "../../packages/gateway-protocol/src/schema/worker-gateway-tool.js";
import { WORKER_MODEL_OBSERVATION_PROTOCOL_FEATURE } from "../../packages/gateway-protocol/src/schema/worker-model-observation.js";
import { WORKER_TOOL_ADMISSION_PROTOCOL_FEATURE } from "../../packages/gateway-protocol/src/schema/worker-tool-admission.js";
import { WORKER_TURN_ADMISSION_PROTOCOL_FEATURE } from "../../packages/gateway-protocol/src/schema/worker-turn-admission.js";
import {
  WORKER_TURN_STEER_PROTOCOL_FEATURE,
  WORKER_TURN_STEER_RECEIPT_PROTOCOL_FEATURE,
} from "../../packages/gateway-protocol/src/schema/worker-turn-steer.js";
import { waitForExecScope } from "../agents/bash-process-registry.js";
import type { ComputerContextEpoch } from "../agents/tools/computer-tool.js";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { withExecRequestTurn } from "../infra/exec-request-context.js";
import { isPathInside } from "../infra/path-guards.js";
import { registerSecretValueForRedaction } from "../logging/secret-redaction-registry.js";
import { getProcessSupervisor } from "../process/supervisor/index.js";
import { supportsNodeWorkerProcessOwner } from "../process/supervisor/service-child-protocol.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import type { WorkerBrowserRuntime } from "./browser-runtime.js";
import { createWorkerTurnSteeringSource } from "./embedded-agent-steering.js";
import { prepareWorkerGitHubEnvironment } from "./github-binding.runtime.js";
import { buildWorkerConnectParams, type WorkerLaunchDescriptor } from "./launch-descriptor.js";
import {
  assertNativeInferenceAssignment,
  type NativeInferenceStartup,
} from "./native-inference-startup.js";
import type { NativeRuntime, NativeRuntimeResolved } from "./native-runtime.js";
import type { NodeExecutionContext } from "./node-execution-context.js";
import { WorkerAdmissionDeadlineExceededError } from "./worker-connection-contract.js";
import { createWorkerConnection, type WorkerConnectionState } from "./worker-connection.js";
import { createWorkerExecApprovalTransport } from "./worker-exec-approval.js";
import type { WorkerLocalMcpCall } from "./worker-local-mcp.js";
import { WorkerNodeLostError } from "./worker-node-loss.js";
import type { WorkerRuntimeResult, WorkerTurnTerminalEvidence } from "./worker-process-protocol.js";
import { WorkerInferenceProxyClient } from "./worker-rpc-inference-client.js";
import { WorkerLiveEventClient } from "./worker-rpc-live-event-client.js";
import { WorkerTranscriptCommitClient } from "./worker-rpc-transcript-client.js";
import { logWorkerStartupPhase } from "./worker-startup-timing.js";
import { createWorkerToolAdmission } from "./worker-tool-admission.js";

const WORKER_REMOTE_CANCEL_GRACE_MS = 1_000;
const WORKER_TURN_ADMISSION_TIMEOUT_MS = 10 * 60_000;
declare const WORKER_DEPLOY_BUILD: boolean;

function toWorkerRuntimeError(value: unknown, fallback: string): Error {
  return value instanceof Error ? value : new Error(fallback, { cause: value });
}

function fencedResult(state: WorkerConnectionState): WorkerRuntimeResult | undefined {
  if (state.kind === "fenced") {
    return { status: "fenced", reason: state.reason };
  }
  return undefined;
}

async function assertWorkerDirectory(pathname: string, label: string): Promise<string> {
  const resolved = await realpath(pathname);
  const workspaceStat = await stat(resolved);
  if (!workspaceStat.isDirectory()) {
    throw new Error(`worker ${label} path must be a directory`);
  }
  return resolved;
}

export async function createWorkerRuntimeEnvironment(sessionId: string) {
  if (process.env.IDENTITY_HEADER) {
    registerSecretValueForRedaction(process.env.IDENTITY_HEADER);
  }
  const stateDir = await mkdtemp(path.join(tmpdir(), "openclaw-worker-"));
  await chmod(stateDir, 0o700);
  const previousStateDir = process.env.OPENCLAW_STATE_DIR;
  const previousConfigPath = process.env.OPENCLAW_CONFIG_PATH;
  const scopeKey = `worker:${sessionId}`;
  const cleanupScope = getProcessSupervisor().acquireScopeCleanup(scopeKey, {
    processTree:
      typeof WORKER_DEPLOY_BUILD === "boolean" &&
      WORKER_DEPLOY_BUILD &&
      supportsNodeWorkerProcessOwner()
        ? "owned-only"
        : "transport-only",
  });
  process.env.OPENCLAW_STATE_DIR = stateDir;
  process.env.OPENCLAW_CONFIG_PATH = path.join(stateDir, "openclaw.json");
  let closing: Promise<void> | undefined;
  return {
    stateDir,
    close: () =>
      (closing ??= (async () => {
        const settled = await Promise.allSettled([cleanupScope(), waitForExecScope(scopeKey)]);
        const failed = settled.find((result) => result.status === "rejected");
        if (failed?.status === "rejected") {
          throw failed.reason;
        }
        const { closeOpenClawStateDatabaseByPathAsync } =
          await import("../state/openclaw-state-db-cache.js");
        await closeOpenClawStateDatabaseByPathAsync(
          resolveOpenClawStateSqlitePath({ OPENCLAW_STATE_DIR: stateDir }),
        );
        if (previousStateDir === undefined) {
          delete process.env.OPENCLAW_STATE_DIR;
        } else {
          process.env.OPENCLAW_STATE_DIR = previousStateDir;
        }
        if (previousConfigPath === undefined) {
          delete process.env.OPENCLAW_CONFIG_PATH;
        } else {
          process.env.OPENCLAW_CONFIG_PATH = previousConfigPath;
        }
        await rm(stateDir, { recursive: true, force: true });
      })().catch((error: unknown) => {
        closing = undefined;
        throw error;
      })),
  };
}

export async function loadWorkerTurnRuntime() {
  const imports = [
    import("./embedded-agent.runtime.js"),
    import("./inference-stream.runtime.js"),
  ] as const;
  try {
    return await Promise.all(imports);
  } finally {
    await Promise.allSettled(imports);
  }
}

export async function runWorkerDescriptor(
  descriptor: WorkerLaunchDescriptor,
  options: {
    signal?: AbortSignal;
    onConnectionFailure?: (cause: string | undefined) => void;
    browserRuntime?: WorkerBrowserRuntime;
    localMcp?: WorkerLocalMcpCall;
    environmentStateDir?: string;
    nativeInference?: NativeInferenceStartup;
    nodeExecution?: NodeExecutionContext;
    assertWorkspaceCurrent?: () => void;
    terminalEvidence?: boolean;
  } = {},
): Promise<WorkerRuntimeResult> {
  if (
    descriptor.connectionEndpoint.kind === "websocket" &&
    descriptor.connectionEndpoint.cloudflareAccess
  ) {
    registerSecretValueForRedaction(descriptor.connectionEndpoint.cloudflareAccess.clientId);
    registerSecretValueForRedaction(descriptor.connectionEndpoint.cloudflareAccess.clientSecret);
  }
  if (descriptor.assignment.inference === "runtime-local") {
    if (!options.nativeInference) {
      throw new Error(
        "Runtime-local inference was requested but no node-local model configuration was provisioned",
      );
    }
    assertNativeInferenceAssignment(options.nativeInference, descriptor);
  }
  options.assertWorkspaceCurrent?.();
  const workspaceDir = await assertWorkerDirectory(descriptor.assignment.workspaceDir, "workspace");
  const workerContainmentRoot = descriptor.assignment.workerContainmentRoot
    ? await assertWorkerDirectory(descriptor.assignment.workerContainmentRoot, "containment root")
    : workspaceDir;
  if (
    descriptor.assignment.permissionMode &&
    workspaceDir !== workerContainmentRoot &&
    !isPathInside(workerContainmentRoot, workspaceDir)
  ) {
    throw new Error(
      "worker workspace path escapes its assigned containment root; reprovision the worker workspace and retry",
    );
  }
  options.assertWorkspaceCurrent?.();
  const environment = options.environmentStateDir
    ? undefined
    : await createWorkerRuntimeEnvironment(descriptor.admission.sessionId);
  const stateDir = options.environmentStateDir ?? environment!.stateDir;

  const abortController = new AbortController();
  let nativeRuntime: NativeRuntime | undefined;
  let turnStarted = false;
  let resultFenceAcked = false;
  let terminalEvidence: WorkerTurnTerminalEvidence = {};
  let forcedStopTimer: NodeJS.Timeout | undefined;
  let githubGeneration: number | undefined;
  let githubRefresh: Awaited<ReturnType<typeof prepareWorkerGitHubEnvironment>>;
  const connection = createWorkerConnection({
    endpoint: descriptor.connectionEndpoint,
    connectParams: buildWorkerConnectParams(descriptor),
    ...descriptor.connectionTimeouts,
    heartbeatParams: () => (githubGeneration === undefined ? {} : { githubGeneration }),
    onHeartbeat: async (result, assertCurrent) => {
      if (
        resultFenceAcked ||
        !result.github ||
        !githubRefresh ||
        result.github.generation <= (githubGeneration ?? 0)
      ) {
        return;
      }
      const retired = new Error("Worker GitHub refresh retired after terminal acknowledgment");
      const assertRefreshCurrent = () => {
        assertCurrent();
        if (resultFenceAcked) {
          throw retired;
        }
      };
      try {
        await githubRefresh.refresh(result.github, assertRefreshCurrent);
      } catch (error) {
        assertCurrent();
        if (error === retired) {
          return;
        }
        throw error;
      }
      assertCurrent();
      if (!resultFenceAcked) {
        githubGeneration = result.github.generation;
      }
    },
    onConnectionFailure: (error) => {
      options.onConnectionFailure?.(error?.message);
    },
    onHelloSent: () => {
      void prepareTurn().catch(() => {});
    },
  });
  const abortFromCaller = () => {
    abortController.abort(options.signal?.reason);
    if (!turnStarted) {
      void connection.stop();
      return;
    }
    forcedStopTimer = setTimeout(
      () => {
        void connection.stop();
      },
      resolveTimeoutMs("worker.remote-cancel-grace", WORKER_REMOTE_CANCEL_GRACE_MS),
    );
    forcedStopTimer.unref();
  };
  options.signal?.addEventListener("abort", abortFromCaller, { once: true });
  if (options.signal?.aborted) {
    abortFromCaller();
  }
  const transcript = new WorkerTranscriptCommitClient(connection, {
    runEpoch: descriptor.admission.ownerEpoch,
    baseLeafId: descriptor.assignment.transcript.baseLeafId,
    initialSeq: descriptor.assignment.transcript.nextSeq,
  });
  const live = new WorkerLiveEventClient(connection, {
    runEpoch: descriptor.admission.ownerEpoch,
    initialAckedSeq: descriptor.assignment.liveEvents.ackedSeq,
  });
  const inference = new WorkerInferenceProxyClient(connection);
  let turnRuntime: ReturnType<typeof loadWorkerTurnRuntime> | undefined;
  let preparation:
    | ReturnType<typeof import("./embedded-agent.runtime.js").prepareWorkerEmbeddedTurn>
    | undefined;
  const prepareTurn = () => {
    turnRuntime ??= loadWorkerTurnRuntime();
    return (preparation ??= turnRuntime.then(([{ prepareWorkerEmbeddedTurn }]) =>
      prepareWorkerEmbeddedTurn({
        skillResources: descriptor.assignment.skillResources,
        systemPrompt: descriptor.assignment.systemPrompt,
        sessionId: descriptor.admission.sessionId,
        cwd: workspaceDir,
        signal: abortController.signal,
      }),
    ));
  };
  let githubPreparation: Promise<typeof githubRefresh> | undefined;
  let wasAdmitted = false;
  const unsubscribeState = connection.onStateChange((state) => {
    if (state.kind === "ready") {
      wasAdmitted = true;
    } else if (state.kind === "fenced") {
      abortController.abort(new Error(`worker fenced: ${state.reason}`));
    } else if (state.kind === "failed") {
      abortController.abort(
        wasAdmitted && state.error instanceof WorkerAdmissionDeadlineExceededError
          ? new WorkerNodeLostError({ cause: state.error })
          : state.error,
      );
    } else if (wasAdmitted && descriptor.assignment.inference === "runtime-local") {
      abortController.abort(new WorkerNodeLostError());
    }
  });

  try {
    options.assertWorkspaceCurrent?.();
    if (descriptor.assignment.github) {
      githubPreparation = prepareWorkerGitHubEnvironment({
        binding: descriptor.assignment.github,
        stateDir,
        turnId: descriptor.assignment.turnId,
        cwd: workspaceDir,
        signal: abortController.signal,
      });
      void githubPreparation.catch(() => {});
    }
    const github = descriptor.assignment.github ? await githubPreparation : undefined;
    let hello: WorkerHelloOk;
    try {
      hello = await connection.start();
    } catch (error) {
      const fenced = fencedResult(connection.state);
      if (fenced) {
        return fenced;
      }
      if (error instanceof WorkerAdmissionDeadlineExceededError && !options.signal?.aborted) {
        return {
          status: "not-started",
          reason: "admission-deadline",
          errorText: error.message,
        };
      }
      throw error;
    }
    if (
      !hello.protocolFeatures.includes(WORKER_GATEWAY_TOOLS_PROTOCOL_FEATURE) ||
      !hello.toolSurface
    ) {
      throw new Error("Gateway does not support the admitted worker tool surface.");
    }
    const toolSurface = hello.toolSurface;
    const observeToolAttempts =
      hello.observeToolAttempts === true &&
      hello.protocolFeatures.includes(WORKER_TOOL_ATTEMPTS_PROTOCOL_FEATURE);
    const admitToolCall =
      hello.admitToolCalls === true &&
      hello.protocolFeatures.includes(WORKER_TOOL_ADMISSION_PROTOCOL_FEATURE)
        ? createWorkerToolAdmission(connection, {
            runId: descriptor.assignment.runId,
            toolNames: hello.admitToolCallNames,
          })
        : undefined;
    const [{ runWorkerEmbeddedTurn }, { createWorkerInferenceStreamAdapter }] =
      await (turnRuntime ??= loadWorkerTurnRuntime());
    logWorkerStartupPhase("turn-runtime-imported");
    const prepared = await prepareTurn();
    const computerContextEpoch: ComputerContextEpoch = { value: 0 };
    const stream =
      descriptor.assignment.inference === "runtime-local"
        ? () => {
            throw new Error("Gateway inference is forbidden for this runtime-local turn");
          }
        : createWorkerInferenceStreamAdapter({
            client: inference,
            sessionId: descriptor.admission.sessionId,
            runEpoch: descriptor.admission.ownerEpoch,
            runId: descriptor.assignment.runId,
            turnId: descriptor.assignment.turnId,
            modelRef: descriptor.assignment.modelRef,
            computerContextEpoch,
            onCancelled: (reason) => abortController.abort(reason),
          });
    options.assertWorkspaceCurrent?.();
    await github?.checkoutReady;
    if (descriptor.assignment.github) {
      logWorkerStartupPhase("github-ready");
    }
    githubRefresh = github;
    if (github) {
      githubGeneration = 0;
    }
    try {
      turnStarted = true;
      const {
        workspaceDir: _workspace,
        github: _github,
        computer,
        toolAuthority,
        transcript: _transcript,
        liveEvents: _liveEvents,
        inference: _inference,
        ...assignment
      } = descriptor.assignment;
      const steering = hello.protocolFeatures.includes(WORKER_TURN_STEER_PROTOCOL_FEATURE)
        ? createWorkerTurnSteeringSource({
            runId: descriptor.assignment.runId,
            runEpoch: descriptor.admission.ownerEpoch,
            onFrame: (listener) => connection.onTurnSteer(listener),
            ...(hello.protocolFeatures.includes(WORKER_TURN_STEER_RECEIPT_PROTOCOL_FEATURE)
              ? { sendReceipt: (receipt) => connection.rpc.sendTurnSteerReceipt(receipt) }
              : {}),
          })
        : undefined;
      const runTurn = (nativeInference?: NativeRuntimeResolved) => {
        options.assertWorkspaceCurrent?.();
        return withExecRequestTurn(
          {
            identity: {
              runId: descriptor.assignment.runId,
              sessionKey: `worker:${descriptor.admission.sessionId}`,
              sessionId: descriptor.admission.sessionId,
              agentId: descriptor.assignment.agentId,
              workerRequester: descriptor.assignment.requester,
            },
            abortSignal: abortController.signal,
          },
          () =>
            runWorkerEmbeddedTurn(
              {
                ...assignment,
                observeToolAttempts,
                ...(admitToolCall ? { admitToolCall } : {}),
                nativeInference,
                cwd: workspaceDir,
                workerContainmentRoot,
                stateDir,
                ...(github ? { github } : {}),
                sessionId: descriptor.admission.sessionId,
                sessionKey: `worker:${descriptor.admission.sessionId}`,
                allowedToolNames: toolAuthority.allowedToolNames,
                toolSurface,
                execAuthority: toolAuthority.exec,
                nodeExecution:
                  descriptor.assignment.github && options.nodeExecution?.gitConfigFile
                    ? { ...options.nodeExecution, gitConfigFile: undefined }
                    : options.nodeExecution,
                ...(computer
                  ? {
                      computer: {
                        contextEpoch: computerContextEpoch,
                        descriptor: computer,
                        requestComputer: (request) => connection.requestComputer(request),
                      },
                    }
                  : {}),
                ...(options.browserRuntime ? { browserRuntime: options.browserRuntime } : {}),
                inference: { stream },
                observeModel:
                  nativeInference &&
                  hello.reportModelCalls &&
                  hello.protocolFeatures.includes(WORKER_MODEL_OBSERVATION_PROTOCOL_FEATURE)
                    ? (event) => {
                        connection.rpc.sendModelObservation({
                          ...event,
                          runEpoch: descriptor.admission.ownerEpoch,
                          occurredAtMs: Date.now(),
                        });
                      }
                    : undefined,
                onTerminalEvidence: (evidence) => {
                  terminalEvidence = evidence;
                },
                admitTurn: hello.protocolFeatures.includes(WORKER_TURN_ADMISSION_PROTOCOL_FEATURE)
                  ? async (event, onWritten) => {
                      logWorkerStartupPhase("turn-admit-sent");
                      const response = await connection.rpc.request(
                        "turn-admission",
                        { ...event, runEpoch: descriptor.admission.ownerEpoch },
                        undefined,
                        resolveTimeoutMs("worker.turn-admission", WORKER_TURN_ADMISSION_TIMEOUT_MS),
                        onWritten,
                      );
                      if (!response.ok) {
                        throw new Error("Gateway rejected worker turn admission");
                      }
                      if (response.payload.outcome === "block") {
                        return false;
                      }
                      transcript.admitInput(response.payload.baseLeafId);
                      return response.payload.replyExpectation
                        ? { replyExpectation: response.payload.replyExpectation }
                        : {};
                    }
                  : undefined,
                steering,
                transcript,
                live: {
                  enqueuePreview: (event) =>
                    live.enqueuePreview(descriptor.assignment.runId, event),
                  emitTerminal: async (event) => {
                    // Receipts after the terminal reach a closed owner; stop before it is sent.
                    steering?.end();
                    await live.emitTerminal(descriptor.assignment.runId, event);
                    resultFenceAcked = true;
                    githubGeneration = undefined;
                  },
                },
                gatewayTools: connection,
                mcpTools: toolAuthority.mcpTools,
                localMcp: options.localMcp,
                createApprovalTransport: (toolCallId, signal) =>
                  createWorkerExecApprovalTransport(
                    connection,
                    toolCallId,
                    signal,
                    observeToolAttempts,
                  ),
                signal: abortController.signal,
              },
              prepared,
            ),
        );
      };
      if (descriptor.assignment.inference === "runtime-local") {
        logWorkerStartupPhase("native-runtime-start");
        const startup = options.nativeInference!;
        const { createNativeRuntime } = await import("./native-runtime.js");
        nativeRuntime = await createNativeRuntime(startup.config, startup.credentials);
        abortController.signal.throwIfAborted();
        await nativeRuntime.withTurn(
          {
            binding: {
              workspacePath: descriptor.assignment.workspaceDir,
            },
            selection: {
              provider: descriptor.assignment.modelRef.provider,
              modelId: descriptor.assignment.modelRef.model,
            },
          },
          async (native) => {
            logWorkerStartupPhase("native-runtime-ready");
            if (native.workspacePath !== workspaceDir) {
              throw new Error("Node-local inference workspace binding changed");
            }
            await runTurn(native);
          },
        );
      } else {
        await runTurn();
      }
      if (options.signal?.aborted && !options.environmentStateDir) {
        throw toWorkerRuntimeError(options.signal.reason, "worker interrupted");
      }
    } catch (error) {
      const fenced = fencedResult(connection.state);
      if (fenced) {
        return fenced;
      }
      if (options.signal?.aborted && !options.environmentStateDir) {
        throw toWorkerRuntimeError(options.signal.reason, "worker interrupted");
      }
      const nodeLost = abortController.signal.reason instanceof WorkerNodeLostError;
      if (nodeLost || (resultFenceAcked && connection.state.kind === "ready")) {
        const transcriptResult = {
          transcriptLeafId: transcript.baseLeafId,
          transcriptNextSeq: transcript.nextSeq,
        };
        return nodeLost
          ? { status: "failed", reason: "node-lost", ...transcriptResult }
          : {
              status: "failed",
              reason: "turn-failed",
              ...transcriptResult,
              ...(options.terminalEvidence && !options.signal?.aborted
                ? {
                    ...(terminalEvidence.toolFailure
                      ? { toolFailure: terminalEvidence.toolFailure }
                      : {}),
                    ...(terminalEvidence.missingAnswer
                      ? { missingAnswer: terminalEvidence.missingAnswer }
                      : {}),
                  }
                : {}),
            };
      }
      throw toWorkerRuntimeError(error, "worker session failed");
    }
    const fenced = fencedResult(connection.state);
    if (fenced) {
      return fenced;
    }
    if (connection.state.kind === "failed") {
      throw connection.state.error;
    }
    return {
      status: "completed",
      transcriptLeafId: transcript.baseLeafId,
      transcriptNextSeq: transcript.nextSeq,
      ...(options.terminalEvidence && terminalEvidence.cutoffOutcome
        ? { cutoffOutcome: terminalEvidence.cutoffOutcome }
        : {}),
      ...(options.terminalEvidence && terminalEvidence.toolFailure
        ? { toolFailure: terminalEvidence.toolFailure }
        : {}),
    };
  } finally {
    if (!turnStarted) {
      abortController.abort();
    }
    if (forcedStopTimer) {
      clearTimeout(forcedStopTimer);
    }
    githubRefresh = undefined;
    unsubscribeState();
    options.signal?.removeEventListener("abort", abortFromCaller);
    nativeRuntime?.close();
    inference.dispose();
    live.dispose();
    await connection.stop();
    await Promise.allSettled([
      turnRuntime,
      githubPreparation?.then((github) => github?.checkoutReady),
    ]);
    try {
      await preparation?.then(
        (value) => value.resources?.cleanup(),
        () => {},
      );
    } finally {
      await environment?.close();
    }
  }
}

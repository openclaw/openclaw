import { realpathSync, statSync } from "node:fs";
import { realpath } from "node:fs/promises";
import type { Readable, Writable } from "node:stream";
import { readByteStreamWithLimit } from "@openclaw/media-core/read-byte-stream-with-limit";
import { WORKER_PROTOCOL_MAX_INFERENCE_PAYLOAD_BYTES } from "../../packages/gateway-protocol/src/schema/worker-inference.js";
import { captureExecRequestCancellation } from "../agents/bash-process-control.js";
import {
  readBackgroundProcesses,
  stopBackgroundProcess,
} from "../agents/bash-process-observation.js";
import {
  getActiveBackgroundExecSessionCount,
  onBackgroundProcessesChanged,
  waitForExecScope,
} from "../agents/bash-process-registry.js";
import { toErrorObject } from "../infra/errors.js";
import {
  matchesExecRequestTurn,
  matchesOperatorStartedWork,
} from "../infra/exec-request-context.js";
import { createBoundedLineFramer } from "../process/bounded-line-framer.js";
import type { WorkerBrowserRuntime } from "./browser-runtime.js";
import { parseWorkerLaunchDescriptor, type WorkerLaunchDescriptor } from "./launch-descriptor.js";
import {
  takeNativeInferenceStartup,
  type NativeInferenceStartup,
} from "./native-inference-startup.js";
import {
  NODE_WORKER_EXECUTION_ENV,
  parseNodeExecutionContext,
  type NodeExecutionContext,
} from "./node-execution-context.js";
import { createWorkerLocalMcpClient } from "./worker-local-mcp.js";
import { WorkerProcessRequesterSchema } from "./worker-process-observation.js";
import {
  parseWorkerProcessRequest,
  type WorkerProcessMessage,
  type WorkerProcessResult,
} from "./worker-process-protocol.js";
import { createWorkerRuntimeEnvironment, runWorkerDescriptor } from "./worker.runtime.js";

type RunWorkerCommandOptions = {
  input: Readable;
  lifetime?: WorkerCommandLifetime;
  output: Writable;
  browserRuntime?: WorkerBrowserRuntime;
  managed?: boolean;
  nativeInference?: NativeInferenceStartup;
  nodeExecution?: NodeExecutionContext;
};

export type WorkerCommandLifetime = {
  dispose: () => void;
  reportConnectionFailure: (cause: string | undefined) => void;
  signal: AbortSignal;
  started: Promise<boolean>;
  terminateOwnedTree: () => void;
};

function workerInputBytes(raw: unknown, label: string): Buffer {
  if (typeof raw === "string" || raw instanceof Uint8Array) {
    return Buffer.from(raw);
  }
  throw new Error(`${label} input must be bytes`);
}

async function runManagedWorkerCommand(
  options: RunWorkerCommandOptions,
  signal: AbortSignal,
): Promise<void> {
  let environment: Awaited<ReturnType<typeof createWorkerRuntimeEnvironment>> | undefined;
  let binding: string | undefined;
  let processBinding:
    | { environmentId: string; sessionId: string; ownerEpoch: number; agentId: string }
    | undefined;
  let lastTurnId: string | undefined;
  let active:
    | {
        turnId: string;
        controller: AbortController;
        mcp: ReturnType<typeof createWorkerLocalMcpClient>;
      }
    | undefined;
  let running: Promise<void> | undefined;
  let idleCleanup: Promise<void> | undefined;
  let draining: Promise<void> | undefined;
  let closed = false;
  let processChanges = false;
  let unsubscribeProcesses = () => {};
  const framer = createBoundedLineFramer(
    WORKER_PROTOCOL_MAX_INFERENCE_PAYLOAD_BYTES,
    "managed worker request exceeds the protocol payload limit",
  );
  let removeListeners = () => {};

  try {
    await new Promise<void>((resolve, reject) => {
      const finish = (error?: unknown) => {
        if (closed) {
          return;
        }
        const failure =
          error === undefined ? undefined : toErrorObject(error, "managed worker command failed");
        closed = true;
        active?.controller.abort(failure ?? new Error("worker supervisor input closed"));
        options.input.destroy();
        options.output.destroy();
        if (failure) {
          reject(failure);
        } else {
          resolve();
        }
      };
      const write = (response: WorkerProcessMessage) =>
        new Promise<void>((resolveWrite, rejectWrite) => {
          const onClose = () => rejectWrite(new Error("managed worker result output closed"));
          // A failed write reports through both the callback and the stream. The callback owns
          // the result; retain one listener to consume the matching runtime error event.
          const onError = () => {};
          options.output.once("close", onClose);
          options.output.once("error", onError);
          options.output.write(`${JSON.stringify(response)}\n`, (error) => {
            options.output.off("close", onClose);
            if (error) {
              rejectWrite(error);
            } else {
              options.output.off("error", onError);
              resolveWrite();
            }
          });
        });
      // The command owns retained processes after the per-turn Gateway connection closes.
      unsubscribeProcesses = onBackgroundProcessesChanged((target) => {
        const owner = processBinding;
        if (
          !closed &&
          processChanges &&
          owner &&
          target.sessionKey === "worker:" + owner.sessionId &&
          (target.agentId === undefined || target.agentId === owner.agentId)
        ) {
          void write({ type: "processes-changed" }).catch(finish);
        }
      });
      const onLine = (line: Buffer) => {
        let value: unknown;
        try {
          value = JSON.parse(line.toString("utf8"));
        } catch {
          throw new Error("managed worker request is not valid JSON");
        }
        const request = parseWorkerProcessRequest(value);
        if (request.type === "mcp-result") {
          if (request.turnId === active?.turnId) {
            active.mcp.receive(request);
          }
          return;
        }
        if (request.type === "process") {
          const owner = processBinding;
          const matches =
            owner &&
            owner.environmentId === request.environmentId &&
            owner.sessionId === request.sessionId &&
            owner.ownerEpoch === request.ownerEpoch;
          // Observation serves idle retained workers without creating a model turn or
          // consuming the output and completion notifications still owed to the agent.
          const scope = owner && {
            scopeKeys: ["worker:" + owner.sessionId],
            agentId: owner.agentId,
          };
          const respond = async () => {
            if (!matches || !scope) {
              return { error: "Worker process owner changed; refresh the process list." };
            }
            const operation = request.operation;
            if (operation.action === "stop-requester" || operation.action === "list-requesters") {
              const stopped = captureExecRequestCancellation(
                { sessionId: owner.sessionId, agentId: owner.agentId },
                (identity) =>
                  (operation.action !== "stop-requester" ||
                    operation.runId === undefined ||
                    matchesExecRequestTurn(identity, {
                      runId: operation.runId,
                      sessionId: owner.sessionId,
                    })) &&
                  matchesOperatorStartedWork(
                    operation.requester,
                    identity.initiatingPersonalOperator ?? identity.workerRequester,
                  ),
                { includeIndependentServices: true },
              );
              const revision = operation.expectedLifecycleRevision;
              if (revision !== undefined) {
                const scopeOwners = captureExecRequestCancellation(
                  { sessionId: owner.sessionId, agentId: owner.agentId },
                  (identity) =>
                    operation.action !== "stop-requester" ||
                    operation.runId === undefined ||
                    matchesExecRequestTurn(identity, {
                      runId: operation.runId,
                      sessionId: owner.sessionId,
                    }),
                  { includeIndependentServices: true },
                );
                if (
                  scopeOwners.owners.some(
                    ({ identity }) =>
                      !identity.workerRequester && !identity.initiatingPersonalOperator,
                  )
                ) {
                  return {
                    error: "Worker requester identity is unavailable; Stop is unconfirmed.",
                  };
                }
              }
              // A retained pre-feature requester cannot prove which incarnation it belongs to.
              if (
                revision !== undefined &&
                stopped.owners.some(
                  ({ identity }) => !identity.workerRequester?.sessionLifecycleRevision,
                )
              ) {
                return {
                  error: "Worker requester incarnation is unavailable; Stop is unconfirmed.",
                };
              }
              const matchesRevision = (identity: (typeof stopped.owners)[number]["identity"]) =>
                revision === undefined ||
                identity.workerRequester?.sessionLifecycleRevision === revision;
              if (operation.action === "list-requesters") {
                const requesters = new Map(
                  stopped.owners.flatMap(({ identity }) => {
                    if (
                      !identity.runId ||
                      !identity.workerRequester ||
                      !matchesRevision(identity)
                    ) {
                      return [];
                    }
                    // Legacy observers use a closed requester schema and do not know this field.
                    const { sessionLifecycleRevision: _sessionLifecycleRevision, ...legacy } =
                      identity.workerRequester;
                    const requester = WorkerProcessRequesterSchema.parse(
                      revision === undefined ? legacy : identity.workerRequester,
                    );
                    return [[identity.runId, { runId: identity.runId, requester }] as const];
                  }),
                );
                return { result: { requesters: [...requesters.values()] } };
              }
              // Selection and cancellation happen synchronously on this captured owner set.
              const requested = stopped.cancel(matchesRevision);
              await stopped.settle();
              return { result: { requested } };
            }
            return {
              result:
                operation.action === "list"
                  ? { sessionId: owner.sessionId, ...readBackgroundProcesses(scope) }
                  : stopBackgroundProcess(scope, operation),
            };
          };
          void respond()
            .then((response) =>
              write({ type: "process-result", requestId: request.requestId, ...response }),
            )
            .catch(finish);
          return;
        }
        if (request.type === "cancel") {
          if (active?.turnId === request.turnId) {
            active.controller.abort(new Error("worker turn cancelled"));
          }
          return;
        }
        if (active || lastTurnId === request.turnId) {
          throw new Error("managed worker turn is already active or was already executed");
        }
        // The node turn journal owns replay history; retain only the immediate
        // transport duplicate here, then require fresh Gateway admission.
        lastTurnId = request.turnId;
        const current = {
          turnId: request.turnId,
          controller: new AbortController(),
          mcp: createWorkerLocalMcpClient(request.turnId, write),
        };
        active = current;
        running = (async (descriptor: WorkerLaunchDescriptor, idleRetention?: true) => {
          // Device-folder admission binds a canonical path. Do not independently
          // resolve a replacement symlink into a different execution target.
          const assignedWorkspace = descriptor.assignment.workspaceDir;
          const identity = request.canonicalWorkspace ? statSync(assignedWorkspace) : undefined;
          const assertWorkspaceCurrent = identity
            ? () => {
                const currentStat = statSync(assignedWorkspace);
                if (
                  realpathSync.native(assignedWorkspace) !== assignedWorkspace ||
                  currentStat.dev !== identity.dev ||
                  currentStat.ino !== identity.ino
                ) {
                  throw new Error("managed worker canonical workspace changed before execution");
                }
              }
            : undefined;
          assertWorkspaceCurrent?.();
          const workspaceDir = await realpath(descriptor.assignment.workspaceDir);
          const workerContainmentRoot = await realpath(
            descriptor.assignment.workerContainmentRoot ?? workspaceDir,
          );
          assertWorkspaceCurrent?.();
          const nextBinding = JSON.stringify({
            environmentId: descriptor.admission.environmentId,
            sessionId: descriptor.admission.sessionId,
            ownerEpoch: descriptor.admission.ownerEpoch,
            agentId: descriptor.assignment.agentId,
            inference: descriptor.assignment.inference,
            permissionMode: descriptor.assignment.permissionMode,
            workspaceDir,
            workerContainmentRoot,
          });
          if (binding !== undefined && binding !== nextBinding) {
            throw new Error("managed worker environment binding changed; relaunch required");
          }
          binding = nextBinding;
          processBinding = {
            environmentId: descriptor.admission.environmentId,
            sessionId: descriptor.admission.sessionId,
            ownerEpoch: descriptor.admission.ownerEpoch,
            agentId: descriptor.assignment.agentId,
          };
          processChanges = request.processChanges === true;
          if (closed) {
            return;
          }
          environment ??= await createWorkerRuntimeEnvironment(descriptor.admission.sessionId);
          await idleCleanup;
          if (closed) {
            return;
          }
          assertWorkspaceCurrent?.();
          const result = await runWorkerDescriptor(
            {
              ...descriptor,
              assignment:
                descriptor.assignment.permissionMode === undefined
                  ? { ...descriptor.assignment, workspaceDir }
                  : { ...descriptor.assignment, workspaceDir, workerContainmentRoot },
            },
            {
              environmentStateDir: environment.stateDir,
              localMcp: current.mcp.call,
              ...(assertWorkspaceCurrent ? { assertWorkspaceCurrent } : {}),
              nativeInference: options.nativeInference,
              nodeExecution: options.nodeExecution,
              signal: current.controller.signal,
              ...(options.lifetime
                ? { onConnectionFailure: options.lifetime.reportConnectionFailure }
                : {}),
              ...(options.browserRuntime ? { browserRuntime: options.browserRuntime } : {}),
            },
          );
          if (closed) {
            return;
          }
          const stateDir = environment.stateDir;
          const scopeKey = `worker:${descriptor.admission.sessionId}`;
          const disposeProfile = async () => {
            const { disposeWorkerGitHubEnvironment } = await import("./github-binding.runtime.js");
            await disposeWorkerGitHubEnvironment(stateDir, descriptor.assignment.turnId);
          };
          const canRetain =
            !current.controller.signal.aborted &&
            (result.status === "completed" ||
              (result.status === "failed" && result.reason === "turn-failed"));
          let retention: WorkerProcessResult["retention"] =
            canRetain && getActiveBackgroundExecSessionCount() > 0
              ? "background"
              : canRetain && idleRetention && !current.controller.signal.aborted
                ? "idle"
                : undefined;
          if (retention === "idle") {
            await waitForExecScope(scopeKey);
            await disposeProfile();
            if (current.controller.signal.aborted) {
              retention = undefined;
            }
          }
          if (closed) {
            return;
          }
          const retainWorker = retention !== undefined;
          if (retainWorker) {
            active = undefined;
          }
          await write({
            type: "result",
            turnId: current.turnId,
            result,
            retainWorker,
            ...(idleRetention && retention ? { retention } : {}),
          });
          if (retention === "background") {
            const isCurrent = () => !closed && !active && lastTurnId === current.turnId;
            draining = Promise.all([draining, waitForExecScope(scopeKey)])
              .then(async () => {
                // Remove this turn's profile even if a newer turn is already running.
                await (idleCleanup = disposeProfile());
                if (idleRetention && isCurrent()) {
                  await write({ type: "idle-ready", turnId: current.turnId });
                }
              })
              .catch(finish);
          }

          if (!retainWorker) {
            active = undefined;
            finish();
          }
        })(request.descriptor, request.idleRetention)
          .catch(finish)
          .finally(current.mcp.close);
      };
      const onData = (raw: unknown) => {
        if (closed) {
          return;
        }
        try {
          const chunk = workerInputBytes(raw, "managed worker");
          for (const line of framer.push(chunk)) {
            onLine(line);
            if (closed) {
              break;
            }
          }
        } catch (error) {
          finish(error);
        }
      };
      const onEnd = () => finish();
      const onAbort = () => finish(signal.reason);
      options.input.on("data", onData);
      options.input.once("end", onEnd);
      options.input.once("close", onEnd);
      options.input.once("error", finish);
      options.output.once("error", finish);
      signal.addEventListener("abort", onAbort, { once: true });
      removeListeners = () => {
        options.input.off("data", onData);
        options.input.off("end", onEnd);
        options.input.off("close", onEnd);
        options.input.off("error", finish);
        options.output.off("error", finish);
        signal.removeEventListener("abort", onAbort);
      };
      if (signal.aborted) {
        onAbort();
      } else if (options.input.readableEnded || options.input.destroyed) {
        onEnd();
      }
    });
  } finally {
    unsubscribeProcesses();
    framer.clear();
    try {
      await running;
      await environment?.close();
      await draining;
    } finally {
      removeListeners();
    }
  }
}

async function readLaunchDescriptor(input: Readable): Promise<WorkerLaunchDescriptor> {
  const bytes = await readByteStreamWithLimit(
    input.map((chunk: unknown) => workerInputBytes(chunk, "worker launch descriptor")),
    {
      maxBytes: WORKER_PROTOCOL_MAX_INFERENCE_PAYLOAD_BYTES,
      onOverflow: () => new Error("worker launch descriptor exceeds the protocol payload limit"),
    },
  );
  if (bytes.length === 0) {
    throw new Error("worker launch descriptor is required on stdin");
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(bytes.toString("utf8"));
  } catch (error) {
    throw new Error("worker launch descriptor is not valid JSON", { cause: error });
  }
  return parseWorkerLaunchDescriptor(decoded);
}

/** Process shell for `openclaw worker`: stdin descriptor in, JSON result out, signals abort the run. */
export async function runWorkerCommand(input: RunWorkerCommandOptions): Promise<void> {
  const startup = takeNativeInferenceStartup();
  const nodeExecution = parseNodeExecutionContext(process.env[NODE_WORKER_EXECUTION_ENV]);
  delete process.env[NODE_WORKER_EXECUTION_ENV];
  const options = { ...input, nodeExecution, nativeInference: input.nativeInference ?? startup };
  const abortController = new AbortController();
  const stop = () => abortController.abort(new Error("worker interrupted"));
  let lifetimeEnded = false;
  const stopForLifetime = () => {
    if (lifetimeEnded || !options.lifetime) {
      return;
    }
    lifetimeEnded = true;
    abortController.abort(
      options.lifetime.signal.reason ?? new Error("worker supervisor lifetime ended"),
    );
    options.lifetime.terminateOwnedTree();
  };
  try {
    const [descriptor, started] = await Promise.all([
      options.managed ? undefined : readLaunchDescriptor(options.input),
      options.lifetime?.started ?? true,
    ]);
    if (!started) {
      return;
    }
    options.lifetime?.signal.addEventListener("abort", stopForLifetime, { once: true });
    if (options.lifetime?.signal.aborted) {
      stopForLifetime();
    }
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    if (!descriptor) {
      await runManagedWorkerCommand(options, abortController.signal);
      return;
    }
    const result = await runWorkerDescriptor(descriptor, {
      nativeInference: options.nativeInference,
      nodeExecution: options.nodeExecution,
      signal: abortController.signal,
      ...(options.lifetime
        ? { onConnectionFailure: options.lifetime.reportConnectionFailure }
        : {}),
      ...(options.browserRuntime ? { browserRuntime: options.browserRuntime } : {}),
    });
    const encoded = `${JSON.stringify(result)}\n`;
    options.output.write(encoded);
  } finally {
    options.lifetime?.signal.removeEventListener("abort", stopForLifetime);
    options.lifetime?.dispose();
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

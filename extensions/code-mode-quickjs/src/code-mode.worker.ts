import { threadId } from "node:worker_threads";
import {
  CODE_MODE_CONTROLLER_SOURCE,
  boundCodeModeError,
  captureCodeModeOutput,
  captureCodeModeValue,
  buildUserSource,
  SOURCE_LOCATION_KEY,
  USER_SOURCE_FILE,
  normalizeSourceStack,
  prepareSource,
  ToolInputError,
  type CodeModeConfig,
  type CodeModeWorkerContinuation,
  type CodeModeVmResult,
  type CodeModeWorkerThreadResult as SharedWorkerThreadResult,
  type PendingBridgeRequest,
  type SettledBridgeRequest,
  type SourceLocation,
} from "openclaw/plugin-sdk/code-mode-executor-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { serveWorkerTasks, type WorkerTaskChannel } from "openclaw/plugin-sdk/worker-task-server";
import {
  EvalFlags,
  JSException,
  MAX_STACK_SIZE,
  QuickJS,
  type JSValueHandle,
  type Snapshot,
} from "quickjs-wasi";
import type { QuickJsWorkerPayload as CodeModeWorkerPayload } from "./worker-types.js";

type CodeModeWorkerResult = CodeModeVmResult<Snapshot>;
type CodeModeWorkerThreadResult = SharedWorkerThreadResult<Snapshot>;
type CodeModeFailure = Extract<CodeModeWorkerResult, { status: "failed" }>;

let controllerBytecode: Uint8Array | undefined;

class CodeModeWorkerFailure extends Error {
  constructor(
    readonly code: CodeModeFailure["code"],
    message: string,
    readonly failurePhase: CodeModeFailure["failurePhase"],
  ) {
    super(message);
    this.name = "CodeModeWorkerFailure";
  }
}

function notifyWorkerFailure(
  channel: WorkerTaskChannel | undefined,
  error: unknown,
  failurePhase: CodeModeFailure["failurePhase"],
): void {
  channel?.notify({
    status: "failure",
    error:
      error instanceof Error
        ? { name: error.name, message: error.message, stack: error.stack }
        : String(error),
    failurePhase,
  });
}

type BridgeState = {
  pendingRequests: PendingBridgeRequest[];
  canceledRequestIds: string[];
  replies?: SettledBridgeRequest[];
  replyIndex: number;
  admissionFailure?: CodeModeWorkerFailure;
  networkContentObserved?: true;
};

function formatQuickJsError(
  name: string,
  message: string,
  stack: string | undefined,
  location?: SourceLocation,
): string {
  const header = message ? `${name}: ${message}` : name;
  const sourceStack = normalizeSourceStack(stack, location);
  if (!sourceStack || sourceStack.split(/\r?\n/, 1)[0] === header) {
    return header;
  }
  return `${header}\n${sourceStack}`;
}

function readSourceLocation(vm: QuickJS): SourceLocation | undefined {
  const descriptor = vm.global.getOwnPropertyDescriptor(SOURCE_LOCATION_KEY);
  if (!descriptor) {
    return undefined;
  }
  try {
    if (
      descriptor.writable ||
      descriptor.configurable ||
      descriptor.enumerable ||
      !descriptor.value?.isString
    ) {
      return undefined;
    }
    const value: unknown = JSON.parse(descriptor.value.toString());
    if (!isRecord(value)) {
      return undefined;
    }
    const { file, lineOffset, lineCount, columnOffset, endColumn } = value;
    const isOffset = (offset: unknown): offset is number =>
      typeof offset === "number" && Number.isSafeInteger(offset) && offset >= 0;
    if (
      file !== USER_SOURCE_FILE ||
      !isOffset(lineOffset) ||
      !isOffset(lineCount) ||
      lineCount === 0 ||
      !isOffset(columnOffset) ||
      !isOffset(endColumn) ||
      endColumn === 0 ||
      !Number.isSafeInteger(lineOffset + lineCount) ||
      (lineCount === 1 && endColumn <= columnOffset)
    ) {
      return undefined;
    }
    return {
      file,
      lineOffset,
      lineCount,
      columnOffset,
      endColumn,
    };
  } catch {
    return undefined;
  } finally {
    descriptor.value?.dispose();
    descriptor.get?.dispose();
    descriptor.set?.dispose();
  }
}

function errorMessage(error: unknown, location?: SourceLocation): string {
  if (error instanceof JSException) {
    return formatQuickJsError(error.name, error.message, error.stack, location);
  }
  return error instanceof Error ? error.message || String(error) : String(error);
}

function trackPromiseRejection(
  promise: JSValueHandle,
  reason: JSValueHandle,
  handled: boolean,
): void {
  const vm = promise.vm;
  vm.global
    .getProp("__openclawTrackRejection")
    .consume((track) =>
      vm.callFunction(track, vm.undefined, promise, reason, handled ? vm.true : vm.false).dispose(),
    );
}

function createHostRequestHandler(params: {
  vm: QuickJS;
  bridge: BridgeState;
  config: CodeModeConfig;
}): (
  this: JSValueHandle,
  method: JSValueHandle,
  argsJson: JSValueHandle,
  bridgeId?: JSValueHandle,
  callStack?: JSValueHandle,
) => JSValueHandle {
  return (methodHandle, argsHandle, bridgeIdHandle, callStackHandle) => {
    const method = methodHandle.toString();
    if (
      method !== "search" &&
      method !== "describe" &&
      method !== "callValue" &&
      method !== "resultSave" &&
      method !== "resultLoad" &&
      method !== "resultDelete" &&
      method !== "nodes" &&
      method !== "yield" &&
      method !== "namespace" &&
      method !== "agentSpawn" &&
      method !== "agentWait" &&
      method !== "skillsList" &&
      method !== "skillsSearch" &&
      method !== "skillsRead" &&
      method !== "sleep" &&
      method !== "swarmNote"
    ) {
      throw new Error("unsupported code mode bridge method");
    }
    const args: unknown = JSON.parse(argsHandle.toString());
    if (!Array.isArray(args)) {
      throw new Error("invalid code mode bridge arguments: expected an array");
    }
    const id = bridgeIdHandle?.toString();
    if (!id?.startsWith(`bridge:${method}:`) || !/^bridge:[A-Za-z]+:[1-9]\d*$/u.test(id)) {
      throw new Error("invalid code mode bridge id");
    }
    if (params.bridge.pendingRequests.length >= params.config.maxPendingToolCalls) {
      params.bridge.admissionFailure ??= new CodeModeWorkerFailure(
        "invalid_input",
        "too many pending code mode tool calls",
        "input",
      );
      throw params.bridge.admissionFailure;
    }
    if (params.bridge.pendingRequests.some((request) => request.id === id)) {
      throw new Error("duplicate code mode bridge id");
    }
    params.bridge.pendingRequests.push({
      id,
      method,
      args,
    });
    const stack = callStackHandle?.isString ? callStackHandle.toString().slice(0, 8192) : "";
    return params.vm.newString(normalizeSourceStack(stack, readSourceLocation(params.vm)) ?? "");
  };
}

function createHostCancelRequestHandler(params: {
  vm: QuickJS;
  bridge: BridgeState;
}): (this: JSValueHandle, id: JSValueHandle) => JSValueHandle {
  return (idHandle) => {
    const id = idHandle.toString();
    const index = params.bridge.pendingRequests.findIndex((request) => request.id === id);
    if (index >= 0) {
      params.bridge.pendingRequests.splice(index, 1);
      params.bridge.canceledRequestIds.push(id);
    }
    return params.vm.undefined;
  };
}

async function createVm(input: CodeModeWorkerPayload, bridge: BridgeState) {
  const startedAt = performance.now();
  let deadlineMs = startedAt + input.config.timeoutMs;
  let timedOut = false;
  let paused = false;
  const deadlineReached = () => !paused && performance.now() >= deadlineMs;
  const options = {
    wasm: input.wasmModule,
    extensions: input.wasmExtensions,
    memoryLimit: input.config.memoryLimitBytes,
    maxStackSize: MAX_STACK_SIZE,
    timezoneOffset: 0,
    onUnhandledRejection: trackPromiseRejection,
    interruptHandler: () => {
      timedOut = deadlineReached();
      return timedOut;
    },
  };
  const vm = await (
    input.kind === "resume" ? QuickJS.restore(input.continuation, options) : QuickJS.create(options)
  ).catch((error: unknown) => {
    throw timedOut
      ? new CodeModeWorkerFailure("timeout", "code mode timeout exceeded", "host")
      : error;
  });
  try {
    if (input.kind === "resume") {
      input.continuation.memory = new Uint8Array();
    }
    const callbacks = [
      ["__openclawHostRequest", createHostRequestHandler({ vm, bridge, config: input.config })],
      ["__openclawHostCancelRequest", createHostCancelRequestHandler({ vm, bridge })],
      [
        "__openclawHostTakeBridgeReply",
        () => {
          const request = bridge.replies?.[bridge.replyIndex];
          if (!request) {
            return vm.undefined;
          }
          bridge.replyIndex++;
          const reply = vm.newObject();
          try {
            using id = vm.newString(request.id);
            using json = vm.newString(request.json);
            vm.defineProp(reply, "id", id);
            vm.defineProp(reply, "ok", request.ok ? vm.true : vm.false);
            vm.defineProp(reply, "json", json);
          } catch (error) {
            reply.dispose();
            throw error;
          } finally {
            request.json = "";
          }
          return reply;
        },
      ],
      [
        "__openclawHostObserveNetworkContent",
        () => {
          bridge.networkContentObserved = true;
          return vm.undefined;
        },
      ],
    ] as const;
    for (const [name, callback] of callbacks) {
      if (input.kind === "resume") {
        vm.registerHostCallback(name, callback);
      } else {
        vm.newFunction(name, callback).consume((handle) => vm.global.setProp(name, handle));
      }
    }
    if (input.kind === "exec") {
      for (const [name, value] of [
        ["__openclawCatalog", input.catalog],
        ["__openclawNamespaces", input.namespaces],
        ["__openclawApiFiles", input.apiFiles ?? []],
        ["__openclawSwarmEnabled", input.swarmEnabled === true],
        ["__openclawMaxPendingToolCalls", input.config.maxPendingToolCalls],
        ["__openclawMaxOutputBytes", input.config.maxOutputBytes],
      ] as const) {
        vm.hostToHandle(value).consume((handle) => vm.global.setProp(name, handle));
      }
      controllerBytecode ??= vm.compile(
        CODE_MODE_CONTROLLER_SOURCE,
        "openclaw-code-mode:controller.js",
      );
      vm.evalBytecode(controllerBytecode).dispose();
    }
    return {
      vm,
      didTimeout: () => timedOut || deadlineReached(),
      pauseBudget: () => {
        timedOut ||= deadlineReached();
        paused = true;
      },
      setBudget: (timeoutMs: number) => {
        paused = false;
        timedOut = false;
        deadlineMs = performance.now() + timeoutMs;
      },
    };
  } catch (error) {
    vm.dispose();
    throw timedOut
      ? new CodeModeWorkerFailure("timeout", "code mode timeout exceeded", "host")
      : error;
  }
}

function takeOutput(vm: QuickJS): unknown[] {
  return vm.global.getProp("__openclawTakeOutputJson").consume((take) =>
    vm.callFunction(take, vm.undefined).consume((output) => {
      const parsed: unknown = JSON.parse(output.toString());
      return Array.isArray(parsed) ? parsed : [];
    }),
  );
}

function takeOutputSafely(vm: QuickJS): unknown[] {
  try {
    return takeOutput(vm);
  } catch {
    return [];
  }
}

function captureWorkerResult(
  result: CodeModeWorkerResult,
  config: CodeModeConfig,
  retainFinalValue = false,
): CodeModeWorkerThreadResult {
  const output = captureCodeModeOutput(result.output, config.maxOutputBytes);
  if (result.status === "completed") {
    return {
      ...result,
      output,
      value: captureCodeModeValue(
        result.value,
        config.maxOutputBytes,
        retainFinalValue
          ? Math.min(config.memoryLimitBytes, config.maxSnapshotBytes)
          : config.maxOutputBytes,
      ),
    };
  }
  return result.status === "failed"
    ? { ...result, output, error: boundCodeModeError(result.error, config.maxOutputBytes) }
    : { ...result, output };
}

function failedWorkerResult(
  code: CodeModeFailure["code"],
  error: string,
  output: unknown[] = [],
  failurePhase: CodeModeFailure["failurePhase"] = "host",
): CodeModeFailure {
  return {
    status: "failed",
    code,
    error,
    failurePhase,
    bridgeDispatchStarted: false,
    output,
  };
}

function workerFailureResult(
  error: unknown,
  output: unknown[] = [],
  location?: SourceLocation,
): CodeModeFailure {
  const failure = error instanceof CodeModeWorkerFailure ? error : undefined;
  const inputError = error instanceof ToolInputError;
  return failedWorkerResult(
    failure?.code ?? (inputError ? "invalid_input" : "internal_error"),
    errorMessage(error, location),
    output,
    failure?.failurePhase ?? (inputError ? "input" : "host"),
  );
}

async function readCompletedResult(vm: QuickJS, resultHandle: JSValueHandle): Promise<unknown> {
  const settled = await vm.resolvePromise(resultHandle);
  if ("error" in settled) {
    return settled.error.consume((error) => {
      const isError = error.isError;
      const json = vm.global
        .getProp("__openclawEncodeError")
        .consume((encode) =>
          vm.callFunction(encode, vm.undefined, error).consume((value) => value.toString()),
        );
      // SAFETY: The immutable encoder returns bounded strings and a recorded bridge code.
      const diagnostic = JSON.parse(json) as {
        name: string;
        message: string;
        stack: string;
        bridgeCode: "invalid_input" | "internal_error" | null;
      };
      const { bridgeCode } = diagnostic;
      if (
        bridgeCode === null &&
        isError &&
        diagnostic.name === "ReferenceError" &&
        /^(?:require|module|process) is not defined$/u.test(diagnostic.message)
      ) {
        throw new CodeModeWorkerFailure(
          "invalid_input",
          "code mode module access is disabled.",
          "input",
        );
      }
      const text = formatQuickJsError(
        diagnostic.name,
        diagnostic.message,
        diagnostic.stack,
        readSourceLocation(vm),
      );
      throw new CodeModeWorkerFailure(
        bridgeCode ?? "internal_error",
        text,
        bridgeCode === null ? "guest" : "bridge",
      );
    });
  }
  return settled.value.consume((value) => JSON.parse(value.toString()));
}

async function run(
  input: CodeModeWorkerPayload,
  channel?: WorkerTaskChannel,
): Promise<CodeModeWorkerResult> {
  const startedAt = performance.now();
  const source = input.kind === "exec" ? prepareSource(input.source) : "";
  const config = {
    ...input.config,
    timeoutMs: Math.min(
      input.config.timeoutMs - (performance.now() - startedAt),
      input.kind === "exec" ? (input.executionTimeoutMs ?? Infinity) : Infinity,
    ),
  };
  if (config.timeoutMs <= 0) {
    throw new CodeModeWorkerFailure("timeout", "code mode timeout exceeded", "host");
  }
  const bridge: BridgeState = {
    pendingRequests: input.kind === "resume" ? [...(input.pendingRequests ?? [])] : [],
    canceledRequestIds: [],
    replyIndex: 0,
  };
  const { vm, didTimeout, setBudget, pauseBudget } = await createVm({ ...input, config }, bridge);
  const maxTimeoutMs = input.config.timeoutMs;
  let prepare = () => {
    if (input.kind === "exec") {
      const program = buildUserSource(source, input.prelude);
      vm.newString(JSON.stringify(program.location)).consume((location) =>
        vm.global.defineProp(SOURCE_LOCATION_KEY, location),
      );
      vm.evalCode(program.source, USER_SOURCE_FILE, EvalFlags.ASYNC).dispose();
      return;
    }
    settleRequests(vm, bridge, input.settledRequests);
  };
  const executionResult = await (async (): Promise<CodeModeWorkerResult> => {
    let output: unknown[] = [];
    let consumed = channel?.consumeInput;
    try {
      for (;;) {
        prepare();
        consumed?.();
        consumed = undefined;
        vm.executePendingJobs();
        if (bridge.admissionFailure) {
          throw bridge.admissionFailure;
        }
        const admissionError = vm.global
          .getProp("__openclawAdmissionError")
          .consume((read) =>
            vm
              .callFunction(read, vm.undefined)
              .consume((error) => (error.isString ? error.toString() : undefined)),
          );
        if (admissionError) {
          throw new CodeModeWorkerFailure("invalid_input", admissionError, "input");
        }
        vm.global
          .getProp("__openclawDrainQueuedRequests")
          .consume((drain) => vm.callFunction(drain, vm.undefined).dispose());
        output = takeOutput(vm);
        const resultHandle = vm.global.getProp("__openclawResult");
        try {
          const promisePending = resultHandle.isPromise && resultHandle.promiseState === 0;
          if (promisePending && bridge.pendingRequests.length === 0) {
            throw new ToolInputError("code mode promise is pending without host work");
          }
          const requiredPendingRequestIds = bridge.pendingRequests.map((request) => request.id);
          if (
            promisePending ||
            (resultHandle.promiseState !== 2 && requiredPendingRequestIds.length > 0)
          ) {
            const settlementMode = promisePending
              ? { kind: "awaiting" as const }
              : { kind: "draining" as const, requiredRequestIds: requiredPendingRequestIds };
            if (channel) {
              pauseBudget();
              const response = await channel.request({
                status: "boundary",
                ...(bridge.networkContentObserved ? { networkContentObserved: true as const } : {}),
                pendingRequests: bridge.pendingRequests,
                canceledRequestIds: bridge.canceledRequestIds,
                settlementMode,
                output: captureCodeModeOutput(output, config.maxOutputBytes),
                memoryUsedBytes: vm.getMemoryUsage().memoryUsedSize,
              });
              output = [];
              consumed = response.consumed;
              // SAFETY: The task-bound host returns only the typed continuation command.
              const command = response.input as CodeModeWorkerContinuation;
              if (command.kind === "continue") {
                if (
                  !Number.isFinite(command.timeoutMs) ||
                  command.timeoutMs <= 0 ||
                  command.timeoutMs > maxTimeoutMs
                ) {
                  throw new Error("invalid code mode continuation budget");
                }
                setBudget(command.timeoutMs);
                bridge.pendingRequests = command.pendingRequests;
                bridge.canceledRequestIds = [];
                prepare = () => settleRequests(vm, bridge, command.settledRequests);
                continue;
              }
              if (command.kind !== "checkpoint") {
                throw new Error("invalid code mode continuation");
              }
              consumed();
              consumed = undefined;
            }
            const snapshot = vm.snapshot();
            const metadata = QuickJS.serializeSnapshot({ ...snapshot, memory: new Uint8Array() });
            if (snapshot.memory.byteLength + metadata.byteLength > config.maxSnapshotBytes) {
              throw new CodeModeWorkerFailure(
                "snapshot_limit_exceeded",
                "code mode snapshot limit exceeded",
                "guest",
              );
            }
            return {
              status: "waiting",
              continuation: snapshot,
              pendingRequests: bridge.pendingRequests,
              canceledRequestIds: bridge.canceledRequestIds,
              settlementMode,
              output,
            };
          }
          const value = await readCompletedResult(vm, resultHandle);
          using rejection = vm.global
            .getProp("__openclawUnhandledRejection")
            .consume((read) => vm.callFunction(read, vm.undefined));
          if (rejection.isPromise) {
            await readCompletedResult(vm, rejection);
          }
          return { status: "completed", value, output };
        } finally {
          resultHandle.dispose();
        }
      }
    } catch (error) {
      const timedOut = didTimeout();
      const failureOutput = output.length > 0 ? output : takeOutputSafely(vm);
      const result = timedOut
        ? failedWorkerResult("timeout", "code mode timeout exceeded", failureOutput, "guest")
        : workerFailureResult(error, failureOutput, readSourceLocation(vm));
      notifyWorkerFailure(channel, error, result.failurePhase);
      return result;
    } finally {
      vm.dispose();
    }
  })();
  return bridge.networkContentObserved
    ? { ...executionResult, networkContentObserved: true }
    : executionResult;
}

function settleRequests(vm: QuickJS, bridge: BridgeState, requests: SettledBridgeRequest[]): void {
  bridge.replies = requests;
  bridge.replyIndex = 0;
  try {
    vm.global
      .getProp("__openclawSettleBridge")
      .consume((settle) => vm.callFunction(settle, vm.undefined).dispose());
  } finally {
    bridge.replies = undefined;
    bridge.replyIndex = 0;
    for (const request of requests) {
      request.json = "";
    }
    requests.length = 0;
  }
}

async function main(
  input: CodeModeWorkerPayload,
  channel?: WorkerTaskChannel,
): Promise<CodeModeWorkerThreadResult> {
  channel?.notify({ status: "worker", workerId: `code-mode-quickjs:${threadId}` });
  const { config } = input;
  try {
    return captureWorkerResult(await run(input, channel), config, input.retainFinalValue === true);
  } catch (error) {
    const result = workerFailureResult(error);
    notifyWorkerFailure(channel, error, result.failurePhase);
    return captureWorkerResult(result, config);
  }
}

// SAFETY: Only the private typed executor submits tasks; guest code cannot post host messages.
serveWorkerTasks((input, channel) => main(input as CodeModeWorkerPayload, channel), {
  transferList: (result) =>
    // SAFETY: QuickJS.snapshot allocates a dedicated, transferable ArrayBuffer.
    result.status === "waiting" ? [result.continuation.memory.buffer as ArrayBuffer] : [],
});

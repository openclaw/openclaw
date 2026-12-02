import { randomUUID } from "node:crypto";
import { asPositiveInteger } from "@openclaw/normalization-core/number-coercion";
import { racePromiseWithAbortSignal } from "@openclaw/retry";
import { codeModeGcAttribution } from "../logging/code-mode-diagnostic.js";
import type { DiagnosticToolAwaiting } from "../sessions/session-controller.watchdog.types.js";
import { clampNumber } from "../utils.js";
import { createCodeModeCatalogProjection } from "./code-mode-catalog.js";
import { CodeModeHeadlessAbortError, CodeModeHeadlessTimeoutError } from "./code-mode-errors.js";
import type {
  CodeModeExecutorContinuation,
  CodeModeExecutorInlineHost,
} from "./code-mode-executor-types.js";
import { runCodeModeExecutor } from "./code-mode-executor.js";
import { CodeModeOutputState, toCodeModeJsonSafe } from "./code-mode-json.js";
import type {
  CodeModeNamespaceDescriptor,
  SerializedCodeModeNamespaceValue,
} from "./code-mode-namespaces.js";
import { getPreparedCodeModeCatalog } from "./code-mode-prepared-catalog.js";
import {
  DEFAULT_HEADLESS_TOOL_CALLS,
  DEFAULT_HEADLESS_WALL_CLOCK_MS,
  CODE_MODE_WORKER_WATCHDOG_GRACE_MS,
  MAX_HEADLESS_TOOL_CALLS,
  MAX_HEADLESS_WALL_CLOCK_MS,
  codeModeFailureCode,
  codeModeFailureMessage,
  createCodeModeApiFilesForRun,
  resolveCodeModeConfig,
  toToolSearchConfig,
  type CodeModeFailureCode,
  type CodeModeHeadlessResult,
  type CodeModeWorkerResult,
} from "./code-mode-runtime.js";
import {
  cancelPendingBridgeStates,
  cancelPendingBridgeStatesById,
  createCodeModeRunOwner,
  createPendingBridgeStates,
  pendingBridgeStatesForSettlement,
  takeSettledBridgeRequests,
  reserveActiveRunSlot,
  waitForPendingBridgeSettlement,
  type PendingBridgeState,
} from "./code-mode-state.js";
import type { CodeModeWorkerPayload } from "./code-mode-worker-types.js";
import { resolveCatalog } from "./tool-search-catalog.js";
import { ToolSearchRuntime } from "./tool-search-runtime.js";
import type { ToolSearchToolContext } from "./tool-search-types.js";
import { ToolInputError } from "./tools/common.js";

/** Each invocation owns a deadline, including callers that prepare tools before starting a guest. */
export function createHeadlessDeadlineScope(
  signal: AbortSignal | undefined,
  wallClockMs: number,
  label?: string,
) {
  const controller = new AbortController();
  const onAbort = () =>
    controller.abort(label ? new CodeModeHeadlessAbortError(`${label} aborted`) : signal?.reason);
  signal?.addEventListener("abort", onAbort, { once: true });
  if (signal?.aborted) {
    onAbort();
  }
  const timeoutError = () =>
    new CodeModeHeadlessTimeoutError(label ? `${label} timed out` : undefined);
  const timer = setTimeout(() => controller.abort(timeoutError()), wallClockMs);
  const deadline = performance.now() + wallClockMs;
  return {
    deadline,
    signal: controller.signal,
    wait: async <T>(operation: Promise<T> | (() => Promise<T>)): Promise<T> => {
      const remainingMs = Math.ceil(deadline - performance.now());
      if (remainingMs <= 0) {
        throw timeoutError();
      }
      if (controller.signal.aborted) {
        throw headlessAbortError(controller.signal);
      }
      return await racePromiseWithAbortSignal(operation, controller.signal, headlessAbortError);
    },
    cleanup: () => {
      controller.abort(new CodeModeHeadlessAbortError());
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    },
  };
}

function headlessAbortError(
  signal: AbortSignal,
): CodeModeHeadlessAbortError | CodeModeHeadlessTimeoutError {
  return signal.reason instanceof CodeModeHeadlessTimeoutError ||
    signal.reason instanceof CodeModeHeadlessAbortError
    ? signal.reason
    : new CodeModeHeadlessAbortError();
}

function remainingHeadlessMs(deadline: number): number {
  const remaining = Math.ceil(deadline - performance.now());
  if (remaining <= 0) {
    throw new CodeModeHeadlessTimeoutError();
  }
  return remaining;
}

function normalizeHeadlessNamespaceValue(
  descriptor: SerializedCodeModeNamespaceValue,
): SerializedCodeModeNamespaceValue {
  if (descriptor.kind === "array") {
    return { kind: "array", items: descriptor.items.map(normalizeHeadlessNamespaceValue) };
  }
  if (descriptor.kind === "object") {
    return {
      kind: "object",
      entries: descriptor.entries.map(([key, value]) => {
        if (!key) {
          throw new ToolInputError("code mode namespace descriptor keys must not be empty");
        }
        return [key, normalizeHeadlessNamespaceValue(value)];
      }),
    };
  }
  if (descriptor.kind !== "value") {
    return descriptor;
  }
  return { kind: "value", value: toCodeModeJsonSafe(descriptor.value) };
}

function mergeHeadlessNamespaces(
  registered: CodeModeNamespaceDescriptor[],
  extra: CodeModeNamespaceDescriptor[],
): CodeModeNamespaceDescriptor[] {
  const ids = new Set(registered.map((descriptor) => descriptor.id));
  const globalNames = new Set(registered.map((descriptor) => descriptor.globalName));
  const merged = [...registered];
  for (const descriptor of extra) {
    if (ids.has(descriptor.id) || globalNames.has(descriptor.globalName)) {
      throw new ToolInputError(
        `code mode namespace collision for ${descriptor.id} (${descriptor.globalName})`,
      );
    }
    ids.add(descriptor.id);
    globalNames.add(descriptor.globalName);
    merged.push({ ...descriptor, scope: normalizeHeadlessNamespaceValue(descriptor.scope) });
  }
  return merged;
}

function headlessNamespaceFreezePrelude(descriptors: CodeModeNamespaceDescriptor[]): string {
  const globalNames = JSON.stringify(descriptors.map((descriptor) => descriptor.globalName));
  return `;(() => {
    const seen = new WeakSet();
    const freeze = (value) => {
      if ((value === null || (typeof value !== "object" && typeof value !== "function")) || seen.has(value)) return value;
      seen.add(value);
      for (const key of Object.keys(value)) freeze(value[key]);
      return Object.freeze(value);
    };
    for (const name of ${globalNames}) freeze(globalThis[name]);
  })();\n`;
}

/** Run Code Mode to completion without publishing resumable snapshot state. */
export async function runCodeModeScriptHeadless(params: {
  ctx: ToolSearchToolContext;
  code: string;
  wallClockMs?: number;
  maxToolCalls?: number;
  extraNamespaces?: CodeModeNamespaceDescriptor[];
  signal?: AbortSignal;
  describeTimeout?: (awaiting: readonly DiagnosticToolAwaiting[]) => string | undefined;
}): Promise<CodeModeHeadlessResult> {
  const config = resolveCodeModeConfig(
    params.ctx.runtimeConfig ?? params.ctx.config,
    params.ctx.agentId,
  );
  const wallClockMs = clampNumber(
    asPositiveInteger(params.wallClockMs) ?? DEFAULT_HEADLESS_WALL_CLOCK_MS,
    1,
    MAX_HEADLESS_WALL_CLOCK_MS,
  );
  const maxToolCalls = clampNumber(
    asPositiveInteger(params.maxToolCalls) ?? DEFAULT_HEADLESS_TOOL_CALLS,
    1,
    MAX_HEADLESS_TOOL_CALLS,
  );
  const owner = createCodeModeRunOwner(params.ctx, config);
  const abortScope = createHeadlessDeadlineScope(owner.bindCall(params.signal), wallClockMs);
  const deadline = abortScope.deadline;
  const output = new CodeModeOutputState(config.maxOutputBytes);
  let pending: PendingBridgeState[] = [];
  let toolCallCount = 0;
  const readAwaiting = () => pending.flatMap((entry) => entry.readAwaitingBeforeClose?.() ?? []);
  let awaitingAtAbort: readonly DiagnosticToolAwaiting[] | undefined;
  const onAbort = () => {
    // Capture still-pending waits before cancellation retires the bridge calls.
    awaitingAtAbort = readAwaiting();
  };
  if (params.describeTimeout) {
    abortScope.signal.addEventListener("abort", onAbort, { once: true });
  }
  const fail = (code: CodeModeFailureCode | "tool_budget_exceeded", error: string) => {
    const detail =
      code === "timeout" && params.describeTimeout?.(awaitingAtAbort ?? readAwaiting());
    return output.takeResult(
      { status: "failed" as const, code, toolCallCount },
      { error: detail ? `${error}; ${detail}` : error },
    );
  };
  let releaseReservation: (() => void) | undefined;
  try {
    // Headless runs publish no resumable snapshot/handle, so collector globals stay unavailable.
    const swarmEnabled = false;
    const codeModeRunId = `cm_headless_${randomUUID()}`;
    const runtime = new ToolSearchRuntime(params.ctx, toToolSearchConfig(config), {
      prepareInput: true,
      validateInput: true,
    });
    const bridgeDispatch = { started: false };
    const prepared = getPreparedCodeModeCatalog(resolveCatalog(params.ctx).entries);
    const { namespaceRuntime } = prepared;
    const namespaces = mergeHeadlessNamespaces(
      namespaceRuntime.descriptors,
      params.extraNamespaces ?? [],
    );
    const catalogProjection = params.extraNamespaces?.length
      ? createCodeModeCatalogProjection(prepared.catalogProjection.bindings, {
          reservedNames: namespaces.map((descriptor) => descriptor.globalName),
          mcpIds: namespaceRuntime.mcpBindings.keys(),
        })
      : prepared.catalogProjection;
    const parentToolCallId = `headless:${randomUUID()}`;
    const dispatch = (
      boundary: Pick<
        Extract<CodeModeWorkerResult, { status: "waiting" }>,
        "pendingRequests" | "canceledRequestIds"
      >,
    ) => {
      cancelPendingBridgeStatesById(pending, boundary.canceledRequestIds);
      const pendingIds = new Set(pending.map((entry) => entry.id));
      const newRequests = boundary.pendingRequests.filter((request) => !pendingIds.has(request.id));
      // Node discovery invokes the generic nodes tool for live status too;
      // excluding list/get would bypass the same headless tool-call budget.
      const requestedToolCalls = newRequests.filter(
        (request) =>
          request.method === "callValue" ||
          request.method === "nodes" ||
          request.method === "namespace",
      ).length;
      toolCallCount += requestedToolCalls;
      if (toolCallCount > maxToolCalls) {
        throw new HeadlessToolBudgetError(
          `code mode headless tool budget exceeded (${maxToolCalls})`,
        );
      }

      releaseReservation ??= reserveActiveRunSlot();
      pending.push(
        ...createPendingBridgeStates(newRequests, {
          inbox: owner.inbox,
          results: owner.results,
          runtime,
          catalogProjection,
          namespaceRuntime,
          parentToolCallId,
          codeModeRunId,
          remainingMs: remainingHeadlessMs(deadline),
          ctx: params.ctx,
          signal: abortScope.signal,
          bridgeDispatch,
          observeAwaiting: Boolean(params.describeTimeout),
        }),
      );
    };
    let boundaryFailure: Error | undefined;
    const inlineHost: CodeModeExecutorInlineHost = {
      gcAttribution: codeModeGcAttribution(codeModeRunId, params.ctx.sessionKey),
      onNetworkContent: () => runtime.observeNetworkContent(parentToolCallId),
      onBoundary: async (boundary, context) => {
        output.append(boundary.output);
        cancelPendingBridgeStatesById(pending, boundary.canceledRequestIds);
        if (boundary.pendingRequests.some((request) => request.method === "yield")) {
          return { kind: "checkpoint" };
        }
        try {
          dispatch(boundary);
        } catch (error) {
          boundaryFailure =
            error instanceof Error ? error : new Error("headless bridge failed", { cause: error });
          throw boundaryFailure;
        }
        if (context.yieldSignal.aborted) {
          return { kind: "checkpoint" };
        }
        const settlement = new AbortController();
        try {
          await abortScope.wait(
            waitForPendingBridgeSettlement(
              pending,
              boundary.settlementMode,
              AbortSignal.any([context.yieldSignal, settlement.signal]),
            ),
          );
          if (context.yieldSignal.aborted) {
            return { kind: "checkpoint" };
          }
          // Admission already charged worker queue/initialization time. Respect that
          // exact grant as well as the configured slice and the headless wall deadline.
          const timeoutMs = Math.min(
            context.maxTimeoutMs,
            config.timeoutMs,
            remainingHeadlessMs(deadline),
          );
          const delivery = takeSettledBridgeRequests(pending);
          pending = pending.filter((entry) => !entry.settled);
          return {
            kind: "continue",
            timeoutMs,
            settledRequests: delivery.requests,
            pendingRequests: pending.map(({ id, method, args }) => ({ id, method, args })),
            onConsumed: delivery.release,
          };
        } finally {
          settlement.abort();
        }
      },
    };
    const runWorkerLeg = (
      input: CodeModeWorkerPayload<CodeModeExecutorContinuation>,
      onInputConsumed?: () => void,
    ): Promise<CodeModeWorkerResult> => {
      const runtimeConfig = params.ctx.runtimeConfig ?? params.ctx.config;
      const remainingMs = remainingHeadlessMs(deadline);
      const executionTimeoutMs = Math.max(1, Math.min(config.timeoutMs, remainingMs));
      // Initial source preparation uses the wall-clock allowance; the guest keeps
      // its separate CPU budget after source validation. Resumes need no preparation.
      const timeoutMs = input.kind === "exec" ? remainingMs : executionTimeoutMs;
      // The abort scope owns the wall deadline; the worker grace only covers cleanup.
      return owner.runExecution(() =>
        runCodeModeExecutor(
          {
            ...(input.kind === "exec" ? { ...input, executionTimeoutMs } : input),
            config: { ...config, timeoutMs },
          },
          {
            timeoutMs: timeoutMs + CODE_MODE_WORKER_WATCHDOG_GRACE_MS,
            executor: config.executor,
            runtimeConfig,
            signal: abortScope.signal,
            inlineHost: onInputConsumed ? { ...inlineHost, onInputConsumed } : inlineHost,
          },
        ),
      );
    };
    let result = await runWorkerLeg({
      kind: "exec",
      config,
      source: params.code,
      prelude: headlessNamespaceFreezePrelude(namespaces),
      catalog: catalogProjection.guestBindings,
      apiFiles: createCodeModeApiFilesForRun(namespaceRuntime, swarmEnabled),
      namespaces,
      swarmEnabled,
    });

    while (true) {
      output.append(result.output);
      if (boundaryFailure) {
        throw boundaryFailure;
      }
      if (result.status === "completed") {
        const bounded = output.take({ value: result.value });
        return {
          status: "completed",
          value: bounded.value,
          output: bounded.output,
          toolCallCount,
        };
      }
      if (result.status === "failed") {
        return fail(result.code, result.error);
      }

      dispatch(result);
      // Preserve the waiting frontier before the lazy deadline callback;
      // later worker legs replace the discriminated result entirely.
      const settlementMode = result.settlementMode;
      const frontierPending = pendingBridgeStatesForSettlement(pending, settlementMode);
      if (frontierPending.length === 0) {
        return fail("internal_error", "code mode is waiting without pending bridge requests");
      }
      await abortScope.wait(
        waitForPendingBridgeSettlement(pending, settlementMode, abortScope.signal),
      );
      const delivery = takeSettledBridgeRequests(pending);
      pending = pending.filter((entry) => !entry.settled);
      try {
        result = await runWorkerLeg(
          {
            kind: "resume",
            config,
            continuation: result.continuation,
            settledRequests: delivery.requests,
            pendingRequests: pending.map(({ id, method, args }) => ({ id, method, args })),
          },
          delivery.release,
        );
      } finally {
        delivery.release();
      }
    }
  } catch (error) {
    const failure = abortScope.signal.aborted ? headlessAbortError(abortScope.signal) : error;
    const timedOut = failure instanceof CodeModeHeadlessTimeoutError;
    const aborted = failure instanceof CodeModeHeadlessAbortError;
    return fail(
      failure instanceof HeadlessToolBudgetError
        ? "tool_budget_exceeded"
        : timedOut
          ? "timeout"
          : aborted
            ? "aborted"
            : codeModeFailureCode(failure),
      timedOut || aborted ? failure.message : codeModeFailureMessage(failure),
    );
  } finally {
    abortScope.signal.removeEventListener("abort", onAbort);
    cancelPendingBridgeStates(pending);
    abortScope.cleanup();
    releaseReservation?.();
    await owner.close();
  }
}

class HeadlessToolBudgetError extends Error {}

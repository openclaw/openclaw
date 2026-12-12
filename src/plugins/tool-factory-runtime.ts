/** Invokes current-context plugin tool factories and reports one assembly's timings. */
import { isPromiseLike } from "@openclaw/normalization-core/promise-like";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { captureToolReadReceipt, withoutToolReadReceipt } from "../agents/tool-effect-receipt.js";
import { isToolResultError } from "../agents/tool-result-error.js";
import type { AnyAgentTool } from "../agents/tools/common.js";
import { isInvalidConfigError } from "../config/io.invalid-config.js";
import { racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import { formatErrorMessage } from "../infra/errors.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { runWithTrackedCancellation } from "../shared/async-work-resources.js";
import { bindPluginInlineViewInvocation } from "./inline-view.js";
import { prepareMemoryAudienceRead } from "./memory-audience.js";
import { resolveMemoryCapabilityRegistration } from "./memory-state.js";
import { getPluginInstance, runAdmittedPluginToolCall } from "./plugin-instance-scope.js";
import { capturePluginLifecycleAuthority } from "./registry-lifecycle.js";
import type { PluginRegistry, PluginToolRegistration } from "./registry-types.js";
import { withPluginRuntimePluginScope } from "./runtime/gateway-request-scope.js";
import { copyPluginToolMeta } from "./tool-metadata.js";
import type { OpenClawPluginToolContext } from "./types.js";

type PluginToolFactoryTiming = {
  pluginId: string;
  names: string[];
  durationMs: number;
  elapsedMs: number;
  result: "array" | "error" | "null" | "single";
  resultCount: number;
  optional: boolean;
};

const log = createSubsystemLogger("plugins/tools");
const PLUGIN_TOOL_FACTORY_WARN_TOTAL_MS = 5_000;
const PLUGIN_TOOL_FACTORY_WARN_FACTORY_MS = 1_000;
const PLUGIN_TOOL_FACTORY_SUMMARY_LIMIT = 20;

function formatPluginToolFactoryTiming(timing: PluginToolFactoryTiming): string {
  const names = timing.names.length > 0 ? timing.names.join("|") : "-";
  return [
    `${timing.pluginId}:${timing.durationMs}ms@${timing.elapsedMs}ms`,
    `names=[${names}]`,
    `result=${timing.result}`,
    `count=${timing.resultCount}`,
    `optional=${String(timing.optional)}`,
  ].join(" ");
}

/** Callback availability is captured once; missing records must never become a fallback after removal. */
export function bindPluginToolCallbacks(
  entry: PluginToolRegistration,
  registry: PluginRegistry,
  tool: AnyAgentTool,
  assertInvocationCurrent?: () => void,
  memoryAudience?: OpenClawPluginToolContext["memoryAudience"],
  runId?: string,
  readActions?: readonly string[],
): AnyAgentTool {
  const record = registry.plugins.find((candidate) => candidate.id === entry.pluginId);
  const instance = record && getPluginInstance(record);
  const authority = capturePluginLifecycleAuthority(registry, record, {
    scopedRuntime: true,
    admittedRuntime: true,
  });
  const invoke = <T>(run: () => T): T => {
    if (!authority?.()) {
      throw new Error(`Plugin "${entry.pluginId}" tool runtime is no longer active.`);
    }
    assertInvocationCurrent?.();
    const result = run();
    if (assertInvocationCurrent && isPromiseLike(result)) {
      return Promise.resolve(result).then((value) => {
        assertInvocationCurrent();
        return value;
      }) as T; // SAFETY: Only promise-like callback results enter this branch; the resolved value is unchanged.
    }
    assertInvocationCurrent?.();
    return result;
  };
  const verifyRead = readActions?.length ? entry.verifyRead : undefined;
  const executor = verifyRead ? tool.execute : undefined;
  const prepare = tool.prepareArguments;
  const executeBound = async (...args: Parameters<AnyAgentTool["execute"]>) => {
    const [toolCallId, params, signal, onUpdate] = args;
    const action = verifyRead && asOptionalRecord(params)?.action;
    const issue =
      runId && verifyRead && typeof action === "string" && readActions?.includes(action)
        ? captureToolReadReceipt({ runId, toolName: tool.name, toolCallId, arguments: params })
        : undefined;
    const pending =
      memoryAudience &&
      resolveMemoryCapabilityRegistration(registry.memoryCapabilities)?.pluginId === entry.pluginId
        ? prepareMemoryAudienceRead(memoryAudience)
        : undefined;
    if (pending) {
      await racePromiseWithAbortSignal(pending, signal);
    }
    // Cancellation retains this context after the instance call has settled.
    const run = () =>
      invoke(() => {
        const execute = (executionSignal?: AbortSignal) =>
          executor
            ? executor(toolCallId, params, executionSignal, onUpdate)
            : tool.execute(toolCallId, params, executionSignal, onUpdate);
        return signal ? runWithTrackedCancellation(signal, execute) : execute();
      });
    const result = await withPluginRuntimePluginScope(
      { pluginId: entry.pluginId, pluginSource: entry.source },
      () => (instance ? runAdmittedPluginToolCall(instance, run) : run()),
      registry,
    );
    const bound = bindPluginInlineViewInvocation(
      withoutToolReadReceipt(result),
      entry.pluginId,
      tool.name,
      toolCallId,
    );
    return issue && !signal?.aborted && !isToolResultError(result) && verifyRead?.(result) === true
      ? issue(bound)
      : bound;
  };
  const callbacks = {
    execute: executeBound,
    ...(prepare
      ? {
          prepareArguments: (args: unknown) =>
            instance
              ? runAdmittedPluginToolCall(instance, () => invoke(() => prepare.call(tool, args)))
              : invoke(() => prepare.call(tool, args)),
        }
      : {}),
  };
  // A shadow preserves frozen factory objects and caller-defined fixed properties without violating Proxy invariants.
  const wrapped = new Proxy<AnyAgentTool>(Object.create(Object.getPrototypeOf(tool)), {
    get(target, key, receiver) {
      if (Object.hasOwn(target, key)) {
        return Reflect.get(target, key, receiver);
      }
      return Object.hasOwn(callbacks, key)
        ? Reflect.get(callbacks, key)
        : Reflect.get(tool, key, tool);
    },
    has: (target, key) => Reflect.has(target, key) || Reflect.has(tool, key),
    ownKeys: (target) => [...new Set([...Reflect.ownKeys(tool), ...Reflect.ownKeys(target)])],
    getOwnPropertyDescriptor(target, key) {
      const local = Reflect.getOwnPropertyDescriptor(target, key);
      if (local) {
        return local;
      }
      const source = Reflect.getOwnPropertyDescriptor(tool, key);
      if (!source) {
        return undefined;
      }
      if (Object.hasOwn(callbacks, key)) {
        return {
          configurable: true,
          enumerable: source.enumerable,
          writable: true,
          value: Reflect.get(callbacks, key),
        };
      }
      return "value" in source
        ? { ...source, configurable: true }
        : {
            ...source,
            configurable: true,
            get: source.get ? () => Reflect.get(tool, key, tool) : undefined,
            set: source.set
              ? (value) => {
                  Reflect.set(tool, key, value, tool);
                }
              : undefined,
          };
    },
    set: (target, key, value, receiver) =>
      Object.hasOwn(target, key)
        ? Reflect.set(target, key, value, receiver)
        : Reflect.set(tool, key, value, tool),
    deleteProperty: (target, key) =>
      Object.hasOwn(target, key)
        ? Reflect.deleteProperty(target, key)
        : Reflect.deleteProperty(tool, key),
    preventExtensions: () => false,
  });
  copyPluginToolMeta(tool, wrapped);
  return wrapped;
}

export function createPluginToolFactoryResolver(logError: (message: string) => void) {
  const factoryTimingStartedAt = Date.now();
  const factoryTimings: PluginToolFactoryTiming[] = [];
  const formatTimingSummary = (totalMs: number): string => {
    const ranked = factoryTimings
      .toSorted(
        (left, right) =>
          right.durationMs - left.durationMs || left.pluginId.localeCompare(right.pluginId),
      )
      .slice(0, PLUGIN_TOOL_FACTORY_SUMMARY_LIMIT);
    const omitted = factoryTimings.length - ranked.length;
    const factories = ranked.map(formatPluginToolFactoryTiming).join(", ");
    return [
      "[trace:plugin-tools] factory timings",
      `totalMs=${totalMs}`,
      `factoryCount=${factoryTimings.length}`,
      `shown=${ranked.length}`,
      `omitted=${omitted}`,
      `factories=${factories}`,
    ].join(" ");
  };
  return {
    resolve(
      entry: PluginToolRegistration,
      ctx: OpenClawPluginToolContext,
      declaredNames: string[],
    ) {
      let resolved: ReturnType<PluginToolRegistration["factory"]> = null;
      let failed = false;
      const factoryStartedAt = Date.now();
      try {
        resolved = entry.factory(ctx);
      } catch (err) {
        failed = true;
        // Only the config producer can confirm its diagnostic was emitted;
        // unlogged or wrapped tagged errors still need this resolver's report.
        if (!(isInvalidConfigError(err) && err.diagnosticEmitted)) {
          logError(`plugin tool failed (${entry.pluginId}): ${formatErrorMessage(err)}`);
        }
      }
      const factoryEndedAt = Date.now();
      factoryTimings.push({
        pluginId: entry.pluginId,
        names: declaredNames,
        durationMs: Math.max(0, factoryEndedAt - factoryStartedAt),
        elapsedMs: Math.max(0, factoryEndedAt - factoryTimingStartedAt),
        result: failed
          ? "error"
          : !resolved
            ? "null"
            : Array.isArray(resolved)
              ? "array"
              : "single",
        resultCount: failed || !resolved ? 0 : Array.isArray(resolved) ? resolved.length : 1,
        optional: entry.optional,
      });
      return { resolved, failed };
    },
    report() {
      const last = factoryTimings.at(-1);
      if (last) {
        if (
          last.elapsedMs >= PLUGIN_TOOL_FACTORY_WARN_TOTAL_MS ||
          factoryTimings.some((timing) => timing.durationMs >= PLUGIN_TOOL_FACTORY_WARN_FACTORY_MS)
        ) {
          log.warn(formatTimingSummary(last.elapsedMs));
        } else if (log.isEnabled("trace")) {
          log.trace(formatTimingSummary(last.elapsedMs));
        }
      }
    },
  };
}

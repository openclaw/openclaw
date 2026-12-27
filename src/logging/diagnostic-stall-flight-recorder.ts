import type { Runtime } from "node:inspector";
import { performance } from "node:perf_hooks";
import { versions } from "node:process";
import { getCallSites } from "node:util";
import * as v8 from "node:v8";
import { runInNewContext } from "node:vm";
import { isMainThread } from "node:worker_threads";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { resolveOpenClawPackageRootSync } from "../infra/openclaw-root.js";
import { hasProfilerConflict } from "./diagnostic-profile.js";
import { createStallKernelRecorder } from "./diagnostic-stall-kernel.js";
import {
  formatStallProfile,
  MAX_PROFILE_BYTES,
  MAX_SAMPLES,
  SAMPLE_MS,
  type StallProfileWindow,
  type StallProfileSnapshot,
  type StallStackSample,
} from "./diagnostic-stall-profile.js";

const WINDOW_MS = 5_000;
const getInterruptGraceMs = () => resolveTimeoutMs("logging.interrupt-grace", 100);
type KernelStackErrorConstructor = new () => { stack: unknown };
let KernelStackError: KernelStackErrorConstructor | undefined;

function captureKernelReturnFrames(): Runtime.CallFrame[] | undefined {
  const StackError: KernelStackErrorConstructor = (KernelStackError ??= runInNewContext(`
    Error.stackTraceLimit = 34;
    Error.prepareStackTrace = (_error, frames) => frames;
    Error;
  `));
  const { stack } = new StackError();
  if (!Array.isArray(stack)) {
    return undefined;
  }
  return stack.slice(2).map((frame: NodeJS.CallSite) => {
    const name = frame.getFunctionName() ?? "";
    const url = frame.getFileName() ?? "";
    return {
      functionName: name.length <= 256 ? name : "[redacted]",
      scriptId: "1",
      url: url.length <= 2_048 ? url : "",
      lineNumber: (frame.getLineNumber() ?? 0) - 1,
      columnNumber: (frame.getColumnNumber() ?? 0) - 1,
    };
  });
}

export function createStallFlightRecorder(warn: (message: string) => void) {
  const packageRoot = isMainThread
    ? resolveOpenClawPackageRootSync({ moduleUrl: import.meta.url })
    : null;
  const kernel = createStallKernelRecorder(warn, packageRoot);
  let active: v8.SyncCPUProfileHandle | undefined;
  let previous: StallProfileWindow | undefined;
  const interruptSamples: StallStackSample[] = [];
  let postReturnSamples: Array<StallStackSample & { requestedAt: number }> | undefined;
  let startedAt = 0;
  const native = Number(versions.node.split(".")[0]) >= 26;
  let disabled = !isMainThread || Boolean(versions.bun);
  const captureSymbol = Symbol.for("openclaw.stallFlightRecorder.capture");
  const stopProfile = () => {
    if (Object.getOwnPropertyDescriptor(globalThis, captureSymbol)?.value === capture) {
      Reflect.deleteProperty(globalThis, captureSymbol);
    }
    disabled = true;
    previous = undefined;
    interruptSamples.length = 0;
    postReturnSamples = undefined;
    const handle = active;
    active = undefined;
    try {
      handle?.[Symbol.dispose]();
    } catch {
      warn("stall flight recorder unavailable: profiler-cleanup-failed");
    }
  };
  const start = () => v8.startCpuProfile({ sampleInterval: SAMPLE_MS, maxBufferSize: MAX_SAMPLES });
  const capture = (
    requestedAt?: number,
    beat?: number,
    kernelBlocked = false,
  ): StallProfileSnapshot | undefined => {
    if (disabled) {
      return undefined;
    }
    const captureStartedAt = performance.now();
    if (kernelBlocked || !native) {
      if (
        (!kernelBlocked &&
          requestedAt !== undefined &&
          (captureStartedAt - requestedAt > getInterruptGraceMs() ||
            !kernel?.isCurrentBeat(beat))) ||
        hasProfilerConflict() ||
        process.getBuiltinModule("inspector")?.url() ||
        process.getBuiltinModule("trace_events")?.getEnabledCategories()
      ) {
        return undefined;
      }
      const frames =
        (kernelBlocked ? captureKernelReturnFrames() : undefined) ??
        getCallSites(kernelBlocked ? 34 : 18, { sourceMap: false })
          .slice(2)
          .map((frame) => ({
            functionName: frame.functionName.length <= 256 ? frame.functionName : "[redacted]",
            scriptId: frame.scriptId,
            url: frame.scriptName.length <= 2_048 ? frame.scriptName : "",
            lineNumber: frame.lineNumber - 1,
            columnNumber: frame.columnNumber - 1,
          }));
      const sample = { at: captureStartedAt, frames };
      if (kernelBlocked && requestedAt !== undefined) {
        postReturnSamples ??= [];
        if (postReturnSamples.length === 8) {
          postReturnSamples.shift();
        }
        postReturnSamples.push({ ...sample, requestedAt });
        return undefined;
      }
      if (requestedAt !== undefined) {
        if (interruptSamples.length === 3) {
          interruptSamples.splice(1, 1);
        }
        interruptSamples.push(sample);
        return {
          windows: [],
          endedAt: captureStartedAt,
          captureMs: performance.now() - captureStartedAt,
        };
      }
      return {
        windows: [],
        stacks: [sample],
        endedAt: captureStartedAt,
        captureMs: performance.now() - captureStartedAt,
      };
    }
    if (!active) {
      return undefined;
    }
    const old = active;
    active = start();
    startedAt = performance.now();
    const endedAt = performance.now();
    const json = old.stop();
    const current = { json: json.length <= MAX_PROFILE_BYTES ? json : undefined, endedAt };
    const windows = previous ? [previous, current] : [current];
    previous = current.json === undefined ? undefined : current;
    return { windows, endedAt, captureMs: performance.now() - captureStartedAt };
  };
  try {
    if (!disabled) {
      disabled =
        hasProfilerConflict() ||
        Boolean(process.getBuiltinModule("inspector")?.url()) ||
        Boolean(process.getBuiltinModule("trace_events")?.getEnabledCategories());
    }
    if (!disabled) {
      if (native) {
        active = start();
        startedAt = performance.now();
      }
      Object.defineProperty(globalThis, captureSymbol, { configurable: true, value: capture });
    }
  } catch {
    disabled = true;
    warn("stall flight recorder unavailable: profiler-start-failed");
  }
  return {
    sample(stall?: { startedAt: number; endedAt: number; task?: string }): string | undefined {
      const kernelSummary = kernel?.take(stall) ?? "";
      const postReturnStack =
        stall && kernelSummary
          ? postReturnSamples?.find(
              ({ requestedAt, at }) =>
                requestedAt >= stall.startedAt &&
                requestedAt <= stall.endedAt &&
                at <= stall.endedAt + getInterruptGraceMs(),
            )?.frames
          : undefined;
      postReturnSamples = undefined;
      const stacks =
        stall && interruptSamples.length
          ? interruptSamples.filter(({ at }) => at >= stall.startedAt && at <= stall.endedAt)
          : [];
      interruptSamples.length = 0;
      if (!stall && performance.now() - startedAt < WINDOW_MS) {
        return undefined;
      }
      try {
        const snapshot = active ? capture() : undefined;
        if (stall && snapshot) {
          return formatStallProfile(
            snapshot.windows,
            stall,
            packageRoot,
            kernelSummary,
            [],
            postReturnStack,
          );
        }
      } catch {
        stopProfile();
        warn("stall flight recorder unavailable: profiler-capture-failed");
      }
      return stall && (kernelSummary || stacks.length)
        ? formatStallProfile([], stall, packageRoot, kernelSummary, stacks, postReturnStack)
        : undefined;
    },
    stop() {
      kernel?.stop();
      stopProfile();
    },
  };
}

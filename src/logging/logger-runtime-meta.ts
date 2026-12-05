import path from "node:path";
import { fileURLToPath } from "node:url";
import util from "node:util";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { Logger } from "tslog";

type CallSite = ReturnType<typeof util.getCallSites>[number];

export function captureRuntimeCaller(
  runtime: CallerRuntime,
  settings: {
    type: string;
    pretty: { template?: string };
    stack: {
      capture: string;
      internalFramePatterns: readonly (string | RegExp)[];
      sourceMapLocations?: boolean;
    };
  },
) {
  const { stack } = settings;
  if (
    stack.capture === "off" ||
    (stack.capture === "auto" &&
      settings.type !== "json" &&
      !/\{\{\s*(file(Name|Path|Line|PathWithLine|NameWithLine)|fullFilePath)\s*\}\}/u.test(
        settings.pretty.template ?? "",
      ))
  ) {
    return;
  }
  // Skip this helper and the two runtime logger methods, then honor caller exclusions.
  const frames = util.getCallSites?.(32, { sourceMap: process.sourceMapsEnabled })?.slice(3);
  return () => {
    for (const frame of frames ?? []) {
      if (
        !frame.scriptName ||
        /(?:node_modules[\\/].*tslog|node_modules_tslog|deps[\\/].*tslog)/iu.test(frame.scriptName)
      ) {
        continue;
      }
      const caller = runtimeCallerPath(frame, runtime, stack.sourceMapLocations);
      const filenames = [
        normalizedCallerPath(frame.scriptName),
        caller.filePath ?? "",
        caller.fullFilePath ?? "",
        frame.scriptName,
        `${frame.scriptName}:${frame.lineNumber}:${frame.columnNumber}`,
      ];
      if (
        !stack.internalFramePatterns.some((pattern) =>
          filenames.some((name) =>
            typeof pattern === "string"
              ? name.includes(pattern)
              : new RegExp(pattern.source, pattern.flags).test(name),
          ),
        )
      ) {
        return caller;
      }
    }
    return undefined;
  };
}

function normalizedCallerPath(script: string): string {
  try {
    const filename = script.startsWith("file:") ? fileURLToPath(script) : script;
    const relative = path.isAbsolute(filename) ? path.relative(process.cwd(), filename) : filename;
    return (relative.startsWith("..") ? filename : relative).replaceAll("\\", "/");
  } catch {
    return script;
  }
}

export function resolveRuntimeLogMeta(meta: unknown, hostname: string): unknown {
  if (!isRecord(meta)) {
    return meta;
  }
  return { ...meta, hostname };
}

type CallerRuntime = {
  getCallerStackFrame(
    index: number,
    error: Error,
  ): { fileName?: string; filePath?: string; fullFilePath?: string };
};

function runtimeCallerPath(caller: CallSite, runtime: CallerRuntime, sourceMapLocations?: boolean) {
  const override = process.env.TSLOG_SOURCE_MAPS;
  if (
    sourceMapLocations !== false &&
    (sourceMapLocations === true ||
      (override !== undefined && !["off", "false", "0"].includes(override)))
  ) {
    const error = new Error();
    error.stack = `Error\n    at ${caller.functionName || "<anonymous>"} (${caller.scriptName}:${caller.lineNumber}:${caller.columnNumber})`;
    const mapped = runtime.getCallerStackFrame(0, error);
    if (mapped.fileName) {
      return mapped;
    }
  }
  const filePath = normalizedCallerPath(caller.scriptName);
  const fileName = path.basename(filePath);
  return {
    method: caller.functionName,
    filePath,
    fileName,
    fileLine: String(caller.lineNumber),
    fileColumn: String(caller.columnNumber),
    fileNameWithLine: `${fileName}:${caller.lineNumber}`,
    filePathWithLine: `${filePath}:${caller.lineNumber}`,
    fullFilePath: `${caller.scriptName}:${caller.lineNumber}:${caller.columnNumber}`,
  };
}

export function installWorkerCaller(
  logger: { runtime: Logger<Record<string, unknown>>["runtime"] },
  read: () => ReturnType<typeof captureRuntimeCaller>,
): void {
  const runtime = logger.runtime;
  const getMeta: typeof runtime.getMeta = (...parameters) => {
    const caller = parameters[3] ? undefined : read()?.();
    if (!caller) {
      return runtime.getMeta(...parameters);
    }
    parameters[3] = true; // Caller was already captured above the worker logger wrapper.
    return { ...runtime.getMeta(...parameters), path: caller };
  };
  Object.defineProperty(logger, "runtime", { value: { ...runtime, getMeta } });
}

export function createWorkerOverrideCache<T extends object>(resolve: (shared: T) => T) {
  const cache = new WeakMap<T, { key: string; value: T }>();
  return (shared: T, override: unknown): T => {
    if (
      !isRecord(override) ||
      (override.level === undefined &&
        override.file === undefined &&
        override.maxFileBytes === undefined)
    ) {
      return shared;
    }
    const key = JSON.stringify([
      override.level,
      override.file,
      override.maxFileBytes,
      process.env.OPENCLAW_LOG_LEVEL,
    ]);
    const cached = cache.get(shared);
    if (cached?.key === key) {
      return cached.value;
    }
    const value = resolve(shared);
    cache.set(shared, { key, value });
    return value;
  };
}

export function inheritLogLevel(
  logger: { settings: { minLevel: number } },
  getLevel: () => number,
) {
  let resolveLevel = getLevel;
  Object.defineProperty(logger.settings, "minLevel", {
    configurable: true,
    enumerable: true,
    get: () => resolveLevel(),
    set: (level: number) => {
      resolveLevel = () => level;
    },
  });
}

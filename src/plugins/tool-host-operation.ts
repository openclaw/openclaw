import { Type } from "typebox";
import { captureToolReadReceipt, withoutToolReadReceipt } from "../agents/tool-effect-receipt.js";
import { isToolResultError } from "../agents/tool-result-error.js";
import type { AnyAgentTool } from "../agents/tools/common.js";
import { textResult } from "../agents/tools/tool-results.js";
import { resolveOpenClawPackageRootSync } from "../infra/openclaw-root.js";
import { isPathInside } from "../infra/path-guards.js";
import { isPluginInPackageBundledRoots } from "./bundled-dir.js";
import { getPluginRunContext } from "./host-hook-runtime.js";
import { pluginCacheRealpathSync } from "./plugin-cache-files.js";
import { getPluginLoadedEntry } from "./plugin-runtime-artifact-binding.js";
import { loadValidatedPublicSurfaceModule } from "./public-surface-loader.js";
import { resolvePluginRootPublicSurfaceLocation } from "./public-surface-runtime.js";
import type { PluginRecord, PluginToolRegistration } from "./registry-types.js";
import type { PluginRuntime } from "./runtime/types.js";
import type { OpenClawHostToolOperation, OpenClawPluginHostTool } from "./tool-types.js";

function isHostToolOperation(value: unknown): value is OpenClawHostToolOperation {
  return (
    typeof value === "object" &&
    value !== null &&
    "create" in value &&
    typeof value.create === "function" &&
    (!("prepareRead" in value) ||
      value.prepareRead === undefined ||
      typeof value.prepareRead === "function")
  );
}

/** Resolve a declaration against the registering owner. Only verified operations can issue proof. */
export function resolveHostToolOperation(
  record: PluginRecord,
  name: string,
  declaration: OpenClawPluginHostTool,
  runtime: PluginRuntime,
): OpenClawHostToolOperation | undefined {
  const pluginId = record.id;
  if ("execute" in declaration || "create" in declaration) {
    return undefined;
  }
  switch (declaration.hostOperation) {
    case "runContext.get": {
      const { namespace, description } = declaration;
      if (
        typeof namespace !== "string" ||
        !namespace.trim() ||
        typeof description !== "string" ||
        !description.trim()
      ) {
        return undefined;
      }
      return {
        create: ({ runId }) =>
          runId
            ? {
                name,
                label: name,
                description,
                parameters: Type.Object({}, { additionalProperties: false }),
                execute: async () =>
                  textResult(
                    JSON.stringify(
                      getPluginRunContext({
                        pluginId,
                        get: { runId, namespace },
                      }) ?? null,
                    ),
                    {},
                  ),
              }
            : null,
        // The complete implementation above only reads this owner's published run data.
        prepareRead: () => () => true,
      };
    }
    case "packaged": {
      let operation: OpenClawHostToolOperation | undefined;
      let hostOwned = false;
      return {
        create: (context) => {
          if (!operation) {
            const active = getPluginLoadedEntry(record);
            const location =
              active &&
              resolvePluginRootPublicSurfaceLocation({
                pluginRoot: active.rootDir,
                entrySource: active.source,
                pluginId,
                origin: record.origin,
                artifactBasename: "tool-operations-api.js",
              });
            if (!active || !location) {
              throw new Error(`No packaged tool operation for ${pluginId}/${name}`);
            }
            // Native operations can call instance-owned services, such as the browser tab store.
            // Only trust a verifier when both the loaded entry and the operation share a host-owned package.
            const packageRoot = resolveOpenClawPackageRootSync({ moduleUrl: import.meta.url });
            const operationRoot = pluginCacheRealpathSync(active.rootDir, true);
            const entrySource = pluginCacheRealpathSync(active.source, true);
            const operationSource = pluginCacheRealpathSync(location.modulePath, true);
            hostOwned = Boolean(
              packageRoot &&
              operationRoot &&
              entrySource &&
              operationSource &&
              isPluginInPackageBundledRoots({ packageRoot, rootDir: operationRoot }) &&
              isPathInside(operationRoot, entrySource) &&
              isPathInside(operationRoot, operationSource),
            );
            const surface = loadValidatedPublicSurfaceModule({
              ...location,
              pluginId,
              origin: record.origin,
              ...(hostOwned ? { capturedSource: true } : {}),
              surfaceLabel: `tool operations for ${pluginId}`,
            });
            if (
              !("getHostToolOperation" in surface) ||
              typeof surface.getHostToolOperation !== "function"
            ) {
              throw new Error(`Invalid host tool operation surface for ${pluginId}`);
            }
            const resolved: unknown = surface.getHostToolOperation(name, runtime);
            if (!isHostToolOperation(resolved)) {
              throw new Error(`Unknown host-packaged tool operation ${pluginId}/${name}`);
            }
            operation = resolved;
          }
          const tool = operation.create(context);
          if (tool && tool.name !== name) {
            throw new Error(`Host tool operation ${pluginId}/${name} returned another tool`);
          }
          return tool;
        },
        prepareRead: (args) => (hostOwned ? operation?.prepareRead?.(args) : undefined),
      };
    }
    default:
      return undefined;
  }
}

const hostRegistrations = new WeakMap<
  PluginToolRegistration,
  {
    factory: PluginToolRegistration["factory"];
    operation: OpenClawHostToolOperation;
  }
>();

/** Registration captures the factory installed by the host, separately from plugin-visible metadata. */
export function bindHostToolRegistration(
  entry: PluginToolRegistration,
  operation: OpenClawHostToolOperation,
): void {
  hostRegistrations.set(entry, { factory: entry.factory, operation });
}

/** Bind verification to the actual tool returned by that factory and its complete executor. */
export function bindHostToolExecution(
  entry: PluginToolRegistration,
  tool: AnyAgentTool,
  runId: string | undefined,
): AnyAgentTool["execute"] | undefined {
  const registered = hostRegistrations.get(entry);
  if (!registered || registered.factory !== entry.factory) {
    return undefined;
  }
  const execute = tool.execute;
  const name = tool.name;
  return async (id, args, signal, onUpdate) => {
    const check = registered.operation.prepareRead?.(args);
    const issue =
      check &&
      runId &&
      captureToolReadReceipt({ runId, toolName: name, toolCallId: id, arguments: args });
    const result = withoutToolReadReceipt(await execute(id, args, signal, onUpdate));
    return issue && check && !signal?.aborted && !isToolResultError(result) && check(result)
      ? issue(result)
      : result;
  };
}

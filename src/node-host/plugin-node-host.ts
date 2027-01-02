import { asOptionalRecord as normalizeRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { NodePluginToolDescriptor } from "../../packages/gateway-protocol/src/schema/nodes.js";
import { getRuntimeConfig } from "../config/config.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { throwIfSettledRejected } from "../infra/error-graph-internal.js";
import { assertCurrentUsageAuthorization } from "../infra/exec-approvals-authorization.kernel.js";
import { prepareExecApprovalsCurrentRead } from "../infra/exec-approvals-store.js";
import { createExecApprovalPolicySnapshot } from "../infra/exec-approvals.js";
import { logDebug } from "../logger.js";
import type { ComputerDesktopSession } from "../plugins/computer-desktop.js";
import {
  parseComputerUseCapabilityDescriptor,
  type ComputerUseCapabilityDescriptor,
} from "../plugins/computer-use-contract.js";
import type {
  PluginNodeHostCommandRegistration,
  PluginRegistry,
} from "../plugins/registry-types.js";
import {
  getActivePluginRegistry,
  prepareActivePluginRegistryShutdown,
} from "../plugins/runtime.js";
import { withPluginRuntimeRegistryScope } from "../plugins/runtime/gateway-request-scope.js";
import type {
  OpenClawPluginNodeHostCommandAvailabilityContext,
  OpenClawPluginNodeHostCommandIo,
  PluginLogger,
} from "../plugins/types.js";
import type { OpenClawPluginNodeHostCommandContext } from "../plugins/types.node-host.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import { createLazyRuntimeModule } from "../shared/lazy-runtime.js";
import { NODE_DESKTOP_STREAM_COMMAND } from "../shared/node-desktop-stream.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import { resolveNodeExecConfigPolicy } from "./exec-policy.js";

const loadPluginRegistryLoaderModule = createLazyRuntimeModule(
  () => import("../plugins/loader.js"),
);
let nodeHostPluginRegistry: PluginRegistry | undefined;

function resolveNodeHostPluginRegistry() {
  return nodeHostPluginRegistry ?? getActivePluginRegistry() ?? undefined;
}

function findRegisteredComputerDesktop(registry: PluginRegistry | undefined) {
  return registry?.nodeHostCommands.find(
    (entry) =>
      entry.command.command === "computer.act" &&
      entry.command.openDesktop &&
      registry.plugins.some(
        (plugin) => plugin.id === entry.pluginId && plugin.enabled && plugin.status === "loaded",
      ),
  );
}

export function hasRegisteredNodeHostComputerDesktop(): boolean {
  return findRegisteredComputerDesktop(resolveNodeHostPluginRegistry()) !== undefined;
}

export async function openRegisteredNodeHostComputerDesktop(
  signal: AbortSignal,
): Promise<ComputerDesktopSession> {
  const registry = resolveNodeHostPluginRegistry();
  const match = findRegisteredComputerDesktop(registry);
  const plugin = registry?.plugins.find((entry) => entry.id === match?.pluginId);
  const command = match?.command;
  const assertCurrent = () => {
    signal.throwIfAborted();
    if (
      !registry ||
      resolveNodeHostPluginRegistry() !== registry ||
      !match ||
      !command ||
      !registry.nodeHostCommands.includes(match) ||
      match.command !== command ||
      !plugin ||
      !registry.plugins.includes(plugin) ||
      !plugin.enabled ||
      plugin.status !== "loaded" ||
      command.isAvailable?.({ config: getRuntimeConfig(), env: process.env }) === false
    ) {
      throw new Error("COMPUTER_DRIVER_UNAVAILABLE: the paired computer provider is unavailable");
    }
  };
  assertCurrent();
  const openDesktop = command?.openDesktop;
  if (!openDesktop) {
    throw new Error(
      "COMPUTER_DRIVER_UNAVAILABLE: the paired computer provider has no desktop capture",
    );
  }
  const desktop = await withPluginRuntimeRegistryScope(registry, () =>
    openDesktop({ signal, assertCurrent }),
  );
  try {
    assertCurrent();
  } catch (error) {
    await desktop.close("admission-retired");
    throw error;
  }
  let closed = false;
  const assertOpen = () => {
    assertCurrent();
    if (closed) {
      throw new Error("node plugin desktop authority is closed");
    }
  };
  return {
    snapshot: async (captureSignal) => {
      assertOpen();
      const result = await withPluginRuntimeRegistryScope(registry, () =>
        desktop.snapshot(captureSignal),
      );
      assertOpen();
      return result;
    },
    act: async (params, inputSignal) => {
      assertOpen();
      return await withPluginRuntimeRegistryScope(registry, () => desktop.act(params, inputSignal));
    },
    close: async (reason) => {
      closed = true;
      await withPluginRuntimeRegistryScope(registry, () => desktop.close(reason));
    },
  };
}

export async function ensureNodeHostPluginRegistry(params: {
  config: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
  commandAllowlist?: ReadonlySet<string>;
  onlyPluginIds?: string[];
  logger?: PluginLogger;
}): Promise<void> {
  const registry = (await loadPluginRegistryLoaderModule()).loadPluginRegistryHandle({
    config: params.config,
    activationSourceConfig: params.config,
    env: params.env,
    onlyPluginIds: params.onlyPluginIds,
    logger: params.logger,
  });
  await prepareActivePluginRegistryShutdown();
  await withPluginRuntimeRegistryScope(registry, async () => {
    const prepare = new Set(
      registry.nodeHostCommands
        .filter(
          (entry) =>
            !params.commandAllowlist ||
            params.commandAllowlist.has(entry.command.command) ||
            (params.commandAllowlist.has(NODE_DESKTOP_STREAM_COMMAND) &&
              entry.command.command === "computer.act" &&
              entry.command.openDesktop !== undefined),
        )
        .map((entry) => entry.command.prepare),
    );
    await Promise.all(
      [...prepare].map(async (callback) =>
        callback?.({ config: params.config, env: params.env ?? process.env }),
      ),
    );
  });
  nodeHostPluginRegistry = registry;
}

export function listRegisteredNodeHostCapsAndCommands(
  context: OpenClawPluginNodeHostCommandAvailabilityContext,
  options: { commandAllowlist?: ReadonlySet<string> } = {},
) {
  const registry = resolveNodeHostPluginRegistry();
  return withPluginRuntimeRegistryScope(registry, () => {
    const caps = new Set<string>();
    const commands = new Set<string>();
    let computerUse: ComputerUseCapabilityDescriptor | undefined;
    let readsLocalAgentSessions = false;
    const nodePluginTools = new Map<string, NodePluginToolDescriptor>();
    for (const entry of registry?.nodeHostCommands ?? []) {
      if (options.commandAllowlist && !options.commandAllowlist.has(entry.command.command)) {
        continue;
      }
      if (entry.command.isAvailable?.(context) === false) {
        continue;
      }
      if (entry.command.cap) {
        caps.add(entry.command.cap);
      }
      commands.add(entry.command.command);
      readsLocalAgentSessions ||= entry.command.readsLocalAgentSessions === true;
      if (!options.commandAllowlist && entry.command.computerUse) {
        computerUse = parseComputerUseCapabilityDescriptor(entry.command.computerUse(context));
      }
      const agentTool = options.commandAllowlist ? null : buildNodePluginToolDescriptor(entry);
      if (agentTool) {
        nodePluginTools.set(`${agentTool.pluginId}\0${agentTool.name}`, agentTool);
      }
    }
    return {
      caps: [...caps].toSorted((left, right) => left.localeCompare(right)),
      commands: [...commands].toSorted((left, right) => left.localeCompare(right)),
      ...(computerUse ? { computerUse } : {}),
      ...(readsLocalAgentSessions ? { readsLocalAgentSessions } : {}),
      nodePluginTools: [...nodePluginTools.values()].toSorted(
        (left, right) =>
          left.pluginId.localeCompare(right.pluginId) || left.name.localeCompare(right.name),
      ),
    };
  });
}

export function watchRegisteredNodeHostCommandAvailability(
  context: OpenClawPluginNodeHostCommandAvailabilityContext,
  onChange: () => void,
  commandAllowlist?: ReadonlySet<string>,
): () => Promise<void> {
  const registry = resolveNodeHostPluginRegistry();
  let cleanups: Array<() => void | Promise<void>> = [];
  let stopped = false;
  let stopping: Promise<void> | undefined;
  withPluginRuntimeRegistryScope(registry, () => {
    for (const entry of registry?.nodeHostCommands ?? []) {
      if (commandAllowlist && !commandAllowlist.has(entry.command.command)) {
        continue;
      }
      const cleanup = entry.command.watchAvailability?.(context, () => {
        if (!stopped) {
          withPluginRuntimeRegistryScope(registry, onChange);
        }
      });
      if (cleanup) {
        cleanups.push(cleanup);
      }
    }
  });
  return () => {
    stopped = true;
    return (stopping ??= Promise.resolve()
      .then(async () => {
        const results = await Promise.allSettled(
          cleanups.map(async (cleanup) =>
            withPluginRuntimeRegistryScope(registry, () => cleanup()),
          ),
        );
        cleanups = cleanups.filter((_cleanup, index) => results[index]?.status === "rejected");
        throwIfSettledRejected(results, "node-host watcher cleanup failed");
      })
      .catch((error: unknown) => {
        stopping = undefined;
        throw error;
      }));
  };
}

export async function notifyRegisteredNodeHostCommandDisconnect(): Promise<void> {
  const registry = resolveNodeHostPluginRegistry();
  const callbacks = new Set(
    (registry?.nodeHostCommands ?? [])
      .map((entry) => entry.command.onDisconnect)
      .filter((callback): callback is () => Promise<void> | void => callback !== undefined),
  );
  await withPluginRuntimeRegistryScope(registry, async () => {
    const results = await Promise.allSettled(
      [...callbacks].map(async (callback) => await callback()),
    );
    const failures = results.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    );
    if (failures.length === 1) {
      const failure = failures[0];
      throw failure instanceof Error
        ? failure
        : new Error("node-host plugin disconnect cleanup failed", { cause: failure });
    }
    if (failures.length > 1) {
      throw new AggregateError(failures, "node-host plugin disconnect cleanup failed");
    }
  });
}

export function hasRegisteredNodeHostCommandActiveWork(): boolean {
  const registry = resolveNodeHostPluginRegistry();
  return withPluginRuntimeRegistryScope(registry, () => {
    for (const entry of registry?.nodeHostCommands ?? []) {
      try {
        if (entry.command.hasActiveWork?.() !== false) {
          if (!entry.command.hasActiveWork) {
            logDebug(
              `node-host: ${entry.pluginId}/${entry.command.command} has no idle hook; auto-update deferred`,
            );
          }
          return true;
        }
      } catch (error) {
        logDebug(`node-host: plugin work state unavailable: ${String(error)}`);
        return true;
      }
    }
    return false;
  });
}

function buildNodePluginToolDescriptor(
  entry: PluginNodeHostCommandRegistration,
): NodePluginToolDescriptor | null {
  const agentTool = entry.command.agentTool;
  if (!agentTool) {
    return null;
  }
  const name = normalizeOptionalString(agentTool.name) ?? "";
  const description = normalizeOptionalString(agentTool.description) ?? "";
  if (!/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(name) || !description) {
    return null;
  }
  const mcpServer = normalizeOptionalString(agentTool.mcp?.server) ?? "";
  const mcpTool = normalizeOptionalString(agentTool.mcp?.tool) ?? "";
  return {
    pluginId: entry.pluginId,
    name,
    description,
    parameters: normalizeRecord(agentTool.parameters) ?? {
      type: "object",
      properties: {},
      additionalProperties: true,
    },
    command: entry.command.command,
    ...(mcpServer && mcpTool ? { mcp: { server: mcpServer, tool: mcpTool } } : {}),
  };
}

export async function invokeRegisteredNodeHostCommand(
  command: string,
  paramsJSON?: string | null,
  io?: OpenClawPluginNodeHostCommandIo,
  context?: OpenClawPluginNodeHostCommandContext,
): Promise<string | null> {
  const registry = resolveNodeHostPluginRegistry();
  const match = (registry?.nodeHostCommands ?? []).find(
    (entry) => entry.command.command === command,
  );
  if (!match) {
    return null;
  }
  let active = true;
  const registeredCommand = match.command;
  const pluginRecord = registry?.plugins.find((record) => record.id === match.pluginId);
  const assertActive = () => {
    if (
      !active ||
      match.command !== registeredCommand ||
      io?.signal.aborted ||
      context?.signal?.aborted ||
      resolveNodeHostPluginRegistry() !== registry ||
      !registry?.nodeHostCommands.includes(match) ||
      !pluginRecord ||
      !registry.plugins.includes(pluginRecord) ||
      !pluginRecord.enabled ||
      pluginRecord.status !== "loaded"
    ) {
      throw new Error("node plugin invocation authority is closed");
    }
  };
  try {
    const readCurrent = context
      ? await prepareExecApprovalsCurrentRead(captureOpenClawStateWorkerContext()).catch(
          (error: unknown) => () => {
            throw error;
          },
        )
      : undefined;
    const invokeContext =
      context && readCurrent
        ? {
            ...context,
            prepareExecAuthorization: (source: "human-approved" | "session-full") => {
              assertActive();
              const agentId = parseAgentSessionKey(context.sessionKey)?.agentId;
              const resolvePolicy = () =>
                resolveNodeExecConfigPolicy({ cfg: getRuntimeConfig(), agentId });
              const policy = resolvePolicy();
              const approvals = readCurrent();
              const policySnapshot = createExecApprovalPolicySnapshot({
                file: approvals,
                agentId,
              });
              const assertCurrent = () => {
                const current = resolvePolicy();
                if (
                  current.security === "deny" ||
                  current.security !== policy.security ||
                  current.ask !== policy.ask ||
                  current.autoReview !== policy.autoReview ||
                  (source === "session-full" &&
                    (current.security !== "full" || current.ask !== "off"))
                ) {
                  throw new Error(
                    "SYSTEM_RUN_DENIED: node-local exec policy does not authorize this launch",
                  );
                }
                assertCurrentUsageAuthorization({
                  file: readCurrent(),
                  agentId,
                  command,
                  matchKeys: new Set(),
                  authorization: {
                    source: source === "human-approved" ? "explicit-approval" : "current-policy",
                    security: current.security,
                    ask: current.ask,
                    allowlistSatisfied: false,
                    policySnapshot,
                  },
                });
                assertActive();
              };
              assertCurrent();
              return assertCurrent;
            },
          }
        : undefined;
    return await withPluginRuntimeRegistryScope(registry, async () => {
      if (context) {
        assertActive();
      }
      if (match.command.duplex === true || match.command.duplex === "optional") {
        if (match.command.duplex === true && !io) {
          throw new Error(`node command requires duplex transport: ${command}`);
        }
        return invokeContext
          ? await match.command.handle(paramsJSON, io, invokeContext)
          : await match.command.handle(paramsJSON, io);
      }
      return invokeContext
        ? await match.command.handle(paramsJSON, undefined, invokeContext)
        : await match.command.handle(paramsJSON);
    });
  } finally {
    active = false;
  }
}

export function isRegisteredNodeHostCommandDuplex(command: string): boolean {
  const registry = resolveNodeHostPluginRegistry();
  const duplex = (registry?.nodeHostCommands ?? []).find(
    (entry) => entry.command.command === command,
  )?.command.duplex;
  return duplex === true || duplex === "optional";
}

function resetNodeHostPluginRegistry(): void {
  nodeHostPluginRegistry = undefined;
}

if (process.env.VITEST || process.env.NODE_ENV === "test") {
  (globalThis as Record<PropertyKey, unknown>)[Symbol.for("openclaw.nodeHostPluginTestApi")] = {
    resetNodeHostPluginRegistry,
  };
}

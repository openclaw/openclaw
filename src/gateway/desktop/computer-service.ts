import { randomUUID } from "node:crypto";
import { Value } from "typebox/value";
import type { ComputerInvokeParams } from "../../../packages/gateway-protocol/src/schema/computer.js";
import { ComputerTakeControlParamsSchema } from "../../agents/tools/computer-tool-control.js";
import { isComputerObservationAction } from "../../agents/tools/computer-tool-shared.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { AgentRunDelegatedAuthority } from "../../infra/agent-run-authority.types.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  parseComputerDesktopSnapshot,
  type ComputerDesktopSession,
} from "../../plugins/computer-desktop.js";
import {
  parseComputerActResult,
  parseComputerUseCapabilityDescriptor,
  type ComputerUseCapabilityDescriptor,
} from "../../plugins/computer-use-contract.js";
import type {
  PluginNodeHostCommandRegistration,
  PluginRegistry,
} from "../../plugins/registry-types.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { parseNodeWorkerComputerInput } from "../../worker/node-computer-protocol.js";
import { computerRunOwner } from "./computer-owner.js";
import { startComputerHostProcess, type ComputerHostProcess } from "./computer-process.js";
import {
  ComputerHostFinalizationError,
  type ComputerHostExecutionClose,
} from "./computer-protocol.js";
import type { HostDesktopService } from "./host-source.js";
import type { DesktopComputerLease } from "./managed-linux.js";

const log = createSubsystemLogger("gateway/computer");

export type GatewayComputerStatus = {
  configured: boolean;
  available: boolean;
  computerUse?: ComputerUseCapabilityDescriptor;
  error?: string;
};
type ComputerInvokeRequest = ComputerInvokeParams & {
  owner: string;
  signal?: AbortSignal;
  ownerSignal?: AbortSignal;
  assertCurrent(): void;
};
export type GatewayComputerService = ReturnType<typeof createGatewayComputerService>;

type HostRuntime = {
  provider: PluginNodeHostCommandRegistration;
  desktopTarget: "native" | "managed";
  prepared: Promise<ComputerUseCapabilityDescriptor>;
  computerUse?: ComputerUseCapabilityDescriptor;
  process?: ComputerHostProcess;
  desktop?: DesktopComputerLease;
  closed: boolean;
  desktopConsumers: number;
  closing?: Promise<void>;
  idleTimer?: ReturnType<typeof setTimeout>;
  execution?: {
    owner: string;
    logicalId: string;
    physicalId: string;
    requests: Map<string, { input: string; result: Promise<unknown> }>;
    settled: Set<string>;
    releaseOwner: () => void;
  };
};

/** Owns the Gateway transport, while registered providers retain native action semantics. */
export function createGatewayComputerService(options: {
  getConfig(): OpenClawConfig;
  getPluginRegistry(): PluginRegistry;
  hostDesktopService?: HostDesktopService;
}) {
  let current: HostRuntime | undefined;
  let stopped = false;
  let paused = false;
  let declaration:
    | {
        command: PluginNodeHostCommandRegistration["command"];
        config: OpenClawConfig;
        computerUse: ComputerUseCapabilityDescriptor;
      }
    | undefined;

  const configuredProvider = () => {
    const config = options.getConfig();
    const registry = options.getPluginRegistry();
    return registry.nodeHostCommands.find((entry) => {
      const plugin = registry.plugins.find((candidate) => candidate.id === entry.pluginId);
      return (
        entry.command.command === "computer.act" &&
        entry.command.computerUse !== undefined &&
        plugin?.enabled === true &&
        plugin.status === "loaded" &&
        config.plugins?.enabled !== false &&
        // Loading a node provider's default policy does not enable Gateway control.
        config.plugins?.entries?.[entry.pluginId]?.enabled === true
      );
    });
  };
  const configuredDesktopTarget = (): HostRuntime["desktopTarget"] => {
    const desktop = options.getConfig().desktop?.host;
    return desktop?.enabled && desktop.managed && desktop.port === undefined ? "managed" : "native";
  };
  const assertRuntime = (runtime: HostRuntime) => {
    if (
      stopped ||
      paused ||
      runtime.closed ||
      current !== runtime ||
      configuredProvider()?.command !== runtime.provider.command ||
      runtime.desktopTarget !== configuredDesktopTarget() ||
      runtime.desktop?.isCurrent() === false ||
      runtime.process?.isCurrent() === false
    ) {
      throw new Error("COMPUTER_DRIVER_UNAVAILABLE: Gateway computer generation is closed");
    }
  };
  const retire = (runtime: HostRuntime, execution?: ComputerHostExecutionClose): Promise<void> => {
    if (runtime.closing) {
      return runtime.closing;
    }
    runtime.closed = true;
    clearTimeout(runtime.idleTimer);
    runtime.closing = (async () => {
      let finalizationFailure: ComputerHostFinalizationError | undefined;
      try {
        await runtime.process?.close(execution);
      } catch (error) {
        if (!(error instanceof ComputerHostFinalizationError)) {
          throw error;
        }
        finalizationFailure = error;
      }
      runtime.desktop?.release();
      runtime.execution?.releaseOwner();
      if (current === runtime) {
        current = undefined;
      }
      if (finalizationFailure) {
        throw finalizationFailure;
      }
    })();
    void runtime.closing.catch(() => {
      runtime.closing = undefined;
    });
    return runtime.closing;
  };
  const retireForShutdown = async (runtime: HostRuntime) => {
    try {
      await retire(runtime);
    } catch (error) {
      if (!(error instanceof ComputerHostFinalizationError)) {
        throw error;
      }
      // Physical cleanup is proven; report lost finalization without blocking
      // the desktop or Gateway shutdown behind a process that has already exited.
      log.warn(error.message);
    }
  };
  const retireInBackground = (runtime: HostRuntime) => {
    void retireForShutdown(runtime).catch(() => {
      log.warn("Computer cleanup failed; retaining its desktop owner for recovery");
    });
  };
  const scheduleIdle = (runtime: HostRuntime) => {
    clearTimeout(runtime.idleTimer);
    if (runtime.closed || runtime.execution?.requests.size || runtime.desktopConsumers > 0) {
      return;
    }
    // Match the provider's five-minute idle execution lifetime. Discovery alone
    // retains the desktop only for the ordinary observer linger period.
    runtime.idleTimer = setTimeout(
      () => retireInBackground(runtime),
      runtime.execution ? 300_000 : 60_000,
    ).unref();
  };
  const assertAvailable = () => {
    if (stopped || paused) {
      throw new Error(
        stopped ? "Gateway computer service is stopped" : "Gateway computer provider is reloading",
      );
    }
  };
  const prepare = async (): Promise<HostRuntime | undefined> => {
    assertAvailable();
    const provider = configuredProvider();
    if (current) {
      if (
        current.provider.command === provider?.command &&
        current.desktopTarget === configuredDesktopTarget() &&
        !current.closed &&
        current.desktop?.isCurrent() !== false &&
        current.process?.isCurrent() !== false
      ) {
        const existing = current;
        await existing.prepared;
        assertRuntime(existing);
        return existing;
      }
      await retire(current);
      return await prepare();
    }
    if (!provider) {
      return undefined;
    }
    const prepared = createDeferredCore<ComputerUseCapabilityDescriptor>();
    const runtime: HostRuntime = {
      provider,
      desktopTarget: configuredDesktopTarget(),
      closed: false,
      desktopConsumers: 0,
      prepared: prepared.promise,
    };
    current = runtime;
    const preparation = (async () => {
      let env = process.env;
      if (runtime.desktopTarget === "managed") {
        if (!options.hostDesktopService) {
          throw new Error("Managed Gateway desktop is unavailable");
        }
        runtime.desktop = await options.hostDesktopService.acquireComputer({
          onStop: () => retireForShutdown(runtime),
        });
        env = runtime.desktop.env;
      }
      assertRuntime(runtime);
      runtime.process = startComputerHostProcess({
        env,
        pluginIds: [provider.pluginId],
        assertCurrent: () => assertRuntime(runtime),
      });
      const computerUse = await runtime.process.ready;
      assertRuntime(runtime);
      runtime.computerUse = computerUse;
      return computerUse;
    })();
    void preparation.then(prepared.resolve, prepared.reject);
    try {
      await runtime.prepared;
      scheduleIdle(runtime);
      return runtime;
    } catch (error) {
      await retire(runtime);
      runtime.desktop?.release();
      throw error;
    }
  };

  return {
    async openDesktop(request: {
      signal: AbortSignal;
      assertCurrent(): void;
    }): Promise<ComputerDesktopSession> {
      request.assertCurrent();
      request.signal.throwIfAborted();
      const runtime = await prepare();
      if (!runtime?.process || runtime.desktopTarget !== "native") {
        throw new Error(
          "COMPUTER_DRIVER_UNAVAILABLE: native Gateway desktop provider is unavailable",
        );
      }
      const child = runtime.process;
      const desktopId = randomUUID();
      let closed = false;
      const assertCurrent = () => {
        request.assertCurrent();
        request.signal.throwIfAborted();
        assertRuntime(runtime);
        if (closed) {
          throw new Error("Gateway desktop consumer closed");
        }
      };
      assertCurrent();
      runtime.desktopConsumers++;
      clearTimeout(runtime.idleTimer);
      try {
        await child.invoke({
          command: "desktop.open",
          params: { desktopId },
          signal: request.signal,
          assertCurrent,
        });
      } catch (error) {
        if (!runtime.closed && child.isCurrent()) {
          await child
            .invoke({
              command: "desktop.close",
              params: { desktopId, reason: "open-cancelled" },
              assertCurrent: () => assertRuntime(runtime),
            })
            .catch(() => {
              log.warn(
                "Gateway desktop open cleanup failed; helper shutdown retains cleanup ownership",
              );
            });
        }
        runtime.desktopConsumers--;
        scheduleIdle(runtime);
        throw error;
      }
      return {
        snapshot: async (signal) => {
          assertCurrent();
          const result = await child.invoke({
            command: "desktop.snapshot",
            params: { desktopId },
            signal,
            assertCurrent,
          });
          assertCurrent();
          return parseComputerDesktopSnapshot(result);
        },
        act: async (params, signal) => {
          assertCurrent();
          const result = await child.invoke({
            command: "desktop.act",
            params: { desktopId, params },
            signal,
            assertCurrent,
          });
          assertCurrent();
          return parseComputerActResult(result);
        },
        close: async (reason) => {
          if (closed) {
            return;
          }
          closed = true;
          try {
            if (!runtime.closed && child.isCurrent()) {
              await child.invoke({
                command: "desktop.close",
                params: { desktopId, reason: reason.slice(0, 64) },
                assertCurrent: () => assertRuntime(runtime),
              });
            }
          } finally {
            runtime.desktopConsumers--;
            scheduleIdle(runtime);
          }
        },
      };
    },
    async reconcileRuntimePolicy() {
      const runtime = current;
      if (runtime && runtime.desktopTarget !== configuredDesktopTarget()) {
        await retireForShutdown(runtime);
      }
    },
    preparePluginReload(
      this: void,
      { changedPluginIds }: { changedPluginIds: ReadonlySet<string> },
    ) {
      const provider = current?.provider ?? configuredProvider();
      const affected = provider !== undefined && changedPluginIds.has(provider.pluginId);
      if (affected) {
        // Fence discovery and input before the reload owner starts asynchronous draining.
        paused = true;
      }
      return {
        drain: async () => {
          if (affected && current) {
            await retireForShutdown(current);
          }
        },
        resume: () => {
          if (affected) {
            paused = false;
          }
        },
      };
    },
    async status({ probe = true }: { probe?: boolean } = {}): Promise<GatewayComputerStatus> {
      const result: GatewayComputerStatus = { configured: false, available: false };
      try {
        assertAvailable();
        const runtime = probe ? await prepare() : current;
        if (runtime) {
          assertRuntime(runtime);
          if (runtime.computerUse) {
            return { configured: true, available: true, computerUse: runtime.computerUse };
          }
        }
      } catch (error) {
        result.error = error instanceof Error ? error.message : String(error);
      }
      const provider = configuredProvider();
      result.configured = provider !== undefined;
      try {
        if (provider) {
          const config = options.getConfig();
          // Declarations describe the action surface, not a prepared native generation.
          // Plugin reload/config publication replaces their owning command/config identity.
          if (declaration?.command !== provider.command || declaration.config !== config) {
            declaration = {
              command: provider.command,
              config,
              computerUse: parseComputerUseCapabilityDescriptor(
                provider.command.computerUse!({ config, env: process.env }),
              ),
            };
          }
          result.computerUse = declaration.computerUse;
        } else {
          declaration = undefined;
        }
      } catch (error) {
        result.error ??= error instanceof Error ? error.message : String(error);
      }
      return result;
    },
    async invoke(request: ComputerInvokeRequest): Promise<unknown> {
      const isClose =
        request.command === "computer.act" && request.params.action === "__close_execution";
      const isTakeControl =
        request.command === "computer.act" && request.params.action === "__take_control";
      if (isTakeControl && !Value.Check(ComputerTakeControlParamsSchema, request.params)) {
        throw new Error("Invalid computer takeover request");
      }
      const input = parseNodeWorkerComputerInput(
        JSON.stringify(
          isClose
            ? {
                operation: "close",
                executionId: request.params.executionId,
                reason: request.params.reason ?? "completion",
              }
            : {
                operation:
                  request.command === "screen.snapshot" || isTakeControl ? "snapshot" : "act",
                providerGeneration: request.generation,
                params: isTakeControl
                  ? { executionId: request.params.executionId }
                  : request.params,
              },
        ),
      );
      if (input.operation === "capabilities") {
        throw new Error("Invalid computer invocation");
      }
      const runtime = current;
      // An invocation can use only the generation returned by discovery. It never
      // starts a replacement desktop for a possibly completed input operation.
      if (!runtime) {
        if (isClose) {
          return { ok: true };
        }
        throw new Error("COMPUTER_STALE_OBSERVATION: refresh the Gateway computer before acting");
      }
      const computerUse = await runtime.prepared;
      const child = runtime.process;
      if (!child) {
        throw new Error("COMPUTER_STALE_OBSERVATION: Gateway computer is unavailable");
      }
      if (request.generation !== computerUse.provider.generation) {
        if (isClose) {
          return { ok: true };
        }
        throw new Error("COMPUTER_STALE_OBSERVATION: Gateway computer generation changed");
      }
      const logicalId = input.operation === "close" ? input.executionId : input.params.executionId;
      const existing = runtime.execution;
      if (existing && (existing.owner !== request.owner || existing.logicalId !== logicalId)) {
        throw new Error("COMPUTER_HOST_BUSY: another execution owns the Gateway computer");
      }
      if (input.operation === "close") {
        if (!existing) {
          return { ok: true };
        }
        await retire(runtime, { executionId: existing.physicalId, reason: input.reason });
        return { ok: true };
      }
      if (
        runtime.closed ||
        runtime.desktopTarget !== configuredDesktopTarget() ||
        !child.isCurrent() ||
        runtime.desktop?.isCurrent() === false
      ) {
        throw new Error("COMPUTER_STALE_OBSERVATION: refresh the Gateway computer before acting");
      }
      assertRuntime(runtime);
      request.assertCurrent();
      request.signal?.throwIfAborted();
      request.ownerSignal?.throwIfAborted();
      if (isTakeControl) {
        if (!options.hostDesktopService) {
          throw new Error("Gateway host desktop takeover is unavailable");
        }
        options.hostDesktopService.assertAvailable();
        options.hostDesktopService.takeControl(
          JSON.stringify([request.owner, logicalId, request.idempotencyKey]),
        );
        return { ok: true };
      }
      const isInput =
        input.operation === "act" &&
        !isComputerObservationAction(
          input.params.action,
          input.params.action === "browser_dialog" ? input.params.dialogAction : undefined,
        );
      if (isInput) {
        options.hostDesktopService?.assertComputerInputAllowed();
      }
      const onOwnerClosed = () => retireInBackground(runtime);
      const execution = (runtime.execution ??= {
        owner: request.owner,
        logicalId,
        physicalId: randomUUID(),
        requests: new Map(),
        settled: new Set(),
        releaseOwner: () => request.ownerSignal?.removeEventListener("abort", onOwnerClosed),
      });
      if (!existing) {
        request.ownerSignal?.addEventListener("abort", onOwnerClosed, { once: true });
      }
      const signature = JSON.stringify({ command: request.command, params: request.params });
      const pending = execution.requests.get(request.idempotencyKey);
      if (pending) {
        if (pending.input !== signature) {
          throw new Error("Computer idempotency key was reused with different input");
        }
        return await pending.result;
      }
      if (execution.settled.has(request.idempotencyKey)) {
        throw new Error("Computer request already settled; observe before issuing a new action");
      }
      clearTimeout(runtime.idleTimer);
      const result = child.invoke({
        command: request.command,
        params: { ...input.params, executionId: execution.physicalId },
        signal: request.signal,
        timeoutMs: request.timeoutMs,
        assertCurrent: () => {
          assertRuntime(runtime);
          request.assertCurrent();
          if (isInput) {
            options.hostDesktopService?.assertComputerInputAllowed();
          }
        },
      });
      execution.requests.set(request.idempotencyKey, { input: signature, result });
      try {
        return await result;
      } finally {
        execution.requests.delete(request.idempotencyKey);
        execution.settled.add(request.idempotencyKey);
        scheduleIdle(runtime);
      }
    },
    async close() {
      stopped = true;
      if (current) {
        await retireForShutdown(current);
      }
    },
    revokeRunAuthority(authority: AgentRunDelegatedAuthority) {
      const runtime = current;
      if (runtime?.execution?.owner === computerRunOwner(authority)) {
        retireInBackground(runtime);
      }
    },
  };
}

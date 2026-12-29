import { randomUUID } from "node:crypto";
import { Value } from "typebox/value";
import type {
  ComputerInvokeParams,
  GatewayDesktopStatus,
} from "../../../packages/gateway-protocol/src/schema/computer.js";
import { ComputerTakeControlParamsSchema } from "../../agents/tools/computer-tool-control.js";
import { isComputerObservationAction } from "../../agents/tools/computer-tool-shared.js";
import { resolveConfigPath } from "../../config/paths.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import type { AgentRunDelegatedAuthority } from "../../infra/agent-run-authority.types.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { runAbortableTimeout } from "../../node-host/with-timeout.js";
import { enqueueKeyedTask } from "../../plugin-sdk/keyed-async-queue.js";
import {
  parseComputerUseCapabilityDescriptor,
  type ComputerUseCapabilityDescriptor,
} from "../../plugins/computer-use-contract.js";
import type {
  PluginNodeHostCommandRegistration,
  PluginRegistry,
} from "../../plugins/registry-types.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { monotonicDeadlineAfter, remainingMonotonicMs } from "../../shared/monotonic-time.js";
import { parseNodeWorkerComputerInput } from "../../worker/node-computer-protocol.js";
import type {
  AcceptedGatewaySource,
  GatewayConfigReloader,
} from "../config-reload-status.types.js";
import { computerRunOwner } from "./computer-owner.js";
import { computerInvokeTimeoutMs } from "./computer-process-timeout.js";
import { startComputerHostProcess, type ComputerHostProcess } from "./computer-process.js";
import {
  ComputerHostFinalizationError,
  type ComputerHostExecutionClose,
} from "./computer-protocol.js";
import { isBundledDesktopProvider } from "./computer-provider.js";
import { createDesktopTestFacts, readDesktopSetupStatus } from "./computer-setup-status.js";
import { resolveGatewayComputerTarget } from "./computer-target.js";
import type { HostDesktopService } from "./host-source.js";
import type { DesktopComputerLease } from "./managed-linux.js";

const log = createSubsystemLogger("gateway/computer");

export type GatewayComputerStatus = {
  configured: boolean;
  available: boolean;
  desktop?: GatewayDesktopStatus;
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
  readonly launchedCommand: PluginNodeHostCommandRegistration["command"];
  desktopTarget: ReturnType<typeof resolveGatewayComputerTarget>;
  consentCurrent?: (signal?: AbortSignal) => Promise<boolean>;
  assertLogin?: (signal?: AbortSignal) => Promise<void>;
  preparing?: { controller: AbortController; waiters: number };
  prepared: Promise<ComputerUseCapabilityDescriptor>;
  computerUse?: ComputerUseCapabilityDescriptor;
  process?: ComputerHostProcess;
  desktop?: DesktopComputerLease;
  closed: boolean;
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

export function createGatewayComputerService(options: {
  getConfig(): OpenClawConfig;
  getAcceptedSource?(): AcceptedGatewaySource | null | undefined;
  getProfile?: GatewayConfigReloader["getProfile"];
  getPluginRegistry(): PluginRegistry;
  hostDesktopService?: HostDesktopService;
}) {
  const desktopTests = createDesktopTestFacts();
  type PendingStatus = {
    source: AcceptedGatewaySource | undefined;
    path: string;
    newer?: string;
    invalidated?: boolean;
  };
  const pendingStatus = new Set<PendingStatus>();
  let current: HostRuntime | undefined;
  const admissions = new Map<string, Promise<void>>();
  const reload = Symbol("provider reload");
  let stopped = false;
  let paused = false;
  let provisioning:
    | {
        controller: AbortController;
        target: HostRuntime["desktopTarget"];
        provider: PluginNodeHostCommandRegistration;
      }
    | undefined;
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
        config.plugins?.entries?.[entry.pluginId]?.enabled === true
      );
    });
  };
  const configuredDesktopTarget = () => resolveGatewayComputerTarget(options.getConfig());
  const assertInteractive = (
    provider: PluginNodeHostCommandRegistration,
    target: HostRuntime["desktopTarget"],
  ) => {
    assertAvailable();
    if (
      configuredProvider()?.command !== provider.command ||
      configuredDesktopTarget() !== target ||
      process.env.OPENCLAW_CUA_DRIVER_ENDPOINT ||
      !isBundledDesktopProvider(
        options.getPluginRegistry().plugins.find((plugin) => plugin.id === provider.pluginId),
      )
    ) {
      throw new Error("The selected desktop requires the bundled local computer provider.");
    }
  };
  let recoveryCommand: Promise<string> | undefined;
  const desktopSetupCommand = () =>
    (recoveryCommand ??= import("../../daemon/durable-service-entrypoint.js").then(
      ({ formatUserCliCommand }) => formatUserCliCommand("configure --section desktop"),
    ));
  const requireConsent = async (
    consentCurrent?: HostRuntime["consentCurrent"],
    signal?: AbortSignal,
  ) => {
    const approved =
      consentCurrent &&
      (await racePromiseWithAbortSignal(
        () => consentCurrent(signal),
        signal,
        (aborted) => aborted.reason,
      ));
    if (!approved) {
      throw new Error(
        `Run ${await desktopSetupCommand()} on this Gateway computer to confirm access.`,
      );
    }
  };
  const verifyInteractive = async (
    provider: PluginNodeHostCommandRegistration,
    target: HostRuntime["desktopTarget"],
    signal?: AbortSignal,
  ) => {
    assertInteractive(provider, target);
    const { captureComputerConsent } = await import("./computer-consent.js");
    signal?.throwIfAborted();
    const consentCurrent = await captureComputerConsent(target.slice("interactive:".length));
    await requireConsent(consentCurrent, signal);
    signal?.throwIfAborted();
    assertInteractive(provider, target);
    return consentCurrent;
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
    runtime.preparing?.controller.abort();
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
      log.warn(error.message);
    }
  };
  const checkRuntimeAccess = async (runtime: HostRuntime, probe: boolean, signal?: AbortSignal) => {
    try {
      await requireConsent(runtime.consentCurrent, signal);
      if (probe && runtime.assertLogin) {
        signal?.throwIfAborted();
        await runtime.assertLogin(signal);
      }
    } catch (error) {
      if (signal?.aborted && error === signal.reason) {
        throw error;
      }
      if (probe) {
        await racePromiseWithAbortSignal(retireForShutdown(runtime), signal);
      } else {
        retireInBackground(runtime);
      }
      throw error;
    }
  };
  const retireInBackground = (runtime: HostRuntime) => {
    void retireForShutdown(runtime).catch(() => {
      log.warn("Computer cleanup failed; retaining its desktop owner for recovery");
    });
  };
  const scheduleIdle = (runtime: HostRuntime) => {
    clearTimeout(runtime.idleTimer);
    if (runtime.closed || runtime.execution?.requests.size) {
      return;
    }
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
  const waitForPreparation = async (runtime: HostRuntime, signal?: AbortSignal) => {
    const pending = runtime.preparing;
    if (pending) {
      pending.waiters++;
    }
    try {
      await racePromiseWithAbortSignal(runtime.prepared, signal, (aborted) => aborted.reason);
      assertRuntime(runtime);
      return runtime;
    } finally {
      if (
        pending &&
        --pending.waiters === 0 &&
        signal?.aborted &&
        !runtime.computerUse &&
        !runtime.closed
      ) {
        retireInBackground(runtime);
      }
    }
  };
  const prepare = async (signal?: AbortSignal): Promise<HostRuntime | undefined> => {
    signal?.throwIfAborted();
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
        return waitForPreparation(current, signal);
      }
      await racePromiseWithAbortSignal(retire(current), signal);
      return await prepare(signal);
    }
    if (!provider || configuredDesktopTarget() === "off") {
      return undefined;
    }
    const prepared = createDeferredCore<ComputerUseCapabilityDescriptor>();
    const runtime: HostRuntime = {
      provider,
      launchedCommand: provider.command,
      desktopTarget: configuredDesktopTarget(),
      closed: false,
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
      const interactive = runtime.desktopTarget.startsWith("interactive:");
      if (interactive) {
        runtime.preparing = { controller: new AbortController(), waiters: 0 };
        runtime.consentCurrent = await verifyInteractive(
          provider,
          runtime.desktopTarget,
          runtime.preparing.controller.signal,
        );
      }
      assertRuntime(runtime);
      runtime.process = startComputerHostProcess({
        env,
        pluginIds: [provider.pluginId],
        native: interactive,
        onLoginBound: (check) => {
          runtime.assertLogin = check;
        },
        assertCurrent: () => assertRuntime(runtime),
      });
      const computerUse = await runtime.process.ready;
      assertRuntime(runtime);
      runtime.preparing = undefined;
      runtime.computerUse = computerUse;
      scheduleIdle(runtime);
      return computerUse;
    })();
    void preparation
      .catch(async (error: unknown) => {
        await retire(runtime);
        runtime.desktop?.release();
        throw error;
      })
      .then(prepared.resolve, prepared.reject);
    return waitForPreparation(runtime, signal);
  };

  return {
    desktopTests,
    invalidateDesktopApproval(path: string) {
      for (const pending of pendingStatus) {
        if (pending.path === path) {
          pending.invalidated = true;
        }
      }
    },
    async provisionDesktop(signal: AbortSignal) {
      const target = configuredDesktopTarget();
      const provider = configuredProvider();
      if (
        process.platform !== "darwin" ||
        !target.startsWith("interactive:") ||
        provisioning ||
        stopped
      ) {
        return;
      }
      if (paused) {
        return "retry" as const;
      }
      if (!provider) {
        return;
      }
      const controller = new AbortController();
      provisioning = { controller, target, provider };
      const lifetime = AbortSignal.any([controller.signal, signal]);
      const assertCurrent = () => {
        lifetime.throwIfAborted();
        assertInteractive(provider, target);
      };
      try {
        const consentCurrent = await verifyInteractive(provider, target, lifetime);
        const { provisionMacGatewayDesktop } = await import("./mac-gateway-desktop.js");
        assertCurrent();
        return await provisionMacGatewayDesktop({
          setupConfirmed: true,
          requireConsent: () => requireConsent(consentCurrent, lifetime),
          signal: lifetime,
          assertCurrent,
        });
      } catch (error) {
        if (
          lifetime.reason === reload &&
          !stopped &&
          !signal.aborted &&
          configuredDesktopTarget() === target
        ) {
          return "retry" as const;
        }
        throw error;
      } finally {
        provisioning = undefined;
      }
    },
    async reconcileRuntimePolicy() {
      const source = options.getAcceptedSource?.();
      if (source !== null) {
        desktopTests.reconcile(source?.config ?? options.getConfig());
      }
      if (
        provisioning &&
        (provisioning.target !== configuredDesktopTarget() ||
          provisioning.provider.command !== configuredProvider()?.command)
      ) {
        provisioning.controller.abort();
      }
      const runtime = current;
      if (
        runtime &&
        (runtime.desktopTarget !== configuredDesktopTarget() ||
          configuredProvider()?.command !== runtime.provider.command)
      ) {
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
        paused = true;
        provisioning?.controller.abort(reload);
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
    async status({
      probe = true,
      signal,
      includeDesktop,
    }: {
      probe?: boolean;
      signal?: AbortSignal;
      includeDesktop?: boolean;
    } = {}): Promise<GatewayComputerStatus> {
      if (includeDesktop) {
        if (probe) {
          throw new Error("Desktop details require passive status");
        }
        signal?.throwIfAborted();
        const config = options.getConfig();
        const source = options.getAcceptedSource?.();
        if (source === null) {
          throw new Error("Gateway desktop settings changed. Refresh status.");
        }
        const path = resolveConfigPath();
        if (source && source.path !== path) {
          throw new Error("Gateway desktop profile changed. Refresh status.");
        }
        const runtime = current;
        const command = configuredProvider()?.command;
        const ready = Boolean(
          runtime?.computerUse &&
          !runtime.closed &&
          !runtime.assertLogin &&
          runtime.process?.isCurrent() &&
          runtime.desktopTarget === resolveGatewayComputerTarget(config) &&
          runtime.launchedCommand === command &&
          !paused &&
          !stopped,
        );
        const profile = source && options.getProfile?.();
        const pending: PendingStatus = { source, path };
        pendingStatus.add(pending);
        let binding: string | undefined;
        let verifyCleanup: (() => Promise<boolean>) | undefined;
        try {
          const desktop = await readDesktopSetupStatus(
            source?.config ?? config,
            config,
            path,
            desktopTests,
            ready,
            signal,
            command !== undefined,
            options.getProfile
              ? {
                  target: profile?.target,
                  signal,
                  observe: (value, verify) => {
                    binding = value;
                    verifyCleanup = verify;
                  },
                }
              : undefined,
          );
          signal?.throwIfAborted();
          const cleanupCurrent = !verifyCleanup || (await verifyCleanup());
          signal?.throwIfAborted();
          const observation = JSON.stringify([
            binding,
            desktop.approval,
            desktop.actions.includes("off"),
          ]);
          if (
            config !== options.getConfig() ||
            command !== configuredProvider()?.command ||
            path !== resolveConfigPath() ||
            source !== options.getAcceptedSource?.() ||
            !cleanupCurrent ||
            pending.invalidated ||
            (profile && profile !== options.getProfile?.()) ||
            (pending.newer !== undefined && pending.newer !== observation)
          ) {
            throw new Error("Gateway desktop settings changed. Refresh status.");
          }
          for (const earlier of pendingStatus) {
            if (earlier === pending) {
              break;
            }
            if (earlier.source === source && earlier.path === path) {
              earlier.newer = observation;
            }
          }
          if (
            runtime !== current ||
            runtime?.closed ||
            paused ||
            stopped ||
            runtime?.process?.isCurrent() === false
          ) {
            desktop.availability = "unknown";
          }
          return {
            configured:
              command !== undefined || (source?.config ?? config).desktop?.computer !== undefined,
            available: desktop.availability === "available",
            desktop,
          };
        } finally {
          pendingStatus.delete(pending);
        }
      }
      const result: GatewayComputerStatus = { configured: false, available: false };
      try {
        assertAvailable();
        signal?.throwIfAborted();
        const runtime = probe ? await prepare(signal) : current;
        if (runtime) {
          if (runtime.consentCurrent && runtime.computerUse) {
            await checkRuntimeAccess(runtime, probe, signal);
            signal?.throwIfAborted();
          }
          assertRuntime(runtime);
          if (runtime.computerUse && (probe || !runtime.assertLogin)) {
            return { configured: true, available: true, computerUse: runtime.computerUse };
          }
        }
      } catch (error) {
        signal?.throwIfAborted();
        result.error = error instanceof Error ? error.message : String(error);
      }
      const provider = configuredProvider();
      if (configuredDesktopTarget() === "off") {
        return {
          configured: true,
          available: false,
          error: `Gateway desktop control is off. Run ${await desktopSetupCommand()} on the Gateway computer to enable it.`,
        };
      }
      result.configured =
        provider !== undefined || options.getConfig().desktop?.computer !== undefined;
      try {
        if (provider) {
          const config = options.getConfig();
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
      const isInput =
        input.operation === "act" &&
        !isComputerObservationAction(
          input.params.action,
          input.params.action === "browser_dialog" ? input.params.dialogAction : undefined,
        );
      const assertCurrent = () => {
        assertRuntime(runtime);
        request.assertCurrent();
        request.signal?.throwIfAborted();
        request.ownerSignal?.throwIfAborted();
        if (isInput) {
          options.hostDesktopService?.assertComputerInputAllowed();
        }
      };
      assertCurrent();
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
      let dispatched = false;
      const dispatch = async (timeoutMs?: number) => {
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
        dispatched = true;
        return child.invoke({
          command: request.command,
          params: { ...input.params, executionId: execution.physicalId },
          signal: request.signal,
          timeoutMs,
          assertCurrent,
        });
      };
      const timeoutMs = computerInvokeTimeoutMs(request.timeoutMs);
      const admit = (timeoutSignal?: AbortSignal) => {
        const deadline = monotonicDeadlineAfter(timeoutMs);
        const remainingBudget = () => {
          timeoutSignal?.throwIfAborted();
          const remaining = Math.ceil(remainingMonotonicMs(deadline));
          if (remaining <= 0) {
            throw new Error("Gateway computer invocation timed out");
          }
          return remaining;
        };
        return enqueueKeyedTask({
          tails: admissions,
          key: execution.physicalId,
          signal: request.signal,
          task: async () => {
            remainingBudget();
            assertCurrent();
            const signal =
              request.signal && timeoutSignal
                ? AbortSignal.any([request.signal, timeoutSignal])
                : (request.signal ?? timeoutSignal);
            await checkRuntimeAccess(runtime, true, signal);
            assertCurrent();
            return { response: dispatch(remainingBudget()) };
          },
        });
      };
      const result = runtime.consentCurrent
        ? runAbortableTimeout(admit, timeoutMs, "Gateway computer invocation").then(
            ({ response }) => response,
          )
        : dispatch(timeoutMs);
      execution.requests.set(request.idempotencyKey, { input: signature, result });
      try {
        return await result;
      } finally {
        execution.requests.delete(request.idempotencyKey);
        if (dispatched) {
          execution.settled.add(request.idempotencyKey);
        } else if (!runtime.closed && !execution.requests.size && !execution.settled.size) {
          execution.releaseOwner();
          runtime.execution = undefined;
        }
        scheduleIdle(runtime);
      }
    },
    async close() {
      stopped = true;
      provisioning?.controller.abort();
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

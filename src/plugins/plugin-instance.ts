import { raceWithTimeout } from "../../packages/retry/src/index.js";
import { hasInternalDiagnosticEventInterest } from "../infra/diagnostic-event-listener-presence.js";
import { areDiagnosticsEnabledForProcess } from "../infra/diagnostic-events.js";
import {
  getActiveDiagnosticTraceContext,
  type DiagnosticTraceContext,
} from "../infra/diagnostic-trace-context.js";
import { materializeErrorStack } from "../infra/error-graph-internal.js";
import { formatErrorMessage } from "../infra/errors.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { AsyncWorkScope, trackAsyncWork } from "../shared/async-work-scope.js";
import { releasePluginCacheInstance, withPluginCache, type PluginCache } from "./plugin-cache.js";
import { capturePluginForcedRetirementObserver } from "./plugin-forced-retirement-observer.js";
import { createPluginBackgroundRunner, createResumeSignal } from "./plugin-instance-background.js";
import { createPluginInstanceBindings } from "./plugin-instance-bindings.js";
import {
  PluginInstanceDrainTimeoutError,
  PluginInstanceUnavailableError,
} from "./plugin-instance-error.js";
import {
  assertPluginInspectionAdmission,
  pluginInstanceInvocation as invocation,
} from "./plugin-instance-invocation.js";
import {
  pluginInstanceState,
  createPluginInstanceCallRefusal,
  pluginInvocationContext,
  resolvePluginInstanceOwner,
  type PluginInstanceOwner,
  type PluginInstanceCall,
  type PluginInstanceConsumerState,
  type PluginInvocationContext,
} from "./plugin-instance-scope.js";
import { waitForPluginInstanceSettlement } from "./plugin-instance-settlement.js";
import type {
  PluginInstanceCallLease,
  PluginInstanceConsumer,
  PluginInstanceDisposalResult,
  PluginInstanceDisposalCleanup as DisposalCleanup,
  PluginInstanceLifecycle,
  PluginModuleLoaderRecovery as ModuleRecovery,
  PluginRetentionSnapshot,
  PluginRetentionReason,
  PluginRetentionOwner,
  PluginWorkRelease,
} from "./plugin-instance.types.js";
import { createPluginReplacementReservation } from "./plugin-replacement-operation.js";
import { PluginReferenceDiagnostics } from "./plugin-retention-diagnostics.js";
import { mapPluginReturnPromise, resolvePluginReturnPromise } from "./plugin-return-value.js";
import { isPluginRegistryRetired, releasePluginInstanceRegistry } from "./registry-lifecycle.js";
import type { PluginRecord, PluginRegistry } from "./registry-types.js";
import { withPluginRuntimePluginScope } from "./runtime/gateway-request-scope.js";
import { runOutsidePluginRuntimeGenerationScope } from "./runtime/generation-scope.js";
import { getPluginRuntimeGenerationRegistry } from "./runtime/generation-state.js";

const { values: valueInstances } = pluginInstanceState;
export type {
  PluginReplacementOperation,
  PluginReplacementOutcome,
} from "./plugin-replacement-operation.js";
export { readPluginReplacementOperation } from "./plugin-replacement-operation.js";

const SHUTDOWN_TIMEOUT_MS = 5_000;
const log = createSubsystemLogger("plugins/cleanup");

const callTraces = new WeakMap<object, DiagnosticTraceContext>();

function blocksServiceStop(call: PluginInstanceCall): boolean {
  return !call.ownerLifetime && !call.joinedByServiceStop;
}

export class PluginInstance {
  readonly slots = new Map<string | symbol, { runtime: unknown }>();
  readonly controller = new AbortController();
  readonly lifecycle: PluginInstanceLifecycle;
  toolRegistrationComplete = false;
  controlPlaneInitialized = false;
  setupPreparationFailure?: Error;
  sourceDigest?: string;
  resolveModuleSource?: (source: string) => string | undefined;
  private moduleLoader?: (source: string) => unknown;
  private setupCache?: PluginCache;
  private captureModuleRecovery?: Parameters<PluginInstance["bindModuleLoaderRecovery"]>[0];
  private moduleSourceExists?: false | ((source: string) => boolean);
  private accepting = true;
  private readonly retainedWork = new Set<{
    canHandOver?: () => boolean;
    canYield?: () => boolean;
  }>();
  private readonly referenceDiagnostics = new PluginReferenceDiagnostics();
  private readonly calls = new Map<object, PluginInstanceCall>();
  private callsExpired = false;
  private forcedRetirement = false;
  private disposalFailures?: Set<unknown>;
  private readonly consumers = new Map<object, PluginInstanceConsumerState>();
  private readonly cleanups = new Map<() => void | Promise<void>, "plugin" | "module">();
  private readonly waiters = new Set<() => void>();
  readonly onResume = createResumeSignal();
  private readonly bindings = createPluginInstanceBindings({
    instance: this,
    enter: (token, run) => this.enter(token, run),
    invoke: (run, lease) => this.invoke(run, lease),
    lease: (options) => this.lease(options),
    hasToken: (token) => this.hasToken(token),
    isConsumerToken: (token) => this.consumers.has(token),
  });
  readonly admitFactory = this.bindings.admitFactory;
  readonly wrap = this.bindings.create(
    <T>(run: () => T) => this.run(run),
    <T>(run: () => T) => this.runConsumer(run),
  );
  private disposal?: {
    observed: Promise<PluginInstanceDisposalResult>;
    settled: Promise<PluginInstanceDisposalResult>;
  };
  private readonly replacement = createPluginReplacementReservation(this);
  readonly reserveReplacement = this.replacement.reserveReplacement;
  readonly owner?: PluginInstanceOwner;
  private readonly runtimeScope: Parameters<typeof withPluginRuntimePluginScope>[0];

  constructor(
    readonly pluginId: string,
    owner?: { record: PluginRecord; registry: PluginRegistry } | { cache: PluginCache },
  ) {
    if (owner && "record" in owner) {
      this.owner = resolvePluginInstanceOwner(owner.record, owner.registry);
      if (this.owner.instance) {
        throw new Error(`Plugin ${pluginId} already owns a runtime instance`);
      }
      this.owner.instance = this;
      pluginInstanceState.records.set(this, this.owner);
    } else {
      this.setupCache = owner?.cache;
    }
    const record = this.owner?.record;
    this.runtimeScope = Object.freeze({
      pluginId: record?.id ?? pluginId,
      pluginSource: record?.source,
      pluginOrigin: record?.origin,
      pluginTrustedOfficialInstall: record?.trustedOfficialInstall,
    });
    this.lifecycle = Object.freeze({
      signal: this.controller.signal,
      onDispose: (cleanup: () => void | Promise<void>) => this.addCleanup(cleanup, "plugin"),
      runInBackgroundContext: createPluginBackgroundRunner(
        this,
        (token) => this.calls.get(token)?.cleanup === true,
        (cleanup) => this.addCleanup(cleanup, "plugin"),
      ),
    });
  }

  private addCleanup(cleanup: () => void | Promise<void>, kind: "plugin" | "module") {
    assertPluginInspectionAdmission();
    if (
      this.controller.signal.aborted ||
      ((!this.accepting || this.owner?.revoked) && !this.activeCall())
    ) {
      throw new Error(`Plugin ${this.pluginId} is retiring`);
    }
    this.cleanups.set(cleanup, kind);
    return () => void this.cleanups.delete(cleanup);
  }

  onModuleDispose(cleanup: () => void | Promise<void>): void {
    this.addCleanup(cleanup, "module");
  }

  private hasToken(token: object): boolean {
    const call = this.calls.get(token);
    return (
      (call !== undefined &&
        (call.cleanup || (!this.forcedRetirement && (call.ownerJoined || !this.callsExpired)))) ||
      this.consumers.get(token)?.active === true
    );
  }

  private activeCall(scope = invocation.getStore()) {
    return scope?.instance === this && this.hasToken(scope.token) ? scope : undefined;
  }

  get acceptingCalls(): boolean {
    return this.accepting;
  }

  get hasActiveCall(): boolean {
    return this.activeCall() !== undefined;
  }

  get replacementPending(): boolean {
    return this.replacement.settled !== undefined;
  }

  holdsPendingReplacement(token: object): boolean {
    return this.replacementPending && this.hasToken(token);
  }

  run<T>(run: () => T): T {
    const current = this.activeCall();
    if (current) {
      return this.invoke(run, { token: current.token, release: () => undefined });
    }
    const scoped = pluginInvocationContext.getStore()?.lookup(this);
    if (scoped) {
      return scoped.run(run);
    }
    if (!this.accepting || this.owner?.revoked) {
      throw this.refuseFreshCall(this.accepting);
    }
    return this.invoke(run);
  }

  // A retained turn may finish a tool call while ordinary admission is closed.
  // Use a real call lease so nested callbacks share its lifetime, not the turn's.
  runToolCallback<T>(registry: PluginRegistry, run: (retained: boolean) => T): T {
    if (
      !this.accepting &&
      !this.owner?.revoked &&
      !this.disposing &&
      !this.controller.signal.aborted &&
      pluginInvocationContext.getStore()?.retainedInstances?.includes(this)
    ) {
      return this.hasActiveCall
        ? run(true)
        : this.invoke(() => run(true), this.lease({ registry }));
    }
    return run(false);
  }

  runInRegistry<T>(
    registry: PluginRegistry | undefined,
    run: () => T,
    options?: { joinDisposal?: boolean },
  ): T {
    const current = this.activeCall();
    if (current) {
      return this.invoke(run, { token: current.token, release: () => undefined });
    }
    if (!this.accepting || this.owner?.revoked) {
      throw this.refuseFreshCall(this.accepting);
    }
    return this.invoke(run, this.lease({ registry, joinDisposal: options?.joinDisposal }));
  }

  adopt<T>(value: T): T {
    return valueInstances.adopt(value, this);
  }

  createRegistryView(registry: PluginRegistry, invoke: <T>(run: () => T) => T): <T>(value: T) => T {
    return this.bindings.create(<T>(run: () => T) =>
      invoke(() => this.runInRegistry(registry, run)),
    );
  }

  runConsumer<T>(consume: () => T): T {
    return this.activeCall() ? this.invoke(consume) : this.run(consume);
  }

  retainOwnerWork() {
    if (!this.accepting || this.owner?.revoked) {
      throw this.refuseFreshCall(this.accepting);
    }
    return this.bindings.retainOwnerWork();
  }

  markServiceSchedulerCall(): void {
    const current = invocation.getStore();
    const call = current && this.calls.get(current.token);
    if (call?.ownerJoined) {
      call.joinedByServiceStop = true;
    }
  }

  get hasRetainedConsumers(): boolean {
    return this.consumers.size > 0;
  }

  retainWork(
    reason: PluginRetentionReason = "unknown",
    canHandOver?: () => boolean,
    canYield?: () => boolean,
  ): PluginWorkRelease {
    const token = { canHandOver, canYield };
    this.retainedWork.add(token);
    return this.referenceDiagnostics.workRelease(token, this.activeCall()?.token, reason, () => {
      if (this.retainedWork.delete(token)) {
        this.waiters.forEach((wake) => wake());
      }
    });
  }

  retentionSnapshot(
    options: { limit?: number; includeOwners?: boolean } = {},
  ): PluginRetentionSnapshot {
    return this.referenceDiagnostics.snapshot(
      this,
      this.owner?.registry,
      [this.retainedWork, this.consumers.keys(), this.calls.keys()],
      options,
    );
  }

  get retainedWorkCount(): number {
    return (
      this.retainedWork.size +
      [...this.consumers.values()].filter(({ kind }) => kind === "work").length
    );
  }

  get ordinaryCallCount(): number {
    return [...this.calls.values()].filter((call) => !call.cleanup && blocksServiceStop(call))
      .length;
  }

  get pinnedWorkCount(): number {
    const ownedByTurn = ({ context }: { context?: PluginInvocationContext }) =>
      context?.canHandOver?.() === true && context.retainedInstances?.includes(this) === true;
    return (
      [...this.retainedWork].filter(
        ({ canHandOver, canYield }) => !canHandOver?.() && !canYield?.(),
      ).length +
      [...this.consumers.values()].filter(
        (consumer) => consumer.kind === "work" && !ownedByTurn(consumer),
      ).length +
      [...this.calls.values()].filter(
        (call) => !call.cleanup && blocksServiceStop(call) && !ownedByTurn(call),
      ).length
    );
  }

  get admittedWorkCount(): number {
    return (
      this.retainedWorkCount +
      [...this.calls.values()].filter((call) => !call.cleanup && !call.ownerJoined).length
    );
  }

  waitForAdmittedWork(signal: AbortSignal): Promise<void> {
    const settled = () => this.admittedWorkCount === 0;
    return waitForPluginInstanceSettlement(this.pluginId, this.waiters, settled, signal);
  }

  hasRetainedWork({ includeConsumers = true, includeCalls = false } = {}): boolean {
    return (
      (includeCalls && this.ordinaryCallCount > 0) ||
      (includeConsumers ? this.retainedWorkCount : this.retainedWork.size) > 0
    );
  }

  waitForRetainedWork(
    signal: AbortSignal,
    options: { includeConsumers?: boolean; includeCalls?: boolean } = {},
  ): Promise<void> {
    return waitForPluginInstanceSettlement(
      this.pluginId,
      this.waiters,
      () => !this.hasRetainedWork(options),
      signal,
    );
  }

  hasIdleWork(): boolean {
    return [...this.calls.values()].some(blocksServiceStop) || this.retainedWorkCount > 0;
  }

  waitForIdle(signal: AbortSignal): Promise<void> {
    return waitForPluginInstanceSettlement(
      this.pluginId,
      this.waiters,
      () => !this.hasIdleWork(),
      signal,
    );
  }

  waitForCurrentWork(signal: AbortSignal, { beforeReservation = false } = {}): Promise<void> {
    const pending = () => [
      ...[...this.retainedWork].filter(({ canYield }) => !beforeReservation || !canYield?.()),
      ...[...this.consumers].flatMap(([token, { kind }]) => (kind === "work" ? [token] : [])),
      ...[...this.calls].flatMap(([token, call]) => (blocksServiceStop(call) ? [token] : [])),
    ];
    const admitted = new WeakSet(pending());
    const settled = () => !pending().some((token) => admitted.has(token));
    return waitForPluginInstanceSettlement(this.pluginId, this.waiters, settled, signal);
  }

  private refuseFreshCall(accepting: boolean): PluginInstanceUnavailableError {
    return createPluginInstanceCallRefusal(this.pluginId, accepting, this.replacement.settled);
  }

  retainConsumer(
    invoke?: <T>(run: () => T) => T,
    registry?: PluginRegistry,
    kind: "work" | "custody" = "work",
    diagnostics: { reason?: PluginRetentionReason; owner?: PluginRetentionOwner } = {},
  ): PluginInstanceConsumer {
    const current = this.activeCall();
    const parent = current && this.consumers.get(current.token);
    if ((!this.accepting || this.owner?.revoked) && !parent?.active) {
      const refusal = parent ? undefined : this.refuseFreshCall(this.accepting);
      throw refusal?.replacement ? refusal : new Error(`Plugin ${this.pluginId} is retiring`);
    }
    const scope = pluginInvocationContext.getStore();
    const context = scope?.retainedInstances?.includes(this) ? scope : undefined;
    const token = { active: true, registry, kind, context };
    this.consumers.set(token, token);
    const reference = this.referenceDiagnostics.record(
      token,
      current?.token,
      kind === "custody" ? "custody" : "consumer",
      diagnostics.reason ?? "consumer",
      diagnostics.owner,
    );
    let closing: Promise<void> | undefined;
    const release = () => {
      token.active = false;
      if (this.consumers.delete(token)) {
        this.waiters.forEach((wake) => wake());
      }
    };
    const run = <T>(consume: () => T): T => {
      if (!token.active) {
        throw new Error(`Plugin ${this.pluginId} consumer is closed`);
      }
      const call = () => this.invoke(consume, { token, release: () => undefined });
      return invoke ? invoke(call) : call();
    };
    return {
      run,
      wrap: this.bindings.create(run, run),
      close: (cleanup) => {
        if (!closing && this.consumers.has(token)) {
          token.active = false;
          reference.cleanupState = "pending";
          closing = new Promise<void>((resolve) => {
            resolve(
              pluginInvocationContext.exit(() =>
                this.invoke(
                  cleanup,
                  this.lease({ cleanup: true, registry: token.registry }),
                  this.disposalFailures,
                ),
              ),
            );
          }).finally(release);
        }
        return closing ?? Promise.reject(new Error(`Plugin ${this.pluginId} consumer is closed`));
      },
      release: () => {
        if (!closing) {
          release();
        }
      },
    };
  }

  runCleanup<T>(run: () => T): T {
    const current = this.activeCall();
    if (!current) {
      this.controller.signal.throwIfAborted();
    }
    return this.invoke(
      run,
      current ? { token: current.token, release: () => undefined } : this.lease({ cleanup: true }),
      this.disposalFailures,
    );
  }

  private invoke<T>(
    run: () => T,
    { token, release }: PluginInstanceCallLease = this.lease(),
    cleanupFailures?: Set<unknown>,
  ): T {
    const cleanup = this.calls.get(token)?.cleanup === true;
    const held: { registry?: PluginRegistry } = {};
    try {
      return this.enter(
        token,
        () => {
          const value = run();
          const completion = resolvePluginReturnPromise(value);
          if (completion) {
            const settled = mapPluginReturnPromise(
              completion,
              async (result) => {
                held.registry = undefined;
                await release();
                if (this.forcedRetirement && !cleanup && !this.hasToken(token)) {
                  throw new PluginInstanceUnavailableError(this.pluginId);
                }
                return result;
              },
              async (error: unknown) => {
                held.registry = undefined;
                cleanupFailures?.add(error);
                await release()?.catch(() => {});
                throw error;
              },
            );
            if (settled.host) {
              valueInstances.setHost(settled.value, this);
            } else {
              valueInstances.set(settled.value, this);
            }
            // SAFETY: Promise-like calls retain their resolved value while joining owner cleanup.
            return settled.value as T;
          }
          held.registry = undefined;
          void release();
          if (this.forcedRetirement && !cleanup && !this.hasToken(token)) {
            throw new PluginInstanceUnavailableError(this.pluginId);
          }
          return value;
        },
        held,
      );
    } catch (error) {
      held.registry = undefined;
      cleanupFailures?.add(error);
      void release();
      throw error;
    }
  }

  private enter<T>(token: object, run: () => T, held?: { registry?: PluginRegistry }): T {
    const current = invocation.getStore();
    assertPluginInspectionAdmission(current);
    if (!this.calls.get(token)?.cleanup) {
      pluginInvocationContext.getStore()?.retainInvocation?.(this);
    }
    const call =
      current?.instance === this && current.token === token ? current : { instance: this, token };
    if (!this.owner) {
      const enter = () => invocation.run(call, run);
      return this.setupCache ? withPluginCache(this.setupCache, enter) : enter();
    }
    const { record } = this.owner;
    const generation = getPluginRuntimeGenerationRegistry();
    const lease = this.calls.get(token);
    const prepared =
      lease?.registry ?? (generation?.plugins.includes(record) ? generation : undefined);
    const descendant = lease !== undefined && this.activeCall(current) !== undefined;
    const fresh =
      call !== current && !descendant && !this.consumers.has(token) && lease?.cleanup !== true;
    const redirected = fresh && prepared !== undefined && isPluginRegistryRetired(prepared);
    const registry =
      this.consumers.get(token)?.registry ??
      (prepared && !redirected ? prepared : this.owner.registry);
    if (!registry) {
      throw new PluginInstanceUnavailableError(record.id);
    }
    if (redirected && lease) {
      lease.registry = registry;
    }
    if (held) {
      held.registry = registry;
    }
    if (generation && fresh && isPluginRegistryRetired(generation)) {
      return runOutsidePluginRuntimeGenerationScope(() =>
        withPluginRuntimePluginScope(this.runtimeScope, run, registry, call),
      );
    }
    return withPluginRuntimePluginScope(this.runtimeScope, run, registry, call);
  }

  private lease(
    options: { registry?: PluginRegistry; ownerLifetime?: true } & (
      | { cleanup?: false; joinDisposal?: boolean }
      | { cleanup: true }
    ) = {},
  ): PluginInstanceCallLease {
    const current = this.activeCall();
    const parent = current && this.calls.get(current.token);
    const registry = options.registry ?? parent?.registry;
    const joinDisposal = !options.cleanup && options.joinDisposal !== false;
    if (!options.registry && current && this.consumers.has(current.token)) {
      return { token: current.token, release: () => undefined };
    }
    const token = {};
    const cleanup = options.cleanup === true || parent?.cleanup === true;
    this.referenceDiagnostics.record(
      token,
      current?.token,
      cleanup ? "cleanup" : "call",
      cleanup ? "cleanup" : "call",
    );
    this.calls.set(token, {
      registry,
      cleanup,
      ownerJoined: !cleanup && !joinDisposal,
      ownerLifetime: options.ownerLifetime,
      context: pluginInvocationContext.getStore(),
    });
    const trace =
      areDiagnosticsEnabledForProcess() &&
      hasInternalDiagnosticEventInterest("diagnostic.phase.completed", true)
        ? getActiveDiagnosticTraceContext()
        : undefined;
    if (trace) {
      callTraces.set(token, trace);
    }
    return {
      token,
      release: () => {
        this.calls.delete(token);
        this.waiters.forEach((wake) => wake());
        return joinDisposal && this.calls.size === 0 && !this.controller.signal.aborted
          ? this.disposal?.observed
          : undefined;
      },
    };
  }

  bindModuleLoader(
    load: (source: string) => unknown,
    hasSource?: (source: string) => boolean,
    resolveSource?: (source: string) => string | undefined,
  ): void {
    if (this.moduleLoader) {
      throw new Error(`Plugin ${this.pluginId} already owns its module loader`);
    }
    this.moduleLoader = load;
    this.moduleSourceExists = hasSource;
    this.resolveModuleSource = resolveSource;
  }

  loadModule(source: string): unknown {
    return this.run(() => {
      if (!this.moduleLoader) {
        throw new Error(`Plugin ${this.pluginId} has no captured module loader`);
      }
      return this.wrap(this.moduleLoader(source));
    });
  }

  hasModuleSource(source: string): boolean | undefined {
    return this.moduleSourceExists && this.moduleSourceExists(source);
  }

  bindModuleLoaderRecovery(capture: () => ModuleRecovery | Promise<ModuleRecovery>): void {
    this.captureModuleRecovery = capture;
  }

  async captureModuleLoaderRecovery(): Promise<ModuleRecovery> {
    if (this.disposing || this.owner?.revoked || this.controller.signal.aborted) {
      throw new PluginInstanceUnavailableError(this.pluginId);
    }
    return this.runCleanup(() => {
      if (!this.captureModuleRecovery) {
        throw new Error(`Plugin ${this.pluginId} has no recoverable module loader`);
      }
      return this.captureModuleRecovery();
    });
  }

  quiesce(): boolean {
    const accepting = this.accepting;
    this.accepting = false;
    return accepting;
  }

  async drain(options?: {
    includeConsumers?: boolean;
    signal?: AbortSignal;
  }): Promise<PluginInstanceDisposalResult> {
    this.quiesce();
    const ownToken = this.activeCall()?.token;
    try {
      await this.waitForCalls(
        (token) => token === ownToken || this.calls.get(token)?.ownerLifetime === true,
        options?.signal,
      );
      if (options?.includeConsumers) {
        await waitForPluginInstanceSettlement(
          this.pluginId,
          this.waiters,
          () => this.consumers.size === 0,
          options.signal ?? new AbortController().signal,
        );
      }
      return { errors: [] };
    } catch (error) {
      return { errors: [error] };
    }
  }

  private waitForCalls(ignored: (token: object) => boolean, signal?: AbortSignal): Promise<void> {
    return waitForPluginInstanceSettlement(
      this.pluginId,
      this.waiters,
      () => [...this.calls.keys()].every(ignored),
      signal ?? SHUTDOWN_TIMEOUT_MS,
    );
  }

  get disposing(): boolean {
    return this.disposal !== undefined;
  }

  resume(): void {
    if (this.accepting || this.disposal || this.controller.signal.aborted || this.owner?.revoked) {
      return;
    }
    this.accepting = true;
    this.onResume.notify();
  }

  dispose(
    beforeCleanup?: () => void | Promise<void>,
    options?: { waitForSettlement?: boolean },
  ): Promise<PluginInstanceDisposalResult> {
    if (beforeCleanup && this.disposal) {
      return Promise.reject(new Error(`Plugin ${this.pluginId} disposal already started`));
    }
    if (!this.disposal) {
      this.quiesce();
      const terminalFailures = (this.disposalFailures = new Set<unknown>());
      const work = new AsyncWorkScope(terminalFailures);
      let phase = "waiting for tasks to finish";
      const physical = pluginInvocationContext.exit(
        async (): Promise<PluginInstanceDisposalResult> => {
          const cleanupCompletion = trackAsyncWork(async (): Promise<DisposalCleanup> => {
            if (this.owner) {
              this.owner.revoked = true;
            }
            const failures: unknown[] = [];
            let hostFailure: { error: unknown } | undefined;
            const runCleanup = (cleanup: () => void | Promise<void>) =>
              work.track(() =>
                this.invoke(cleanup, this.lease({ cleanup: true }), terminalFailures),
              );
            try {
              await this.waitForCalls((token) => this.calls.get(token)?.ownerJoined === true);
            } catch (error) {
              failures.push(
                new PluginInstanceDrainTimeoutError(
                  formatErrorMessage(error),
                  this.waitForCalls(() => false, new AbortController().signal),
                  { cause: error },
                ),
              );
            }
            phase = "waiting for other parts of OpenClaw to stop using it";
            this.callsExpired = true;
            await waitForPluginInstanceSettlement(
              this.pluginId,
              this.waiters,
              () => this.consumers.size === 0,
              new AbortController().signal,
            );
            if (beforeCleanup) {
              phase = "cleaning up in the Gateway";
              try {
                await runCleanup(beforeCleanup);
              } catch (error) {
                hostFailure = { error };
              }
            }
            phase = "running the plugin’s cleanup steps";
            const deadline = performance.now() + SHUTDOWN_TIMEOUT_MS;
            this.abortDisposal(work);
            const moduleCleanups: Array<() => void | Promise<void>> = [];
            for (const [cleanup, kind] of Array.from(this.cleanups).toReversed()) {
              if (kind === "module") {
                moduleCleanups.push(cleanup);
                continue;
              }
              try {
                await raceWithTimeout(
                  runCleanup(cleanup),
                  Math.max(0, deadline - performance.now()),
                  () => {
                    throw new Error(`Plugin ${this.pluginId} cleanup did not settle`);
                  },
                );
              } catch (error) {
                failures.push(error);
              }
            }
            phase = "waiting for cleanup to finish";
            await work.drain();
            return { failures, hostFailure, moduleCleanups };
          });
          const { failures, hostFailure, moduleCleanups } = await cleanupCompletion;
          phase = "waiting for the plugin to finish its last steps";
          await this.waitForCalls(() => false, new AbortController().signal);
          phase = "unloading the plugin";
          this.moduleSourceExists &&= false;
          this.resolveModuleSource = undefined;
          for (const cleanup of moduleCleanups) {
            try {
              await this.invoke(cleanup, this.lease({ cleanup: true }));
            } catch (error) {
              failures.push(error);
              terminalFailures.add(error);
            }
          }
          this.cleanups.clear();
          this.calls.clear();
          this.waiters.forEach((wake) => wake());
          this.moduleLoader = undefined;
          this.setupCache = undefined;
          this.captureModuleRecovery = undefined;
          this.slots.clear();
          for (const failure of terminalFailures) {
            if (!failures.includes(failure)) {
              failures.push(failure);
            }
          }
          if (failures.length) {
            log.warn(
              `Plugin ${this.pluginId} cleanup failed: ${failures.map(formatErrorMessage).join("; ")}`,
            );
          }
          if (hostFailure) {
            throw hostFailure.error;
          }
          if (failures.length === 0) {
            releasePluginCacheInstance(this);
            if (this.owner) {
              releasePluginInstanceRegistry(this.owner);
            }
          }
          return { errors: failures };
        },
      );
      const settled = physical.then(() => {
        if (terminalFailures.size) {
          throw new AggregateError(terminalFailures, `Plugin ${this.pluginId} cleanup failed`);
        }
      });
      void settled.catch(() => {});
      const observeForcedRetirement = capturePluginForcedRetirementObserver();
      const observed = new Promise<PluginInstanceDisposalResult>((resolve, reject) => {
        const timer = setTimeout(() => {
          let admissionCount = 0;
          let cleanupCount = 0;
          for (const call of this.calls.values()) {
            if (call.ownerLifetime) {
              admissionCount++;
            } else if (call.cleanup) {
              cleanupCount++;
            }
          }
          const fact = {
            activeCallCount: this.calls.size - admissionCount,
            retainedConsumerCount: this.consumers.size,
          };
          this.forcedRetirement = true;
          for (const [token, call] of this.calls) {
            const trace = callTraces.get(token);
            if (trace && !call.cleanup && !call.ownerLifetime) {
              observeForcedRetirement?.(this.pluginId, trace);
            }
          }
          this.abortDisposal(work);
          const details = [
            `Running tasks: ${fact.activeCallCount - cleanupCount}`,
            admissionCount && `Permissions still open for background work: ${admissionCount}`,
            cleanupCount && `Cleanup tasks: ${cleanupCount}`,
            fact.retainedConsumerCount &&
              `Other parts of OpenClaw still using this plugin: ${fact.retainedConsumerCount}`,
          ].filter(Boolean);
          const error = new PluginInstanceDrainTimeoutError(
            `The ${this.pluginId} plugin is still stopping after ${SHUTDOWN_TIMEOUT_MS / 1000} seconds. OpenClaw is ${phase}. ${details.join(". ")}.`,
            settled,
            {},
            fact,
          );
          log.warn(error.message);
          resolve({ errors: [error, ...terminalFailures] });
        }, SHUTDOWN_TIMEOUT_MS);
        void physical.then(resolve, reject).finally(() => clearTimeout(timer));
      });
      this.disposal = { observed, settled: physical };
      void observed.catch(() => {});
    }
    return this.activeCall()
      ? Promise.resolve({ errors: [] })
      : options?.waitForSettlement
        ? this.disposal.settled
        : this.disposal.observed;
  }

  private abortDisposal(work: AsyncWorkScope): void {
    if (!this.controller.signal.aborted) {
      pluginInvocationContext.exit(() =>
        work.run(() => this.controller.abort(new Error(`Plugin ${this.pluginId} is retiring`))),
      );
      materializeErrorStack(this.controller.signal.reason);
    }
  }
}

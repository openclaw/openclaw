import { AsyncLocalStorage } from "node:async_hooks";
import { materializeErrorStack } from "../infra/error-graph-internal.js";
import "./detached-async-context.js";
import { runWithAsyncStore } from "./async-store.js";
import { createDeferredCore } from "./deferred.js";
import { resolveGlobalSingleton } from "./global-singleton.js";
import { settlesWithin } from "./settle-within.js";

type AsyncWorkScopeFrame = { scope: AsyncWorkScope; parent?: AsyncWorkScopeFrame };

const currentWorkScope = resolveGlobalSingleton(
  Symbol.for("openclaw.asyncWorkScope"),
  () => new AsyncLocalStorage<AsyncWorkScope | undefined>(),
);
const currentWorkScopeAncestry = resolveGlobalSingleton(
  Symbol.for("openclaw.asyncWorkScopeAncestry"),
  () => new AsyncLocalStorage<AsyncWorkScopeFrame | undefined>(),
);

export const AsyncWorkScopeClosedError = resolveGlobalSingleton(
  Symbol.for("openclaw.asyncWorkScopeClosedError"),
  () =>
    class ClosedError extends Error {
      constructor() {
        super("Async work scope is closed");
        this.name = "AsyncWorkScopeClosedError";
      }
    },
);

export class AsyncWorkScope {
  private readonly pending = new Set<Promise<unknown>>();
  private controller?: AbortController;
  private phase: "open" | "closing" | "closed" = "open";
  private closedWithReason = false;

  constructor(
    private readonly failures?: Set<unknown>,
    private readonly notifyWaiters?: () => void,
  ) {}

  // A caller can stop waiting for one operation without releasing it from
  // this scope. The actual drain still owns the promise until it settles.
  static trackPending(promise: Promise<unknown>) {
    const scope = currentWorkScope.getStore();
    const tracked = scope ? scope.track(() => promise) : promise;
    void tracked.catch(() => {});
    return (excluded: WeakSet<Promise<unknown>>) => {
      excluded.add(tracked);
      scope?.notifyWaiters?.();
    };
  }

  hasOnlyExcludedWork(excluded: WeakSet<Promise<unknown>>): boolean {
    for (const work of this.pending) {
      if (!excluded.has(work)) {
        return false;
      }
    }
    return this.pending.size > 0;
  }

  private finish(work: Promise<unknown>): void {
    this.pending.delete(work);
    this.notifyWaiters?.();
  }

  get signal(): AbortSignal {
    if (!this.controller) {
      this.controller = new AbortController();
      if (this.isClosing) {
        this.controller.abort();
        materializeErrorStack(this.controller.signal.reason);
      }
    }
    return this.controller.signal;
  }

  get hasPendingWork(): boolean {
    return this.pending.size > 0;
  }

  get isClosing(): boolean {
    return this.phase !== "open";
  }

  get isRetired(): boolean {
    return this.isClosing && !this.closedWithReason;
  }

  private enter<T>(run: () => T): T {
    const owner = currentWorkScope.getStore();
    if (owner === this) {
      return run();
    }
    const ancestry = currentWorkScopeAncestry.getStore();
    const parent = owner ? (ancestry?.scope === owner ? ancestry : { scope: owner }) : undefined;
    return runWithAsyncStore(currentWorkScope, this, () => {
      currentWorkScopeAncestry.enterWith({ scope: this, parent });
      return run();
    });
  }

  run<T>(run: () => T): T {
    if (this.phase === "closed") {
      throw new AsyncWorkScopeClosedError();
    }
    if (this.pending.size > 0) {
      return this.enter(run);
    }
    const operation = createDeferredCore();
    this.pending.add(operation.promise);
    try {
      return this.enter(run);
    } finally {
      operation.resolve();
      this.finish(operation.promise);
    }
  }

  track<T>(run: () => T | Promise<T>): Promise<T> {
    if (this.phase === "closed") {
      return Promise.reject(new AsyncWorkScopeClosedError());
    }
    const operation = createDeferredCore<T>();
    this.pending.add(operation.promise);
    void operation.promise.then(
      () => this.finish(operation.promise),
      (error: unknown) => {
        this.finish(operation.promise);
        if (this.failures) {
          materializeErrorStack(error);
          this.failures.add(error);
        }
      },
    );
    try {
      operation.resolve(this.enter(run));
    } catch (error) {
      operation.reject(error);
    }
    return operation.promise;
  }

  beginClose(reason?: unknown): void {
    if (this.phase !== "open") {
      return;
    }
    this.phase = "closing";
    this.closedWithReason = reason !== undefined;
    const controller =
      reason === undefined ? this.controller : (this.controller ??= new AbortController());
    if (controller) {
      controller.abort(reason);
      materializeErrorStack(controller.signal.reason);
    }
  }

  runWhenIdle<T>(run: () => T | Promise<T>): Promise<T> {
    return AsyncWorkScope.runWhenAllIdle(
      () => [this],
      () => this.track(run),
    );
  }

  static async runWhenAllIdle<T>(
    selectScopes: () => readonly AsyncWorkScope[],
    run: () => T | Promise<T>,
  ): Promise<T> {
    let scopes = selectScopes();
    while (scopes.some((scope) => scope.pending.size > 0)) {
      await Promise.allSettled(scopes.flatMap((scope) => Array.from(scope.pending)));
      scopes = selectScopes();
    }
    return run();
  }

  async drain(): Promise<void> {
    this.beginClose();
    while (this.pending.size > 0) {
      await Promise.allSettled(this.pending);
    }
    this.phase = "closed";
  }
}

export const GatewayRetainedWorkTimeoutError = resolveGlobalSingleton(
  Symbol.for("openclaw.gatewayRetainedWorkTimeoutError"),
  () =>
    class RetainedWorkTimeoutError extends Error {
      constructor() {
        super("Retained Gateway work did not settle after abort; resources remain retained");
      }
    },
);

export class GatewayRetainedWorkScope {
  private work = new AsyncWorkScope();
  private readonly scopes = new Set([this.work]);
  private gateways = 0;
  private closing = false;

  constructor(
    private readonly assertSettled?: () => void,
    private readonly escalation?: { abortPendingAfterMs: () => number; reason: string },
  ) {}

  get scope(): AsyncWorkScope {
    return this.work;
  }

  get isClosing(): boolean {
    return this.closing;
  }

  get hasGateways(): boolean {
    return this.gateways > 0;
  }

  reopen(): void {
    this.work = new AsyncWorkScope();
    this.scopes.add(this.work);
    this.closing = false;
  }

  private async drain(scope: AsyncWorkScope): Promise<void> {
    const settlement = AsyncWorkScope.runWhenAllIdle(
      () => [scope],
      async () => {
        await scope.drain();
        this.assertSettled?.();
        this.scopes.delete(scope);
      },
    );
    if (!this.escalation) {
      return settlement;
    }
    const graceMs = this.escalation.abortPendingAfterMs();
    if (await settlesWithin(settlement, graceMs)) {
      return;
    }
    if (!scope.isClosing) {
      console.warn(this.escalation.reason);
      scope.beginClose(new Error(this.escalation.reason));
    }
    if (!(await settlesWithin(settlement, graceMs))) {
      throw new GatewayRetainedWorkTimeoutError();
    }
  }

  beginDrainAll(): Promise<void[]> {
    this.closing = true;
    return Promise.all([...this.scopes].map((scope) => this.drain(scope)));
  }

  retainGateway() {
    if (this.closing) {
      this.reopen();
    }
    this.gateways += 1;
    let released = false;
    let pending: Promise<void> | undefined;
    const beginClose = () => {
      if (!released) {
        released = true;
        if (--this.gateways === 0) {
          this.closing = true;
          pending = this.drain(this.work);
          void pending.catch(() => {});
        }
      }
    };
    return {
      beginClose,
      drain: () => {
        beginClose();
        return pending ?? Promise.resolve();
      },
    };
  }
}

export function isAsyncWorkScopeActiveHere(scope: AsyncWorkScope): boolean {
  const owner = currentWorkScope.getStore();
  if (owner === scope) {
    return true;
  }
  const ancestry = currentWorkScopeAncestry.getStore();
  if (!owner || ancestry?.scope !== owner) {
    return false;
  }
  for (let frame: AsyncWorkScopeFrame | undefined = ancestry; frame; frame = frame.parent) {
    if (frame.scope === scope) {
      return true;
    }
  }
  return false;
}

export async function trackAsyncWork<T>(run: () => T | Promise<T>): Promise<T> {
  const scope = currentWorkScope.getStore();
  return await (scope ? scope.track(run) : run());
}

export function captureAsyncWorkTracker(): typeof trackAsyncWork {
  const scope = currentWorkScope.getStore();
  return async (run) => await (scope ? scope.track(run) : runOutsideAsyncWorkScope(run));
}

export function runOutsideAsyncWorkScope<T>(run: () => T): T {
  if (currentWorkScope.getStore() === undefined) {
    return currentWorkScopeAncestry.getStore() === undefined
      ? run()
      : currentWorkScopeAncestry.exit(run);
  }
  return runWithAsyncStore(currentWorkScope, undefined, () => {
    currentWorkScopeAncestry.enterWith(undefined);
    return run();
  });
}

export function runOutsideRetiredAsyncWorkScope<T>(run: () => T): T {
  return currentWorkScope.getStore()?.isRetired ? runOutsideAsyncWorkScope(run) : run();
}

export function getAsyncWorkSignal(): AbortSignal | undefined {
  return currentWorkScope.getStore()?.signal;
}

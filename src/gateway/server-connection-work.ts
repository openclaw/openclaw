import { performance } from "node:perf_hooks";
import {
  getGatewayServiceInstallation,
  withGatewayServiceInstallation,
} from "../infra/gateway-service-installation-context.js";
import { captureSqliteReadOnlyWorkerScope } from "../infra/sqlite-readonly-worker-context.js";
import { getSpawnBroker, runWithSpawnBroker } from "../process/spawn-broker/context.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import { createDeferredCore } from "../shared/deferred.js";

type ConnectionWorkKind =
  | "received"
  | "connection"
  | "cleanup"
  | "preauth"
  | "wsDispatch"
  | "workerDispatch"
  | "workerFrame";

/** Owns received work and connection cleanup until this Gateway generation settles. */
export class GatewayConnectionWork extends AsyncWorkScope {
  private readonly spawnBroker = getSpawnBroker();
  private readonly installationContext = { installation: getGatewayServiceInstallation() };
  private readonly runWithReadOnlyWorkers = captureSqliteReadOnlyWorkerScope();
  private readonly connections = new Set<() => void>();
  private failure: { error: unknown } | undefined;

  private readonly diagnostics = new Set<{ kind: ConnectionWorkKind; startedAt: number }>();

  /** Fixed categories only: no request contents, IDs, errors or abort reasons. */
  inspectPending(): Readonly<Record<string, string | number | boolean>> {
    const now = performance.now();
    const groups = new Map<ConnectionWorkKind, { count: number; oldestMs: number }>();
    for (const item of this.diagnostics) {
      const group = groups.get(item.kind) ?? { count: 0, oldestMs: 0 };
      group.count += 1;
      group.oldestMs = Math.max(group.oldestMs, Math.round(now - item.startedAt));
      groups.set(item.kind, group);
    }
    // At most eight metrics, matching the existing close-step diagnostic budget.
    return {
      abortRequested: this.isClosing,
      ...Object.fromEntries(
        [...groups].map(([kind, group]) => [kind, `${group.count}:${group.oldestMs}ms`]),
      ),
    };
  }

  override track<T>(run: () => T | Promise<T>): Promise<T> {
    return this.trackOperation("received", run);
  }

  trackOperation<T>(kind: ConnectionWorkKind, run: () => T | Promise<T>): Promise<T> {
    const diagnostic = { kind, startedAt: performance.now() };
    this.diagnostics.add(diagnostic);
    // Socket callbacks retain host facts and workers, never startup or requester authority.
    const pending = runWithSpawnBroker(this.spawnBroker, () =>
      super.track(() =>
        this.runWithReadOnlyWorkers(() =>
          withGatewayServiceInstallation(this.installationContext, run),
        ),
      ),
    );
    const settled = () => {
      this.diagnostics.delete(diagnostic);
    };
    void pending.then(settled, settled);
    return pending;
  }

  trackCleanup(run: () => Promise<void>): Promise<void> {
    // Settled request errors are outcomes, not failed teardown. Only cleanup
    // failure prevents the generation from declaring its dependencies releasable.
    return this.trackOperation("cleanup", async () => {
      try {
        await run();
      } catch (error) {
        this.failure ??= { error };
        throw error;
      }
    });
  }

  registerConnection(close: () => void): () => void {
    const closed = createDeferredCore();
    this.connections.add(close);
    void this.trackOperation("connection", () => closed.promise);
    return () => {
      this.connections.delete(close);
      closed.resolve();
    };
  }

  override async drain(): Promise<void> {
    this.beginClose();
    // Connection-dependent owners finish their node cleanup before this boundary.
    // Disconnect then settles ordinary invokes; their finalizers still belong to us.
    for (const close of this.connections) {
      this.connections.delete(close);
      try {
        close();
      } catch (error) {
        this.failure ??= { error };
      }
    }
    await super.drain();
    if (this.failure) {
      throw new Error("Gateway connection work failed to close cleanly", {
        cause: this.failure.error,
      });
    }
  }
}

import {
  getGatewayServiceInstallation,
  withGatewayServiceInstallation,
} from "../infra/gateway-service-installation-context.js";
import { captureSqliteReadOnlyWorkerScope } from "../infra/sqlite-readonly-worker-context.js";
import { getSpawnBroker, runWithSpawnBroker } from "../process/spawn-broker/context.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import { createDeferredCore } from "../shared/deferred.js";
import { settlesWithin } from "../shared/settle-within.js";
import { WEBSOCKET_CLOSE_GRACE_MS } from "./server-constants.js";

export class GatewayConnectionWork extends AsyncWorkScope {
  private readonly spawnBroker = getSpawnBroker();
  private readonly installationContext = { installation: getGatewayServiceInstallation() };
  private readonly runWithReadOnlyWorkers = captureSqliteReadOnlyWorkerScope();
  private readonly connections = new Set<() => void>();
  private readonly received = new Set<Promise<unknown>>();
  private failure: { error: unknown } | undefined;

  override track<T>(run: () => T | Promise<T>): Promise<T> {
    const operation = this.trackOwned(run);
    this.received.add(operation);
    const settled = () => this.received.delete(operation);
    void operation.then(settled, settled);
    return operation;
  }

  private trackOwned<T>(run: () => T | Promise<T>): Promise<T> {
    return runWithSpawnBroker(this.spawnBroker, () =>
      super.track(() =>
        this.runWithReadOnlyWorkers(() =>
          withGatewayServiceInstallation(this.installationContext, run),
        ),
      ),
    );
  }

  trackCleanup(run: () => Promise<void>): Promise<void> {
    return this.track(async () => {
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
    void this.trackOwned(() => closed.promise);
    return () => {
      this.connections.delete(close);
      closed.resolve();
    };
  }

  override async drain(): Promise<void> {
    this.beginClose();
    if (this.received.size > 0) {
      await settlesWithin(Promise.allSettled(this.received), WEBSOCKET_CLOSE_GRACE_MS);
    }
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

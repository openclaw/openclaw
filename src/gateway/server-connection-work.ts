import { resolveTimeoutMs } from "../config/timeout-defaults.js";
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
  private readonly connections = new Map<() => void, string | undefined>();
  private readonly requests = new Map<Promise<unknown>, string>();
  private failure: { error: unknown } | undefined;

  override track<T>(run: () => T | Promise<T>): Promise<T> {
    return runWithSpawnBroker(this.spawnBroker, () =>
      super.track(() =>
        this.runWithReadOnlyWorkers(() =>
          withGatewayServiceInstallation(this.installationContext, run),
        ),
      ),
    );
  }

  trackRequest<T>(connId: string, run: () => T | Promise<T>): Promise<T> {
    const request = this.track(run);
    const settled = () => this.requests.delete(request);
    this.requests.set(request, connId);
    void request.then(settled, settled);
    return request;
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

  registerConnection(close: () => void, connId?: string): () => void {
    const closed = createDeferredCore();
    this.connections.set(close, connId);
    void this.track(() => closed.promise);
    return () => {
      this.connections.delete(close);
      closed.resolve();
    };
  }

  override async drain(): Promise<void> {
    this.beginClose();
    const replyWaitMs = resolveTimeoutMs("gateway.restart-reply-wait", WEBSOCKET_CLOSE_GRACE_MS);
    await Promise.all(
      [...this.connections].map(async ([close, connId]) => {
        const requests = [...this.requests].filter(([, id]) => id === connId);
        if (requests.length > 0) {
          await settlesWithin(
            Promise.allSettled(requests.map(([request]) => request)),
            replyWaitMs,
          );
        }
        if (!this.connections.delete(close)) {
          return;
        }
        try {
          close();
        } catch (error) {
          this.failure ??= { error };
        }
      }),
    );
    await super.drain();
    if (this.failure) {
      throw new Error("Gateway connection work failed to close cleanly", {
        cause: this.failure.error,
      });
    }
  }
}

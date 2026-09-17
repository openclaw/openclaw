import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { GatewayClientRequestError } from "../../packages/gateway-client/src/request-error.js";
import { ErrorCodes } from "../../packages/gateway-protocol/src/index.js";
import { GATEWAY_RESTART_UNAVAILABLE_REASON } from "../../packages/gateway-protocol/src/restart-unavailable.js";
import { isInsideGatewayShutdownCleanupChain } from "../process/gateway-work-admission.js";
import { createDeferredCore } from "../shared/deferred.js";
import type { GatewayRequestOptions } from "./server-methods/types.js";

type RequestEntryOptions = Pick<GatewayRequestOptions, "client" | "context"> & {
  req: Pick<GatewayRequestOptions["req"], "method" | "params">;
};

export type GatewayRequestEntry = {
  assertOpen: () => void;
  release: () => void;
};

function isPendingNodeCompletion({ req, client, context }: RequestEntryOptions): boolean {
  if (client?.connect.role !== "node" || !client.connId || !isRecord(req.params)) {
    return false;
  }
  const invokeId =
    req.method === "node.invoke.progress"
      ? req.params.invokeId
      : req.method === "node.invoke.result"
        ? req.params.id
        : undefined;
  return (
    typeof invokeId === "string" &&
    typeof req.params.nodeId === "string" &&
    context.nodeRegistry.isInvokeCurrent(invokeId, req.params.nodeId, client.connId)
  );
}

/** One Gateway's preparation leases; handler execution belongs to its existing runtime owner. */
export class GatewayRequestEntryLifetime {
  private readonly stopping = new AbortController();
  private readonly retained = new AbortController();
  private readonly active = new Set<Promise<void>>();
  private sealed = false;
  readonly signal = this.stopping.signal;
  readonly retainedSignal = this.retained.signal;

  enter(options: RequestEntryOptions): GatewayRequestEntry {
    let released = false;
    const assertOpen = () => {
      // Shutdown may still issue node cleanup commands. Only their exact pending
      // invoke can enter until transports close; pairing and settlement still revalidate.
      // Shutdown may still issue node cleanup commands. Only their exact pending
      // invoke can enter until transports close; pairing and settlement still revalidate.
      // The close sequence's own cleanup chains (plugin-service stops draining
      // transports) also stay admissible until entries seal; they arrive through
      // the shutdown-owned cleanup root, never from external callers.
      if (
        released ||
        this.sealed ||
        (this.signal.aborted &&
          !isPendingNodeCompletion(options) &&
          !isInsideGatewayShutdownCleanupChain())
      ) {
        // Same retryable refusal the transport sends before dispatch, so in-process
        // waiters keep restart custody instead of recording a terminal failure.
        throw new GatewayClientRequestError({
          code: ErrorCodes.UNAVAILABLE,
          message: "Gateway request entry is closed",
          retryable: true,
          retryAfterMs: 1_000,
          details: { reason: GATEWAY_RESTART_UNAVAILABLE_REASON },
        });
      }
      }
    };
    assertOpen();
    const settled = createDeferredCore();
    this.active.add(settled.promise);
    return {
      assertOpen,
      release: () => {
        if (released) {
          return;
        }
        released = true;
        this.active.delete(settled.promise);
        settled.resolve();
      },
    };
  }

  beginClose(): void {
    this.stopping.abort();
  }

  /** Accepted ingress authority outlives admission until restart custody is recorded. */
  retire(reason?: Error): void {
    this.retained.abort(reason);
  }

  async waitForPendingEntries(): Promise<void> {
    await Promise.all(this.active);
  }

  async sealAndJoin(): Promise<void> {
    this.sealed = true;
    this.retire();
    await this.waitForPendingEntries();
  }
}

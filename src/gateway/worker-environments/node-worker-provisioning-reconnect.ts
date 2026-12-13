import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import { scheduleAbsoluteDeadline } from "../../utils/absolute-deadline.js";
import type { NodeInvokeResult } from "../node-invoke.types.js";
import type {
  NodeWorkerSupervisorNodeProof,
  NodeWorkerSupervisorTransport,
} from "../node-registry-private.js";

// GatewayClient backs off from 1s to 30s; leave time for the replacement handshake.
const NODE_RECONNECT_WINDOW_MS = 45_000;

export class NodeWorkerReconnectExpiredError extends Error {}

/** Provisioning and attached lease recovery share one replacement-connection window. */
export async function withNodeWorkerReconnectWindow<T>(options: {
  signal?: AbortSignal;
  deadlineAtMs?: number;
  onDisconnect?: (signal: AbortSignal) => Promise<void>;
  wait: (signal: AbortSignal) => Promise<T>;
}): Promise<T> {
  const reconnect = new AbortController();
  const signal = options.signal
    ? AbortSignal.any([options.signal, reconnect.signal])
    : reconnect.signal;
  const cancel = scheduleAbsoluteDeadline(
    Math.min(options.deadlineAtMs ?? Infinity, performance.now() + NODE_RECONNECT_WINDOW_MS),
    () =>
      reconnect.abort(new NodeWorkerReconnectExpiredError("Node worker reconnect window expired")),
    () => performance.now(),
    { unref: true },
  );
  try {
    signal.throwIfAborted();
    void options.onDisconnect?.(signal).catch((error: unknown) => reconnect.abort(error));
    return await racePromiseWithAbortSignal(options.wait(signal), signal, () => signal.reason);
  } finally {
    cancel();
    reconnect.abort();
  }
}

function sameNodeAuthority(
  left: NodeWorkerSupervisorNodeProof,
  right: NodeWorkerSupervisorNodeProof,
) {
  return (
    left.nodeId === right.nodeId &&
    left.pairingIdentity === right.pairingIdentity &&
    left.pairingGeneration === right.pairingGeneration &&
    left.clientId === right.clientId &&
    left.clientMode === right.clientMode &&
    left.protocolFeature === right.protocolFeature
  );
}

/** Only content-addressed provisioning operations may replay after a lost response. */
export async function withNodeWorkerProvisioningReconnect(options: {
  node: NodeWorkerSupervisorNodeProof;
  transport: NodeWorkerSupervisorTransport;
  timeoutMs: number;
  signal?: AbortSignal;
  retry: boolean;
  onDisconnect?: () => Promise<void>;
  assertCurrent: () => void;
  operation: (
    node: NodeWorkerSupervisorNodeProof,
    signal: AbortSignal,
    timeoutMs: number,
  ) => Promise<NodeInvokeResult>;
}): Promise<NodeInvokeResult> {
  const { transport } = options;
  const deadlineAtMs = performance.now() + options.timeoutMs;
  const deadline = new AbortController();
  const signal = options.signal
    ? AbortSignal.any([options.signal, deadline.signal])
    : deadline.signal;
  const cancelDeadline = scheduleAbsoluteDeadline(
    deadlineAtMs,
    () => deadline.abort(new Error("Node provisioning deadline expired")),
    () => performance.now(),
    { unref: true },
  );
  const assertCurrent = () => {
    if (performance.now() >= deadlineAtMs) {
      deadline.abort(new Error("Node provisioning deadline expired"));
    }
    signal.throwIfAborted();
    options.assertCurrent();
  };
  let node = options.node;
  let disconnect: string | undefined;
  try {
    for (let attempt = 0; ; attempt++) {
      assertCurrent();
      const result = await options.operation(
        node,
        signal,
        Math.max(1, deadlineAtMs - performance.now()),
      );
      assertCurrent();
      if (
        options.retry &&
        attempt === 0 &&
        !result.ok &&
        ["DISCONNECTED", "NOT_CONNECTED", "ROUTE_CHANGED"].includes(result.error?.code ?? "")
      ) {
        disconnect = `${result.error?.code}: ${result.error?.message}`;
        const replacement = await withNodeWorkerReconnectWindow({
          signal,
          deadlineAtMs,
          onDisconnect: options.onDisconnect,
          wait: (reconnectSignal) =>
            transport.getCurrentNode(node.nodeId, {
              afterConnId: node.connId,
              signal: reconnectSignal,
              assertCurrent,
            }),
        });
        assertCurrent();
        if (
          !replacement ||
          replacement.connId === node.connId ||
          !sameNodeAuthority(node, replacement) ||
          !transport.isCurrent(replacement)
        ) {
          throw new Error(
            "Node reconnected with a different pairing or unavailable worker protocol",
          );
        }
        node = replacement;
        continue;
      }
      if (disconnect && !result.ok) {
        throw new Error(`Retry failed (${result.error?.code}): ${result.error?.message}`);
      }
      if (result.ok && !transport.isCurrent(node)) {
        const replacement = await racePromiseWithAbortSignal(
          transport.getCurrentNode(node.nodeId),
          signal,
        );
        assertCurrent();
        if (
          !replacement ||
          !sameNodeAuthority(node, replacement) ||
          !transport.isCurrent(replacement)
        ) {
          throw new Error("Device worker installation connection is no longer current");
        }
      }
      return result;
    }
  } catch (error) {
    if (disconnect && !options.signal?.aborted) {
      throw new Error(
        `Node provisioning could not resume after ${disconnect}: ${String(error)}. Inspect the node-host log and Gateway connection, then retry startup.`,
        { cause: error },
      );
    }
    throw error;
  } finally {
    cancelDeadline();
  }
}

import { performance } from "node:perf_hooks";
import { setImmediate as nextTurn } from "node:timers/promises";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { RequestFrame } from "../../../../packages/gateway-protocol/src/index.js";
import { runWithMainThreadTask } from "../../../infra/main-thread-stall.js";
import { runOutsideGatewayRootWorkAdmission } from "../../../process/gateway-work-admission.js";
import { createDeferredCore } from "../../../shared/deferred.js";

type StartBudget = {
  count: number;
  bytes: number;
  maxCount: number;
  maxBytes: number;
  maxConnectionCount: number;
  connections: Map<string, StartConnection>;
};
type StartConnection = { id: string; count: number };
type RequestStart = {
  grant: () => void;
  preparation: boolean;
  lifecycle: boolean;
  budget: StartBudget;
  frameBytes: number;
  connection: StartConnection;
};

const workBudget: StartBudget = {
  count: 0,
  bytes: 0,
  maxCount: 1024,
  maxBytes: 50 * 1024 * 1024,
  maxConnectionCount: 256,
  connections: new Map(),
};
const controlBudget: StartBudget = {
  count: 0,
  bytes: 0,
  maxCount: 1024,
  maxBytes: 1024 * 1024,
  maxConnectionCount: 16,
  connections: new Map(),
};
const pending: RequestStart[] = [];
const MAX_CONTROL_FRAME_BYTES = 4096;
const MAX_STARTS_PER_TURN = 64;
const START_WORK_BUDGET_MS = 12;
let active = false;

async function grantStarts(): Promise<void> {
  let turnStartedAt = 0;
  let turnStarts = MAX_STARTS_PER_TURN;
  // Starts only yield the main thread. No start waits on another request's awaits or I/O;
  // database readers and other resource owners bound their own queues.
  for (let current = pending.shift(); current; current = pending.shift()) {
    current.budget.count--;
    current.budget.bytes -= current.frameBytes;
    current.connection.count--;
    if (current.connection.count === 0) {
      current.budget.connections.delete(current.connection.id);
    }
    if (
      current.preparation ||
      turnStarts >= MAX_STARTS_PER_TURN ||
      performance.now() - turnStartedAt >= START_WORK_BUDGET_MS
    ) {
      await nextTurn();
      turnStartedAt = performance.now();
      turnStarts = 0;
    }
    turnStarts++;
    current.grant();
    // Count ready caller continuations, without inheriting their root admission.
    await new Promise<void>(queueMicrotask);
  }
  active = false;
}

/** Start operator requests in bounded FIFO order, yielding to socket I/O between batches. */
export function scheduleGatewayRequestStart(
  frameBytes: number,
  request: Pick<RequestFrame, "method" | "params">,
  connId: string,
): Promise<void> | null {
  return runOutsideGatewayRootWorkAdmission(() => {
    // Handshakes bypass this queue. Yield before each snapshot/replay start so
    // ready upgrade/hello I/O runs between their synchronous main-thread preparation.
    const params = asOptionalRecord(request.params);
    const preparation =
      (request.method === "sessions.subscribe" &&
        Object.keys(params ?? {}).some((key) => key !== "includeMessageBodies")) ||
      request.method === "models.list" ||
      (request.method === "sessions.messages.subscribe" &&
        (params?.includeApprovals === true || params?.initialHistory !== undefined));
    const lifecycleRead =
      request.method === "gateway.suspend.status" || request.method === "update.status";
    const lifecycle =
      frameBytes <= MAX_CONTROL_FRAME_BYTES &&
      (lifecycleRead ||
        request.method === "gateway.suspend.prepare" ||
        request.method === "gateway.suspend.resume" ||
        request.method === "gateway.suspend.handoff" ||
        request.method === "gateway.restart.request" ||
        request.method === "update.run");
    const control =
      lifecycle ||
      (frameBytes <= MAX_CONTROL_FRAME_BYTES &&
        (request.method === "sessions.messages.unsubscribe" ||
          (request.method === "sessions.messages.subscribe" &&
            params?.includeApprovals !== true &&
            params?.initialHistory === undefined)));
    const budget = control ? controlBudget : workBudget;
    const connection = budget.connections.get(connId);
    if (
      budget.count >= budget.maxCount ||
      budget.bytes + frameBytes > budget.maxBytes ||
      (connection && connection.count >= budget.maxConnectionCount)
    ) {
      return null;
    }
    const { promise, resolve: grant } = createDeferredCore();
    const queuedConnection = connection ?? { id: connId, count: 0 };
    budget.count++;
    budget.bytes += frameBytes;
    queuedConnection.count++;
    budget.connections.set(connId, queuedConnection);
    // Lifecycle requests precede unrelated work, but mutations cannot pass an
    // earlier start on their own connection. Ordinary enqueue stays constant-time.
    const insertion = lifecycle
      ? pending.findLastIndex(
          (work) => work.lifecycle || (!lifecycleRead && work.connection.id === connId),
        ) + 1
      : pending.length;
    pending.splice(insertion, 0, {
      grant,
      preparation,
      lifecycle,
      budget,
      frameBytes,
      connection: queuedConnection,
    });
    if (!active) {
      active = true;
      void runWithMainThreadTask("gateway:rpc:queue", grantStarts);
    }
    return promise;
  });
}

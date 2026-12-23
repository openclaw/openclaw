import { performance } from "node:perf_hooks";
import { setImmediate as nextTurn } from "node:timers/promises";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { RequestFrame } from "../../../../packages/gateway-protocol/src/index.js";
import { racePromiseWithAbortSignal } from "../../../infra/abort-signal.js";
import { runWithMainThreadTask } from "../../../infra/main-thread-stall.js";
import { runOutsideGatewayRootWorkAdmission } from "../../../process/gateway-work-admission.js";
import { createDeferredCore } from "../../../shared/deferred.js";

type BrowserStopStart = { waiting?: () => boolean; applied?: () => void };

export function createBrowserStopOrder() {
  const pending = new Map<string, Set<number>>();
  let sequence = 0;
  return (
    frameBytes: number,
    request: Pick<RequestFrame, "method" | "params">,
  ): BrowserStopStart | undefined => {
    if (frameBytes > MAX_CONTROL_FRAME_BYTES) {
      return undefined;
    }
    const params = asOptionalRecord(request.params);
    if (
      request.method !== "sessions.abort" ||
      params?.runId !== undefined ||
      typeof params?.key !== "string"
    ) {
      return {};
    }
    const key = JSON.stringify([params.agentId, params.key]);
    const earlier = pending.get(key);
    const position = ++sequence;
    const waiting = earlier && (() => (earlier.values().next().value ?? Infinity) < position);
    if (params.clearQueued !== true) {
      return { waiting };
    }
    const clears = earlier ?? new Set<number>();
    clears.add(position);
    pending.set(key, clears);
    return {
      waiting,
      applied: () => {
        if (clears.delete(position)) {
          if (!clears.size) {
            pending.delete(key);
          }
          notifyQueueChanged?.();
        }
      },
    };
  };
}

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
  reject: (error: Error) => void;
  expiresAt: number;
  preparation: boolean;
  independentRead: boolean;
  priority: boolean;
  interrupt: boolean;
  browserStop?: BrowserStopStart;
  settled: Promise<void>;
  signal?: AbortSignal;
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
const MAX_CONCURRENT_PREPARATIONS = 4;
const MAX_QUEUE_WAIT_MS = 30_000;
let preparations = 0;
let notifyQueueChanged: (() => void) | undefined;
let active = false;

export class GatewayRequestStartTimeoutError extends Error {
  constructor() {
    super("The server could not start the request within 30 seconds. Please try again.");
  }
}

async function grantStarts(): Promise<void> {
  let turnStartedAt = 0;
  let turnStarts = MAX_STARTS_PER_TURN;
  while (pending.length > 0) {
    const now = performance.now();
    const blockedConnections = new Map<string, "preparation" | "mutation">();
    const index = pending.findIndex((work) => {
      if (work.signal?.aborted || now >= work.expiresAt) {
        return true;
      }
      if (work.browserStop?.waiting?.()) {
        return false;
      }
      const blockedBy = blockedConnections.get(work.connection.id);
      if (
        (work.preparation && preparations >= MAX_CONCURRENT_PREPARATIONS) ||
        (!work.independentRead && blockedBy && !(work.interrupt && blockedBy === "preparation"))
      ) {
        if (!work.independentRead && blockedBy !== "mutation") {
          blockedConnections.set(work.connection.id, work.preparation ? "preparation" : "mutation");
        }
        return false;
      }
      return true;
    });
    if (index === -1) {
      const changed = createDeferredCore();
      notifyQueueChanged = changed.resolve;
      const timeout = setTimeout(
        changed.resolve,
        Math.max(0, pending[0]!.expiresAt - performance.now()),
      );
      await racePromiseWithAbortSignal(changed.promise, pending[0]!.signal).catch(() => {});
      clearTimeout(timeout);
      notifyQueueChanged = undefined;
      continue;
    }
    const current = pending.splice(index, 1)[0]!;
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
    if (performance.now() >= current.expiresAt) {
      current.reject(new GatewayRequestStartTimeoutError());
      continue;
    }
    if (current.preparation && !current.signal?.aborted) {
      preparations++;
      void current.settled.then(() => {
        preparations--;
        notifyQueueChanged?.();
      });
    }
    current.grant();
    await new Promise<void>(queueMicrotask);
  }
  active = false;
}

export function scheduleGatewayRequestStart(
  frameBytes: number,
  request: Pick<RequestFrame, "method" | "params">,
  connId: string,
  settled: Promise<void>,
  signal?: AbortSignal,
  browserStop?: BrowserStopStart,
): Promise<void> | null {
  return runOutsideGatewayRootWorkAdmission(() => {
    const params = asOptionalRecord(request.params);
    const preparation =
      (request.method === "sessions.subscribe" &&
        Object.keys(params ?? {}).some((key) => key !== "includeMessageBodies")) ||
      request.method === "models.list" ||
      (request.method === "sessions.messages.subscribe" &&
        (params?.includeApprovals === true || params?.initialHistory !== undefined));
    const interrupt =
      frameBytes <= MAX_CONTROL_FRAME_BYTES &&
      (request.method === "sessions.abort" || browserStop !== undefined);
    const priority =
      interrupt ||
      (frameBytes <= MAX_CONTROL_FRAME_BYTES &&
        (request.method === "gateway.suspend.prepare" ||
          request.method === "gateway.suspend.status" ||
          request.method === "gateway.suspend.resume" ||
          request.method === "gateway.suspend.handoff" ||
          request.method === "gateway.restart.request" ||
          request.method === "update.status" ||
          request.method === "update.run"));
    const independentRead =
      (request.method === "health" && params?.probe !== true) ||
      request.method === "models.list" ||
      request.method === "chat.history" ||
      request.method === "board.get" ||
      request.method === "sessions.resolve" ||
      request.method === "sessions.describe" ||
      request.method === "sessions.list" ||
      request.method === "sessions.catalog.list" ||
      request.method === "users.list" ||
      request.method === "agents.list" ||
      request.method === "agent.identity.get" ||
      request.method === "plugins.controlUi.list" ||
      request.method === "cron.list" ||
      request.method === "push.web.vapidPublicKey" ||
      request.method === "sessions.github.options" ||
      request.method === "progressCard.get" ||
      request.method === "controlUi.sessionPullRequests.subscribe" ||
      request.method === "workboard.cards.list" ||
      request.method === "workboard.boards.list" ||
      request.method === "github.preview" ||
      request.method === "gateway.suspend.status" ||
      request.method === "update.status";
    const control =
      priority ||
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
    const { promise, resolve: grant, reject } = createDeferredCore();
    const queuedConnection = connection ?? { id: connId, count: 0 };
    budget.count++;
    budget.bytes += frameBytes;
    queuedConnection.count++;
    budget.connections.set(connId, queuedConnection);
    const insertion = priority
      ? pending.findLastIndex(
          (work) =>
            work.priority ||
            (!independentRead &&
              work.connection.id === connId &&
              !(interrupt && (work.preparation || work.independentRead))),
        ) + 1
      : pending.length;
    pending.splice(insertion, 0, {
      grant,
      reject,
      expiresAt: performance.now() + MAX_QUEUE_WAIT_MS,
      preparation,
      independentRead,
      priority,
      interrupt,
      browserStop,
      settled,
      signal,
      budget,
      frameBytes,
      connection: queuedConnection,
    });
    if (!active) {
      active = true;
      void runWithMainThreadTask("gateway:rpc:queue", grantStarts);
    } else {
      notifyQueueChanged?.();
    }
    return promise;
  });
}

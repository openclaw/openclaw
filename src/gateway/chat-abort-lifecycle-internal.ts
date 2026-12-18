import {
  getGatewayContextResolver,
  getPluginRuntimeGatewayRequestScope,
} from "../plugins/runtime/gateway-request-scope.js";
import { SESSION_CONTROLLER_DRAIN_TIMEOUT_MS } from "../sessions/session-controller.lifecycle.js";
import { trackSessionControllerSourceWork } from "../sessions/session-controller.mailbox.js";
import {
  getRpcSourceForGateway,
  isRpcSourceRegistered,
  type RpcSourceRef,
} from "../sessions/session-controller.rpc-sources.js";
import { settlesWithin } from "../shared/settle-within.js";

export function markChatAbortTerminalOutcome(entry: RpcSourceRef | undefined): void {
  if (entry) {
    entry.adapter.terminalOutcomeObserved = true;
  }
}

export function captureChatAbortRegistrationGuard(
  captured: readonly { runId: string; entry?: RpcSourceRef }[],
): () => boolean {
  const owners = captured.map(({ runId, entry }) => ({
    runId,
    entry,
    resolveGatewayContext: entry
      ? getGatewayContextResolver(entry.input)
      : getPluginRuntimeGatewayRequestScope()?.resolveGatewayContext,
  }));
  return () =>
    owners.every(
      ({ runId, entry, resolveGatewayContext }) =>
        (entry && isRpcSourceRegistered(entry)) ||
        !getRpcSourceForGateway(runId, resolveGatewayContext),
    );
}

const terminalPersistenceErrorByEntry = new WeakMap<object, unknown>();
const cancellationPersistenceByEntry = new WeakMap<object, Promise<void>>();
export type ChatAbortTerminalDispatch = {
  settled: Promise<void>;
  failure?: { error: unknown };
};
const terminalDispatchByEntry = new WeakMap<object, ChatAbortTerminalDispatch>();
const removalWaitersByEntry = new WeakMap<object, Set<() => void>>();

type ChatAbortDrainTarget = { runId: string; entry: RpcSourceRef };

function hasUnsettledTerminalPersistence(entry: RpcSourceRef): boolean {
  return (
    entry.adapter.projectSessionTerminalPending === true ||
    entry.adapter.projectSessionTerminalPersistence !== undefined ||
    terminalPersistenceErrorByEntry.has(entry)
  );
}

export function findChatAbortDrainBlocker(targets: readonly ChatAbortDrainTarget[]) {
  const saving = targets.find(({ entry }) => hasUnsettledTerminalPersistence(entry));
  if (saving) {
    return { runId: saving.runId, kind: "terminal-persistence" } as const;
  }
  const stopping = targets.find(({ entry }) => isRpcSourceRegistered(entry));
  return stopping ? ({ runId: stopping.runId, kind: "run-cleanup" } as const) : undefined;
}

export function bindChatAbortCancellationPersistence(
  entry: RpcSourceRef,
  persistence: Promise<void>,
): void {
  const existing = cancellationPersistenceByEntry.get(entry);
  if (existing && existing !== persistence) {
    throw new Error("RPC cancellation already has a different reserved persistence receipt");
  }
  cancellationPersistenceByEntry.set(entry, persistence);
  trackSessionControllerSourceWork(entry.input, persistence);
}

export function bindChatAbortTerminalDispatch(
  entries: readonly RpcSourceRef[] | undefined,
  settled: Promise<void>,
  captured: Pick<ChatAbortTerminalDispatch, "failure"> | undefined,
): void {
  if (!entries || !captured) {
    return;
  }
  const dispatch = Object.assign(captured, { settled });
  for (const entry of entries) {
    terminalDispatchByEntry.set(entry, dispatch);
    trackSessionControllerSourceWork(entry.input, settled);
  }
}

export function isCurrentChatAbortTerminalDispatch(
  entry: object,
  dispatch: Pick<ChatAbortTerminalDispatch, "failure">,
): boolean {
  return terminalDispatchByEntry.get(entry) === dispatch;
}

export function markChatAbortTerminalPersistenceError(entry: object, error: unknown): void {
  if (error === undefined) {
    terminalPersistenceErrorByEntry.delete(entry);
    return;
  }
  terminalPersistenceErrorByEntry.set(entry, error);
}

export function notifyChatAbortControllerRemoved(entry: object): void {
  const waiters = removalWaitersByEntry.get(entry);
  removalWaitersByEntry.delete(entry);
  for (const resolve of waiters ?? []) {
    resolve();
  }
}

export async function waitForChatAbortAcknowledgment<T>(settlement: Promise<T>): Promise<T> {
  if (!(await settlesWithin(settlement, SESSION_CONTROLLER_DRAIN_TIMEOUT_MS))) {
    throw new Error(
      "Cancellation was requested, but cleanup is still pending. Check the turn status before retrying Stop.",
    );
  }
  return await settlement;
}

export async function waitForChatAbortTerminalPersistence(entry: RpcSourceRef): Promise<void> {
  const dispatch = terminalDispatchByEntry.get(entry);
  const preparedPersistence = entry.adapter.projectSessionTerminalPersistence;
  const reservedPersistence = cancellationPersistenceByEntry.get(entry);
  if (dispatch) {
    await dispatch.settled;
  }
  const persistence = preparedPersistence ?? entry.adapter.projectSessionTerminalPersistence;
  const cancellationPersistence = reservedPersistence ?? cancellationPersistenceByEntry.get(entry);
  if (cancellationPersistence) {
    const writes = new Set(
      [
        cancellationPersistence,
        preparedPersistence,
        entry.adapter.projectSessionTerminalPersistence,
      ].filter((write): write is Promise<void> => write !== undefined),
    );
    const settled = await Promise.allSettled(writes);
    const failures = new Set<unknown>();
    for (const result of settled) {
      if (result.status === "rejected") {
        failures.add(result.reason);
      }
    }
    const errors = [...failures];
    if (errors.length === 1) {
      throw errors[0];
    }
    if (errors.length > 1) {
      throw new AggregateError(errors, "Cancellation and terminal persistence failed", {
        cause: errors[0],
      });
    }
  } else if (persistence) {
    await persistence;
  }
  if (!persistence && terminalPersistenceErrorByEntry.has(entry)) {
    throw terminalPersistenceErrorByEntry.get(entry);
  }
  if (dispatch?.failure) {
    throw dispatch.failure.error;
  }
  if (!persistence && entry.adapter.projectSessionTerminalPending === true) {
    throw new Error("Session cancellation has no terminal persistence owner");
  }
}

export async function waitForChatAbortControllerRemoval(params: {
  targets: readonly ChatAbortDrainTarget[];
  timeoutMs: number;
}): Promise<boolean> {
  if (params.targets.length === 0) {
    return true;
  }
  const registeredWaiters: Array<{ entry: RpcSourceRef; resolve: () => void }> = [];
  const removals = params.targets.flatMap(({ entry }) => {
    if (!isRpcSourceRegistered(entry)) {
      return [];
    }
    return [
      new Promise<void>((resolve) => {
        const waiters = removalWaitersByEntry.get(entry) ?? new Set<() => void>();
        waiters.add(resolve);
        removalWaitersByEntry.set(entry, waiters);
        registeredWaiters.push({ entry, resolve });
      }),
    ];
  });
  const saves = Promise.all(removals).then(() =>
    Promise.allSettled(
      params.targets
        .map(({ entry }) => entry.adapter.projectSessionTerminalPersistence)
        .filter((save) => save !== undefined),
    ),
  );
  try {
    return (
      (await settlesWithin(saves, Math.max(0, params.timeoutMs))) &&
      (await saves).every((save) => save.status === "fulfilled") &&
      params.targets.every(({ entry }) => !hasUnsettledTerminalPersistence(entry))
    );
  } finally {
    for (const { entry, resolve } of registeredWaiters) {
      const waiters = removalWaitersByEntry.get(entry);
      waiters?.delete(resolve);
      if (waiters?.size === 0) {
        removalWaitersByEntry.delete(entry);
      }
    }
  }
}

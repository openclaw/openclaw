import { formatErrorMessage } from "../infra/errors.js";
import { createDraftStreamLoop } from "./draft-stream-loop.js";

export type FinalizableDraftStreamState = {
  stopped: boolean;
  final: boolean;
};

type StopAndClearMessageIdParams<T> = {
  stopForClear: () => Promise<void>;
  readMessageId: () => T | undefined;
  clearMessageId: () => void;
};

type ClearFinalizableDraftMessageParams<T> = StopAndClearMessageIdParams<T> & {
  isValidMessageId: (value: unknown) => value is T;
  deleteMessage: (messageId: T) => Promise<boolean | void>;
  onDeleteFailure?: (messageId: T) => void;
  onDeleteSuccess?: (messageId: T) => void;
  warn?: (message: string) => void;
  warnPrefix: string;
};

type DeleteFinalizableDraftMessageParams<T> = Omit<
  ClearFinalizableDraftMessageParams<T>,
  "isValidMessageId" | "onDeleteFailure" | "stopForClear"
>;

type DraftStreamOptions<T> = Omit<
  Parameters<typeof createDraftStreamLoop<T>>[0],
  "isStopped" | "onBackgroundFlushError"
>;

type FinalizableDraftLifecycleParams<TMessageId, TUpdate = string> = Omit<
  ClearFinalizableDraftMessageParams<TMessageId>,
  "onDeleteFailure" | "stopForClear"
> &
  DraftStreamOptions<TUpdate> & {
    state: FinalizableDraftStreamState;
  };

export function createFinalizableDraftStreamControls<T = string>(
  params: DraftStreamOptions<T> & {
    isStopped: () => boolean;
    isFinal: () => boolean;
    markStopped: () => void;
    markFinal: () => void;
  },
) {
  const loop = createDraftStreamLoop<T>({
    throttleMs: params.throttleMs,
    coalesceInFlight: params.coalesceInFlight,
    isStopped: params.isStopped,
    sendOrEditStreamMessage: params.sendOrEditStreamMessage,
    ...(params.emptyValue !== undefined ? { emptyValue: params.emptyValue } : {}),
    ...(params.isEmpty ? { isEmpty: params.isEmpty } : {}),
  });

  const update = (value: T) => {
    if (params.isStopped() || params.isFinal()) {
      return;
    }
    loop.update(value);
  };

  const stop = async (): Promise<void> => {
    params.markFinal();
    await loop.flush();
  };

  const stopPending = async (mark: () => void): Promise<void> => {
    mark();
    loop.stop();
    await loop.waitForInFlight();
  };
  const stopForClear = () => stopPending(() => params.markStopped());
  const seal = () => stopPending(() => params.markFinal());

  return {
    loop,
    update,
    stop,
    seal,
    discardPending: stopForClear,
    stopForClear,
  };
}

export function createFinalizableDraftStreamControlsForState<T = string>(
  params: DraftStreamOptions<T> & {
    state: FinalizableDraftStreamState;
  },
) {
  return createFinalizableDraftStreamControls<T>({
    ...params,
    isStopped: () => params.state.stopped,
    isFinal: () => params.state.final,
    markStopped: () => {
      params.state.stopped = true;
    },
    markFinal: () => {
      params.state.final = true;
    },
  });
}

export async function takeMessageIdAfterStop<T>(
  params: StopAndClearMessageIdParams<T>,
): Promise<T | undefined> {
  await params.stopForClear();
  const messageId = params.readMessageId();
  params.clearMessageId();
  return messageId;
}

async function deleteFinalizableDraftMessage<T>(
  params: DeleteFinalizableDraftMessageParams<T>,
  messageId: T,
): Promise<boolean> {
  try {
    if ((await params.deleteMessage(messageId)) === false) {
      return false;
    }
  } catch (err) {
    params.warn?.(`${params.warnPrefix}: ${formatErrorMessage(err)}`);
    return false;
  }
  try {
    if (Object.is(params.readMessageId(), messageId)) {
      params.clearMessageId();
    }
    params.onDeleteSuccess?.(messageId);
  } catch (err) {
    params.warn?.(`${params.warnPrefix} after delete: ${formatErrorMessage(err)}`);
  }
  return true;
}

export async function clearFinalizableDraftMessage<T>(
  params: ClearFinalizableDraftMessageParams<T>,
): Promise<void> {
  const messageId = await takeMessageIdAfterStop(params);
  if (!params.isValidMessageId(messageId)) {
    return;
  }
  const deleted = await deleteFinalizableDraftMessage(params, messageId);
  if (!deleted) {
    params.onDeleteFailure?.(messageId);
  }
}

export function createFinalizableDraftLifecycle<TMessageId, TUpdate = string>(
  params: FinalizableDraftLifecycleParams<TMessageId, TUpdate>,
) {
  const controls = createFinalizableDraftStreamControlsForState<TUpdate>(params);
  type Retirement = {
    owner: DeleteFinalizableDraftMessageParams<TMessageId>;
    attempt?: Promise<boolean>;
  };
  const pending = new Map<TMessageId, Retirement>();
  let clearTail = Promise.resolve();
  let generation = 0;
  let discardThroughGeneration = -1;

  const claim = (
    messageId: TMessageId,
    owner: DeleteFinalizableDraftMessageParams<TMessageId>,
  ): Retirement => {
    let retirement = pending.get(messageId);
    if (!retirement) {
      retirement = { owner };
      pending.set(messageId, retirement);
    }
    return retirement;
  };
  const attemptDelete = (messageId: TMessageId, retirement: Retirement): Promise<boolean> => {
    retirement.attempt ??= Promise.resolve().then(async () => {
      try {
        const deleted = await deleteFinalizableDraftMessage(retirement.owner, messageId);
        if (deleted) {
          pending.delete(messageId);
        }
        return deleted;
      } finally {
        retirement.attempt = undefined;
      }
    });
    return retirement.attempt;
  };
  const drainDeletes = async (retainedId?: TMessageId): Promise<boolean> => {
    const visited = new Set<TMessageId>();
    for (const [messageId, retirement] of pending) {
      if (visited.has(messageId) || Object.is(messageId, retainedId)) {
        continue;
      }
      visited.add(messageId);
      await attemptDelete(messageId, retirement);
    }
    return pending.size === 0;
  };
  const retire = async (messageId: TMessageId, options?: { defer?: boolean }): Promise<void> => {
    const retirement = claim(messageId, params);
    if (!options?.defer) {
      await attemptDelete(messageId, retirement);
    }
  };
  const serializeCleanup = (operation: () => Promise<void>): Promise<void> => {
    const cleanupRun = clearTail.catch(() => {}).then(operation);
    clearTail = cleanupRun;
    return cleanupRun;
  };
  const clearWithStop = (
    stopForClear: () => Promise<void>,
    messageIdOwner?: Pick<
      StopAndClearMessageIdParams<TMessageId>,
      "readMessageId" | "clearMessageId"
    >,
  ): Promise<void> => {
    const owner = messageIdOwner ? { ...params, ...messageIdOwner } : params;
    return serializeCleanup(async () => {
      await stopForClear();
      const messageId = owner.readMessageId();
      if (owner.isValidMessageId(messageId)) {
        claim(messageId, owner);
      } else {
        owner.clearMessageId();
      }
      await drainDeletes();
    });
  };
  const stop = (): Promise<void> => {
    const previousClear = clearTail.catch(() => {});
    const stopRun = Promise.allSettled([controls.stop(), previousClear]).then(async ([stopped]) => {
      if (stopped.status === "rejected") {
        throw stopped.reason;
      }
      await drainDeletes(params.readMessageId());
    });
    clearTail = stopRun;
    return stopRun;
  };
  const resetMessage = (throttle: "reset" | "keep" = "reset") => {
    params.clearMessageId();
    controls.loop.resetPending();
    if (throttle === "reset") {
      controls.loop.resetThrottleWindow();
    }
  };
  const reset = (
    mode: "preserve" | "discard" = "preserve",
    throttle: "reset" | "keep" = "reset",
  ) => {
    if (mode === "discard") {
      discardThroughGeneration = generation;
    }
    generation += 1;
    params.state.stopped = false;
    params.state.final = false;
    resetMessage(throttle);
  };
  const createMessage = async (
    send: () => Promise<TMessageId | undefined>,
    publish: (messageId: TMessageId | undefined) => boolean,
    retirementOptions?: { defer?: boolean },
  ): Promise<boolean> => {
    const startedGeneration = generation;
    const messageId = await send();
    if (startedGeneration === generation) {
      return publish(messageId);
    }
    if (startedGeneration <= discardThroughGeneration && params.isValidMessageId(messageId)) {
      await retire(messageId, retirementOptions);
    }
    return true;
  };
  const retireCurrent = async (stopForClear: () => Promise<void>): Promise<void> => {
    const startedGeneration = generation;
    await stopForClear();
    if (startedGeneration !== generation) {
      return;
    }
    const messageId = params.readMessageId();
    params.clearMessageId();
    if (params.isValidMessageId(messageId)) {
      await retire(messageId);
    }
  };
  return {
    ...controls,
    get generation() {
      return generation;
    },
    reset,
    resetMessage,
    createMessage,
    retireCurrent,
    stop,
    clear: () => clearWithStop(controls.stopForClear),
    clearWithStop,
    retire,
    cleanupPending: (prepareCleanup?: () => void) =>
      serializeCleanup(async () => {
        prepareCleanup?.();
        await drainDeletes(params.readMessageId());
      }),
  };
}

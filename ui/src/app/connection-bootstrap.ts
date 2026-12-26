import { createDeferredCore } from "../../../src/shared/deferred.js";

export type ConnectionBootstrapCoordinator = ReturnType<
  typeof createConnectionBootstrapCoordinator
>;

const MAX_CONNECTION_BOOTSTRAP_CONCURRENCY = 2;
const INITIAL_TRANSCRIPT_GRACE_MS = 250;
const MAX_INITIAL_TRANSCRIPT_WAIT_MS = 30_000;
type InitialTranscript = {
  ready: Promise<boolean>;
  discovery?: ReturnType<typeof createDeferredCore<boolean>>;
  discoveryReleased?: boolean;
};
const initialTranscripts = new WeakMap<object, InitialTranscript>();

export function pendingInitialTranscript(client: object, priority?: "discovery") {
  const initial = initialTranscripts.get(client);
  if (initial && priority === "discovery" && !initial.discoveryReleased) {
    initial.discovery ??= createDeferredCore<boolean>();
    return initial.discovery.promise;
  }
  return initial?.ready;
}

const MAX_RECONNECT_PRIORITY_MS = 120_000;
const MAX_RECONNECT_TURNS = 128;
type ReconnectDispatch = {
  owner: object;
  runId: string;
  ready: Promise<boolean>;
  release: () => void;
  sent: () => void;
};

const replies = new WeakMap<
  object,
  {
    promise: Promise<boolean>;
    recovering: boolean;
    runId: string;
    host?: object;
    hold?: { until: number; scope?: ReplyScope };
    release: () => void;
    dispatch?: ReconnectDispatch;
  }
>();
const turnKey = (sessionKey: string, runId: string) => JSON.stringify([sessionKey, runId]);

export function pendingForegroundReply(client: object) {
  return replies.get(client)?.promise;
}

export function pendingReconnectReply(client: object) {
  const reply = replies.get(client);
  return reply?.recovering ? reply.promise : undefined;
}

export function pendingReconnectReplyScope(client: object) {
  const reply = replies.get(client);
  return reply?.recovering ? (reply.hold?.scope ?? reply.promise) : undefined;
}

export function pendingReconnectRunId(client: object, host: object) {
  const reply = replies.get(client);
  return reply?.host === host ? reply.runId : undefined;
}

export function pendingReconnectDispatch(client: object) {
  return replies.get(client)?.dispatch;
}

export function pendingReconnectReplyHold(client: object, host: object, runId: string) {
  const reply = replies.get(client);
  return reply?.host === host && reply.runId === runId ? reply.hold : undefined;
}

export function ownsPendingReconnectReply(client: object, host: object, runId: string): boolean {
  return pendingReconnectReplyHold(client, host, runId) !== undefined;
}

export function releasePendingReconnectReply(client: object, host: object, runId: string): void {
  const reply = replies.get(client);
  if (reply?.host === host && reply.runId === runId) {
    reply.release();
  }
}

type ReplyIdentity = { sessionId: string | null; rosterSessionId?: string | null };
type ReplyScope = ReplyIdentity & { ownerKey: string };

export function reconcileReconnectIdentity(
  observed: ReplyIdentity,
  sessionId: string | null | undefined,
  rosterSessionId?: string | null,
): boolean {
  const current = observed.sessionId ?? sessionId;
  if (sessionId && sessionId !== current) {
    return false;
  }
  if (rosterSessionId && current && rosterSessionId !== current) {
    return sessionId === current && rosterSessionId === observed.rosterSessionId;
  }
  if (rosterSessionId) {
    observed.rosterSessionId = rosterSessionId;
  }
  return true;
}

type ForegroundPane = {
  sessionKey: string;
  client: object | null;
  ready: boolean;
  transcriptPending?: boolean;
  replyHost?: object;
  replyRunId?: () => string | null | undefined;
  replyScope?: () => ReplyScope | undefined;
  unattemptedSend?: (runId: string) => boolean;
};

type QueuedBootstrapTask = {
  promise: Promise<void>;
  background: boolean | "startup";
  started: boolean;
  resolve: () => void;
  run: () => Promise<unknown>;
};

export function createConnectionBootstrapCoordinator() {
  let client: object | null = null;
  let active = 0;
  let foregroundRoute: string | null | undefined = null;
  let foregroundPane: (ForegroundPane & { owner: object }) | undefined;
  let firstConnection = true;
  let initial: { reconcile: () => void; cancel: () => void } | undefined;
  const holdInitialTranscript = (source: object) => {
    const barrier = createDeferredCore<boolean>();
    const gate: InitialTranscript = { ready: barrier.promise };
    initialTranscripts.set(source, gate);
    const until = Date.now() + MAX_INITIAL_TRANSCRIPT_WAIT_MS;
    const finish = (resume: boolean) => {
      clearTimeout(timer);
      initialTranscripts.delete(source);
      initial = undefined;
      gate.discovery?.resolve(resume);
      barrier.resolve(resume);
    };
    let timer = setTimeout(() => finish(true), MAX_INITIAL_TRANSCRIPT_WAIT_MS);
    let resting = false;
    const release = () => {
      const remaining = until - Date.now();
      if (resting && gate.discovery && !gate.discoveryReleased && remaining > 0) {
        gate.discoveryReleased = true;
        gate.discovery.resolve(true);
        timer = setTimeout(() => finish(true), Math.min(remaining, INITIAL_TRANSCRIPT_GRACE_MS));
      } else {
        finish(true);
      }
    };
    return {
      cancel: () => finish(false),
      reconcile: () => {
        if (foregroundRoute === null) {
          finish(true);
          return;
        }
        const settled =
          active === 0 &&
          foregroundPane?.client === source &&
          foregroundPane.sessionKey === foregroundRoute &&
          foregroundPane.ready &&
          !foregroundPane.transcriptPending;
        if (settled !== resting) {
          resting = settled;
          clearTimeout(timer);
          const remaining = Math.max(0, until - Date.now());
          timer = setTimeout(
            release,
            resting ? Math.min(remaining, INITIAL_TRANSCRIPT_GRACE_MS) : remaining,
          );
        }
      },
    };
  };
  const deadlines = new Map<string, number>();
  let priority:
    | {
        owner: object;
        client: object;
        sessionKey: string;
        replyScope?: ReplyScope;
        turn: string;
        finish: (resume: boolean, handoff: boolean) => void;
      }
    | undefined;
  const foregroundRun = (source: object) => {
    if (foregroundPane?.client !== source || foregroundPane.sessionKey !== foregroundRoute) {
      return undefined;
    }
    return foregroundPane.replyRunId?.();
  };
  const foregroundTurn = (source: object) => {
    const runId = foregroundRun(source);
    return runId && foregroundPane && turnKey(foregroundPane.sessionKey, runId);
  };
  const priorityWindow = (source: object) => {
    const turn = foregroundTurn(source);
    if (!turn) {
      return undefined;
    }
    const now = Date.now();
    const prior = deadlines.get(turn);
    if (prior === undefined && deadlines.size >= MAX_RECONNECT_TURNS) {
      return undefined;
    }
    const until = prior ?? now + MAX_RECONNECT_PRIORITY_MS;
    return until > now ? { turn, until, remaining: until - now } : undefined;
  };
  const finishPriority = (resume: boolean, handoff = false) => {
    const previous = priority;
    if (!previous) {
      return;
    }
    replies.delete(previous.client);
    priority = undefined;
    previous.finish(resume, handoff);
  };
  const tasks = new Map<string | object, QueuedBootstrapTask>();
  const foregroundPending = (background: QueuedBootstrapTask["background"] = true) =>
    (priority !== undefined &&
      (background !== "startup" || pendingReconnectReply(priority.client) !== undefined)) ||
    (foregroundRoute !== null &&
      (!foregroundPane?.ready ||
        foregroundPane.client !== client ||
        foregroundPane.sessionKey !== foregroundRoute));

  const drain = () => {
    if (priority) {
      const previous = priority;
      const changedPane = previous.owner !== foregroundPane?.owner;
      const nextScope = foregroundPane?.replyScope?.();
      const nextId = nextScope?.sessionId;
      const nextRosterId = nextScope?.rosterSessionId;
      const previousId = previous.replyScope?.sessionId;
      const changedScope = Boolean(
        previous.replyScope &&
        nextScope &&
        (previous.replyScope.ownerKey !== nextScope.ownerKey ||
          !reconcileReconnectIdentity(previous.replyScope, nextId, nextRosterId)),
      );
      const turn = changedPane || changedScope ? undefined : foregroundTurn(previous.client);
      if (turn === previous.turn && previous.replyScope && !previousId && nextId) {
        previous.replyScope.sessionId = nextId;
      }
      if (turn !== null && turn !== previous.turn) {
        const handoff = Boolean(
          turn &&
          foregroundPane?.sessionKey === previous.sessionKey &&
          foregroundPane.replyHost &&
          replies.get(previous.client)?.host === foregroundPane.replyHost &&
          previous.replyScope &&
          nextScope &&
          (!nextScope.sessionId || previous.replyScope.sessionId === nextScope.sessionId),
        );
        finishPriority(true, handoff);
      }
    }
    for (const [key, task] of tasks) {
      if (!client || active >= MAX_CONNECTION_BOOTSTRAP_CONCURRENCY) {
        return;
      }
      if (task.started || (task.background && foregroundPending(task.background))) {
        continue;
      }
      task.started = true;
      active++;
      initial?.reconcile();
      const finish = () => {
        task.resolve();
        if (tasks.get(key) === task) {
          tasks.delete(key);
          active--;
          drain();
          initial?.reconcile();
        }
      };
      try {
        void task.run().then(finish, finish);
      } catch {
        finish();
      }
    }
  };

  function startPriority(source: object, recovering: boolean, inheritedScope?: ReplyScope) {
    const window = priorityWindow(source);
    const runId = foregroundRun(source);
    if (priority || !foregroundPane || !window || !runId) {
      return;
    }
    if (recovering) {
      deadlines.set(window.turn, window.until);
    }
    const reply = createDeferredCore<boolean>();
    const firstSend =
      recovering && foregroundPane.unattemptedSend?.(runId)
        ? createDeferredCore<boolean>()
        : undefined;
    let firstSendReleased = false;
    let firstSendHandoff: ReconnectDispatch | undefined;
    const releaseFirstSend = () => {
      if (firstSendHandoff) {
        firstSendHandoff.release();
      } else if (!firstSendReleased) {
        firstSendReleased = true;
        firstSend?.resolve(true);
      }
    };
    const settle = () => {
      const current = replies.get(source);
      if (current?.promise !== reply.promise) {
        return;
      }
      delete current.hold;
      drain();
      if (replies.get(source)?.promise === reply.promise) {
        finishPriority(true);
        drain();
      }
    };
    const timer = setTimeout(settle, window.remaining);
    const replyScope = inheritedScope ?? foregroundPane.replyScope?.();
    priority = {
      turn: window.turn,
      client: source,
      sessionKey: foregroundPane.sessionKey,
      replyScope,
      owner: foregroundPane.owner,
      finish: (resume, handoff) => {
        clearTimeout(timer);
        if (handoff) {
          startPriority(source, recovering, replyScope);
        }
        if (firstSend && !firstSendReleased) {
          firstSendHandoff = pendingReconnectDispatch(source);
          firstSendReleased = true;
          firstSend.resolve(firstSendHandoff?.ready ?? resume);
        }
        reply.resolve(pendingForegroundReply(source) ?? resume);
      },
    };
    replies.set(source, {
      promise: reply.promise,
      recovering,
      runId,
      host: foregroundPane.replyHost,
      hold: { until: window.until, scope: replyScope },
      release: () => {
        if (replies.get(source)?.promise === reply.promise) {
          deadlines.delete(window.turn);
          settle();
        }
      },
      dispatch: firstSend
        ? {
            owner: foregroundPane.owner,
            runId,
            ready: firstSend.promise,
            release: releaseFirstSend,
            sent: () => {
              const current = replies.get(source);
              if (current?.promise === reply.promise) {
                delete current.dispatch;
                releaseFirstSend();
              }
            },
          }
        : undefined,
    });
  }

  const reset = (retainBudget = false) => {
    initial?.cancel();
    finishPriority(false);
    if (!retainBudget) {
      deadlines.clear();
    }
    client = null;
    active = 0;
    foregroundPane = undefined;
    for (const task of tasks.values()) {
      if (!task.started) {
        task.resolve();
      }
    }
    tasks.clear();
  };

  return {
    reset,
    waitingForReply: (source: object) => priorityWindow(source) !== undefined,
    prioritizeReconnect(this: void, source: object, sent?: { host: object; runId: string }) {
      if (sent) {
        if (
          client !== source ||
          foregroundPane?.replyHost !== sent.host ||
          foregroundRun(source) !== sent.runId
        ) {
          return;
        }
        if (priority) {
          drain();
        }
      }
      startPriority(source, !sent);
    },
    completeReply(this: void, sessionKeys: readonly string[], runId: string) {
      if (!deadlines.size) {
        return;
      }
      for (const key of sessionKeys) {
        const turn = turnKey(key, runId);
        if (priority?.turn === turn && replies.get(priority.client)?.host) {
          continue;
        }
        deadlines.delete(turn);
        if (priority?.turn === turn) {
          finishPriority(true);
          drain();
        }
      }
    },
    reconcileReply(this: void, owner: object) {
      if (priority?.owner === owner) {
        drain();
      }
    },
    cancelQueued(this: void, key: string | object) {
      const task = tasks.get(key);
      if (task && !task.started) {
        tasks.delete(key);
        task.resolve();
      }
    },
    get foregroundReady() {
      return !foregroundPending();
    },
    synchronize(this: void, params: { client: object | null; connected: boolean }) {
      const nextClient = params.connected ? params.client : null;
      if (!nextClient || (client && client !== nextClient)) {
        reset(params.client !== null && (!client || client === params.client));
      }
      client = nextClient;
      if (firstConnection && client) {
        firstConnection = false;
        if (foregroundRoute !== null && !priority) {
          initial = holdInitialTranscript(client);
          initial.reconcile();
        }
      }
      drain();
    },
    setForegroundRoute(this: void, sessionKey: string | null | undefined) {
      foregroundRoute = sessionKey;
      initial?.reconcile();
      drain();
    },
    setForegroundPane(this: void, owner: object, state: ForegroundPane | null) {
      if (state && (foregroundRoute === undefined || state.sessionKey === foregroundRoute)) {
        foregroundPane = { owner, ...state };
      } else if (!state && foregroundPane?.owner === owner) {
        foregroundPane = undefined;
      }
      initial?.reconcile();
      drain();
    },
    run(
      this: void,
      key: string | object,
      task: () => Promise<unknown>,
      options?: { background?: QueuedBootstrapTask["background"] },
    ) {
      const current = tasks.get(key);
      if (current) {
        return current.promise;
      }
      const completion = createDeferredCore();
      tasks.set(key, {
        ...completion,
        run: task,
        started: false,
        background: options?.background ?? false,
      });
      drain();
      return completion.promise;
    },
  };
}

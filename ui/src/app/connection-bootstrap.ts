import { createDeferredCore } from "../../../src/shared/deferred.js";

export type ConnectionBootstrapCoordinator = ReturnType<
  typeof createConnectionBootstrapCoordinator
>;

const MAX_CONNECTION_BOOTSTRAP_CONCURRENCY = 2;
const MAX_RECONNECT_PRIORITY_MS = 120_000;
const MAX_RECONNECT_TURNS = 128;
const replies = new WeakMap<object, Promise<boolean>>();
const turnKey = (sessionKey: string, runId: string) => JSON.stringify([sessionKey, runId]);

export function pendingReconnectReply(client: object) {
  return replies.get(client);
}

type ForegroundPane = {
  sessionKey: string;
  client: object | null;
  ready: boolean;
  replyRunId?: () => string | null | undefined;
};

type QueuedBootstrapTask = {
  promise: Promise<void>;
  background: boolean;
  started: boolean;
  resolve: () => void;
  run: () => Promise<unknown>;
};

export function createConnectionBootstrapCoordinator() {
  let client: object | null = null;
  let active = 0;
  let foregroundRoute: string | null | undefined = null;
  let foregroundPane: (ForegroundPane & { owner: object }) | undefined;
  const deadlines = new Map<string, number>();
  let priority:
    | { owner: object; client: object; turn: string; finish: (resume: boolean) => void }
    | undefined;
  const foregroundTurn = (source: object) => {
    if (foregroundPane?.client !== source || foregroundPane.sessionKey !== foregroundRoute) {
      return undefined;
    }
    const runId = foregroundPane.replyRunId?.();
    return runId && turnKey(foregroundPane.sessionKey, runId);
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
  const finishPriority = (resume: boolean) => {
    if (priority) {
      replies.delete(priority.client);
      priority.finish(resume);
      priority = undefined;
    }
  };
  const tasks = new Map<string | object, QueuedBootstrapTask>();
  const foregroundPending = () =>
    priority !== undefined ||
    (foregroundRoute !== null &&
      (!foregroundPane?.ready ||
        foregroundPane.client !== client ||
        foregroundPane.sessionKey !== foregroundRoute));

  const drain = () => {
    if (priority) {
      const changedPane = priority.owner !== foregroundPane?.owner;
      const turn = changedPane ? undefined : foregroundTurn(priority.client);
      if (changedPane || (turn !== null && turn !== priority.turn)) {
        finishPriority(true);
      }
    }
    for (const [key, task] of tasks) {
      if (!client || active >= MAX_CONNECTION_BOOTSTRAP_CONCURRENCY) {
        return;
      }
      if (task.started || (foregroundPending() && task.background)) {
        continue;
      }
      task.started = true;
      active++;
      const finish = () => {
        task.resolve();
        if (tasks.get(key) === task) {
          tasks.delete(key);
          active--;
          drain();
        }
      };
      try {
        void task.run().then(finish, finish);
      } catch {
        finish();
      }
    }
  };

  const reset = (retainBudget = false) => {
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
    prioritizeReconnect(this: void, source: object) {
      const window = priorityWindow(source);
      if (priority || !foregroundPane || !window) {
        return;
      }
      deadlines.set(window.turn, window.until);
      const reply = createDeferredCore<boolean>();
      const timer = setTimeout(() => {
        finishPriority(true);
        drain();
      }, window.remaining);
      priority = {
        turn: window.turn,
        client: source,
        owner: foregroundPane.owner,
        finish: (resume) => {
          clearTimeout(timer);
          reply.resolve(resume);
        },
      };
      replies.set(source, reply.promise);
    },
    completeReply(this: void, sessionKeys: readonly string[], runId: string) {
      if (!deadlines.size) {
        return;
      }
      for (const key of sessionKeys) {
        const turn = turnKey(key, runId);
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
      drain();
    },
    setForegroundRoute(this: void, sessionKey: string | null | undefined) {
      foregroundRoute = sessionKey;
      drain();
    },
    setForegroundPane(this: void, owner: object, state: ForegroundPane | null) {
      if (state && (foregroundRoute === undefined || state.sessionKey === foregroundRoute)) {
        foregroundPane = { owner, ...state };
      } else if (!state && foregroundPane?.owner === owner) {
        foregroundPane = undefined;
      }
      drain();
    },
    run(
      this: void,
      key: string | object,
      task: () => Promise<unknown>,
      options?: { background?: boolean },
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
        background: options?.background === true,
      });
      drain();
      return completion.promise;
    },
  };
}

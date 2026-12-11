/** Coordinates automatic Control UI bootstrap work for one Gateway connection epoch. */
import { createDeferredCore } from "../../../src/shared/deferred.js";

export type ConnectionBootstrapCoordinator = ReturnType<
  typeof createConnectionBootstrapCoordinator
>;

const MAX_CONNECTION_BOOTSTRAP_CONCURRENCY = 2;

type QueuedBootstrapTask = {
  promise: Promise<void>;
  background: boolean;
  started: boolean;
  resolve: () => void;
  run: () => Promise<unknown>;
};

/** Owns the queue and clears pending work when its connection ends. */
export function createConnectionBootstrapCoordinator(afterPaint?: (ready: () => void) => void) {
  let client: object | null = null;
  let active = 0;
  let foregroundRoute: string | null | undefined = null;
  let foregroundPane:
    | { owner: object; sessionKey: string; client: object | null; ready: boolean }
    | undefined;
  const tasks = new Map<string | object, QueuedBootstrapTask>();
  const foregroundPending = () =>
    foregroundRoute !== null &&
    (!foregroundPane?.ready ||
      foregroundPane.client !== client ||
      foregroundPane.sessionKey !== foregroundRoute);

  let paintedPane: typeof foregroundPane;
  let waitingForPaint: typeof foregroundPane;
  const drain = () => {
    const pane = foregroundPane;
    const paintPending = afterPaint && foregroundRoute !== null && pane && pane !== paintedPane;
    if (paintPending && !foregroundPending() && waitingForPaint !== pane) {
      waitingForPaint = pane;
      afterPaint(() => {
        if (foregroundPane === pane) {
          paintedPane = pane;
          drain();
        }
      });
    }
    // The map owns both ordering and deduplication; route prerequisites can pass held bulk jobs.
    for (const [key, task] of tasks) {
      if (
        !client ||
        active >=
          (afterPaint && foregroundRoute !== null ? 1 : MAX_CONNECTION_BOOTSTRAP_CONCURRENCY)
      ) {
        return;
      }
      if (task.started || (task.background && (foregroundPending() || paintPending))) {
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

  const reset = () => {
    client = null;
    active = 0;
    foregroundPane = paintedPane = waitingForPaint = undefined;
    for (const task of tasks.values()) {
      if (!task.started) {
        task.resolve();
      }
    }
    tasks.clear();
  };

  return {
    reset,
    /** Retiring a caller releases only its unstarted work, never an active slot. */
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
        reset();
      }
      client = nextClient;
      drain();
    },
    /** Undefined is unresolved native navigation; null leaves background work unblocked. */
    setForegroundRoute(this: void, sessionKey: string | null | undefined) {
      foregroundRoute = sessionKey;
      drain();
    },
    setForegroundPane(
      this: void,
      owner: object,
      state: { sessionKey: string; client: object | null; ready: boolean } | null,
    ) {
      if (state && (foregroundRoute === undefined || state.sessionKey === foregroundRoute)) {
        if (
          foregroundPane?.owner !== owner ||
          foregroundPane.sessionKey !== state.sessionKey ||
          foregroundPane.client !== state.client ||
          foregroundPane.ready !== state.ready
        ) {
          foregroundPane = { owner, ...state };
        }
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

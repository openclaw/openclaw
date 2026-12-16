import { randomUUID } from "node:crypto";
import { createDeferred } from "openclaw/plugin-sdk/concurrency-runtime";
import type { PluginStateKeyedStore } from "openclaw/plugin-sdk/plugin-state-runtime";
import type { PluginRuntime } from "openclaw/plugin-sdk/runtime-store";
import { truncateUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";
import { raceWithTimeout } from "openclaw/plugin-sdk/time-runtime";
import {
  A2aProtocolError,
  type A2aListTasksParams,
  type A2aMessageRecord,
  type A2aTaskRecord,
} from "./protocol.js";

const A2A_TERMINAL_MAX_TASKS = 500;
const A2A_TERMINAL_RETENTION_MS = 24 * 60 * 60 * 1000;
const A2A_ERROR_MAX_LENGTH = 512;

type StoredTerminalTask = {
  task: A2aTaskRecord;
  ownerPeer: string;
  messageKey: string;
  finishedAt: number;
};

type TerminalStore = Pick<PluginStateKeyedStore<StoredTerminalTask, 2>, "entries" | "register">;

export function openTerminalStore(runtime: PluginRuntime, accountId: string): TerminalStore {
  return runtime.state.openKeyedStoreV2<StoredTerminalTask>({
    namespace: `a2a-terminal-${accountId}`,
    maxEntries: A2A_TERMINAL_MAX_TASKS,
    defaultTtlMs: A2A_TERMINAL_RETENTION_MS,
  });
}

type A2aTaskWaiter = (task: A2aTaskRecord) => void;

function isTerminalTask(task: A2aTaskRecord): boolean {
  return [
    "TASK_STATE_COMPLETED",
    "TASK_STATE_FAILED",
    "TASK_STATE_CANCELED",
    "TASK_STATE_REJECTED",
  ].includes(task.status.state);
}

function createStatusMessage(contextId: string, text: string): A2aMessageRecord {
  return {
    messageId: randomUUID(),
    contextId,
    role: "ROLE_AGENT",
    parts: [{ text: truncateUtf16Safe(text, A2A_ERROR_MAX_LENGTH) }],
  };
}

function readA2aPageToken(token: string | undefined, scope: string): string | undefined {
  if (!token) {
    return undefined;
  }
  try {
    const value: unknown = JSON.parse(Buffer.from(token, "base64url").toString("utf8"));
    if (
      typeof value === "object" &&
      value !== null &&
      "scope" in value &&
      value.scope === scope &&
      "after" in value &&
      typeof value.after === "string"
    ) {
      return value.after;
    }
  } catch {}
  throw new A2aProtocolError(-32602, "Invalid page token for this request");
}

function createA2aPageToken(scope: string, after: string): string {
  return Buffer.from(JSON.stringify({ scope, after })).toString("base64url");
}

function normalizedTimestamp(value: string): string {
  const seconds = new Date(value).toISOString().replace(/\.\d{3}Z$/, "");
  const fraction = (value.match(/\.(\d+)/)?.[1] ?? "").replace(/0+$/, "");
  return `${seconds}.${fraction}`;
}

export class A2aTaskStore {
  readonly #tasks = new Map<string, A2aTaskRecord>();
  readonly #taskOwners = new Map<string, string>();
  readonly #messageTasks = new Map<string, A2aTaskRecord>();
  readonly #taskMessageKeys = new Map<string, string>();
  readonly #terminalTasks = new Map<string, number>();
  readonly #waiters = new Map<string, Set<A2aTaskWaiter>>();

  readonly #writes = new Map<string, Promise<A2aTaskRecord | undefined>>();

  #lastFinishKey = 0;

  constructor(private readonly terminalStore: TerminalStore) {}

  async restore(): Promise<void> {
    const entries = await this.terminalStore.entries();
    for (const { key, value } of entries) {
      const { task, ownerPeer, messageKey, finishedAt } = value;
      const finishKey = Number(key.split(":")[0]);
      if (!Number.isSafeInteger(finishKey) || finishKey < 0) {
        throw new Error("Invalid persisted A2A terminal task key");
      }
      this.#lastFinishKey = Math.max(this.#lastFinishKey, finishKey);
      if (!key.endsWith(`:${task.id}`) || !isTerminalTask(task) || !Number.isFinite(finishedAt)) {
        throw new Error("Invalid persisted A2A terminal task");
      }
      this.#tasks.set(task.id, task);
      this.#taskOwners.set(task.id, ownerPeer);
      this.#messageTasks.set(messageKey, task);
      this.#taskMessageKeys.set(task.id, messageKey);
      this.#terminalTasks.set(task.id, finishedAt);
    }
    this.#pruneTerminalTasks();
  }

  create(contextId: string, ownerPeer: string, messageId: string): A2aTaskRecord {
    this.#pruneTerminalTasks();
    const messageKey = JSON.stringify([ownerPeer, messageId]);
    const existing = this.#messageTasks.get(messageKey);
    if (existing) {
      return existing;
    }
    const task: A2aTaskRecord = {
      id: randomUUID(),
      contextId,
      status: { state: "TASK_STATE_SUBMITTED", timestamp: new Date().toISOString() },
      artifacts: [],
      history: [],
    };
    this.#tasks.set(task.id, task);
    this.#taskOwners.set(task.id, ownerPeer);
    this.#messageTasks.set(messageKey, task);
    this.#taskMessageKeys.set(task.id, messageKey);
    return task;
  }

  get(taskId: string, ownerPeer: string): A2aTaskRecord | undefined {
    this.#pruneTerminalTasks();
    if (this.#taskOwners.get(taskId) !== ownerPeer) {
      return undefined;
    }
    return this.#tasks.get(taskId);
  }

  list(ownerPeer: string, params: A2aListTasksParams, maxResultBytes: number) {
    this.#pruneTerminalTasks();
    const status = params.status === "TASK_STATE_UNSPECIFIED" ? undefined : params.status;
    const minimumTimestamp = params.statusTimestampAfter
      ? normalizedTimestamp(params.statusTimestampAfter)
      : undefined;
    const scope = JSON.stringify([
      ownerPeer,
      params.contextId || null,
      status ?? null,
      minimumTimestamp ?? null,
    ]);
    const after = readA2aPageToken(params.pageToken, scope);
    const matching = [...this.#tasks.values()]
      .filter(
        (task) =>
          this.#taskOwners.get(task.id) === ownerPeer &&
          (!params.contextId || task.contextId === params.contextId) &&
          (!status || task.status.state === status) &&
          (minimumTimestamp === undefined ||
            normalizedTimestamp(task.status.timestamp) >= minimumTimestamp),
      )
      .map((task) => ({ task, key: `${new Date(task.status.timestamp).toISOString()}/${task.id}` }))
      .toSorted((a, b) => (a.key > b.key ? -1 : a.key < b.key ? 1 : 0));
    const remaining = matching.filter((entry) => after === undefined || entry.key < after);
    const page = {
      tasks: [] as (Omit<A2aTaskRecord, "artifacts" | "history"> &
        Partial<Pick<A2aTaskRecord, "artifacts" | "history">>)[],
      nextPageToken: "",
      pageSize: params.pageSize,
      totalSize: matching.length,
    };
    let taskBytes = 0;
    for (const { task, key } of remaining.slice(0, params.pageSize)) {
      const { artifacts, history, ...record } = task;
      const projected = {
        ...record,
        ...(params.includeArtifacts ? { artifacts } : {}),
        ...(params.historyLength === 0
          ? {}
          : {
              history:
                params.historyLength === undefined ? history : history.slice(-params.historyLength),
            }),
      };
      const nextPageToken =
        remaining.length > page.tasks.length + 1 ? createA2aPageToken(scope, key) : "";
      const size = Buffer.byteLength(JSON.stringify(projected));
      const envelopeBytes = Buffer.byteLength(
        JSON.stringify({ ...page, tasks: [], nextPageToken }),
      );
      if (
        page.tasks.length > 0 &&
        envelopeBytes + taskBytes + size + page.tasks.length > maxResultBytes
      ) {
        break;
      }
      taskBytes += size;
      page.tasks.push(structuredClone(projected));
      page.nextPageToken = nextPageToken;
    }
    return page;
  }

  start(taskId: string): A2aTaskRecord | undefined {
    const task = this.#tasks.get(taskId);
    if (task?.status.state !== "TASK_STATE_SUBMITTED") {
      return undefined;
    }
    task.status = { state: "TASK_STATE_WORKING", timestamp: new Date().toISOString() };
    return task;
  }

  async complete(taskId: string, text: string | undefined): Promise<A2aTaskRecord | undefined> {
    const task = this.#tasks.get(taskId);
    if (!task || isTerminalTask(task)) {
      return task;
    }
    const terminal = { ...task };
    if (text?.trim()) {
      terminal.artifacts = [{ artifactId: randomUUID(), parts: [{ text }] }];
    }
    terminal.status = {
      state: "TASK_STATE_COMPLETED",
      timestamp: new Date().toISOString(),
      ...(!text?.trim()
        ? { message: createStatusMessage(task.contextId, "Agent completed without reply text") }
        : {}),
    };
    return this.#finishTask(task, terminal);
  }

  async fail(taskId: string, error: unknown): Promise<A2aTaskRecord | undefined> {
    const reason = error instanceof Error ? error.message : String(error);
    return this.#finishWithMessage(taskId, "TASK_STATE_FAILED", reason);
  }

  async reject(taskId: string, reason: string): Promise<A2aTaskRecord | undefined> {
    return this.#finishWithMessage(taskId, "TASK_STATE_REJECTED", reason);
  }

  wait(task: A2aTaskRecord, timeoutMs: number): Promise<A2aTaskRecord> {
    if (isTerminalTask(task)) {
      return Promise.resolve(task);
    }
    const taskId = task.id;
    const completed = createDeferred<A2aTaskRecord>();
    const waiters = this.#waiters.get(taskId) ?? new Set<A2aTaskWaiter>();
    waiters.add(completed.resolve);
    this.#waiters.set(taskId, waiters);
    return raceWithTimeout(completed.promise, timeoutMs, () => task).finally(() => {
      waiters.delete(completed.resolve);
      if (waiters.size === 0) {
        this.#waiters.delete(taskId);
      }
    });
  }

  async stop(): Promise<void> {
    const results = await Promise.allSettled(
      [...this.#tasks.values()].map((task) =>
        this.fail(task.id, "A2A channel stopped before completing the task"),
      ),
    );
    const failure = results.find((result) => result.status === "rejected");
    if (failure?.status === "rejected") {
      throw failure.reason;
    }
    this.#writes.clear();
    this.#messageTasks.clear();
    this.#taskMessageKeys.clear();
    this.#terminalTasks.clear();
    this.#taskOwners.clear();
    this.#tasks.clear();
  }

  async #finishWithMessage(
    taskId: string,
    state: "TASK_STATE_FAILED" | "TASK_STATE_REJECTED",
    reason: string,
  ): Promise<A2aTaskRecord | undefined> {
    const task = this.#tasks.get(taskId);
    if (!task || isTerminalTask(task)) {
      return task;
    }
    const terminal = { ...task };
    terminal.status = {
      state,
      timestamp: new Date().toISOString(),
      message: createStatusMessage(task.contextId, reason),
    };
    return this.#finishTask(task, terminal);
  }

  #finishTask(task: A2aTaskRecord, terminal: A2aTaskRecord): Promise<A2aTaskRecord | undefined> {
    const existing = this.#writes.get(task.id);
    if (existing) {
      return existing;
    }
    const finishedAt = Date.now();
    this.#lastFinishKey = Math.max(finishedAt, this.#lastFinishKey + 1);
    const key = `${String(this.#lastFinishKey).padStart(16, "0")}:${task.id}`;
    const write = (async () => {
      try {
        await this.terminalStore.register(
          key,
          {
            task: terminal,
            ownerPeer: this.#taskOwners.get(task.id)!,
            messageKey: this.#taskMessageKeys.get(task.id)!,
            finishedAt,
          },
          { ttlMs: Math.max(1, finishedAt + A2A_TERMINAL_RETENTION_MS - Date.now()) },
        );
      } catch (error) {
        if (
          !(error instanceof Error) ||
          !("code" in error) ||
          (error.code !== "PLUGIN_STATE_LIMIT_EXCEEDED" &&
            error.code !== "PLUGIN_STATE_INVALID_INPUT")
        ) {
          throw error;
        }
        terminal.status = {
          state: "TASK_STATE_FAILED",
          timestamp: new Date().toISOString(),
          message: createStatusMessage(
            task.contextId,
            `A2A terminal result could not be stored; it will not survive a Gateway restart (${error.code})`,
          ),
        };
      }
      Object.assign(task, terminal);
      this.#terminalTasks.set(task.id, finishedAt);
      const waiters = this.#waiters.get(task.id);
      this.#waiters.delete(task.id);
      for (const resolve of waiters ?? []) {
        resolve(task);
      }
      this.#pruneTerminalTasks();
      return task;
    })();
    this.#writes.set(task.id, write);
    return write;
  }

  #pruneTerminalTasks(): void {
    const expiresBefore = Date.now() - A2A_TERMINAL_RETENTION_MS;
    for (const [taskId, finishedAt] of this.#terminalTasks) {
      if (finishedAt > expiresBefore && this.#terminalTasks.size <= A2A_TERMINAL_MAX_TASKS) {
        break;
      }
      const messageKey = this.#taskMessageKeys.get(taskId);
      if (messageKey !== undefined) {
        this.#messageTasks.delete(messageKey);
        this.#taskMessageKeys.delete(taskId);
      }
      this.#writes.delete(taskId);
      this.#terminalTasks.delete(taskId);
      this.#taskOwners.delete(taskId);
      this.#tasks.delete(taskId);
    }
  }
}

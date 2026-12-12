import { expect, onTestFinished, vi } from "vitest";
import type { InternalSessionEntry } from "../config/sessions.js";
import type { SessionOrigin } from "../config/sessions/types.js";
import type { SqliteWorkerCommand } from "../infra/sqlite-worker-contract.js";
import type { SqliteWorkerAdmissionFactory } from "../infra/sqlite-worker-operation-admission.js";
import { normalizeLegacySessionEntryDelivery } from "../infra/state-migrations.legacy-session-store.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import type { SessionInboxRow } from "../sessions/session-inbox.kernel.js";
import type { OpenClawStateWorkerOperations } from "../state/openclaw-state-worker-contract.js";
import type { DomainScope } from "../state/openclaw-state-worker-store.types.js";
import type { DeliveryContext } from "../utils/delivery-context.types.js";
import type { AgentInternalEvent } from "./internal-events.js";
import { projectSubagentRunForSessionList } from "./subagents/registry/subagent-delivery-state.js";
import type { RegisterSubagentRunParams } from "./subagents/registry/subagent-registry-run-launch-record.js";
import type * as RegistryState from "./subagents/registry/subagent-registry-state.js";
import type { SubagentRunRecord } from "./subagents/registry/subagent-registry.types.js";

/** Worker commands use a closed discriminant; generic execute callers retain correlated inputs. */
type WorkerCommand = SqliteWorkerCommand<OpenClawStateWorkerOperations>;
export function isSubagentRegistryWriteCommand(
  command: Parameters<DomainScope["execute"]>[0],
): command is Extract<WorkerCommand, { type: "subagents.persistChanges" }> {
  return command.type === "subagents.persistChanges";
}

type GatewayRequest = { method?: string };
type GatewayResponse<TRequest, TResult> =
  | TResult
  | Promise<TResult>
  | Error
  | ((request: TRequest) => TResult | Promise<TResult>);

export function mockGatewayMethods<TRequest extends GatewayRequest, TResult>(
  mock: { mockImplementation(impl: (request: TRequest) => Promise<TResult>): unknown },
  responses: Record<string, GatewayResponse<TRequest, TResult>>,
  fallback = {} as TResult,
): void {
  mock.mockImplementation(async (request) => {
    const response =
      request.method === undefined ? fallback : (responses[request.method] ?? fallback);
    if (response instanceof Error) {
      throw response;
    }
    if (typeof response === "function") {
      const handler = response as (request: TRequest) => TResult | Promise<TResult>;
      return await handler(request);
    }
    return response;
  });
}

export type MockSubagentRegistryRows = (
  rows: Map<string, SubagentRunRecord>,
  runIds: readonly string[],
) => void | Promise<void>;

/** Policy fixtures supply commit facts; native delivery is covered by real-worker tests. */
export async function acknowledgeMockSubagentRegistryWrite(
  createAdmission: SqliteWorkerAdmissionFactory | undefined,
  writeId: string,
): Promise<void> {
  if (!createAdmission) {
    throw new Error("Registry policy fixture requires a native receipt consumer");
  }
  const { admission } = createAdmission({ settled: Promise.resolve({ kind: "completed" }) });
  Object.defineProperty(admission, "committed", { value: { facts: { writeId, notices: [] } } });
  await admission.finish();
}

/** Policy fixtures retain the real row owner and stub only the worker transport ACK. */
export async function configureMockSubagentRegistryPersistence(methods: {
  persistRegistryRows: MockSubagentRegistryRows;
}) {
  const worker = await import("../state/openclaw-state-worker-store.js");
  const { rowToSubagentRunRecord } =
    await import("./subagents/registry/subagent-registry.store.codec.js");
  const original = worker.runOpenClawStateWorkerOperation;
  // The registry write is stubbed, so the inbox rows it would commit live here.
  const inbox: SessionInboxRow[] = [];
  const executeInbox = (command: WorkerCommand): { handled: boolean; value?: unknown } => {
    const open = () => inbox.filter((row) => row.state !== "delivered");
    switch (command.type) {
      case "sessionInbox.listOpen":
        return {
          handled: true,
          value: open().filter((row) => row.targetSessionKey === command.input.targetSessionKey),
        };
      case "sessionInbox.listOpenTargets":
        return { handled: true, value: [...new Set(open().map((row) => row.targetSessionKey))] };
      case "sessionInbox.mark":
        for (const row of inbox) {
          if (command.input.ids.includes(row.id) && command.input.state) {
            row.state = command.input.state;
          }
        }
        return { handled: true };
      case "sessionInbox.prune":
        return { handled: true };
      default:
        return { handled: false };
    }
  };
  const originalExecute = worker.executeOpenClawStateWorker;
  const executeSpy = vi
    .spyOn(worker, "executeOpenClawStateWorker")
    .mockImplementation(async (context, command) => {
      // SAFETY: the closed worker command union is re-narrowed by executeInbox.
      const reply = executeInbox(command as WorkerCommand);
      return reply.handled ? (reply.value as never) : originalExecute(context, command);
    });
  onTestFinished(() => executeSpy.mockRestore());
  const spy = vi
    .spyOn(worker, "runOpenClawStateWorkerOperation")
    .mockImplementation(async (context, operation, options) => {
      context.admission.assertCurrent();
      options?.assertCurrent?.();
      return operation({
        execute: vi.fn().mockImplementation(async (command: WorkerCommand) => {
          const inboxReply = executeInbox(command);
          if (inboxReply.handled) {
            return inboxReply.value;
          }
          if (command.type !== "subagents.persistChanges") {
            return original(context, (scope) => scope.execute(command), options);
          }
          const write = command.input;
          for (const row of write.inboxRows ?? []) {
            if (!inbox.some((existing) => existing.idempotencyKey === row.idempotencyKey)) {
              inbox.push({
                ...row,
                id: inbox.length + 1,
                state: row.state ?? "pending",
                createdAt: Date.now(),
                attempts: 0,
                nextAttemptAt: null,
              });
            }
          }
          const rows = new Map(
            write.values.map((row) => {
              if (typeof row.payload_json !== "string") {
                throw new Error("Registry fixture write is missing its payload");
              }
              const entry = rowToSubagentRunRecord({
                ...row,
                payload_json: row.payload_json,
                controller_session_key: row.controller_session_key ?? null,
                controller_store_path: row.controller_store_path ?? null,
                requester_store_path: row.requester_store_path ?? null,
              });
              if (!entry) {
                throw new Error("Registry fixture write has an invalid payload");
              }
              return [row.run_id, entry] as const;
            }),
          );
          await methods.persistRegistryRows(rows, [...rows.keys(), ...write.deleteRunIds]);
          options?.assertCurrent?.();
          await acknowledgeMockSubagentRegistryWrite(options?.createAdmission, write.writeId);
          return undefined;
        }),
      });
    });
  onTestFinished(() => spy.mockRestore());
  return spy;
}

export function createSubagentStateMock(
  publishCommittedRows: typeof RegistryState.publishSubagentRunsAfterAtomicStore,
) {
  return {
    // Policy fixtures supply retained rows in memory; worker custody uses the real state owner.
    getSubagentSessionListRunsSnapshotForRead: (runs: Map<string, SubagentRunRecord>) =>
      new Map([...runs].map(([id, entry]) => [id, projectSubagentRunForSessionList(entry)])),
    withSubagentRunReadSnapshot: (async (runs, select, consume) => {
      await Promise.resolve();
      const selected = select(new Map(runs));
      const runIds = new Set(selected.runIds);
      const sessionKeys = new Set(selected.sessionKeys);
      return consume(
        selected,
        new Map(
          [...runs].filter(
            ([runId, entry]) =>
              runIds.has(runId) ||
              sessionKeys.has(entry.requesterSessionKey.trim()) ||
              Boolean(
                entry.controllerSessionKey && sessionKeys.has(entry.controllerSessionKey.trim()),
              ),
          ),
        ),
      );
    }) satisfies typeof RegistryState.withSubagentRunReadSnapshot,
    publishSubagentRunsAfterAtomicStore: publishCommittedRows,
  };
}

export type SessionEntryFixture = Partial<InternalSessionEntry> & {
  channel?: string;
  deliveryContext?: DeliveryContext;
  origin?: SessionOrigin;
  lastChannel?: string;
  lastTo?: string;
  lastAccountId?: string;
  lastThreadId?: string | number;
};

export function createSessionEntry(overrides: SessionEntryFixture = {}): InternalSessionEntry {
  return normalizeLegacySessionEntryDelivery({
    sessionId: "sess-child",
    updatedAt: 1,
    ...overrides,
  } as InternalSessionEntry);
}

export type SubagentRunParamsOverrides = Pick<RegisterSubagentRunParams, "runId"> &
  Partial<RegisterSubagentRunParams>;

export function createSubagentRunParams(
  overrides: SubagentRunParamsOverrides,
): RegisterSubagentRunParams {
  return {
    childSessionKey: "agent:main:subagent:child",
    childAgentId: parseAgentSessionKey(overrides.childSessionKey)?.agentId ?? "main",
    sessionEntry: { sessionId: "sess-child" },
    requesterSessionKey: "agent:main:main",
    requesterDisplayKey: "main",
    task: overrides.runId,
    cleanup: "keep",
    ...overrides,
  };
}

export type SubagentRunRecordOverrides = Pick<SubagentRunRecord, "runId"> &
  Partial<Omit<SubagentRunRecord, "delivery" | "execution">> & {
    delivery?: unknown;
    execution?: SubagentRunRecord["execution"];
    startedAt?: number;
    endedAt?: number;
    outcome?: SubagentRunRecord["execution"]["outcome"];
  };

export function createSubagentRunRecord(overrides: SubagentRunRecordOverrides): SubagentRunRecord {
  const { startedAt, endedAt, outcome, execution, ...record } = overrides;
  return {
    childSessionKey: "agent:main:subagent:child",
    requesterSessionKey: "agent:main:main",
    requesterDisplayKey: "main",
    task: overrides.runId,
    cleanup: "keep",
    createdAt: Date.now(),
    completion: { required: overrides.expectsCompletionMessage === true },
    delivery: { status: overrides.expectsCompletionMessage === false ? "not_required" : "pending" },
    ...record,
    execution:
      execution ??
      (typeof endedAt === "number"
        ? { status: "terminal", startedAt, endedAt, outcome }
        : { status: "running", startedAt }),
  } as SubagentRunRecord;
}

type TaskCompletionEvent = Extract<AgentInternalEvent, { type: "task_completion" }>;

function createTaskCompletionEvent(
  overrides: Partial<TaskCompletionEvent> = {},
): TaskCompletionEvent {
  return {
    type: "task_completion",
    source: "subagent",
    childSessionKey: "agent:worker:subagent:child",
    announceType: "subagent task",
    taskLabel: "direct completion smoke",
    status: "ok",
    statusLabel: "completed successfully",
    result: "child completion output",
    replyInstruction: "Summarize the result.",
    ...overrides,
  };
}

export const taskCompletionEvents = (overrides: Partial<TaskCompletionEvent> = {}) => [
  createTaskCompletionEvent(overrides),
];

export const musicCompletionEvents = (overrides: Partial<TaskCompletionEvent> = {}) =>
  taskCompletionEvents({
    source: "music_generation",
    childSessionKey: "music_generate:task-123",
    childSessionId: "task-123",
    announceType: "music generation task",
    taskLabel: "night-drive synthwave",
    result: "Generated 1 track.\nMEDIA:/tmp/generated-night-drive.mp3",
    mediaUrls: ["/tmp/generated-night-drive.mp3"],
    replyInstruction: "Deliver the generated music.",
    ...overrides,
  });

export const imageCompletionEvents = (overrides: Partial<TaskCompletionEvent> = {}) =>
  taskCompletionEvents({
    source: "image_generation",
    childSessionKey: "image_generate:task-123",
    childSessionId: "task-123",
    announceType: "image generation task",
    taskLabel: "daily media",
    result: "Generated 1 image.\nMEDIA:/tmp/generated-daily.png",
    mediaUrls: ["/tmp/generated-daily.png"],
    replyInstruction: "Deliver the generated image through the requester run.",
    ...overrides,
  });

export const waitForFast = <T>(callback: () => T | Promise<T>) =>
  vi.waitFor(callback, { timeout: 1_000, interval: 1 });

export function expectRecord(value: unknown, label = "record"): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`expected ${label} to be an object`);
  }
  return value as Record<string, unknown>;
}

export function expectRecordFields(
  value: unknown,
  expected: Record<string, unknown>,
  label = "record",
): Record<string, unknown> {
  const record = expectRecord(value, label);
  for (const [key, expectedValue] of Object.entries(expected)) {
    expect(record[key], `${label}.${key}`).toEqual(expectedValue);
  }
  return record;
}

export function expectDeliveryPath(
  value: unknown,
  path: "direct" | "none" | "queued" | "steered",
): Record<string, unknown> {
  return expectRecordFields(value, { delivered: path !== "queued", path }, "delivery");
}

export function mockCallArg(
  mock: unknown,
  callIndex = 0,
  argIndex = 0,
  label = "mock",
): Record<string, unknown> {
  const calls = (mock as { mock: { calls: unknown[][] } }).mock.calls;
  const call = calls[callIndex];
  if (!call) {
    throw new Error(`expected ${label} call ${callIndex}`);
  }
  return call[argIndex] as Record<string, unknown>;
}

type SubagentRegistryModule =
  typeof import("./subagents/registry/subagent-registry.test-helpers.js");
export type SubagentRegistryHarness = Omit<SubagentRegistryModule, "registerSubagentRun"> & {
  registerSubagentRun(
    params: SubagentRunParamsOverrides,
  ): ReturnType<SubagentRegistryModule["registerSubagentRun"]>;
};

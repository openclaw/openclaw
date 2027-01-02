import * as fc from "fast-check";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SessionTreeEntry } from "../../packages/agent-core/src/harness/types.js";
import type { buildExecResultUpdate } from "../../packages/agent-core/src/operator-messages.js";
import type {
  SessionEventOptions,
  SessionEventTarget,
} from "../auto-reply/reply/session-event-contract.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import {
  createExecRequestOwner,
  waitingExecRequestOwners,
  withExecRequestOwners,
  type ExecRequestOwner,
} from "../infra/exec-request-context.js";
import {
  consumeSelectedSystemEventEntries,
  enqueueRequiredSystemEventEntry,
  peekSystemEventEntries,
  resetSystemEventsForTest,
  type SystemEvent,
} from "../infra/system-events.js";
import {
  isGatewayRestartDraining,
  markGatewayRestartDraining,
  resetGatewayWorkAdmission,
} from "../process/gateway-work-admission.js";
import { chatRef } from "../sessions/chat-ref.js";
import type { ReplyOperation } from "../sessions/session-controller.contracts.js";
import { readReplyOperationPermissionCeiling } from "../sessions/session-controller.message-injection.js";
import { wakeForOwed } from "../sessions/wake.js";
import { createDeferredCore } from "../shared/deferred.js";
import { captureExecRequestCancellation } from "./bash-process-control.js";
import {
  acknowledgeNotifyOnExitFrom,
  addSession,
  appendOutput,
  hasDeliveredExit,
  hasPendingExecResultFromRun,
  hasPendingOrdinaryExecResult,
  listRunJobs,
  listUnclaimedExecExits,
  markExited,
  processSessionInstanceId,
  type ProcessSession,
} from "./bash-process-registry.js";
import { createProcessSessionFixture } from "./bash-process-registry.test-helpers.js";
import { resetProcessRegistryForTests } from "./bash-process-registry.test-support.js";
import { maybeNotifyOnExit } from "./bash-tools.exec-notify.js";
import { createAttemptResults, type AttemptResults } from "./exec-result-offers.js";
import type { AgentMessage } from "./runtime/index.js";

const CHAT = "agent:main:chat";
const RUN = "starting-run";

type Row = {
  seq: number;
  session_key: string;
  idempotency_key: string;
  message_json: string;
  state: string;
  consumed_event_id: string | null;
  [field: string]: unknown;
};
type Run = {
  key: string;
  runId: string;
  sessionId: string;
  startedAtMs: number;
  ownerSettlement: Promise<void>;
  end: () => void;
  attempt: AttemptResults;
  canConfirm?: { attempt: AttemptResults; route: string };
  route: string;
  reports: boolean;
  branch: SessionTreeEntry[];
  replayed: string[];
  taken: string[];
};
type Copy = Omit<ReturnType<typeof buildExecResultUpdate>, "details"> & { details: unknown };
type Write = (copy: Copy) => Copy | undefined;
type FollowUp = { text: string; start: () => void; drop: (staysOwed?: true) => void };
type StorageCall = "entry" | "row" | "write" | "written";

const chat = vi.hoisted(() => ({
  rows: [] as Row[],
  seq: 0,
  saved: [] as string[],
  unsaved: [] as string[],
  ids: {} as Record<string, string>,
  storageCalls: [] as (number | "fail")[],
  next: {} as Partial<Record<StorageCall, (number | "fail")[]>>,
  slowCalls: 0,
  slowAnswers: 0,
  queueCalls: [] as ("ok" | "throw" | "fail")[],
  onSave: undefined as (() => void) | undefined,
  active: undefined as Run | undefined,
  current: new Map<string, Run>(),
  mailbox: [] as FollowUp[],
  followUps: [] as string[],
  async storage(kind: StorageCall) {
    const delay = this.next[kind]?.shift() ?? this.storageCalls.shift();
    if (delay === "fail") {
      throw new Error("database or disk is full");
    }
    if (delay && kind !== "written") {
      this.slowCalls++;
      await new Promise((resolve) => {
        setTimeout(resolve, delay);
      });
      this.slowAnswers++;
    }
  },
}));

const names = (texts: string[]) =>
  texts.map((text) =>
    [...text.matchAll(/(?:Exec failed|MCP job did not return a result) \((\w+)/gu)]
      .map(([, name]) => name)
      .join("+"),
  );

vi.mock("../auto-reply/reply/session-event-handoff.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auto-reply/reply/session-event-handoff.js")>()),
  combineSessionEventTargetsForHost: vi.fn((targets: unknown[]) => targets[0]),
  enqueueSessionEventForHost: vi.fn((text: string, options: SessionEventOptions) => {
    const refusal = isGatewayRestartDraining() ? "throw" : chat.queueCalls.shift();
    if (refusal === "throw") {
      throw new Error("queue refused");
    }
    const settled = createDeferredCore<Record<string, unknown>>();
    if (refusal === "fail") {
      settled.resolve({ status: "failed", executionStarted: false, delivered: false, error: "no" });
      return {
        id: "turn",
        cancel: () => false,
        accepted: Promise.resolve({ ok: false, error: "no" }),
        settled: settled.promise,
      };
    }
    const followUp: FollowUp = {
      text,
      drop: (staysOwed) =>
        settled.resolve({
          status: "cancelled",
          executionStarted: false,
          delivered: false,
          admissionDeferred: staysOwed,
        }),
      start: () => {
        chat.followUps.push(text);
        const { sessionKey } = options;
        const events = peekSystemEventEntries(sessionKey).filter(({ text: event }) =>
          text.includes(event),
        );
        consumeSelectedSystemEventEntries(sessionKey, events);
        for (const row of chat.rows) {
          if (row.idempotency_key === options.sourceTurnId) {
            row.consumed_event_id = "event";
          }
        }
        settled.resolve({ status: "completed", executionStarted: true, delivered: true });
      },
    };
    chat.mailbox.push(followUp);
    return {
      id: "turn",
      cancel: () => {
        if (!chat.mailbox.includes(followUp)) {
          return false;
        }
        chat.mailbox = chat.mailbox.filter((other) => other !== followUp);
        settled.resolve({ status: "cancelled", executionStarted: false, delivered: false });
        return true;
      },
      accepted: Promise.resolve({ ok: true }),
      settled: settled.promise,
    };
  }),
}));
vi.mock("../logger.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../logger.js")>()),
  logWarn: vi.fn(),
}));
vi.mock("../config/sessions/session-entry-read-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/sessions/session-entry-read-runtime.js")>()),
  readSessionEntryReadOnlyInWorker: vi.fn(async () => {
    await chat.storage("entry");
    return { sessionId: "chat-session" };
  }),
}));
vi.mock("../config/sessions/session-pending-input-store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/sessions/session-pending-input-store.js")>()),
  preparePendingInputStore: vi.fn(async ({ sessionKey }: { sessionKey: string }) => ({
    sessionKey,
    release: async () => {},
    read: async ({ idempotencyKey }: { idempotencyKey: string }) => {
      await chat.storage("row");
      const existing = chat.rows.find((row) => row.idempotency_key === idempotencyKey);
      return { kind: "stage", current: true, existing: existing && { ...existing } };
    },
    mutate: async (input: {
      kind: "stage" | "finish";
      idempotencyKey: string;
      messageJson: string;
      disposition: string;
      endCause?: string;
      absorbedIdempotencyKeys?: string[];
    }) => {
      await chat.storage("write");
      const row = chat.rows.find((entry) => entry.idempotency_key === input.idempotencyKey);
      if (input.kind === "finish") {
        Object.assign(row!, { state: input.disposition, end_cause: input.endCause });
        await chat.storage("written");
        return;
      }
      if (row) {
        row.message_json = input.messageJson;
      } else {
        const [name] = names([(JSON.parse(input.messageJson) as { content: string }).content]);
        chat.saved.push(name!);
        chat.ids[name!] = input.idempotencyKey;
        chat.rows.push({
          seq: ++chat.seq,
          session_key: sessionKey,
          idempotency_key: input.idempotencyKey,
          message_json: input.messageJson,
          state: "queued",
          consumed_event_id: null,
        });
        chat.onSave?.();
        if (chat.next.written?.[0] === "fail" || chat.storageCalls[0] === "fail") {
          chat.unsaved.push(name!);
        }
      }
      const absorbed = input.absorbedIdempotencyKeys ?? [];
      chat.rows = chat.rows.filter((entry) => !absorbed.includes(entry.idempotency_key));
      await chat.storage("written");
    },
  })),
}));
vi.mock("../sessions/session-controller.identity.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../sessions/session-controller.identity.js")>()),
  isCurrentSessionControllerOperation: vi.fn((run: Run) => chat.current.get(run.key) === run),
  getSessionControllerEntryForOperation: vi.fn((run: Run) => ({ aliases: new Set([run.key]) })),
}));
vi.mock("../sessions/session-controller.message-injection.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../sessions/session-controller.message-injection.js")>()),
  readReplyOperationPermissionCeiling: vi.fn(() => undefined),
}));
vi.mock("../gateway/operator-run-recovery-source.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../gateway/operator-run-recovery-source.js")>()),
  captureOrdinaryOperatorRecoverySource: vi.fn(() => undefined),
}));
vi.mock("../auto-reply/reply/session-event-target.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auto-reply/reply/session-event-target.js")>()),
  readSessionEventTargetOperatorAuthority: vi.fn(() => undefined),
}));

const settle = () => vi.advanceTimersByTimeAsync(0);
const SETTLE_WINDOW = 1_500;
const LONGEST_RETRY = 60_000;
const OLD_WRITES = 30_000;

const startAttempt = (run: Omit<Run, "attempt">) =>
  createAttemptResults(run as unknown as ReplyOperation, () => run.branch);

const asSaved: Write = (copy) => copy;
const writes: Write[] = [
  () => undefined,
  (copy) => ({ ...copy, content: copy.content.slice(0, -5) }),
  (copy) => ({ ...copy, customType: "run-failed-before-reply" }),
  (copy) => ({ ...copy, details: { kind: "prompt-update" } }),
];

function append(run: Pick<Run, "branch">, entry: Record<string, unknown>) {
  const id = `entry-${run.branch.length}`;
  const parentId = run.branch.at(-1)?.id ?? null;
  run.branch.push({
    id,
    parentId,
    timestamp: new Date().toISOString(),
    ...entry,
  } as SessionTreeEntry);
  return id;
}

function compact(run: Run) {
  append(run, {
    type: "compaction",
    summary: "summary",
    tokensBefore: 1,
    firstKeptEntryId: append(run, { type: "message", message: { role: "user", content: "hi" } }),
  });
  run.replayed = [];
}

function changeBranch(run: Run) {
  run.branch = [];
  run.replayed = [];
}

const modelOf = ({ route }: Pick<Run, "route">) => ({
  provider: "test",
  api: "openai-responses" as const,
  id: route,
  baseUrl: "https://example.test",
});

function startRun(runId = RUN, reports = true, key = CHAT): Run {
  const ended = createDeferredCore();
  const started: Omit<Run, "attempt"> = {
    key,
    runId,
    sessionId: "chat-session",
    startedAtMs: Date.now(),
    ownerSettlement: ended.promise,
    route: "route",
    reports,
    taken: [],
    branch: [],
    replayed: [],
    end: () => {
      chat.active = undefined;
      if (chat.current.get(key) === run) {
        chat.current.delete(key);
      }
      ended.resolve();
    },
  };
  const run: Run = Object.assign(started, { attempt: startAttempt(started) });
  chat.active = run;
  chat.current.set(key, run);
  if (reports) {
    run.attempt.take(modelOf(run));
    run.attempt.noteSent(() => []);
    run.canConfirm = { attempt: run.attempt, route: run.route };
  }
  return run;
}

function take(run: Run, write = asSaved) {
  const messages: AgentMessage[] = run.attempt.take(modelOf(run));
  const copies = messages.map((message) => String(Reflect.get(message, "content")));
  run.taken.push(...copies);
  for (const message of messages) {
    const copy = message as Copy;
    const saved = write(copy);
    if (saved) {
      const { role: _role, timestamp: _timestamp, ...entry } = saved;
      append(run, { type: "custom_message", ...entry });
    }
    if (saved === copy) {
      run.replayed.push(copy.content);
    }
  }
}

function send(run: Run, change: (framed: string) => string | undefined = (framed) => framed) {
  const sent = run.taken.flatMap((framed) => change(framed) ?? []);
  run.attempt.startCall();
  if (run.reports) {
    run.attempt.noteSent(() => sent);
  }
  run.canConfirm = run.reports ? { attempt: run.attempt, route: run.route } : undefined;
  return sent;
}

async function request(change?: Parameters<typeof send>[1], write?: Write) {
  const run = chat.active!;
  take(run, write);
  const sent = send(run, change);
  await settle();
  return sent;
}

async function accept() {
  const progress = { isOver: false };
  void Promise.resolve(chat.active!.attempt.onTurnAccepted()).then(() => {
    progress.isOver = true;
  });
  await settle();
  while (!progress.isOver) {
    await vi.advanceTimersByTimeAsync(20);
  }
  await settle();
}

async function reads() {
  const { taken } = chat.active!;
  const before = taken.length;
  await request();
  return names(taken.slice(before));
}

async function finish(onTurn?: () => void) {
  chat.active?.end();
  for (let turn = 0; turn < 60; turn++) {
    await vi.advanceTimersByTimeAsync(SETTLE_WINDOW);
    chat.mailbox.shift()?.start();
    onTurn?.();
  }
  for (let turn = 0; turn < 10 && chat.rows.some(isWaiting); turn++) {
    await vi.advanceTimersByTimeAsync(LONGEST_RETRY);
    chat.mailbox.shift()?.start();
    onTurn?.();
  }
}

const isWaiting = (row: Row) => row.state === "queued" && !row.consumed_event_id;

async function reset() {
  Object.assign(chat, { storageCalls: [], queueCalls: [], next: {} });
  resetSystemEventsForTest();
  resetGatewayWorkAdmission();
  await finish();
  Object.assign(chat, {
    rows: [],
    saved: [],
    unsaved: [],
    ids: {},
    storageCalls: [],
    next: {},
    queueCalls: [],
    onSave: undefined,
    active: undefined,
    mailbox: [],
    followUps: [],
    slowCalls: 0,
    slowAnswers: 0,
  });
  resetProcessRegistryForTests();
}

beforeEach(() => {
  vi.useFakeTimers();
  setRuntimeConfigSnapshot({ agents: { entries: { main: {} } } });
});

afterEach(async () => {
  await reset();
  vi.useRealTimers();
  vi.clearAllMocks();
});

const launchedBy = (run: Run) => new WeakRef(run as unknown as ReplyOperation);

function command(name: string, extra: Partial<ProcessSession> = {}) {
  const session = createProcessSessionFixture({ id: name, backgrounded: true });
  Object.assign(session, {
    agentId: "main",
    sessionKey: CHAT,
    notifyOnExit: true,
    exitCode: 1,
    startedByRunId: RUN,
    startedBy: chat.active && launchedBy(chat.active),
    notifySessionTarget: {
      agentId: "main",
      sessionKey: CHAT,
      sessionId: "chat-session",
      storePath: "/tmp/sessions",
    } as SessionEventTarget,
    ...extra,
  });
  addSession(session);
  return session;
}

async function exit(name: string, extra?: Partial<ProcessSession>) {
  const session = command(name, extra);
  await maybeNotifyOnExit(session, "failed", false);
  await settle();
  return session;
}

async function queued(expected: string[]) {
  await vi.advanceTimersByTimeAsync(SETTLE_WINDOW);
  expect(names(chat.mailbox.map(({ text }) => text))).toEqual(expected);
}

function drain() {
  markGatewayRestartDraining();
  chat.mailbox.splice(0).forEach((followUp) => followUp.drop());
}

function startOver(isSaved: boolean) {
  chat.active?.end();
  chat.mailbox.splice(0).forEach((followUp) => followUp.drop(true));
  if (isSaved) {
    chat.rows.filter(isWaiting).forEach((row) => {
      Object.assign(row, { state: "cancelled", end_cause: "reset" });
    });
  }
}

async function restart() {
  chat.active?.end();
  await settle();
  drain();
  await vi.advanceTimersByTimeAsync(OLD_WRITES);
  resetGatewayWorkAdmission();
  const { notifySessionTarget: target } = command("target");
  for (const { idempotency_key: id, message_json } of chat.rows.filter(isWaiting)) {
    const { content } = JSON.parse(message_json) as { content: string };
    wakeForOwed({
      owed: {
        id,
        to: chatRef({ agentId: "main", sessionKey: CHAT, storePath: "/tmp/sessions" }),
        kind: "exec",
        text: content,
      },
      requester: JSON.stringify({ kind: "unavailable", reason: "no-source" }),
      admit: async () => ({ target: target! }),
      sessionId: "chat-session",
    });
  }
}

async function playChat(
  picks: [event: number, detail: number][],
  storageCalls: (number | "fail")[],
  queueCalls: ("ok" | "throw" | "fail")[],
  [earlier, own]: [earlier: number, own: number] = [0, 0],
) {
  await reset();
  chat.storageCalls = [...storageCalls];
  chat.queueCalls = [...queueCalls];
  const fails = [...storageCalls, ...queueCalls].some(
    (call) => typeof call === "string" && call !== "ok",
  );
  const startedBy = new Map<string, Run>();
  const readableBy = new Map<string, Run>();
  const turnOf = new Map<string, string>();
  const running: ProcessSession[] = [];
  const finished: ProcessSession[] = [];
  const polled = new Set<string>();
  const confirmed = new Set<string>();
  const read = new Set<string>();
  const seen = new Set<string>();
  const filler: SystemEvent[] = [];
  let wasFull = false;
  let runs = 0;
  let commands = 0;
  let ended = 0;
  let staleUntil = 0;
  let routes = 0;
  let checkedFollowUps = 0;
  let lastRequest: string[] | undefined;
  let joined = "";
  const see = (texts: string[]) =>
    names(texts).forEach((text) => text.split("+").forEach((name) => name && seen.add(name)));
  const check = (sent: string[] = []) => {
    const fresh = chat.followUps.slice(checkedFollowUps);
    checkedFollowUps = chat.followUps.length;
    for (const name of names([...fresh, joined])
      .join("+")
      .split("+")) {
      expect(confirmed, "a confirmed result came back").not.toContain(name);
    }
    see(fresh);
    const givenUp = names(
      chat.rows
        .filter(({ state }) => state === "cancelled")
        .map(({ message_json }) => (JSON.parse(message_json) as { content: string }).content),
    )
      .join("+")
      .split("+");
    const unread = (name: string) =>
      !seen.has(name) && !polled.has(name) && !givenUp.includes(name);
    const offered = names([joined])[0]!.split("+");
    const place = (name: string) => chat.saved.indexOf(name);
    expect(joined, "an MCP job was read").not.toContain("MCP job");
    expect(
      chat.saved.filter(
        (name) =>
          offered.some(
            (later) =>
              place(name) < place(later) &&
              (turnOf.get(name) === turnOf.get(later) ||
                startedBy.get(name) === startedBy.get(later)),
          ) &&
          unread(name) &&
          !offered.includes(name) &&
          !chat.unsaved.includes(name),
      ),
      "a request skipped an older result",
    ).toEqual([]);
    see(sent);
    for (const row of chat.rows.filter(isWaiting)) {
      const joinedNames = names([row.message_json])[0]!.split("+");
      const [from, to] = [place(joinedNames[0]!), place(joinedNames.at(-1)!)];
      if (chat.saved.slice(from, to).some((name) => unread(name) && !joinedNames.includes(name))) {
        joinedNames.forEach((name) => readableBy.delete(name));
      }
    }
    if (wasFull || fails) {
      return;
    }
    for (const turn of new Set(turnOf.values())) {
      const saved = chat.saved.filter((name) => turnOf.get(name) === turn);
      const shown = [...seen].filter((name) => saved.includes(name) && !polled.has(name));
      expect(shown, "first seen out of order").toEqual(
        saved.filter((name) => shown.includes(name)),
      );
      const newest = saved.findLastIndex((name) => shown.includes(name));
      expect(
        saved.slice(0, Math.max(newest, 0)).filter(unread),
        "an older result was skipped",
      ).toEqual([]);
    }
  };
  const settleCommand = (session: ProcessSession) => {
    finished.push(session);
    const { startedByRunId, notifyDeliveryContext, mcpTask, resumesYieldedRun } = session;
    turnOf.set(
      session.id,
      JSON.stringify([startedByRunId, notifyDeliveryContext, mcpTask, resumesYieldedRun]),
    );
    ended++;
    if (
      startedBy.get(session.id) === chat.active &&
      !session.mcpTask &&
      !session.resumesYieldedRun
    ) {
      readableBy.set(session.id, chat.active!);
    }
    void maybeNotifyOnExit(session, "failed", false);
  };
  const poll = (session: ProcessSession) => {
    const isLetGo = isGatewayRestartDraining() && startedBy.get(session.id) !== chat.active;
    if (!session.mcpTask && !isLetGo) {
      polled.add(session.id);
    }
    acknowledgeNotifyOnExitFrom(session, session);
  };
  const isResultDue = (run: Run) => {
    const unread = (text: string) =>
      names([text])[0]!
        .split("+")
        .filter((name) => name && !polled.has(name) && !confirmed.has(name));
    if (
      isGatewayRestartDraining() ||
      run.canConfirm?.attempt !== run.attempt ||
      run.canConfirm.route !== run.route ||
      unread(run.taken.at(-1) ?? "").length > 0
    ) {
      return false;
    }
    const waiting = chat.rows
      .filter(isWaiting)
      .map((row) => unread(row.message_json))
      .find((left) => left.length > 0);
    const oldest = waiting ?? [];
    return oldest.length > 0 && oldest.every((name) => readableBy.get(name) === run);
  };
  const events: Record<
    string,
    { weight: number; can: () => unknown; run: (pick: number) => unknown }
  > = {
    start: {
      weight: 3,
      can: () => !chat.active && !isGatewayRestartDraining(),
      run: (pick) => startRun(pick % 5 === 4 ? "run" : `run-${++runs}`, pick % 8 !== 0),
    },
    "follow-up": {
      weight: 2,
      can: () => !chat.active && !isGatewayRestartDraining() && chat.mailbox.length > 0,
      run: () => {
        startRun(`run-${++runs}`);
        chat.mailbox.shift()!.start();
      },
    },
    command: {
      weight: 4,
      can: () => chat.active && running.length < 5,
      run: (pick) => {
        const session = command(`c${++commands}`, {
          startedByRunId: chat.active!.runId,
          notifyDeliveryContext: pick % 5 === 0 ? { channel: "other", to: "peer" } : undefined,
          mcpTask: pick % 11 === 7 ? true : undefined,
        });
        startedBy.set(session.id, chat.active!);
        running.push(session);
      },
    },
    exit: {
      weight: 6,
      can: () => running.length > 0,
      run: (pick) => {
        const session = running.splice(pick % running.length, 1)[0]!;
        if (pick % 7 === 0) {
          session.resumesYieldedRun = true;
          session.resumeOwnerRunId = session.startedByRunId;
        }
        settleCommand(session);
      },
    },
    request: {
      weight: 4,
      can: () => chat.active,
      run: async (pick) => {
        const run = chat.active!;
        const messages = run.taken.length + 1;
        const changed = pick % Math.max(messages, 1);
        const change = pick % 6;
        if (change === 3) {
          run.reports = !run.reports;
          run.route = `route-${++routes}`;
        }
        const replaced = run.attempt;
        if (change === 4) {
          run.attempt = startAttempt(run);
        }
        const before = run.taken.length;
        const isDue = isResultDue(run);
        const { slowAnswers } = chat;
        let index = 0;
        const sent = await request(
          (framed) => {
            const hit = index++ === changed;
            return change === 1 && hit
              ? undefined
              : change === 2 && hit
                ? framed.replace(/\\nExec.*/u, '"')
                : framed;
          },
          writes[(pick % 12) - 4] ?? asSaved,
        );
        if (change === 4) {
          void replaced.onTurnAccepted();
        } else if (change === 5) {
          const other = startAttempt({ ...run });
          other.noteSent(() => []);
          void other.onTurnAccepted();
        }
        await settle();
        joined = run.taken[before] ?? "";
        check(sent);
        if (!run.reports) {
          expect(joined, "a result went to a route that cannot confirm it").toBe("");
        }
        if (isDue && Date.now() > staleUntil && !fails && chat.slowCalls === slowAnswers) {
          expect(joined, "a request missed a result that was due").not.toBe("");
        }
        joined = "";
        lastRequest = run.reports ? sent.filter((framed) => framed === run.taken.at(-1)) : [];
        const dropped = names([run.taken.at(-1) ?? ""])[0]!.split("+")[0];
        const session = finished.find(({ id }) => id === dropped);
        if (pick % 12 === 1 && session) {
          poll(session);
        }
      },
    },
    replace: {
      weight: 1,
      can: () => chat.active,
      run: () => {
        chat.active!.attempt = startAttempt(chat.active!);
        lastRequest = undefined;
      },
    },
    accept: {
      weight: 6,
      can: () => chat.active && lastRequest,
      run: async () => {
        const { replayed } = chat.active!;
        const held = lastRequest!.filter((framed) => replayed.includes(framed));
        for (const name of names(held).flatMap((text) => text.split("+"))) {
          if (!polled.has(name)) {
            confirmed.add(name);
            read.add(name);
          }
        }
        lastRequest = undefined;
        await accept();
      },
    },
    transcript: {
      weight: 1,
      can: () => chat.active?.branch.length,
      run: (pick) => (pick % 2 ? compact : changeBranch)(chat.active!),
    },
    time: {
      weight: 4,
      can: () => true,
      run: (pick) => vi.advanceTimersByTimeAsync([20, 700, SETTLE_WINDOW][pick % 3]!),
    },
    end: {
      weight: 2,
      can: () => chat.active,
      run: () => {
        lastRequest = undefined;
        chat.active!.end();
      },
    },
    poll: {
      weight: 1,
      can: () => finished.length > 0,
      run: (pick) => poll(finished[pick % finished.length]!),
    },
    full: {
      weight: 1,
      can: () => mayFill && filler.length === 0,
      run: () => {
        wasFull = true;
        try {
          for (;;) {
            filler.push(
              enqueueRequiredSystemEventEntry(`other ${filler.length}`, { sessionKey: CHAT })!,
            );
          }
        } catch {}
      },
    },
    reset: {
      weight: 1,
      can: () => !isGatewayRestartDraining(),
      run: (pick) => {
        startOver(pick % 2 === 0);
        lastRequest = undefined;
        staleUntil = Date.now() + 2 * LONGEST_RETRY;
      },
    },
    drain: {
      weight: 1,
      can: () => chat.active && !isGatewayRestartDraining(),
      run: drain,
    },
    restart: {
      weight: 2,
      can: isGatewayRestartDraining,
      run: async () => {
        await restart();
        lastRequest = undefined;
        running.length = 0;
        finished.length = 0;
        readableBy.clear();
        const saved = names(chat.rows.filter(isWaiting).map(({ message_json }) => message_json));
        for (const name of saved.flatMap((text) => text.split("+"))) {
          if (confirmed.delete(name)) {
            expect(fails, "a restart brings a read result back").toBe(true);
          }
        }
      },
    },
    room: {
      weight: 3,
      can: () => filler.length > 0,
      run: () => consumeSelectedSystemEventEntries(CHAT, filler.splice(0)),
    },
  };
  const mayFill = storageCalls.length % 4 === 0;
  if (earlier + own > 0) {
    wasFull = true;
    for (const count of [earlier, own]) {
      chat.active?.end();
      startRun(`run-${++runs}`);
      for (let index = 0; index < count; index++) {
        const session = command(`c${++commands}`, { startedByRunId: chat.active!.runId });
        startedBy.set(session.id, chat.active!);
        settleCommand(session);
      }
      await vi.advanceTimersByTimeAsync(SETTLE_WINDOW);
    }
    check();
  }
  for (const [choice, detail] of picks) {
    const possible = Object.values(events).filter(({ can }) => can());
    let ticket = choice % possible.reduce((sum, { weight }) => sum + weight, 0);
    const event = possible.find(({ weight }) => (ticket -= weight) < 0)!;
    await event.run(detail);
    await settle();
    check();
  }
  if (isGatewayRestartDraining()) {
    await events.restart!.run(0);
  }
  consumeSelectedSystemEventEntries(CHAT, filler.splice(0));
  chat.storageCalls = [];
  chat.queueCalls = [];
  await finish(check);
  const waiting = () => chat.rows.filter(isWaiting);
  if (!fails) {
    expect(chat.saved).toHaveLength(ended);
    expect(waiting()).toEqual([]);
  }
  startRun("last-run");
  await exit("last", { startedByRunId: "last-run" });
  const blocked = waiting().filter((row) =>
    names([row.message_json])[0]!
      .split("+")
      .some((name) => name !== "last" && (!confirmed.has(name) || polled.has(name))),
  );
  const lastRead = await reads();
  if (blocked.length === 0) {
    expect(lastRead, "a later result was held up").toEqual(["last"]);
  }
  await accept();
  await vi.advanceTimersByTimeAsync(LONGEST_RETRY);
  const left = waiting();
  await finish();
  const repeated = left.map((row) => {
    row.consumed_event_id = "restart";
    return (JSON.parse(row.message_json) as { content: string }).content;
  });
  const delivered = new Set(
    names([...chat.followUps, ...repeated]).flatMap((text) => text.split("+")),
  );
  const lost = chat.saved.filter(
    (name) =>
      name !== "last" &&
      !read.has(name) &&
      !delivered.has(name) &&
      !polled.has(name) &&
      !chat.rows.some(
        (row) =>
          row.state === "cancelled" && names([row.message_json])[0]!.split("+").includes(name),
      ),
  );
  expect(lost, "a result was lost").toEqual([]);
}

it("shows every result in saved order, loses none and never repeats a confirmed one", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.array(fc.tuple(fc.nat(10_000), fc.nat(10_000)), { maxLength: 60, size: "max" }),
      fc.oneof(
        fc.array(fc.constantFrom(0, 0, 0, 5, 300, 1_200), { maxLength: 40, size: "max" }),
        fc.array(fc.constantFrom(0, 0, 0, 0, 0, 300, 1_200, "fail" as const), {
          maxLength: 80,
          size: "max",
        }),
      ),
      fc.oneof(
        fc.constant<("ok" | "throw" | "fail")[]>([]),
        fc.array(fc.constantFrom("ok" as const, "ok" as const, "throw" as const, "fail" as const), {
          maxLength: 10,
        }),
      ),
      fc.oneof(
        { weight: 3, arbitrary: fc.constant<[number, number]>([0, 0]) },
        fc.tuple(fc.constantFrom(0, 0, 1, 30), fc.nat(45)),
      ),
      playChat,
    ),
    { seed: 210_441, numRuns: 2_000 },
  );
}, 120_000);

const TURN = ["take", "send", "accept", "row written"] as const;
type Step = (typeof TURN)[number] | "poll" | "drain";
type Order = {
  steps: Step[];
  isQueued: boolean;
  isAtOnce: boolean;
  ending: "error" | "stop";
};

function* everyOrder(): Generator<Order> {
  const turns = [...TURN, ...TURN];
  for (let count = 0; count <= turns.length; count++) {
    const places = [undefined, ...Array.from({ length: count + 1 }, (_, index) => index)];
    for (const [poll, drainAt] of places.flatMap((one) => places.map((other) => [one, other]))) {
      const isPollFirst = poll !== undefined && poll === drainAt ? [true, false] : [true];
      for (const [pollFirst, isQueued] of isPollFirst.flatMap((one) => [
        [one, false],
        [one, true],
      ])) {
        const steps: Step[] = [];
        for (let index = 0; index <= count; index++) {
          const here: Step[] = [
            ...(poll === index ? ["poll" as const] : []),
            ...(drainAt === index ? ["drain" as const] : []),
          ];
          steps.push(...(pollFirst ? here : here.toReversed()));
          steps.push(...turns.slice(index, Math.min(index + 1, count)));
        }
        for (const isAtOnce of poll !== undefined && poll === drainAt ? [false, true] : [false]) {
          yield { steps, isQueued: isQueued!, isAtOnce, ending: "error" };
          yield { steps, isQueued: isQueued!, isAtOnce, ending: "stop" };
        }
      }
    }
  }
}

const says = (session: ProcessSession, owner: ExecRequestOwner) => ({
  isDelivered: hasDeliveredExit(session),
  isUnclaimed: listUnclaimedExecExits({ agentId: "main", sessionKey: CHAT }, CHAT).some(
    (unclaimed) => unclaimed === session,
  ),
  isAwaitedByRun: listRunJobs(CHAT).includes(session),
  hidesErrorOfRun: hasPendingOrdinaryExecResult(owner),
  isPromisedInVoiceCall: hasPendingExecResultFromRun(RUN),
  canStillBeWithdrawn: session.notifyOnExitRemoval !== undefined,
  isHeldForStop: waitingExecRequestOwners().includes(owner),
});

async function playOrder({ steps, isQueued, isAtOnce, ending }: Order): Promise<string[]> {
  await reset();
  const problems = new Set<string>();
  const run = startRun();
  const owner = createExecRequestOwner({ runId: RUN, agentId: "main", sessionKey: CHAT });
  const session = command("a", {
    scopeKey: CHAT,
    runWaitsForExit: true,
    ...(withExecRequestOwners({}, [owner]) as Partial<ProcessSession>),
  });
  markExited(session, 1, null, "failed");
  await maybeNotifyOnExit(session, "failed", false);
  await settle();
  if (isQueued) {
    await queued(["a"]);
  }
  let accepting: Promise<void> | undefined;
  let isSent = false;
  let isRead = false;
  let isPolled = false;
  let isDraining = false;
  const checkReaders = (after: string) => {
    const isOpen = !isRead && !isPolled;
    const truth = {
      isDelivered: !isOpen,
      isUnclaimed: isOpen,
      isAwaitedByRun: isOpen,
      hidesErrorOfRun: isOpen,
      isPromisedInVoiceCall: isOpen,
      canStillBeWithdrawn: isOpen,
      isHeldForStop: isOpen,
    };
    for (const [reader, value] of Object.entries(says(session, owner))) {
      const isStillEnding = reader === "isHeldForStop" && value && chat.rows.some(isWaiting);
      if (value !== Reflect.get(truth, reader) && !isStillEnding) {
        problems.add(`${reader} is ${value} after ${after}`);
      }
    }
  };
  checkReaders("the exit");
  for (const [index, step] of steps.entries()) {
    if (step === "take") {
      const before = run.taken.length;
      take(run);
      if (run.taken.length > before && (isPolled || isRead)) {
        problems.add("the run got it again");
      } else if (run.taken.length > before && isDraining) {
        problems.add("the run got it after the drain began");
      }
    } else if (step === "send") {
      isSent = send(run).length > 0;
    } else if (step === "accept") {
      isRead ||= isSent && !isPolled;
      chat.next = { write: [500] };
      accepting = Promise.resolve(run.attempt.onTurnAccepted());
    } else if (step === "row written") {
      chat.next = {};
      await vi.advanceTimersByTimeAsync(1_000);
      await accepting;
    } else if (step === "poll") {
      isPolled = true;
      acknowledgeNotifyOnExitFrom(session, session);
    } else {
      isDraining = true;
      drain();
    }
    const isPair =
      ["poll", "drain"].includes(step) && ["poll", "drain"].includes(steps[index + 1]!);
    if (isAtOnce && isPair) {
      continue;
    }
    await settle();
    checkReaders(step);
  }
  await vi.advanceTimersByTimeAsync(1_000);
  chat.next = {};
  checkReaders("the last step");
  const isErrorHidden = hasPendingOrdinaryExecResult(owner);
  if (ending === "stop") {
    const stop = captureExecRequestCancellation({ agentId: "main", sessionKey: CHAT });
    stop.cancel();
    await stop.settle();
  }
  run.end();
  await settle();
  if (isDraining && (session.notifyOnExitRemoval || waitingExecRequestOwners().includes(owner))) {
    problems.add("the ended run still holds it");
  }
  await restart();
  if (session.notifyOnExitRemoval || waitingExecRequestOwners().includes(owner)) {
    problems.add("the old Gateway still holds it");
  }
  await finish();
  const followUps = chat.followUps.length;
  if (followUps !== (isRead || isPolled || ending === "stop" ? 0 : 1)) {
    problems.add(`it came ${followUps} times in its own turn`);
  }
  if (ending === "error" && isErrorHidden !== followUps > 0) {
    problems.add(`the error was ${isErrorHidden ? "hidden" : "shown"} before ${followUps} turns`);
  }
  if (chat.rows.some(isWaiting)) {
    problems.add("its row is still waiting");
  }
  return [...problems];
}

it("tells everyone the truth about a result in every order of a drain, a poll and the run's turns", async () => {
  const wrong: string[] = [];
  let played = 0;
  for (const order of everyOrder()) {
    played++;
    const problems = await playOrder(order);
    if (problems.length > 0) {
      wrong.push(
        `${[...order.steps, order.ending].join(", ")}${order.isQueued ? " (turn queued)" : ""}${order.isAtOnce ? " (at once)" : ""}: ${problems.join("; ")}`,
      );
    }
  }
  expect(wrong).toEqual([]);
  expect(played).toBeGreaterThan(1_700);
}, 120_000);

it("loses no result when a fold was saved but reported an error", async () => {
  const run = startRun();
  chat.next = { written: [0, 0, "fail"] };
  await exit("a");
  await exit("b");
  await vi.advanceTimersByTimeAsync(SETTLE_WINDOW);
  expect(chat.rows.map((row) => names([row.message_json])[0])).toEqual(["a+b"]);
  await exit("c");
  await request();
  await accept();
  await finish();
  expect(names([...run.taken, ...chat.followUps])).toEqual(["a+b+c"]);
});

it("does not hold up newer results when the row of a polled one could not be removed", async () => {
  startRun();
  const first = await exit("a");
  chat.next = { entry: ["fail"] };
  acknowledgeNotifyOnExitFrom(first, first);
  await settle();
  await exit("b");
  expect(await reads()).toEqual(["b"]);
});

it("removes a result its run read after the follow-up was given up", async () => {
  startRun();
  await exit("a");
  await request();
  chat.queueCalls = ["fail"];
  chat.next = { row: ["fail"] };
  await vi.advanceTimersByTimeAsync(SETTLE_WINDOW);
  await accept();
  await finish();
  expect(chat.followUps).toEqual([]);
  expect(chat.rows.map(({ state }) => state)).toEqual(["interrupted"]);
});

it("leaves the result of an MCP job to its own turn, in order", async () => {
  startRun();
  await exit("a");
  const job = await exit("b", { mcpTask: true });
  await exit("c");
  expect(await reads()).toEqual(["a"]);
  await accept();
  acknowledgeNotifyOnExitFrom(job, job);
  await finish();
  expect(names(chat.followUps)).toEqual(["b", "c"]);
});

it.each(
  [
    { name: "an MCP job", extra: { mcpTask: true as const }, isReadable: false },
    {
      name: "a yielded run",
      extra: { resumesYieldedRun: true, resumeOwnerRunId: RUN },
      isReadable: false,
    },
    {
      name: "another chat",
      extra: { notifyDeliveryContext: { channel: "other", to: "peer" } },
      isReadable: true,
    },
  ].flatMap((middle) => [0, 1, 2, 3].map((exits) => [middle.name, exits, middle] as const)),
)(
  "keeps a run's order around a result of %s (timer after exit %i)",
  async (_name, exitsBeforeTimer, { extra, isReadable }) => {
    const run = startRun();
    for (const [index, name] of ["a", "b", "c"].entries()) {
      await exit(name, index === 1 ? extra : undefined);
      if (index + 1 === exitsBeforeTimer) {
        await vi.advanceTimersByTimeAsync(SETTLE_WINDOW);
      }
    }
    for (let count = 0; count < 3; count++) {
      await request();
      await accept();
    }
    expect(names(run.taken)).toEqual([isReadable ? "a+b+c" : "a"]);
    await finish();
    expect(names(chat.followUps)).toEqual(isReadable ? [] : ["b", "c"]);
  },
);

const report = async (run: Run, reports: boolean) => {
  Object.assign(run, { reports, route: reports ? "route" : "silent" });
  await request();
};
it.each<[string, (run: Run) => unknown, ((run: Run) => unknown) | undefined, string[]]>([
  ["cannot confirm", (run) => report(run, false), undefined, ["a+c", "b"]],
  [
    "has sent no request",
    (run) => {
      run.end();
      const next = startRun(RUN, false);
      next.attempt = startAttempt(next);
    },
    undefined,
    ["a+c", "b"],
  ],
  [
    "can confirm again before the timer",
    async (run) => {
      await report(run, false);
      await report(run, true);
    },
    undefined,
    ["a", "b", "c"],
  ],
  [
    "can confirm again after the timer",
    (run) => report(run, false),
    (run) => report(run, true),
    ["a+c", "b"],
  ],
])(
  "shares a follow-up past an MCP job only while the run's route %s",
  async (_name, before, after, expected) => {
    await before(startRun());
    await exit("a");
    await exit("b", { mcpTask: true });
    await exit("c");
    await vi.advanceTimersByTimeAsync(SETTLE_WINDOW);
    const run = chat.active!;
    await after?.(run);
    expect(await reads()).toEqual(expected[0] === "a" ? ["a"] : []);
    await accept();
    await finish();
    expect(names([...run.taken, ...chat.followUps])).toEqual(expected);
  },
);

it("leaves a result promised to the original chat to its own turn", async () => {
  startRun();
  await exit("a", { execDelivery: { visibility: "parent" } });
  await exit("b", { execDelivery: { visibility: "parent", reportRoute: "topic" } });
  expect(await reads()).toEqual(["a"]);
  await accept();
  await finish();
  expect(names(chat.followUps)).toEqual(["b"]);
});

it("leaves a result in a cron run's chat to main's one immediate attempt", async () => {
  startRun();
  const sessionKey = "agent:main:cron:job:run:one";
  const { notifySessionTarget } = command("target");
  await exit("a", {
    sessionKey,
    notifySessionTarget: { ...notifySessionTarget, sessionKey } as SessionEventTarget,
  });
  expect(names(chat.mailbox.map(({ text }) => text))).toEqual(["a"]);
  expect(await reads()).toEqual([]);
});

it("reads no result past one of another run", async () => {
  const earlier = startRun("earlier-run");
  earlier.end();
  startRun();
  await exit("a");
  await exit("b", { startedByRunId: "earlier-run", startedBy: launchedBy(earlier) });
  await exit("c");
  expect(await reads()).toEqual(["a"]);
  await accept();
  await finish();
  expect(names(chat.followUps)).toEqual(["b", "c"]);
});

it("gives results that finish before the next request to the run in one message", async () => {
  const run = startRun();
  await exit("a");
  await queued(["a"]);
  await exit("b");
  await exit("c");
  await request();
  await accept();
  await finish();
  expect(names(run.taken)).toEqual(["a+b+c"]);
  expect(chat.followUps).toEqual([]);
});

it("offers results whose follow-up already holds both of them", async () => {
  const run = startRun();
  await exit("a");
  await exit("b");
  await queued(["a+b"]);
  await exit("c");
  await request();
  await accept();
  await finish();
  expect(names(run.taken)).toEqual(["a+b+c"]);
  expect(chat.followUps).toEqual([]);
});

it("never offers one chat's result to a run of the same name in another chat", async () => {
  const run = startRun();
  await exit("a");
  await request();
  const sessionKey = "agent:main:other";
  const other = startRun(RUN, true, sessionKey);
  const { notifySessionTarget } = command("target");
  await exit("b", {
    sessionKey,
    notifySessionTarget: { ...notifySessionTarget, sessionKey } as SessionEventTarget,
  });
  await request();
  expect([run, other].map(({ taken }) => names(taken))).toEqual([["a"], ["b"]]);
  void other.attempt.onTurnAccepted();
  await settle();
  expect(chat.rows.map(({ state }) => state)).toEqual(["queued", "interrupted"]);
  void run.attempt.onTurnAccepted();
  await settle();
  run.end();
  await finish();
  expect(chat.followUps).toEqual([]);
});

it("still folds results into one follow-up while the run holds none of them", async () => {
  startRun();
  await exit("a", { resumesYieldedRun: true });
  await exit("b");
  await exit("c");
  expect(await reads()).toEqual([]);
  await queued(["a+b+c"]);
});

it("reads no saved results while the run's route cannot confirm one", async () => {
  const run = startRun(RUN, false);
  await exit("a");
  await exit("b");
  expect(await reads()).toEqual([]);
  await queued(["a+b"]);
  run.reports = true;
  expect(await reads()).toEqual([]);
  expect(await reads()).toEqual(["a+b"]);
  await accept();
  await finish();
  expect(chat.followUps).toEqual([]);
});

it("stops reading saved results at the first one of another run", async () => {
  startRun("earlier-run");
  await exit("x", { startedByRunId: "earlier-run" });
  chat.active!.end();
  startRun();
  for (const name of ["a", "b", "c", "d", "e"]) {
    await exit(name);
  }
  expect(await reads()).toEqual([]);
});

it("stops reading saved results once the message is full", async () => {
  startRun();
  const all = Array.from({ length: 20 }, (_, index) => `c${index}`);
  for (const name of all) {
    const session = command(name);
    appendOutput(session, "stdout", "x".repeat(2_000));
    await maybeNotifyOnExit(session, "failed", false);
  }
  await settle();
  const [first] = await reads();
  expect(first!.split("+").length).toBeLessThan(16);
  expect(first!.split("+").length).toBeGreaterThan(10);
  expect(await reads()).toEqual([]);
  await accept();
  const [second] = await reads();
  expect(`${first}+${second}`).toBe(all.join("+"));
});

it("reads a result once the older one that blocked it was polled", async () => {
  startRun("earlier-run");
  const blocker = await exit("x", { startedByRunId: "earlier-run" });
  chat.active!.end();
  startRun();
  await exit("a");
  expect(await reads()).toEqual([]);
  acknowledgeNotifyOnExitFrom(blocker, blocker);
  await settle();
  expect(await reads()).toEqual(["a"]);
  await accept();
  await finish();
  expect(chat.followUps).toEqual([]);
});

it("reads a result in the next attempt when one closed before it sent another request", async () => {
  const run = startRun();
  await exit("a");
  run.attempt = startAttempt(run);
  await request();
  await exit("b");
  expect(await reads()).toEqual(["a+b"]);
  await accept();
  await finish();
  expect(chat.followUps).toEqual([]);
});

it("does not give the result of a command without a known run to any run", async () => {
  startRun();
  await exit("a", { startedByRunId: undefined, startedBy: undefined });
  expect(await reads()).toEqual([]);
});

it.each(writes)("keeps the follow-up when a hook changes the saved copy (%#)", async (write) => {
  startRun();
  await exit("a");
  await request((copy) => copy, write);
  await accept();
  await finish();
  expect(names(chat.followUps)).toEqual(["a"]);
});

it.each([compact, changeBranch])(
  "keeps the follow-up when the saved copy no longer replays at acceptance (%o)",
  async (change) => {
    const run = startRun();
    await exit("a");
    await request();
    change(run);
    await accept();
    await finish();
    expect(names(chat.followUps)).toEqual(["a"]);
  },
);

it("takes no result along to a model on a route that has not reported yet", async () => {
  const run = startRun();
  await exit("a");
  run.route = "queue-only";
  run.reports = false;
  expect(await reads()).toEqual([]);
  await accept();
  await finish();
  expect(run.taken).toEqual([]);
  expect(names(chat.followUps)).toEqual(["a"]);
});

it("reads a later result once the one that a wrapper dropped was polled", async () => {
  startRun();
  const dropped = await exit("a");
  await request(() => undefined);
  await accept();
  await exit("b");
  expect(await reads()).toEqual([]);
  acknowledgeNotifyOnExitFrom(dropped, dropped);
  await settle();
  expect(await reads()).toEqual(["b"]);
  await accept();
  await finish();
  expect(chat.followUps).toEqual([]);
});

it("reads the unread result of a follow-up whose other result was polled", async () => {
  startRun();
  const polled = await exit("a");
  await exit("b");
  await queued(["a+b"]);
  acknowledgeNotifyOnExitFrom(polled, polled);
  await settle();
  expect(await reads()).toEqual(["b"]);
  await accept();
  await finish();
  expect(chat.followUps).toEqual([]);
});

it("reads its result when an earlier run with the same ID shares the follow-up", async () => {
  const first = startRun();
  const earlier = command("a");
  first.end();
  await vi.advanceTimersByTimeAsync(1);
  startRun();
  await maybeNotifyOnExit(earlier, "failed", false);
  await exit("b");
  await queued(["a+b"]);
  expect(await reads()).toEqual([]);
  acknowledgeNotifyOnExitFrom(earlier, earlier);
  await settle();
  expect(await reads()).toEqual(["b"]);
});

it("holds a message for its unread result when another one in it was polled", async () => {
  startRun();
  const polled = await exit("a");
  await exit("b");
  await request(() => undefined);
  acknowledgeNotifyOnExitFrom(polled, polled);
  await settle();
  await exit("c");
  expect(await reads()).toEqual([]);
  await accept();
  expect(await reads()).toEqual(["c"]);
  await accept();
  await finish();
  expect(chat.followUps).toEqual([]);
});

it("takes a result along again when the attempt that took it never sent it", async () => {
  const run = startRun();
  await exit("a");
  run.attempt.take(modelOf(run));
  run.attempt = startAttempt(run);
  await request();
  expect(await reads()).toEqual(["a"]);
  await accept();
  await finish();
  expect(chat.followUps).toEqual([]);
});

it("does nothing for a request while no result is waiting", () => {
  const read = vi.fn(() => []);
  const { attempt } = startRun();
  expect(attempt.take(modelOf({ route: "route" }))).toEqual([]);
  attempt.noteSent(read);
  void attempt.onTurnAccepted();
  expect(read).not.toHaveBeenCalled();
});

it("reads a result whose follow-up still waits for room in the wake queue", async () => {
  startRun();
  for (let index = 0; index < 20; index++) {
    enqueueRequiredSystemEventEntry(`other ${index}`, { sessionKey: CHAT });
  }
  await exit("a");
  expect(await reads()).toEqual(["a"]);
  await accept();
  resetSystemEventsForTest();
  await finish();
  expect(chat.followUps).toEqual([]);
  expect(chat.rows.map(({ state }) => state)).toEqual(["interrupted"]);
});

it("does not read a result that the launching chat polls during storage", async () => {
  startRun();
  const session = command("a");
  chat.onSave = () => acknowledgeNotifyOnExitFrom(session, session);
  await maybeNotifyOnExit(session, "failed", false);
  await settle();
  expect(await reads()).toEqual([]);
  await finish();
  expect(chat.followUps).toEqual([]);
});

it.each([false, true])("leaves out only the polled result (queued: %s)", async (wait) => {
  startRun();
  const first = await exit("a");
  if (wait) {
    await queued(["a"]);
  }
  await exit("b");
  acknowledgeNotifyOnExitFrom(first, { agentId: "main", sessionKey: "other" });
  await settle();
  acknowledgeNotifyOnExitFrom(first, first);
  await settle();
  expect(await reads()).toEqual(["b"]);
  await accept();
  await finish();
  expect(chat.followUps).toEqual([]);
});

it("marks a read result as delivered", async () => {
  startRun();
  const owner = createExecRequestOwner({ runId: RUN });
  const session = await exit("a", withExecRequestOwners({}, [owner]) as Partial<ProcessSession>);
  session.exited = true;
  await request();
  expect(hasPendingOrdinaryExecResult(owner)).toBe(true);
  await accept();
  expect(hasPendingOrdinaryExecResult(owner)).toBe(false);
  const row = () =>
    chat.rows.find(
      ({ idempotency_key }) => idempotency_key === `exec:${processSessionInstanceId(session)}`,
    );
  expect(row()?.state).toBe("interrupted");
});

it("keeps the row of a read result that could not be removed, without holding up others", async () => {
  const run = startRun();
  await exit("a");
  await request();
  chat.next = { write: ["fail"] };
  await accept();
  expect(chat.rows).toMatchObject([{ state: "queued" }]);
  await exit("b");
  await request();
  await accept();
  await finish();
  expect(names(run.taken)).toEqual(["a", "b"]);
  expect(chat.followUps).toEqual([]);
});

it.each(["throw", "fail"] as const)(
  "cancels the retry of a refused follow-up once the run read the result (%s)",
  async (refusal) => {
    startRun();
    await exit("a");
    await request();
    chat.queueCalls = [refusal];
    await vi.advanceTimersByTimeAsync(3 * SETTLE_WINDOW);
    expect(names(chat.mailbox.map(({ text }) => text))).toEqual(["a"]);
    await accept();
    await finish();
    expect(chat.followUps).toEqual([]);
  },
);

async function watchCollections(play: () => Promise<unknown>) {
  let touched = 0;
  const grown: (Map<unknown, unknown> | Set<unknown>)[] = [];
  const restore: (() => void)[] = [];
  for (const prototype of [Map.prototype, Set.prototype] as object[]) {
    const methods = ["get", "has", "set", "add", "delete", "forEach", "keys", "values", "entries"];
    for (const name of [...methods, Symbol.iterator]) {
      const method: unknown = Reflect.get(prototype, name);
      if (typeof method !== "function") {
        continue;
      }
      restore.push(() => Reflect.set(prototype, name, method));
      Reflect.set(prototype, name, function (this: Map<unknown, unknown>, ...args: unknown[]) {
        const isWalk = !["get", "has", "set", "add", "delete"].includes(String(name));
        touched += isWalk ? this.size : 1;
        if ((name === "set" || name === "add") && !grown.includes(this)) {
          grown.push(this);
        }
        return Reflect.apply(method, this, args);
      });
    }
  }
  try {
    await play();
  } finally {
    restore.forEach((undo) => undo());
  }
  return { touched, grown };
}

it("does the same work for one chat however many others are busy, and then keeps nothing", async () => {
  const measure = async (others: number) => {
    await reset();
    const busy: Run[] = [];
    const { grown } = await watchCollections(async () => {
      const elsewhere = Array.from({ length: others }, (_, index) => `agent:main:other-${index}`);
      for (const sessionKey of elsewhere) {
        busy.push(startRun("other-run", false, sessionKey));
        for (const name of ["x", "y"]) {
          const target = { ...command(name).notifySessionTarget, sessionKey };
          void maybeNotifyOnExit(
            command(`${name}${sessionKey.split("-")[1]}`, {
              sessionKey,
              startedByRunId: "other-run",
              notifySessionTarget: target as SessionEventTarget,
            }),
            "failed",
            false,
          );
        }
      }
      await vi.advanceTimersByTimeAsync(SETTLE_WINDOW);
    });
    expect(chat.mailbox).toHaveLength(others);
    startRun();
    const own = await watchCollections(async () => {
      await exit("a");
      await exit("b");
      await vi.advanceTimersByTimeAsync(SETTLE_WINDOW);
      const polled = await exit("c");
      await request();
      await accept();
      acknowledgeNotifyOnExitFrom(polled, polled);
      await settle();
    });
    expect(chat.active!.taken).toHaveLength(1);
    busy.forEach((run) => run.end());
    await finish();
    while (chat.mailbox.length > 0) {
      chat.mailbox.shift()!.start();
      await vi.advanceTimersByTimeAsync(SETTLE_WINDOW);
    }
    resetProcessRegistryForTests();
    const left = [...grown, ...own.grown].flatMap((collection) =>
      [...collection.keys()].filter((key) => typeof key === "string" && /^exec:|^\["/u.test(key)),
    );
    return { touched: own.touched, left };
  };
  const least = async (others: number) => {
    const runs = [await measure(others), await measure(others), await measure(others)];
    expect(runs.flatMap(({ left }) => left)).toEqual([]);
    return Math.min(...runs.map(({ touched }) => touched));
  };
  const few = await least(1);
  expect(await least(100)).toBe(few);
});

it("removes the row of a read result that could not be removed at first", async () => {
  startRun();
  await exit("a");
  await request();
  chat.next = { write: ["fail"] };
  await accept();
  expect(chat.rows).toMatchObject([{ state: "queued" }]);
  await vi.advanceTimersByTimeAsync(LONGEST_RETRY);
  expect(chat.rows).toMatchObject([{ state: "interrupted" }]);
  expect(chat.followUps).toEqual([]);
});

it("lets go of what a run holds when it is stopped by force", async () => {
  const run = startRun();
  await exit("a");
  expect(await reads()).toEqual(["a"]);
  run.end();
  await settle();
  const read = vi.fn(() => run.taken);
  run.attempt.noteSent(read);
  void run.attempt.onTurnAccepted();
  expect(read).not.toHaveBeenCalled();
  await finish();
  expect(names(chat.followUps)).toEqual(["a"]);
});

it("does not give a result to a later run that has the ID of the one that started it", async () => {
  const first = startRun();
  const session = command("a");
  first.end();
  await vi.advanceTimersByTimeAsync(1);
  startRun();
  await maybeNotifyOnExit(session, "failed", false);
  expect(await reads()).toEqual([]);
  await finish();
  expect(names(chat.followUps)).toEqual(["a"]);
});

it("gives a result only to the operation that launched it when another one shares its run ID", async () => {
  const replaced = startRun();
  const run = startRun();
  await exit("b", { startedBy: launchedBy(run) });
  await exit("a", { startedBy: launchedBy(replaced) });
  take(replaced);
  await request();
  expect([replaced, run].map(({ taken }) => names(taken))).toEqual([[], ["b"]]);
  await accept();
  replaced.end();
  await finish();
  expect(names(chat.followUps)).toEqual(["a"]);
});

it("lets the next attempt of a run confirm a result that it sent itself", async () => {
  const run = startRun();
  await exit("a");
  await request();
  const failed = run.attempt;
  run.attempt = startAttempt(run);
  void failed.onTurnAccepted();
  await accept();
  expect(run.taken).toHaveLength(1);
  expect(chat.rows.every(isWaiting)).toBe(true);
  await request();
  await accept();
  await finish();
  expect(chat.followUps).toEqual([]);
});

it("reads nothing into a turn that was narrowed to a restricted sender", async () => {
  startRun();
  vi.mocked(readReplyOperationPermissionCeiling).mockReturnValueOnce("plan" as never);
  await exit("a");
  expect(await reads()).toEqual([]);
});

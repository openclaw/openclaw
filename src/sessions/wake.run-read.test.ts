import * as fc from "fast-check";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { SessionTreeEntry } from "../../packages/agent-core/src/harness/types.js";
import { captureExecRequestCancellation } from "../agents/bash-process-control.js";
import type { AttemptResults } from "../agents/exec-result-offers.js";
import { createAgentRunDirectAbortError } from "../agents/run-termination.js";
import type {
  SessionEventOptions,
  SessionEventOutcome,
  SessionEventTarget,
} from "../auto-reply/reply/session-event-contract.js";
import * as handoff from "../auto-reply/reply/session-event-handoff.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { OperatorRefusalError } from "../gateway/operator-refusal.js";
import {
  createExecRequestOwner,
  waitingExecRequestOwners,
  withExecRequestOwners,
} from "../infra/exec-request-context.js";
import { WorkTurnedOffError } from "../infra/operator-authority-error.js";
import * as gatewayWork from "../process/gateway-work-admission.js";
import { createDeferredCore } from "../shared/deferred.js";
import { chatRef } from "./chat-ref.js";
import * as owedStore from "./owed.js";
import type { ReplyOperation } from "./session-controller.contracts.js";

const queued = vi.hoisted(
  () =>
    [] as {
      id?: string;
      text: string;
      tools: unknown;
      isCancelled: boolean;
      cancel: () => boolean;
      clear: () => void;
      read: () => void;
      fail: (outcome?: Partial<SessionEventOutcome>) => void;
      settled: Promise<unknown>;
    }[],
);
// mock-isolation: turns wait behind the active run without a model; the wake owner is real.
vi.mock("../auto-reply/reply/session-event-handoff.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auto-reply/reply/session-event-handoff.js")>()),
  enqueueSessionEventForHost: (text: string, options: SessionEventOptions) => {
    const settled = createDeferredCore<SessionEventOutcome>();
    const turn = {
      id: options.contextKey ?? undefined,
      text,
      tools: options.expectedTarget?.toolsAllow,
      isCancelled: false,
      settled: settled.promise,
      clear: () =>
        settled.resolve({
          status: "cancelled",
          executionStarted: false,
          delivered: false,
          admissionDeferred: true,
        }),
      read: () => {
        rows.clear();
        settled.resolve({ status: "completed", executionStarted: true, delivered: true });
      },
      fail: (outcome: Partial<SessionEventOutcome> = {}) => {
        rows.delete(options.contextKey!);
        settled.resolve({
          status: "failed",
          executionStarted: true,
          delivered: false,
          error: "the model refused",
          ...outcome,
        });
      },
      cancel: () => {
        turn.isCancelled = true;
        log.push(`cancel ${text.replaceAll("\n", "+")}`);
        settled.resolve({ status: "cancelled", executionStarted: false, delivered: false });
        return true;
      },
    };
    queued.push(turn);
    turns.push(text);
    return { ...turn, id: "turn", accepted: Promise.resolve({ ok: true }) };
  },
}));
// mock-isolation: the run has no controller here; these tests need no permission ceiling.
vi.mock("./session-controller.message-injection.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./session-controller.message-injection.js")>()),
  readReplyOperationPermissionCeiling: () => undefined,
}));
// mock-isolation: no agent is being deleted; the combination of targets is real.
vi.mock("../agents/agent-lifecycle-registry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/agent-lifecycle-registry.js")>()),
  prepareAgentDeletionBlocked: () => () => false,
}));
vi.mock("./session-controller.identity.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./session-controller.identity.js")>()),
  isCurrentSessionControllerOperation: () => true,
  getSessionControllerEntryForOperation: () => ({ aliases: new Set([sessionKey]) }),
}));

const { wakeForOwed } = await import("./wake.js");
const { createAttemptResults, startingRun } = await import("../agents/exec-result-offers.js");

const sessionKey = "agent:main:chat";
const target: SessionEventTarget = {
  agentId: "main",
  sessionKey,
  sessionId: "chat",
  generation: "g",
  storePath: "chat",
};
const limits = ["a", "b", "c"].map((name) => `without-${name}`);
const targetOf = (...names: string[]) => ({
  ...target,
  toolsAllow: limits.filter((tool) => !names.some((name) => tool.endsWith(name))),
});
const rows = new Map<string, string>();
const log: string[] = [];
const model = {
  provider: "test",
  api: "openai-responses" as const,
  id: "model",
  baseUrl: "https://example.test",
};
let run: ReplyOperation;
let endRun: () => void;
let crashRun: () => void;
let attempt: AttemptResults;
let branch: SessionTreeEntry[];
let sent: string[];
let route: string | undefined;
const turns: string[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  setRuntimeConfigSnapshot({ agents: { entries: { main: {} } } });
  rows.clear();
  queued.length = 0;
  log.length = 0;
  route = "model";
  startRun();
  vi.spyOn(owedStore, "readPendingOwed").mockImplementation(async (item) => {
    const text = rows.get(item.id);
    return text === undefined ? undefined : { ...item, text };
  });
  vi.spyOn(owedStore, "fold").mockImplementation(async (first, others) => {
    rows.set(first.id, first.text);
    others.forEach((other) => rows.delete(other.id));
  });
  vi.spyOn(owedStore, "owe").mockImplementation(async (item) => {
    rows.set(item.id, item.text);
  });
  vi.spyOn(owedStore, "mayOweAgain").mockResolvedValue(true);
  vi.spyOn(owedStore, "withhold").mockImplementation(async (item, cause, disposition) => {
    if (rows.delete(item.id)) {
      log.push(`end ${item.id} ${disposition ?? cause}`);
    }
  });
});

async function stopGateway() {
  rows.clear();
  endRun();
  queued.splice(0).forEach((turn) => turn.cancel());
  await settle();
  gatewayWork.markGatewayRestartDraining();
  await settle();
  expect(waitingExecRequestOwners()).toEqual([]);
  gatewayWork.resetGatewayWorkAdmission();
}

afterEach(async () => {
  await stopGateway();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function startRun() {
  const ended = createDeferredCore();
  run = { ownerSettlement: ended.promise } as ReplyOperation;
  endRun = () => ended.resolve(undefined);
  crashRun = () => ended.reject(new Error("crashed"));
  branch = [];
  sent = [];
  attempt = createAttemptResults(run, () => branch);
  take();
  send();
}

const chatOwed = chatRef({ agentId: "main", sessionKey, storePath: "chat" });
const reader = () =>
  startingRun(chatOwed, { startedBy: new WeakRef(run) } as Parameters<typeof startingRun>[1]);

function take(): string | undefined {
  const [message] = attempt.take({ ...model, id: route ?? "silent" });
  if (message?.role !== "custom" || typeof message.content !== "string") {
    return undefined;
  }
  const { customType, content, display, details } = message;
  sent.push(content);
  const id = `entry-${branch.length}`;
  const timestamp = new Date().toISOString();
  branch.push({
    type: "custom_message",
    id,
    parentId: null,
    timestamp,
    customType,
    content,
    display,
    details,
  });
  return JSON.parse(content.split("(JSON string): ")[1]!) as string;
}
function send() {
  attempt.startCall();
  attempt.noteSent(route ? () => sent : undefined);
}
async function read() {
  const text = take();
  send();
  await attempt.onTurnAccepted();
  return text;
}

function owed(
  id: string,
  {
    sourceRunId = "run",
    ...extra
  }: Partial<Omit<Parameters<typeof wakeForOwed>[0], "owed">> & { sourceRunId?: string } = {
    startedBy: reader(),
  },
  text = id,
) {
  rows.set(id, text);
  return wakeForOwed({
    owed: {
      id,
      to: chatOwed,
      kind: "exec",
      text,
      originFacts: { sourceRunId },
    },
    requester: "owner",
    admit: async () => ({ target }),
    sessionId: "chat",
    ...extra,
  });
}
const texts = () => queued.map(({ text }) => text);
const settle = () => vi.advanceTimersByTimeAsync(0);

test("a result read while its wake waits out its second starts no turn", async () => {
  const receipt = owed("a");
  expect(await read()).toBe("a");
  await vi.advanceTimersByTimeAsync(5_000);
  expect(texts()).toEqual([]);
  expect(log).toEqual(["end a interrupted"]);
  await expect(receipt.settled).resolves.toBe(true);
});

test("the row of a read result ends before its queued turn is cancelled", async () => {
  const receipts = [owed("a"), owed("b")];
  await vi.advanceTimersByTimeAsync(1_000);
  expect(texts()).toEqual(["a\nb"]);
  await read();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(log).toEqual(["end a interrupted", "cancel a+b"]);
  expect(texts()).toHaveLength(1);
  await expect(Promise.all(receipts.map(({ settled }) => settled))).resolves.toEqual([true, true]);
});

test("a result that finishes after the run took another gets its own turn", async () => {
  owed("a");
  take();
  owed("b");
  await vi.advanceTimersByTimeAsync(1_000);
  expect(texts()).toEqual(["a"]);
  expect(await read()).toBeUndefined();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(texts()).toEqual(["a", "b"]);
  expect([...rows.keys()]).toEqual(["b"]);
});

test("a run reads the rest of a shared turn once the agent polled one result in it", async () => {
  const [first, second] = [owed("a"), owed("b")];
  await vi.advanceTimersByTimeAsync(1_000);
  first.withdraw();
  expect(await read()).toBe("b");
  await settle();
  expect(log).toEqual(["end a interrupted", "cancel a+b"]);
  await expect(second.settled).resolves.toBe(true);
});

test.each([false, true])(
  "a result read while a slow fold moves it into a polled one does not come back (restart: %s)",
  async (restart) => {
    const saved = createDeferredCore();
    vi.mocked(owedStore.fold).mockImplementationOnce(async (first, others) => {
      await saved.promise;
      rows.set(first.id, first.text);
      others.forEach((other) => rows.delete(other.id));
    });
    const first = owed("a");
    owed("b");
    await vi.advanceTimersByTimeAsync(1_000);
    first.withdraw();
    take();
    send();
    if (restart) {
      gatewayWork.markGatewayRestartDraining();
      saved.resolve(undefined);
      await settle();
    }
    await attempt.onTurnAccepted();
    saved.resolve(undefined);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(texts()).toEqual([]);
    expect([...rows.keys()]).toEqual([]);
  },
);

test("a newer result is not combined with one that was read but whose row could not be ended", async () => {
  const reread = createDeferredCore();
  owed("a");
  await vi.advanceTimersByTimeAsync(999);
  vi.mocked(owedStore.readPendingOwed).mockImplementationOnce(async (item) => {
    await reread.promise;
    return { ...item, text: "a" };
  });
  take();
  send();
  await vi.advanceTimersByTimeAsync(1);
  vi.mocked(owedStore.withhold).mockRejectedValueOnce(new Error("disk is full"));
  await attempt.onTurnAccepted();
  endRun();
  await settle();
  owed("b", {});
  reread.resolve(undefined);
  await vi.advanceTimersByTimeAsync(3_000);
  expect(texts()).toEqual(["b"]);
  expect(log[0]).toBe("end a interrupted");
});

test("a run reads the whole row when a fold failed but was saved", async () => {
  vi.mocked(owedStore.fold).mockImplementationOnce(async (first, others) => {
    rows.set(first.id, first.text);
    others.forEach((other) => rows.delete(other.id));
    throw new Error("connection lost");
  });
  owed("a");
  owed("b");
  await vi.advanceTimersByTimeAsync(3_000);
  expect(texts()).toEqual(["a\nb"]);
  expect(take()).toBe("a\nb");
});

const askedBy = (name: string) =>
  withExecRequestOwners({}, [createExecRequestOwner({ runId: name, agentId: "main", sessionKey })]);

test.each([false, true])(
  "a result of an earlier run survives a fold when the first one is polled (reports an error: %s)",
  async (reportsError) => {
    const saved = createDeferredCore();
    vi.mocked(owedStore.fold).mockImplementationOnce(async (first, others) => {
      if (!reportsError) {
        await saved.promise;
      }
      rows.set(first.id, first.text);
      others.forEach((other) => rows.delete(other.id));
      if (reportsError) {
        throw new Error("connection lost");
      }
    });
    const first = owed("a", {});
    const second = owed("b", {});
    const isRead = vi.fn();
    void second.settled.then(isRead);
    await vi.advanceTimersByTimeAsync(1_000);
    first.withdraw();
    saved.resolve(undefined);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(isRead).not.toHaveBeenCalled();
    expect(texts()).toEqual(["a\nb"]);
    queued.shift()!.read();
    await settle();
    expect(isRead).toHaveBeenCalledWith(true);
  },
);

test("a result that its run can still read does not join one of an earlier run", async () => {
  const options = askedBy("request");
  owed("a", { startedBy: reader(), options });
  owed("b", { options });
  owed("c", { startedBy: reader(), options });
  await vi.advanceTimersByTimeAsync(1_000);
  expect(texts()).toEqual(["a"]);
  expect(await read()).toBe("a");
  await vi.advanceTimersByTimeAsync(1_000);
  expect(texts()).toEqual(["a", "b\nc"]);
});

test("a result joins an older one that keeps its run from reading it", async () => {
  const options = askedBy("request");
  const first = owed("a", { options });
  owed("b", { startedBy: reader(), options });
  await vi.advanceTimersByTimeAsync(1_000);
  expect(texts()).toEqual(["a\nb"]);
  expect(await read()).toBeUndefined();
  first.withdraw();
  expect(await read()).toBe("b");
  await vi.advanceTimersByTimeAsync(1_000);
  expect(texts()).toEqual(["a\nb"]);
  expect([...rows.keys()]).toEqual([]);
});

test("a run reads results while they are joined, and none of them comes back", async () => {
  const saved = createDeferredCore();
  const store = vi.mocked(owedStore.fold).getMockImplementation()!;
  vi.mocked(owedStore.fold).mockImplementationOnce(async (...write) => {
    await saved.promise;
    await store(...write);
  });
  owed("a");
  owed("b");
  owed("x", { requester: "owner", options: { deliveryContext: { channel: "other", to: "peer" } } });
  await vi.advanceTimersByTimeAsync(1_000);
  expect(await read()).toBe("a\nb");
  saved.resolve(undefined);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(texts()).toEqual(["x"]);
  expect([...rows.keys()]).toEqual(["x"]);
});

test("a result that was joined although storage reported an error keeps every permission", async () => {
  vi.mocked(owedStore.fold).mockImplementationOnce(async (first, others) => {
    rows.set(first.id, first.text);
    others.forEach((other) => rows.delete(other.id));
    throw new Error("connection lost");
  });
  const options = askedBy("request");
  const admit = vi.fn(async () => ({ target }));
  const enqueue = vi.spyOn(handoff, "enqueueSessionEventForHost");
  owed("a", { options });
  owed("b", { options, admit, sourceRunId: "another run" });
  await vi.advanceTimersByTimeAsync(1_000);
  admit.mockClear();
  await vi.advanceTimersByTimeAsync(3_000);
  expect(texts()).toEqual(["a\nb"]);
  expect(admit).toHaveBeenCalledOnce();
  expect(enqueue.mock.calls.at(-1)?.[1]).toMatchObject({ sharedRuns: true });
});

test("a drain keeps a result whose fold was saved but reported an error", async () => {
  vi.mocked(owedStore.fold).mockImplementationOnce(async (first, others) => {
    rows.set(first.id, first.text);
    others.forEach((other) => rows.delete(other.id));
    throw new Error("connection lost");
  });
  const first = owed("a", {});
  owed("b");
  await vi.advanceTimersByTimeAsync(1_000);
  first.withdraw();
  expect(take()).toBe("b");
  send();
  gatewayWork.markGatewayRestartDraining();
  await settle();
  expect([...rows]).toEqual([["a", "a\nb"]]);
  await attempt.onTurnAccepted();
  expect([...rows]).toEqual([]);
});

test.each([
  { name: "has another model", extra: { model: { provider: "other", model: "other" } } },
  { name: "has another request", extra: { options: askedBy("another request") } },
  {
    name: "has no permission",
    extra: {
      admit: async () => {
        throw new OperatorRefusalError("access-ended");
      },
    },
  },
  { name: "was polled", end: "poll", expected: ["a\nc"] },
  { name: "is too long to join", extra: { size: 32_000 }, expected: ["a", "b", "c"] },
])("a run keeps its order around a result that $name", async ({ extra, end, expected }) => {
  const { size = 0, ...wake } = { size: undefined, ...extra };
  owed("a");
  const middle = owed("b", { startedBy: reader(), ...wake }, "b".padEnd(size));
  owed("c");
  if (end) {
    middle.withdraw();
  }
  await vi.advanceTimersByTimeAsync(1_000);
  const given: string[] = [];
  for (let text = await read(); text; text = await read()) {
    given.push(text.replaceAll(/ +/gu, ""));
  }
  expect(given).toEqual(expected ?? ["a\nb\nc"]);
});

async function whileRowIsRead(id: string, event: () => unknown) {
  const released = createDeferredCore();
  const real = vi.mocked(owedStore.readPendingOwed).getMockImplementation()!;
  let isHeld = false;
  vi.mocked(owedStore.readPendingOwed).mockImplementation(async (item) => {
    if (item.id === id && !isHeld) {
      isHeld = true;
      await released.promise;
    }
    return await real(item);
  });
  await vi.advanceTimersByTimeAsync(1_000);
  expect(isHeld).toBe(true);
  await event();
  released.resolve(undefined);
  await vi.advanceTimersByTimeAsync(5_000);
}

test("a result polled while the next one is checked is not told with it", async () => {
  const receipt = owed("a", {});
  owed("b", {});
  await whileRowIsRead("b", () => receipt.withdraw());
  expect(texts()).toEqual(["b"]);
  expect(log).toEqual(["end a user-stop"]);
});

test("a result taken as soon as the route confirms again is not joined with a later one", async () => {
  route = undefined;
  send();
  owed("a");
  owed("b", {});
  await whileRowIsRead("b", async () => {
    route = "model";
    take();
    send();
    expect(take()).toBe("a");
    send();
  });
  await attempt.onTurnAccepted();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(log).toContain("cancel a");
  expect(texts()).toEqual(["a", "b"]);
});

test("a result taken before the route stopped confirming is not joined with a later one", async () => {
  owed("a");
  take();
  send();
  route = undefined;
  take();
  send();
  owed("b");
  await vi.advanceTimersByTimeAsync(1_000);
  route = "model";
  take();
  send();
  await attempt.onTurnAccepted();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(log).toContain("cancel a");
  expect(texts()).toEqual(["a", "b"]);
});

test.each(["can read it", "polled it"])(
  "a result leaves no limit on a turn it did not join, because its run %s meanwhile",
  async (event) => {
    route = undefined;
    take();
    send();
    const checked = createDeferredCore();
    const admitsTo = (...names: string[]) => ({ target: targetOf(...names) });
    owed("a", { admit: async () => admitsTo("a") });
    owed("x", { model: { provider: "other", model: "other" } });
    const receipt = owed("b", {
      startedBy: reader(),
      admit: async () => {
        await checked.promise;
        return admitsTo("b");
      },
    });
    owed("c", { admit: async () => admitsTo("c") });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(queued).toEqual([]);
    if (event === "polled it") {
      receipt.withdraw();
    } else {
      route = "model";
      take();
      send();
    }
    checked.resolve(undefined);
    await settle();
    const joined = event === "polled it" ? ["a", "c"] : ["a"];
    expect(queued).toMatchObject([
      { text: joined.join("\n"), tools: targetOf(...joined).toolsAllow },
    ]);
  },
);

test.each([false, true])(
  "a run does not read results while they are joined past another one (joining fails: %s)",
  async (fails) => {
    const saved = createDeferredCore();
    const store = vi.mocked(owedStore.fold).getMockImplementation()!;
    vi.mocked(owedStore.fold).mockImplementationOnce(async (...write) => {
      await saved.promise;
      await store(...write);
    });
    route = undefined;
    take();
    send();
    owed("a");
    const middle = owed("x", { model: { provider: "other", model: "other" } });
    owed("c");
    await vi.advanceTimersByTimeAsync(1_000);
    route = "model";
    take();
    send();
    expect(take()).toBeUndefined();
    if (fails) {
      saved.reject(new Error("disk is full"));
    } else {
      saved.resolve(undefined);
    }
    await vi.advanceTimersByTimeAsync(fails ? 2_000 : 0);
    expect(texts()).toEqual([fails ? "a" : "a\nc"]);
    expect(take()).toBe(fails ? "a" : undefined);
    middle.withdraw();
  },
);

test("results of a run are batched as on main until its new attempt has reported", async () => {
  attempt = createAttemptResults(run, () => branch);
  owed("a");
  owed("b", { startedBy: undefined, model: { provider: "other", model: "other" } });
  owed("c");
  await vi.advanceTimersByTimeAsync(1_000);
  expect(texts()).toEqual(["a\nc"]);
});

test("a result whose turn failed is not offered to a run and comes back with its note", async () => {
  const receipt = owed("a");
  await vi.advanceTimersByTimeAsync(1_000);
  endRun();
  await settle();
  queued.shift()!.fail();
  await settle();
  expect([...rows.keys()]).toEqual(["a:retry-1"]);
  startRun();
  owed("b");
  await vi.advanceTimersByTimeAsync(3_000);
  expect(await read()).toBeUndefined();
  expect(texts()).toEqual([
    expect.stringMatching(/^Your last turn with this result failed.*\na$/u),
  ]);
  queued.shift()!.read();
  await expect(receipt.settled).resolves.toBe(true);
});

test("a result that its run read while the turn for it failed is not tried again", async () => {
  const receipt = owed("a");
  await vi.advanceTimersByTimeAsync(1_000);
  take();
  send();
  queued.shift()!.fail();
  await attempt.onTurnAccepted();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(texts()).toEqual([]);
  expect([...rows.keys()]).toEqual([]);
  await expect(receipt.settled).resolves.toBe(true);
});

test.each(["read", "polled"] as const)(
  "a result that is %s while its next try is saved gets no further turn",
  async (how) => {
    const saved = createDeferredCore();
    vi.mocked(owedStore.owe).mockImplementationOnce(async (item) => {
      await saved.promise;
      rows.set(item.id, item.text);
    });
    const receipt = owed("a");
    await vi.advanceTimersByTimeAsync(1_000);
    take();
    send();
    queued.shift()!.fail();
    await settle();
    if (how === "read") {
      await attempt.onTurnAccepted();
    } else {
      receipt.withdraw();
    }
    saved.resolve(undefined);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(texts()).toEqual([]);
    expect([...rows.keys()]).toEqual([]);
  },
);

test.each([
  { outcome: { answered: true }, left: [], isRead: true },
  { outcome: {}, left: ["a:retry-1"], isRead: false },
])("a turn that fails as the Gateway stops: $outcome", async ({ outcome, left, isRead }) => {
  const receipt = owed("a", {});
  await vi.advanceTimersByTimeAsync(1_000);
  gatewayWork.markGatewayRestartDraining();
  queued.shift()!.fail(outcome);
  await settle();
  expect([...rows.keys()]).toEqual(left);
  await expect(receipt.settled).resolves.toBe(isRead);
});

type Play = {
  owners: ("this run" | "own job" | "same ID" | "other ID")[];
  picks: [event: number, detail: number][];
  failures: ("before" | "after" | undefined)[];
  ending: "turns" | "drain";
  isOneRequest: boolean;
  routes: "reports" | "silent" | "changes";
  isHolding: boolean;
};

async function play(
  { owners, picks, failures, ending, isOneRequest, routes, isHolding: startsHolding }: Play,
  bindsRun = true,
) {
  turns.length = 0;
  route = routes === "silent" ? undefined : "model";
  take();
  send();
  const names = ["a", "b", "c"].slice(0, owners.length);
  const held: (() => void)[] = [];
  const seen = new Set<string>();
  const closed = new Set<string>();
  const claimed = new Set<string>();
  const answered = new Set<string>();
  const failing = failures.slice();
  const failedWith = new Set<string>();
  const stopped = new Set<string>();
  const options = isOneRequest ? askedBy("request") : undefined;
  const receipts = new Map<string, ReturnType<typeof owed>>();
  const launchers = new Map<string, ReplyOperation>();
  let isHolding = startsHolding;
  let isDraining = false;
  let inRequest: string[] | undefined;
  let isRequestStopped = false;
  const namesIn = (text: string) => names.filter((name) => text.split("\n").includes(name));
  const step = async <Result>(commit: () => Result): Promise<Result> => {
    const failure = isHolding ? failing.shift() : undefined;
    const hold = async () => {
      if (isHolding) {
        const released = createDeferredCore();
        held.push(() => released.resolve(undefined));
        await released.promise;
      }
    };
    await hold();
    if (failure === "before") {
      throw new Error("disk is full");
    }
    const result = commit();
    await hold();
    if (failure === "after") {
      throw new Error("connection lost");
    }
    return result;
  };
  vi.mocked(owedStore.readPendingOwed).mockImplementation((item) =>
    step(() => {
      const text = rows.get(item.id);
      return text === undefined ? undefined : { ...item, text };
    }),
  );
  vi.mocked(owedStore.fold).mockImplementation((first, others) =>
    step(() => {
      if (!rows.has(first.id)) {
        throw new Error("no longer queued");
      }
      rows.set(first.id, first.text);
      others.forEach((other) => rows.delete(other.id));
    }),
  );
  vi.mocked(owedStore.withhold).mockImplementation((item, cause) =>
    step(() => {
      rows.delete(item.id);
      if (cause === "user-stop") {
        stopped.add(item.id);
      }
    }),
  );
  vi.mocked(owedStore.owe).mockImplementation((item) =>
    step(() => void rows.set(item.id, item.text)),
  );
  vi.mocked(owedStore.mayOweAgain).mockImplementation((item) => step(() => !stopped.has(item.id)));
  const check = () => {
    const saved = [...rows.values()].flatMap(namesIn);
    for (const name of receipts.keys()) {
      if (!seen.has(name) && !closed.has(name)) {
        expect(claimed, `${name} is marked delivered, but no model saw it`).not.toContain(name);
        expect(saved, `${name} is lost`).toContain(name);
      }
    }
  };
  const readTurn = (detail = 0) => {
    const { id, text, tools, isCancelled, read: finish, fail, clear } = queued.shift()!;
    if (isCancelled || !rows.delete(id!)) {
      clear();
      return;
    }
    const told = namesIn(text);
    expect(tools, `the limits of a turn for ${told.join("+")}`).toEqual(
      targetOf(...told).toolsAllow,
    );
    told.forEach((name) => seen.add(name));
    if (held.length === 0) {
      expect(told.filter((name) => answered.has(name) && !closed.has(name))).toEqual([]);
    }
    if (detail % 4 === 1) {
      told.forEach((name) => failedWith.add(name));
      fail();
      return;
    }
    told.forEach((name) => answered.add(name));
    const others = new Map(rows);
    finish();
    others.forEach((value, key) => rows.set(key, value));
  };
  const events: { weight: number; can: () => unknown; run: (detail: number) => unknown }[] = [
    {
      weight: 4,
      can: () => receipts.size < names.length,
      run: () => {
        const name = names[receipts.size]!;
        const owner = owners[receipts.size]!;
        rows.set(name, name);
        if (isRequestStopped) {
          closed.add(name);
        }
        const receipt = wakeForOwed({
          owed: {
            id: name,
            to: chatOwed,
            kind: "exec",
            text: name,
            originFacts: {
              sourceRunId: owner === "other ID" ? "other" : "run",
              mcpTask: owner === "own job" || undefined,
            },
          },
          requester: "owner",
          admit: () => step(() => ({ target: targetOf(name) })),
          sessionId: "chat",
          startedBy: bindsRun && owner === "this run" ? reader() : undefined,
          options,
        });
        receipts.set(name, receipt);
        if (owner === "this run" || owner === "own job") {
          launchers.set(name, run);
        }
        void receipt.settled.then((isRead) => isRead && claimed.add(name));
      },
    },
    {
      weight: 3,
      can: () => held.length > 0,
      run: (detail) => held.splice(detail % held.length, 1)[0]!(),
    },
    { weight: 6, can: () => held.length > 0, run: () => held.shift()!() },
    {
      weight: 3,
      can: () => true,
      run: () => {
        const given = take()?.split("\n") ?? [];
        const own = [...launchers].filter(([, launcher]) => launcher === run);
        const due = own
          .map(([name]) => name)
          .filter(
            (name) =>
              given.includes(name) || (rows.has(name) && !closed.has(name) && !answered.has(name)),
          );
        expect(given, "a run skipped an earlier result of its own").toEqual(
          due.slice(0, given.length),
        );
      },
    },
    {
      weight: 3,
      can: () => true,
      run: () => {
        send();
        inRequest = route ? sent.slice() : undefined;
      },
    },
    {
      weight: 3,
      can: () => inRequest,
      run: () => {
        inRequest!.forEach((content) =>
          namesIn(JSON.parse(content.split("(JSON string): ")[1]!) as string).forEach((name) =>
            [seen, answered].forEach((told) => told.add(name)),
          ),
        );
        inRequest = undefined;
        void attempt.onTurnAccepted();
      },
    },
    {
      weight: 1,
      can: () => receipts.size > 0,
      run: (detail) => {
        const name = [...receipts.keys()][detail % receipts.size]!;
        closed.add(name);
        receipts.get(name)!.withdraw();
      },
    },
    {
      weight: 2,
      can: () => routes === "changes",
      run: (detail) => {
        route = [undefined, "model", "other"][detail % 3];
        inRequest = undefined;
      },
    },
    {
      weight: 1,
      can: () => routes !== "reports",
      run: () => {
        attempt = createAttemptResults(run, () => branch);
        inRequest = undefined;
      },
    },
    { weight: 3, can: () => true, run: () => vi.advanceTimersByTimeAsync(1_000) },
    { weight: 1, can: () => true, run: () => vi.advanceTimersByTimeAsync(4_000) },
    {
      weight: 2,
      can: () => queued.length > 0,
      run: (detail) => (detail % 3 === 0 ? queued.shift()!.clear() : readTurn(detail)),
    },
    {
      weight: 1,
      can: () => !isDraining,
      run: (detail) => {
        if (detail % 6 === 0) {
          isDraining = true;
          gatewayWork.markGatewayRestartDraining();
          queued.splice(0).forEach((turn) => turn.clear());
        } else if (detail % 6 === 1) {
          const stop = captureExecRequestCancellation({ agentId: "main", sessionKey });
          [...receipts.keys()].forEach((name) => closed.add(name));
          stop.cancel();
          isRequestStopped = isOneRequest;
          void stop.settle().catch(() => {});
        } else if (detail % 6 === 2) {
          endRun();
          startRun();
          inRequest = undefined;
        }
      },
    },
  ];
  const releaseAll = async () => {
    isHolding = false;
    held.splice(0).forEach((release) => release());
    await settle();
  };
  await using cleanup = new AsyncDisposableStack();
  cleanup.defer(async () => {
    await releaseAll();
    await stopGateway();
    startRun();
  });
  for (const [choice, detail] of picks) {
    const possible = events.filter(({ can }) => can());
    let ticket = choice % possible.reduce((sum, { weight }) => sum + weight, 0);
    await possible.find(({ weight }) => (ticket -= weight) < 0)!.run(detail);
    await settle();
    check();
  }
  await releaseAll();
  check();
  if (ending === "drain" && !isDraining) {
    isDraining = true;
    gatewayWork.markGatewayRestartDraining();
    queued.splice(0).forEach((turn) => turn.clear());
  }
  endRun();
  for (let turn = 0; turn < 12; turn++) {
    await vi.advanceTimersByTimeAsync(60_000);
    if (queued.length > 0) {
      readTurn();
    }
    await settle();
    check();
  }
  const left = new Set([...rows.values()].flatMap(namesIn));
  const mayLoseTry = isDraining && failures.some((failure) => failure !== undefined);
  for (const name of receipts.keys()) {
    if (mayLoseTry && failedWith.has(name)) {
      continue;
    }
    expect(answered.has(name) || closed.has(name) || left.has(name), `${name} got lost`).toBe(true);
  }
  if (!isDraining) {
    expect([...rows.keys()]).toEqual([]);
  }
  return { turns: turns.slice(), rows: [...rows], read: [...claimed] };
}

const plays = fc.record<Play>({
  owners: fc.array(fc.constantFrom("this run", "this run", "own job", "same ID", "other ID"), {
    minLength: 2,
    maxLength: 3,
  }),
  picks: fc.array(fc.tuple(fc.nat(10_000), fc.nat(10_000)), { maxLength: 50, size: "max" }),
  failures: fc.array(fc.option(fc.constantFrom("before", "after"), { nil: undefined, freq: 4 }), {
    maxLength: 15,
    size: "max",
  }),
  ending: fc.constantFrom("turns", "drain"),
  isOneRequest: fc.boolean(),
  isHolding: fc.boolean(),
  routes: fc.constantFrom("reports", "silent", "changes", "changes"),
});

test("a run that cannot confirm results changes no turn", async () => {
  await fc.assert(
    fc.asyncProperty(plays, async (one) => {
      const silent = { ...one, routes: "silent" as const };
      expect(await play(silent)).toEqual(await play(silent, false));
    }),
    { seed: 210_441, numRuns: 2_000 },
  );
}, 120_000);

test("marks no result delivered that no model saw, however storage is held", async () => {
  await fc.assert(
    fc.asyncProperty(plays, async (one) => void (await play(one))),
    { seed: 210_441, numRuns: 5_000 },
  );
}, 120_000);

const POINTS = ["before the send", "after the send", "during the row write", "after it"] as const;

async function readWith(
  point: (typeof POINTS)[number],
  event: () => unknown,
  accepts = () => true,
) {
  const at = async (reached: (typeof POINTS)[number]) => {
    if (reached === point) {
      await event();
      await settle();
    }
  };
  const written = createDeferredCore();
  const { withhold } = owedStore;
  if (point === "during the row write") {
    const real = vi.mocked(withhold).getMockImplementation()!;
    vi.mocked(withhold).mockImplementationOnce(async (...write) => {
      await written.promise;
      await real(...write);
    });
  }
  take();
  await at("before the send");
  send();
  await at("after the send");
  const accepted = accepts() ? attempt.onTurnAccepted() : undefined;
  await settle();
  await at("during the row write");
  written.resolve(undefined);
  await accepted;
  await at("after it");
}

test.each(POINTS.flatMap((point) => [false, true].map((queuedTurn) => ({ point, queuedTurn }))))(
  "a restart that drains $point leaves no read result for the next start (turn queued: $queuedTurn)",
  async ({ point, queuedTurn }) => {
    owed("a");
    owed("b");
    await vi.advanceTimersByTimeAsync(queuedTurn ? 1_000 : 0);
    await readWith(point, () => {
      gatewayWork.markGatewayRestartDraining();
      queued.forEach((turn) => turn.cancel());
    });
    await vi.advanceTimersByTimeAsync(5_000);
    expect([...rows.keys()]).toEqual([]);
    expect(log.filter((line) => line.startsWith("end"))).toEqual(
      queuedTurn ? ["end a interrupted"] : ["end a interrupted", "end b interrupted"],
    );
  },
);

test.each([false, true])(
  "a result that the run did not confirm stays for the next start (Stop: %s)",
  async (stopped) => {
    const request = createExecRequestOwner({ runId: "run", agentId: "main", sessionKey });
    owed("a", { startedBy: reader(), options: withExecRequestOwners({}, [request]) });
    take();
    send();
    gatewayWork.markGatewayRestartDraining();
    await settle();
    if (stopped) {
      const stop = captureExecRequestCancellation({ agentId: "main", sessionKey });
      stop.cancel();
      await stop.settle();
    }
    endRun();
    await settle();
    expect([...rows.keys()]).toEqual(stopped ? [] : ["a"]);
    expect(log).toEqual(stopped ? ["end a user-stop"] : []);
  },
);

test("a run takes nothing new during a drain, and the next start gets it", async () => {
  owed("a");
  gatewayWork.markGatewayRestartDraining();
  expect(await read()).toBeUndefined();
  await settle();
  owed("b");
  await settle();
  expect(await read()).toBeUndefined();
  expect([...rows.keys()]).toEqual(["a", "b"]);
  gatewayWork.resetGatewayWorkAdmission();
  owed("a", {});
  owed("b", {});
  await vi.advanceTimersByTimeAsync(1_000);
  expect(texts()).toEqual(["a\nb"]);
});

test.each(POINTS.slice(0, 2))("Stop %s withholds the result", async (point) => {
  const request = createExecRequestOwner({ runId: "run", agentId: "main", sessionKey });
  owed("a", { startedBy: reader(), options: withExecRequestOwners({}, [request]) });
  await readWith(point, async () => {
    const stop = captureExecRequestCancellation({ agentId: "main", sessionKey });
    stop.cancel();
    await stop.settle();
  });
  await vi.advanceTimersByTimeAsync(5_000);
  expect(log).toEqual(["end a user-stop"]);
  expect(texts()).toEqual([]);
});

test.each(
  POINTS.flatMap((point) =>
    [false, true].flatMap((saved) =>
      [false, true].map((queuedTurn) => ({ point, saved, queuedTurn })),
    ),
  ),
)(
  "a reset $point repeats only a result that was not read (saved: $saved, turn queued: $queuedTurn)",
  async ({ point, saved, queuedTurn }) => {
    const receipt = owed("a");
    await vi.advanceTimersByTimeAsync(queuedTurn ? 1_000 : 0);
    let isReset = false;
    await readWith(
      point,
      async () => {
        isReset = true;
        queued.splice(0).forEach((turn) => turn.clear());
        if (saved) {
          rows.clear();
        }
        endRun();
      },
      () => !isReset || point === "during the row write" || point === "after it",
    );
    const accepted = point === "during the row write" || point === "after it";
    await vi.advanceTimersByTimeAsync(5_000);
    expect(texts()).toEqual(accepted || saved ? [] : ["a"]);
    expect([...rows.keys()]).toEqual(accepted || saved ? [] : ["a"]);
    queued.splice(0).forEach((turn) => turn.read());
    await expect(receipt.settled).resolves.toBe(accepted || !saved);
  },
);

test.each(POINTS.slice(0, 2))(
  "access lost %s ends the result once, with that reason",
  async (point) => {
    const request = createExecRequestOwner({ runId: "run", agentId: "main", sessionKey });
    owed("a", { startedBy: reader(), options: withExecRequestOwners({}, [request]) });
    await readWith(
      point,
      async () => {
        const stop = captureExecRequestCancellation({ agentId: "main", sessionKey });
        stop.cancel(undefined, createAgentRunDirectAbortError("authority-revoked"));
        await stop.settle();
      },
      () => false,
    );
    await vi.advanceTimersByTimeAsync(5_000);
    expect(log).toEqual(["end a revoked"]);
    expect(texts()).toEqual([]);
  },
);

test.each([
  { refusal: new OperatorRefusalError("access-ended"), cause: "revoked" },
  { refusal: new WorkTurnedOffError("Notifications are disabled"), cause: "policy-refused" },
])("a result taken before its wake was refused is withheld: $cause", async ({ refusal, cause }) => {
  const receipt = owed("a", {
    startedBy: reader(),
    admit: async () => {
      throw refusal;
    },
  });
  await readWith("after the send", () => vi.advanceTimersByTimeAsync(1_000));
  expect(log).toEqual([`end a ${cause}`]);
  expect(await read()).toBeUndefined();
  await expect(receipt.settled).resolves.toBe(false);
});

test.each(POINTS)(
  "a wake that is refused for now %s changes nothing for the run",
  async (point) => {
    const admit = vi.fn(async () => {
      throw new Error("the chat's queue is full");
    });
    owed("a", { startedBy: reader(), admit });
    await readWith(point, () => vi.advanceTimersByTimeAsync(1_000));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(log).toEqual(["end a interrupted"]);
    expect(texts()).toEqual([]);
  },
);

test.each([false, true])(
  "a read result whose row cannot be ended is tried again, but a restart repeats it (restart: %s)",
  async (restart) => {
    const isFull = new Error("disk is full");
    vi.mocked(owedStore.withhold).mockRejectedValueOnce(isFull);
    if (restart) {
      vi.mocked(owedStore.withhold).mockRejectedValueOnce(isFull);
    }
    owed("a");
    await read();
    expect([...rows.keys()]).toEqual(["a"]);
    if (restart) {
      gatewayWork.markGatewayRestartDraining();
    }
    await vi.advanceTimersByTimeAsync(5_000);
    expect(texts()).toEqual([]);
    expect([...rows.keys()]).toEqual(restart ? ["a"] : []);
  },
);

test.each([
  { name: "ends", isTaken: false },
  { name: "ends", isTaken: true },
  { name: "crashes", isTaken: true },
  { name: "ends while its polled result cannot be saved", isTaken: true, isPolled: true },
])("a result settles during a drain once its run $name (taken: $isTaken)", async (end) => {
  const receipt = owed("a");
  const other = owed("b", {});
  const outcomes: string[] = [];
  void receipt.settled.then((isRead) => outcomes.push(`a ${isRead}`));
  void other.settled.then((isRead) => outcomes.push(`b ${isRead}`));
  if (end.isTaken) {
    take();
    send();
  }
  gatewayWork.markGatewayRestartDraining();
  await settle();
  expect(outcomes).toEqual(["b false"]);
  if (end.isPolled) {
    vi.mocked(owedStore.withhold).mockRejectedValue(new Error("disk is full"));
    receipt.withdraw();
    await settle();
  }
  (end.name === "crashes" ? crashRun : endRun)();
  await settle();
  expect(outcomes).toEqual(["b false", "a false"]);
  expect(waitingExecRequestOwners()).toEqual([]);
});

test("a poll during a drain cannot end a result whose run already ended", async () => {
  const receipt = owed("a");
  endRun();
  await settle();
  gatewayWork.markGatewayRestartDraining();
  await settle();
  await expect(receipt.settled).resolves.toBe(false);
  expect(receipt.withdraw()).toBe(false);
  expect([...rows.keys()]).toEqual(["a"]);
});

test("results of an ended run share a turn again", async () => {
  owed("a");
  take();
  endRun();
  await settle();
  owed("b", {});
  await vi.advanceTimersByTimeAsync(1_000);
  expect(texts()).toEqual(["a\nb"]);
});

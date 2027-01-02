import { beforeEach, expect, it, vi } from "vitest";
import type { AgentHarnessCompletionCustody as CompletionCustody } from "../agents/agent-harness-completion-custody.js";
import type { AgentHarnessCompletionScope as CompletionScope } from "../agents/agent-harness-completion-scope.js";
import { createAgentHarnessCompletionScope } from "../agents/agent-harness-completion-scope.js";
import { buildAnnounceIdempotencyKey } from "../agents/announce-idempotency.js";
import type { saveResultAndWake } from "../agents/subagents/result.js";

const mocks = vi.hoisted(() => ({
  deliver: vi.fn<typeof saveResultAndWake>(),
  loadRequester: vi.fn(),
  captureLimits: vi.fn(async () => undefined),
  readInput: vi.fn(async (_chat: unknown, _key: string): Promise<unknown> => undefined),
  custodyCurrent: true,
  runWithCustody: vi.fn(
    <T>(custody: CompletionCustody, _scope: CompletionScope, run: () => T): T => {
      if (!custody.isCurrent()) {
        throw new Error("Completion custody retired");
      }
      return run();
    },
  ),
}));
// mock-isolation: Keep process-global custody and Gateway continuation state outside this fixture.
vi.mock("../agents/agent-harness-completion-custody.js", () => ({
  captureAgentHarnessCompletionCustody: vi.fn(),
  createAgentHarnessCompletionEventSink: vi.fn(),
  runWithAgentHarnessCompletionCustody: mocks.runWithCustody,
}));
// mock-isolation: The SDK contract supplies its requester without a session store.
vi.mock("../agents/subagents/announce/subagent-announce-delivery.runtime.js", () => ({
  loadRequesterSessionEntry: mocks.loadRequester,
}));
// mock-isolation: The SDK contract checks that captured limits are passed on unchanged.
vi.mock("../agents/subagents/registry/subagent-requester-limits.js", () => ({
  captureRequesterLimits: mocks.captureLimits,
}));
// mock-isolation: The SDK contract inspects the saved result without waking a parent.
vi.mock("../agents/subagents/result.js", () => ({ saveResultAndWake: mocks.deliver }));
// mock-isolation: The SDK contract supplies the stored input without a database.
vi.mock("../config/sessions/session-pending-input-source.js", () => ({
  readSessionSubmittedInput: mocks.readInput,
}));
import * as completionSdk from "./agent-harness-completion.js";
import {
  deliverAgentHarnessCompletion,
  isDurableAgentHarnessCompletionDelivery,
  registerAgentHarnessCompletion,
  type AgentHarnessCompletionDelivery,
} from "./agent-harness-completion.js";

const direct = (): AgentHarnessCompletionDelivery => ({ delivered: true, path: "direct" });

it("delivers when the parent detaches just as a waiting attempt settles", async () => {
  const lookup = Promise.withResolvers<void>();
  const receipt = Promise.withResolvers<boolean>();
  let attached = true;
  const send = vi.fn(async (_result: string, assertCurrent: () => void) => {
    assertCurrent();
    return direct();
  });
  const owner = registerAgentHarnessCompletion({
    scope: createAgentHarnessCompletionScope(source),
    assignmentId: "parent-detaching",
    isCurrent: () => true,
    readiness: () => (attached ? "waiting" : "ready"),
    observeConsumption: () => {
      lookup.resolve();
      return receipt.promise;
    },
    deliver: send,
    retire: async () => {},
    settleExecution() {},
    onError(error: unknown) {
      throw error;
    },
  });
  try {
    const pending = owner.complete("saved answer");
    await lookup.promise;
    receipt.resolve(false);
    await receipt.promise;
    attached = false;
    await Promise.all([pending, owner.complete("saved answer")]);
    expect(send).toHaveBeenCalledExactlyOnceWith("saved answer", expect.any(Function));
    expect(owner.isConsumed()).toBe(true);
  } finally {
    owner.release();
  }
});

it("retires a native result consumed before its completion fact without delivering it again", async () => {
  const send = vi.fn(async () => direct());
  const retire = vi.fn(async () => {});
  const registration = {
    scope: createAgentHarnessCompletionScope(source),
    assignmentId: "already-consumed-native-turn",
    isCurrent: () => true,
    readiness: () => "ready" as const,
    observeConsumption: async () => false,
    deliver: send,
    retire,
    settleExecution() {},
    onError(error: unknown) {
      throw error;
    },
  };
  expect(() =>
    registerAgentHarnessCompletion({
      ...registration,
      scope: { ...registration.scope },
    }),
  ).toThrow("host-issued scope");
  const owner = registerAgentHarnessCompletion(registration);
  try {
    owner.consume();
    await owner.complete("native result");
    expect(send).not.toHaveBeenCalled();
    expect(retire).toHaveBeenCalledWith("consumed", expect.any(Function));
    expect(owner.isConsumed()).toBe(true);
  } finally {
    owner.release();
  }
});

it("keeps native consumption through an in-flight failure and separates a successor assignment", async () => {
  vi.useFakeTimers();
  const started = Promise.withResolvers<void>();
  const response = Promise.withResolvers<AgentHarnessCompletionDelivery>();
  const send = vi.fn((_completion: string, assertCurrent: () => void) => {
    assertCurrent();
    started.resolve();
    return response.promise;
  });
  const retire = vi.fn(async () => {});
  const registration = {
    scope: createAgentHarnessCompletionScope(source),
    assignmentId: "native-turn-one",
    isCurrent: () => true,
    readiness: () => "ready" as const,
    observeConsumption: async () => false,
    deliver: send,
    retire,
    settleExecution() {},
    onError(error: unknown) {
      throw error;
    },
  };
  const owner = registerAgentHarnessCompletion({
    ...registration,
    scope: createAgentHarnessCompletionScope({
      ...source,
      gatewayContextResolver: () => undefined,
    }),
  });
  const duplicate = registerAgentHarnessCompletion({
    ...registration,
    scope: createAgentHarnessCompletionScope({
      ...source,
      gatewayContextResolver: () => undefined,
    }),
  });
  const successorSend = vi.fn(async (_completion: string, assertCurrent: () => void) => {
    assertCurrent();
    return direct();
  });
  const successor = registerAgentHarnessCompletion({
    ...registration,
    assignmentId: "native-turn-two",
    deliver: successorSend,
  });
  try {
    const attempt = owner.complete("same native result");
    await started.promise;
    await duplicate.complete("same native result");
    duplicate.consume();
    response.resolve({ delivered: false, path: "none", error: "late transport failure" });
    await attempt;
    await vi.advanceTimersByTimeAsync(300_000);
    expect(send).toHaveBeenCalledOnce();
    expect(retire).toHaveBeenCalledWith("consumed", expect.any(Function));
    await successor.complete("same native result");
    expect(successorSend).toHaveBeenCalledOnce();
  } finally {
    owner.release();
    duplicate.release();
    successor.release();
    vi.useRealTimers();
  }
});

it("retires a receipt recovered during requester lookup before admitting a parent wake", async () => {
  const entered = Promise.withResolvers<void>();
  const resumeLookup = Promise.withResolvers<void>();
  mocks.captureLimits.mockImplementationOnce(async () => {
    entered.resolve();
    await resumeLookup.promise;
    return undefined;
  });
  const retire = vi.fn(async (_outcome: string, assertCurrent: () => void) => {
    assertCurrent();
  });
  const registration = {
    scope: createAgentHarnessCompletionScope(source),
    assignmentId: "recovered-native-turn",
    isCurrent: () => true,
    readiness: () => "ready" as const,
    observeConsumption: async () => false,
    deliver: (result: string, assertCurrent: () => void) =>
      deliver({
        result,
        isSourceSessionAdmissionAllowed: () => {
          try {
            assertCurrent();
            return true;
          } catch {
            return false;
          }
        },
      }),
    retire,
    settleExecution() {},
    onError(error: unknown) {
      throw error;
    },
  };
  const owner = registerAgentHarnessCompletion(registration);
  const replacement = registerAgentHarnessCompletion({
    ...registration,
    scope: createAgentHarnessCompletionScope(source),
  });
  try {
    const pending = owner.complete("native result");
    await entered.promise;
    replacement.consume();
    resumeLookup.resolve();
    await pending;
    expect(mocks.deliver).not.toHaveBeenCalled();
    expect(retire).toHaveBeenCalledExactlyOnceWith("consumed", expect.any(Function));
  } finally {
    resumeLookup.resolve();
    owner.release();
    replacement.release();
  }
});

it("cannot retire a successor from a released native delivery attempt", async () => {
  const entered = Promise.withResolvers<void>();
  const result = Promise.withResolvers<AgentHarnessCompletionDelivery>();
  const retire = vi.fn(async () => {});
  const owner = registerAgentHarnessCompletion({
    scope: createAgentHarnessCompletionScope(source),
    assignmentId: "released-native-attempt",
    isCurrent: () => true,
    readiness: () => "ready",
    observeConsumption: async () => false,
    deliver: () => {
      entered.resolve();
      return result.promise;
    },
    retire,
    settleExecution() {},
    onError(error) {
      throw error;
    },
  });
  const pending = owner.complete("old result");
  await entered.promise;
  owner.release();
  result.resolve(direct());
  await pending;
  expect(retire).not.toHaveBeenCalled();
  expect(() => owner.complete("successor result")).toThrow("registration is closed");
});

it("retires a duplicate observer after the shared delivery is abandoned", async () => {
  const started = Promise.withResolvers<void>();
  const response = Promise.withResolvers<AgentHarnessCompletionDelivery>();
  const send = vi.fn(() => {
    started.resolve();
    return response.promise;
  });
  const retire = vi.fn(async (outcome: string) => {
    if (outcome === "undelivered") {
      owner.release();
    }
  });
  const registration = {
    scope: createAgentHarnessCompletionScope(source),
    assignmentId: "abandoned-native-result",
    isCurrent: () => true,
    readiness: () => "ready" as const,
    observeConsumption: async () => false,
    deliver: send,
    retire,
    settleExecution() {},
    onError(error: unknown) {
      throw error;
    },
  };
  const owner = registerAgentHarnessCompletion(registration);
  const duplicate = registerAgentHarnessCompletion(registration);
  try {
    const pending = owner.complete("native result");
    await started.promise;
    await duplicate.complete("native result");
    response.resolve({ delivered: false, path: "none", recoveryBlocked: true });
    await pending;
    await duplicate.waitForDelivery();
    expect(send).toHaveBeenCalledOnce();
    expect(retire).toHaveBeenCalledWith("unavailable", expect.any(Function));
  } finally {
    owner.release();
    duplicate.release();
  }
});

it("accepts a duplicate receipt while undelivered retirement is still pending", async () => {
  const entered = Promise.withResolvers<void>();
  const persistence = Promise.withResolvers<void>();
  const send = vi.fn(async () => ({
    delivered: false,
    path: "none" as const,
    recoveryBlocked: true as const,
  }));
  const retire = vi.fn(async (outcome: string, assertCurrent: () => void) => {
    if (outcome === "undelivered") {
      entered.resolve();
      await persistence.promise;
      assertCurrent();
    }
  });
  const registration = {
    scope: createAgentHarnessCompletionScope(source),
    assignmentId: "retiring-native-result",
    isCurrent: () => true,
    readiness: () => "ready" as const,
    observeConsumption: async () => false,
    deliver: send,
    retire,
    settleExecution() {},
    onError(error: unknown) {
      throw error;
    },
  };
  const owner = registerAgentHarnessCompletion(registration);
  const duplicate = registerAgentHarnessCompletion(registration);
  try {
    const pending = owner.complete("native result");
    await entered.promise;
    await duplicate.complete("native result");
    duplicate.consume();
    persistence.resolve();
    await pending;
    await duplicate.waitForDelivery();
    expect(send).toHaveBeenCalledOnce();
    expect(retire).toHaveBeenCalledWith("consumed", expect.any(Function));
    expect(owner.isConsumed()).toBe(true);
  } finally {
    persistence.resolve();
    owner.release();
    duplicate.release();
  }
});

it("retries consumed retirement without redelivering after repeated persistence failures", async () => {
  vi.useFakeTimers();
  const send = vi.fn(async () => direct());
  const retire = vi
    .fn(async () => {})
    .mockRejectedValueOnce(new Error("write unavailable"))
    .mockRejectedValueOnce(new Error("write still unavailable"));
  const owner = registerAgentHarnessCompletion({
    scope: createAgentHarnessCompletionScope(source),
    assignmentId: "consumed-retirement",
    isCurrent: () => true,
    readiness: () => "ready",
    observeConsumption: async () => false,
    deliver: send,
    retire,
    settleExecution() {},
    onError() {},
  });
  try {
    await owner.complete("native result");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(retire).toHaveBeenCalledTimes(3);
    expect(send).toHaveBeenCalledOnce();
    expect(owner.isConsumed()).toBe(true);
  } finally {
    owner.release();
    vi.useRealTimers();
  }
});

const source = {
  requesterSessionKey: "main",
  requesterAgentId: "alternate",
  requesterSessionId: "requester-1",
  sourceSessionKey: "native-child:one",
  sourceRunId: buildAnnounceIdempotencyKey("native-result"),
};
type Input = Parameters<typeof deliverAgentHarnessCompletion>[0];
function params(overrides: Partial<Input> = {}) {
  return {
    scope: createAgentHarnessCompletionScope(source),
    childSessionKey: source.sourceSessionKey,
    childSessionId: "native-thread",
    announceId: "native-result",
    status: "succeeded" as const,
    result: "Child result",
    isSourceSessionAdmissionAllowed: () => true,
    ...overrides,
  };
}
const deliver = (overrides?: Parameters<typeof params>[0]) =>
  deliverAgentHarnessCompletion(params(overrides));
const rejects = (input: Partial<Input>, message: string) =>
  expect(deliver(input)).rejects.toThrow(message);
function custodyFixture() {
  const controller = new AbortController();
  const custody: CompletionCustody = {
    signal: controller.signal,
    isCurrent: () => mocks.custodyCurrent && !controller.signal.aborted,
    retain: () => custody,
    settleExecution: vi.fn(),
    release: () => controller.abort(),
  };
  return custody;
}

it.each<[string, AgentHarnessCompletionDelivery, boolean]>([
  ["direct result", { delivered: true, path: "direct" }, true],
  ["successful steer", { delivered: true, path: "steered" }, true],
  ["queued result", { delivered: true, path: "queued" }, false],
  ["failed result", { delivered: false, path: "direct" }, false],
])("preserves %s", (_name, delivery, durable) => {
  expect(isDurableAgentHarnessCompletionDelivery(delivery)).toBe(durable);
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.custodyCurrent = true;
  mocks.captureLimits.mockImplementation(async () => undefined);
  mocks.readInput.mockImplementation(async () => undefined);
  mocks.deliver.mockResolvedValue({ settled: new Promise(() => {}), withdraw: () => true });
  mocks.loadRequester.mockReturnValue({
    entry: { sessionId: source.requesterSessionId },
    canonicalKey: source.requesterSessionKey,
    agentId: source.requesterAgentId,
    storePath: "/isolated/alternate/sessions.json",
  });
});

it("saves the result for the exact requester chat under the announce id", async () => {
  const custody = custodyFixture();
  const input = params();
  await expect(deliver({ ...input, completionCustody: custody })).resolves.toEqual({
    delivered: true,
    path: "direct",
  });
  expect(mocks.runWithCustody.mock.calls).toEqual([[custody, input.scope, expect.any(Function)]]);
  expect(mocks.loadRequester).toHaveBeenCalledExactlyOnceWith("main", "alternate");
  expect(mocks.deliver).toHaveBeenCalledOnce();
  const [owed, parentSessionId] = mocks.deliver.mock.calls[0]!;
  expect(owed).toMatchObject({
    id: source.sourceRunId,
    to: {
      agentId: "alternate",
      sessionKey: "main",
      storePath: "/isolated/alternate/sessions.json",
    },
    text: expect.stringContaining("Child result"),
    originFacts: { subagent: { childSessionKey: source.sourceSessionKey } },
  });
  expect(parentSessionId).toBe(source.requesterSessionId);
  expect(completionSdk.captureAgentHarnessCompletionCustody).toBeTypeOf("function");
  expect(completionSdk.createAgentHarnessCompletionEventSink).toBeTypeOf("function");
  expect(Object.hasOwn(completionSdk, "runWithAgentHarnessCompletionCustody")).toBe(false);
});

it.each([
  { how: "started a turn with", suffix: ":user" },
  { how: "added to a running turn", suffix: ":active-wake" },
])("doesn't save a result again that v2026.12.24 $how", async ({ suffix }) => {
  const key = `${source.sourceRunId}${suffix}`;
  let input: unknown = { source: "pending", state: "queued" };
  mocks.readInput.mockImplementation(async (_chat, asked) => (asked === key ? input : undefined));
  await deliver();
  expect(mocks.deliver).toHaveBeenCalledOnce();
  input = { source: "transcript" };
  await expect(deliver()).resolves.toEqual({ delivered: true, path: "direct" });
  expect(mocks.deliver).toHaveBeenCalledOnce();
});

it("rejects copied scopes and retired source owners before saving", async () => {
  const input = params();
  await rejects({ ...input, scope: { ...input.scope } }, "host-issued scope");
  await rejects({ ...input, isSourceSessionAdmissionAllowed: () => false }, "source owner retired");
  expect(mocks.deliver).not.toHaveBeenCalled();
});

it.each(["custody", "source"] as const)(
  "saves nothing when the %s retires while the requester is looked up",
  async (retired) => {
    let sourceCurrent = true;
    mocks.captureLimits.mockImplementation(async () => {
      if (retired === "custody") {
        mocks.custodyCurrent = false;
      } else {
        sourceCurrent = false;
      }
      return undefined;
    });
    await rejects(
      {
        completionCustody: custodyFixture(),
        isSourceSessionAdmissionAllowed: () => sourceCurrent,
      },
      "source owner retired",
    );
    expect(mocks.deliver).not.toHaveBeenCalled();
  },
);

it("saves nothing once the caller has stopped", async () => {
  await rejects({ signal: AbortSignal.abort(new Error("stopped")) }, "stopped");
  expect(mocks.deliver).not.toHaveBeenCalled();
});

it("passes on that a result couldn't be saved", async () => {
  mocks.deliver.mockRejectedValue(new Error("database is locked"));
  await rejects({}, "database is locked");
});

it("keeps a result until it is saved, however often saving fails", async () => {
  vi.useFakeTimers();
  for (let failure = 0; failure < 10; failure += 1) {
    mocks.deliver.mockRejectedValueOnce(new Error("database is locked"));
  }
  const retire = vi.fn(async () => {});
  const owner = registerAgentHarnessCompletion({
    scope: createAgentHarnessCompletionScope(source),
    assignmentId: "busy-database",
    isCurrent: () => true,
    readiness: () => "ready",
    observeConsumption: async () => false,
    deliver: () => deliver(),
    retire,
    settleExecution() {},
    onError() {},
  });
  try {
    await owner.complete("native result");
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(mocks.deliver).toHaveBeenCalledTimes(11);
    expect(retire).toHaveBeenCalledExactlyOnceWith("consumed", expect.any(Function));
  } finally {
    owner.release();
    vi.useRealTimers();
  }
});

it("does not retry a result whose requester is gone", async () => {
  mocks.deliver.mockResolvedValue(undefined);
  await expect(deliver()).resolves.toMatchObject({ delivered: false, recoveryBlocked: true });
  mocks.loadRequester.mockReturnValue({ agentId: "alternate", entry: undefined });
  await expect(deliver()).resolves.toMatchObject({ delivered: false, recoveryBlocked: true });
  expect(mocks.deliver).toHaveBeenCalledOnce();
});

import { afterEach, expect, it, vi } from "vitest";
import {
  bindMessageInjectionAdmission,
  MessageInjectionAcceptedUnconfirmedError,
} from "../../../auto-reply/reply/message-injection-authority.js";
import type { UserMessage } from "../../../llm/types.js";
import { resolveReplyMessageInjectionFailure } from "../../../sessions/session-controller.message-injection-failure.js";
import { createUserTurnTranscriptRecorder } from "../../../sessions/user-turn-transcript.js";
import { createTestUserTurnTranscriptTarget } from "../../../sessions/user-turn-transcript.test-support.js";
import { createDeferredCore as deferred } from "../../../shared/deferred.js";
import type { AgentHarnessQuestionGatewayCall } from "../../harness/gateway-question-dispatch.js";
import { runAgentHarnessGatewayQuestion } from "../../harness/gateway-question.js";
import { createAgentRunRestartAbortError } from "../../run-termination.js";
import {
  createAssistant,
  createAssistantResultStream,
  createTestSession,
  registerAgentSessionLoopTestLifecycle,
  streamMocks,
} from "../../sessions/agent-session-loop-correctness.test-support.js";
import type { AgentSessionEvent } from "../../sessions/agent-session-types.js";
import { registerQueuedUserMessageRetirement } from "../../sessions/queued-user-message-retirement.js";
import {
  reportSteeringMessagePersistenceFailure,
  setSteeringMessageIdentity,
} from "../../sessions/steering-message-identity.js";
import { createStubTool } from "../../test-helpers/agent-tool-stubs.js";
import {
  claimEmbeddedPendingUserInputAnswer,
  steerActiveSessionWithOptionalDeliveryWait,
} from "./attempt-queue-message.js";

type Session = Parameters<typeof steerActiveSessionWithOptionalDeliveryWait>[0];
type Options = NonNullable<Parameters<typeof steerActiveSessionWithOptionalDeliveryWait>[2]>;
type Message = Parameters<typeof setSteeringMessageIdentity>[0];
const terminalError =
  "active session ended before queued steering message was committed to the transcript";
const timeoutError = "queued steering message was not committed to the transcript before timeout";
const image = { type: "image" as const, data: "abc", mimeType: "image/png" };

afterEach(() => vi.useRealTimers());
registerAgentSessionLoopTestLifecycle();

function message(text: string, identity: string = text): Message {
  const entry = { role: "user", content: [{ type: "text", text }], timestamp: 1 } satisfies Message;
  setSteeringMessageIdentity(entry, identity);
  return entry;
}

function fixture(queue: Message[] = [], target = queue[0], prepare?: () => Promise<void>) {
  const listeners = new Set<(event: AgentSessionEvent) => unknown>();
  const retire = vi.fn(() => true);
  const accepted = vi.fn();
  const settled = vi.fn();
  const abort = new AbortController();
  if (target) {
    registerQueuedUserMessageRetirement(target, retire);
  }
  const session: Session = {
    agent: {
      cancelSteeringMessage: (predicate) => {
        const index = queue.findIndex(predicate);
        return index < 0 ? undefined : queue.splice(index, 1)[0];
      },
    },
    steer: async (_text, _images, _recorder, _media, _imageOrder, identity) => {
      if (target) {
        setSteeringMessageIdentity(target, identity);
      }
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return {
    session,
    queue,
    listeners,
    retire,
    accepted,
    settled,
    abort,
    emit(event: AgentSessionEvent) {
      for (const listener of listeners) {
        listener(event);
      }
    },
    wait(text: string, options: Options = {}) {
      return steerActiveSessionWithOptionalDeliveryWait(
        session,
        text,
        {
          deliveryTimeoutMs: prepare ? undefined : 10_000,
          waitForTranscriptCommit: true,
          ...options,
        },
        undefined,
        undefined,
        undefined,
        prepare,
      );
    },
  };
}

function observe<T>(promise: Promise<T>) {
  const result: { value?: T; error?: unknown } = {};
  return {
    result,
    isSettled: () => Object.keys(result).length > 0,
    done: promise.then(
      (value) => Object.assign(result, { value }),
      (error: unknown) => Object.assign(result, { error }),
    ),
  };
}

async function admittedFixture(
  consume: Parameters<typeof bindMessageInjectionAdmission>[1],
  simulatedEvents = false,
) {
  const { session } = await createTestSession();
  vi.useFakeTimers();
  const prepare = async () => {};
  bindMessageInjectionAdmission(prepare, consume);
  const f = fixture([], undefined, prepare);
  f.session.agent = session.agent;
  f.session.steer = session.steer.bind(session);
  if (!simulatedEvents) {
    f.session.subscribe = session.subscribe.bind(session);
  }
  return { ...f, realSession: session };
}

it("keeps a steer through a long tool and delivers it at the next model boundary", async () => {
  const started = deferred();
  const release = deferred();
  const requests: string[] = [];
  streamMocks.streamSimple.mockImplementation((model, context) => {
    requests.push(JSON.stringify(context.messages));
    return createAssistantResultStream(
      createAssistant(
        model,
        requests.length === 1
          ? [{ type: "toolCall", id: "held", name: "hold", arguments: {} }]
          : "Done",
        requests.length === 1 ? "toolUse" : "stop",
      ),
    );
  });
  const { session } = await createTestSession({
    customTools: [
      {
        ...createStubTool("hold"),
        interruptible: true,
        execute: async (_id, _params, signal) => {
          signal?.addEventListener("abort", () => release.resolve(), { once: true });
          started.resolve();
          await release.promise;
          return { content: [{ type: "text", text: "Tool complete" }], details: {} };
        },
      },
    ],
  });
  const active = session.prompt("Start the tool");
  await started.promise;
  vi.useFakeTimers();
  const accepted = vi.fn();
  const waiting = observe(
    steerActiveSessionWithOptionalDeliveryWait(session, "Pending correction", {
      steeringTiming: "after-tool",
      waitForTranscriptCommit: true,
      onQueueAccepted: accepted,
    }),
  );
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(accepted).toHaveBeenCalledExactlyOnceWith(true);
    await vi.advanceTimersByTimeAsync(120_001);
    expect(waiting.isSettled()).toBe(false);
    expect(session.getSteeringMessages()).toEqual(["Pending correction"]);
  } finally {
    vi.useRealTimers();
    release.resolve();
    await active;
    await waiting.done;
  }
  expect(waiting.result.error).toBeUndefined();
  expect(requests).toHaveLength(2);
  expect(requests[1]).toContain("Pending correction");
  expect(session.getSteeringMessages()).toEqual([]);
});

it("withdraws an accepted, unread steer when its sender loses access", async () => {
  const f = fixture([message("pending correction")]);
  await steerActiveSessionWithOptionalDeliveryWait(f.session, "pending correction", {
    queueIdentity: "pending correction",
    waitForTranscriptCommit: false,
    withdrawalSignal: f.abort.signal,
    onQueueSettled: f.settled,
  });
  expect(f.settled).not.toHaveBeenCalled();
  f.abort.abort();
  await vi.waitFor(() => expect(f.settled).toHaveBeenCalledOnce());
  expect(f.settled.mock.calls[0]?.[0]).toMatchObject({ name: "MessageInjectionWithdrawnError" });
});

it.each([
  "transcript_commit_timeout",
  "tool_boundary_timeout",
  "session_ended",
  "session_handoff",
  "steering_closed",
  "source_cancelled",
] as const)("reports %s after withdrawing the exact pending steer", async (runtimeReason) => {
  vi.useFakeTimers();
  const target = message("pending correction");
  const f = fixture([target]);
  const closed = new AbortController();
  if (runtimeReason === "tool_boundary_timeout") {
    f.session.agent!.getToolInterruptionStatus = () => ({
      interruptible: [],
      blocked: [{ toolCallId: "held-tool", toolName: "synthetic_tool" }],
    });
  }
  const waiting = observe(
    steerActiveSessionWithOptionalDeliveryWait(
      f.session,
      "pending correction",
      {
        queueIdentity: "pending correction",
        waitForTranscriptCommit: true,
        deliveryTimeoutMs: runtimeReason.endsWith("timeout") ? 120_000 : undefined,
        abortSignal: f.abort.signal,
        onQueueAccepted: f.accepted,
        onQueueSettled: f.settled,
      },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { closedSignal: closed.signal, withdrawnMail: [] },
    ),
  );
  await vi.advanceTimersByTimeAsync(0);
  expect(f.accepted).toHaveBeenCalledExactlyOnceWith(true);
  expect(waiting.isSettled()).toBe(false);
  if (runtimeReason.endsWith("timeout")) {
    await vi.advanceTimersByTimeAsync(120_000);
  } else if (runtimeReason === "session_ended" || runtimeReason === "session_handoff") {
    f.emit({ type: runtimeReason === "session_ended" ? "agent_settled" : "agent_handoff" });
  } else if (runtimeReason === "steering_closed") {
    closed.abort(createAgentRunRestartAbortError());
  } else {
    f.abort.abort();
  }
  await waiting.done;
  expect(waiting.result.error).toMatchObject({
    name: "MessageInjectionWithdrawnError",
    runtimeReason,
  });
  expect(f.settled).toHaveBeenCalledExactlyOnceWith(waiting.result.error, closed.signal.reason);
  expect(
    resolveReplyMessageInjectionFailure(waiting.result.error, { accepted: true }),
  ).toMatchObject({
    status: "rejected",
    reason: "injection_unavailable",
    runtimeReason,
  });
  expect(f.queue).toEqual([]);
  expect(f.listeners).toHaveLength(0);
});

it("collects accepted session mail before closing returns and refuses a send still in flight", async () => {
  const { session } = await createTestSession();
  const closed = new AbortController();
  const withdrawnMail: UserMessage[] = [];
  const send = (text: string, withdrawalSignal?: AbortSignal) =>
    steerActiveSessionWithOptionalDeliveryWait(
      session,
      text,
      {
        waitForTranscriptCommit: false,
        withdrawalSignal,
        userTurnTranscriptRecorder: createUserTurnTranscriptRecorder({
          input: { text, provenance: { kind: "inter_session", sourceTool: "sessions_send" } },
          target: createTestUserTurnTranscriptTarget(),
        }),
      },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { closedSignal: closed.signal, withdrawnMail },
    );
  await send("first");
  await send("second");
  await send("withdrawable", new AbortController().signal);
  const inFlight = observe(send("in flight"));

  closed.abort();
  // No await in between: the attempt saves this list once, right after closing.
  expect(withdrawnMail.map((entry) => JSON.stringify(entry.content))).toEqual([
    expect.stringContaining("first"),
    expect.stringContaining("second"),
  ]);
  await inFlight.done;
  expect(inFlight.result.error).toBeInstanceOf(Error);
  expect(withdrawnMail).toHaveLength(2);
  expect(session.getSteeringMessages()).toEqual([]);
});

it("retains real enqueued input when admission cleanup fails", async () => {
  const f = await admittedFixture(async (consume) => {
    consume();
    throw new Error("admission cleanup failed");
  });
  const waiting = observe(f.wait("already owned input"));
  await vi.advanceTimersByTimeAsync(0);
  expect(f.realSession.getSteeringMessages()).toEqual(["already owned input"]);
  expect(waiting.isSettled()).toBe(true);
  await waiting.done;
  expect(waiting.result.error).toBeInstanceOf(MessageInjectionAcceptedUnconfirmedError);
});

it.each([
  { cause: "abort", admission: "rejected" },
  { cause: "handoff", admission: "fulfilled" },
])("joins $admission cleanup after $cause loses queue custody", async ({ cause, admission }) => {
  const installed = deferred();
  const cleanup = deferred();
  const f = await admittedFixture(async (consume) => {
    const result = consume();
    installed.resolve();
    await cleanup.promise;
    if (admission === "rejected") {
      throw new Error("admission cleanup failed after installation");
    }
    return result;
  }, true);
  const waiting = observe(
    f.wait("input left the queue", {
      abortSignal: f.abort.signal,
      onQueueAccepted: f.accepted,
    }),
  );
  try {
    await installed.promise;
    expect(f.realSession.agent.cancelSteeringMessage(() => true)?.role).toBe("user");
    if (cause === "abort") {
      f.abort.abort();
    } else {
      f.emit({ type: "agent_handoff" });
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(waiting.isSettled()).toBe(false);
    expect(f.accepted).not.toHaveBeenCalled();
    cleanup.resolve();
    await waiting.done;
    expect(waiting.result.value).toMatchObject({ transcriptCommit: "unconfirmed" });
    expect(f.accepted).not.toHaveBeenCalledWith(false);
    expect(f.listeners).toHaveLength(0);
  } finally {
    cleanup.resolve();
    await waiting.done;
  }
});

it("closes admission on pre-enqueue persistence failure when the observer throws", async () => {
  const entered = deferred();
  const release = deferred();
  const f = await admittedFixture(async (consume) => {
    entered.resolve();
    await release.promise;
    return consume();
  });
  const steering = vi.spyOn(f.session, "steer");
  const queueIdentity = "pre-enqueue-persistence-failure";
  const persistenceError = new Error("input persistence failed before enqueue");
  f.settled.mockImplementation(() => {
    throw new Error("settlement observer failed");
  });
  const waiting = observe(
    f.wait("must not enqueue", {
      queueIdentity,
      onQueueAccepted: f.accepted,
      onQueueSettled: f.settled,
    }),
  );
  try {
    await entered.promise;
    reportSteeringMessagePersistenceFailure(
      message("must not enqueue", queueIdentity),
      persistenceError,
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(waiting.isSettled()).toBe(false);
    expect(f.accepted).not.toHaveBeenCalled();
    release.resolve();
    await waiting.done;
    expect(waiting.result.error).toMatchObject({
      cause: expect.objectContaining({ message: persistenceError.message }),
    });
    expect(f.realSession.agent.hasQueuedMessages()).toBe(false);
    expect(f.realSession.getSteeringMessages()).toEqual([]);
    expect(f.accepted).toHaveBeenCalledExactlyOnceWith(false);
    expect(f.settled).toHaveBeenCalledOnce();
  } finally {
    release.resolve();
    await Promise.allSettled([
      waiting.done,
      ...steering.mock.results.map((result) => result.value),
    ]);
  }
});

it.each(["message_end", "agent_handoff"] as const)(
  "keeps admission-only steering owned until %s",
  async (terminal) => {
    vi.useFakeTimers();
    const target = message("admitted guidance");
    const unrelated = message("unrelated guidance");
    const f = fixture([target, unrelated], target);
    await f.wait("admitted guidance", {
      waitForTranscriptCommit: false,
      deliveryTimeoutMs: 1,
      abortSignal: f.abort.signal,
      onQueueAccepted: f.accepted,
      onQueueSettled: f.settled,
    });
    expect(f.accepted).toHaveBeenCalledExactlyOnceWith(true);
    expect(f.settled).not.toHaveBeenCalled();
    expect(f.listeners).toHaveLength(1);
    f.abort.abort();
    await vi.advanceTimersByTimeAsync(2);
    expect(f.queue).toEqual([target, unrelated]);
    if (terminal === "message_end") {
      f.queue.shift();
      f.emit({ type: terminal, message: target });
    } else {
      f.emit({ type: terminal });
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(f.queue).toEqual([unrelated]);
    expect(f.listeners).toHaveLength(0);
    expect(f.settled).toHaveBeenCalledExactlyOnceWith(
      terminal === "message_end"
        ? undefined
        : expect.objectContaining({ name: "MessageInjectionWithdrawnError" }),
      undefined,
    );
    expect(f.retire).toHaveBeenCalledTimes(terminal === "message_end" ? 0 : 1);
    expect(f.accepted).toHaveBeenCalledExactlyOnceWith(true);
  },
);
it.each(["text", "offloaded", "recorded"] as const)(
  "keeps %s replies distinct from harness secrets",
  async (kind) => {
    const secretValue = "test-secret-value-123";
    const sessionKey = "agent:main:secret-transcript";
    const media = [{ path: "/tmp/image.png", contentType: "image/png" }];
    const recorder = createUserTurnTranscriptRecorder({
      input: { text: secretValue, ...(kind === "recorded" ? { media } : {}) },
      target: createTestUserTurnTranscriptTarget({ sessionKey }),
    });
    const persistApproved = vi.spyOn(recorder, "persistApproved").mockResolvedValue(undefined);
    const pendingSecret = runAgentHarnessGatewayQuestion({
      questions: [
        {
          id: "credential",
          header: "API key",
          question: "Enter the requested credential",
          isSecret: true,
          options: [],
        },
      ],
      sessionKey,
      timeoutMs: 60_000,
      gatewayCall: vi.fn<AgentHarnessQuestionGatewayCall>(),
      delivery: { onBlockReply: vi.fn(async () => undefined) },
    });
    const steer = vi.fn(async () => undefined);
    await steerActiveSessionWithOptionalDeliveryWait(
      { steer, subscribe: () => () => {} },
      secretValue,
      {
        isInboundUserMessage: true,
        currentInboundContext: {
          text: "Replied message (untrusted, for context): Enter the requested credential",
        },
        userTurnTranscriptRecorder: recorder,
        ...(kind === "offloaded" ? { media } : {}),
      },
      sessionKey,
    );
    await expect(pendingSecret).resolves.toEqual(
      kind === "text"
        ? { status: "answered", answers: { answers: { credential: [secretValue] } } }
        : { status: "cancelled" },
    );
    expect(persistApproved).not.toHaveBeenCalled();
    expect(recorder.hasPersisted()).toBe(false);
    expect(steer).toHaveBeenCalledTimes(kind === "text" ? 0 : 1);
  },
);

it("rejects only the exact drained steer when its transcript append fails", async () => {
  const failed = message("same text", "failed");
  const surviving = message("same text", "surviving");
  const f = fixture();
  const failedWait = f.wait("same text", {
    queueIdentity: "failed",
    abortSignal: f.abort.signal,
  });
  const survivingWait = f.wait("same text", {
    queueIdentity: "surviving",
    abortSignal: f.abort.signal,
  });
  const rejection = expect(failedWait).rejects.toThrow("SQLite transcript append failed");
  try {
    expect(f.listeners).toHaveLength(2);
    reportSteeringMessagePersistenceFailure(failed, new Error("SQLite transcript append failed"));
    await rejection;
    expect(f.listeners).toHaveLength(1);
    f.emit({ type: "message_end", message: surviving });
    await expect(survivingWait).resolves.toBeUndefined();
    expect(f.listeners).toHaveLength(0);
  } finally {
    f.abort.abort();
    await Promise.allSettled([failedWait, survivingWait, rejection]);
  }
});

it("removes only the timed-out steer and preserves unrelated rich payloads", async () => {
  vi.useFakeTimers();
  const unrelated = { role: "user", content: [image], timestamp: 1 } satisfies Message;
  const target = message("timed-out completion announce");
  const trailing = {
    role: "custom",
    customType: "notice",
    content: "keep",
    display: false,
    timestamp: 3,
  } satisfies Message;
  const f = fixture([unrelated, target, trailing], target);
  const wait = f.wait("timed-out completion announce", { deliveryTimeoutMs: 1 });
  const rejection = expect(wait).rejects.toThrow(timeoutError);
  await vi.advanceTimersByTimeAsync(1);
  await rejection;
  expect(f.queue).toEqual([unrelated, trailing]);
  expect(f.queue[0]).toBe(unrelated);
  expect(unrelated.content[0]).toBe(image);
  expect(f.queue[1]).toBe(trailing);
  expect(f.retire).toHaveBeenCalledOnce();
});

it.each(["terminal", "abort"] as const)(
  "fences %s cancellation before delayed preparation can enqueue",
  async (cause) => {
    const preparation = deferred();
    const started = deferred();
    const returned = deferred();
    const f = fixture();
    let enqueued = false;
    f.session.steer = async (_text, _images, _recorder, _media, _order, _identity, canInject) => {
      started.resolve();
      await preparation.promise;
      try {
        if (canInject && !canInject()) {
          throw new Error("active session is finalizing");
        }
        enqueued = true;
      } finally {
        returned.resolve();
      }
    };
    const wait = f.wait("delayed steer", {
      abortSignal: f.abort.signal,
      onQueueAccepted: f.accepted,
    });
    const rejection = expect(wait).rejects.toThrow(
      cause === "terminal"
        ? terminalError
        : "queued steering message was cancelled before acceptance",
    );
    await started.promise;
    if (cause === "terminal") {
      f.emit({ type: "agent_settled" });
    } else {
      f.abort.abort();
    }
    preparation.resolve();
    await rejection;
    await returned.promise;
    expect(enqueued).toBe(false);
    expect(f.accepted).toHaveBeenCalledExactlyOnceWith(false);
  },
);

it("cancels an enqueued steer before its acceptance promise settles", async () => {
  const acceptance = deferred();
  const enqueued = deferred();
  const returned = deferred();
  const target = message("queued before settlement");
  const f = fixture([target]);
  f.session.steer = async (_text, _images, _recorder, _media, _order, identity) => {
    setSteeringMessageIdentity(target, identity);
    enqueued.resolve();
    await acceptance.promise;
    returned.resolve();
  };
  const wait = f.wait("queued before settlement", { onQueueAccepted: f.accepted });
  const rejection = expect(wait).rejects.toThrow(terminalError);
  await enqueued.promise;
  f.emit({ type: "agent_settled" });
  await rejection;
  expect(f.queue).toEqual([]);
  expect(f.retire).toHaveBeenCalledOnce();
  expect(f.listeners).toHaveLength(0);
  expect(f.accepted).toHaveBeenCalledExactlyOnceWith(false);
  acceptance.resolve();
  await returned.promise;
  await Promise.resolve();
  expect(f.queue).toEqual([]);
  expect(f.accepted).toHaveBeenCalledOnce();
});

it("removes the runtime steer even when display retirement fails", async () => {
  const target = message("runtime ownership wins");
  const f = fixture([target]);
  registerQueuedUserMessageRetirement(target, () => {
    throw new Error("display cleanup failed");
  });
  const wait = f.wait("runtime ownership wins");
  await Promise.resolve();
  f.emit({ type: "agent_settled" });
  await expect(wait).rejects.toThrow(terminalError);
  expect(f.queue).toEqual([]);
});

it("commits identical steering text only at the matching identity's message_end", async () => {
  const first = message("same text", "steer-a");
  const second = message("same text", "steer-b");
  const f = fixture([first, second]);
  const wait = f.wait("same text", { queueIdentity: "steer-a" });
  let settled = false;
  void wait.then(() => {
    settled = true;
  });
  f.emit({ type: "message_start", message: first });
  f.emit({ type: "message_end", message: second });
  await Promise.resolve();
  expect(settled).toBe(false);
  f.emit({ type: "message_end", message: first });
  await expect(wait).resolves.toBeUndefined();
  expect(f.listeners).toHaveLength(0);
});

it("cancels the exact expanded steer without leaving a duplicate UI entry", async () => {
  const first = message("expanded steering text", "keep-first");
  const second = message("expanded steering text", "cancel-second");
  const f = fixture([first, second], second);
  const wait = f.wait("/expand same text", {
    queueIdentity: "cancel-second",
    abortSignal: f.abort.signal,
  });
  await Promise.resolve();
  f.abort.abort();
  await expect(wait).rejects.toThrow("queued steering message was cancelled before delivery");
  expect(f.queue).toEqual([first]);
  expect(f.retire).toHaveBeenCalledOnce();
});

it("keeps an image steer pending across nonterminal retry and compaction events", async () => {
  vi.useFakeTimers();
  const target = {
    role: "user",
    content: [{ type: "text", text: "" }, image],
    timestamp: 2,
  } satisfies Message;
  const f = fixture([target]);
  const wait = f.wait("", { images: [image] });
  f.emit({ type: "agent_end", messages: [], willRetry: true });
  await vi.advanceTimersByTimeAsync(0);
  f.emit({ type: "auto_retry_start" });
  f.emit({ type: "compaction_start", reason: "threshold" });
  await vi.advanceTimersByTimeAsync(0);
  expect(f.queue).toEqual([target]);
  f.emit({ type: "message_end", message: target });
  await expect(wait).resolves.toBeUndefined();
});

it.each(["claim", "text", "image"] as const)(
  "keeps a live question available after a denied human %s input",
  async (kind) => {
    const sessionKey = `agent:main:question-permission-${kind}`;
    const abort = new AbortController();
    const pending = runAgentHarnessGatewayQuestion({
      questions: [
        { id: "answer", header: "Answer", question: "Continue?", isSecret: true, options: [] },
      ],
      sessionKey,
      timeoutMs: 60_000,
      signal: abort.signal,
      gatewayCall: vi.fn<AgentHarnessQuestionGatewayCall>(),
      delivery: { onBlockReply: vi.fn(async () => undefined) },
    });
    const steer = vi.fn(async () => undefined);
    const session = { steer, subscribe: () => () => {} };
    try {
      const options = {
        isInboundUserMessage: true,
        allowPendingUserInputAnswer: false as const,
        ...(kind === "image" ? { images: [image] } : {}),
      };
      if (kind === "claim") {
        await expect(
          claimEmbeddedPendingUserInputAnswer("status control", options, sessionKey),
        ).resolves.toBe(false);
      } else {
        await steerActiveSessionWithOptionalDeliveryWait(
          session,
          "status control",
          options,
          sessionKey,
        );
      }
      expect(steer).toHaveBeenCalledTimes(kind === "claim" ? 0 : 1);
      await steerActiveSessionWithOptionalDeliveryWait(
        session,
        "Continue",
        { isInboundUserMessage: true },
        sessionKey,
      );
      await expect(pending).resolves.toMatchObject({
        status: "answered",
        answers: { answers: { answer: ["Continue"] } },
      });
      expect(steer).toHaveBeenCalledTimes(kind === "claim" ? 0 : 1);
    } finally {
      abort.abort();
      await pending;
    }
  },
);

it("does not consume a recording as a plain text answer to a pending question", async () => {
  const sessionKey = "agent:main:question-recording";
  const abort = new AbortController();
  const pending = runAgentHarnessGatewayQuestion({
    questions: [
      { id: "answer", header: "Answer", question: "Continue?", isSecret: true, options: [] },
    ],
    sessionKey,
    timeoutMs: 60000,
    signal: abort.signal,
    gatewayCall: vi.fn<AgentHarnessQuestionGatewayCall>(),
    delivery: { onBlockReply: vi.fn(async () => undefined) },
  });
  const steer = vi.fn<Session["steer"]>(async () => undefined);
  const media = [
    { url: "media://inbound/clip.wav", contentType: "audio/wav", nativeAudio: true as const },
  ];
  const options = { isInboundUserMessage: true, media };
  try {
    await expect(
      claimEmbeddedPendingUserInputAnswer("Listen to this", options, sessionKey),
    ).resolves.toBe(false);
    await steerActiveSessionWithOptionalDeliveryWait(
      { steer, subscribe: () => () => {} },
      "Listen to this",
      options,
      sessionKey,
    );
    expect(steer).toHaveBeenCalledOnce();
    expect(steer.mock.calls[0]?.[3]).toBe(media);
    await expect(pending).resolves.toMatchObject({ status: "cancelled" });
  } finally {
    abort.abort();
    await pending;
  }
});

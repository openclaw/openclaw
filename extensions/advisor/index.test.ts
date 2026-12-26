import { setImmediate } from "node:timers/promises";
import type { OpenClawPluginApi as Api, PluginJsonValue } from "openclaw/plugin-sdk/plugin-entry";
import {
  createGatewaySchedulerClock,
  createTestGatewayScheduler,
  createTestPluginApi,
  createTestPluginServiceScheduler,
} from "openclaw/plugin-sdk/plugin-test-api";
import { createPluginRuntimeMock } from "openclaw/plugin-sdk/plugin-test-runtime";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import plugin, { classifyReviewFailure, DEFAULT_REVIEW_INSTRUCTIONS } from "./index.js";

type AgentEventSubscription = Parameters<Api["registerAgentEventSubscription"]>[0];
type EventContext = Parameters<AgentEventSubscription["handle"]>[1];
type Hook = (event: Record<string, unknown>, ctx: Record<string, unknown>) => unknown;
type ServiceContext = Parameters<
  Extract<Parameters<Api["registerService"]>[0], { apiVersion: 2 }>["start"]
>[0];

afterEach(() => vi.restoreAllMocks());

async function startAdvisor(
  everyToolCalls = 1,
  reply = "NO_CHANGE",
  runTrigger = "user",
  everyMinutes = 0,
) {
  const clock = createGatewaySchedulerClock(Date.now());
  vi.spyOn(Date, "now").mockImplementation(clock.clock.now);
  const runContexts = new Map<string, PluginJsonValue>();
  const subscribe = vi.fn<Api["registerAgentEventSubscription"]>();
  const on = vi.fn<Api["on"]>();
  const registerService = vi.fn<Api["registerService"]>();
  const registerRuntimeLifecycle = vi.fn<Api["registerRuntimeLifecycle"]>();
  const runtime = createPluginRuntimeMock();
  const forkSession = vi.spyOn(runtime.subagent, "forkSession").mockResolvedValue({ text: reply });
  const api = createTestPluginApi({
    id: "advisor",
    pluginConfig: { everyToolCalls, everyMinutes },
    runtime,
    registerService,
    registerRuntimeLifecycle,
    on,
    registerAgentEventSubscription: subscribe,
  });
  const { logger } = api;
  const [warn, info] = [vi.spyOn(logger, "warn"), vi.spyOn(logger, "info")];
  const steer = vi
    .spyOn(api.session.workflow, "steerActiveRun")
    .mockResolvedValue({ steered: true });
  api.runContext.setRunContext = ({ runId, namespace, value }) => {
    if (value !== undefined) {
      runContexts.set(`${runId}:${namespace}`, value);
    }
    return true;
  };
  plugin.register(api);
  const service = registerService.mock.calls.find(([s]) => s.apiVersion === 2)?.[0];
  if (service && service.apiVersion !== 2) {
    throw new Error("Expected service API version 2");
  }
  const scheduler = createTestPluginServiceScheduler(createTestGatewayScheduler(clock.clock));
  const onSessionsChanged = vi.fn<
    NonNullable<ServiceContext["gatewayEvents"]>["onSessionsChanged"]
  >(() => () => {});
  const serviceContext: ServiceContext = {
    config: {},
    stateDir: "/tmp/advisor-test",
    logger,
    scheduler,
    gatewayEvents: { emit: vi.fn(), onSessionsChanged },
  };
  const stop = () => service?.stop?.(serviceContext);
  onTestFinished(async () => {
    await stop();
    await scheduler.stop();
  });
  let calls = 0;
  const flush = async () => {
    await clock.advanceBy(0);
    await setImmediate();
  };
  const send = async (
    stream: "tool" | "lifecycle" | "codex_app_server.item",
    phase: string,
    data: Record<string, unknown> = {},
    reviews?: number,
    runId = "run-1",
    sessionKey?: string,
  ) => {
    await subscribe.mock.calls[0]?.[0].handle(
      {
        runId,
        seq: 1,
        ts: Date.now(),
        stream,
        data: { phase, ...data },
        ...(sessionKey && { sessionKey }),
      },
      {
        // SAFETY: Mirrors the host owner; run-context reads are caller-typed by namespace.
        getRunContext: ((namespace: string) =>
          runContexts.get(`${runId}:${namespace}`)) as EventContext["getRunContext"],
        setRunContext: (namespace: string, value: PluginJsonValue) =>
          runContexts.set(`${runId}:${namespace}`, value),
        clearRunContext: () => {},
      },
    );
    if (reviews !== undefined) {
      await flush();
      expect(forkSession).toHaveBeenCalledTimes(reviews);
    }
  };
  const findHook = (name: "before_agent_reply" | "after_compaction") =>
    on.mock.calls.find(([hook]) => hook === name)?.[1] as Hook | undefined;
  const beforeReply = findHook("before_agent_reply");
  const afterCompaction = findHook("after_compaction");
  const admit = (
    runId = "run-1",
    trigger = "user",
    sessionKey = "agent:main:main",
    inputProvenance?: { kind: string },
  ) => beforeReply?.({}, { sessionKey, runId, trigger, inputProvenance });
  const startRun = async (runId?: string, trigger?: string) => {
    await admit(runId, trigger);
    await send("lifecycle", "start", {}, undefined, runId);
  };
  // An exec or subagent completion: no user hook, and only lifecycle events carry the session key.
  const wakeStart = (runId: string) =>
    send("lifecycle", "start", {}, undefined, runId, "agent:main:main");
  const wake = async (runId: string, reviews?: number) => {
    await wakeStart(runId);
    await tool(undefined, runId);
    if (reviews !== undefined) {
      // An overdue deadline fires on one tick and queues the review for the next.
      await flush();
      await flush();
      expect(forkSession).toHaveBeenCalledTimes(reviews);
    }
  };
  const tool = async (reviews?: number, runId?: string) => {
    const toolCallId = `call-${(calls += 1)}`;
    await send("tool", "start", { toolCallId }, undefined, runId);
    await send("tool", "result", { toolCallId }, reviews, runId);
  };
  await service?.start(serviceContext);
  await startRun("run-1", runTrigger);
  return {
    forkSession,
    steer,
    warn,
    info,
    service,
    stop,
    send,
    flush,
    admit,
    startRun,
    wake,
    wakeStart,
    tool,
    clock,
    cleanup: registerRuntimeLifecycle.mock.calls[0]?.[0].cleanup,
    compact: () =>
      afterCompaction?.({ messageCount: 1, compactedCount: 2 }, { sessionKey: "agent:main:main" }),
    rewind: () =>
      onSessionsChanged.mock.calls[0]?.[0]({
        sessionKey: "agent:main:main",
        reason: "rewind",
      }),
  };
}

it("reviews complete tools at the threshold, rechecking queued and native calls", async () => {
  const run = await startAdvisor(2, "CORRECTION\nStop polling.");
  await run.tool(0);
  await run.tool();
  await run.send("tool", "start", { toolCallId: "late" }, 0);
  await run.send("tool", "result", { toolCallId: "late" }, 1);
  expect(run.forkSession).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      sessionKey: "agent:main:main",
      message: expect.stringContaining(DEFAULT_REVIEW_INSTRUCTIONS),
    }),
  );
  expect(run.steer).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ sessionKey: "agent:main:main", displayText: "Stop polling." }),
  );
  const native = { toolCallId: "item-1", itemId: "item-1" };
  await run.send("tool", "start", native);
  await run.tool(1);
  await run.send("tool", "result", native, 1);
  await run.send("codex_app_server.item", "completed", native, 2);
  expect(run.forkSession.mock.calls[1]?.[0].message).toContain('"Stop polling." Do not repeat it.');
  await run.admit("run-2");
  await run.tool(2, "run-2");
  await run.tool(3, "run-2");
  expect(run.forkSession.mock.calls[2]?.[0].message).not.toContain("Do not repeat it.");
});

it.each([
  ["custom_tool_call", "outer", "child"],
  ["function_call", "shared-id", "shared-id"],
])("settles %s after its child", async (call, outerId, childId) => {
  const run = await startAdvisor();
  await run.send("codex_app_server.item", "started", { itemId: outerId, type: call });
  await run.send("tool", "start", { toolCallId: childId, itemId: childId });
  await run.send(
    "codex_app_server.item",
    "completed",
    { itemId: childId, type: "commandExecution" },
    0,
  );
  await run.send(
    "codex_app_server.item",
    "completed",
    { itemId: outerId, type: `${call}_output` },
    1,
  );
});

it.each(["Looks fine to me.", "CORRECTION", "NO_CHANGE"])(
  "does not steer on a reply of %j",
  async (reply) => {
    const run = await startAdvisor(1, reply);
    await run.tool(1);
    expect(run.steer).not.toHaveBeenCalled();
  },
);

it.each([
  ["the effective tool policy restricts Codex native tools for this session", "tool_policy"],
  ["OpenClaw sandboxing is active for this session", "sandbox"],
  ["OpenClaw exec host=node is active for this session", "exec_host_node"],
  ["an unexpected failure occurred", undefined],
])("records an advisor outcome when the fork refuses: %s", async (cause, reason) => {
  const run = await startAdvisor();
  run.forkSession.mockRejectedValue(
    new Error(`Codex-native /btw side-question mode is unavailable because ${cause}.`),
  );
  await run.tool(1);
  expect(run.warn).toHaveBeenCalledExactlyOnceWith(
    reason
      ? `advisor: review skipped for session agent:main:main: ${reason}`
      : "advisor: review failed for session agent:main:main: fork_failed",
  );
  expect(run.steer).not.toHaveBeenCalled();
});

it.each([
  "Fork failed for person@example.invalid while using token fixture-token-1234",
  "Gateway proxy failed: api_key=fixture-key-1234 token=fixture-token-1234",
  "Upstream rejected x-api-key:fixture-key-1234",
  "Unexpected response with sk-proj-fixture-key-1234",
])("keeps raw fork diagnostics out of the failure warning: %s", async (message) => {
  const run = await startAdvisor();
  run.forkSession.mockRejectedValueOnce(
    Object.assign(new Error(message), { code: "fixture-private-code-1234" }),
  );
  await run.tool(1);
  expect(run.warn).toHaveBeenCalledExactlyOnceWith(
    "advisor: review failed for session agent:main:main: fork_failed",
  );
});
it("reports the review deadline when the fork wraps the timeout in another error", async () => {
  const run = await startAdvisor();
  const deadline = new AbortController();
  vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
  run.forkSession.mockImplementationOnce(async () => {
    deadline.abort(new DOMException("Review expired", "TimeoutError"));
    throw new Error("Compaction failed");
  });
  await run.tool(1);
  expect(run.forkSession.mock.calls[0]?.[0].signal?.aborted).toBe(true);
  expect(run.warn).toHaveBeenCalledExactlyOnceWith(
    "advisor: review failed for session agent:main:main: timeout",
  );
  expect(run.steer).not.toHaveBeenCalled();
});

it.each([
  [
    'Auth profile "openai:advisor-test@example.invalid" is temporarily unavailable for openai/test-model. The provider is limiting requests. Wait a moment and try again.',
    "provider_unavailable",
  ],
  [
    "Couldn't sign in to OpenRouter. Your saved login looks expired or no longer works.",
    "provider_unavailable",
  ],
  ["429 Too Many Requests", "provider_unavailable"],
  [
    "You exceeded your current quota, please check your plan and billing details.",
    "provider_unavailable",
  ],
  [
    "insufficient_credits: this request requires more credits than you have.",
    "provider_unavailable",
  ],
  [
    "OpenRouter billing error: the request exceeds the available credit balance.",
    "provider_unavailable",
  ],
  ["The side question produced no answer.", "empty_answer"],
  ["Codex /btw completed without an answer.", "empty_answer"],
  ["LLM request failed: 529 overloaded", "provider_unavailable"],
  ["This session needs an active Codex thread before it can answer.", "no_context"],
  ["The backend does not declare support for forking.", "runtime_unsupported"],
  ["The transcript changed while the review was reading it.", "session_changed"],
  [
    "Cache-parity session fork requires the parent's live Codex client. Send a normal message first.",
    "no_context",
  ],
  [
    'Requested agent harness "codex" does not support openai/gpt-6.1-sol (Codex Platform auth requires a prepared API key).',
    "runtime_unsupported",
  ],
  ["Compaction failed", "fork_failed"],
])("classifies a review failure of %j as %s", (message, reason) => {
  expect(classifyReviewFailure(new Error(message), false)).toBe(reason);
});

it("classifies a wrapped deadline as a timeout and reads a CLI error code", () => {
  expect(classifyReviewFailure(new Error("Compaction failed"), true)).toBe("timeout");
  const coded = Object.assign(new Error(""), { code: "SideQuestionUnavailableError" });
  expect(classifyReviewFailure(coded, false)).toBe("unavailable");
  expect(classifyReviewFailure(new Error("side question unavailable"), false)).toBe("fork_failed");
});

it("prefers a transcript read-fence failure over the inactive run wrapper", () => {
  const cause = Object.assign(new Error("Session fork source is unavailable"), {
    name: "SessionTranscriptReadFenceError",
  });
  const message = "This agent run is no longer active. Start a new turn to retry.";
  expect(classifyReviewFailure(new Error(message, { cause }), false)).toBe("session_changed");
  expect(classifyReviewFailure(new Error(message), false)).toBe("no_context");
});

it.each([
  [
    "CODEX_SIDE_QUESTION_USAGE_LIMIT",
    true,
    "provider_unavailable; Wait until the provider's usage limit resets, or switch models.",
  ],
  [
    "CODEX_SIDE_QUESTION_USAGE_LIMIT",
    false,
    "provider_unavailable; Check the provider account's usage and billing details, or switch models.",
  ],
  [
    "CODEX_SIDE_QUESTION_NO_CONTEXT",
    undefined,
    "no_context; Send a normal message to restore the session context.",
  ],
  [
    "CODEX_SIDE_QUESTION_SOURCE_CHANGED",
    undefined,
    "session_changed; Retry once the current session is active.",
  ],
] as const)(
  "logs safe guidance for native fork outcome %s (retry time: %s)",
  async (code, hasRetryTime, warning) => {
    const run = await startAdvisor();
    run.forkSession.mockRejectedValueOnce(
      new Error("Fork rejected", {
        cause: Object.assign(new Error("synthetic-account@example.invalid"), {
          code,
          hasRetryTime,
        }),
      }),
    );
    await run.tool();
    await run.flush();
    expect(run.warn).toHaveBeenCalledExactlyOnceWith(
      `advisor: review failed for session agent:main:main: ${warning}`,
    );
  },
);

it.each([
  [
    new Error("fetch failed", {
      cause: Object.assign(new Error("synthetic-route.invalid"), { code: "ECONNREFUSED" }),
    }),
    "Check that the model provider endpoint is reachable, then retry.",
  ],
  [
    new Error("LLM request failed: 402 billing error: synthetic-account"),
    "Check the provider account's credit balance and usage limits before retrying.",
  ],
  [
    Object.assign(new Error("Synthetic diagnostic not identifying the cause"), {
      name: "FailoverError",
      reason: "billing",
    }),
    "Check the provider account's credit balance and usage limits before retrying.",
  ],
  [
    new Error("LLM request failed: 529 overloaded: synthetic-message"),
    "The model provider is busy. Retry shortly.",
  ],
  [
    new Error("Couldn't sign in to the AI service: synthetic-key"),
    "Check the session model's auth profile, then retry.",
  ],
  [new Error("Model temporarily unavailable: synthetic-route"), "Retry shortly."],
])("logs only fixed, cause-specific provider guidance for %s", async (error, guidance) => {
  const run = await startAdvisor();
  run.forkSession.mockRejectedValueOnce(error);
  await run.tool();
  await run.flush();
  expect(run.warn).toHaveBeenCalledExactlyOnceWith(
    `advisor: review failed for session agent:main:main: provider_unavailable; ${guidance}`,
  );
});

it("warns for every provider outage without copying account identifiers into the log", async () => {
  const run = await startAdvisor();
  const outage =
    'Auth profile "openai:advisor-test@example.invalid" is temporarily unavailable for openai/test-model. The provider is limiting requests.';
  run.forkSession.mockRejectedValue(new Error(outage));
  await run.tool();
  await run.flush();
  expect(run.warn).toHaveBeenCalledExactlyOnceWith(
    "advisor: review failed for session agent:main:main: provider_unavailable; The model provider is limiting requests. Retry in a few minutes.",
  );
  expect(run.info).not.toHaveBeenCalled();
  const logged = [...run.warn.mock.calls, ...run.info.mock.calls]
    .map(([line]) => String(line))
    .join("\n");
  expect(logged).not.toContain("advisor-test@example.invalid");
  expect(logged).not.toContain("test-model");
  await run.tool();
  await run.flush();
  expect(run.warn).toHaveBeenCalledTimes(2);
});

it("reads the fork owner's structured refusal reason instead of its display copy", () => {
  const refusal = Object.assign(
    new Error("/btw can't answer yet: nothing in this chat is saved."),
    { name: "SideQuestionUnavailableError", reason: "no-context" },
  );
  expect(classifyReviewFailure(refusal, false)).toBe("no_context");
});

it.each(["compact", "rewind"] as const)(
  "waits for the source to %s after a context-limit refusal",
  async (change) => {
    const run = await startAdvisor(1, "NO_CHANGE", "user", 1);
    run.forkSession.mockRejectedValueOnce(
      Object.assign(new Error("Context overflow"), { name: "SessionForkContextLimitError" }),
    );
    await run.tool(1);
    expect(run.warn).toHaveBeenCalledExactlyOnceWith(
      "advisor: review skipped for session agent:main:main: context_limit",
    );
    await run.clock.advanceBy(120_000);
    await run.tool(1);
    expect(run.forkSession).toHaveBeenCalledTimes(1);
    await run[change]();
    await run.flush();
    expect(run.forkSession).toHaveBeenCalledTimes(2);
  },
);

it("reviews subagent runs, ignores non-user runs and does not review at run end", async () => {
  const run = await startAdvisor(1, "NO_CHANGE", "cron");
  await run.tool();
  await run.send("lifecycle", "end", {}, 0);
  await run.admit("run-sub", "user", "agent:main:subagent:child");
  await run.tool(1, "run-sub");
  expect(run.forkSession.mock.calls[0]?.[0].sessionKey).toBe("agent:main:subagent:child");
  await run.startRun("run-2");
  await run.send("lifecycle", "end", {}, 1, "run-2");
});

it("keeps other conversations from preparing a review until the current fork settles", async () => {
  const run = await startAdvisor();
  const held = Promise.withResolvers<{ text: string }>();
  run.forkSession.mockReturnValueOnce(held.promise);
  await run.tool();
  const review = run.flush();
  try {
    await vi.waitFor(() => expect(run.forkSession).toHaveBeenCalledOnce());
    await run.admit("contender", "user", "agent:main:contender");
    await run.tool(1, "contender");
    await run.send("lifecycle", "end");
    expect(run.forkSession.mock.calls[0]?.[0].signal?.aborted).toBe(true);
    await run.tool(1, "contender");
  } finally {
    held.resolve({ text: "NO_CHANGE" });
    await review;
  }
  await run.tool(2, "contender");
  expect(run.forkSession.mock.calls[1]?.[0].sessionKey).toBe("agent:main:contender");
});

it.each(["run_end", "run_aborted"])("cancels in-flight reviews at run end (%s)", async (reason) => {
  const run = await startAdvisor(1, "CORRECTION\nStop.");
  run.forkSession.mockImplementation(
    ({ signal }) =>
      new Promise((_, reject) => {
        signal?.addEventListener("abort", reject);
      }),
  );
  await run.tool();
  const review = run.flush();
  await vi.waitFor(() => expect(run.forkSession).toHaveBeenCalledOnce());
  await run.send("lifecycle", "end", { aborted: reason === "run_aborted" });
  await review;
  const cancelled = `review cancelled for session agent:main:main: reason=${reason} runningMs=`;
  expect(run.info).toHaveBeenLastCalledWith(expect.stringMatching(`^advisor: ${cancelled}\\d+$`));
  expect(run.warn).not.toHaveBeenCalled();
});

it("registers nothing when both triggers are off", async () => {
  const run = await startAdvisor(0);
  expect(run.service).toBeUndefined();
  expect(run.warn).toHaveBeenCalledOnce();
});

it("reviews at the elapsed deadline without another tool event and waits a full interval after failure", async () => {
  const run = await startAdvisor(0, "NO_CHANGE", "user", 20);
  await run.tool(0);
  run.forkSession.mockRejectedValueOnce(new Error("provider unavailable"));
  await run.clock.advanceBy(20 * 60_000 - 1);
  await run.flush();
  expect(run.forkSession).not.toHaveBeenCalled();
  await run.clock.advanceBy(1);
  await run.flush();
  expect(run.forkSession).toHaveBeenCalledTimes(1);
  await run.clock.advanceBy(20 * 60_000 - 1);
  await run.flush();
  expect(run.forkSession).toHaveBeenCalledTimes(1);
  await run.clock.advanceBy(1);
  await run.flush();
  expect(run.forkSession).toHaveBeenCalledTimes(2);
});

it("defers an elapsed review until the outer receipt and resets the next run's deadline", async () => {
  const run = await startAdvisor(0, "NO_CHANGE", "user", 20);
  await run.send("codex_app_server.item", "started", { itemId: "outer", type: "custom_tool_call" });
  await run.clock.advanceBy(20 * 60_000);
  await run.flush();
  await run.tool(0);
  await run.send(
    "codex_app_server.item",
    "completed",
    { itemId: "outer", type: "custom_tool_call_output" },
    1,
  );
  await run.clock.advanceBy(10 * 60_000);
  await run.admit("run-2");
  await run.tool(1, "run-2");
  await run.clock.advanceBy(10 * 60_000);
  await run.flush();
  expect(run.forkSession).toHaveBeenCalledTimes(1);
  await run.clock.advanceBy(10 * 60_000);
  await run.flush();
  expect(run.forkSession).toHaveBeenCalledTimes(2);
});

it.each(["end", "error", "reset", "stop"])(
  "cancels queued and future elapsed reviews on %s",
  async (action) => {
    const run = await startAdvisor(0, "CORRECTION\nStop.", "user", 20);
    run.clock.setTime(Date.now() + 20 * 60_000);
    await run.tool();
    if (action === "reset") {
      await run.cleanup?.({ sessionKey: "agent:main:main", reason: "reset" });
    } else if (action === "stop") {
      await run.stop();
    } else {
      await run.send("lifecycle", action);
    }
    await run.flush();
    await run.clock.advanceBy(40 * 60_000);
    await run.flush();
    expect(run.forkSession).not.toHaveBeenCalled();
    expect(run.steer).not.toHaveBeenCalled();
  },
);

it("keeps the task clock across exec and subagent wakes and reviews only while work is active", async () => {
  const run = await startAdvisor(0, "NO_CHANGE", "user", 20);
  await run.tool(0);
  await run.clock.advanceBy(6 * 60_000);
  await run.send("lifecycle", "end", {}, 0);
  await run.clock.advanceBy(5 * 60_000);
  await run.wake("exec-wake", 0);
  await run.send("lifecycle", "end", {}, 0, "exec-wake");
  await run.clock.advanceBy(10 * 60_000);
  await run.flush();
  expect(run.forkSession).not.toHaveBeenCalled();
  await run.wake("subagent-wake", 1);
});

it("skips heartbeat runs without restarting the task clock", async () => {
  const run = await startAdvisor(0, "NO_CHANGE", "user", 20);
  await run.send("lifecycle", "end");
  await run.clock.advanceBy(21 * 60_000);
  await run.startRun("heartbeat", "heartbeat");
  await run.tool(0, "heartbeat");
  await run.send("lifecycle", "end", {}, 0, "heartbeat");
  await run.wake("wake", 1);
});

it("retries on the next wake when the run ends under a review", async () => {
  const run = await startAdvisor(0, "NO_CHANGE", "user", 20);
  run.forkSession.mockImplementationOnce(
    ({ signal }) =>
      new Promise((_, reject) => {
        signal?.addEventListener("abort", reject);
      }),
  );
  const review = (async () => {
    await run.clock.advanceBy(20 * 60_000);
    await run.flush();
  })();
  await vi.waitFor(() => expect(run.forkSession).toHaveBeenCalledOnce());
  await run.send("lifecycle", "end");
  await review;
  await run.wake("wake", 2);
});

it("restarts the task clock when a CLI user turn starts before its hook admits it", async () => {
  const run = await startAdvisor(0, "NO_CHANGE", "user", 20);
  await run.send("lifecycle", "end");
  await run.clock.advanceBy(10 * 60_000);
  await run.wakeStart("cli-user");
  await run.admit("cli-user");
  await run.tool(0, "cli-user");
  await run.clock.advanceBy(19 * 60_000);
  await run.flush();
  expect(run.forkSession).not.toHaveBeenCalled();
  await run.clock.advanceBy(60_000);
  await run.flush();
  expect(run.forkSession).toHaveBeenCalledTimes(1);
});

it("ignores wakes in sessions without a user task", async () => {
  const run = await startAdvisor(1, "NO_CHANGE", "user", 20);
  await run.send("lifecycle", "start", {}, 0, "other", "agent:main:other");
  await run.tool(0, "other");
});

it("does not let a CLI user turn that starts before its hook take an overdue task's review", async () => {
  const run = await startAdvisor(0, "NO_CHANGE", "user", 20);
  await run.send("lifecycle", "end");
  await run.clock.advanceBy(21 * 60_000);
  await run.wakeStart("cli-user");
  await run.flush();
  await run.admit("cli-user");
  await run.flush();
  await run.send("lifecycle", "end", {}, 0, "cli-user");
  await run.wake("wake", 0);
});

it("forgets the task when a CLI user turn is aborted before any other event", async () => {
  const run = await startAdvisor(0, "NO_CHANGE", "user", 20);
  await run.send("lifecycle", "end");
  await run.wakeStart("cli-user");
  await run.admit("cli-user");
  await run.send("lifecycle", "end", { aborted: true }, 0, "cli-user");
  await run.clock.advanceBy(21 * 60_000);
  await run.wake("wake", 0);
});

it("keeps tool calls made during a review that the run end cancels", async () => {
  const run = await startAdvisor(3, "NO_CHANGE", "user", 20);
  run.forkSession.mockImplementationOnce(
    ({ signal }) =>
      new Promise((_, reject) => {
        signal?.addEventListener("abort", reject);
      }),
  );
  await run.tool();
  const review = (async () => {
    await run.clock.advanceBy(20 * 60_000);
    await run.flush();
  })();
  await vi.waitFor(() => expect(run.forkSession).toHaveBeenCalledOnce());
  await run.tool();
  await run.tool();
  await run.send("lifecycle", "end");
  await review;
  await run.startRun("next");
  await run.tool(2, "next");
});

it("continues the task when a subagent completion arrives as a user turn", async () => {
  const run = await startAdvisor(0, "NO_CHANGE", "user", 20);
  await run.send("lifecycle", "end");
  await run.clock.advanceBy(21 * 60_000);
  await run.admit("announce", "user", "agent:main:main", { kind: "inter_session" });
  // The review waits for the run's first event after start, once its turn is persisted.
  await run.send("lifecycle", "start", {}, undefined, "announce");
  await run.flush();
  await run.flush();
  expect(run.forkSession).not.toHaveBeenCalled();
  await run.tool(undefined, "announce");
  await run.flush();
  await run.flush();
  expect(run.forkSession).toHaveBeenCalledOnce();
});

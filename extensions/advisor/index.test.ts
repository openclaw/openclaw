import { setImmediate } from "node:timers/promises";
import type { OpenClawPluginApi as Api, PluginJsonValue } from "openclaw/plugin-sdk/plugin-entry";
import {
  createGatewaySchedulerClock,
  createTestGatewayScheduler,
  createTestPluginApi,
  createTestPluginServiceScheduler,
} from "openclaw/plugin-sdk/plugin-test-api";
import {
  createHookRunner,
  createMockPluginRegistry,
  createPluginRuntimeMock,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import plugin, { DEFAULT_REVIEW_INSTRUCTIONS } from "./index.js";

type AgentEventSubscription = Parameters<Api["registerAgentEventSubscription"]>[0];
type EventContext = Parameters<AgentEventSubscription["handle"]>[1];
type Hook = (event: Record<string, unknown>, ctx: Record<string, unknown>) => unknown;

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
  api.runContext.clearRunContext = ({ runId, namespace }) => {
    runContexts.delete(`${runId}:${namespace}`);
  };
  plugin.register(api);
  const service = registerService.mock.calls.find(([s]) => s.apiVersion === 2)?.[0];
  if (service && service.apiVersion !== 2) {
    throw new Error("Expected service API version 2");
  }
  const scheduler = createTestPluginServiceScheduler(createTestGatewayScheduler(clock.clock));
  const serviceContext = { config: {}, stateDir: "/tmp/advisor-test", logger, scheduler };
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
  ) => {
    await subscribe.mock.calls[0]?.[0].handle(
      { runId, seq: 1, ts: Date.now(), stream, data: { phase, ...data } },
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
  const beforeReply = on.mock.calls.find(([name]) => name === "before_agent_reply")?.[1] as
    | Hook
    | undefined;
  const beforeRun = on.mock.calls.find(([name]) => name === "before_agent_run")?.[1] as
    | Hook
    | undefined;
  const resume = async (runId: string, owner: string, sourceTool = "exec") => {
    await startRun(runId, "event");
    await beforeRun?.(
      {},
      {
        sessionKey: "agent:main:main",
        runId,
        trigger: "event",
        inputProvenance: { kind: "internal_system", sourceTool, runId: owner },
      },
    );
  };
  const admit = (runId = "run-1", trigger = "user", sessionKey = "agent:main:main") =>
    beforeReply?.({}, { sessionKey, runId, trigger });
  const startRun = async (runId?: string, trigger?: string) => {
    await admit(runId, trigger);
    await send("lifecycle", "start", {}, undefined, runId);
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
    replyRegistration: on.mock.calls.find(([name]) => name === "before_agent_reply"),
    startRun,
    resume,
    tool,
    clock,
    cleanup: registerRuntimeLifecycle.mock.calls[0]?.[0].cleanup,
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

it("reviews sustained work on the original exec chain but not idle or unrelated turns", async () => {
  const run = await startAdvisor(0, "NO_CHANGE", "user", 20);
  await run.clock.advanceBy(6 * 60_000);
  await run.send("lifecycle", "end");
  await run.clock.advanceBy(5 * 60_000);
  await run.resume("second", "run-1");
  await run.tool(0, "second");
  await run.send("lifecycle", "end", {}, 0, "second");
  await run.clock.advanceBy(10 * 60_000);
  await run.flush();
  expect(run.forkSession).not.toHaveBeenCalled();
  await run.resume("different-event", "run-1", "plugin");
  await run.tool(0, "different-event");
  await run.resume("other", "unrelated");
  await run.tool(0, "other");
  await run.resume("third", "second");
  await run.send("tool", "start", { toolCallId: "busy" }, 0, "third");
  await run.send("tool", "result", { toolCallId: "busy" }, 1, "third");
  await run.send("lifecycle", "end", {}, 1, "third");
  await run.clock.advanceBy(21 * 60_000);
  await run.startRun("new");
  await run.tool(1, "new");
});

it("arms a linked completion before its first tool and ignores late events from the launcher", async () => {
  const run = await startAdvisor(0, "NO_CHANGE", "user", 20);
  await run.clock.advanceBy(12 * 60_000);
  await run.send("lifecycle", "end");
  await run.resume("second", "run-1");
  await run.send("lifecycle", "end", {}, 0, "run-1");
  await run.clock.advanceBy(8 * 60_000);
  await run.flush();
  expect(run.forkSession).toHaveBeenCalledTimes(1);
});

it("retires the previous launch when a CLI user turn starts before admission and uses no tools", async () => {
  const run = await startAdvisor(2, "NO_CHANGE", "user", 20);
  await run.tool(0);
  await run.send("lifecycle", "end");
  await run.clock.advanceBy(21 * 60_000);
  await run.send("lifecycle", "start", {}, 0, "fresh");
  await run.admit("fresh");
  await run.send("lifecycle", "end", {}, 0, "fresh");
  await run.resume("late", "run-1");
  await run.tool(0, "late");
  await run.startRun("next");
  await run.tool(1, "next");
});

it("continues a delayed sibling completion from an intermediate turn of the same task", async () => {
  const run = await startAdvisor(0, "NO_CHANGE", "user", 20);
  await run.send("lifecycle", "end");
  await run.resume("middle", "run-1");
  await run.send("lifecycle", "end", {}, 0, "middle");
  await run.resume("later", "middle");
  await run.send("lifecycle", "end", {}, 0, "later");
  await run.clock.advanceBy(21 * 60_000);
  await run.resume("sibling", "middle");
  await run.tool(1, "sibling");
});

it.each([10, -10])(
  "retires old launches without an idle review when a priority %i hook claims the reply",
  async (priority) => {
    const run = await startAdvisor(0, "NO_CHANGE", "user", 20);
    await run.send("lifecycle", "end");
    const registry = createMockPluginRegistry([
      {
        hookName: "before_agent_reply",
        priority,
        handler: () => ({ handled: true, reply: { text: "claimed" } }),
      },
    ]);
    const registration = run.replyRegistration;
    if (!registration) {
      throw new Error("Missing reply hook");
    }
    const [, handler, options] = registration;
    registry.typedHooks.push({
      pluginId: "advisor",
      hookName: "before_agent_reply",
      source: "test",
      handler,
      priority: options?.priority,
      ...(options && "observeOnly" in options && options.observeOnly ? { observeOnly: true } : {}),
    });
    const reply = await createHookRunner(registry).runBeforeAgentReply(
      { cleanedBody: "fresh" },
      { trigger: "user", sessionKey: "agent:main:main", runId: "claimed" },
    );
    expect(reply?.reply?.text).toBe("claimed");
    await run.clock.advanceBy(20 * 60_000);
    await run.flush();
    await run.resume("stale", "run-1");
    await run.tool(0, "stale");
    await run.clock.advanceBy(20 * 60_000);
    await run.flush();
    expect(run.forkSession).not.toHaveBeenCalled();
  },
);

import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { diagnosticLogger } from "../logging/diagnostic-runtime.js";
import { buildTraceToolSummary } from "./embedded-agent-runner/run/run-attempt-result.js";
import { createSubscribedSessionHarness } from "./embedded-agent-subscribe.e2e-harness.js";
import type { SubscribeEmbeddedAgentSessionParams } from "./embedded-agent-subscribe.types.js";
import { jsonResult } from "./tools/common.js";

type Params = Omit<SubscribeEmbeddedAgentSessionParams, "session" | "runId">;
const realResult = jsonResult({ sent: true });

function harness(params: Params = {}) {
  const onAgentEvent = vi.fn<NonNullable<Params["onAgentEvent"]>>();
  const h = createSubscribedSessionHarness({
    runId: "recording",
    sessionKey: "agent:main:dashboard:recording",
    onAgentEvent,
    ...params,
  });
  onTestFinished(() => h.subscription.unsubscribe());
  const toolPhases = () =>
    onAgentEvent.mock.calls
      .map(([event]) => event)
      .filter((event) => event.stream === "tool")
      .map((event) => event.data.phase);
  const run = (onTerminal?: () => void, execute: () => Promise<unknown> = async () => realResult) =>
    h.subscription.runToolLifecycle({
      toolName: "message",
      toolCallId: "nested-call",
      parentToolCallId: "outer-call",
      args: {},
      execute: async (started) => {
        started();
        return await execute();
      },
      ...(onTerminal ? { onTerminal } : {}),
    });
  return { toolPhases, run, toolMetas: h.subscription.toolMetas };
}

const error = vi.spyOn(diagnosticLogger, "error").mockImplementation(() => {});
afterEach(() => error.mockClear());

it.each([
  [
    "activity",
    {},
    () => {
      throw new Error("activity row failed");
    },
  ],
  [
    "presentation",
    {
      onToolStreamBoundary: () => {
        throw new Error("boundary failed");
      },
    },
    undefined,
  ],
] as const)(
  "returns the tool's real result when its %s recording fails, and logs it once",
  async (phase, params, onTerminal) => {
    const h = harness(params);
    await expect(h.run(onTerminal)).resolves.toBe(realResult);
    expect(error).toHaveBeenCalledExactlyOnceWith(
      `tool_recording_failed: phase=${phase} tool=message toolCallId=nested-call error=Error`,
    );
    if (phase === "activity") {
      expect(h.toolPhases()).toEqual(["start", "result"]);
    }
  },
);

it("lists a nested message call in the turn's tool summary", async () => {
  const h = harness();
  await h.run();
  expect(buildTraceToolSummary({ toolMetas: h.toolMetas })?.tools).toEqual(["message"]);
});

it("keeps the tool's own error when recording also fails", async () => {
  const toolError = new Error("tool failed");
  const h = harness();
  await expect(
    h.run(
      () => {
        throw new Error("activity row failed");
      },
      async () => {
        throw toolError;
      },
    ),
  ).rejects.toBe(toolError);
});

it("still stops when Stop lands during recording", async () => {
  const h = harness();
  const stop = new DOMException("Stopped", "AbortError");
  await expect(
    h.run(() => {
      throw stop;
    }),
  ).rejects.toBe(stop);
  expect(error).not.toHaveBeenCalled();
});

it("writes no recording-failure line for an Incognito session", async () => {
  const h = harness({ sessionKey: "agent:main:dashboard:incognito-recording" });
  await expect(
    h.run(() => {
      throw new Error("activity row failed");
    }),
  ).resolves.toBe(realResult);
  expect(error).not.toHaveBeenCalled();
});

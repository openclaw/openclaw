import { createGatewaySchedulerClock } from "openclaw/plugin-sdk/plugin-test-api";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { createResearchJobsFixture, descriptor } from "./jobs.test-support.js";

const key = "plugin.deep-research.capabilities";
const capabilities = { action: "capabilities" };

afterEach(() => {
  vi.unstubAllEnvs();
});

function controlDeadlines() {
  const clock = createGatewaySchedulerClock();
  const timer = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    const deadline = new AbortController();
    clock.clock.arm(() => deadline.abort(new DOMException("Deadline expired", "TimeoutError")), ms);
    return deadline.signal;
  });
  onTestFinished(() => {
    timer.mockRestore();
  });
  return clock;
}

it.each([
  ["no caller before fallback", false, undefined, undefined, 9_999, "descriptor"],
  ["no caller at fallback", false, undefined, undefined, 10_000, "timeout"],
  ["active caller after fallback", true, undefined, undefined, 15_000, "descriptor"],
  ["invalid config with caller", true, 0, undefined, 15_000, "descriptor"],
  ["invalid config without caller", false, 0, undefined, 10_000, "timeout"],
  ["shorter config before deadline", true, 2_000, undefined, 1_999, "descriptor"],
  ["shorter config with caller", true, 2_000, undefined, 2_000, "timeout"],
  ["longer config before deadline", true, 20_000, undefined, 19_999, "descriptor"],
  ["longer config at deadline", true, 20_000, undefined, 20_000, "timeout"],
  ["explicit fallback with caller", true, 10_000, undefined, 10_000, "timeout"],
  ["environment with caller", true, undefined, 3_000, 3_000, "timeout"],
] as const)(
  "reports managed capabilities: %s",
  async (_, hasCaller, config, env, delay, outcome) => {
    const { api, tool, runtime } = await createResearchJobsFixture({}, onTestFinished);
    api.config.timeouts = config === undefined ? {} : { [key]: config };
    vi.stubEnv("OPENCLAW_TIMEOUTS", JSON.stringify({ [key]: env }));
    const clock = controlDeadlines();
    const caller = hasCaller ? new AbortController() : undefined;
    const request = vi
      .mocked(runtime.gateway.request)
      .mockImplementation(async (_method, _args, options) => {
        await clock.advanceBy(delay);
        if (options?.signal?.aborted) {
          throw new Error("Gateway request aborted");
        }
        return descriptor;
      });

    const result = await tool.execute("probe", capabilities, caller?.signal);
    expect(result.details).toMatchObject({
      portable: { runtime: "isolated-agent-runtime" },
      managed:
        outcome === "descriptor"
          ? descriptor
          : {
              available: false,
              retryable: true,
              reason: expect.stringMatching(/capability check timed out/i),
            },
    });
    expect(request).toHaveBeenCalledExactlyOnceWith(
      "google.research.v1",
      {
        sessionKey: "agent:main:research-fixture",
        agentId: "main",
        request: { version: 1, action: "describe" },
      },
      { signal: expect.any(AbortSignal) },
    );
    expect(caller?.signal.aborted).not.toBe(true);
  },
);

it("preserves the adapter's refusal when it responds before the deadline", async () => {
  const { api, tool, runtime } = await createResearchJobsFixture({}, onTestFinished);
  api.config.timeouts = { [key]: 10_000 };
  const reason = "Google managed research is not explicitly enabled.";
  vi.mocked(runtime.gateway.request).mockResolvedValue({
    version: 1,
    ok: false,
    state: "blocked",
    reason,
  });
  const result = await tool.execute("probe", capabilities, new AbortController().signal);
  expect(result.details).toHaveProperty("managed", { available: false, reason });
});

it.each(["caller cancellation", "revoked grant"] as const)(
  "preserves %s even when the describe deadline expires",
  async (stop) => {
    const { api, tool, runtime, current } = await createResearchJobsFixture({}, onTestFinished);
    api.config.timeouts = { [key]: 10_000 };
    const clock = controlDeadlines();
    const caller = new AbortController();
    const reason = new Error(stop);
    let gatewayAbortedBeforeDeadline: boolean | undefined;
    vi.mocked(runtime.gateway.request).mockImplementation(async (_method, _args, options) => {
      if (stop === "caller cancellation") {
        caller.abort(reason);
        gatewayAbortedBeforeDeadline = options?.signal?.aborted;
      } else {
        current.mockImplementation(() => {
          throw reason;
        });
      }
      await clock.advanceBy(10_000);
      throw new Error("Gateway request aborted");
    });
    await expect(tool.execute("probe", capabilities, caller.signal)).rejects.toBe(reason);
    if (stop === "caller cancellation") {
      expect(gatewayAbortedBeforeDeadline).toBe(true);
    }
  },
);

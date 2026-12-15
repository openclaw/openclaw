import { expect, it, vi } from "vitest";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import {
  PreparedModelRuntimeOwnerNotPublishedError,
  PreparedModelRuntimePluginGenerationRetiredError,
  PreparedModelRuntimePublicationSupersededError,
} from "../agents/prepared-model-runtime-admission-errors.js";
import "../agents/utility-completion.js";
import {
  PluginInstanceUnavailableError,
  PluginInventoryRetiredError,
} from "../plugins/plugin-instance-error.js";
import { AsyncWorkScopeClosedError } from "../shared/async-work-scope.js";
import { defaultCompleteModel, defaultPrepareModel } from "./session-observer-model.js";
import {
  advanceAndFlush as advance,
  expectBroadcast,
  useObserverSuite,
} from "./session-observer-suite.test-support.js";
import {
  event,
  flushObserver,
  modelMessage,
  preparedModel,
  startAndAddToolNotes,
} from "./session-observer.test-utils.js";

const runtimeMocks = vi.hoisted(() => ({
  completeDirect: vi.fn(),
  selectModel: vi.fn(),
  completeIsolated: vi.fn(),
}));

// mock-isolation: Control direct-completion failures without loading real transports or auth state.
vi.mock("../agents/simple-completion-runtime.js", () => ({
  completeWithPreparedSimpleCompletionModel: runtimeMocks.completeDirect,
}));
// mock-isolation: Keep observer selection independent of real provider and catalog state.
vi.mock("../agents/simple-completion-selection.js", () => ({
  resolveSimpleCompletionSelectionForAgent: runtimeMocks.selectModel,
}));
vi.mock("../agents/isolated-completion.js", () => ({
  runIsolatedCompletion: runtimeMocks.completeIsolated,
}));

const { createHarness } = useObserverSuite();

it.each(["claude-cli", "anthropic"])(
  "publishes a digest from a runtime-owned %s utility completion after empty output without API auth",
  async (provider) => {
    const config = {
      agents: {
        defaults: {
          utilityModel: `${provider}/claude-sonnet-4-6`,
          models: { "anthropic/claude-sonnet-4-6": { agentRuntime: { id: "claude-cli" } } },
        },
      },
    };
    const prepared = {
      config,
      provider,
      model: "claude-sonnet-4-6",
      agentId: "main",
      agentDir: "/tmp/agent",
    };
    runtimeMocks.completeDirect
      .mockReset()
      .mockRejectedValue(new Error("HTTP 401 invalid credential"));
    runtimeMocks.selectModel.mockReturnValue({
      provider,
      modelId: prepared.model,
      agentDir: prepared.agentDir,
    });
    const completion = {
      text: JSON.stringify({ headline: "Reviewing the implementation", health: "on-track" }),
      provider: "anthropic",
      model: prepared.model,
      owner: { kind: "cli", id: "claude-cli" },
    };
    runtimeMocks.completeIsolated
      .mockReset()
      .mockImplementationOnce(async (request) => {
        if (request.outputTextPolicy !== "strict-visible") {
          throw new Error("Isolated completion returned empty output.");
        }
        return { ...completion, text: "" };
      })
      .mockResolvedValueOnce(completion);
    const harness = createHarness({
      config,
      prepareModel: vi.fn(defaultPrepareModel),
      completeModel: vi.fn(defaultCompleteModel),
    });
    await startAndAddToolNotes(harness.observer);
    await vi.advanceTimersByTimeAsync(12_000);
    await flushObserver();
    await vi.dynamicImportSettled();
    await flushObserver();

    expect(runtimeMocks.completeDirect).not.toHaveBeenCalled();
    expect(runtimeMocks.completeIsolated).toHaveBeenCalledTimes(2);
    expect(runtimeMocks.completeIsolated).toHaveBeenCalledWith(
      expect.objectContaining({
        ...prepared,
        purpose: "session-observer",
        timeoutMs: 30_000,
        abortSignal: expect.any(AbortSignal),
      }),
    );
    expect(runtimeMocks.completeIsolated.mock.calls[0]?.[0]).not.toHaveProperty("auth");
    expect(harness.broadcastToConnIds).toHaveBeenCalledWith(
      "session.observer",
      expect.objectContaining({ headline: "Reviewing the implementation", health: "on-track" }),
      expect.any(Set),
      expect.anything(),
    );
  },
);

it.for(["observation ends", "preparation times out"] as const)(
  "does not start completion or another preparation when %s",
  async (outcome, { signal }) => {
    const preparation = createDeferred<ReturnType<typeof preparedModel>>();
    const prepareModel = vi.fn(() => preparation.promise);
    const harness = createHarness({ prepareModel });
    try {
      await startAndAddToolNotes(harness.observer);
      await advance(outcome === "observation ends" ? 12_000 : 42_000);
      expect(prepareModel).toHaveBeenCalledOnce();
      if (outcome === "observation ends") {
        harness.subscribers.unsubscribe("conn-1", "agent:main:session-1");
        preparation.resolve(preparedModel());
        await flushObserver();
      }
      expect(harness.completeModel).not.toHaveBeenCalled();
    } finally {
      const disposal = harness.observer.disposeAsync();
      preparation.resolve(preparedModel());
      await withinTest(disposal, signal);
    }
  },
);

it("retries after a rejected preparation", async () => {
  const prepareModel = vi
    .fn()
    .mockRejectedValueOnce(new Error("temporary preparation failure"))
    .mockResolvedValue(preparedModel());
  const harness = createHarness({ prepareModel });
  await startAndAddToolNotes(harness.observer);

  await advance(24_000);

  expect(prepareModel).toHaveBeenCalledTimes(2);
  expect(harness.completeModel).toHaveBeenCalledOnce();
  expect(harness.broadcastToConnIds).toHaveBeenCalledOnce();
});

it.each(
  [
    new PreparedModelRuntimeOwnerNotPublishedError("runtime is being replaced", {
      admissionBlocked: true,
    }),
    new PluginInstanceUnavailableError("codex"),
    new PreparedModelRuntimePluginGenerationRetiredError("runtime generation retired"),
    new PreparedModelRuntimePublicationSupersededError("runtime publication superseded"),
    new PluginInventoryRetiredError(),
    new AsyncWorkScopeClosedError(),
  ].flatMap((refused) => [
    { stage: "preparation", refused },
    { stage: "completion", refused },
  ]),
)("recovers the same run after $refused.message blocks $stage", async ({ stage, refused }) => {
  let available = false;
  const prepareModel = vi.fn(async () => {
    if (stage === "preparation" && !available) {
      throw refused;
    }
    return { ...preparedModel(), authProfileId: available ? "current" : "retired" };
  });
  const completeModel = vi.fn<typeof defaultCompleteModel>(async ({ authProfileId }) => {
    if (authProfileId === "retired") {
      throw refused;
    }
    return modelMessage({ headline: "Recovered after replacement", health: "on-track" });
  });
  const harness = createHarness({ prepareModel, completeModel });
  await startAndAddToolNotes(harness.observer);
  await advance(24_000);
  expect(harness.broadcastToConnIds).not.toHaveBeenCalled();
  available = true;
  await advance(12_000);
  expectBroadcast(harness, { runId: "run-1", headline: "Recovered after replacement" });
});

it("keeps the provider failure budget across a runtime replacement", async () => {
  const failed = new Error("provider unavailable");
  const completeModel = vi
    .fn<typeof defaultCompleteModel>()
    .mockRejectedValueOnce(failed)
    .mockRejectedValueOnce(new PreparedModelRuntimePublicationSupersededError("runtime replaced"))
    .mockRejectedValueOnce(failed)
    .mockResolvedValue(modelMessage({ headline: "Unexpected retry", health: "on-track" }));
  const harness = createHarness({ completeModel });
  await startAndAddToolNotes(harness.observer);
  for (const attempts of [1, 2, 3]) {
    await advance(12_000);
    expect(completeModel).toHaveBeenCalledTimes(attempts);
  }

  for (const path of ["a.ts", "b.ts", "c.ts", "d.ts"]) {
    await harness.observer.handleEventAsync(
      event({ stream: "tool", data: { phase: "start", name: "read", args: { path } } }),
    );
  }
  await advance(24_000);
  expect(completeModel).toHaveBeenCalledTimes(3);
  expect(harness.broadcastToConnIds).not.toHaveBeenCalled();
});

it.each([
  ["claude-cli", "claude-cli", 2],
  [undefined, undefined, 1],
  ["claude-cli", undefined, 2],
] as const)(
  "runtime override %s -> %s prepares %i times across digests",
  async (initial, next, preparations) => {
    let override = initial;
    const prepareModel = vi.fn(async () => ({
      ...preparedModel(),
      ...(override ? { agentHarnessRuntimeOverride: override } : {}),
    }));
    const harness = createHarness({ prepareModel });
    await startAndAddToolNotes(harness.observer);

    await vi.advanceTimersByTimeAsync(12_000);
    await flushObserver();
    expect(prepareModel).toHaveBeenCalledOnce();
    expect(harness.completeModel).toHaveBeenCalledOnce();
    if (initial) {
      expect(harness.completeModel.mock.calls[0]?.[0]).toMatchObject({
        agentHarnessRuntimeOverride: initial,
      });
    }
    override = next;
    await harness.observer.handleEventAsync(
      event({ stream: "lifecycle", data: { phase: "end", startedAt: 0, endedAt: 40_000 } }),
    );
    await flushObserver();
    expect(harness.completeModel).toHaveBeenCalledTimes(2);
    expect(prepareModel).toHaveBeenCalledTimes(preparations);
    if (!next) {
      expect(harness.completeModel.mock.calls[1]?.[0]).not.toHaveProperty(
        "agentHarnessRuntimeOverride",
      );
    }
  },
);

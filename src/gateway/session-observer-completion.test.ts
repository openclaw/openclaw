import { readFile } from "node:fs/promises";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { FailoverError } from "../agents/failover-error.js";
import { runUtilityCompletion } from "../agents/utility-completion.js";
import { onAgentEvent, type AgentEventPayload } from "../infra/agent-events.js";
import { claimAgentRunContext, releaseAgentRunContext } from "../infra/agent-run-registry.js";
import { extractErrorCode } from "../infra/errors.js";
import { createSuiteLogPathTracker } from "../logging/log-test-helpers.js";
import { flushLogger, resetLogger, setLoggerOverride } from "../logging/logger.js";
import { registerSecretValueForRedaction } from "../logging/secret-redaction-registry.js";
import { resetSecretRedactionRegistryForTest } from "../logging/secret-redaction-registry.test-support.js";
import { setGatewayPluginMetadataSnapshot } from "../plugins/current-plugin-metadata-snapshot.js";
import { setCurrentPluginMetadataSnapshot } from "../plugins/current-plugin-metadata.test-support.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import { sleep } from "../utils/sleep.js";
import { createSessionObserverCompletion } from "./session-observer-completion.js";
import { type defaultCompleteModel, defaultPrepareModel } from "./session-observer-model.js";
import { observerState } from "./session-observer-state.test-support.js";
import {
  advanceAndFlush as advance,
  expectBroadcast,
  useObserverSuite,
} from "./session-observer-suite.test-support.js";
import {
  event,
  modelMessage,
  preparedModel,
  startAndAddToolNotes,
} from "./session-observer.test-utils.js";

const { createHarness } = useObserverSuite();
const logPaths = createSuiteLogPathTracker("quiet-session-observer-");
beforeAll(() => logPaths.setup());
afterAll(() => logPaths.cleanup());

beforeEach(() => {
  setGatewayPluginMetadataSnapshot(
    createPluginMetadataSnapshotFixture({
      plugins: [
        {
          id: "openai",
          modelCatalog: { providers: { openai: { defaultUtilityModel: "gpt-test", models: [] } } },
        },
      ],
    }),
  );
});

afterEach(() => {
  resetSecretRedactionRegistryForTest();
  setCurrentPluginMetadataSnapshot(undefined);
});

it.each([
  { name: "explicit model", utilityModel: "openai/gpt-test", owned: true },
  { name: "provider default", utilityModel: undefined, owned: false },
  {
    name: "configured fallback",
    utilityModel: { fallbacks: ["openai/gpt-recovery"] },
    owned: false,
  },
])(
  "logs repeated failures without a conversation notice: $name",
  async ({ utilityModel, owned }) => {
    const notices: AgentEventPayload[] = [];
    const unsubscribe = onAgentEvent((evt) => {
      if (evt.stream === "notice") {
        notices.push(evt);
      }
    });
    const logPath = logPaths.nextPath();
    setLoggerOverride({ level: "warn", consoleLevel: "silent", file: logPath });
    const cfg = { agents: { defaults: { model: "openai/gpt-main", utilityModel } } };
    const cause = "Synthetic utility model failure";
    const completeModel = vi.fn<typeof defaultCompleteModel>().mockRejectedValue(new Error(cause));
    const harness = createHarness({ completeModel, config: cfg });
    const sessionKey = "agent:main:session-1";
    const owner = owned
      ? claimAgentRunContext("run-1", { sessionKey, agentId: "main" }, { exclusive: true })
      : undefined;
    const readDegradationLogs = async () => {
      await flushLogger();
      const text = await readFile(logPath, "utf8").catch((error: unknown) => {
        if (extractErrorCode(error) === "ENOENT") {
          return "";
        }
        throw error;
      });
      return text
        .split("\n")
        .filter((line) => line.includes("session observer disabled after consecutive failures"));
    };
    try {
      await startAndAddToolNotes(harness.observer);
      await advance(12_000);
      expect(completeModel).toHaveBeenCalledTimes(1);
      expect(await readDegradationLogs()).toEqual([]);

      await advance(12_000);
      expect(completeModel).toHaveBeenCalledTimes(2);
      const warnings = await readDegradationLogs();
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain(cause);
      expect(warnings[0]).toContain('"consecutiveFailures":2');
      expect(notices).toEqual([]);

      await harness.observer.handleEventAsync(
        event({ stream: "tool", data: { phase: "start", name: "read", args: { path: "more" } } }),
      );
      await advance(60_000);
      expect(completeModel).toHaveBeenCalledTimes(2);

      completeModel.mockResolvedValue(modelMessage({ headline: "Working", health: "on-track" }));
      await startAndAddToolNotes(harness.observer, { runId: "run-2" });
      await advance(12_000);
      expectBroadcast(harness, { runId: "run-2", headline: "Working" });
      expect(notices).toEqual([]);
      expect(await readDegradationLogs()).toHaveLength(1);
    } finally {
      unsubscribe();
      resetLogger();
      if (owner) {
        releaseAgentRunContext("run-1", owner);
      }
    }
  },
);

function completionAfter(delay?: number) {
  return vi.fn(
    (params: { abortSignal?: AbortSignal; timeoutMs: number }) =>
      new Promise<ReturnType<typeof modelMessage>>((resolve, reject) => {
        params.abortSignal!.addEventListener("abort", () => reject(new Error("aborted")), {
          once: true,
        });
        if (delay !== undefined) {
          setTimeout(
            () => resolve(modelMessage({ headline: "Working", health: "on-track" })),
            delay,
          );
        } else {
          setTimeout(() => reject(new Error("candidate timed out")), params.timeoutMs);
        }
      }),
  );
}

it("reports a redacted, collapsed, bounded prefix of the last of two rejected replies", async () => {
  const password = `synthetic-${"x".repeat(200)}-credential`;
  const registered = `registered-${"q".repeat(200)}-fixture`;
  registerSecretValueForRedaction(registered);
  const result = { ...modelMessage({}), text: "first rejected output" };
  const completeModel = vi
    .fn<typeof defaultCompleteModel>()
    .mockResolvedValueOnce(result)
    .mockResolvedValueOnce({
      ...result,
      text: ` \n last\t rejected\noutput ${registered} password=${password}\n${"x".repeat(180)} `,
    });
  const request = createSessionObserverCompletion({
    getConfig: () => ({}),
    prepareModel: vi.fn(async () => ({ ...preparedModel(), config: {} })),
    completeModel,
    isCurrent: () => true,
    readEntry: async () => undefined,
  });
  const error = await request(observerState(), []).catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(Error);
  const message = (error as Error).message;
  const heading = "session observer returned invalid JSON twice; last rejected output: ";
  expect(message).toContain(heading);
  const prefix = message.slice(heading.length);
  expect(prefix).toHaveLength(160);
  expect(prefix).toContain("last rejected output ");
  expect(prefix).not.toMatch(/[\n\r\t]/u);
  expect(prefix).not.toContain(registered.slice(0, 64));
  expect(prefix).not.toContain(password.slice(0, 64));
  expect(prefix).toContain("password=");
  expect(prefix).toMatch(/x{20}$/u);
  expect(completeModel).toHaveBeenCalledTimes(2);
});

it.each([
  { name: "cut-off JSON", text: '{"headline":"Reading the log","assessment":"The run' },
  { name: "no visible text", text: "" },
  { name: "malformed retry", text: "", later: "not JSON" },
  { name: "malformed fallback", text: "", later: "not JSON", fallbacks: ["fixture/recovery"] },
])("reports an exhausted output budget: $name", async ({ text, later, fallbacks }) => {
  const cfg = {
    agents: { defaults: { utilityModel: { primary: "fixture/primary", fallbacks } } },
  };
  const truncated = { ...modelMessage({}), text, truncated: true as const };
  const last = later === undefined ? truncated : { ...modelMessage({}), text: later };
  let calls = 0;
  const complete: NonNullable<Parameters<typeof runUtilityCompletion>[1]> = async () =>
    calls++ % 2 === 0 ? truncated : last;
  const request = createSessionObserverCompletion({
    getConfig: () => cfg,
    prepareModel: async () => ({
      ...preparedModel(),
      config: cfg,
      provider: "fixture",
      model: "primary",
      useUtilityModel: true,
    }),
    completeModel: (params) => runUtilityCompletion(params, complete),
    isCurrent: () => true,
    readEntry: async () => undefined,
  });
  const error = await request(observerState(), []).catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toContain("output tokens ran out");
  expect((error as Error).message).toContain(`last rejected output: ${last.text}`);
  expect(calls).toBe(fallbacks ? 4 : 2);
});

it("publishes a slow Auto digest with preferred sampling and a configured Codex command", async () => {
  const completeModel = completionAfter(15_000);
  const config = {
    agents: { defaults: { model: "openai/gpt-main" } },
    plugins: { entries: { codex: { config: { appServer: { command: "operator-codex" } } } } },
  };
  const harness = createHarness({ completeModel, config });
  await startAndAddToolNotes(harness.observer);

  await advance(12_000);
  expect(completeModel).toHaveBeenCalledOnce();
  expect(completeModel.mock.calls[0]?.[0]).toMatchObject({
    purpose: "session-observer",
    config,
    answerTokenBudget: 300,
    streamParams: { temperature: 0.2 },
    streamParamsMode: "preferred",
  });
  await advance(15_000);

  expect(completeModel.mock.calls[0]?.[0].abortSignal?.aborted).toBe(false);
  expectBroadcast(harness, { headline: "Working", health: "on-track" });
});

it("gives the last utility fallback its own model budget after slow preparation", async () => {
  const preparationStarted = Promise.withResolvers<void>();
  const primaryStarted = Promise.withResolvers<void>();
  const fallbackStarted = Promise.withResolvers<void>();
  const isolated = vi.fn(async (params: Parameters<typeof runUtilityCompletion>[0]) => {
    const recovers = params.provider === "anthropic";
    (recovers ? fallbackStarted : primaryStarted).resolve();
    await sleep(recovers ? 29_000 : params.timeoutMs);
    if (!recovers) {
      throw new FailoverError("Candidate timed out", { reason: "timeout" });
    }
    return modelMessage({ headline: "Recovered", health: "on-track" });
  });
  const completeModel = vi.fn<typeof defaultCompleteModel>((params) =>
    runUtilityCompletion(params, isolated),
  );
  const request = createSessionObserverCompletion({
    getConfig: () => ({
      agents: {
        defaults: {
          utilityModel: { primary: "openai/gpt-test", fallbacks: ["anthropic/claude-haiku-5-5"] },
        },
      },
    }),
    prepareModel: vi.fn(async () => {
      preparationStarted.resolve();
      await sleep(2_000);
      return { ...preparedModel(), useUtilityModel: true as const };
    }),
    completeModel,
    isCurrent: () => true,
    readEntry: async () => undefined,
  });
  const settled = request(observerState(), []).catch((error: unknown) => error);
  await preparationStarted.promise;
  await advance(2_000);
  await primaryStarted.promise;
  await advance(30_000);
  await fallbackStarted.promise;
  await advance(29_000);
  await expect(settled).resolves.toMatchObject({ headline: "Recovered", health: "on-track" });
});

it.each([{ models: ["gpt-recovery"] }, { models: ["gpt-recovery", "gpt-test"] }])(
  "keeps the retry after switching models to $models during an assessment",
  async ({ models }) => {
    const config = { agents: { defaults: { utilityModel: "openai/gpt-test" } } };
    const pending = createDeferred<ReturnType<typeof modelMessage>>();
    const completeModel = vi
      .fn<typeof defaultCompleteModel>()
      .mockReturnValueOnce(pending.promise)
      .mockRejectedValueOnce(new Error("temporary outage"))
      .mockResolvedValue(modelMessage({ headline: "Recovered", health: "on-track" }));
    const harness = createHarness({
      config,
      completeModel,
      prepareModel: vi.fn(defaultPrepareModel),
    });
    try {
      await startAndAddToolNotes(harness.observer);
      await advance(12_000);
      const first = completeModel.mock.calls[0]?.[0];
      expect(first?.model).toBe("gpt-test");
      for (const next of models) {
        config.agents.defaults.utilityModel = `openai/${next}`;
        await harness.observer.handleEventAsync(
          event({ stream: "tool", data: { phase: "start", name: "read", args: { path: next } } }),
        );
      }
      expect(first?.abortSignal?.aborted).toBe(true);
    } finally {
      pending.resolve(modelMessage({ headline: "Superseded", health: "on-track" }));
    }
    const model = models.at(-1);
    await advance(12_000);
    expect(completeModel.mock.calls[1]?.[0].model).toBe(model);
    expect(harness.broadcastToConnIds).not.toHaveBeenCalled();
    await advance(12_000);
    expect(completeModel.mock.calls[2]?.[0].model).toBe(model);
    expectBroadcast(harness, { runId: "run-1", headline: "Recovered" });
  },
);

it("disables the run after two timed-out completions", async () => {
  const completeModel = completionAfter();
  const harness = createHarness({ completeModel });
  await startAndAddToolNotes(harness.observer);
  await advance(12_000 + 30_000);
  expect(completeModel).toHaveBeenCalledTimes(2);
  await advance(90_000);
  expect(completeModel).toHaveBeenCalledTimes(2);
  expect(harness.broadcastToConnIds).not.toHaveBeenCalled();
});

it("uses a healthy configured fallback when the primary returns invalid observer JSON", async () => {
  const cfg = {
    agents: {
      defaults: {
        utilityModel: { primary: "fixture/primary", fallbacks: ["fixture/recovery"] },
      },
    },
  };
  const attempted: string[] = [];
  const complete: NonNullable<Parameters<typeof runUtilityCompletion>[1]> = async (request) => {
    attempted.push(request.model);
    return {
      ...modelMessage(
        request.model === "recovery"
          ? { headline: "Recovered", health: "on-track" }
          : { headline: "Invalid optional field", health: "on-track", planProgress: null },
      ),
      provider: request.provider,
      model: request.model,
    };
  };
  const request = createSessionObserverCompletion({
    getConfig: () => cfg,
    prepareModel: async () => ({
      ...preparedModel(),
      config: cfg,
      provider: "fixture",
      model: "primary",
      useUtilityModel: true,
    }),
    completeModel: (params) => runUtilityCompletion(params, complete),
    isCurrent: () => true,
    readEntry: async () => undefined,
  });
  const result = await request(observerState({ utilityModelRef: "fixture/primary" }), []).catch(
    (error: unknown) => error,
  );
  expect({ result, attempted }).toMatchObject({
    result: { headline: "Recovered", health: "on-track" },
    attempted: ["primary", "recovery"],
  });
});

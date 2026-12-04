// Exercises ordered provider faults through the embedded runner failover boundary.
import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, assert, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { makeTextToolResult } from "../../test/helpers/text-tool-result.js";
import type { OpenClawConfig } from "../config/config.js";
import type { ContextEngine } from "../context-engine/types.js";
import { createDeferredCore } from "../shared/deferred.js";
import { useSessionStoreTempDirs } from "../test-utils/session-state-cleanup.js";
import { installScriptedRunnerMocks } from "./embedded-agent-runner.mock-test-support.js";
import { replayMetadataFromState } from "./embedded-agent-runner/replay-state.js";
import {
  classifyEmbeddedAgentRunResultForModelFallback,
  mergeEmbeddedAgentRunResultForModelFallbackExhaustion,
} from "./embedded-agent-runner/result-fallback-classifier.js";
import type {
  EmbeddedRunAttemptParams,
  EmbeddedRunAttemptResult,
} from "./embedded-agent-runner/run/types.js";
import type { EmbeddedAgentRunResult } from "./embedded-agent-runner/types.js";
import { isFailoverError } from "./failover-error.js";
import { model as modelDefinition } from "./model-catalog-fixtures.test-support.js";
import {
  buildEmbeddedRunnerAssistant,
  makeEmbeddedRunnerAttempt,
} from "./test-helpers/embedded-agent-runner-e2e-fixtures.js";
import { drainScenarioDatabase } from "./test-helpers/embedded-run-scenario.test-support.js";
import { createSenseNovaFaultTransport } from "./test-helpers/sensenova-fault-transport.js";

type ProviderFault =
  | { status: 200; text: string }
  | { status: 401 }
  | { status: 402 }
  | { status: 413; history: EmbeddedRunAttemptResult["messagesSnapshot"] }
  | { status: 429; window: "short" | "long" }
  // Anthropic's header-only session-window shape.
  | { status: 429; window: "header-floor"; retryAfterSeconds: number; maxRetryDelayMs: number }
  // A rate limit that rotates at once, so only the prompt or assistant failure writer records it.
  | { status: 429; window: "rotate"; stage: "prompt" | "assistant"; message: string }
  | { status: 500 }
  | { status: "context_overflow" };

type AttemptObservation = {
  provider: string;
  model: string;
  profileId?: string;
  fault: ProviderFault | { status: 429; window: "sensenova" };
};

type ScenarioOutcome = Awaited<ReturnType<typeof runScenario>>;

const sessionDirs = useSessionStoreTempDirs(afterAll, "openclaw-fault-sequences-");
const runEmbeddedAttemptMock =
  vi.fn<(params: EmbeddedRunAttemptParams) => Promise<EmbeddedRunAttemptResult>>();
const { sleepWithAbortMock } = vi.hoisted(() => ({
  sleepWithAbortMock: vi.fn(async (_ms: number, _abortSignal?: AbortSignal) => undefined),
}));

vi.mock("./models-config.js", async () => {
  const actual = await vi.importActual<typeof import("./models-config.js")>("./models-config.js");
  return { ...actual, ensureOpenClawModelsJson: vi.fn(async () => ({ wrote: false })) };
});

type ProductionRunEmbeddedAgent = typeof import("./embedded-agent-runner/run.js").runEmbeddedAgent;
let runEmbeddedAgentWithPreparedAdmission: ProductionRunEmbeddedAgent;
let runWithModelFallback: typeof import("./model-fallback-runner.js").runWithModelFallback;
let captureRoutingDecisionWork: typeof import("./test-helpers/model-routing-decision-e2e-fixtures.js").captureRoutingDecisionWork;
let createModelRoutingTestAdmission: typeof import("./test-helpers/model-routing-decision-e2e-fixtures.js").createModelRoutingTestAdmission;
let ensureAuthProfileStore: typeof import("./auth-profiles/store-runtime.js").ensureAuthProfileStore;
let saveAuthProfileStore: typeof import("./auth-profiles/store-runtime.js").saveAuthProfileStore;
let createOpenClawDatabaseMaintenanceScope: typeof import("../state/openclaw-state-db-async-lifecycle.js").createOpenClawDatabaseMaintenanceScope;
let setRuntimeConfigSnapshot: typeof import("../config/config.js").setRuntimeConfigSnapshot;

beforeAll(async () => {
  vi.resetModules();
  installScriptedRunnerMocks({
    runEmbeddedAttempt: (params) => runEmbeddedAttemptMock(params),
    backoff: {
      computeBackoff: () => 0,
      sleepWithAbort: (ms, abortSignal) => sleepWithAbortMock(ms, abortSignal),
    },
  });

  ({ createOpenClawDatabaseMaintenanceScope } =
    await import("../state/openclaw-state-db-async-lifecycle.js"));
  ({ setRuntimeConfigSnapshot } = await import("../config/config.js"));
  runEmbeddedAgentWithPreparedAdmission = (await import("./embedded-agent-runner/run.js"))
    .runEmbeddedAgent;
  ({ runWithModelFallback } = await import("./model-fallback-runner.js"));
  ({ captureRoutingDecisionWork, createModelRoutingTestAdmission } =
    await import("./test-helpers/model-routing-decision-e2e-fixtures.js"));
  ({ ensureAuthProfileStore, saveAuthProfileStore } =
    await import("./auth-profiles/store-runtime.js"));
});

beforeEach(() => {
  setRuntimeConfigSnapshot({});
  runEmbeddedAttemptMock.mockReset();
  sleepWithAbortMock.mockClear();
});

function makeProviderConfig(fallbacks: string[], primary = "openai/mock-1"): OpenClawConfig {
  const provider = (modelIds: string[]) => ({
    api: "openai-responses" as const,
    apiKey: "test-key",
    baseUrl: "https://example.test",
    models: modelIds.map((id) =>
      modelDefinition(id, id, { contextWindow: 16_000, maxTokens: 2_048 }),
    ),
  });
  return {
    agents: {
      defaults: { model: { primary, fallbacks } },
      entries: { test: {} },
    },
    models: {
      providers: {
        openai: provider(["mock-1"]),
        groq: provider(["mock-2", "mock-3"]),
        sensenova: provider(["deepseek-v4-flash", "deepseek-flash"]),
      },
    },
  };
}

async function withScenarioWorkspace<T>(
  run: (paths: { agentDir: string; workspaceDir: string }) => Promise<T>,
): Promise<T> {
  const root = sessionDirs.make();
  const agentDir = path.join(root, "agents", "test", "agent");
  const workspaceDir = path.join(root, "workspace");
  await Promise.all([
    fs.mkdir(agentDir, { recursive: true }),
    fs.mkdir(workspaceDir, { recursive: true }),
  ]);
  const random = vi.spyOn(Math, "random").mockReturnValue(0.5);
  try {
    return await run({ agentDir, workspaceDir });
  } finally {
    random.mockRestore();
    await drainScenarioDatabase(path.join(agentDir, "openclaw-agent.sqlite"));
  }
}

function writeProfiles(
  agentDir: string,
  profiles: { openai: 1 | 2; groq?: boolean; sensenova?: boolean },
): void {
  const entries: Array<[string, string, string, number]> = [
    ["openai:p1", "openai", "openai-one", 1],
  ];
  if (profiles.openai === 2) {
    entries.push(["openai:p2", "openai", "openai-two", 2]);
  }
  if (profiles.groq) {
    entries.push(["groq:p1", "groq", "groq-one", 3]);
  }
  if (profiles.sensenova) {
    entries.push(["sensenova:p1", "sensenova", "synthetic-test-key", 4]);
  }
  saveAuthProfileStore(
    {
      version: 1,
      profiles: Object.fromEntries(
        entries.map(([id, provider, key]) => [id, { type: "api_key", provider, key }] as const),
      ),
      usageStats: Object.fromEntries(
        entries.map((entry) => [entry[0], { lastUsed: entry[3] }] as const),
      ),
    },
    agentDir,
  );
}

function makeAttemptForFault(
  fault: ProviderFault,
  ref: { provider: string; model: string },
): EmbeddedRunAttemptResult {
  const assistant = (fields: Parameters<typeof buildEmbeddedRunnerAssistant>[0]) =>
    buildEmbeddedRunnerAssistant({ provider: ref.provider, model: ref.model, ...fields });
  if (fault.status === 200) {
    return makeEmbeddedRunnerAttempt({
      assistantTexts: [fault.text],
      lastAssistant: assistant({ content: [{ type: "text", text: fault.text }] }),
    });
  }
  if (fault.status === 429 && fault.window === "header-floor") {
    // Keep usage/quota keywords out: only the header reveals the retry floor.
    return makeEmbeddedRunnerAttempt({
      providerRetryMaxRetries: 3,
      providerRetryMaxDelayMs: fault.maxRetryDelayMs,
      lastAssistant: assistant({
        stopReason: "error",
        errorMessage:
          "This request would exceed your account's rate limit. Please try again later.",
        errorType: "rate_limit_error",
        errorBody: JSON.stringify({ headers: { "retry-after": String(fault.retryAfterSeconds) } }),
      }),
    });
  }
  if (fault.status === 429 && fault.window === "rotate") {
    return makeEmbeddedRunnerAttempt({
      providerRetryMaxRetries: 0,
      ...(fault.stage === "prompt"
        ? { terminal: { kind: "failed", source: "prompt", error: new Error(fault.message) } }
        : { lastAssistant: assistant({ stopReason: "error", errorMessage: fault.message }) }),
    });
  }
  if (fault.status === 500) {
    return makeEmbeddedRunnerAttempt({
      // Model fallback scenarios exercise exhaustion of a provider-reported cap.
      providerRetryMaxRetries: 3,
      terminal: {
        kind: "failed",
        source: "prompt",
        error: Object.assign(
          new Error(
            '500 Internal Server Error: {"type":"error","error":{"type":"server_error","code":"server_error","message":"An error occurred while processing your request."}}',
          ),
          { status: 500 },
        ),
      },
    });
  }
  const errorMessage =
    fault.status === 401
      ? "401 Unauthorized: invalid API key"
      : fault.status === 402
        ? "402 Payment Required: insufficient credits"
        : fault.status === 413
          ? // Groq's verbatim refusal for a single request larger than the whole per-minute
            // token limit: a size ceiling wearing rate-limit clothes.
            "413 Request too large for model `mock-1` in organization `org_x` service tier " +
            "`on_demand` on tokens per minute (TPM): Limit 8000, Requested 8098, please reduce " +
            "your message size and try again."
          : fault.status === 429
            ? fault.window === "short"
              ? "429 Too Many Requests: rate limit exceeded"
              : "429 Too Many Requests: subscription usage limit reached"
            : "Prompt is too long for this model's context window";
  const lastAssistant = assistant({ stopReason: "error", errorMessage });
  return makeEmbeddedRunnerAttempt({
    lastAssistant,
    ...(fault.status === 413 && {
      messagesSnapshot: [
        ...fault.history,
        { role: "user", content: "hello", timestamp: 3 },
        lastAssistant,
      ],
    }),
  });
}

function installFaultScript(faults: ProviderFault[], observations: AttemptObservation[]): void {
  let index = 0;
  runEmbeddedAttemptMock.mockImplementation(async (params) => {
    const fault = faults[index];
    if (!fault) {
      throw new Error(`unexpected provider attempt ${index + 1}`);
    }
    index += 1;
    const ref = { provider: params.provider, model: params.modelId };
    observations.push({ ...ref, profileId: params.authProfileId, fault });
    return { ...makeAttemptForFault(fault, ref), sessionIdUsed: params.sessionId };
  });
}

async function runScenario(params: {
  agentDir: string;
  workspaceDir: string;
  config: OpenClawConfig;
  runId: string;
}) {
  const primary = params.config.agents?.defaults?.model;
  const [primaryProvider = "openai", primaryModel = "mock-1"] =
    typeof primary === "object" && primary?.primary
      ? primary.primary.split("/", 2)
      : ["openai", "mock-1"];
  const { replaceSessionEntry } = await import("../config/sessions/session-accessor.js");
  const sessionTarget = {
    agentId: "test",
    sessionId: `session:${params.runId}`,
    sessionKey: `agent:test:${params.runId}`,
    storePath: path.join(params.agentDir, "openclaw-agent.sqlite"),
  };
  // Every fallback candidate belongs to the same outer admitted run.
  const preparedRunAdmission = createModelRoutingTestAdmission({
    cfg: params.config,
    runId: params.runId,
    agentId: sessionTarget.agentId,
    boundary: "provider-fault-sequence",
  });
  const maintenance = createOpenClawDatabaseMaintenanceScope();
  try {
    // The synthetic attempt skips transcript creation; seed the real row so the
    // runner claims its writer normally before entering compaction recovery.
    await replaceSessionEntry(sessionTarget, {
      sessionId: sessionTarget.sessionId,
      updatedAt: Date.now(),
    });
    const outcome = await maintenance.run(() =>
      runWithModelFallback<EmbeddedAgentRunResult>({
        cfg: params.config,
        provider: primaryProvider,
        model: primaryModel,
        runId: params.runId,
        sessionId: sessionTarget.sessionId,
        sessionKey: sessionTarget.sessionKey,
        agentDir: params.agentDir,
        classifyResult: classifyEmbeddedAgentRunResultForModelFallback,
        mergeExhaustedResult: mergeEmbeddedAgentRunResultForModelFallbackExhaustion,
        run: async (provider, model, options) =>
          await runEmbeddedAgentWithPreparedAdmission({
            preparedRunAdmission,
            agentId: sessionTarget.agentId,
            sessionId: sessionTarget.sessionId,
            sessionKey: sessionTarget.sessionKey,
            sessionTarget,
            workspaceDir: params.workspaceDir,
            agentDir: params.agentDir,
            config: params.config,
            prompt: "hello",
            provider,
            model,
            authProfileIdSource: "auto",
            allowTransientCooldownProbe: options?.allowTransientCooldownProbe,
            isFinalFallbackAttempt: options?.isFinalFallbackAttempt,
            // Fault ordering must not race the host CPU. Auth deadline enforcement
            // has fake-clock coverage in run/auth-controller.test.ts; 0 is unlimited.
            timeoutMs: 0,
            runId: params.runId,
            enqueue: async (task) => await task(),
          }),
      }),
    );
    return { kind: "result" as const, ...outcome };
  } catch (error) {
    if (!(error instanceof Error)) {
      throw error;
    }
    return { kind: "error" as const, error };
  } finally {
    try {
      // Profile failure bookkeeping can outlive the completed reply.
      await maintenance.close();
    } finally {
      preparedRunAdmission.close();
    }
  }
}

async function readUsageStats(agentDir: string) {
  return ensureAuthProfileStore(agentDir, { syncExternalCli: false }).usageStats ?? {};
}

async function withFaults(
  runId: string,
  faults: ProviderFault[],
  profiles: Parameters<typeof writeProfiles>[1],
  fallbacks: string[],
  check: (context: {
    outcome: ScenarioOutcome;
    observations: AttemptObservation[];
    usageStats: Awaited<ReturnType<typeof readUsageStats>>;
    startedAt: number;
  }) => void,
) {
  await withScenarioWorkspace(async (paths) => {
    writeProfiles(paths.agentDir, profiles);
    const observations: AttemptObservation[] = [];
    installFaultScript(faults, observations);
    const startedAt = Date.now();
    const outcome = await runScenario({ ...paths, config: makeProviderConfig(fallbacks), runId });
    check({ outcome, observations, usageStats: await readUsageStats(paths.agentDir), startedAt });
  });
}

function expectResult(outcome: ScenarioOutcome): Extract<ScenarioOutcome, { kind: "result" }> {
  assert(outcome.kind === "result", "expected fault sequence to recover");
  return outcome;
}

function expectError(outcome: ScenarioOutcome): Error & { attempts?: unknown[] } {
  assert(outcome.kind === "error", "expected fault sequence to fail");
  return outcome.error;
}

const retryDelays = () => sleepWithAbortMock.mock.calls.map(([delay]) => delay);
const attemptRoutes = (observations: AttemptObservation[]) =>
  observations.map(({ provider, model, profileId }) => [provider, model, profileId]);

async function expectPreparationInvalidationToDropRoutingWork(
  mode: "close" | "replace",
): Promise<void> {
  await withScenarioWorkspace(async ({ agentDir, workspaceDir }) => {
    const runId = `route-preparation-${mode}`;
    const config = makeProviderConfig([]);
    const auditConfig = { ...config, logging: { audit: { executionIdentity: true } } };
    writeProfiles(agentDir, { openai: 1 });
    runEmbeddedAttemptMock.mockResolvedValue(
      makeEmbeddedRunnerAttempt({
        assistantTexts: ["unexpected dispatch"],
        lastAssistant: buildEmbeddedRunnerAssistant({
          provider: "openai",
          model: "mock-1",
          stopReason: "stop",
          content: [{ type: "text", text: "unexpected dispatch" }],
        }),
      }),
    );
    const preparedAdmission = createModelRoutingTestAdmission({
      cfg: auditConfig,
      runId,
      boundary: "route-preparation-e2e",
    });
    let replacementAdmission: ReturnType<typeof createModelRoutingTestAdmission> | undefined;
    const reachedPreparation = createDeferredCore();
    const releasePreparation = createDeferredCore();
    const transcriptPreparation =
      await import("./embedded-agent-runner/run/attempt-transcript-helpers.js");
    const resolveTarget = transcriptPreparation.resolveAttemptDispatchSessionTarget;
    // Hold real preparation before routing publication and backend dispatch.
    const preparationSpy = vi
      .spyOn(transcriptPreparation, "resolveAttemptDispatchSessionTarget")
      .mockImplementationOnce(async (params) => {
        const target = await resolveTarget(params);
        reachedPreparation.resolve();
        await releasePreparation.promise;
        return target;
      });
    let run: ReturnType<ProductionRunEmbeddedAgent> | undefined;
    try {
      const { decisionWork } = await captureRoutingDecisionWork(async () => {
        run = runEmbeddedAgentWithPreparedAdmission({
          preparedRunAdmission: preparedAdmission,
          sessionId: `session:${runId}`,
          sessionKey: `agent:test:${runId}`,
          workspaceDir,
          agentDir,
          config,
          prompt: "hello",
          provider: "openai",
          model: "mock-1",
          // The preparation barrier, not elapsed time, drives admission invalidation.
          timeoutMs: 0,
          runId,
          enqueue: async (task) => await task(),
        });
        await Promise.race([
          reachedPreparation.promise,
          run.then(() => {
            throw new Error("embedded run settled before attempt preparation");
          }),
        ]);
        if (mode === "close") {
          preparedAdmission.close();
        } else {
          replacementAdmission = createModelRoutingTestAdmission({
            cfg: auditConfig,
            runId,
            boundary: "route-preparation-replacement-e2e",
          });
          await replacementAdmission.admit("embedded");
        }
        releasePreparation.resolve();
        await expect(run).rejects.toThrow(
          "embedded attempt reached dispatch without an active admitted run",
        );
      });

      expect(decisionWork).toHaveLength(0);
      expect(runEmbeddedAttemptMock).not.toHaveBeenCalled();
    } finally {
      releasePreparation.resolve();
      replacementAdmission?.close();
      preparedAdmission.close();
      // The rejection is observed above; join all run work before restoring its checkpoint.
      await Promise.allSettled(run ? [run] : []);
      preparationSpy.mockRestore();
    }
  });
}

it.each(["close", "replace"] as const)(
  "drops routing work after admission %s during preparation",
  expectPreparationInvalidationToDropRoutingWork,
);

it("recovers four short rate limits with the default budget without rotating profiles", async () => {
  const faults = [
    ...Array.from({ length: 4 }, () => ({ status: 429, window: "short" }) as const),
    { status: 200, text: "fifth attempt ok" },
  ] satisfies ProviderFault[];

  await withFaults(`same-model-${faults.length}`, faults, { openai: 2 }, [], (context) => {
    const { observations, usageStats } = context;
    const outcome = expectResult(context.outcome);

    expect(attemptRoutes(observations)).toEqual(
      faults.map(() => ["openai", "mock-1", "openai:p1"]),
    );
    expect(retryDelays()).toEqual([1_000, 2_000, 4_000, 8_000]);
    expect(outcome).toMatchObject({ provider: "openai", model: "mock-1", attempts: [] });
    expect(outcome.result.payloads?.[0]?.text).toContain("fifth attempt ok");
    expect(usageStats["openai:p1"]?.cooldownUntil).toBeUndefined();
    expect(usageStats["openai:p1"]?.disabledUntil).toBeUndefined();
  });
});

it.each([false, true])("walks the mixed fault chain (exhausted=%s)", async (exhausted) => {
  await withFaults(
    exhausted ? "all-faults" : "mixed-fault-chain",
    [
      { status: 429, window: "long" },
      { status: 401 },
      ...Array.from({ length: 4 }, () => ({ status: 500 as const })),
      exhausted ? { status: 402 } : { status: 200, text: "fallback chain ok" },
    ],
    { openai: 2, groq: true },
    ["groq/mock-2", "groq/mock-3"],
    ({ outcome: raw, observations, usageStats, startedAt }) => {
      expect(attemptRoutes(observations)).toEqual([
        ["openai", "mock-1", "openai:p1"],
        ["openai", "mock-1", "openai:p2"],
        ...Array.from({ length: 4 }, () => ["groq", "mock-2", "groq:p1"]),
        ["groq", "mock-3", "groq:p1"],
      ]);
      expect(retryDelays()).toEqual([1_000, 2_000, 4_000]);
      // The usage-limit 429 carried no provider timing: rotate now, without a cooldown.
      expect(usageStats["openai:p1"]?.cooldownUntil).toBeUndefined();
      expect(usageStats["openai:p1"]?.lastRateLimitAt).toEqual(expect.any(Number));
      expect(usageStats["openai:p2"]?.cooldownReason).toMatch(/^auth/);
      if (exhausted) {
        const error = expectError(raw);
        expect(error.message).toMatch(/^All models failed \(3\): /);
        expect(error.message).toMatch(
          /openai\/mock-1: .* \(auth(?:_permanent)?\) \| groq\/mock-2: .* \(server_error\) \| groq\/mock-3: .* \(billing\)/,
        );
        assert(isFailoverError(error), "expected typed failover exhaustion");
        expect(error.attempts).toMatchObject([
          { provider: "openai", model: "mock-1", reason: "auth" },
          { provider: "groq", model: "mock-2", reason: "server_error" },
          { provider: "groq", model: "mock-3", reason: "billing" },
        ]);
        const billingFailure = error.cause;
        assert(isFailoverError(billingFailure), "expected typed terminal billing cause");
        expect(billingFailure).toMatchObject({
          reason: "billing",
          provider: "groq",
          model: "mock-3",
          status: 402,
          rawError: "402 Payment Required: insufficient credits",
        });
        expect(billingFailure.message).toContain("returned a billing error");
        expect(billingFailure.message).toContain(
          "check your account's balance and usage limits before trying again.",
        );
        const billing = usageStats["groq:p1"];
        expect(billing).toMatchObject({ disabledReason: "billing", failureCounts: { billing: 1 } });
        expect(billing?.disabledUntil).toBeGreaterThanOrEqual(startedAt + 10 * 60 * 1_000);
        expect(billing?.disabledUntil).toBeLessThanOrEqual(Date.now() + 10 * 60 * 1_000);
        expect(billing?.cooldownUntil).toBeUndefined();
      } else {
        const outcome = expectResult(raw);
        expect(outcome).toMatchObject({
          provider: "groq",
          model: "mock-3",
          attempts: [
            { provider: "openai", model: "mock-1", reason: expect.stringMatching(/^auth/) },
            { provider: "groq", model: "mock-2", reason: "server_error" },
          ],
        });
        expect(outcome.result.payloads?.[0]?.text).toContain("fallback chain ok");
        expect(usageStats["openai:p1"]?.failureCounts).toBeUndefined();
        expect(usageStats["openai:p2"]?.failureCounts?.auth).toBe(1);
        expect(usageStats["groq:p1"]?.cooldownUntil).toBeUndefined();
      }
    },
  );
});

it("recovers from the SenseNova minute-window 429 without disabling its profile", async () => {
  await withScenarioWorkspace(async ({ agentDir, workspaceDir }) => {
    writeProfiles(agentDir, { openai: 1, sensenova: true });
    const config = makeProviderConfig(["sensenova/deepseek-flash"], "sensenova/deepseek-v4-flash");
    const observations: AttemptObservation[] = [];
    const transport = await createSenseNovaFaultTransport();
    runEmbeddedAttemptMock.mockImplementation(async (params) => {
      const modelId = params.modelId;
      const assistant = await transport.call(params.provider, modelId);
      observations.push({
        provider: params.provider,
        model: modelId,
        profileId: params.authProfileId,
        fault:
          assistant.stopReason === "error"
            ? transport.getPhase() === "billing"
              ? { status: 402 }
              : { status: 429, window: "sensenova" }
            : {
                status: 200,
                text:
                  transport.getPhase() === "minute-window"
                    ? "fallback recovered"
                    : "next turn recovered",
              },
      });
      return {
        ...makeEmbeddedRunnerAttempt({
          lastAssistant: assistant,
          assistantTexts:
            assistant.stopReason === "stop"
              ? [
                  transport.getPhase() === "minute-window"
                    ? "fallback recovered"
                    : "next turn recovered",
                ]
              : [],
        }),
        sessionIdUsed: params.sessionId,
      };
    });

    try {
      const first = expectResult(
        await runScenario({ agentDir, workspaceDir, config, runId: "sensenova-minute-window" }),
      );
      expect(new Set(observations.map(({ profileId }) => profileId))).toEqual(
        new Set(["sensenova:p1"]),
      );
      expect(first.result.payloads?.[0]?.text).toContain("fallback recovered");
      expect(transport.requests.map(({ model, status }) => [model, status])).toEqual([
        ...Array.from({ length: 10 }, () => ["deepseek-v4-flash", 429]),
        ["deepseek-flash", 200],
      ]);
      expect(transport.transportErrors[0]).toMatchObject({
        errorCode: "insufficient_quota",
        errorType: "rate_limit_error",
      });
      expect(transport.transportErrors[0]?.errorBody).toContain("inference exceeds tpm/rpm limit");
      expect(first.attempts).toMatchObject([
        { provider: "sensenova", model: "deepseek-v4-flash", reason: "rate_limit" },
      ]);
      const stats = (await readUsageStats(agentDir))["sensenova:p1"];
      expect(stats).toMatchObject({
        cooldownReason: "rate_limit",
        cooldownModel: "deepseek-v4-flash",
      });
      expect(stats?.disabledUntil).toBeUndefined();

      transport.setPhase("recovered");
      const next = expectResult(
        await runScenario({ agentDir, workspaceDir, config, runId: "sensenova-next-turn" }),
      );
      expect(
        observations
          .slice(-1)
          .map(({ provider, model, profileId }) => [provider, model, profileId]),
      ).toEqual([["sensenova", "deepseek-v4-flash", "sensenova:p1"]]);
      expect(next.result.payloads?.[0]?.text).toContain("next turn recovered");
      expect((await readUsageStats(agentDir))["sensenova:p1"]?.disabledUntil).toBeUndefined();

      transport.setPhase("billing");
      await runScenario({
        agentDir,
        workspaceDir,
        config: makeProviderConfig([], "sensenova/deepseek-v4-flash"),
        runId: "sensenova-billing-control",
      });
      expect(transport.requests.at(-1)).toEqual({ model: "deepseek-v4-flash", status: 402 });
      expect(transport.transportErrors.at(-1)).toMatchObject({
        errorCode: "billing_hard_limit_reached",
      });
      expect((await readUsageStats(agentDir))["sensenova:p1"]?.disabledUntil).toBeGreaterThan(
        Date.now(),
      );
    } finally {
      await transport.close();
    }
  });
});

it.each(["model fallback", "auth profile", "exhausted profiles"] as const)(
  "handles a header-only multi-hour 429 with %s",
  async (recovery) => {
    const modelFallback = recovery === "model fallback";
    const exhausted = recovery === "exhausted profiles";
    const rateLimit: ProviderFault = {
      status: 429,
      window: "header-floor",
      retryAfterSeconds: 9897,
      maxRetryDelayMs: 30_000,
    };
    await withFaults(
      `header-floor-${recovery.replaceAll(" ", "-")}`,
      [rateLimit, exhausted ? rateLimit : { status: 200, text: "backup recovered" }],
      { openai: modelFallback ? 1 : 2, groq: modelFallback },
      modelFallback ? ["groq/mock-2"] : [],
      ({ outcome, observations, usageStats }) => {
        expect(attemptRoutes(observations)).toEqual([
          ["openai", "mock-1", "openai:p1"],
          modelFallback ? ["groq", "mock-2", "groq:p1"] : ["openai", "mock-1", "openai:p2"],
        ]);
        expect(retryDelays()).not.toContain(9_897_000);
        if (exhausted) {
          const error = expectError(outcome);
          expect(error).toMatchObject({ reason: "rate_limit" });
          expect(error.message).toContain("OpenAI (mock-1) is rate-limited.");
          expect(error.message).toContain("retry in 3 hours");
          expect(error.message).toContain("model picker");
        } else {
          expect(expectResult(outcome).result.payloads?.[0]?.text).toBe("backup recovered");
        }
        expect(usageStats["openai:p1"]?.cooldownReason).toBe("rate_limit");
        if (exhausted) {
          expect(usageStats["openai:p2"]?.cooldownReason).toBe("rate_limit");
        }
      },
    );
  },
);

it.each([
  ["assistant", "429 Too Many Requests: rate limit reached; Retry-After: 90 seconds", 90_000],
  ["prompt", "429 Too Many Requests: rate limit reached, retry after 45s", 45_000],
  ["assistant", "429 Too Many Requests: rate limit reached", undefined],
  ["prompt", "429 Too Many Requests: rate limit reached", undefined],
] as const)(
  "rotates after a %s rate limit and cools down only for provider timing (%s)",
  async (stage, message, retryAfterMs) => {
    await withFaults(
      `rotate-${stage}-${retryAfterMs ?? "untimed"}`,
      [
        { status: 429, window: "rotate", stage, message },
        { status: 200, text: "backup ok" },
      ],
      { openai: 2 },
      [],
      ({ outcome, observations, usageStats, startedAt }) => {
        expect(
          attemptRoutes(observations),
          outcome.kind === "error" ? outcome.error.message : JSON.stringify(outcome),
        ).toEqual([
          ["openai", "mock-1", "openai:p1"],
          ["openai", "mock-1", "openai:p2"],
        ]);
        expect(expectResult(outcome).result.payloads?.[0]?.text).toBe("backup ok");
        const failed = usageStats["openai:p1"];
        expect(failed?.lastRateLimitAt).toEqual(expect.any(Number));
        expect(failed?.failureCounts).toBeUndefined();
        if (retryAfterMs === undefined) {
          expect(failed?.cooldownUntil).toBeUndefined();
          return;
        }
        expect(failed).toMatchObject({ cooldownReason: "rate_limit", cooldownModel: "mock-1" });
        expect(failed?.cooldownUntil).toBeGreaterThanOrEqual(startedAt + retryAfterMs);
        expect(failed?.cooldownUntil).toBeLessThanOrEqual(Date.now() + retryAfterMs);
      },
    );
  },
);

it.each(["context-overflow", "fresh-chat", "unanswered-chat", "established-chat"] as const)(
  "surfaces blocked oversized input (%s)",
  async (runId) => {
    const ceiling = runId !== "context-overflow";
    const history: EmbeddedRunAttemptResult["messagesSnapshot"] = [];
    if (runId === "unanswered-chat" || runId === "established-chat") {
      history.push({ role: "user", content: "What was decided?", timestamp: 1 });
    }
    if (runId === "established-chat") {
      history.push(
        buildEmbeddedRunnerAssistant({
          content: [{ type: "text", text: "Keep the draft." }],
          timestamp: 2,
        }),
      );
    }
    const fault: ProviderFault = ceiling
      ? { status: 413, history }
      : { status: "context_overflow" };
    await withFaults(
      runId,
      [fault],
      { openai: 1, groq: ceiling },
      ceiling ? ["groq/mock-2"] : [],
      ({ outcome: raw, observations, usageStats }) => {
        const outcome = expectResult(raw);
        expect(observations).toHaveLength(1);
        expect(outcome.result.meta.error).toMatchObject({ kind: "context_overflow" });
        expect(outcome.result.payloads?.[0]).toMatchObject({
          isError: true,
          text: ceiling
            ? "This request needs 8,098 tokens. Your limit is 8,000. " +
              (runId === "established-chat"
                ? "Try /reset (or /new) to start a fresh session."
                : "Try another model or provider.")
            : expect.stringContaining("Context overflow: prompt too large for the model"),
        });
        if (ceiling) {
          // Compaction cannot admit the request; the eligible fallback stays unspent.
          expect(outcome.result.meta.livenessState).toBe("blocked");
          expect(outcome.attempts).toEqual([]);
        } else {
          expect(outcome.attempts).toEqual([
            expect.objectContaining({
              provider: "openai",
              model: "mock-1",
              reason: "context_overflow",
            }),
          ]);
        }
        expect(usageStats["openai:p1"]?.cooldownUntil).toBeUndefined();
      },
    );
  },
);

it.each(["provider overflow", "mid-turn compaction then over-cap 429"] as const)(
  "continues recorded writes after %s",
  async (scenario) => {
    const precheck = scenario === "mid-turn compaction then over-cap 429";
    await withScenarioWorkspace(async ({ agentDir, workspaceDir }) => {
      const { resolveLogicalTurnContextEngines } = await import("../context-engine/registry.js");
      const {
        appendSessionTranscriptMessageByIdentity: appendMessage,
        readVisibleSessionTranscriptMessageEntries: readMessages,
      } = await import("../plugin-sdk/session-transcript-runtime.js");
      const runId = "provider-overflow-after-write";
      const target = {
        agentId: "test",
        sessionId: `session:${runId}`,
        sessionKey: `agent:test:${runId}`,
        storePath: path.join(agentDir, "openclaw-agent.sqlite"),
      };
      const user = { role: "user" as const, content: "hello", timestamp: 1 };
      const writeBatch = (id: string, text: string, timestamp: number) =>
        [
          buildEmbeddedRunnerAssistant({
            stopReason: "toolUse",
            content: [{ type: "toolCall", id, name: "write", arguments: {} }],
          }),
          makeTextToolResult(id, "write", text, false, timestamp),
        ] as const;
      const [write, written] = writeBatch("write-once", "The change is saved.", 3);
      const overflow = buildEmbeddedRunnerAssistant({
        stopReason: "error",
        errorMessage:
          "Your input exceeds the context window of this model. Please adjust your input and try again.",
      });
      const messages = [user, write, written, ...(precheck ? [] : [overflow])];
      const compact = vi.fn<ContextEngine["compact"]>(async ({ sessionTarget }) => {
        expect(sessionTarget).toMatchObject({ sessionId: target.sessionId });
        expect((await readMessages(target)).map((entry) => entry.message)).toEqual(messages);
        return {
          ok: true,
          compacted: true,
          result: {
            summary: "The requested change is saved; report the result.",
            tokensBefore: 16_001,
            tokensAfter: 4_000,
          },
        };
      });
      const engine: ContextEngine = {
        info: { id: "legacy", name: "Legacy Context Engine" },
        ingest: async () => ({ ingested: false }),
        assemble: async ({ messages: context }) => ({ messages: context, estimatedTokens: 0 }),
        compact,
      };
      const ref = { engine, registeredId: "legacy" };
      vi.mocked(resolveLogicalTurnContextEngines).mockResolvedValueOnce({
        configured: ref,
        configuredId: "legacy",
        fallback: ref,
      });
      writeProfiles(agentDir, { openai: 2, groq: true });
      runEmbeddedAttemptMock.mockImplementationOnce(async (params) => {
        for (const message of messages) {
          await appendMessage({ ...target, message });
        }
        params.onUserMessagePersisted?.(user);
        return makeEmbeddedRunnerAttempt({
          sessionIdUsed: params.sessionId,
          messagesSnapshot: messages,
          lastAssistant: precheck ? write : overflow,
          ...(precheck
            ? {
                terminal: {
                  kind: "failed",
                  source: "precheck",
                  error: new Error("Context overflow: prompt too large"),
                } as const,
                preflightRecovery: {
                  route: "compact_only",
                  pressure: "overflow",
                  source: "mid-turn",
                } as const,
              }
            : { currentAttemptCompletedAssistant: overflow }),
          toolMetas: [{ toolName: "write", toolCallId: "write-once", replaySafe: false }],
          itemLifecycle: { startedCount: 1, completedCount: 1, activeCount: 0 },
        });
      });
      if (precheck) {
        runEmbeddedAttemptMock.mockImplementationOnce(async (params) => {
          expect(compact).toHaveBeenCalledOnce();
          const [second, result] = writeBatch("second-write", "Second change saved.", 5);
          const limited = buildEmbeddedRunnerAssistant({
            stopReason: "error",
            errorMessage: "429 rate limit reached; Retry-After: 120 seconds",
          });
          for (const message of [second, result, limited]) {
            await appendMessage({ ...target, message });
            messages.push(message);
          }
          return makeEmbeddedRunnerAttempt({
            sessionIdUsed: params.sessionId,
            messagesSnapshot: [...messages],
            lastAssistant: limited,
            toolMetas: [{ toolName: "write", toolCallId: "second-write", replaySafe: false }],
            itemLifecycle: { startedCount: 1, completedCount: 1, activeCount: 0 },
            providerRetryMaxDelayMs: 60_000,
          });
        });
      }
      runEmbeddedAttemptMock.mockImplementationOnce(async (params) => {
        expect(params.prompt).not.toBe(user.content);
        expect(params.suppressNextUserMessagePersistence).toBe(true);
        expect(params.initialReplayState).toMatchObject({
          replayInvalid: true,
          hadPotentialSideEffects: true,
        });
        expect((await readMessages(target)).map((entry) => entry.message)).toEqual(messages);
        const assistant = buildEmbeddedRunnerAssistant({
          content: [{ type: "text", text: "The change is saved." }],
        });
        await appendMessage({ ...target, message: assistant });
        return makeEmbeddedRunnerAttempt({
          sessionIdUsed: params.sessionId,
          lastAssistant: assistant,
          currentAttemptCompletedAssistant: assistant,
          assistantTexts: ["The change is saved."],
          assistantTranscriptOwned: true,
        });
      });

      const outcome = expectResult(
        await runScenario({
          agentDir,
          workspaceDir,
          config: makeProviderConfig(["groq/mock-2"]),
          runId,
        }),
      );

      expect(compact).toHaveBeenCalledOnce();
      expect(outcome.provider).toBe(precheck ? "groq" : "openai");
      expect(outcome.attempts).toHaveLength(precheck ? 1 : 0);
      expect(runEmbeddedAttemptMock.mock.calls.map(([params]) => params)).toEqual(
        Array.from({ length: 2 }, () =>
          expect.objectContaining({
            provider: "openai",
            modelId: "mock-1",
            authProfileId: "openai:p1",
          }),
        ).concat(
          precheck ? [expect.objectContaining({ provider: "groq", modelId: "mock-2" })] : [],
        ),
      );
      expect(outcome.result.meta.error).toBeUndefined();
      expect(outcome.result.payloads).toEqual([
        expect.objectContaining({ text: "The change is saved." }),
      ]);
      const transcript = await readMessages(target);
      expect(transcript.filter(({ message }) => message.role === "user")).toHaveLength(1);
      expect(transcript.filter(({ message }) => message.role === "toolResult")).toHaveLength(
        precheck ? 2 : 1,
      );
      expect(transcript.at(-1)?.message).toMatchObject({
        role: "assistant",
        content: [{ type: "text", text: "The change is saved." }],
      });
    });
  },
);

it.each([
  { retryFirst: false, tool: "settled" },
  { retryFirst: false, tool: "unsettled" },
  { retryFirst: true, tool: "settled" },
  { retryFirst: true, tool: "unsettled" },
  { retryFirst: true, tool: "approval-pending" },
] as const)(
  "continues settled tool work on the model fallback after an over-cap shared 429 (tool=$tool, retryFirst=$retryFirst)",
  async ({ retryFirst, tool }) => {
    await withScenarioWorkspace(async ({ agentDir, workspaceDir }) => {
      const {
        appendSessionTranscriptMessageByIdentity: appendMessage,
        readVisibleSessionTranscriptMessageEntries: readMessages,
      } = await import("../plugin-sdk/session-transcript-runtime.js");
      const runId = `shared-429-after-exec-${retryFirst ? "retry" : "direct"}-${tool}`;
      const target = {
        agentId: "test",
        sessionId: `session:${runId}`,
        sessionKey: `agent:test:${runId}`,
        storePath: path.join(agentDir, "openclaw-agent.sqlite"),
      };
      const user = { role: "user" as const, content: "hello", timestamp: 1 };
      const exec = buildEmbeddedRunnerAssistant({
        stopReason: "toolUse",
        content: [{ type: "toolCall", id: "exec-once", name: "exec", arguments: {} }],
      });
      const approval =
        tool === "approval-pending"
          ? {
              status: "approval-pending" as const,
              approvalId: "12345678-1234-1234-1234-123456789012",
              approvalSlug: "12345678",
              host: "gateway",
              command: "echo example",
              expiresAtMs: Date.now() + 60_000,
            }
          : undefined;
      const executed = {
        ...makeTextToolResult(
          "exec-once",
          "exec",
          approval ? "Approval required." : "Deployed.",
          false,
          3,
        ),
        ...(approval ? { details: approval } : {}),
      };
      // The shared provider gate rejects the next request before it streams anything.
      const limited = buildEmbeddedRunnerAssistant({
        stopReason: "error",
        errorMessage:
          "429 Shared model rate limit. Retry-After: 30467.4 seconds exceeds maxRetryDelayMs=60000.",
      });
      const firstLimit = retryFirst
        ? buildEmbeddedRunnerAssistant({
            stopReason: "error",
            errorMessage: "429 Too Many Requests: rate limit reached; Retry-After: 1 second",
          })
        : limited;
      const messages = [user, exec, executed, firstLimit];
      writeProfiles(agentDir, { openai: 1, groq: true });
      runEmbeddedAttemptMock.mockImplementationOnce(async (params) => {
        for (const message of messages) {
          await appendMessage({ ...target, message });
        }
        params.onUserMessagePersisted?.(user);
        const attempt = makeEmbeddedRunnerAttempt({
          sessionIdUsed: params.sessionId,
          messagesSnapshot: [...messages],
          lastAssistant: firstLimit,
          providerRetryMaxDelayMs: 60_000,
          toolMetas: [{ toolName: "exec", toolCallId: "exec-once", replaySafe: false }],
          didSendDeterministicApprovalPrompt: Boolean(approval),
          itemLifecycle: {
            startedCount: 1,
            completedCount: tool === "unsettled" ? 0 : 1,
            activeCount: 0,
          },
        });
        return { ...attempt, currentAttemptReplayMetadata: attempt.replayMetadata };
      });

      // Neither continuation executes a tool. Its own attempt is replay-safe; the
      // logical turn still carries the runner's replay state from the original exec.
      const continueWithoutTools = async (
        params: EmbeddedRunAttemptParams,
        assistant: typeof limited,
        fields: Partial<EmbeddedRunAttemptResult>,
      ) => {
        expect(params.prompt).not.toBe(user.content);
        expect(params.suppressNextUserMessagePersistence).toBe(true);
        expect(params.sessionTarget).toMatchObject(target);
        assert(params.initialReplayState);
        expect(params.initialReplayState).toMatchObject({
          replayInvalid: true,
          hadPotentialSideEffects: true,
        });
        expect((await readMessages(target)).map((entry) => entry.message)).toEqual(messages);
        await appendMessage({ ...target, message: assistant });
        messages.push(assistant);
        const attempt = makeEmbeddedRunnerAttempt({
          sessionIdUsed: params.sessionId,
          lastAssistant: assistant,
          messagesSnapshot: [...messages],
          ...fields,
        });
        return {
          ...attempt,
          currentAttemptReplayMetadata: attempt.replayMetadata,
          replayMetadata: replayMetadataFromState(params.initialReplayState),
        };
      };
      if (retryFirst) {
        runEmbeddedAttemptMock.mockImplementationOnce((params) =>
          continueWithoutTools(params, limited, { providerRetryMaxDelayMs: 60_000 }),
        );
      }
      runEmbeddedAttemptMock.mockImplementationOnce((params) => {
        const assistant = buildEmbeddedRunnerAssistant({
          provider: params.provider,
          model: params.modelId,
          content: [{ type: "text", text: "The deploy finished." }],
        });
        return continueWithoutTools(params, assistant, {
          currentAttemptCompletedAssistant: assistant,
          assistantTexts: ["The deploy finished."],
          assistantTranscriptOwned: true,
        });
      });

      const outcome = expectResult(
        await runScenario({
          agentDir,
          workspaceDir,
          config: makeProviderConfig(["groq/mock-2"]),
          runId,
        }),
      );

      expect(retryDelays()).toEqual(retryFirst ? [1_000] : []);
      if (approval) {
        expect(approval.expiresAtMs).toBeGreaterThan(Date.now());
      }
      expect(
        runEmbeddedAttemptMock.mock.calls.map(([params]) => [params.provider, params.modelId]),
      ).toEqual([
        ["openai", "mock-1"],
        ...(retryFirst ? [["openai", "mock-1"]] : []),
        ...(tool === "settled" ? [["groq", "mock-2"]] : []),
      ]);
      const transcript = await readMessages(target);
      expect(transcript.filter(({ message }) => message.role === "user")).toHaveLength(1);
      expect(transcript.filter(({ message }) => message.role === "toolResult")).toHaveLength(1);
      if (tool !== "settled") {
        // A tool-free retry cannot turn unproven settlement into permission to fall back.
        expect(outcome).toMatchObject({ provider: "openai", model: "mock-1", attempts: [] });
        return;
      }
      expect(outcome).toMatchObject({
        provider: "groq",
        model: "mock-2",
        attempts: [{ provider: "openai", model: "mock-1", reason: "rate_limit" }],
      });
      expect(outcome.result.payloads).toEqual([
        expect.objectContaining({ text: "The deploy finished." }),
      ]);
    });
  },
);

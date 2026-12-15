import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildReplyUsageState } from "../../auto-reply/reply/reply-usage-state.js";
import { prepareSessionUsageUpdate } from "../../auto-reply/reply/session-usage.js";
import * as runtimeConfig from "../../config/runtime-snapshot.js";
import { resolveSettledSessionGoalTokens } from "../../config/sessions/goals-transitions.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import * as runRegistry from "../../infra/agent-run-registry.js";
import { resolveModelCostConfig } from "../../model-catalog/usage-pricing.js";
import { estimateAggregateUsageCostAsync } from "../../utils/usage-format.js";
import type { NormalizedUsage } from "../usage.js";
import { buildCompletedAgentUsageMeta, mergeCompletedAgentUsage } from "./completed-usage.js";
import { makeModel } from "./model.test-harness.js";
import { registerRunEntryFailureTests } from "./run-entry.failures.test-support.js";
import { runEmbeddedAgentEntry, setupRunEntryTestState } from "./run-entry.test-harness.js";
import {
  fallbackAttemptOptions,
  createDirectHarness,
  makeResult,
  recordTurnAttempt,
  initialAttemptOptions,
  type FallbackRunnerParams,
} from "./run-entry.test-support.js";
import type { EmbeddedAgentMeta } from "./types.js";
import { createUsageAccumulator, mergeUsageIntoAccumulator } from "./usage-accumulator.js";

const state = setupRunEntryTestState();

beforeEach(() => runtimeConfig.setRuntimeConfigSnapshot({}));
afterEach(runtimeConfig.clearRuntimeConfigSnapshot);

type EntryParams = Parameters<typeof runEmbeddedAgentEntry>[0];
const primaryRoute = { provider: "primary-provider", model: "primary-model" };
const fallbackRoute = { provider: "fallback-provider", model: "fallback-model" };
const sameModelRetry = { result: "same_model_transient" as const, reason: "rate_limit" };
const identity = { agentId: "main", sessionId: "session-1" };
const commandRpc = { kind: "command-rpc" as const, hasCommittedSideEffect: () => false };
const channelDelivery: EntryParams["behavior"] = {
  kind: "channel-delivery",
  readDeliveryEvidence: () => ({
    hasDirectlySentBlockReply: false,
    hasBlockReplyPipelineOutput: false,
    hasRetryBlockedDelivery: false,
  }),
};

function runEntry({
  runId = "run-entry",
  runCandidate = async (provider, model, { isFallbackRetry }) =>
    makeResult({ provider, model, classification: isFallbackRetry ? undefined : "empty" }),
  ...params
}: Partial<EntryParams> & { runId?: string }) {
  return runEmbeddedAgentEntry({
    selection: { cfg: {}, ...primaryRoute },
    identity: { runId, ...identity },
    harness: createDirectHarness(),
    behavior: commandRpc,
    sessionOverride: { kind: "preserve" },
    runCandidate,
    ...params,
  });
}

type CandidateResult = Awaited<ReturnType<FallbackRunnerParams["run"]>>;
function usePrimaryFallback(
  inspect?: (params: FallbackRunnerParams, result: CandidateResult) => void | Promise<void>,
  outcome: "completed" | "exhausted" = "completed",
) {
  state.runWithModelFallback.mockImplementationOnce(async (params: FallbackRunnerParams) => {
    const { provider, model } = params;
    const result = await params.run(provider, model, initialAttemptOptions(params));
    await inspect?.(params, result);
    return { outcome, result, provider, model, attempts: [] };
  });
}

function classify(params: FallbackRunnerParams, result: CandidateResult, total = 2) {
  return params.classifyResult?.({
    result,
    provider: params.provider,
    model: params.model,
    attempt: 1,
    total,
  });
}

function receiptFor(runId: string, provider: string, model: string, responseModel = model) {
  return {
    runId,
    sessionId: "session-1",
    turnId: "turn-1",
    requested: { provider, model },
    effective: { provider, model, responseModel },
    successfulToolNames: [] as string[],
    rerouted: false,
  };
}

const visibleReply = (text: string) => ({
  finalAssistantVisibleText: text,
  finalAssistantRawText: text,
  terminalReply: { disposition: "visible" as const, text },
});

function runReceipt(
  runId: string,
  selection: EntryParams["selection"],
  effectiveModel: string,
  responseModel: string,
) {
  usePrimaryFallback();
  return runEntry({
    selection,
    runId,
    runCandidate: async (provider, model) => {
      const candidate = makeResult({ provider, model, meta: visibleReply("done") });
      candidate.meta.agentMeta!.terminalReceipt = receiptFor(
        runId,
        provider,
        effectiveModel,
        responseModel,
      );
      return candidate;
    },
  });
}

describe("runEmbeddedAgentEntry", () => {
  registerRunEntryFailureTests(state);

  it("keeps shared fallback and terminal behavior aligned across entry modes", async ({
    onTestFinished,
  }) => {
    const runMode = async (behavior: "channel-delivery" | "command-rpc") => {
      runRegistry.registerAgentRunContext("run-shared-fallback", {
        ...identity,
        sessionKey: "agent:main:chat",
      });
      onTestFinished(() => runRegistry.clearAgentRunContext("run-shared-fallback"));
      const candidateCalls: Array<typeof primaryRoute & { isFallbackRetry: boolean }> = [];
      const candidateLeases: object[] = [];
      const reconciled: Array<typeof primaryRoute> = [];
      const result = await runEntry({
        runId: "run-shared-fallback",
        behavior: behavior === "channel-delivery" ? channelDelivery : commandRpc,
        sessionOverride: {
          kind: "reconcile-completed",
          reconcile: async (candidate) => {
            reconciled.push(candidate);
          },
        },
        runCandidate: async (provider, model, options) => {
          expect(runRegistry.resolveProjectedAgentRunModel(identity)).toBeNull();
          runRegistry.recordAgentRunModel("run-shared-fallback", { provider, model });
          candidateCalls.push({ provider, model, isFallbackRetry: options.isFallbackRetry });
          candidateLeases.push(options.contextEngineLogicalTurnLease);
          const candidate = makeResult({
            provider,
            model,
            classification: options.isFallbackRetry ? undefined : "empty",
          });
          if (options.isFallbackRetry) {
            candidate.meta = {
              ...candidate.meta,
              ...visibleReply("NO_REPLY"),
              finalAssistantRawText: "NO_REPLY\nNO_REPLY",
              executionTrace: {
                winnerProvider: provider,
                winnerModel: model,
                attempts: [
                  { provider, model, ...sameModelRetry },
                  { provider, model, result: "success" },
                ],
                fallbackUsed: false,
                runner: "embedded",
              },
            };
            candidate.meta.agentMeta!.terminalReceipt = {
              ...receiptFor("run-shared-fallback", provider, model, "producer-model"),
              assistantTranscriptIdempotencyKey: "selected-saved-reply",
            };
          }
          return candidate;
        },
      });
      expect(runRegistry.getAgentRunContext("run-shared-fallback")?.activeModel).toBeUndefined();
      await result.settleSessionOverride();
      await result.settleSessionOverride();
      return { result, candidateCalls, candidateLeases, reconciled };
    };

    const channel = await runMode("channel-delivery");
    const command = await runMode("command-rpc");

    expect(channel.candidateCalls).toEqual(command.candidateCalls);
    expect(channel.result).toMatchObject({ outcome: "completed", ...fallbackRoute });
    expect(channel.result.attempts).toEqual(command.result.attempts);
    expect(channel.result.terminal).toEqual(command.result.terminal);
    expect(channel.result.result.meta.executionTrace).toEqual({
      winnerProvider: fallbackRoute.provider,
      winnerModel: fallbackRoute.model,
      attempts: [
        { ...primaryRoute, result: "candidate_failed", reason: "format" },
        { ...fallbackRoute, ...sameModelRetry },
        { ...fallbackRoute, result: "success" },
      ],
      fallbackUsed: true,
      runner: "embedded",
    });
    const expectedReceipt = {
      requested: primaryRoute,
      effective: { ...fallbackRoute, responseModel: "producer-model" },
      rerouted: true,
    };
    expect(channel.result.result.meta.agentMeta?.terminalReceipt).toMatchObject(expectedReceipt);
    expect(channel.result.terminal.metadata).toMatchObject({
      assistantTranscriptIdempotencyKey: "selected-saved-reply",
      terminalReceipt: { ...expectedReceipt, terminalDisposition: "visible" },
    });
    expect(channel.result.terminal.metadata.terminalReply).toEqual({
      disposition: "visible",
      text: "NO_REPLY",
      modelRouteChange:
        "Model route changed: primary-provider/primary-model → fallback-provider/producer-model.",
    });
    expect(channel.candidateLeases[0]).toBe(channel.candidateLeases[1]);
    expect(channel.reconciled).toEqual(command.reconciled);
    expect(channel.reconciled).toEqual([fallbackRoute]);
  });

  it("routes CLI candidates once and preflights their backend instead of the model harness", async () => {
    state.cliBackends.add("fallback-provider");
    const routes: unknown[] = [];

    await runEntry({
      runId: "cli-host-preflight",
      runCandidate: async (provider, model, options) => {
        routes.push(options.route);
        return makeResult({
          provider,
          model,
          classification: options.isFallbackRetry ? undefined : "empty",
        });
      },
    });

    expect(routes).toEqual([{ kind: "embedded" }, { kind: "cli", backend: "fallback-provider" }]);
    expect(state.selectAgentHarness.mock.calls.map(([call]) => call.provider)).toEqual([
      "primary-provider",
    ]);
  });

  it("registers lazy harness plugins before selecting preflight hosts", async () => {
    const events: string[] = [];
    state.ensureSelectedAgentHarnessPlugin.mockImplementation(async (params: unknown) => {
      events.push(`ensure:${(params as { provider: string }).provider}`);
    });
    state.selectAgentHarness.mockImplementation(({ provider }: { provider: string }) => {
      events.push(`select:${provider}`);
      return {
        id: `${provider}-harness`,
        contextEngineHostCapabilities: [],
      };
    });

    await runEntry({
      runId: "lazy-plugin-preflight",
      harness: {
        ...createDirectHarness(),
        resolveRuntimeOverride: (provider) => `${provider}-harness`,
      },
    });

    expect(events).toEqual([
      "ensure:primary-provider",
      "select:primary-provider",
      "ensure:fallback-provider",
      "select:fallback-provider",
    ]);
  });

  it("leaves maintenance fallback classification to thrown candidate errors", async () => {
    usePrimaryFallback((params) => {
      expect(params.classifyResult).toBeUndefined();
      expect(params.mergeExhaustedResult).toBeUndefined();
    });
    const result = await runEntry({
      runId: "maintenance",
      behavior: { kind: "maintenance" },
      runCandidate: async (provider, model) => makeResult({ provider, model }),
    });

    expect(result.result.payloads).toEqual([{ text: "recovered" }]);
  });

  it("finalizes only the accepted fallback candidate after its attempt releases ownership", async () => {
    const released: string[] = [];
    const releaseAcceptedTerminalWork = vi.fn();
    const onAcceptedTerminal = vi.fn(() => {
      expect(state.finalizedAttempts).toEqual([]);
      return releaseAcceptedTerminalWork;
    });
    await runEntry({
      runId: "settle-winner",
      onAcceptedTerminal,
      runCandidate: async (provider, model, options) => {
        const label = provider === "primary-provider" ? "primary" : "fallback";
        recordTurnAttempt(options.onContextEngineTurnCandidate, label);
        released.push(label);
        return makeResult({
          provider,
          model,
          classification: label === "primary" ? "empty" : undefined,
        });
      },
    });

    expect(released).toEqual(["primary", "fallback"]);
    expect(onAcceptedTerminal).toHaveBeenCalledOnce();
    expect(releaseAcceptedTerminalWork).toHaveBeenCalledOnce();
    expect(state.finalizedAttempts).toEqual(["fallback"]);
  });

  it("does not commit the accepted terminal after abort wins before fallback settlement", async () => {
    const abortController = new AbortController();
    const onAcceptedTerminal = vi.fn();
    usePrimaryFallback(() => abortController.abort("user_abort"));
    await runEntry({
      selection: { cfg: {}, provider: "provider", model: "model" },
      runId: "settle-after-abort",
      behavior: channelDelivery,
      abortSignal: abortController.signal,
      onAcceptedTerminal,
      runCandidate: async (provider, model, options) => {
        recordTurnAttempt(options.onContextEngineTurnCandidate, "candidate");
        return makeResult({ provider, model });
      },
    });

    expect(onAcceptedTerminal).not.toHaveBeenCalled();
    expect(state.finalizedAttempts).toEqual([]);
  });

  it.each(["committed side effect", "continuity failure"])(
    "settles an empty result after %s without reusing a replaced result's classification",
    async (settlement) => {
      const committed = settlement === "committed side effect";
      usePrimaryFallback(async (params, result) => {
        expect(await classify(params, result)).toBe(committed ? undefined : null);
      });
      const run = await runEntry({
        selection: { cfg: {}, provider: "provider", model: "model" },
        runId: "settle-result",
        behavior: { kind: "command-rpc", hasCommittedSideEffect: () => committed },
        runCandidate: async (provider, model, options) => {
          recordTurnAttempt(options.onContextEngineTurnCandidate, "candidate");
          const candidate = makeResult({ provider, model, classification: "empty" });
          expect(options.classifyResult(candidate)).toEqual(
            committed ? undefined : expect.objectContaining({ code: "empty_result" }),
          );
          return committed
            ? candidate
            : {
                ...candidate,
                payloads: [{ text: "continuity failed", isError: true }],
                meta: {
                  ...candidate.meta,
                  replayInvalid: true,
                  error: {
                    kind: "incomplete_turn",
                    message: "continuity failed",
                    fallbackSafe: false,
                  },
                },
              };
        },
      });
      expect(run.terminal.outcome.status).toBe(committed ? "ok" : "error");
      expect(run.result.meta.executionTrace?.winnerProvider).toBe(
        committed ? "provider" : undefined,
      );
      expect(state.finalizedAttempts).toEqual(committed ? ["candidate"] : []);
    },
  );

  it.each([
    ["yielded", "ok", { yielded: true, livenessState: "paused", stopReason: "end_turn" }],
    [
      "timed out",
      "timeout",
      {
        timeoutPhase: "provider",
        stopReason: "timeout",
        modelFallbackStopReason: "agent_run_terminal_timeout",
      },
    ],
    [
      "errored",
      "error",
      {
        error: { kind: "retry_limit", message: "provider failed" },
        stopReason: "error",
        modelFallbackStopReason: "idle_timeout_circuit_breaker",
      },
    ],
  ] as const)("does not finalize a %s candidate", async (_label, status, meta) => {
    usePrimaryFallback(async (params, result) => {
      if ("modelFallbackStopReason" in meta) {
        expect(await classify(params, result)).toEqual({
          stopReason: meta.modelFallbackStopReason,
        });
      }
    });
    const innerFailure = {
      provider: "inner-provider",
      model: "inner-model",
      ...sameModelRetry,
    };
    const result = await runEntry({
      selection: { cfg: {}, provider: "provider", model: "model" },
      runId: "settle-non-terminal",
      behavior: { kind: "command-rpc", hasCommittedSideEffect: () => true },
      runCandidate: async (provider, model, options) => {
        recordTurnAttempt(options.onContextEngineTurnCandidate, "candidate");
        return makeResult({
          provider,
          model,
          meta: {
            ...meta,
            executionTrace: {
              winnerProvider: provider,
              winnerModel: model,
              attempts: [innerFailure, { provider, model, result: "success" }],
              runner: "embedded",
            },
          },
        });
      },
    });

    expect(result.terminal.outcome.status).toBe(status);
    expect(result.result.meta.executionTrace).toMatchObject({
      winnerProvider: status === "ok" ? "provider" : undefined,
      winnerModel: status === "ok" ? "model" : undefined,
      attempts: [
        innerFailure,
        ...(status === "ok" ? [{ provider: "provider", model: "model", result: "success" }] : []),
      ],
    });
    expect(state.finalizedAttempts).toEqual([]);
  });

  it("retains non-visible follow-up results for terminal delivery", async () => {
    usePrimaryFallback(async (params, result) => {
      expect(await classify(params, result, 1)).toMatchObject({
        code: "empty_result",
        preserveResultOnExhaustion: true,
        preserveResultPriority: -1,
      });
    }, "exhausted");
    const result = await runEntry({
      runId: "followup",
      behavior: { kind: "followup-delivery" },
      runCandidate: async (provider, model) =>
        makeResult({ provider, model, classification: "empty" }),
    });

    expect(result.outcome).toBe("exhausted");
    expect(result.result.payloads).toEqual([]);
  });

  it("honors configured endpoint equivalence when publishing a receipt", async () => {
    const row = { ...makeModel("team/chat"), responseModelEquivalent: true };
    const cfg: OpenClawConfig = {
      models: { providers: { broker: { baseUrl: "https://broker.example/v1", models: [row] } } },
    };
    const result = await runReceipt(
      "declared-endpoint",
      { cfg, provider: "broker", model: row.id },
      row.id,
      "upstream-model",
    );
    expect(result.terminal.metadata.terminalReceipt).toMatchObject({
      effective: { provider: "broker", model: row.id, responseModel: "upstream-model" },
      rerouted: false,
    });
    expect(result.terminal.metadata.terminalReply).toEqual({
      disposition: "visible",
      text: "done",
    });
  });

  const selected = "openai/gpt-5.6-sol";
  it.each([
    [selected, "gpt-5.6-sol", false],
    [selected, "gpt-5.6-luna", true],
    [selected, "anthropic/gpt-5.6-sol", true],
    ["openai/gpt-5.6-luna", "gpt-5.6-luna", true],
  ] as const)("classifies router receipt %s → %s", async (model, responseModel, rerouted) => {
    const route = { provider: "clawrouter", model: selected };
    const result = await runReceipt("router-receipt", { cfg: {}, ...route }, model, responseModel);
    expect(result.terminal.metadata.terminalReceipt).toMatchObject({
      requested: route,
      effective: { provider: route.provider, model, responseModel },
      rerouted,
    });
  });

  it("records a silent CLI delivery using the entry's session identity", async () => {
    const runId = "terminal-cli-delivery";
    usePrimaryFallback();
    const result = await runEntry({
      selection: { cfg: {}, provider: "provider", model: "model" },
      runId,
      runCandidate: async (provider, model) => {
        const candidate = makeResult({
          provider,
          model,
          meta: { finalAssistantRawText: "NO_REPLY", terminalReply: { disposition: "silent" } },
        });
        candidate.sourceReplyDelivered = true;
        candidate.meta.agentMeta!.sessionId = "native-cli-session";
        return candidate;
      },
    });

    expect(result.terminal.metadata.terminalReply).toEqual({ disposition: "silent" });
    expect(result.terminal.metadata.terminalReceipt).toMatchObject({
      runId,
      terminalDisposition: "not-visible",
      sourceReplyDelivered: true,
      sessionId: "session-1",
      requested: { provider: "provider", model: "model" },
      successfulToolNames: ["message"],
    });
  });
});

describe("fallback usage accounting", () => {
  it.each([
    {
      name: "started missing report",
      primaryCli: false,
      fallbackCli: false,
      started: true,
      primary: undefined,
      expected: undefined,
    },
    {
      name: "explicit preflight",
      primaryCli: false,
      fallbackCli: false,
      started: false,
      primary: undefined,
      expected: 12,
    },
    {
      name: "CLI missing aggregate despite context",
      primaryCli: true,
      fallbackCli: false,
      started: true,
      primary: undefined,
      expected: undefined,
    },
    {
      name: "CLI then built-in",
      primaryCli: true,
      fallbackCli: false,
      started: true,
      primary: { input: 90, output: 10, total: 100 },
      expected: 112,
    },
    {
      name: "built-in then CLI",
      primaryCli: false,
      fallbackCli: true,
      started: true,
      primary: { input: 90, output: 10, total: 100 },
      expected: 112,
    },
    {
      name: "unmarked zero is not a measurement",
      primaryCli: false,
      fallbackCli: false,
      started: true,
      primary: { input: 0, output: 0, total: 0 },
      expected: undefined,
    },
    {
      name: "empty report is not a measurement",
      primaryCli: false,
      fallbackCli: false,
      started: true,
      primary: {},
      expected: undefined,
    },
    {
      name: "measured zero",
      primaryCli: false,
      fallbackCli: false,
      started: true,
      primary: { input: 0, output: 0, total: 0, usageReport: { state: "available" } },
      expected: 12,
    },
  ] as const)("preserves complete candidate accounting for $name", async (sample) => {
    if (sample.primaryCli) {
      state.cliBackends.add(primaryRoute.provider);
    }
    if (sample.fallbackCli) {
      state.cliBackends.add(fallbackRoute.provider);
    }
    const entry = await runEntry({
      harness: createDirectHarness(undefined, "openclaw"),
      runCandidate: async (provider, model, options) => {
        const selected = options.isFallbackRetry
          ? { input: 10, output: 2, total: 12 }
          : sample.primary;
        const cli = state.cliBackends.has(provider);
        const candidate = makeResult({
          provider,
          model,
          classification: options.isFallbackRetry ? undefined : "empty",
        });
        candidate.meta.providerStarted = options.isFallbackRetry ? true : sample.started;
        candidate.meta.agentMeta = {
          ...candidate.meta.agentMeta!,
          usage: cli ? { input: 3, output: 1, total: 4 } : selected,
          ...(cli ? { diagnosticUsage: selected } : {}),
          lastCallUsage: { input: 3, output: 1, total: 4 },
        };
        return candidate;
      },
    });
    const meta = entry.result.meta.agentMeta!;
    expect(entry.goalTokens).toBe(sample.expected);
    expect(entry.goalUsageUnavailable).toBe(sample.expected === undefined ? true : undefined);
    expect(JSON.stringify(entry.result)).not.toMatch(/goalTokens|goalUsageUnavailable/);
    const primaryTotal =
      sample.primary && "total" in sample.primary ? (sample.primary.total ?? 0) : 0;
    expect(meta.usage?.total).toBe(
      (sample.primaryCli ? 4 : primaryTotal) + (sample.fallbackCli ? 4 : 12),
    );
    expect(meta.diagnosticUsage?.total).toBe(
      (sample.primaryCli && !sample.primary ? 4 : primaryTotal) + 12,
    );
    expect(meta.lastCallUsage).toEqual({ input: 3, output: 1, total: 4 });
  });

  it.each(["openclaw", "codex"])(
    "keeps earlier eligible work when the %s winner is preflight",
    async (winner) => {
      state.cliBackends.add(primaryRoute.provider);
      const entry = await runEntry({
        harness: createDirectHarness(undefined, winner),
        runCandidate: async (provider, model, { isFallbackRetry }) => {
          const candidate = makeResult({
            provider,
            model,
            classification: isFallbackRetry ? undefined : "empty",
          });
          candidate.meta.providerStarted = !isFallbackRetry;
          candidate.meta.agentMeta!.usage = isFallbackRetry ? undefined : { total: 4 };
          candidate.meta.agentMeta!.diagnosticUsage = isFallbackRetry ? undefined : { total: 90 };
          return candidate;
        },
      });
      expect(entry.goalTokens).toBe(90);
      expect(entry.goalUsageUnavailable).toBeUndefined();
      expect(entry.result.meta.agentMeta?.usage?.total).toBe(4);
      expect(entry.result.meta.agentMeta?.diagnosticUsage?.total).toBe(90);
    },
  );

  it("does not meter an unsupported primary before a measured-zero CLI winner", async () => {
    state.cliBackends.add(fallbackRoute.provider);
    const entry = await runEntry({
      harness: createDirectHarness(undefined, "codex"),
      runCandidate: async (provider, model, { isFallbackRetry }) => {
        const result = makeResult({
          provider,
          model,
          classification: isFallbackRetry ? undefined : "empty",
        });
        result.meta.agentMeta!.usage = { total: 90 };
        result.meta.agentMeta!.diagnosticUsage = isFallbackRetry
          ? { total: 0, usageReport: { state: "available" } }
          : undefined;
        return result;
      },
    });
    expect(entry.goalTokens).toBe(0);
    expect(entry.goalUsageUnavailable).toBeUndefined();
    expect(entry.result.meta.agentMeta?.usage?.total).toBe(180);
  });

  it.each([false, true])(
    "distinguishes a failed result without a start verdict from concrete metered work (%s)",
    async (started) => {
      usePrimaryFallback(undefined, "exhausted");
      const entry = await runEntry({
        harness: createDirectHarness(undefined, "openclaw"),
        runCandidate: async (provider, model, options) => {
          if (started) {
            options.observeMeteredPhase?.("model_call_started");
          }
          return makeResult({
            provider,
            model,
            meta: {
              providerStarted: undefined,
              stopReason: "error",
              error: { kind: "role_ordering", message: "Invalid history" },
            },
          });
        },
      });
      expect(entry.goalUsageUnavailable).toBe(started ? true : undefined);
      expect(entry.goalTokens).toBeUndefined();
    },
  );

  async function accounted(primary: NormalizedUsage | Error, fallback: NormalizedUsage) {
    const entry = await runEntry({
      harness: createDirectHarness(undefined, "openclaw"),
      runCandidate: async (provider, model, options) => {
        const usage = options.isFallbackRetry ? fallback : primary;
        if (usage instanceof Error) {
          throw usage;
        }
        const candidate = makeResult({
          provider,
          model,
          classification: options.isFallbackRetry ? undefined : "empty",
        });
        candidate.meta.agentMeta = {
          ...candidate.meta.agentMeta!,
          usage,
          lastCallUsage: options.isFallbackRetry
            ? { input: 20, output: 2 }
            : { input: 90, output: 2 },
        };
        return candidate;
      },
    });
    return { ...entry, meta: entry.result.meta.agentMeta! };
  }
  async function costs(meta: Partial<EmbeddedAgentMeta>) {
    const turnUsd = await estimateAggregateUsageCostAsync({
      usage: meta.usage,
      prepareCost: () =>
        resolveModelCostConfig({
          config: {},
          agentDir: "/nonexistent-fallback-accounting",
          provider: meta.provider,
          model: meta.model,
        }),
    });
    const reply = buildReplyUsageState({
      ...meta,
      config: {},
      turnUsd,
      agentId: "main",
      sessionId: "session-1",
      winnerProvider: meta.provider,
      winnerModel: meta.model,
    });
    const session = prepareSessionUsageUpdate({
      ...meta,
      estimatedCostUsd: turnUsd,
      providerUsed: meta.provider,
      modelUsed: meta.model,
    });
    return { reply, session };
  }
  it.each([
    [
      "provider-billed zero",
      { total: 0, totalOrigin: "provider-billed" as const },
      { total: 0, totalOrigin: "provider-billed" as const },
      0,
    ],
    ["unknown price before known price", { total: 0 }, { total: 0.7 }, undefined],
  ] as const)(
    "retains discarded work and %s across reply and session accounting",
    async (_name, primary, fallback, expected) => {
      const { meta } = await accounted(
        { input: 100, output: 10, cost: primary },
        { input: 200, output: 20, cost: fallback },
      );
      expect(meta).toMatchObject({
        usage: { input: 300, output: 30, total: 330 },
        ...fallbackRoute,
        lastCallUsage: { input: 20, output: 2 },
      });
      const { reply, session } = await costs(
        expected === undefined ? { ...meta, lastCallUsage: undefined } : meta,
      );
      expect(reply.usage).toMatchObject({ input: 300, output: 30 });
      expect(reply.contextUsedTokens).toBe(expected === undefined ? undefined : 20);
      expect([reply.turnUsd, session?.estimatedCostUsd]).toEqual([expected, expected]);
    },
  );
  it.each([
    {
      name: "billed cost",
      primary: { cost: { total: 0.4, totalOrigin: "provider-billed" as const } },
      expected: 0.65,
    },
    {
      name: "billed zero",
      primary: { cost: { total: 0, totalOrigin: "provider-billed" as const } },
      expected: 0.25,
    },
    {
      name: "explicitly incomplete cost",
      primary: {
        cost: { total: 0.4, totalOrigin: "provider-billed" as const },
        costStatus: "unavailable" as const,
      },
      expected: undefined,
    },
    { name: "unknown price", primary: {}, expected: undefined },
  ])(
    "retains $name independently of unknown fallback token counts",
    async ({ primary, expected }) => {
      const { meta, goalUsageUnavailable } = await accounted(primary, {
        input: 7,
        cost: { total: 0.25, totalOrigin: "provider-billed" },
      });
      expect(goalUsageUnavailable).toBe(true);
      expect(meta.usage?.total).toBe(7);
      expect(meta.costUsd).toEqual(
        expected === undefined ? undefined : expect.closeTo(expected, 10),
      );
      const usage = createUsageAccumulator();
      const diagnosticUsage = createUsageAccumulator();
      await mergeCompletedAgentUsage({ usage, diagnosticUsage, agentMetas: [meta], config: {} });
      const nested = { ...meta, ...buildCompletedAgentUsageMeta(usage, diagnosticUsage) };
      expect(nested.usage?.total).toBe(7);
      expect(nested.costUsd).toEqual(
        expected === undefined ? undefined : expect.closeTo(expected, 10),
      );
      const { reply, session } = await costs(nested);
      for (const cost of [reply.turnUsd, session?.estimatedCostUsd]) {
        expect(cost).toEqual(expected === undefined ? undefined : expect.closeTo(expected, 10));
      }
    },
  );

  it("does not publish an incomplete raw subtotal as the completed run cost", () => {
    const usage = createUsageAccumulator();
    mergeUsageIntoAccumulator(usage, { input: 100, cost: { total: 0 }, costStatus: "complete" });
    mergeUsageIntoAccumulator(usage, { input: 50, cost: { total: 0 } });
    const meta = buildCompletedAgentUsageMeta(usage, usage);
    expect(meta.usage?.cost).toEqual({ total: 0 });
    expect(meta.usage?.costStatus).toBe("unavailable");
    expect(meta.costUsd).toBeUndefined();
  });

  it.each([
    { recorded: 0, missingTokens: false },
    { recorded: 0.4, missingTokens: false },
    { recorded: 0, missingTokens: true },
    { recorded: 0.4, missingTokens: true },
  ])(
    "retains the raw subtotal through actual completed pricing: %j",
    async ({ recorded, missingTokens }) => {
      const attempt = createUsageAccumulator();
      mergeUsageIntoAccumulator(attempt, {
        input: 100,
        cost: { total: recorded, totalOrigin: "provider-billed" },
      });
      mergeUsageIntoAccumulator(attempt, { input: 50, cost: { total: 0 } });
      let meta = { ...primaryRoute, ...buildCompletedAgentUsageMeta(attempt, attempt) };
      if (missingTokens) {
        const partial = { ...meta.usage, usageReport: { state: "unavailable" as const } };
        meta = { ...meta, usage: partial, diagnosticUsage: partial };
      }
      for (let round = 0; round < 3; round++) {
        expect(meta.usage?.cost?.total).toEqual(expect.closeTo(recorded, 10));
        expect(meta.usage?.costStatus).toBe("unavailable");
        expect(meta.costUsd).toBeUndefined();
        expect(resolveSettledSessionGoalTokens(meta.usage)).toBe(missingTokens ? undefined : 150);
        const usage = createUsageAccumulator();
        const diagnosticUsage = createUsageAccumulator();
        await mergeCompletedAgentUsage({ usage, diagnosticUsage, agentMetas: [meta], config: {} });
        meta = { ...primaryRoute, ...buildCompletedAgentUsageMeta(usage, diagnosticUsage) };
      }
      const usage = createUsageAccumulator();
      const diagnosticUsage = createUsageAccumulator();
      await mergeCompletedAgentUsage({
        usage,
        diagnosticUsage,
        agentMetas: [
          meta,
          {
            ...fallbackRoute,
            usage: { input: 7, cost: { total: 0.25 }, costStatus: "complete" },
          },
        ],
        config: {},
      });
      meta = { ...primaryRoute, ...buildCompletedAgentUsageMeta(usage, diagnosticUsage) };
      expect(meta.usage?.cost?.total).toEqual(expect.closeTo(recorded + 0.25, 10));
      expect(meta.costUsd).toBeUndefined();
      expect(resolveSettledSessionGoalTokens(meta.usage)).toBe(missingTokens ? undefined : 157);
    },
  );

  it.each([
    {
      name: "unavailable tokens and missing price",
      report: { usageReport: { state: "unavailable" } },
      subtotal: undefined,
    },
    {
      name: "unpriced placeholder zero",
      report: { input: 1, cost: { total: 0 } },
      subtotal: undefined,
    },
    {
      name: "explicitly unavailable cost",
      report: { input: 1, cost: { total: 0, status: "unavailable" } },
      subtotal: undefined,
    },
    {
      name: "recorded partial zero",
      report: { input: 1, cost: { total: 0, status: "partial" } },
      subtotal: 0,
    },
  ] as const)(
    "preserves the completed price distinction for $name",
    async ({ report, subtotal }) => {
      const usage = createUsageAccumulator();
      const diagnosticUsage = createUsageAccumulator();
      await mergeCompletedAgentUsage({
        usage,
        diagnosticUsage,
        agentMetas: [{ ...primaryRoute, usage: report }],
        config: {},
      });
      const completed = buildCompletedAgentUsageMeta(usage, diagnosticUsage);
      expect(completed.diagnosticUsage?.costStatus).toBe("unavailable");
      expect(completed.diagnosticUsage?.cost?.total).toBe(subtotal);
      expect(completed.costUsd).toBeUndefined();
    },
  );

  it("keeps a total-only placeholder out of complete fallback pricing", async () => {
    const { meta } = await accounted(
      { total: 12, cost: { total: 0 } },
      { input: 7, cost: { total: 0.25, totalOrigin: "provider-billed" } },
    );
    expect(meta.usage?.total).toBe(19);
    expect(meta.costUsd).toBeUndefined();
    expect(meta.usage?.costStatus).toBe("unavailable");
  });

  it.each(["unavailable", "partial"] as const)(
    "preserves a raw %s zero through completed pricing",
    async (status) => {
      const inner = createUsageAccumulator();
      mergeUsageIntoAccumulator(inner, {
        input: 1,
        cost: { total: 0, status },
        costStatus: "unavailable",
      });
      const normalized = buildCompletedAgentUsageMeta(inner, inner).usage;
      const usage = createUsageAccumulator();
      const diagnosticUsage = createUsageAccumulator();
      await mergeCompletedAgentUsage({
        usage,
        diagnosticUsage,
        agentMetas: [{ ...primaryRoute, usage: normalized }],
        config: {},
      });
      const completed = buildCompletedAgentUsageMeta(usage, diagnosticUsage);
      expect(completed.costUsd).toBeUndefined();
      expect(completed.diagnosticUsage?.costStatus).toBe("unavailable");
      expect(completed.diagnosticUsage?.cost?.total).toBe(status === "partial" ? 0 : undefined);
    },
  );

  it("does not invent usage for an attempt that throws before returning", async () => {
    state.runWithModelFallback.mockImplementationOnce(async (params) => {
      await expect(
        params.run(params.provider, params.model, initialAttemptOptions(params)),
      ).rejects.toThrow("before result");
      const { provider, model } = fallbackRoute;
      const result = await params.run(provider, model, fallbackAttemptOptions(params, "unknown"));
      return { outcome: "completed", result, provider, model, attempts: [] };
    });
    expect(
      (await accounted(new Error("before result"), { input: 7, cost: { total: 0.25 } })).meta.usage,
    ).toEqual({ input: 7, cost: { total: 0.25 } });
  });
});

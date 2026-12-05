import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import {
  loadTranscriptEvents,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import { useTempSessionsFixture } from "../../config/sessions/test-helpers.js";
import * as transcript from "../../config/sessions/transcript.js";
import type { InternalSessionEntry } from "../../config/sessions/types.js";
import {
  getGlobalHookRunner,
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../../plugins/hook-runner-global.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import { readModelFallbackNotice } from "../../shared/model-fallback-notice.js";
import { prepareSystemAgentRunAdmission } from "../admitted-run-context.js";
import { decideContextPressure, declineBoundaryMaintenance } from "../context-pressure.js";
import { FailoverError } from "../failover-error.js";
import { reportModelFallbackAttempt } from "../model-fallback-attempt-observer.js";
import type { ModelFallbackStepFields } from "../model-fallback-observation.js";
import { resetStickyRateLimitFallbacksForTest } from "../model-fallback-sticky.test-support.js";
import { runEmbeddedAgentEntry } from "./run-entry.js";
import { createDirectHarness, makeResult } from "./run-entry.test-support.js";
import { resolveHookModelSelection } from "./run/setup.js";

// Provider I/O and plugin preparation are fixtures; fallback decisions and durable writes are real.
// mock-isolation: Candidate outcomes are explicit; exclude ambient credential-store discovery.
vi.mock("../auth-profiles/source-check.js", () => ({
  hasAnyAuthProfileStoreSourceAsync: () => false,
}));
// mock-isolation: The direct harness fixture must not load or activate the global plugin registry.
vi.mock("../harness/runtime-plugin.js", () => ({
  ensureSelectedAgentHarnessPlugin: async () => undefined,
}));
// mock-isolation: Fix direct-harness metadata while the real fallback loop and write owners run.
vi.mock("../harness/selection.js", () => ({
  selectAgentHarness: () => ({ id: "openclaw", contextEngineHostCapabilities: [] }),
}));

describe("run entry durable fallback notices", () => {
  const primary = "openai/gpt-4.1-mini";
  const backup = "anthropic/claude-haiku-3-5";
  const files = useTempSessionsFixture("fallback-transcript-");
  afterEach(() => {
    // These cases share one session id and deliberately leave rate-limit stickiness behind.
    resetStickyRateLimitFallbacksForTest();
    clearRuntimeConfigSnapshot();
    resetGlobalHookRunner();
    vi.restoreAllMocks();
  });

  async function fixture(
    options: {
      onStep?: (step: ModelFallbackStepFields) => void | Promise<void>;
      missingSession?: boolean;
      maintenance?: boolean;
      omitSessionKey?: boolean;
      abortSignal?: AbortSignal;
      unadmittedPrimary?: boolean;
      onCandidate?: (provider: string, runId: string) => void;
      hookFallbackModel?: string;
    } = {},
  ) {
    const identity = {
      agentId: "main",
      sessionKey: "agent:main:fallback-notice",
      sessionId: "fallback-notice-session",
      runId: "fallback-notice-run",
    };
    const scope = { ...identity, storePath: files.storePath() };
    const entry: InternalSessionEntry = {
      sessionId: identity.sessionId,
      lifecycleRevision: "original-revision",
      activeWriterRunId: identity.runId,
      updatedAt: 1,
    };
    if (!options.missingSession) {
      await replaceSessionEntry(scope, entry);
    }
    const cfg = { session: { store: files.storePath() } };
    setRuntimeConfigSnapshot(cfg);
    const admission = prepareSystemAgentRunAdmission(
      cfg,
      identity.runId,
      identity.agentId,
      "fallback-notice-test",
    );
    const candidates: string[] = [];
    const steps: ModelFallbackStepFields[] = [];
    const prompt = "Synthetic fallback test";
    if (options.hookFallbackModel) {
      const registry = createEmptyPluginRegistry();
      const fallbackModel = options.hookFallbackModel;
      registry.typedHooks.push({
        pluginId: "fallback-routing-fixture",
        hookName: "before_model_resolve",
        source: "test",
        handler: (_event, context) => ({
          providerOverride: "fixture",
          modelOverride: context.modelId === "gpt-4.1-mini" ? "routed" : fallbackModel,
        }),
      });
      initializeGlobalHookRunner(registry);
    }
    const run = () =>
      runEmbeddedAgentEntry({
        ...(options.hookFallbackModel ? { modelResolve: { prompt } } : {}),
        selection: {
          cfg,
          provider: "openai",
          model: "gpt-4.1-mini",
          fallbacksOverride: ["anthropic/claude-haiku-3-5"],
        },
        identity: {
          ...identity,
          sessionLifecycleRevision: entry.lifecycleRevision ?? null,
          ...(options.omitSessionKey ? { sessionKey: undefined } : {}),
        },
        preparedRunAdmission: admission,
        harness: {
          ...createDirectHarness(),
          workspaceDir: files.sessionsDir(),
          sessionKey: "agent:main:policy-only",
        },
        behavior: options.maintenance
          ? { kind: "maintenance" as const }
          : { kind: "command-rpc" as const, hasCommittedSideEffect: () => false },
        sessionOverride: { kind: "preserve" },
        abortSignal: options.abortSignal,
        onFallbackStep: async (step) => {
          steps.push(step);
          await options.onStep?.(step);
        },
        runCandidate: async (provider, model, candidateOptions) => {
          if (!options.unadmittedPrimary || provider !== "openai") {
            await admission.admit("embedded");
          }
          if (options.hookFallbackModel) {
            const actual =
              candidateOptions.resolvedModelSelection ??
              (await resolveHookModelSelection({
                prompt,
                provider,
                modelId: model,
                hookRunner: getGlobalHookRunner(),
                hookContext: { ...identity, modelId: model },
                runAuthority: { preparedRunAdmission: admission },
              }));
            const attempted = { provider: actual.provider, model: actual.modelId };
            candidates.push(`${attempted.provider}/${attempted.model}`);
            reportModelFallbackAttempt(identity.runId, attempted);
            throw new FailoverError("Fixture route was not found", {
              ...attempted,
              reason: "model_not_found",
            });
          }
          candidates.push(`${provider}/${model}`);
          options.onCandidate?.(provider, identity.runId);
          if (provider === "openai") {
            throw new FailoverError("private provider error: synthetic-secret", {
              provider,
              model,
              reason: "rate_limit",
            });
          }
          return makeResult({ provider, model });
        },
      });
    return { scope, entry, candidates, steps, run, [Symbol.dispose]: () => admission.close() };
  }

  it.each(["routed", "routed-backup"])(
    "reports actual failed attempts when the hook redirects the backup to %s",
    async (hookFallbackModel) => {
      const fromModel = "fixture/routed";
      const toModel = `fixture/${hookFallbackModel}`;
      using f = await fixture({ hookFallbackModel });
      await expect(f.run()).rejects.toThrow();
      expect(f.candidates).toEqual([fromModel, toModel]);
      expect.soft(f.steps.map((step) => step.fallbackStepFromModel)).toEqual([fromModel, toModel]);
      const events = await loadTranscriptEvents(f.scope);
      const notices = events
        .map((event) => readModelFallbackNotice(asOptionalRecord(event)?.message))
        .filter(Boolean);
      expect(notices).toEqual(
        fromModel === toModel
          ? []
          : [
              {
                kind: "model-fallback",
                runId: f.scope.runId,
                fromModel,
                toModel,
                reason: "model_not_found",
              },
            ],
      );
    },
  );

  it("persists a real transition once, preserving callbacks and source-session binding", async () => {
    using f = await fixture();
    const result = await f.run();
    expect(result.provider).toBe("anthropic");
    expect(result.result.meta.modelFallbackTranscriptToModel).toBe(backup);
    // Stickiness skips the second transition; this test covers de-duplication across repeated transitions.
    resetStickyRateLimitFallbacksForTest();
    expect((await f.run()).provider).toBe("anthropic");
    expect(f.steps.map((step) => step.fallbackStepFinalOutcome)).toEqual([
      "next_fallback",
      "succeeded",
      "next_fallback",
      "succeeded",
    ]);
    await f.run();
    expect(f.candidates).toEqual([primary, backup, primary, backup, backup]);
    const events = await loadTranscriptEvents(f.scope);
    const notices = events
      .map((event) => readModelFallbackNotice(asOptionalRecord(event)?.message))
      .filter(Boolean);
    expect(notices).toEqual([
      {
        kind: "model-fallback",
        runId: f.scope.runId,
        fromModel: primary,
        toModel: backup,
        reason: "rate_limit",
      },
    ]);
    expect(JSON.stringify(events)).not.toContain("synthetic-secret");
    expect(JSON.stringify(events)).not.toContain("policy-only");
    expect(events.filter((event) => asOptionalRecord(event)?.type === "message")).toHaveLength(1);
  });

  it("keeps a declined maintenance decision through the fallback chain and clears it with the turn", async () => {
    const maintenance = (runId: string) =>
      decideContextPressure({
        estimatedPromptTokens: 50_000,
        windowTokens: 65_536,
        maintenanceDue: true,
        boundarySafe: true,
        runId,
      });
    const observed: Array<[string, ReturnType<typeof maintenance>]> = [];
    using f = await fixture({
      onCandidate: (provider, runId) => {
        observed.push([provider, maintenance(runId)]);
        if (provider === "openai") {
          // The primary candidate found nothing to compact and sent its request anyway.
          declineBoundaryMaintenance(runId);
        }
      },
    });
    const result = await f.run();
    expect(result.provider).toBe("anthropic");
    expect(observed).toEqual([
      ["openai", "maintenance"],
      ["anthropic", undefined],
    ]);
    expect(maintenance(f.scope.runId)).toBe("maintenance");
  });

  it("keeps the fallback usable when notice storage and an observer fail", async () => {
    using f = await fixture({
      onStep: () => {
        throw new Error("observer failed");
      },
    });
    const append = vi
      .spyOn(transcript, "appendAssistantMessageToSessionTranscript")
      .mockRejectedValue(new Error("synthetic storage failure"));
    const result = await f.run();
    expect(result.provider).toBe("anthropic");
    expect(result.result.meta.modelFallbackTranscriptToModel).toBeUndefined();
    expect(append).toHaveBeenCalledTimes(2);
    expect(f.candidates).toEqual([primary, backup]);
  });

  it("records a skipped transition only after the backup admits its run", async () => {
    using f = await fixture({ unadmittedPrimary: true });
    const result = await f.run();
    expect(result.result.meta.modelFallbackTranscriptToModel).toBe("anthropic/claude-haiku-3-5");
    const notices = (await loadTranscriptEvents(f.scope))
      .map((event) => readModelFallbackNotice(asOptionalRecord(event)?.message))
      .filter(Boolean);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({
      fromModel: "openai/gpt-4.1-mini",
      toModel: "anthropic/claude-haiku-3-5",
    });
  });

  const replacements = [
    { sessionId: "replacement-session" },
    { activeWriterRunId: "replacement-run" },
    { lifecycleRevision: "replacement-revision" },
  ];
  it.each(replacements)("refuses a notice after %j", async (replacement) => {
    using f = await fixture({
      onStep: async (step) => {
        if (step.fallbackStepFinalOutcome === "next_fallback") {
          await replaceSessionEntry(f.scope, { ...f.entry, ...replacement });
        }
      },
    });
    await f.run();
    expect(await loadTranscriptEvents(f.scope)).toEqual([]);
    expect(await loadTranscriptEvents({ ...f.scope, sessionId: "replacement-session" })).toEqual(
      [],
    );
  });

  it.each(["observer", "commit"] as const)(
    "rechecks cancellation at the %s boundary",
    async (boundary) => {
      const controller = new AbortController();
      const message =
        boundary === "observer" ? "cancelled fallback" : "cancelled before notice commit";
      const abort = () => controller.abort(new Error(message));
      using f = await fixture({
        abortSignal: controller.signal,
        onStep: (step) => {
          if (boundary === "observer" && step.fallbackStepFinalOutcome === "next_fallback") {
            abort();
          }
        },
      });
      if (boundary === "commit") {
        const append = transcript.appendAssistantMessageToSessionTranscript;
        vi.spyOn(transcript, "appendAssistantMessageToSessionTranscript").mockImplementationOnce(
          async (params) => {
            abort();
            return append(params);
          },
        );
      }
      await expect(f.run()).rejects.toThrow(message);
      expect(await loadTranscriptEvents(f.scope)).toEqual([]);
      expect(f.candidates).toEqual([primary]);
    },
  );

  it.each(["maintenance", "missingSession", "omitSessionKey"] as const)(
    "skips durable notices for %s contexts",
    async (skip) => {
      using f = await fixture({ [skip]: true });
      expect((await f.run()).provider).toBe("anthropic");
      if (skip === "maintenance") {
        await f.run();
        expect(f.candidates).toEqual([primary, backup, primary, backup]);
      }
      expect(await loadTranscriptEvents(f.scope)).toEqual([]);
    },
  );
});

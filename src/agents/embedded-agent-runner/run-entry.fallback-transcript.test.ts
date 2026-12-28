import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setBlockReplyDelivery } from "../../auto-reply/reply/block-reply-delivery.js";
import {
  createBlockReplyPipeline,
  settleBlockReplyPipeline,
  type BlockReplyPipeline,
} from "../../auto-reply/reply/block-reply-pipeline.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import {
  loadSessionEntry,
  loadTranscriptEvents,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import { useTempSessionsFixture } from "../../config/sessions/test-helpers.js";
import * as transcript from "../../config/sessions/transcript.js";
import type { InternalSessionEntry } from "../../config/sessions/types.js";
import { getAgentRunContext } from "../../infra/agent-run-registry.js";
import { ACCESS_PROGRAM_FALLBACK_CUSTOM_TYPE } from "../../shared/access-program-notice.js";
import { readModelFallbackNotice } from "../../shared/model-fallback-notice.js";
import { prepareSystemAgentRunAdmission } from "../admitted-run-context.js";
import { FailoverError } from "../failover-error.js";
import type { ModelFallbackStepFields } from "../model-fallback-observation.js";
import { resetStickySessionFallbacksForTest } from "../model-fallback-sticky.test-support.js";
import { observeReplyDelivery } from "../reply-completion.js";
import { runEmbeddedAgentEntry } from "./run-entry.js";
import { createDirectHarness, makeResult } from "./run-entry.test-support.js";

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
  const last = "google/gemini-2.5-flash";
  const files = useTempSessionsFixture("fallback-transcript-");
  afterEach(() => {
    resetStickySessionFallbacksForTest();
    clearRuntimeConfigSnapshot();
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
      entry?: Partial<InternalSessionEntry>;
      primaryReply?: boolean;
      repeatedRoute?: boolean;
      accessFallback?: boolean;
      cyberReturn?: boolean;
      thirdCandidate?: boolean;
      final?:
        | "silent"
        | "message"
        | "pending"
        | "no_change"
        | "block"
        | "background"
        | "observer-error";
      pipeline?: BlockReplyPipeline;
      elevatedAccess?: "daybreak_blue" | "daybreak_red";
      ultrafastFallback?: { current?: "fast" | "standard" };
      sessionKey?: string;
      privateCompletion?: true;
      onCandidate?: (provider: string, runId: string) => void;
    } = {},
  ) {
    const identity = {
      agentId: "main",
      sessionKey: options.sessionKey ?? "agent:main:fallback-notice",
      sessionId: "fallback-notice-session",
      runId: "fallback-notice-run",
    };
    const scope = { ...identity, storePath: files.storePath() };
    const entry: InternalSessionEntry = {
      sessionId: identity.sessionId,
      lifecycleRevision: "original-revision",
      activeWriterRunId: identity.runId,
      updatedAt: 1,
      ...options.entry,
    };
    if (!options.missingSession) {
      await replaceSessionEntry(scope, entry);
    }
    const cfg = {
      session: { store: files.storePath() },
      ...(options.cyberReturn
        ? { agents: { defaults: { embeddedAgent: { cyberFailover: { mode: "auto" as const } } } } }
        : {}),
    };
    setRuntimeConfigSnapshot(cfg);
    const admission = prepareSystemAgentRunAdmission(
      cfg,
      identity.runId,
      identity.agentId,
      "fallback-notice-test",
    );
    const candidates: string[] = [];
    const steps: ModelFallbackStepFields[] = [];
    const run = () =>
      runEmbeddedAgentEntry({
        selection: {
          cfg,
          provider: "openai",
          model: "gpt-4.1-mini",
          sessionEntry: loadSessionEntry(scope) ?? entry,
          userLockedAuthProfileId: entry.authProfileOverride,
          fallbacksOverride: options.thirdCandidate ? [backup, last] : [backup],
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
          : options.final === "block" || options.pipeline
            ? {
                kind: "channel-delivery",
                settleBlockReplies: () => settleBlockReplyPipeline(options.pipeline),
                readDeliveryEvidence: () => ({
                  hasDirectlySentBlockReply: options.final === "block" && candidates.length > 1,
                  hasBlockReplyPipelineOutput: Boolean(
                    options.pipeline?.hasBuffered() || options.pipeline?.didStream(),
                  ),
                  hasRetryBlockedDelivery: options.pipeline?.hasRetryBlockedDelivery() === true,
                }),
              }
            : { kind: "command-rpc" as const, hasCommittedSideEffect: () => false },
        sessionOverride:
          options.primaryReply && entry.fallbackNotice
            ? {
                kind: "reconcile-completed",
                reconcile: async (_, restore) => {
                  await restore(entry.fallbackNotice!);
                },
              }
            : { kind: "preserve" },
        abortSignal: options.abortSignal,
        privateCompletion: options.privateCompletion,
        onFallbackStep: async (step) => {
          steps.push(step);
          await options.onStep?.(step);
        },
        runCandidate: async (provider, model, candidateOptions) => {
          if (!options.unadmittedPrimary || provider !== "openai") {
            await admission.admit("embedded");
          }
          candidates.push(`${provider}/${model}`);
          options.onCandidate?.(provider, identity.runId);
          if (options.repeatedRoute) {
            throw new FailoverError("Model not found", {
              provider: "local",
              model: "routed",
              status: 404,
              reason: "model_not_found",
            });
          }
          if (options.thirdCandidate && provider === "anthropic") {
            throw new FailoverError("unavailable", {
              provider,
              model,
              reason: "overloaded",
              status: 503,
            });
          }
          if (
            options.final &&
            (options.cyberReturn
              ? candidateOptions?.cyberAccessProgram === "daybreak_blue"
              : provider !== "openai")
          ) {
            const result = makeResult({ provider, model });
            if (options.final === "no_change") {
              const context = getAgentRunContext(identity.runId)!;
              context.cronRunsByJobId = new Map([
                ["job", { nextCheckEnabled: false, result: { outcome: "no_change" } }],
              ]);
            } else {
              result.payloads = [];
              result.meta.terminalReply = { disposition: "silent" };
              if (options.final === "message") {
                result.messagingToolSentTexts = ["Delivered answer"];
              }
              if (options.final === "pending") {
                result.meta.continuationPending = true;
              }
              if (options.final === "observer-error") {
                result.sourceReplyDeliveryState = await observeReplyDelivery(
                  async () => {
                    throw new Error("unconfirmed send");
                  },
                  0,
                  vi.fn(),
                );
              }
              if (options.final === "background") {
                result.acceptedSessionSpawns = [
                  {
                    runId: "child",
                    childSessionKey: "agent:main:subagent:child",
                    expectsCompletionMessage: false,
                  },
                ];
              }
            }
            return result;
          }
          if (options.cyberReturn) {
            const result = makeResult({ provider, model });
            if (provider === "openai" && candidateOptions?.cyberAccessProgram !== "daybreak_blue") {
              result.payloads = [{ text: "policy refusal", isError: true }];
              result.meta.agentMeta = {
                sessionId: identity.sessionId,
                provider,
                model,
                agentHarnessId: "openclaw",
                providerRefusal: {
                  provider: "openai",
                  category: "cyber",
                  ...(options.elevatedAccess ? { accessProgram: options.elevatedAccess } : {}),
                },
              };
            } else if (provider !== "openai") {
              result.meta.error = {
                kind: "incomplete_turn",
                message: "backup failed",
                fallbackSafe: true,
              };
            }
            return result;
          }
          if (options.accessFallback) {
            return makeResult({
              provider,
              model,
              text: "Completed answer",
              meta: {
                agentMeta: {
                  sessionId: identity.sessionId,
                  provider,
                  model,
                  cyberAccessProgramFallback: { previous: "daybreak_blue", program: "standard" },
                },
              },
            });
          }
          if (options.ultrafastFallback) {
            const ultrafastFallback = options.ultrafastFallback.current;
            return makeResult({
              provider,
              model,
              meta: {
                agentMeta: {
                  sessionId: identity.sessionId,
                  provider,
                  model,
                  ...(ultrafastFallback ? { ultrafastFallback } : {}),
                },
              },
            });
          }
          if (provider === "openai" && !options.primaryReply) {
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

  it("completes repeated turns with one durable System Access notice outside model context", async () => {
    using f = await fixture({ accessFallback: true });
    for (let turn = 0; turn < 2; turn += 1) {
      const result = await f.run();
      expect(result.result.payloads).toEqual([{ text: "Completed answer" }]);
      expect(result.result.meta.aborted).toBe(false);
    }
    const notices = (await loadTranscriptEvents(f.scope)).filter(
      (event) => asOptionalRecord(event)?.customType === ACCESS_PROGRAM_FALLBACK_CUSTOM_TYPE,
    );
    expect(notices).toEqual([
      expect.objectContaining({
        type: "custom_message",
        display: true,
        excludeFromContext: true,
        content: "Access level `blue` not available on this model, falling back to `standard`.",
      }),
    ]);
  });

  it.each([
    { sessionKey: "agent:main:fallback-notice", privateCompletion: undefined },
    { sessionKey: "agent:main:cron:speed-job", privateCompletion: undefined },
    { sessionKey: "agent:main:private-speed-job", privateCompletion: true as const },
  ])(
    "records one visible speed notice per transition in $sessionKey (privateCompletion=$privateCompletion)",
    async ({ sessionKey, privateCompletion }) => {
      const speed: { current?: "fast" | "standard" } = { current: "fast" };
      using f = await fixture({ sessionKey, privateCompletion, ultrafastFallback: speed });
      const notices = [];
      for (const next of ["fast", "fast", "standard", undefined, "fast"] as const) {
        speed.current = next;
        const result = await f.run();
        expect(result.provider).toBe("openai");
        notices.push(result.result.meta.ultrafastFallbackNotice);
      }
      expect(notices).toEqual(["transcript", undefined, "transcript", undefined, "transcript"]);
      const messages = (await loadTranscriptEvents(f.scope))
        .map((event) => asOptionalRecord(event)?.message)
        .filter(Boolean);
      const model = "openai/gpt-4.1-mini";
      expect(messages).toMatchObject(
        [
          `Fast: ${model} does not support Ultrafast.`,
          `Standard: ${model} does not support Ultrafast or Fast.`,
        ].map((text) => ({
          content: [{ text: `Requested speed switched from Ultrafast to ${text}` }],
          openclawDeliveryMirror: { kind: "model-fallback", runId: f.scope.runId, phase: "speed" },
        })),
      );
      expect(readModelFallbackNotice(messages[0])).toBeUndefined();
      // A private completion must not hide the speed notice: the speed owner persists the
      // model/speed pair first, and hiding this notice would suppress the next transition.
      expect(messages.every((message) => asOptionalRecord(message)?.display !== false)).toBe(true);
    },
  );

  it.each([undefined, true] as const)(
    "persists a real transition once (privateCompletion=%s), preserving callbacks and source-session binding",
    async (privateCompletion) => {
      using f = await fixture({ privateCompletion });
      const result = await f.run();
      expect(result.provider).toBe("anthropic");
      expect(result.result.meta.modelFallbackTranscriptToModel).toBe(backup);
      resetStickySessionFallbacksForTest();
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
      const noticeMessages = events
        .map((event) => asOptionalRecord(event)?.message)
        .filter((message) => readModelFallbackNotice(message));
      if (privateCompletion) {
        expect(noticeMessages[0]).toMatchObject({ display: false });
      } else {
        // Ordinary notices must stay user-visible; an empty-object match would not
        // catch a future projection that silently sets display:false here.
        expect(asOptionalRecord(noticeMessages[0])?.display).not.toBe(false);
      }
      const notices = noticeMessages.map((message) => readModelFallbackNotice(message));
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
    },
  );

  async function fallbackNotices(scope: Awaited<ReturnType<typeof fixture>>["scope"]) {
    return (await loadTranscriptEvents(scope))
      .map((event) => readModelFallbackNotice(asOptionalRecord(event)?.message))
      .filter(Boolean);
  }

  it.each([
    { final: "silent", expected: [primary, backup] },
    { final: "silent", thirdCandidate: true, expected: [primary, backup, last] },
    { final: "silent", cyberReturn: true, expected: [primary, backup, primary] },
    { final: "no_change", expected: [primary, backup] },
    { final: "background", expected: [primary, backup] },
    { final: "observer-error", expected: [primary, backup] },
  ] as const)("writes no fallback history for $final after $expected", async (options) => {
    using f = await fixture(options);
    const result = await f.run();
    expect(f.candidates).toEqual(options.expected);
    expect(result.outcome).toBe("completed");
    if (options.final === "observer-error") {
      expect(result.result.sourceReplyDeliveryState).toBe("pending");
    }
    expect(result.result.meta.modelFallbackTranscriptToModel).toBeUndefined();
    expect(await fallbackNotices(f.scope)).toEqual([]);
  });

  it("writes the saved command restoration once on a visible primary reply", async () => {
    using f = await fixture({
      primaryReply: true,
      entry: { fallbackNotice: { kind: "active", selectedModel: primary, activeModel: backup } },
    });
    const result = await f.run();
    await result.settleSessionOverride();
    await result.settleSessionOverride();
    expect(result.result.meta.modelFallbackTranscriptToModel).toBe(primary);
    expect(await fallbackNotices(f.scope)).toMatchObject([
      { phase: "restored", fromModel: backup, toModel: primary },
    ]);
  });

  it("persists the ordered chain when the third candidate answers", async () => {
    using f = await fixture({ thirdCandidate: true });
    await f.run();
    expect(await fallbackNotices(f.scope)).toMatchObject([
      { fromModel: primary, toModel: backup },
      { fromModel: backup, toModel: last },
    ]);
  });

  it.each(["delivered", "failed-before-deliver"] as const)(
    "settles buffered fallback history after a %s send",
    async (outcome) => {
      const onBlockReply = vi.fn(() => setBlockReplyDelivery(Promise.resolve({ outcome })));
      const pipeline = createBlockReplyPipeline({
        onBlockReply,
        timeoutMs: 5000,
        coalescing: { minChars: 100, maxChars: 200, idleMs: 0, joiner: " " },
      });
      using f = await fixture({
        final: "silent",
        pipeline,
        onCandidate: (provider) => {
          if (provider === "anthropic") {
            pipeline.enqueue({ text: "buffered answer" });
            expect(pipeline.hasBuffered()).toBe(true);
          }
        },
      });
      const result = await f.run();
      pipeline.stop();
      expect(onBlockReply).toHaveBeenCalledOnce();
      expect(result.result.meta.modelFallbackTranscriptToModel).toBe(
        outcome === "delivered" ? backup : undefined,
      );
      expect(await fallbackNotices(f.scope)).toMatchObject(
        outcome === "delivered" ? [{ fromModel: primary, toModel: backup }] : [],
      );
    },
  );

  it.each(["message", "pending", "block"] as const)(
    "keeps the switch for a silent final with %s",
    async (final) => {
      using f = await fixture({ final });
      await f.run();
      expect(await fallbackNotices(f.scope)).toMatchObject([
        { fromModel: primary, toModel: backup },
      ]);
    },
  );

  it("records the Access retry's return to the selected model as one restoration", async () => {
    using f = await fixture({ cyberReturn: true });
    const result = await f.run();
    expect(result.provider).toBe("openai");
    expect(f.candidates).toEqual([primary, backup, primary]);
    expect(await fallbackNotices(f.scope)).toEqual([
      expect.objectContaining({ fromModel: primary, toModel: backup }),
      {
        kind: "model-fallback",
        phase: "restored",
        runId: f.scope.runId,
        fromModel: backup,
        toModel: primary,
      },
    ]);
    expect(result.result.meta.modelFallbackTranscriptToModel).toBe(primary);
  });

  it.each(["daybreak_blue", "daybreak_red"] as const)(
    "keeps a %s cyber refusal terminal despite a configured backup",
    async (elevatedAccess) => {
      using f = await fixture({ cyberReturn: true, elevatedAccess });
      const result = await f.run();
      expect(f.candidates).toEqual([primary]);
      expect(result.result.meta.agentMeta?.providerRefusal).toMatchObject({ category: "cyber" });
    },
  );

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
    expect(append).toHaveBeenCalled();
    expect(f.candidates).toEqual([primary, backup]);
  });

  it("explains a retry of the same model without recording a switch to the planned backup", async () => {
    using f = await fixture({ repeatedRoute: true });
    await expect(f.run()).rejects.toThrow();
    const messages = (await loadTranscriptEvents(f.scope))
      .map((event) => asOptionalRecord(event)?.message)
      .filter(Boolean);
    expect(messages).toMatchObject([
      {
        content: [
          {
            text: "This turn was routed back to `local/routed` instead of using the configured backup `anthropic/claude-haiku-3-5`.",
          },
        ],
      },
    ]);
    expect(readModelFallbackNotice(messages[0])).toBeUndefined();
  });

  it("consumes an idle selection before the backup admits its run and records the transition", async () => {
    using f = await fixture({
      unadmittedPrimary: true,
      entry: {
        providerOverride: "openai",
        modelOverride: "gpt-4.1-mini",
        authProfileOverride: "openai:pinned",
        authProfileOverrideSource: "user",
        liveModelSwitchPending: true,
      },
      onCandidate: (provider) => {
        if (provider === "anthropic") {
          expect(loadSessionEntry(f.scope)?.liveModelSwitchPending).toBeUndefined();
        }
      },
    });
    const result = await f.run();
    expect(result.result.meta.modelFallbackTranscriptToModel).toBe("anthropic/claude-haiku-3-5");
    const notices = await fallbackNotices(f.scope);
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
      if (boundary === "observer") {
        await expect(f.run()).rejects.toThrow(message);
      } else {
        expect((await f.run()).terminal.outcome).toMatchObject({
          status: "error",
          stopReason: "aborted",
        });
      }
      expect(await loadTranscriptEvents(f.scope)).toEqual([]);
      expect(f.candidates).toEqual(boundary === "observer" ? [primary] : [primary, backup]);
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

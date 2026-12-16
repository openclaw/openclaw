import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../../test/helpers/promise.js";
import { captureGuardedFetchRequestAuthority } from "../../infra/net/fetch-request-authority.js";
import { withBeforeAgentReplyObserver } from "../../plugins/before-agent-reply.js";
import { readClaimingHookAdmission } from "../../plugins/hook-claim-admission.js";
import type { OpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { makeAttemptResult } from "./run.overflow-compaction.fixture.js";
import {
  mockedGlobalHookRunner as hooks,
  mockedResolveModelAsync,
  mockedRunEmbeddedAttempt,
  createOverflowRunParams,
  useOpenAIPlatformAuthFixture,
} from "./run.overflow-compaction.harness.js";
import {
  createFreshRunIntegrationState,
  loadSharedRunIntegrationHarness,
} from "./run.shared-integration-harness.test-support.js";
import type { CompactionAccountingFact } from "./run/internal-params.js";

let state: OpenClawTestState;
let runEmbeddedAgent: Awaited<ReturnType<typeof loadSharedRunIntegrationHarness>>;

const firstBeforeAgentReplyCall = () =>
  expectDefined(hooks.runBeforeAgentReply.mock.calls[0], "before_agent_reply call");
const handledReply = (text: string) => ({ handled: true, reply: { text } });

async function prepareHookSession(sessionKey: string) {
  const { replaceSessionEntry } = await import("../../config/sessions/session-accessor.js");
  const sessionTarget = {
    agentId: "main",
    sessionId: "hook-admitted-run",
    sessionKey,
    storePath: path.join(state.agentDir(), "openclaw-agent.sqlite"),
    expectedLifecycleRevision: "hook-admitted-revision",
  };
  await replaceSessionEntry(sessionTarget, {
    sessionId: sessionTarget.sessionId,
    lifecycleRevision: sessionTarget.expectedLifecycleRevision,
    updatedAt: 1,
  });
  return {
    ...createOverflowRunParams(state),
    sessionId: sessionTarget.sessionId,
    sessionKey,
    sessionTarget,
    trigger: "cron" as const,
  };
}

describe("runEmbeddedAgent before_agent_reply seam", () => {
  beforeAll(async () => {
    runEmbeddedAgent = await loadSharedRunIntegrationHarness();
  });

  beforeEach(async () => {
    state = await createFreshRunIntegrationState("run.before-agent-reply-cron");
    hooks.hasHooks.mockImplementation((hookName: string) => hookName === "before_agent_reply");
  });

  afterEach(() => {
    hooks.runBeforeModelResolve.mockReset();
    return state?.cleanup();
  });

  it.each([
    ["text-only", "openclaw"],
    ["audio-target", "codex"],
    ["audio-target", "openclaw"],
  ] as const)(
    "checks recorded input against the hook-selected %s route on %s",
    async (model, harness) => {
      useOpenAIPlatformAuthFixture();
      const { createHookRunnerWithRegistry } = await import("../../plugins/hooks.test-fixtures.js");
      const redirect = vi.fn(() => ({ modelOverride: model }));
      const { runner } = createHookRunnerWithRegistry([
        { hookName: "before_model_resolve", handler: redirect },
      ]);
      hooks.hasHooks.mockImplementation((name) => name === "before_model_resolve");
      hooks.runBeforeModelResolve.mockImplementation(runner.runBeforeModelResolve);
      const resolve = expectDefined(
        mockedResolveModelAsync.getMockImplementation(),
        "model resolver",
      );
      mockedResolveModelAsync.mockImplementation(async (...args) => {
        const resolved = await resolve(...args);
        return {
          ...resolved,
          model: {
            ...resolved.model,
            api: "openai-responses",
            params: { dictationAudio: true },
            catalogInput: resolved.model.id === "text-only" ? ["text"] : ["text", "audio"],
          },
        };
      });
      const params = {
        ...createOverflowRunParams(state),
        provider: "openai",
        model: "original",
        agentHarnessId: harness,
        prompt: "Synthetic transcript",
      };
      const take = vi.fn(() => "YQ==");
      mockedRunEmbeddedAttempt.mockResolvedValue(makeAttemptResult());
      const recorded = runEmbeddedAgent({ ...params, dictationRecording: { take } });
      if (model === "audio-target" && harness === "openclaw") {
        await recorded;
        expect(mockedRunEmbeddedAttempt.mock.calls[0]?.[0]).toMatchObject({
          dictationRecording: { take },
        });
      } else {
        await expect(recorded).rejects.toThrow("cannot receive dictation audio");
        expect(redirect).toHaveBeenCalledOnce();
        expect(take).not.toHaveBeenCalled();
        expect(mockedRunEmbeddedAttempt).not.toHaveBeenCalled();
        await runEmbeddedAgent({ ...params, runId: "text-control" });
      }
      expect(mockedRunEmbeddedAttempt).toHaveBeenCalledOnce();
      expect(mockedRunEmbeddedAttempt.mock.calls[0]?.[0]).toMatchObject({
        modelId: model,
        agentHarnessId: harness,
      });
    },
  );

  it("re-arms setup progress when a scheduled hook does not claim", async () => {
    mockedRunEmbeddedAttempt.mockResolvedValueOnce(makeAttemptResult());
    const onExecutionPhase = vi.fn();

    await runEmbeddedAgent({
      ...(await prepareHookSession("agent:main:cron:scheduled")),
      provider: "test-local",
      model: "test-model",
      config: {
        models: {
          providers: {
            "test-local": {
              baseUrl: "http://127.0.0.1:11434/v1",
              api: "openai-completions",
              auth: "none",
              models: [],
            },
          },
        },
      },
      onExecutionPhase,
    });

    expect(firstBeforeAgentReplyCall()[1]).toMatchObject({
      sessionKey: "agent:main:cron:scheduled",
    });
    expect(onExecutionPhase).toHaveBeenCalledWith(
      expect.objectContaining({ phase: "before_agent_reply" }),
    );
    expect(onExecutionPhase).toHaveBeenCalledWith(
      expect.objectContaining({ phase: "runtime_plugins" }),
    );
    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledTimes(1);
  });

  it.each([
    { name: "stable cron root", sessionKey: "agent:main:cron:hook-authority" },
    { name: "ordinary session", sessionKey: "agent:main:hook-authority" },
  ])("retains before-reply authority through a handled hook for $name", async (scenario) => {
    const params = {
      ...(await prepareHookSession(scenario.sessionKey)),
      jobId: "cron-job-123",
      prompt: "__openclaw_memory_core_short_term_promotion_dream__",
    };
    let requestAuthority: (() => void) | undefined;
    let claimAuthority: (() => void) | undefined;
    const observe = vi.fn<(fact: CompactionAccountingFact | undefined) => void>();
    const { loadSessionEntry } = await import("../../config/sessions/session-accessor.js");
    const effect = vi.fn();
    hooks.runBeforeAgentReply.mockImplementation(async (_event, context) => {
      const entry = loadSessionEntry({ ...params.sessionTarget, readConsistency: "latest" });
      expect(entry?.activeWriterRunId).toBe(params.runId);
      expect(observe).toHaveBeenCalledExactlyOnceWith({
        kind: "durable",
        count: 0,
        target: {
          agentId: "main",
          sessionId: params.sessionId,
          sessionKey: params.sessionKey,
          storePath: params.sessionTarget.storePath,
          lifecycleRevision: params.sessionTarget.expectedLifecycleRevision,
          activeWriterRunId: params.runId,
        },
      });
      requestAuthority = captureGuardedFetchRequestAuthority();
      claimAuthority = readClaimingHookAdmission(context)?.assertCurrent;
      expect(requestAuthority).toBeTypeOf("function");
      expect(claimAuthority).toBeTypeOf("function");
      requestAuthority?.();
      claimAuthority?.();
      effect();
      return handledReply("hook completed");
    });

    const result = await runEmbeddedAgent({ ...params, onCompactionAccounting: observe });
    const [payload, context] = firstBeforeAgentReplyCall();
    expect(payload).toEqual({ cleanedBody: params.prompt });
    expect(context).toMatchObject({
      jobId: params.jobId,
      agentId: "main",
      sessionId: params.sessionId,
      sessionKey: params.sessionKey,
      workspaceDir: state.workspaceDir,
      trigger: "cron",
    });
    const { senderId, chatId, channel } = context;
    expect([senderId, chatId, channel]).toEqual([undefined, undefined, undefined]);
    expect(result.payloads).toEqual([{ text: "hook completed" }]);
    expect(result.meta.providerStarted).toBe(false);
    expect(effect).toHaveBeenCalledOnce();
    expect(mockedRunEmbeddedAttempt).not.toHaveBeenCalled();
    expect(() => requestAuthority?.()).toThrow(
      "The guarded request ended. Start a new request to retry.",
    );
    expect(() => claimAuthority?.()).toThrow();
  });

  it("stops ordinary reply effects when cancelled during attribution capture", async () => {
    const entered = createDeferred();
    const baseline = createDeferred();
    const controller = new AbortController();
    const failure = new Error("ordinary turn cancelled");
    const pending = runEmbeddedAgent({
      ...createOverflowRunParams(state),
      trigger: "user",
      abortSignal: controller.signal,
      awaitSessionDiffBaseline: () => {
        entered.resolve();
        return baseline.promise;
      },
    });
    void pending.catch(() => {});
    try {
      await awaitGateBeforeSettlement(entered.promise, pending, "Reply bypassed attribution");
      expect(hooks.runBeforeAgentReply).not.toHaveBeenCalled();
      controller.abort(failure);
      baseline.resolve();
      await expect(pending).rejects.toBe(failure);
      expect(hooks.runBeforeAgentReply).not.toHaveBeenCalled();
      expect(mockedRunEmbeddedAttempt).not.toHaveBeenCalled();
    } finally {
      baseline.resolve();
      await pending.catch(() => undefined);
    }
  });

  it.each(["before-reply", "model-selection"] as const)(
    "rejects a reassigned cron root during %s without running effects",
    async (phase) => {
      const params = await prepareHookSession(`agent:main:cron:${phase}-rotation`);
      const { replaceSessionEntry } = await import("../../config/sessions/session-accessor.js");
      const effect = vi.fn();
      const revoke = () =>
        replaceSessionEntry(params.sessionTarget, {
          sessionId: "replacement-cron-run",
          lifecycleRevision: "replacement-cron-revision",
          updatedAt: 2,
        });
      let run = () => runEmbeddedAgent(params);
      if (phase === "before-reply") {
        hooks.runBeforeAgentReply.mockImplementation(async () => {
          effect();
          return handledReply("stale hook result");
        });
        run = () =>
          withBeforeAgentReplyObserver(
            {
              beforeDispatch: () => revoke().then(() => undefined),
              afterDispatch: async (result) => result,
            },
            () => runEmbeddedAgent(params),
          );
      } else {
        hooks.hasHooks.mockImplementation(
          (hookName: string) => hookName === "before_model_resolve",
        );
        hooks.runBeforeModelResolve.mockImplementationOnce(async () => {
          const assertRequestCurrent = captureGuardedFetchRequestAuthority();
          await revoke();
          assertRequestCurrent?.();
          effect();
          return undefined;
        });
      }
      await expect(run()).rejects.toThrow(
        "The original session generation no longer accepts this delivery",
      );
      if (phase === "before-reply") {
        expect(hooks.runBeforeAgentReply).not.toHaveBeenCalled();
      } else {
        expect(hooks.runBeforeModelResolve).toHaveBeenCalledOnce();
      }
      expect(effect).not.toHaveBeenCalled();
      expect(mockedRunEmbeddedAttempt).not.toHaveBeenCalled();
    },
  );
});

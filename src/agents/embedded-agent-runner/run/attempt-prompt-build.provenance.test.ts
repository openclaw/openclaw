import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../../config/runtime-snapshot.js";
import * as decisionDiagnostics from "../../../decisions/diagnostics.js";
import type { PluginHookBeforePromptBuildResult } from "../../../plugins/hook-before-agent-start.types.js";
import type { PluginHookAgentContext } from "../../../plugins/hook-types.js";
import { createHookRunner } from "../../../plugins/hooks.js";
import { annotateInterSessionPromptText } from "../../../sessions/input-provenance.js";
import { createReplyOperation } from "../../../sessions/session-controller.operation.js";
import { createDeferredCore } from "../../../shared/deferred.js";
import { prepareSystemAgentRunAdmission } from "../../admitted-run-context.js";
import { forgetPromptBuildDrainCacheForRun } from "../../plugin-turn-context.js";
import type { AgentMessage } from "../../runtime/index.js";
import {
  createTestSession,
  registerAgentSessionLoopTestLifecycle,
  testModel,
} from "../../sessions/agent-session-loop-correctness.test-support.js";
import { makeAgentAssistantMessage } from "../../test-helpers/agent-message-fixtures.js";
import { createStubTool } from "../../test-helpers/agent-tool-stubs.js";
import { normalizeMessagesForLlmBoundary } from "./attempt-llm-boundary.js";
import {
  prepareEmbeddedAttemptPromptAssembly,
  prepareEmbeddedAttemptPromptContext,
} from "./attempt-prompt-build.js";
import type { EmbeddedRunAttemptParams } from "./types.js";

type PromptAssemblyInput = Parameters<typeof prepareEmbeddedAttemptPromptAssembly>[0];

vi.mock("../../../plugins/host-hook-state.js", () => ({
  drainPluginNextTurnInjectionContext: vi.fn(async () => ({ queuedInjections: [] })),
}));

registerAgentSessionLoopTestLifecycle();

afterEach(() => {
  vi.restoreAllMocks();
  clearRuntimeConfigSnapshot();
});

async function assembleWithCapturedHookCtx({
  attempt: attemptOverrides = {},
  hookResult,
  requiresToolAuthority,
  ...promptPolicy
}: {
  attempt?: Partial<EmbeddedRunAttemptParams>;
  watchdogAttempt?: PromptAssemblyInput["watchdogAttempt"];
  hookResult?:
    | PluginHookBeforePromptBuildResult
    | (() => Promise<PluginHookBeforePromptBuildResult>);
  applyPromptBuildToolsAllow?: PromptAssemblyInput["applyPromptBuildToolsAllow"];
  prepareSystemPrompt?: PromptAssemblyInput["prepareSystemPrompt"];
  permissionNotice?: PromptAssemblyInput["permissionNotice"];
  pinnedSystemPrompt?: PromptAssemblyInput["pinnedSystemPrompt"];
  requiresToolAuthority?: true;
} = {}) {
  const runId = "provenance-hook-test";
  const config = attemptOverrides.config ?? {};
  setRuntimeConfigSnapshot(config);
  const { session, sessionManager } = await createTestSession({
    customTools: [createStubTool("read")],
  });
  const admission = prepareSystemAgentRunAdmission(config, runId, "main", "provenance-hook-test");
  onTestFinished(() => {
    admission.close();
    forgetPromptBuildDrainCacheForRun(runId);
  });
  const attempt: PromptAssemblyInput["attempt"] = {
    admittedRunContext: await admission.admit("embedded"),
    config,
    model: testModel,
    provider: testModel.provider,
    prompt: "Handoff payload",
    transcriptPrompt: "Handoff payload",
    runId,
    sessionId: runId,
    sessionKey: `agent:main:${runId}`,
    sessionPersistence: "detached",
    trigger: "user",
    workspaceDir: "/tmp/provenance-hook-test",
    ...attemptOverrides,
  };
  const captured: PluginHookAgentContext[] = [];
  const prompts: string[] = [];
  const continuities: unknown[] = [];
  const hookRunner = createHookRunner({
    hooks: [],
    plugins: [],
    typedHooks: [
      {
        pluginId: "provenance-hook-test",
        hookName: "before_prompt_build",
        source: "test",
        requiresToolAuthority,
        handler: async (
          event: { prompt: string; continuity?: unknown },
          ctx: PluginHookAgentContext,
        ) => {
          captured.push(ctx);
          prompts.push(event.prompt);
          continuities.push(event.continuity);
          return typeof hookResult === "function" ? await hookResult() : hookResult;
        },
      },
    ],
  });
  let systemPrompt = "";
  let replacesBase: boolean | undefined;
  let recompose: ((prompt: string) => string) | undefined;
  const priorMessages = structuredClone(session.messages);
  const assembly = await prepareEmbeddedAttemptPromptAssembly({
    attempt,
    watchdogAttempt: promptPolicy.watchdogAttempt,
    activeSession: session,
    sessionManager,
    hookRunner,
    hookAgentId: "main",
    diagnosticTrace: { traceId: "11111111111111111111111111111111" },
    isRawModelRun: false,
    sessionAgentId: "main",
    runtimeModel: testModel.id,
    systemPromptText: "Base system prompt",
    permissionNotice: promptPolicy.permissionNotice,
    pinnedSystemPrompt: promptPolicy.pinnedSystemPrompt,
    runAbortSignal: new AbortController().signal,
    hasBaselineTools: () => session.getActiveToolNames().length > 0,
    applyPromptBuildToolsAllow: promptPolicy.applyPromptBuildToolsAllow ?? (() => []),
    prepareSystemPrompt: promptPolicy.prepareSystemPrompt,
    registerSystemPromptTransform: (compose, options) => {
      replacesBase = options.replacesBase;
      recompose = compose;
    },
    setActiveSessionSystemPrompt: (prompt) => {
      systemPrompt = prompt;
    },
  });
  expect(session.messages).toEqual(priorMessages);
  return {
    attempt,
    assembly,
    captured,
    prompts,
    continuities,
    systemPrompt,
    recompose,
    replacesBase,
  };
}

it.each(["canceled", "replaced"] as const)(
  "releases the prompt hook wait as soon as the embedded attempt is %s",
  async (exit) => {
    const controller = new AbortController();
    const operation = createReplyOperation({
      sessionKey: "agent:main:prompt",
      sessionId: "prompt-session",
      resetTriggered: false,
    });
    const entered = createDeferredCore();
    const finish = createDeferredCore();
    const watchdogAttempt = operation.watchdog.attachAttempt({ assertCurrent() {} });
    const begin = vi.spyOn(watchdogAttempt, "beginWait");
    const assembly = assembleWithCapturedHookCtx({
      watchdogAttempt,
      attempt: {
        replyOperation: operation,
        sessionId: operation.sessionId,
        sessionKey: operation.key,
        abortSignal: controller.signal,
      },
      hookResult: async () => {
        entered.resolve();
        await finish.promise;
        return {};
      },
    });
    try {
      await entered.promise;
      expect(operation.watchdog.snapshot().waits).toEqual([
        { kind: "deferred_maintenance", deadlineAtMs: expect.any(Number) },
      ]);
      if (exit === "replaced") {
        operation.watchdog.attachAttempt({ assertCurrent() {} });
        expect(operation.watchdog.snapshot().waits).toEqual([]);
      }
      const close = vi.spyOn(begin.mock.results[0]!.value, "close");
      if (exit === "canceled") {
        controller.abort(new Error("canceled prompt"));
        expect(close).toHaveBeenCalledOnce();
      }
      expect(operation.watchdog.snapshot().waits).toEqual([]);
      if (exit === "replaced") {
        controller.abort(new Error("retired prompt"));
      }
      finish.resolve();
      await expect(assembly).rejects.toThrow();
      expect(close).toHaveBeenCalledOnce();
      expect(operation.watchdog.snapshot().waits).toEqual([]);
    } finally {
      finish.resolve();
      await assembly.catch(() => {});
      operation.complete();
    }
  },
);

describe("prompt-build hook context input provenance", () => {
  it.each(["Pinned legacy prefix", "Pinned prefix\n\nPrevious permission guidance"])(
    "keeps the admitted pin unchanged for observers: %s",
    async (pinnedSystemPrompt) => {
      const { systemPrompt } = await assembleWithCapturedHookCtx({
        pinnedSystemPrompt,
        permissionNotice: "Current permission guidance",
        hookResult: { systemPrompt: "Hook replacement", appendSystemContext: "Hook suffix" },
        prepareSystemPrompt: async () => "Fresh unpinned rendering",
      });
      expect(systemPrompt).toBe(pinnedSystemPrompt);
    },
  );

  it.each([
    { hookResult: { systemPrompt: "Standalone instructions" }, replaces: true },
    {
      hookResult: { systemPrompt: "   ", appendSystemContext: "Additional instructions" },
      replaces: false,
    },
  ])(
    "records whether a prompt hook replaces the workspace ($replaces)",
    async ({ hookResult, replaces }) => {
      const { assembly, replacesBase, systemPrompt } = await assembleWithCapturedHookCtx({
        hookResult,
      });
      expect(assembly.hasSystemPromptHook).toBe(true);
      expect(replacesBase).toBe(replaces);
      expect(systemPrompt.includes("Base system prompt")).toBe(!replaces);
    },
  );

  it("does not capture the prompt for a user-only hook or blank system context", async () => {
    const { assembly } = await assembleWithCapturedHookCtx({
      hookResult: {
        prependContext: "Current message only",
        systemPrompt: "  ",
        appendSystemContext: " ",
      },
    });
    expect(assembly.hasSystemPromptHook).toBeUndefined();
  });

  it("bounds plugin system context using the resolved attempt budget before assembly", async () => {
    const { systemPrompt } = await assembleWithCapturedHookCtx({
      attempt: { contextTokenBudget: 32_000 },
      hookResult: { prependSystemContext: "x".repeat(824_170) },
    });
    expect(systemPrompt).toContain("[Plugin system context truncated to fit the model budget.]");
    expect(systemPrompt).toContain("Base system prompt");
    expect(systemPrompt.length).toBeLessThan(33_000);
  });

  it("prepares the restricted prompt once before composing the original hook additions", async () => {
    const observeDecision = vi.spyOn(decisionDiagnostics, "logDecisionToolPrefilter");
    const order: string[] = [];
    const applyPolicy = vi.fn((names: string[] | undefined) => {
      order.push("policy");
      expect(names).toEqual(["read"]);
      return ["read"];
    });
    const prepareSystemPrompt = vi.fn(async (current: string) => {
      order.push("prompt");
      expect(current).toBe("Base system prompt");
      return "Filtered capability guidance";
    });
    const { captured, systemPrompt, recompose } = await assembleWithCapturedHookCtx({
      hookResult: {
        toolsAllow: ["read"],
        prependSystemContext: "Hook prefix",
        appendSystemContext: "Hook suffix",
      },
      applyPromptBuildToolsAllow: applyPolicy,
      prepareSystemPrompt,
    });
    expect(order).toEqual(["policy", "prompt"]);
    expect(observeDecision).toHaveBeenCalledExactlyOnceWith({ effect: "skipped" });
    expect(captured).toHaveLength(1);
    expect(systemPrompt).toContain("Filtered capability guidance");
    expect(systemPrompt).toContain("Hook prefix");
    expect(systemPrompt).toContain("Hook suffix");
    expect(systemPrompt).not.toContain("Base system prompt");
    expect(systemPrompt.match(/Hook prefix/g)).toHaveLength(1);
    expect(systemPrompt.match(/Hook suffix/g)).toHaveLength(1);
    expect(recompose?.("Updated guidance")).toBe(
      systemPrompt.replace("Filtered capability guidance", "Updated guidance"),
    );
  });

  it.each([{ requiresToolAuthority: undefined }, { requiresToolAuthority: true }] as const)(
    "gates semantic prefilter admission for authority=$requiresToolAuthority",
    async ({ requiresToolAuthority }) => {
      const observeDecision = vi.spyOn(decisionDiagnostics, "logDecisionToolPrefilter");
      const applyPolicy = vi.fn(() => []);
      await assembleWithCapturedHookCtx({
        attempt: { supportsTurnScopedToolRestrictions: true },
        requiresToolAuthority,
        hookResult: { appendContext: "Answer warmly without tools." },
        applyPromptBuildToolsAllow: applyPolicy,
      });
      expect(observeDecision).toHaveBeenCalledExactlyOnceWith({ effect: "skipped" });
      expect(applyPolicy).toHaveBeenCalledExactlyOnceWith(undefined);
    },
  );

  it.each([{ requiresToolAuthority: undefined }, { requiresToolAuthority: true }] as const)(
    "shows prompt hooks the user's request on a reload continuation (authority=$requiresToolAuthority)",
    async ({ requiresToolAuthority }) => {
      const { prompts } = await assembleWithCapturedHookCtx({
        attempt: {
          prompt: "A plugin was reloaded while you were working. Continue.",
          pluginRuntimeRefreshUserPrompt: "Recall the Orion launch checklist",
          toolAuthorityFingerprint: "authority-test",
        },
        requiresToolAuthority,
      });
      expect(prompts).toEqual(["Recall the Orion launch checklist"]);
    },
  );

  it("reports a fresh embedded session to authorized prompt enrichment", async () => {
    const { continuities } = await assembleWithCapturedHookCtx({
      attempt: { toolAuthorityFingerprint: "authority-test" },
      requiresToolAuthority: true,
    });
    expect(continuities).toEqual([{ state: "fresh", history: "none" }]);
  });

  it.each([
    undefined,
    {
      kind: "inter_session",
      sourceSessionKey: "agent:main:session-a",
      sourceTool: "sessions_send",
    },
  ] as const)("carries typed provenance into the prompt hook: %j", async (inputProvenance) => {
    const { captured } = await assembleWithCapturedHookCtx({
      attempt: { inputProvenance },
    });
    expect(captured).toMatchObject([{ trigger: "user", inputProvenance }]);
  });

  const ENVELOPE_HEADER = /\[(Inter-session message|Spawning-parent assignment)\]/g;
  const ENVELOPE_EXPLANATION = /This content was routed by OpenClaw|OpenClaw verified this sender/g;

  async function prepareRelay(
    sessionVersion: number | undefined,
    provenance: NonNullable<EmbeddedRunAttemptParams["inputProvenance"]>,
    prompt: string,
  ) {
    const { attempt, assembly, prompts } = await assembleWithCapturedHookCtx({
      attempt: { prompt, transcriptPrompt: prompt, inputProvenance: provenance },
    });
    const context = await prepareEmbeddedAttemptPromptContext({
      sessionVersion,
      attempt,
      capabilityToolNames: new Set(),
      includeBoundaryTimestamp: false,
      isRawModelRun: false,
      messages: [],
      prompt: assembly,
      replaceSessionMessages: () => {},
      sessionAgentId: "main",
      systemPromptText: "Base system prompt",
      toolResultPromptProjectionState: {
        replacements: new Map(),
        frozen: new Set(),
        ambiguousBaseKeys: new Set(),
        restoredCacheTtl: new Map(),
        sourceHashByKey: new Map(),
      },
    });
    const runtimeContext = context.promptSubmission.runtimeContext ?? "";
    return {
      context,
      prompts,
      runtimeContext,
      worker: [context.llmBoundaryPromptForPrecheck, runtimeContext].join("\n"),
    };
  }

  function expectOneEnvelope(sent: string) {
    expect(sent.match(ENVELOPE_HEADER)).toHaveLength(1);
    expect(sent.match(ENVELOPE_EXPLANATION)).toHaveLength(1);
    expect(sent).toContain("Reply with RECEIVED.");
  }

  it.each([
    { sessionVersion: undefined, sourceTool: "sessions_send" },
    { sessionVersion: 4, sourceTool: "sessions_send" },
    { sessionVersion: undefined, sourceTool: "sessions_spawn", sourceRelation: "parent" },
    { sessionVersion: 4, sourceTool: "sessions_spawn", sourceRelation: "parent" },
  ] as const)(
    "sends one envelope for an annotated relay: $sourceTool (session version $sessionVersion)",
    async ({ sessionVersion, ...source }) => {
      const provenance = {
        kind: "inter_session",
        sourceSessionKey: "agent:main:a",
        ...source,
      } as const;
      const prompt = annotateInterSessionPromptText("Reply with RECEIVED.", provenance);
      const { context, prompts, runtimeContext, worker } = await prepareRelay(
        sessionVersion,
        provenance,
        prompt,
      );
      expect(prompts).toEqual(["Reply with RECEIVED."]);
      const [userTurn] = normalizeMessagesForLlmBoundary([
        {
          role: "user",
          content: context.promptForSession,
          timestamp: 1,
          provenance,
        } as AgentMessage,
      ]);
      const content =
        userTurn?.role === "user" && typeof userTurn.content === "string" ? userTurn.content : "";
      expectOneEnvelope([content, runtimeContext].join("\n"));
      expectOneEnvelope(worker);
    },
  );

  it.each([undefined, 4])(
    "adds the envelope for an unannotated relay (session version %s)",
    async (sessionVersion) => {
      const provenance = {
        kind: "inter_session",
        sourceSessionKey: "agent:main:a",
        sourceTool: "sessions_send",
      } as const;
      const { context, prompts, runtimeContext, worker } = await prepareRelay(
        sessionVersion,
        provenance,
        "Reply with RECEIVED.",
      );
      expect(prompts).toEqual(["Reply with RECEIVED."]);
      expect(context.promptForSession).toBe("Reply with RECEIVED.");
      expectOneEnvelope([context.promptForModel, runtimeContext].join("\n"));
      expectOneEnvelope(worker);
    },
  );

  it("quotes a trailing scheduler notice for the prepared worker reply", async () => {
    const { attempt, assembly } = await assembleWithCapturedHookCtx({});
    const mirror = {
      openclawDeliveryMirror: { kind: "plugin-notice", pluginId: "cron", type: "system-notice" },
    };
    const notice: AgentMessage = {
      ...makeAgentAssistantMessage({
        content: [{ type: "text", text: "PAUSED_FLEET_JOB was paused." }],
        api: "openclaw-transcript",
        provider: "openclaw",
        model: "delivery-mirror",
        timestamp: 1_000,
      }),
      ...mirror,
    };
    let replaced: AgentMessage[] | undefined;
    await prepareEmbeddedAttemptPromptContext({
      attempt,
      capabilityToolNames: new Set(),
      includeBoundaryTimestamp: false,
      isRawModelRun: false,
      messages: [notice],
      preparedUserTurnMessage: { role: "user", content: "Fix it", timestamp: 2_000 },
      prompt: assembly,
      replaceSessionMessages: (messages) => {
        replaced = messages;
      },
      sessionAgentId: "main",
      systemPromptText: "Base system prompt",
      toolResultPromptProjectionState: {
        replacements: new Map(),
        frozen: new Set(),
        ambiguousBaseKeys: new Set(),
        restoredCacheTtl: new Map(),
        sourceHashByKey: new Map(),
      },
    });
    expect(replaced).toMatchObject([{ role: "user", synthetic: true }]);
    expect(JSON.stringify(replaced)).toContain("PAUSED_FLEET_JOB");
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import * as sandboxRuntime from "../../agents/sandbox/runtime-status.js";
import { MODEL_SELECTION_LOCKED_MESSAGE } from "../../sessions/model-overrides.js";
import type { ReplyPayload } from "../types.js";
import {
  applyMixedDirectives,
  createInlineDirectiveParams,
} from "./directive-handling.mixed-inline.test-helpers.js";
import type { HandleDirectiveOnlyParams } from "./directive-handling.params.js";
import { parseInlineSessionDirectives } from "./directive-handling.parse.js";
import { applyInlineDirectiveOverrides } from "./get-reply-directives-apply.js";
import { resolveReplyDirectives } from "./get-reply-directives.js";
import { replyDirectiveParams } from "./get-reply-directives.target-session.test-helpers.js";
import { createModelSelectionStateFixture } from "./model-selection.test-support.js";
import {
  REPLY_OPERATION_RUN_STATE,
  type ReplyOperationRunState,
} from "./reply-operation-run-state.js";
import { buildTestCtx } from "./test-ctx.js";
import { createMockTypingController } from "./test-helpers.js";
import { createTypingController } from "./typing.js";

const mocks = vi.hoisted(() => ({
  handleDirective:
    vi.fn<
      (params: HandleDirectiveOnlyParams) => Promise<import("../types.js").ReplyPayload | undefined>
    >(),
  applyModelSelection: vi.fn(),
  systemEvent: vi.fn(),
}));

vi.mock("../../infra/system-events.js", () => ({
  enqueueSystemEvent: (...args: unknown[]) => mocks.systemEvent(...args),
}));

vi.mock("./directive-handling.impl.js", () => ({
  handleDirectiveOnly: (params: HandleDirectiveOnlyParams) => mocks.handleDirective(params),
}));

vi.mock("../../model-picker/apply-session-model-selection.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../model-picker/apply-session-model-selection.js")>()),
  applySessionModelSelectionInternal: (...args: unknown[]) => mocks.applyModelSelection(...args),
}));

beforeEach(() => {
  mocks.handleDirective.mockReset();
  mocks.applyModelSelection.mockReset();
  mocks.systemEvent.mockReset();
});

function directiveParams(
  body: string,
  overrides: Partial<Parameters<typeof applyInlineDirectiveOverrides>[0]> = {},
): Parameters<typeof applyInlineDirectiveOverrides>[0] {
  const model = overrides.model ?? "gpt-5.5";
  return {
    ...createInlineDirectiveParams({
      body,
      cfg: {},
      channel: "webchat",
      provider: "openai",
      model,
      sessionEntry: overrides.sessionEntry,
      sessionKey: "agent:main:main",
      senderIsOwner: true,
    }),
    ctx: buildTestCtx({ Body: body, CommandAuthorized: true }),
    modelState: createModelSelectionStateFixture({ agentCfg: {}, provider: "openai", model }),
    formatModelSwitchEvent: (label) => label,
    effectiveModelDirective: undefined,
    ...overrides,
  };
}

async function runRuntimePolicyDirective(
  params: Pick<
    HandleDirectiveOnlyParams,
    "cfg" | "agentId" | "sessionKey" | "runtimePolicySessionKey"
  >,
  expectedRuntime: Partial<ReturnType<typeof sandboxRuntime.resolveSandboxRuntimeStatus>>,
) {
  const { handleDirectiveOnly } = await vi.importActual<
    typeof import("./directive-handling.impl.js")
  >("./directive-handling.impl.js");
  using runtime = vi.spyOn(sandboxRuntime, "resolveSandboxRuntimeStatusAsync");
  const prepared = directiveParams("/elevated on");
  const sessionEntry = { sessionId: "runtime-policy", updatedAt: 1 };
  try {
    return await handleDirectiveOnly({
      ...prepared,
      ...prepared.modelState,
      ...params,
      sessionEntry,
      sessionStore: { [params.sessionKey]: sessionEntry },
      elevatedEnabled: false,
      elevatedAllowed: false,
    });
  } finally {
    expect(runtime).toHaveBeenCalledOnce();
    const result = runtime.mock.results[0];
    expect(result?.type).toBe("return");
    if (result?.type === "return") {
      expect(await result.value).toMatchObject(expectedRuntime);
    }
  }
}

function expectRejectedDirective(
  result: Awaited<ReturnType<typeof applyInlineDirectiveOverrides>>,
  typing: ReturnType<typeof createMockTypingController>,
  reply: ReplyPayload,
  preRunRejection = "session-directive-rejected",
) {
  expect(result).toEqual({ kind: "reply", reply, preRunRejection });
  expect(typing.cleanup).toHaveBeenCalledOnce();
}

describe("applyInlineDirectiveOverrides", () => {
  it("does not read command-only payload fields for an ordinary message", async () => {
    const params = directiveParams("ordinary message");
    const formatModelSwitchEvent = vi.fn(() => (label: string) => label);
    Object.defineProperty(params, "formatModelSwitchEvent", {
      enumerable: true,
      get: formatModelSwitchEvent,
    });
    expect(await applyInlineDirectiveOverrides(params)).toMatchObject({ kind: "continue" });
    expect(formatModelSwitchEvent).not.toHaveBeenCalled();
  });

  it.each(["thinking", "catalog"] as const)(
    "cancels a reply directive during %s discovery without consuming its late result",
    async (stage) => {
      const held = createDeferred();
      const entered = createDeferred();
      const controller = new AbortController();
      const discover = async <T>(at: typeof stage, value: T): Promise<T> => {
        if (stage === at) {
          entered.resolve();
          await held.promise;
        }
        return value;
      };
      const pending = applyMixedDirectives({
        body: stage === "thinking" ? "/think low" : "/status",
        abortSignal: controller.signal,
        resolveDefaultThinkingLevel: () => discover("thinking", "off" as const),
        resolveThinkingCatalog: () => discover("catalog", []),
      });
      await entered.promise;
      const outcome = pending.then(
        () => "completed",
        (error: unknown) => (error instanceof Error ? error.name : "unknown"),
      );
      controller.abort();
      try {
        expect(
          await Promise.race([
            outcome,
            new Promise<string>((resolve) => {
              setImmediate(() => resolve("pending"));
            }),
          ]),
        ).toBe("AbortError");
        expect(mocks.handleDirective).not.toHaveBeenCalled();
      } finally {
        held.resolve();
        await Promise.allSettled([pending]);
      }
    },
  );

  it("returns the elevated denial for a prepared global owner", async () => {
    const ctx = buildTestCtx({
      Body: "/elevated on",
      CommandBody: "/elevated on",
      CommandAuthorized: true,
      SessionKey: "global",
      Provider: "webchat",
      Surface: "webchat",
    });
    const sessionEntry = { sessionId: "global-session", updatedAt: 1 };
    const runState: ReplyOperationRunState = {};
    const opts = { [REPLY_OPERATION_RUN_STATE]: runState, suppressTyping: true };
    const result = await resolveReplyDirectives(
      replyDirectiveParams({
        ctx,
        cfg: {
          agents: { ownership: "explicit", entries: { target: {}, other: {} } },
          tools: { elevated: { enabled: false } },
        },
        agentId: "target",
        agentDir: "/tmp/target-agent",
        workspaceDir: "/tmp/workspace",
        sessionCtx: ctx,
        sessionEntry,
        storePath: undefined,
        sessionKey: "global",
        sessionScope: "global",
        triggerBodyNormalized: "/elevated on",
        commandAuthorized: true,
        defaultModel: "gpt-5.5",
        model: "gpt-5.5",
        typing: createTypingController({}),
        opts,
      }),
    );

    expect(result).toMatchObject({
      kind: "reply",
      reply: { text: expect.stringContaining("elevated is not available") },
    });
    expect(runState.preRunRejection).toBe("session-directive-rejected");
    expect(mocks.handleDirective).not.toHaveBeenCalled();
  });

  it("keeps the prepared global owner through directive application and context budgeting", async () => {
    const { result } = await applyMixedDirectives({
      body: "hello /verbose on",
      cfg: { agents: { ownership: "explicit", entries: { main: {}, other: {} } } },
      sessionKey: "global",
    });

    expect(result.kind).toBe("continue");
    expect(mocks.handleDirective).toHaveBeenCalledWith(
      expect.objectContaining({ agentId: "main" }),
    );
  });

  it.each([false, true])(
    "keeps the active agent with independent policy=%s",
    async (independent) => {
      const pending = runRuntimePolicyDirective(
        {
          cfg: independent
            ? {
                agents: {
                  ownership: "explicit",
                  entries: {
                    target: { sandbox: { mode: "off" } },
                    main: { sandbox: { mode: "all" } },
                  },
                },
              }
            : {
                session: { scope: "global" },
                agents: { ownership: "explicit", entries: { target: {}, other: {} } },
              },
          agentId: "target",
          sessionKey: independent ? "agent:target:main" : "global",
          runtimePolicySessionKey: independent
            ? "agent:main:group"
            : "agent:target:telegram:default:direct:sender",
        },
        {
          agentId: "target",
          classificationSessionKey: independent
            ? "agent:main:group"
            : "agent:target:telegram:default:direct:sender",
          ...(independent ? { sandboxed: true } : {}),
        },
      );
      if (independent) {
        await expect(pending).rejects.toMatchObject({
          name: "AgentSelectionRequiredError",
          code: "AGENT_SELECTION_REQUIRED",
          message: expect.stringContaining("session agent resolution"),
          hint: 'The agent-scoped session key belongs to "main", not "target".',
        });
      } else {
        expect((await pending)?.text).toContain(
          "elevated is not available right now (runtime=direct).",
        );
      }
    },
  );

  it.each([
    {
      rejectedRef: "ollama/Gemma4-26b-a4-it-gguf",
      reason: "disallowed" as const,
      expected:
        "Model override ollama/Gemma4-26b-a4-it-gguf is not allowed for this agent by modelPolicy.allow; reverted to openai/gpt-5.5. Add ollama/Gemma4-26b-a4-it-gguf to modelPolicy.allow or pick an allowed model with /model list.",
    },
    {
      rejectedRef: undefined,
      reason: "disallowed" as const,
      expected: "Model override not allowed for this agent; reverted to openai/gpt-5.5.",
    },
    {
      rejectedRef: "openai/gpt-4o",
      reason: "stale" as const,
      expected:
        "Stored model override openai/gpt-4o is stale for this session; reverted to openai/gpt-5.5. Pick a model again with /model if you still want to override the default.",
    },
  ])(
    "emits the $reason reset event before rejecting a locked mixed directive",
    async ({ rejectedRef, reason, expected }) => {
      const params = directiveParams("hello /model openai/gpt-5.4 --runtime openclaw");
      const { typing, sessionEntry, directives, modelState } = params;
      Object.assign(sessionEntry, {
        providerOverride: "openai",
        modelOverride: "gpt-5.5",
        agentHarnessId: "codex",
        agentRuntimeOverride: "codex",
        modelSelectionLocked: true,
      });
      Object.assign(modelState, {
        resetModelOverride: true,
        resetModelOverrideRef: rejectedRef,
        resetModelOverrideReason: reason,
      });

      const originalEntry = { ...sessionEntry };
      const result = await applyInlineDirectiveOverrides({
        ...params,
        effectiveModelDirective: directives.rawModelDirective,
      });

      expectRejectedDirective(
        result,
        typing,
        { text: MODEL_SELECTION_LOCKED_MESSAGE, isError: true },
        "model-selection-locked",
      );
      expect(mocks.handleDirective).not.toHaveBeenCalled();
      expect(mocks.applyModelSelection).not.toHaveBeenCalled();
      expect(mocks.systemEvent).toHaveBeenCalledWith(expected, {
        sessionKey: "agent:main:main",
        contextKey: "model:reset:openai/gpt-5.5",
      });
      expect(sessionEntry).toEqual(originalEntry);
    },
  );

  it("cleans up typing when a mixed directive transaction rejects", async () => {
    mocks.handleDirective.mockImplementation(async ({ persistenceState }) => {
      if (!persistenceState) {
        throw new Error("Expected a mixed-message transaction");
      }
      persistenceState.outcome = { kind: "rejected", errorText: "rejected" };
    });
    const params = directiveParams("/think high please solve");
    const result = await applyInlineDirectiveOverrides(params);
    expectRejectedDirective(result, params.typing, { text: "rejected", isError: true });
  });

  const verboseAnswer = { text: "Current verbose level: full.\nOptions: on, full, off." };
  const reasoningAnswer = { text: "Current reasoning level: stream.\nOptions: on, off, stream." };
  it.each([
    ["/verbose", { kind: "reply", reply: verboseAnswer, preRunRejection: undefined }],
    ["please reply\n/reasoning", { kind: "continue", directiveAck: reasoningAnswer }],
  ])("answers %j with the agent entry default", async (body, expected) => {
    const { handleDirectiveOnly } = await vi.importActual<
      typeof import("./directive-handling.impl.js")
    >("./directive-handling.impl.js");
    mocks.handleDirective.mockImplementation(handleDirectiveOnly);

    const result = await applyInlineDirectiveOverrides(
      directiveParams(body, {
        agentCfg: { verboseDefault: "on", reasoningDefault: "off" },
        agentEntry: { id: "main", verboseDefault: "full", reasoningDefault: "stream" },
      }),
    );

    expect(result).toEqual(expect.objectContaining(expected));
  });

  it("rejects unexpected native model arguments before model selection", async () => {
    const body = "/model openai/gpt-5.5 extra";
    const directives = parseInlineSessionDirectives(body, {
      command: { kind: "native", name: "model" },
    });
    const { result, typing } = await applyMixedDirectives({
      body,
      directives,
      provider: "openai",
      model: "gpt-5.5",
      senderIsOwner: true,
      allowedModels: [{ provider: "openai", id: "gpt-5.5", name: "GPT-5.5" }],
    });

    expectRejectedDirective(result, typing, { text: 'Unexpected argument "extra" for /model.' });
    expect(mocks.applyModelSelection).not.toHaveBeenCalled();
    expect(mocks.handleDirective).not.toHaveBeenCalled();
  });

  it("forwards channel primary override so /model <agent-default> is non-default and /model default resets to channel primary", async () => {
    const { buildModelAliasIndex } = await import("../../agents/model-selection.js");
    const { createModelVisibilityPolicy } = await import("../../agents/model-visibility-policy.js");
    mocks.applyModelSelection.mockResolvedValue({
      status: "applied",
      provider: "openai",
      model: "gpt-5.5",
      effectiveModelRef: "openai/gpt-5.5",
      agentRuntime: "openclaw",
      changed: true,
      contextTokens: 200_000,
    });

    const cfg = {
      agents: {
        defaults: {
          model: { primary: "openai/gpt-5.5" },
          models: {
            "openai/gpt-5.5": { alias: "sol" },
            "google/gemini-channel": {},
          },
        },
      },
      channels: {
        modelByChannel: {
          discord: { "*": "google/gemini-channel" },
        },
      },
    };
    const allowedModels = [
      { provider: "openai", id: "gpt-5.5", name: "GPT-5.5" },
      { provider: "google", id: "gemini-channel", name: "Gemini Channel" },
    ];
    const aliasIndex = buildModelAliasIndex({ cfg, defaultProvider: "openai" });
    const modelPolicy = createModelVisibilityPolicy({
      cfg,
      agentId: "main",
      catalog: allowedModels,
      defaultProvider: "openai",
      defaultModel: { provider: "openai", model: "gpt-5.5" },
    });
    const sessionKey = "agent:main:discord:channel:general";
    const sessionEntry = { sessionId: "discord-1", updatedAt: 1 };

    for (const raw of ["openai/gpt-5.5", "sol"]) {
      mocks.applyModelSelection.mockClear();
      const result = await applyInlineDirectiveOverrides(
        directiveParams(`/model ${raw}`, {
          cfg,
          sessionKey,
          sessionEntry,
          sessionStore: { [sessionKey]: sessionEntry },
          defaultProvider: "openai",
          defaultModel: "gpt-5.5",
          primaryProvider: "google",
          primaryModel: "gemini-channel",
          aliasIndex,
          provider: "google",
          model: "gemini-channel",
          effectiveModelDirective: raw,
          modelState: {
            ...createModelSelectionStateFixture({
              agentCfg: cfg.agents.defaults,
              provider: "google",
              model: "gemini-channel",
              allowedModelCatalog: allowedModels,
              allowedModelKeys: modelPolicy.allowedKeys,
            }),
            modelPolicy,
          },
        }),
      );
      expect(result.kind).toBe("reply");
      expect(mocks.applyModelSelection).toHaveBeenCalledWith(
        expect.objectContaining({
          defaultProvider: "openai",
          defaultModel: "gpt-5.5",
          primaryProvider: "google",
          primaryModel: "gemini-channel",
          request: expect.objectContaining({
            provider: "openai",
            model: "gpt-5.5",
            isDefault: false,
          }),
        }),
        "command",
      );
    }

    mocks.applyModelSelection.mockClear();
    mocks.applyModelSelection.mockResolvedValue({
      status: "applied",
      provider: "google",
      model: "gemini-channel",
      effectiveModelRef: "google/gemini-channel",
      agentRuntime: "openclaw",
      changed: true,
      contextTokens: 200_000,
    });
    const resetResult = await applyInlineDirectiveOverrides(
      directiveParams("/model default", {
        cfg,
        sessionKey,
        sessionEntry,
        sessionStore: { [sessionKey]: sessionEntry },
        defaultProvider: "openai",
        defaultModel: "gpt-5.5",
        primaryProvider: "google",
        primaryModel: "gemini-channel",
        aliasIndex,
        provider: "openai",
        model: "gpt-5.5",
        effectiveModelDirective: "default",
        modelState: {
          ...createModelSelectionStateFixture({
            agentCfg: cfg.agents.defaults,
            provider: "openai",
            model: "gpt-5.5",
            allowedModelCatalog: allowedModels,
            allowedModelKeys: modelPolicy.allowedKeys,
          }),
          modelPolicy,
        },
      }),
    );
    expect(resetResult.kind).toBe("reply");
    expect(mocks.applyModelSelection).toHaveBeenCalledWith(
      expect.objectContaining({
        primaryProvider: "google",
        primaryModel: "gemini-channel",
        request: expect.objectContaining({
          provider: "google",
          model: "gemini-channel",
          isDefault: true,
          resetToDefault: true,
        }),
      }),
      "command",
    );
  });
});

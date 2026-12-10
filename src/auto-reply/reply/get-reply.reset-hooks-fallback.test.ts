// Tests reset hook fallback behavior inside the get-reply directive pipeline.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildGetReplyCtx,
  buildNativeResetContext,
  createGetReplyContinueDirectivesResult,
  createGetReplySessionState,
  registerGetReplyBaselineBypass,
  registerGetReplyRuntimeOverrides,
} from "./get-reply.test-fixtures.js";
import { loadGetReplyModuleForTest } from "./get-reply.test-loader.js";
import "./get-reply.test-runtime-mocks.js";

registerGetReplyBaselineBypass();

const mocks = vi.hoisted(() => ({
  resolveReplyDirectives: vi.fn(),
  handleInlineActions: vi.fn(),
  emitResetCommandHooks: vi.fn(),
  initSessionState: vi.fn(),
}));
vi.mock("./commands-core.js", () => ({
  emitResetCommandHooks: (...args: unknown[]) => mocks.emitResetCommandHooks(...args),
}));
vi.mock("./commands-reset-hooks.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./commands-reset-hooks.js")>()),
  emitResetCommandHooks: (...args: unknown[]) => mocks.emitResetCommandHooks(...args),
}));
registerGetReplyRuntimeOverrides(mocks);

let getReplyFromConfig: typeof import("./get-reply.js").getReplyFromConfig;

async function loadGetReplyRuntimeForTest() {
  ({ getReplyFromConfig } = await loadGetReplyModuleForTest({ cacheKey: import.meta.url }));
}

function createContinueDirectivesResult() {
  return createGetReplyContinueDirectivesResult({
    body: "/new",
    abortKey: "telegram:slash:123",
    from: "telegram:123",
    to: "slash:123",
    senderId: "123",
    commandSource: "/new",
    senderIsOwner: true,
    resetHookTriggered: false,
  });
}

describe("getReplyFromConfig reset-hook fallback", () => {
  beforeAll(async () => {
    await loadGetReplyRuntimeForTest();
  });

  beforeEach(() => {
    vi.stubEnv("OPENCLAW_ALLOW_SLOW_REPLY_TESTS", "1");
    mocks.resolveReplyDirectives.mockReset();
    mocks.handleInlineActions.mockReset();
    mocks.emitResetCommandHooks.mockReset();
    mocks.initSessionState.mockReset();

    mocks.initSessionState.mockResolvedValue(
      createGetReplySessionState({
        sessionCtx: buildNativeResetContext(),
        sessionKey: "agent:main:telegram:direct:123",
        isNewSession: true,
        resetTriggered: true,
        sessionScope: "per-sender",
        triggerBodyNormalized: "/new",
        bodyStripped: "",
      }),
    );

    mocks.resolveReplyDirectives.mockResolvedValue(createContinueDirectivesResult());
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("emits reset hooks when inline actions return early without marking resetHookTriggered", async () => {
    mocks.handleInlineActions.mockResolvedValue({ kind: "reply", reply: undefined });
    const onObservedReplyDelivery = vi.fn();

    await getReplyFromConfig(buildNativeResetContext(), { onObservedReplyDelivery }, {});

    expect(mocks.emitResetCommandHooks).toHaveBeenCalledTimes(1);
    expect(mocks.emitResetCommandHooks).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "new",
        onObservedReplyDelivery,
        sessionKey: "agent:main:telegram:direct:123",
      }),
    );
  });

  it.each([
    {
      turn: "reused",
      isNewSession: false,
      resetTriggered: false,
      reduced: "unseen reply",
      expected: "unseen reply",
    },
    {
      turn: "answered window",
      isNewSession: false,
      resetTriggered: false,
      reduced: "",
      expected: "",
    },
    {
      turn: "idle rollover",
      isNewSession: true,
      resetTriggered: false,
      reduced: "unseen reply",
      expected: "prior reply and unseen reply",
    },
    {
      turn: "explicit reset with prompt",
      isNewSession: true,
      resetTriggered: true,
      reduced: "unseen reply",
      expected: "prior reply and unseen reply",
    },
  ])(
    "keeps the correct thread history for a $turn turn",
    async ({ isNewSession, resetTriggered, reduced, expected }) => {
      const sessionKey = "agent:main:main";
      const ctx = buildGetReplyCtx({
        Provider: "slack",
        Surface: "slack",
        SessionKey: sessionKey,
        Body: resetTriggered ? "/new continue" : "continue",
        ThreadHistoryBody: "prior reply and unseen reply",
        ChannelContext: { chat: { threadHistoryForReusedSession: { sessionKey, body: reduced } } },
      });
      mocks.initSessionState.mockResolvedValue(
        createGetReplySessionState({
          sessionCtx: ctx,
          sessionKey,
          isNewSession,
          resetTriggered,
        }),
      );
      mocks.resolveReplyDirectives.mockResolvedValue({ kind: "reply", reply: { text: "done" } });

      await getReplyFromConfig(ctx, {}, {});

      expect(mocks.resolveReplyDirectives.mock.calls[0]?.[0].sessionCtx.ThreadHistoryBody).toBe(
        expected,
      );
    },
  );
});

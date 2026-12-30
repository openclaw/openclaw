import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { ApplyMediaUnderstandingResult } from "../../media-understanding/apply.js";
import type { MsgContext } from "../templating.js";
import { withFastReplyConfig } from "./get-reply-fast-path.test-support.js";
import {
  buildGetReplyCtx,
  createGetReplySessionState,
  registerGetReplyBaselineBypass,
  registerGetReplyRuntimeOverrides,
} from "./get-reply.test-fixtures.js";
import { loadGetReplyModuleForTest } from "./get-reply.test-loader.js";
import "./get-reply.test-mocks.js";

registerGetReplyBaselineBypass();

const mocks = vi.hoisted(() => ({
  applyMediaUnderstanding: vi.fn<
    (
      params: Parameters<
        typeof import("../../media-understanding/apply.js").applyMediaUnderstanding
      >[0],
    ) => Promise<ApplyMediaUnderstandingResult | undefined>
  >(async () => undefined),
  applyLinkUnderstanding: vi.fn(async (..._args: unknown[]) => undefined),
  createInternalHookEvent: vi.fn(),
  triggerInternalHook: vi.fn(async (..._args: unknown[]) => undefined),
  resolveReplyDirectives: vi.fn(),
  initSessionState: vi.fn(),
  resolveReplySessionPreprocessingState: vi.fn(),
}));

vi.mock("../../globals.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../globals.js")>()),
  logVerbose: vi.fn(),
}));
vi.mock("../../hooks/internal-hooks.js", () => ({
  createInternalHookEvent: mocks.createInternalHookEvent,
  triggerInternalHook: mocks.triggerInternalHook,
}));
vi.mock("../../link-understanding/apply.runtime.js", () => ({
  applyLinkUnderstanding: mocks.applyLinkUnderstanding,
}));
vi.mock("../../media-understanding/apply.runtime.js", () => ({
  applyMediaUnderstanding: mocks.applyMediaUnderstanding,
}));
registerGetReplyRuntimeOverrides(mocks);

const { getReplyFromConfig } = await loadGetReplyModuleForTest({ cacheKey: import.meta.url });
const { resolveDefaultModel: defaultModel } = await import("./directive-handling.defaults.js");
const modelSelection = await import("../../agents/model-selection.js");
const actualHooks = await vi.importActual<typeof import("../../hooks/internal-hooks.js")>(
  "../../hooks/internal-hooks.js",
);

const sessionKey = "agent:main:telegram:123";
const defaultActiveModel = { provider: "openai", model: "gpt-4o-mini", api: undefined };
const pinnedActiveModel = { provider: "lmstudio", model: "video-model", api: undefined };
const pinnedEntry: SessionEntry = {
  sessionId: "session-pin",
  updatedAt: 1,
  modelOverrideSource: "user",
  providerOverride: "lmstudio",
  modelOverride: "video-model",
};
const legacyPinEntry: SessionEntry = {
  sessionId: "session-legacy-pin",
  updatedAt: 1,
  providerOverride: "lmstudio",
  modelOverride: "video-model",
};

function videoCtx(overrides: Partial<MsgContext> = {}): ReturnType<typeof buildGetReplyCtx> {
  return buildGetReplyCtx({
    SessionKey: sessionKey,
    Body: "watch this clip",
    BodyForAgent: "watch this clip",
    media: [{ path: "/tmp/clip.mp4", contentType: "video/mp4" }],
    ...overrides,
  });
}

function preprocessingStateWith(sessionEntry: SessionEntry | undefined) {
  return { sessionEntry, sessionKey, storePath: "/tmp/sessions.json" };
}

beforeEach(() => {
  delete process.env.OPENCLAW_TEST_FAST;
  for (const mock of Object.values(mocks)) {
    vi.mocked(mock).mockReset();
  }
  mocks.applyMediaUnderstanding.mockResolvedValue(undefined);
  mocks.applyLinkUnderstanding.mockResolvedValue(undefined);
  mocks.createInternalHookEvent.mockImplementation(actualHooks.createInternalHookEvent);
  mocks.triggerInternalHook.mockResolvedValue(undefined);
  mocks.resolveReplyDirectives.mockResolvedValue({ kind: "reply", reply: { text: "ok" } });
  mocks.initSessionState.mockResolvedValue(createGetReplySessionState({ sessionKey }));
  mocks.resolveReplySessionPreprocessingState.mockReturnValue(preprocessingStateWith(undefined));
  vi.mocked(defaultModel).mockReset();
  vi.mocked(defaultModel).mockReturnValue({
    defaultProvider: "openai",
    defaultModel: "gpt-4o-mini",
    aliasIndex: { byAlias: new Map(), byKey: new Map() },
  });
  vi.mocked(modelSelection.resolveModelRefFromString).mockReset();
  vi.mocked(modelSelection.resolveModelRefFromString).mockReturnValue(null);
});

describe("getReplyFromConfig media model selection", () => {
  it("judges native video support against a user pin while keeping utility routing on the default model", async () => {
    mocks.resolveReplySessionPreprocessingState.mockReturnValue(
      preprocessingStateWith(pinnedEntry),
    );

    await getReplyFromConfig(videoCtx(), undefined, withFastReplyConfig({}));

    expect(mocks.applyMediaUnderstanding).toHaveBeenCalledWith(
      expect.objectContaining({
        activeModel: defaultActiveModel,
        nativeCapabilityModel: pinnedActiveModel,
      }),
    );
    expect(mocks.applyMediaUnderstanding.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.initSessionState.mock.invocationCallOrder[0],
    );
  });

  it("keeps an explicit turn override ahead of the stored pin", async () => {
    mocks.resolveReplySessionPreprocessingState.mockReturnValue(
      preprocessingStateWith(pinnedEntry),
    );
    vi.mocked(modelSelection.resolveModelRefFromString).mockReturnValue({
      ref: { provider: "openai", model: "gpt-4o-turn" },
    });

    await getReplyFromConfig(
      videoCtx(),
      { modelOverride: "openai/gpt-4o-turn" },
      withFastReplyConfig({}),
    );

    const turnModel = { provider: "openai", model: "gpt-4o-turn", api: undefined };
    expect(mocks.applyMediaUnderstanding).toHaveBeenCalledWith(
      expect.objectContaining({ activeModel: turnModel, nativeCapabilityModel: turnModel }),
    );
  });

  it("leaves model-locked sessions on the default model", async () => {
    mocks.resolveReplySessionPreprocessingState.mockReturnValue(
      preprocessingStateWith({ ...pinnedEntry, modelSelectionLocked: true }),
    );

    await getReplyFromConfig(videoCtx(), undefined, withFastReplyConfig({}));

    expect(mocks.applyMediaUnderstanding).toHaveBeenCalledWith(
      expect.objectContaining({
        activeModel: defaultActiveModel,
        nativeCapabilityModel: defaultActiveModel,
      }),
    );
  });

  it("keeps the default model when the session stores no pin", async () => {
    await getReplyFromConfig(videoCtx(), undefined, withFastReplyConfig({}));

    expect(mocks.applyMediaUnderstanding).toHaveBeenCalledWith(
      expect.objectContaining({
        activeModel: defaultActiveModel,
        nativeCapabilityModel: defaultActiveModel,
      }),
    );
  });

  it("keeps the default model for an auto-sourced override (only user pins redirect native video)", async () => {
    mocks.resolveReplySessionPreprocessingState.mockReturnValue(
      preprocessingStateWith({ ...pinnedEntry, modelOverrideSource: "auto" }),
    );

    await getReplyFromConfig(videoCtx(), undefined, withFastReplyConfig({}));

    expect(mocks.applyMediaUnderstanding).toHaveBeenCalledWith(
      expect.objectContaining({
        activeModel: defaultActiveModel,
        nativeCapabilityModel: defaultActiveModel,
      }),
    );
  });

  it("judges native video support against a legacy user pin stored without a source tag", async () => {
    mocks.resolveReplySessionPreprocessingState.mockReturnValue(
      preprocessingStateWith(legacyPinEntry),
    );

    await getReplyFromConfig(videoCtx(), undefined, withFastReplyConfig({}));

    expect(mocks.applyMediaUnderstanding).toHaveBeenCalledWith(
      expect.objectContaining({
        activeModel: defaultActiveModel,
        nativeCapabilityModel: pinnedActiveModel,
      }),
    );
  });

  it("keeps the default model for a legacy automatic fallback without a source tag", async () => {
    mocks.resolveReplySessionPreprocessingState.mockReturnValue(
      preprocessingStateWith({
        ...legacyPinEntry,
        modelOverrideFallbackOriginProvider: "openai",
        modelOverrideFallbackOriginModel: "gpt-4o-mini",
      }),
    );

    await getReplyFromConfig(videoCtx(), undefined, withFastReplyConfig({}));

    expect(mocks.applyMediaUnderstanding).toHaveBeenCalledWith(
      expect.objectContaining({
        activeModel: defaultActiveModel,
        nativeCapabilityModel: defaultActiveModel,
      }),
    );
  });
});

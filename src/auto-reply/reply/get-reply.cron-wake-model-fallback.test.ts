import path from "node:path";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { replaceSessionEntrySync } from "../../config/sessions/session-accessor.js";
import { resolveUnsuffixedSqliteTargetFromSessionStorePath } from "../../config/sessions/session-sqlite-target-paths.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { isPathInside } from "../../infra/path-guards.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import * as turn from "../../test-utils/turn-model-selection-differential.js";
import { markCompleteReplyConfig } from "./get-reply-fast-path.test-support.js";
import * as replyFixtures from "./get-reply.test-fixtures.js";
import { loadGetReplyModuleForTest } from "./get-reply.test-loader.js";
import "./get-reply.test-runtime-mocks.js";

const mocks = vi.hoisted(() => ({
  handleInlineActions: vi.fn(),
  initSessionState: vi.fn(),
  resolveReplyDirectives: vi.fn(),
}));

replyFixtures.registerGetReplyBaselineBypass();
replyFixtures.registerGetReplyRuntimeOverrides(mocks);

let state: OpenClawTestState;

let getReplyFromConfig: typeof import("./get-reply.js").getReplyFromConfig;
let resolveAgentWorkspaceDirMock: typeof import("../../agents/agent-scope.js").resolveAgentWorkspaceDir;
let resolveDefaultModelMock: typeof import("./directive-handling.defaults.js").resolveDefaultModel;
let resolveChannelModelOverrideMock: typeof import("../../channels/model-overrides.js").resolveChannelModelOverride;
let resolveModelRefFromStringMock: typeof import("../../agents/model-selection.js").resolveModelRefFromString;
let runPreparedReplyMock: typeof import("./get-reply-run.js").runPreparedReply;

// The model the cron run recorded on the session entry.
const CRON_MODEL_REF = { provider: "anthropic", model: "cron-job-model" } as const;

// The agent default model (different from the cron model).
const { TURN_MODEL_DEFAULT_REF } = turn;

async function observeCronWakeSelection(
  sessionKey: string,
  sessionEntry: SessionEntry,
  ctxOverrides: Parameters<typeof replyFixtures.buildGetReplyCtx>[0],
): Promise<{ provider: string; model: string }> {
  const storePath = path.join(state.sessionsDir("main"), "sessions.json");
  expect(
    isPathInside(state.root, resolveUnsuffixedSqliteTargetFromSessionStorePath(storePath).path),
  ).toBe(true);
  const sessionStore: Record<string, SessionEntry> = { [sessionKey]: sessionEntry };
  replaceSessionEntrySync({ storePath, sessionKey }, sessionEntry);

  const cfg = markCompleteReplyConfig({
    session: { store: storePath },
    agents: {
      defaults: {
        model: { primary: turn.turnModelRefLabel(TURN_MODEL_DEFAULT_REF) },
        modelPolicy: { allow: ["*/*"] },
        workspace: state.workspaceDir,
      },
    },
  });

  mocks.initSessionState.mockResolvedValue(
    replyFixtures.createGetReplySessionState({
      sessionCtx: {},
      sessionEntry,
      sessionStore,
      sessionKey,
      sessionId: sessionEntry.sessionId ?? "cron-session",
      storePath,
      triggerBodyNormalized: "[exec completed]",
      bodyStripped: "[exec completed]",
    }),
  );
  vi.mocked(runPreparedReplyMock).mockClear();
  expect(isPathInside(state.root, resolveAgentWorkspaceDirMock(cfg, "main"))).toBe(true);

  await getReplyFromConfig(
    replyFixtures.buildGetReplyCtx({
      SessionKey: sessionKey,
      Body: "[exec completed]",
      ...ctxOverrides,
    }),
    undefined,
    cfg,
  );

  const selected = vi.mocked(runPreparedReplyMock).mock.calls[0]?.[0];
  if (!selected) throw new Error(`reply path did not prepare a run for ${sessionKey}`);
  return { provider: selected.provider, model: selected.model };
}

beforeAll(async () => {
  ({ getReplyFromConfig } = await loadGetReplyModuleForTest({ cacheKey: import.meta.url }));
  ({ resolveAgentWorkspaceDir: resolveAgentWorkspaceDirMock } =
    await import("../../agents/agent-scope.js"));
  ({ resolveDefaultModel: resolveDefaultModelMock } =
    await import("./directive-handling.defaults.js"));
  ({ resolveChannelModelOverride: resolveChannelModelOverrideMock } =
    await import("../../channels/model-overrides.js"));
  ({ resolveModelRefFromString: resolveModelRefFromStringMock } =
    await import("../../agents/model-selection.js"));
  ({ runPreparedReply: runPreparedReplyMock } = await import("./get-reply-run.js"));
});

beforeEach(async () => {
  state = await createOpenClawTestState({
    label: "cron-wake-model",
    env: { OPENCLAW_TEST_FAST: "1" },
  });
  const actualChannelModel = await vi.importActual<
    typeof import("../../channels/model-overrides.js")
  >("../../channels/model-overrides.js");
  const actualModelSelection = await vi.importActual<
    typeof import("../../agents/model-selection.js")
  >("../../agents/model-selection.js");
  vi.mocked(resolveChannelModelOverrideMock).mockImplementation(
    actualChannelModel.resolveChannelModelOverride,
  );
  vi.mocked(resolveModelRefFromStringMock).mockImplementation(
    actualModelSelection.resolveModelRefFromString,
  );
  vi.mocked(resolveDefaultModelMock).mockReturnValue({
    defaultProvider: TURN_MODEL_DEFAULT_REF.provider,
    defaultModel: TURN_MODEL_DEFAULT_REF.model,
    aliasIndex: actualModelSelection.buildModelAliasIndex({
      cfg: {},
      defaultProvider: TURN_MODEL_DEFAULT_REF.provider,
    }),
  });
  mocks.resolveReplyDirectives.mockImplementation(
    async (params: {
      provider: string;
      model: string;
      sessionKey: string;
      triggerBodyNormalized: string;
    }) =>
      replyFixtures.createGetReplyContinueDirectivesResult({
        body: params.triggerBodyNormalized,
        abortKey: params.sessionKey,
        from: "system",
        to: "agent",
        senderId: "system",
        commandSource: "text",
        senderIsOwner: true,
        resetHookTriggered: false,
        provider: params.provider,
        model: params.model,
      }),
  );
  mocks.handleInlineActions.mockImplementation(
    async (params: { directives?: unknown; cleanedBody?: string }) => ({
      kind: "continue",
      directives: params.directives ?? {},
      cleanedBody: params.cleanedBody ?? "[exec completed]",
      abortedLastRun: false,
    }),
  );
  vi.mocked(runPreparedReplyMock).mockResolvedValue({ text: "NO_REPLY" });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await state.cleanup();
});

it("uses session entry model for host-generated wake turn in cron session", async () => {
  const cronSessionKey = "agent:main:cron:daily-report";
  const entry: SessionEntry = {
    sessionId: "cron-session-1",
    updatedAt: Date.now(),
    modelProvider: CRON_MODEL_REF.provider,
    model: CRON_MODEL_REF.model,
  };

  const result = await observeCronWakeSelection(cronSessionKey, entry, {
    InputProvenance: { kind: "internal_system", sourceTool: "cron_execution" },
  });

  expect(result).toEqual({
    provider: CRON_MODEL_REF.provider,
    model: CRON_MODEL_REF.model,
  });
});

it("falls back to agent default when InputProvenance is external_user", async () => {
  const cronSessionKey = "agent:main:cron:daily-report";
  const entry: SessionEntry = {
    sessionId: "cron-session-2",
    updatedAt: Date.now(),
    modelProvider: CRON_MODEL_REF.provider,
    model: CRON_MODEL_REF.model,
  };

  const result = await observeCronWakeSelection(cronSessionKey, entry, {
    InputProvenance: { kind: "external_user" },
  });

  expect(result).toEqual({
    provider: TURN_MODEL_DEFAULT_REF.provider,
    model: TURN_MODEL_DEFAULT_REF.model,
  });
});

it("falls back to agent default when session is not a cron session", async () => {
  const regularSessionKey = "agent:main:telegram:123";
  const entry: SessionEntry = {
    sessionId: "regular-session",
    updatedAt: Date.now(),
    modelProvider: CRON_MODEL_REF.provider,
    model: CRON_MODEL_REF.model,
  };

  const result = await observeCronWakeSelection(regularSessionKey, entry, {
    InputProvenance: { kind: "internal_system" },
  });

  expect(result).toEqual({
    provider: TURN_MODEL_DEFAULT_REF.provider,
    model: TURN_MODEL_DEFAULT_REF.model,
  });
});

it("falls back to agent default when session entry has no modelProvider/model", async () => {
  const cronSessionKey = "agent:main:cron:daily-report";
  const entry: SessionEntry = {
    sessionId: "cron-session-3",
    updatedAt: Date.now(),
  };

  const result = await observeCronWakeSelection(cronSessionKey, entry, {
    InputProvenance: { kind: "internal_system" },
  });

  expect(result).toEqual({
    provider: TURN_MODEL_DEFAULT_REF.provider,
    model: TURN_MODEL_DEFAULT_REF.model,
  });
});

it("respects saved providerOverride/modelOverride over cron entry model", async () => {
  const cronSessionKey = "agent:main:cron:daily-report";
  const SAVED_OVERRIDE = { provider: "openai", model: "gpt-4.1" } as const;
  const entry: SessionEntry = {
    sessionId: "cron-session-saved-override",
    updatedAt: Date.now(),
    modelProvider: CRON_MODEL_REF.provider,
    model: CRON_MODEL_REF.model,
    providerOverride: SAVED_OVERRIDE.provider,
    modelOverride: SAVED_OVERRIDE.model,
  };

  const result = await observeCronWakeSelection(cronSessionKey, entry, {
    InputProvenance: { kind: "internal_system" },
  });

  expect(result).toEqual({
    provider: SAVED_OVERRIDE.provider,
    model: SAVED_OVERRIDE.model,
  });
});

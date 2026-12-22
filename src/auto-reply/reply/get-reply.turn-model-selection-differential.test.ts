import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as profileSelection from "../../agents/model-profile-selection.js";
import {
  loadSessionEntry,
  replaceSessionEntrySync,
} from "../../config/sessions/session-accessor.js";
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

async function observeReplySelection(
  fixture: Omit<turn.TurnModelDifferentialFixture, "expected">,
  sessionKey: string,
  options?: Parameters<typeof getReplyFromConfig>[1],
  profilePreparation: "prepared" | "deferred" = "prepared",
): Promise<turn.TurnModelSelectionVerdict> {
  const storePath = path.join(state.sessionsDir("main"), "sessions.json");
  expect(
    isPathInside(state.root, resolveUnsuffixedSqliteTargetFromSessionStorePath(storePath).path),
  ).toBe(true);
  const sessionStore: Record<string, SessionEntry> = { [sessionKey]: fixture.child };
  if (fixture.parent) {
    sessionStore[fixture.parent.key] = fixture.parent.entry;
  }
  for (const [key, entry] of Object.entries(sessionStore)) {
    replaceSessionEntrySync({ storePath, sessionKey: key }, entry);
  }
  const cfg = markCompleteReplyConfig({
    session: { store: storePath },
    agents: {
      defaults: {
        model: { primary: turn.turnModelRefLabel(turn.TURN_MODEL_DEFAULT_REF) },
        modelPolicy: { allow: ["*/*"] },
        workspace: state.workspaceDir,
      },
    },
    channels: fixture.modelByChannel ? { modelByChannel: fixture.modelByChannel } : undefined,
  });
  mocks.initSessionState.mockResolvedValue(
    replyFixtures.createGetReplySessionState({
      sessionCtx: fixture.ctx,
      sessionEntry: fixture.child,
      sessionStore,
      sessionKey,
      sessionId: fixture.child.sessionId,
      storePath,
      groupResolution:
        fixture.child.chatType === "group"
          ? { channel: undefined, id: fixture.child.groupId, type: "group" }
          : undefined,
      isGroup: fixture.child.chatType === "group",
      triggerBodyNormalized: "hello",
      bodyStripped: "hello",
    }),
  );
  vi.mocked(runPreparedReplyMock).mockClear();
  expect(isPathInside(state.root, resolveAgentWorkspaceDirMock(cfg, "main"))).toBe(true);
  await getReplyFromConfig(
    replyFixtures.buildGetReplyCtx({ SessionKey: sessionKey, ...fixture.ctx }),
    fixture.turnModelOverride
      ? {
          modelOverride: turn.turnModelRefLabel(turn.TURN_MODEL_OVERRIDE_REF),
        }
      : options,
    cfg,
  );
  const selected = expectDefined(
    vi.mocked(runPreparedReplyMock).mock.calls[0]?.[0],
    `reply path did not prepare a run for ${fixture.name}`,
  );
  if (profilePreparation === "deferred") {
    expect(selected.preparedModelProfile).toBeUndefined();
  } else {
    expect(selected.preparedModelProfile?.modelProfile.resolved.context).toMatchObject({
      providerId: selected.provider,
      canonicalModelId: selected.model,
      task: "chat",
    });
  }
  return turn.turnModelVerdict(
    { provider: selected.provider, model: selected.model },
    fixture.locked ? "locked" : undefined,
  );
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
    label: "turn-model-reply",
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
    defaultProvider: turn.TURN_MODEL_DEFAULT_REF.provider,
    defaultModel: turn.TURN_MODEL_DEFAULT_REF.model,
    aliasIndex: actualModelSelection.buildModelAliasIndex({
      cfg: {},
      defaultProvider: turn.TURN_MODEL_DEFAULT_REF.provider,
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
        from: "sender",
        to: "target",
        senderId: "sender",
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
      cleanedBody: params.cleanedBody ?? "hello",
      abortedLastRun: false,
    }),
  );
  vi.mocked(runPreparedReplyMock).mockResolvedValue({ text: "ok" });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await state.cleanup();
});

it("prepares the provisional reply profile before requesting its thinking defaults", async () => {
  const prepareProfile = vi.spyOn(profileSelection, "prepareProvisionalModelProfile");
  const resolveDirectives = expectDefined(
    mocks.resolveReplyDirectives.getMockImplementation(),
    "directive fixture",
  );
  mocks.resolveReplyDirectives.mockImplementation(async (...args) => {
    const directives = await resolveDirectives(...args);
    const selectedModel = {
      provider: directives.result.provider,
      id: directives.result.model,
      name: "Selected",
      parameterCount: 1_000_000_000,
    };
    directives.result.modelState.allowedModelCatalog = [selectedModel];
    const resolveLevels = directives.result.resolveModelLevels;
    directives.result.resolveModelLevels = async (
      preparedModelProfile: ReturnType<typeof profileSelection.prepareProvisionalModelProfile>,
    ) => {
      expect(prepareProfile).toHaveBeenCalledOnce();
      expect(prepareProfile.mock.calls[0]?.[0].selectedModel).toBe(selectedModel);
      expect(preparedModelProfile).toBe(prepareProfile.mock.results[0]?.value);
      return resolveLevels(preparedModelProfile);
    };
    return directives;
  });
  await observeReplySelection(
    { name: "default thinking", child: turn.createTurnModelEntry({}), ctx: {} },
    "agent:main:reply-profile-order",
  );
});

it("keeps command-only replies outside profile preparation", async () => {
  const prepareProfile = vi.spyOn(profileSelection, "prepareProvisionalModelProfile");
  const prepareCandidate = vi.spyOn(profileSelection, "prepareCandidateModelProfile");
  vi.mocked(runPreparedReplyMock).mockClear();
  mocks.initSessionState.mockResolvedValue(
    replyFixtures.createGetReplySessionState({
      sessionCtx: {},
      sessionEntry: turn.createTurnModelEntry({}),
      sessionStore: {},
      sessionKey: "agent:main:profile-status",
      sessionId: "child-session",
      storePath: path.join(state.sessionsDir("main"), "sessions.json"),
      triggerBodyNormalized: "/status",
      bodyStripped: "/status",
      isGroup: false,
    }),
  );
  mocks.handleInlineActions.mockResolvedValue({ kind: "reply", reply: { text: "status" } });
  await getReplyFromConfig(
    replyFixtures.buildGetReplyCtx({ Body: "/status", SessionKey: "agent:main:profile-status" }),
    undefined,
    markCompleteReplyConfig({ agents: { defaults: { workspace: state.workspaceDir } } }),
  );
  expect(prepareProfile).not.toHaveBeenCalled();
  expect(prepareCandidate).not.toHaveBeenCalled();
  expect(runPreparedReplyMock).not.toHaveBeenCalled();
});

it("selects the live channel exact conversation", async () => {
  const fixture = {
    name: "live channel exact conversation",
    ctx: {
      Provider: "telegram",
      Surface: "telegram",
      OriginatingChannel: "telegram",
      ChatType: "group",
      SenderId: "live-peer",
    },
    child: turn.createTurnModelEntry({ chatType: "group", groupId: "room" }),
    modelByChannel: {
      telegram: {
        room: turn.turnModelRefLabel(turn.TURN_MODEL_LIVE_CHANNEL_REF),
        "*": turn.turnModelRefLabel(turn.TURN_MODEL_CHANNEL_REF),
      },
    },
  };
  await expect(observeReplySelection(fixture, "agent:main:telegram:group:room")).resolves.toEqual(
    turn.turnModelVerdict(turn.TURN_MODEL_LIVE_CHANNEL_REF),
  );
});
const fixtures = turn.TURN_MODEL_DIFFERENTIAL_FIXTURES.filter(
  ({ name }) =>
    name === "explicit turn override" ||
    name === "explicit default rejects stale child and parent overrides",
);
it.each(fixtures)("pins observed $name behavior", async (fixture) => {
  await expect(
    observeReplySelection(fixture, "agent:main:telegram:group:selection"),
  ).resolves.toEqual(fixture.expected.reply);
});

describe("event turn with its producing run's model", () => {
  const producingRunModel = turn.TURN_MODEL_OVERRIDE_REF;
  const wake = {
    internalEventExecution: { producingRunModel, onStarted: () => {}, onTerminal: () => {} },
  };
  const observe = (
    child: SessionEntry,
    options?: typeof wake,
    profilePreparation: "prepared" | "deferred" = "prepared",
  ) =>
    observeReplySelection(
      { name: "wake", ctx: {}, child, locked: child.modelSelectionLocked },
      "agent:main:wake",
      options,
      profilePreparation,
    );

  it("runs on the producing run's model instead of the agent default", async () => {
    await expect(observe(turn.createTurnModelEntry({}), wake)).resolves.toMatchObject(
      producingRunModel,
    );
  });

  it("keeps the agent default when no producing run is known", async () => {
    await expect(observe(turn.createTurnModelEntry({}))).resolves.toMatchObject(
      turn.TURN_MODEL_DEFAULT_REF,
    );
  });

  it("keeps the session's stored selection", async () => {
    const child = turn.createTurnModelEntry({ override: turn.TURN_MODEL_CHANNEL_REF });
    await expect(observe(child, wake)).resolves.toMatchObject(turn.TURN_MODEL_CHANNEL_REF);
  });

  it("keeps a locked session off the producing run's model", async () => {
    const child = turn.createTurnModelEntry({ locked: true });
    await expect(observe(child, wake, "deferred")).resolves.toMatchObject(
      turn.TURN_MODEL_DEFAULT_REF,
    );
  });

  it("prepares the profile for a plugin-owned locked session", async () => {
    const child = {
      ...turn.createTurnModelEntry({ locked: true }),
      pluginOwnerId: "fixture-plugin",
    };
    await expect(observe(child, wake)).resolves.toMatchObject(turn.TURN_MODEL_DEFAULT_REF);
  });
});

it("keeps explicit agent-default selection across turns and reload under a channel wildcard, while /model default clears back to the wildcard", async () => {
  const { buildModelAliasIndex } = await import("../../agents/model-selection.js");
  const { createModelVisibilityPolicy } = await import("../../agents/model-visibility-policy.js");
  const { applyModelOverrideToSessionEntry } = await import("../../sessions/model-overrides.js");
  const { resolveModelSelectionFromDirective } =
    await import("./directive-handling.model-selection.js");
  const { parseInlineSessionDirectives } = await import("./directive-handling.parse.js");

  const storePath = path.join(state.sessionsDir("main"), "sessions.json");
  const sessionKey = "agent:main:discord:channel:wildcard-room";
  const defaultLabel = turn.turnModelRefLabel(turn.TURN_MODEL_DEFAULT_REF);
  const wildcardLabel = turn.turnModelRefLabel(turn.TURN_MODEL_CHANNEL_REF);
  const cfg = markCompleteReplyConfig({
    session: { store: storePath },
    agents: {
      defaults: {
        model: { primary: defaultLabel },
        models: {
          [defaultLabel]: { alias: "primary-alias" },
          [wildcardLabel]: {},
        },
        workspace: state.workspaceDir,
      },
    },
    channels: {
      modelByChannel: {
        discord: { "*": wildcardLabel },
      },
    },
  });
  const aliasIndex = buildModelAliasIndex({
    cfg,
    defaultProvider: turn.TURN_MODEL_DEFAULT_REF.provider,
  });
  const modelPolicy = createModelVisibilityPolicy({
    cfg,
    agentId: "main",
    catalog: [],
    defaultProvider: turn.TURN_MODEL_DEFAULT_REF.provider,
    defaultModel: turn.TURN_MODEL_DEFAULT_REF,
  });
  const discordCtx = {
    Provider: "discord",
    Surface: "discord",
    OriginatingChannel: "discord",
    ChatType: "channel",
    SenderId: "user-1",
  };

  for (const directiveRaw of [defaultLabel, "primary-alias"]) {
    const entry: SessionEntry = {
      ...turn.createTurnModelEntry({
        channel: "discord",
        groupId: "wildcard-room",
      }),
      chatType: "channel",
    };
    const resolved = await resolveModelSelectionFromDirective({
      directives: parseInlineSessionDirectives(`/model ${directiveRaw}`),
      cfg,
      agentDir: state.workspaceDir,
      defaultProvider: turn.TURN_MODEL_DEFAULT_REF.provider,
      defaultModel: turn.TURN_MODEL_DEFAULT_REF.model,
      primaryProvider: turn.TURN_MODEL_CHANNEL_REF.provider,
      primaryModel: turn.TURN_MODEL_CHANNEL_REF.model,
      aliasIndex,
      allowedModelKeys: modelPolicy.allowedKeys,
      modelPolicy,
      agentId: "main",
    });
    const selection = expectDefined(resolved.modelSelection, `selection for ${directiveRaw}`);
    expect(selection).toMatchObject({
      ...turn.TURN_MODEL_DEFAULT_REF,
      isDefault: false,
    });
    applyModelOverrideToSessionEntry({
      entry,
      selection,
      explicitDefaultSelection: selection.isDefault,
    });
    replaceSessionEntrySync({ storePath, sessionKey }, entry);

    const reloadedAfterSelect = expectDefined(
      loadSessionEntry({ storePath, sessionKey }),
      "reloaded session after explicit agent-default selection",
    );
    expect(reloadedAfterSelect).toMatchObject({
      providerOverride: turn.TURN_MODEL_DEFAULT_REF.provider,
      modelOverride: turn.TURN_MODEL_DEFAULT_REF.model,
      modelOverrideSource: "user",
    });
    await expect(
      observeReplySelection(
        {
          name: `next turn after /model ${directiveRaw}`,
          ctx: discordCtx,
          child: reloadedAfterSelect,
          modelByChannel: { discord: { "*": wildcardLabel } },
        },
        sessionKey,
      ),
    ).resolves.toEqual(turn.turnModelVerdict(turn.TURN_MODEL_DEFAULT_REF));
  }

  // Explicit /model default clears the override so the next turn reverts to the Discord wildcard.
  const current = expectDefined(
    loadSessionEntry({ storePath, sessionKey }),
    "session before reset",
  );
  const resetResolved = await resolveModelSelectionFromDirective({
    directives: parseInlineSessionDirectives("/model default"),
    cfg,
    agentDir: state.workspaceDir,
    defaultProvider: turn.TURN_MODEL_DEFAULT_REF.provider,
    defaultModel: turn.TURN_MODEL_DEFAULT_REF.model,
    primaryProvider: turn.TURN_MODEL_CHANNEL_REF.provider,
    primaryModel: turn.TURN_MODEL_CHANNEL_REF.model,
    aliasIndex,
    allowedModelKeys: modelPolicy.allowedKeys,
    modelPolicy,
    agentId: "main",
  });
  const resetSelection = expectDefined(
    resetResolved.modelSelection,
    "selection for /model default",
  );
  expect(resetSelection).toMatchObject({
    ...turn.TURN_MODEL_CHANNEL_REF,
    isDefault: true,
    resetToDefault: true,
  });
  applyModelOverrideToSessionEntry({
    entry: current,
    selection: resetSelection,
    explicitDefaultSelection: resetSelection.isDefault,
  });
  replaceSessionEntrySync({ storePath, sessionKey }, current);

  const reloadedAfterReset = expectDefined(
    loadSessionEntry({ storePath, sessionKey }),
    "reloaded session after /model default reset",
  );
  expect(reloadedAfterReset.providerOverride).toBeUndefined();
  expect(reloadedAfterReset.modelOverride).toBeUndefined();
  expect(reloadedAfterReset.modelOverrideSource).toBe("default");
  await expect(
    observeReplySelection(
      {
        name: "next turn after /model default reset under wildcard",
        ctx: discordCtx,
        child: reloadedAfterReset,
        modelByChannel: { discord: { "*": wildcardLabel } },
      },
      sessionKey,
    ),
  ).resolves.toEqual(turn.turnModelVerdict(turn.TURN_MODEL_CHANNEL_REF));
});

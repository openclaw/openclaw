import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { testing as cliBackendsTesting } from "../../agents/cli-backends.test-support.js";
import type { ModelCatalogSnapshot } from "../../agents/model-catalog.types.js";
import * as preparedModelCatalog from "../../agents/prepared-model-catalog.js";
import type { OpenClawConfig } from "../../config/config.js";
import {
  deleteSessionEntryLifecycle,
  loadExactSessionEntry,
  loadSessionEntry,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import {
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
} from "../../state/openclaw-agent-db.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { normalizeSessionDeliveryState } from "../../utils/delivery-context.shared.js";
import { getReplyPayloadMetadata } from "../reply-payload.js";
import { markCompleteReplyConfig } from "./get-reply-fast-path.test-support.js";
import {
  createNativeModelCatalog,
  createNativeSlashFixture,
  nativeCommand as buildNativeCommandCtx,
} from "./get-reply-native-slash-fast-path.test-fixtures.js";
import { buildTestCtx } from "./test-ctx.js";
import type { TypingController } from "./typing.js";

const { afterPersist, beforePersist, handleCommandsMock, buildStatusReplyMock } = vi.hoisted(
  () => ({
    afterPersist: vi.fn(async () => {}),
    beforePersist: vi.fn(async () => {}),
    handleCommandsMock: vi.fn(),
    buildStatusReplyMock: vi.fn(),
  }),
);

vi.mock("./session-entry-persistence.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./session-entry-persistence.js")>();
  return {
    ...actual,
    persistReplySessionEntry: async (
      params: Parameters<typeof actual.persistReplySessionEntry>[0],
    ) => {
      await beforePersist();
      const result = await actual.persistReplySessionEntry(params);
      await afterPersist();
      return result;
    },
  };
});
vi.mock("../../agents/model-runtime-choice.js", () => ({
  preparePublishedModelRuntimeChoice: vi.fn<
    typeof import("../../agents/model-runtime-choice.js").preparePublishedModelRuntimeChoice
  >(async ({ runtimeId, preferredRuntimeId }) => ({
    kind: "ready",
    runtimeId: runtimeId ?? preferredRuntimeId ?? "openclaw",
    validate: () => undefined,
  })),
}));

vi.mock("./commands.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./commands.js")>()),
  handleCommands: (...args: unknown[]) => handleCommandsMock(...args),
}));

vi.mock("./commands-status.js", () => ({
  buildStatusReply: (...args: unknown[]) => buildStatusReplyMock(...args),
}));

const { maybeResolveNativeSlashCommandFastReply } =
  await import("./get-reply-native-slash-fast-path.js");

const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    for (const root of tempDirs.dirs) {
      await closeOpenClawAgentDatabasesAsync(root);
      closeOpenClawAgentDatabasesForTest(root);
    }
    cleanup();
  }),
);
afterEach(() => cliBackendsTesting.resetDepsForTest());

const runtimeCliBackends = [
  {
    id: "claude-cli",
    modelProvider: "anthropic",
    pluginId: "anthropic",
    config: { command: "claude" },
    bundleMcp: false,
  },
];

const createTypingController = (): TypingController =>
  createNativeSlashFixture("", maybeResolveNativeSlashCommandFastReply).typing;

function runTestNativeSlashFastReply(
  overrides: Parameters<ReturnType<typeof createNativeSlashFixture>["run"]>[0],
) {
  return createNativeSlashFixture("", maybeResolveNativeSlashCommandFastReply).run(overrides);
}

describe("maybeResolveNativeSlashCommandFastReply", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.stubEnv("OPENCLAW_TEST_FAST", "1");
    cliBackendsTesting.setDepsForTest({
      resolveRuntimeCliBackends: () => runtimeCliBackends,
      resolvePluginSetupCliBackend: () => {
        throw new Error("native command attempted synchronous CLI setup discovery");
      },
    });
    const catalogSnapshot: ModelCatalogSnapshot = {
      entries: createNativeModelCatalog(),
      routeVariants: [],
    };
    vi.spyOn(preparedModelCatalog, "loadPreparedModelCatalogSnapshot").mockResolvedValue(
      catalogSnapshot,
    );
    vi.spyOn(preparedModelCatalog, "loadProviderScopedThinkingCatalog").mockResolvedValue(
      catalogSnapshot.entries,
    );
    handleCommandsMock.mockReset();
    buildStatusReplyMock.mockReset();
    buildStatusReplyMock.mockResolvedValue({ text: "selected model status" });
  });

  async function resolveNativeDirectiveCommand(
    body: string,
    config?: OpenClawConfig,
    response: { shouldContinue: boolean; reply?: { text: string } } = { shouldContinue: true },
    preparedCatalog?: ModelCatalogSnapshot,
  ) {
    handleCommandsMock.mockResolvedValue(response);
    const typing = createTypingController();
    const resolvedConfig =
      config ??
      ({
        session: {
          store: path.join(tempDirs.make("openclaw-native-directive-"), "sessions.json"),
        },
      } as OpenClawConfig);
    const result = await runTestNativeSlashFastReply({
      ctx: buildNativeCommandCtx(body, {
        BodyForAgent: body,
        RawBody: body,
        Provider: "telegram",
        Surface: "telegram",
        GatewayClientScopes: ["operator.admin"],
        SessionKey: "telegram:slash:123",
        CommandTargetSessionKey: "agent:main:telegram:123",
      }),
      cfg: markCompleteReplyConfig(resolvedConfig),
      agentCfg: config?.agents?.defaults,
      typing,
      preparedModelCatalog: preparedCatalog,
    });

    return { result, typing, storePath: resolvedConfig.session?.store };
  }

  it.each(["[example] /help", "Ada: /help"])(
    "does not admit wrapped canonical text to the native fast path: %j",
    async (body) => {
      handleCommandsMock.mockResolvedValue({ shouldContinue: false, reply: { text: "help" } });
      const result = await runTestNativeSlashFastReply({
        ctx: buildNativeCommandCtx(body, { SenderName: "Ada" }),
        cfg: markCompleteReplyConfig({
          session: { store: path.join(tempDirs.make("openclaw-wrapped-native-"), "sessions.json") },
        }),
      });
      expect(result).toEqual({ handled: false });
      expect(handleCommandsMock).not.toHaveBeenCalled();
    },
  );

  it("persists a native exec node selection before model dispatch", async () => {
    const { result, storePath } = await resolveNativeDirectiveCommand(
      "/exec host=node node=worker-1",
    );

    expect(result).toMatchObject({
      handled: true,
      reply: { text: expect.stringContaining("Exec defaults set (host=node, node=worker-1).") },
    });
    expect(
      loadExactSessionEntry({
        sessionKey: "agent:main:telegram:123",
        storePath: storePath ?? "",
      })?.entry,
    ).toMatchObject({ execHost: "node", execNode: "worker-1" });
  });

  it.each([
    ["/queue Can you diagnose this?", 'Unrecognized queue mode "Can".'],
    ["/think about my deployment plan", 'Unrecognized thinking level "about".'],
    ["/verbose explain quantum computing", 'Unrecognized verbose level "explain".'],
    ["/trace banana please", 'Unrecognized trace level "banana".'],
    ["/fast bananas please", 'Unrecognized fast mode "bananas".'],
    ["/reasoning nonsense please", 'Unrecognized reasoning level "nonsense".'],
  ])("validates every native directive argument: %s", async (command, expected) => {
    const { result } = await resolveNativeDirectiveCommand(command);

    expect(result).toEqual({
      handled: true,
      reply: expect.objectContaining({ text: expect.stringContaining(expected) }),
    });
  });

  it.each([
    ["/queue collect please help", 'Unexpected argument "please" for /queue.'],
    ["/exec host=node please", 'Unexpected argument "please" for /exec.'],
    ["/model openai/gpt-5.5 -slow", 'Unexpected argument "-slow" for /model.'],
  ])("rejects trailing prose instead of dropping native command %s", async (command, expected) => {
    const { result } = await resolveNativeDirectiveCommand(command);

    expect(result).toEqual({
      handled: true,
      reply: expect.objectContaining({ text: expected }),
    });
  });

  it("pins a named default when the channel would otherwise use another model", async () => {
    const storePath = path.join(tempDirs.make("native-channel-model-"), "sessions.json");
    const target = { sessionKey: "agent:main:main", storePath };
    await replaceSessionEntry(target, {
      sessionId: "shared",
      updatedAt: Date.now(),
      delivery: normalizeSessionDeliveryState({ context: { channel: "discord" } }),
    });
    handleCommandsMock.mockResolvedValue({ shouldContinue: true });
    const result = await runTestNativeSlashFastReply({
      ctx: buildNativeCommandCtx("/model openai/gpt-5.5", {
        Provider: "telegram",
        Surface: "telegram",
        CommandTargetSessionKey: target.sessionKey,
      }),
      cfg: markCompleteReplyConfig({
        session: { store: storePath },
        agents: { defaults: { model: "openai/gpt-5.5" } },
        channels: { modelByChannel: { telegram: { "*": "anthropic/claude-fable-5" } } },
      }),
    });
    expect(result).toMatchObject({
      reply: { text: expect.stringContaining("Model set to openai/gpt-5.5") },
    });
    expect(loadSessionEntry(target)).toMatchObject({
      modelOverride: "gpt-5.5",
      modelOverrideSource: "user",
    });
  });

  it("applies native /model runtime and session options", async () => {
    const storePath = path.join(tempDirs.make("openclaw-native-model-options-"), "sessions.json");
    const { result } = await resolveNativeDirectiveCommand(
      `/model openai/gpt-5.5 --runtime codex -s`,
      {
        session: { store: storePath },
        agents: { defaults: { model: "openai/gpt-5.5", models: { "openai/gpt-5.5": {} } } },
      },
      { shouldContinue: true },
    );

    expect(result).toMatchObject({
      handled: true,
      reply: {
        text: "Session model reset to configured default (openai/gpt-5.5). Runtime set to codex for this session.",
      },
    });
    const sessionEntry = loadExactSessionEntry({
      sessionKey: "agent:main:telegram:123",
      storePath,
    })?.entry;
    expect(sessionEntry).toMatchObject({ agentRuntimeOverride: "codex" });
  });

  it.each([
    ["unquoted", "/model openrouter/free"],
    ["quoted", '/model "openrouter/free"'],
  ])("applies %s native model selection before agent continuation", async (_kind, command) => {
    const storePath = path.join(tempDirs.make("openclaw-native-quoted-model-"), "sessions.json");
    const modelCatalog: ModelCatalogSnapshot = {
      entries: [
        {
          provider: "openrouter",
          id: "free",
          name: "OpenRouter Free",
          api: "openai-completions",
          baseUrl: "http://127.0.0.1:11434",
          reasoning: false,
          contextWindow: 32768,
        },
      ],
      routeVariants: [],
    };
    const { result } = await resolveNativeDirectiveCommand(
      command,
      {
        session: { store: storePath },
        agents: { defaults: { models: { "openrouter/free": {} } } },
      },
      { shouldContinue: true },
      modelCatalog,
    );

    expect(result).toMatchObject({
      handled: true,
      reply: { text: expect.stringContaining("openrouter/free") },
    });
    expect(
      loadExactSessionEntry({ sessionKey: "agent:main:telegram:123", storePath })?.entry,
    ).toMatchObject({ providerOverride: "openrouter", modelOverride: "openrouter/free" });
  });

  it("applies native model selections using the admitted catalog without rediscovery", async () => {
    vi.stubEnv("OPENCLAW_TEST_FAST", "0");
    const storePath = path.join(tempDirs.make("openclaw-native-prepared-model-"), "sessions.json");
    vi.mocked(preparedModelCatalog.loadPreparedModelCatalogSnapshot).mockRejectedValue(
      new Error("native selection must not rediscover the prepared catalog"),
    );
    const { result } = await resolveNativeDirectiveCommand(
      "/model ollama/picker-secondary -s",
      { session: { store: storePath } },
      { shouldContinue: true },
      {
        entries: [
          {
            provider: "ollama",
            id: "picker-secondary",
            name: "Picker secondary",
            api: "ollama",
            baseUrl: "http://127.0.0.1:11434",
            reasoning: false,
            contextWindow: 32768,
          },
        ],
        routeVariants: [],
      },
    );

    expect(result).toMatchObject({
      handled: true,
      reply: { text: expect.stringContaining("ollama/picker-secondary") },
    });
    expect(
      loadExactSessionEntry({ sessionKey: "agent:main:telegram:123", storePath })?.entry,
    ).toMatchObject({ providerOverride: "ollama", modelOverride: "picker-secondary" });
    expect(preparedModelCatalog.loadPreparedModelCatalogSnapshot).not.toHaveBeenCalled();
    expect(preparedModelCatalog.loadProviderScopedThinkingCatalog).not.toHaveBeenCalled();
  });

  it("renders native status thinking for the pinned model and target agent", async () => {
    cliBackendsTesting.setDepsForTest({
      resolveRuntimeCliBackends: () => runtimeCliBackends,
      resolvePluginSetupCliBackend: ({ backend }) => {
        if (backend === "fixture" || backend === "openai") {
          return undefined;
        }
        throw new Error(`unexpected native status CLI backend lookup: ${backend}`);
      },
      resolvePluginSetupRegistry: () => {
        throw new Error("native status must not load the full CLI setup registry");
      },
    });
    const { buildStatusReplyParts } = await import("../../status/status-text.js");
    buildStatusReplyMock.mockImplementation(
      async (params: Parameters<typeof buildStatusReplyParts>[0]) =>
        buildStatusReplyParts({
          ...params,
          statusChannel: "telegram",
          resolvedHarness: "openclaw",
          pluginHealthLineOverride: "Plugins: test",
          modelAuthOverride: "api-key",
          activeModelAuthOverride: "api-key",
          includeTranscriptUsage: false,
        }),
    );
    vi.spyOn(preparedModelCatalog, "readPreparedModelCatalog").mockResolvedValue([
      { provider: "openai", id: "gpt-5.5", name: "Default model", reasoning: false },
      { provider: "fixture", id: "selected-model", name: "Selected model", reasoning: true },
    ]);
    const storePath = path.join(tempDirs.make("openclaw-native-status-thinking-"), "sessions.json");
    const sessionKey = "agent:main:telegram:123";
    await replaceSessionEntry(
      { agentId: "main", sessionKey, storePath },
      {
        sessionId: "pinned-model",
        updatedAt: Date.now(),
        providerOverride: "fixture",
        modelOverride: "selected-model",
        modelOverrideSource: "user",
      },
    );

    const { result } = await resolveNativeDirectiveCommand("/status", {
      session: { store: storePath },
      agents: {
        defaults: {
          model: "openai/gpt-5.5",
          models: {
            "openai/gpt-5.5": { params: { thinking: "off" } },
            "fixture/selected-model": { params: { thinking: "low" } },
          },
        },
        entries: {
          main: { models: { "fixture/selected-model": { params: { thinking: "high" } } } },
        },
      },
    });

    expect(result).toMatchObject({
      handled: true,
      reply: { text: expect.stringContaining("think high") },
    });
    const entry = loadExactSessionEntry({ sessionKey, storePath })?.entry;
    expect(entry).toMatchObject({
      providerOverride: "fixture",
      modelOverride: "selected-model",
    });
    expect(entry?.thinkingLevel).toBeUndefined();
  });

  it("marks native /compact terminal replies for delivery under message_tool_only (#90185)", async () => {
    const reply = {
      text: "⚙️ Compaction skipped: no real conversation messages yet • Context 12.1k",
    };
    const { result } = await resolveNativeDirectiveCommand("/compact", undefined, {
      shouldContinue: false,
      reply,
    });

    expect(result).toMatchObject({ handled: true, reply });
    if (!result.handled || !result.reply || Array.isArray(result.reply)) {
      throw new Error("expected single handled reply payload");
    }
    expect(getReplyPayloadMetadata(result.reply)?.deliverDespiteSourceReplySuppression).toBe(true);
  });

  it.each(["/btw", "/side"])(
    "keeps the target model and account after %s under a temporary policy",
    async (alias) => {
      await withOpenClawTestState({ label: "side-selection" }, async (state) => {
        const target = "agent:main:main";
        const fixture = createNativeSlashFixture(
          path.join(state.sessionsDir(), "sessions.json"),
          maybeResolveNativeSlashCommandFastReply,
        );
        const pins = {
          sessionId: "side-selection",
          providerOverride: "anthropic",
          modelOverride: "claude-fable-5",
          modelOverrideSource: "user",
          authProfileOverride: "anthropic:chosen",
          authProfileOverrideSource: "user",
        } as const;
        await state.writeAuthProfiles({
          version: 1,
          profiles: {
            [pins.authProfileOverride]: {
              type: "api_key",
              provider: "anthropic",
              key: "test-only",
            },
          },
        });
        await fixture.write({ ...pins, updatedAt: Date.now() }, target);
        expect(fixture.readExact(target)?.entry).toMatchObject(pins);
        const ask = async (allow: string[]): Promise<unknown> => {
          handleCommandsMock.mockResolvedValueOnce({
            shouldContinue: false,
            reply: { text: "Done" },
          });
          const result = await fixture.run({
            ctx: buildNativeCommandCtx(`${alias} what changed?`, {
              SessionKey: "telegram:slash:123",
              CommandTargetSessionKey: target,
            }),
            agentDir: state.agentDir(),
            cfg: fixture.config(
              {
                agents: {
                  defaults: { model: { primary: "openai/gpt-5.5" }, modelPolicy: { allow } },
                },
              },
              { runtimeMode: "full" },
            ),
          });
          expect(result.handled).toBe(true);
          expect(fixture.readExact(target)?.entry).toMatchObject(pins);
          return handleCommandsMock.mock.lastCall?.[0];
        };
        expect(await ask(["openai/gpt-5.5"])).toMatchObject({
          provider: "openai",
          model: "gpt-5.5",
        });
        expect(await ask(["openai/gpt-5.5", "anthropic/claude-fable-5"])).toMatchObject({
          provider: "anthropic",
          model: pins.modelOverride,
          sessionEntry: pins,
        });
      });
    },
  );

  it.each([
    ["/context json", "/context json"],
    ["/btw what changed?", "/btw what changed?"],
    ["/side What does /status show?", "/btw What does /status show?"],
  ])("resolves the target model once for %s", async (body, normalized) => {
    handleCommandsMock.mockResolvedValueOnce({
      shouldContinue: false,
      reply: { text: "Done" },
    });

    const storePath = path.join(tempDirs.make("openclaw-native-override-"), "sessions.json");
    await replaceSessionEntry(
      { agentId: "main", sessionKey: "agent:main:main", storePath },
      {
        sessionId: "fable-session",
        updatedAt: Date.now(),
        providerOverride: "anthropic",
        modelOverride: "claude-fable-5",
        modelOverrideSource: "user",
        contextTokens: 1_000_000,
        agentRuntimeOverride: "claude-cli",
        thinkingLevel: "off",
      },
    );

    const typing = createTypingController();
    const onBlockReply = vi.fn();
    const result = await runTestNativeSlashFastReply({
      ctx: buildNativeCommandCtx(body, {
        SessionKey: "telegram:slash:123",
        CommandTargetSessionKey: "agent:main:main",
      }),
      cfg: markCompleteReplyConfig(
        {
          session: { store: storePath },
        } as OpenClawConfig,
        { runtimeMode: "full" },
      ),
      opts: { onBlockReply },
      typing,
    });

    expect(result.handled).toBe(true);
    expect(handleCommandsMock).toHaveBeenCalledOnce();
    const call = handleCommandsMock.mock.calls[0]?.[0] as
      | { model?: string; command?: { commandBodyNormalized?: string } }
      | undefined;
    expect(call?.model).toBe("claude-fable-5");
    expect(call?.command?.commandBodyNormalized).toBe(normalized);
    expect(call).toMatchObject({
      provider: "anthropic",
      contextTokens: 1_000_000,
      sessionKey: "agent:main:main",
    });
    expect(buildStatusReplyMock).not.toHaveBeenCalled();
    expect(onBlockReply).not.toHaveBeenCalled();
    expect(typing.cleanup).toHaveBeenCalledTimes(1);
  });

  it.each<{
    source: "auto" | "user";
    locked: boolean;
    expectedProvider: string;
    activeFallback?: boolean;
    transportAuthorized?: boolean;
    approvedByPolicy?: boolean;
    allowed?: string[];
    agentAllowed?: string[];
    targetAgentId?: string;
    agentCap?: number;
    overrideProvider?: string;
    overrideModel?: string;
    expectedContextTokens?: number;
  }>([
    { source: "auto", locked: false, expectedProvider: "openai" },
    { source: "auto", locked: false, activeFallback: true, expectedProvider: "anthropic" },
    {
      source: "user",
      locked: false,
      transportAuthorized: false,
      approvedByPolicy: true,
      expectedProvider: "anthropic",
    },
    {
      source: "user",
      locked: true,
      allowed: ["openai/*"],
      expectedProvider: "anthropic",
    },
    {
      source: "user",
      locked: false,
      allowed: ["openai/*"],
      agentAllowed: ["anthropic/claude-fable-5"],
      targetAgentId: "target",
      agentCap: 120_000,
      overrideProvider: "openai",
      overrideModel: "gpt-5.5",
      expectedProvider: "openai",
      expectedContextTokens: 200_000,
    },
  ])(
    "uses only user-selected or locked session overrides ($source, locked=$locked)",
    async (testCase) => {
      const { source, locked, expectedProvider } = testCase;
      const transportAuthorized = testCase.transportAuthorized ?? true;
      handleCommandsMock.mockResolvedValueOnce({
        shouldContinue: false,
        reply: { text: "compacted" },
      });
      const targetAgentId = testCase.targetAgentId ?? "main";
      const targetSessionKey = `agent:${targetAgentId}:main`;
      const storePath = path.join(tempDirs.make("openclaw-native-source-"), "sessions.json");
      await replaceSessionEntry(
        { agentId: targetAgentId, sessionKey: targetSessionKey, storePath },
        {
          sessionId: "selected-session",
          updatedAt: Date.now(),
          providerOverride: testCase.overrideProvider ?? "anthropic",
          modelOverride: testCase.overrideModel ?? "claude-fable-5",
          modelOverrideSource: source,
          modelSelectionLocked: locked,
          contextTokens: 1_000_000,
          thinkingLevel: "off",
          ...(testCase.activeFallback
            ? {
                modelOverrideFallbackOriginProvider: "openai",
                modelOverrideFallbackOriginModel: "gpt-5.5",
              }
            : {}),
        },
      );

      const result = await runTestNativeSlashFastReply({
        ctx: buildNativeCommandCtx("/compact", {
          CommandAuthorized: transportAuthorized,
          Provider: "telegram",
          Surface: "telegram",
          From: "telegram:approved-sender",
          SenderId: "approved-sender",
          SessionKey: "telegram:slash:123",
          CommandTargetSessionKey: targetSessionKey,
        }),
        cfg: markCompleteReplyConfig(
          {
            session: { store: storePath },
            ...(testCase.approvedByPolicy
              ? { commands: { allowFrom: { "*": ["approved-sender"] } } }
              : {}),
            ...(testCase.allowed
              ? {
                  agents: {
                    defaults: {
                      model: { primary: "openai/gpt-5.5" },
                      modelPolicy: { allow: testCase.allowed },
                    },
                    ...(testCase.agentAllowed
                      ? {
                          entries: {
                            [targetAgentId]: {
                              modelPolicy: { allow: testCase.agentAllowed },
                              contextTokens: testCase.agentCap,
                            },
                          },
                        }
                      : {}),
                  },
                }
              : {}),
          } as OpenClawConfig,
          { runtimeMode: "full" },
        ),
        agentId: targetAgentId,
        commandAuthorized: transportAuthorized,
      });

      expect(result.handled).toBe(true);
      expect(handleCommandsMock.mock.calls[0]?.[0]).toMatchObject({
        provider: expectedProvider,
        model: expectedProvider === "openai" ? "gpt-5.5" : "claude-fable-5",
        contextTokens:
          testCase.expectedContextTokens ?? (expectedProvider === "openai" ? 200_000 : 1_000_000),
      });
    },
  );

  function runTextSlash(route: Parameters<typeof buildTestCtx>[0], prefix: string) {
    const typing = createTypingController();
    const ctx = buildTestCtx({
      Body: "/export-trajectory bundle",
      BodyForCommands: "/export-trajectory bundle",
      CommandBody: "/export-trajectory bundle",
      CommandSource: "text",
      CommandAuthorized: true,
      ...route,
      CommandTurn: {
        kind: "text-slash",
        source: "text",
        authorized: true,
        commandName: "export-trajectory",
        body: "/export-trajectory bundle",
      },
    });

    const pending = runTestNativeSlashFastReply({
      ctx,
      cfg: markCompleteReplyConfig({
        session: {
          store: path.join(tempDirs.make(prefix), "sessions.json"),
        },
      } as OpenClawConfig),
      agentId: "dev",
      typing,
    });
    return { typing, pending };
  }

  it("handles authorized text slash commands before model dispatch", async () => {
    handleCommandsMock.mockResolvedValueOnce({
      shouldContinue: false,
      reply: { text: "Trajectory exports can include prompts." },
    });

    const { typing, pending } = runTextSlash(
      {
        SessionKey: "agent:dev:webchat",
        Provider: "webchat",
        Surface: "webchat",
        OriginatingChannel: "webchat",
        ChatType: "direct",
      },
      "openclaw-text-slash-",
    );
    const result = await pending;

    expect(handleCommandsMock).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      handled: true,
      reply: expect.objectContaining({
        text: "Trajectory exports can include prompts.",
      }),
    });
    if (!result.handled || !result.reply || Array.isArray(result.reply)) {
      throw new Error("expected single handled reply");
    }
    expect(getReplyPayloadMetadata(result.reply)?.deliverDespiteSourceReplySuppression).toBe(true);
    expect(typing.cleanup).toHaveBeenCalledTimes(1);
  });

  it("leaves external text slash commands on the canonical session path", async () => {
    const { typing, pending } = runTextSlash(
      {
        SessionKey: "agent:dev:telegram:group:123",
        Provider: "telegram",
        Surface: "telegram",
        ChatType: "group",
      },
      "openclaw-external-text-slash-",
    );
    const result = await pending;

    expect(result).toEqual({ handled: false });
    expect(handleCommandsMock).not.toHaveBeenCalled();
    expect(typing.cleanup).not.toHaveBeenCalled();
  });

  it.each([
    { commandName: "config show", authorized: false },
    { commandName: "compact", authorized: true, deniedByPolicy: true },
  ])("rejects unauthorized native /$commandName before model selection", async (testCase) => {
    const { commandName, authorized } = testCase;
    const storePath = path.join(
      tempDirs.make("openclaw-native-slash-unauthorized-"),
      "sessions.json",
    );
    const sessionKey = "agent:main:telegram:slash:unauthorized";
    handleCommandsMock.mockResolvedValueOnce({
      shouldContinue: false,
      reply: { text: "You are not authorized to use this command." },
    });

    const result = await runTestNativeSlashFastReply({
      ctx: buildNativeCommandCtx(`/${commandName}`, {
        CommandAuthorized: authorized,
        Provider: "telegram",
        Surface: "telegram",
        From: "telegram:denied-sender",
        SenderId: "denied-sender",
        CommandTargetSessionKey: sessionKey,
      }),
      cfg: markCompleteReplyConfig({
        session: { store: storePath },
        ...("deniedByPolicy" in testCase
          ? { commands: { allowFrom: { "*": ["approved-sender"] } } }
          : {}),
      } as OpenClawConfig),
      commandAuthorized: authorized,
    });

    expect(result).toEqual({
      handled: true,
      reply: expect.objectContaining({ text: "You are not authorized to use this command." }),
    });
    expect(handleCommandsMock).toHaveBeenCalledOnce();
    expect(handleCommandsMock.mock.calls[0]?.[0]).toMatchObject({
      provider: "openai",
      model: "gpt-5.5",
      command: { isAuthorizedSender: false },
    });
    if (!authorized) {
      expect(loadExactSessionEntry({ sessionKey, storePath })).toBeUndefined();
    }
  });

  it("does not mutate an archived session during native command initialization", async () => {
    const storePath = path.join(tempDirs.make("openclaw-native-slash-archived-"), "sessions.json");
    const sessionKey = "agent:main:main";
    const archivedEntry = {
      sessionId: "archived-session",
      updatedAt: 1,
      lastInteractionAt: 1,
      archivedAt: 2,
      channel: "telegram",
    };
    await replaceSessionEntry({ sessionKey, storePath }, archivedEntry as SessionEntry);
    const persistedArchivedEntry = loadExactSessionEntry({ sessionKey, storePath })?.entry;

    afterPersist.mockClear();
    const result = await runTestNativeSlashFastReply({
      ctx: buildNativeCommandCtx("/compact", {
        Provider: "telegram",
        CommandTargetSessionKey: sessionKey,
      }),
      cfg: markCompleteReplyConfig({ session: { store: storePath } } as OpenClawConfig),
    });

    expect(result).toEqual({
      handled: true,
      reply: expect.objectContaining({ text: expect.stringContaining("is archived") }),
    });
    if (!result.handled || !result.reply || Array.isArray(result.reply)) {
      throw new Error("expected single handled reply");
    }
    expect(getReplyPayloadMetadata(result.reply)?.deliverDespiteSourceReplySuppression).toBe(true);
    expect(handleCommandsMock).not.toHaveBeenCalled();
    expect(loadExactSessionEntry({ sessionKey, storePath })?.entry).toEqual(persistedArchivedEntry);
    expect(afterPersist).toHaveBeenCalledTimes(1);
  });

  it.each(["empty", "existing"])(
    "starts the command once in the chat that replaced an %s one",
    async (before) => {
      const storePath = path.join(tempDirs.make("openclaw-native-slash-race-"), "sessions.json");
      const sessionKey = "agent:main:main";
      const save = (sessionId: string) =>
        replaceSessionEntry({ sessionKey, storePath }, { sessionId, updatedAt: 1 });
      if (before === "existing") {
        await save("first");
      }
      beforePersist.mockImplementationOnce(async () => {
        await save("current");
      });
      handleCommandsMock.mockResolvedValueOnce({ shouldContinue: false, reply: { text: "ok" } });

      const result = await runTestNativeSlashFastReply({
        ctx: buildNativeCommandCtx("/compact", { CommandTargetSessionKey: sessionKey }),
        cfg: markCompleteReplyConfig({ session: { store: storePath } } as OpenClawConfig),
      });

      expect(result).toMatchObject({ handled: true, reply: { text: "ok" } });
      expect(handleCommandsMock).toHaveBeenCalledTimes(1);
      expect(handleCommandsMock.mock.calls[0]?.[0]).toMatchObject({
        sessionEntry: { sessionId: "current" },
      });
      expect(loadSessionEntry({ sessionKey, storePath })?.sessionId).toBe("current");
    },
  );

  it.each(["first", "replacement"])("doesn't recreate a deleted %s chat", async (deleted) => {
    const storePath = path.join(tempDirs.make("openclaw-native-slash-gone-"), "sessions.json");
    const scope = { sessionKey: "agent:main:discord:channel:1", storePath };
    await replaceSessionEntry(scope, { sessionId: "first", updatedAt: 1 });
    const remove = async () => {
      await deleteSessionEntryLifecycle({
        storePath,
        target: { canonicalKey: scope.sessionKey, storeKeys: [scope.sessionKey] },
        archiveTranscript: false,
      });
    };
    if (deleted === "replacement") {
      beforePersist.mockImplementationOnce(() =>
        replaceSessionEntry(scope, { sessionId: "replacement", updatedAt: 1 }).then(() => {}),
      );
      afterPersist.mockImplementationOnce(remove);
    } else {
      beforePersist.mockImplementationOnce(remove);
    }

    const result = await runTestNativeSlashFastReply({
      ctx: buildNativeCommandCtx("/compact", { CommandTargetSessionKey: scope.sessionKey }),
      cfg: markCompleteReplyConfig({ session: { store: storePath } } as OpenClawConfig),
    });

    expect(result).toMatchObject({ reply: { text: expect.stringContaining("was deleted") } });
    expect(handleCommandsMock).not.toHaveBeenCalled();
    expect(loadExactSessionEntry(scope)).toBeUndefined();
  });

  it("leaves the replacement chat alone when the command was canceled", async () => {
    const storePath = path.join(tempDirs.make("openclaw-native-slash-cancel-"), "sessions.json");
    const scope = { sessionKey: "agent:main:main", storePath };
    const abort = new AbortController();
    beforePersist.mockImplementationOnce(async () => {
      await replaceSessionEntry(scope, { sessionId: "replacement", updatedAt: 1 });
      abort.abort();
    });

    await expect(
      runTestNativeSlashFastReply({
        ctx: buildNativeCommandCtx("/compact", { CommandTargetSessionKey: scope.sessionKey }),
        cfg: markCompleteReplyConfig({ session: { store: storePath } } as OpenClawConfig),
        opts: { abortSignal: abort.signal },
      }),
    ).rejects.toThrow();

    expect(handleCommandsMock).not.toHaveBeenCalled();
    expect(loadExactSessionEntry(scope)?.entry).toMatchObject({
      sessionId: "replacement",
      updatedAt: 1,
    });
  });

  it("doesn't move a command bound to one chat into its replacement", async () => {
    const storePath = path.join(tempDirs.make("openclaw-native-slash-bound-"), "sessions.json");
    const scope = { sessionKey: "agent:main:main", storePath };
    await replaceSessionEntry(scope, { sessionId: "bound", updatedAt: 1 });
    beforePersist.mockImplementationOnce(async () => {
      await replaceSessionEntry(scope, { sessionId: "replacement", updatedAt: 1 });
    });

    const result = await runTestNativeSlashFastReply({
      ctx: buildNativeCommandCtx("/compact", { CommandTargetSessionKey: scope.sessionKey }),
      cfg: markCompleteReplyConfig({ session: { store: storePath } } as OpenClawConfig),
      opts: { expectedExistingSessionId: "bound" },
    });

    expect(result).toMatchObject({ reply: { text: expect.stringContaining("session replaced") } });
    expect(handleCommandsMock).not.toHaveBeenCalled();
    expect(loadExactSessionEntry(scope)?.entry).toMatchObject({
      sessionId: "replacement",
      updatedAt: 1,
    });
  });

  it("persists fast-path session initialization before command mutation", async () => {
    const storePath = path.join(tempDirs.make("openclaw-native-slash-init-"), "sessions.json");
    const sessionKey = "agent:main:main";
    await replaceSessionEntry({ sessionKey, storePath }, {
      sessionId: "session-1",
      updatedAt: 1,
      lastInteractionAt: 1,
    } as SessionEntry);
    handleCommandsMock.mockImplementationOnce(async (params: { sessionEntry?: unknown }) => {
      const persisted = loadSessionEntry({ sessionKey, storePath });
      const initialized = {
        sessionId: "session-1",
        sessionStartedAt: 100,
        updatedAt: 100,
        lastInteractionAt: 100,
      };
      expect(params.sessionEntry).toMatchObject(initialized);
      expect(persisted).toMatchObject(initialized);
      expect(persisted).not.toHaveProperty("channel");
      return { shouldContinue: false, reply: { text: "ok" } };
    });
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(100);

    try {
      await runTestNativeSlashFastReply({
        ctx: buildNativeCommandCtx("/compact", {
          Provider: "telegram",
          CommandTargetSessionKey: sessionKey,
        }),
        cfg: markCompleteReplyConfig({ session: { store: storePath } } as OpenClawConfig),
      });
    } finally {
      nowSpy.mockRestore();
    }

    expect(handleCommandsMock).toHaveBeenCalledTimes(1);
  });
});

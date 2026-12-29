import fs from "node:fs";
import path from "node:path";
import { withTempHome } from "openclaw/plugin-sdk/test-env";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { normalizeTestText } from "../../../test/helpers/normalize-text.js";
import { saveAuthProfileStore } from "../../agents/auth-profiles/store-runtime.js";
import type { AuthProfileCredential } from "../../agents/auth-profiles/types.js";
import {
  createClaudeCliBackends,
  testing as cliBackendsTesting,
} from "../../agents/cli-backends.test-support.js";
import { clearAgentHarnesses, registerAgentHarness } from "../../agents/harness/registry.js";
import type { AgentHarness } from "../../agents/harness/types.js";
import {
  seedSubagentRunForReadTest,
  resetSubagentRegistryForTests,
} from "../../agents/subagents/registry/subagent-registry.test-helpers.js";
import { withActiveStatusModelIdentity } from "../../agents/tools/session-status-model.js";
import type { OpenClawConfig } from "../../config/config.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import type { ModelDefinitionConfig } from "../../config/types.models.js";
import * as logger from "../../logger.js";
import { createEmptyPluginSetupRegistry } from "../../plugins/setup-registry.test-support.js";
import { applyModelOverrideToSessionEntry } from "../../sessions/model-overrides.js";
import { prepareSessionParticipantInput } from "../../sessions/session-participant-input.js";
import { connectUserModelAccount } from "../../state/user-model-accounts.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import * as statusText from "../../status/status-text.js";
import { expectText } from "../../test-utils/text-assertions.js";
import { buildStatusPluginsReply, buildStatusReply, buildStatusText } from "./commands-status.js";
import { buildKiraStatusReply, buildStatusReplyForTest } from "./commands-status.test-support.js";
import { baseCommandTestConfig, buildCommandTestParams } from "./commands.test-harness.js";

type LoadProviderUsageSummary =
  typeof import("../../infra/provider-usage.js").loadProviderUsageSummary;

const providerUsageMock = vi.hoisted(() => ({
  loadProviderUsageSummary: vi.fn<LoadProviderUsageSummary>(async () => ({
    updatedAt: Date.now(),
    providers: [],
  })),
}));
const activeProviderThinkingMock = vi.hoisted(() => ({
  resolveThinkingProfile: vi.fn<
    typeof import("../../plugins/provider-thinking-active.js").resolveActiveProviderThinkingProfile
  >(() => undefined),
}));
type StatusPluginHealthSnapshot =
  import("../../status/status-plugin-health.js").StatusPluginHealthSnapshot;

const pluginHealthRuntimeMock = vi.hoisted(() => {
  const emptySnapshot = (): StatusPluginHealthSnapshot => ({
    plugins: [],
    diagnostics: [],
    contextEngineQuarantines: [],
    runtimeToolQuarantines: [],
    channelPluginFailures: [],
  });
  return {
    emptySnapshot,
    collectInstalledPluginHealthSnapshot: vi.fn(async () => emptySnapshot()),
    collectRuntimePluginHealthSnapshot: vi.fn(emptySnapshot),
  };
});

vi.mock("../../infra/provider-usage.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/provider-usage.js")>()),
  loadProviderUsageSummary: providerUsageMock.loadProviderUsageSummary,
}));

vi.mock("../../plugins/provider-thinking-active.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/provider-thinking-active.js")>()),
  resolveActiveProviderThinkingProfile: activeProviderThinkingMock.resolveThinkingProfile,
}));

vi.mock("../../status/status-plugin-health.runtime.js", () => pluginHealthRuntimeMock);

vi.mock("../../agents/harness/builtin-openclaw.js", () => ({
  createOpenClawAgentHarness: () => ({
    id: "openclaw",
    label: "OpenClaw Default",
    supports: () => ({ supported: true, priority: 0 }),
    runAttempt: async () => {
      throw new Error("not used in status tests");
    },
  }),
}));

const baseCfg = baseCommandTestConfig;
const expectedCodexRuntimeUsageAuth = [
  {
    provider: "openai",
    token: "codex-app-server",
    hookProvider: "codex",
    authProfileId: "openai:status",
  },
];
const codexStatusModel: ModelDefinitionConfig = {
  id: "gpt-5.5",
  name: "GPT-5.5",
  reasoning: true,
  input: ["text", "image"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 1_050_000,
  contextTokens: 1_000_000,
  maxTokens: 128_000,
};

type StatusTextParams = Parameters<typeof buildStatusText>[0];

const statusDefaults = {
  cfg: baseCfg,
  sessionEntry: { sessionId: "status-session", updatedAt: 0 },
  provider: "openai",
  model: "gpt-5.5",
  contextTokens: 32_000,
  sessionKey: "agent:main:main",
  parentSessionKey: "agent:main:main",
  sessionScope: "per-sender",
  statusChannel: "mobilechat",
  resolvedFastMode: false,
  resolvedVerboseLevel: "off",
  resolvedReasoningLevel: "off",
  resolveDefaultThinkingLevel: async () => undefined,
  isGroup: false,
  defaultGroupActivation: () => "mention",
} satisfies Partial<StatusTextParams>;

async function renderStatus(params: Partial<StatusTextParams>) {
  return normalizeTestText(await buildStatusText({ ...statusDefaults, ...params }));
}

function expectSelectedUsage(text: string, extra: string[] = []) {
  expectText(
    text,
    [
      "Model: openai/gpt-5.5",
      "pinned session; config primary deepseek/deepseek-v4-flash",
      "clear /model default",
      "Usage: 5h 91% left",
      ...extra,
    ],
    ["Usage: Balance ¥42.50"],
  );
  expect(providerUsageMock.loadProviderUsageSummary).toHaveBeenCalledWith(
    expect.objectContaining({ providers: ["openai"] }),
  );
}

function pluginsReply(enabled: boolean) {
  return buildStatusPluginsReply(
    buildCommandTestParams("/status plugins", {
      ...baseCfg,
      commands: { text: true, plugins: enabled },
    }),
  );
}

const codexRuntimeConfig = {
  ...baseCfg,
  agents: { defaults: { models: { "openai/gpt-5.5": { agentRuntime: { id: "codex" } } } } },
} satisfies OpenClawConfig;
const deepseekConfig = {
  ...baseCfg,
  agents: { defaults: { model: "deepseek/deepseek-v4-flash" } },
} satisfies OpenClawConfig;
const kiraConfig = {
  session: { mainKey: "main", scope: "per-sender" },
  agents: { defaults: { model: "openai/gpt-5.4" } },
  channels: { whatsapp: { allowFrom: ["*"] } },
} satisfies OpenClawConfig;

function mockSelectedProviderUsage() {
  const resetAt = (Math.floor(Date.now() / 1000) + 60 * 60) * 1000;
  providerUsageMock.loadProviderUsageSummary.mockImplementation(
    async ({ providers = [] } = {}) => ({
      updatedAt: Date.now(),
      providers: providers.map((provider) =>
        provider === "openai"
          ? { provider, displayName: "OpenAI", windows: [{ label: "5h", usedPercent: 9, resetAt }] }
          : { provider, displayName: "DeepSeek", windows: [], summary: "Balance ¥42.50" },
      ),
    }),
  );
}

function registerStatusCodexHarness(): void {
  const codexProviders = new Set(["codex", "openai"]);
  const harness: AgentHarness = {
    id: "codex",
    label: "Codex",
    autoSelection: { providerIds: [...codexProviders] },
    supports: (ctx) =>
      codexProviders.has(ctx.provider.trim().toLowerCase())
        ? { supported: true, priority: 100 }
        : { supported: false },
    runAttempt: async () => {
      throw new Error("not used in status tests");
    },
  };
  registerAgentHarness(harness, { ownerPluginId: "codex" });
}

function saveStatusTestAuthProfiles(dir: string, includeOtherProviders = false): void {
  const agentDir = path.join(dir, ".openclaw", "agents", "main", "agent");
  fs.mkdirSync(agentDir, { recursive: true });
  saveAuthProfileStore(
    {
      version: 1,
      profiles: {
        "openai:status": {
          type: "oauth",
          provider: "openai",
          access: "access-token",
          refresh: "refresh-token",
          expires: Date.now() + 60 * 60_000,
        },
        ...(includeOtherProviders
          ? {
              "google:work": {
                type: "api_key",
                provider: "google",
                key: "test-key",
              } satisfies AuthProfileCredential,
              "anthropic:work": {
                type: "api_key",
                provider: "anthropic",
                key: "anthropic-api-key",
              } satisfies AuthProfileCredential,
            }
          : {}),
      },
    },
    agentDir,
    { filterExternalAuthProfiles: false, syncExternalCli: false },
  );
}

afterEach(() => {
  clearRuntimeConfigSnapshot();
  cliBackendsTesting.resetDepsForTest();
  clearAgentHarnesses();
  providerUsageMock.loadProviderUsageSummary.mockReset().mockResolvedValue({
    updatedAt: Date.now(),
    providers: [],
  });
  activeProviderThinkingMock.resolveThinkingProfile.mockReset().mockReturnValue(undefined);
  pluginHealthRuntimeMock.collectInstalledPluginHealthSnapshot
    .mockReset()
    .mockImplementation(async () => pluginHealthRuntimeMock.emptySnapshot());
  pluginHealthRuntimeMock.collectRuntimePluginHealthSnapshot
    .mockReset()
    .mockImplementation(pluginHealthRuntimeMock.emptySnapshot);
});

describe("buildStatusReply subagent summary", () => {
  beforeEach(async () => {
    setRuntimeConfigSnapshot(baseCfg);
    cliBackendsTesting.setDepsForTest({
      resolvePluginSetupRegistry: () => createEmptyPluginSetupRegistry(),
      resolveRuntimeCliBackends: () => [
        {
          id: "claude-cli",
          pluginId: "claude-cli",
          modelProvider: "anthropic",
          config: { command: "claude" },
          bundleMcp: false,
        },
      ],
    });
    await resetSubagentRegistryForTests({ persist: false });
  });

  afterEach(async () => {
    await resetSubagentRegistryForTests({ persist: false });
  });

  it("counts ended orchestrators with active descendants as active", async () => {
    const parentKey = "agent:main:subagent:status-ended-parent";
    seedSubagentRunForReadTest({
      runId: "run-status-ended-parent",
      childSessionKey: parentKey,
      task: "status orchestrator",
      createdAt: Date.now() - 120_000,
      startedAt: Date.now() - 120_000,
      endedAt: Date.now() - 110_000,
      outcome: { status: "ok" },
    });
    seedSubagentRunForReadTest({
      runId: "run-status-active-child",
      childSessionKey: "agent:main:subagent:status-ended-parent:subagent:child",
      requesterSessionKey: parentKey,
      requesterDisplayKey: "subagent:status-ended-parent",
      task: "status child still running",
      createdAt: Date.now() - 60_000,
      startedAt: Date.now() - 60_000,
    });

    const reply = await buildStatusReplyForTest({});

    expect(reply?.text).toContain("🤖 Subagents: 1 active");
  });

  it("gates /status plugins behind the plugin command flag", async () => {
    const reply = await pluginsReply(false);

    expect(reply?.text).toBe(
      "⚠️ /status plugins is disabled. Set commands.plugins=true to enable.",
    );
    expect(pluginHealthRuntimeMock.collectInstalledPluginHealthSnapshot).not.toHaveBeenCalled();
  });

  it("does not read a legacy native credential file from an SDK status render", async () => {
    registerStatusCodexHarness();

    await withTempHome(
      async (dir) => {
        const agentDir = path.join(dir, ".openclaw", "agents", "main", "agent");
        const codexHome = path.join(agentDir, "codex-home");
        fs.mkdirSync(codexHome, { recursive: true });
        fs.writeFileSync(
          path.join(codexHome, "auth.json"),
          JSON.stringify({
            auth_mode: "chatgpt",
            tokens: { access_token: "codex-access-token", refresh_token: "codex-refresh-token" },
          }),
          "utf-8",
        );

        const text = await renderStatus({ cfg: codexRuntimeConfig });
        expectText(
          text,
          ["Model: openai/gpt-5.5", "Runtime: OpenAI Codex", "api-key (env: OPENAI_API_KEY)"],
          ["oauth (codex-cli)"],
        );
      },
      { env: { OPENAI_API_KEY: "status-env-key-placeholder", OPENAI_OAUTH_TOKEN: undefined } },
    );
  });

  it("reads a personal allowance only for the linked participant in a private chat", async () => {
    await withTempHome(async () => {
      const owner = ensureProfileForEmail("owner@example.test");
      const other = ensureProfileForEmail("other@example.test");
      const { authProfileId } = connectUserModelAccount({
        ownerProfileId: owner.id,
        credential: {
          type: "oauth",
          provider: "openai",
          access: "fixture-access",
          refresh: "fixture-refresh",
          expires: Date.now() + 3_600_000,
        },
        assertCurrent() {},
      });
      const status = async (id: string, isGroup = false) => {
        const input = buildCommandTestParams("/status", baseCfg);
        prepareSessionParticipantInput(input.ctx, { type: "profile", id });
        const reply = await buildStatusReply({
          ...input,
          ...statusDefaults,
          isGroup,
          resolvedHarness: "openclaw",
          sessionEntry: {
            ...statusDefaults.sessionEntry,
            authProfileOverride: authProfileId,
            authProfileOverrideSource: "user",
          },
        });
        return reply?.text;
      };
      mockSelectedProviderUsage();
      expect.soft(await status(other.id)).not.toContain("5h 91% left");
      expect.soft(await status(owner.id, true)).not.toContain("5h 91% left");
      expect.soft(providerUsageMock.loadProviderUsageSummary).not.toHaveBeenCalled();
      const text = await status(owner.id);
      expect(text).toContain("oauth (personal account)");
      expect(text).toContain("5h 91% left");
      const [call] = providerUsageMock.loadProviderUsageSummary.mock.calls.at(-1) ?? [];
      expect(call?.requiredAuthProfileId).toBe(authProfileId);
      expect(Object.keys(call?.authStore?.profiles ?? {})).toEqual([authProfileId]);
    });
  });

  it("uses the first turn's automatic Claude account when status is the first command", async () => {
    await withTempHome(async (dir) => {
      const profileId = "anthropic:work";
      const agentDir = path.join(dir, ".openclaw", "agents", "main", "agent");
      saveAuthProfileStore(
        {
          version: 1,
          profiles: { [profileId]: { type: "token", provider: "anthropic", token: "fixture-b" } },
        },
        agentDir,
      );
      const text = await renderStatus({
        cfg: { auth: { order: { anthropic: [profileId] } } },
        provider: "anthropic",
        model: "claude-sonnet-5",
        resolvedHarness: "claude-cli",
      });
      expectText(text, ["token (anthropic:work)", "quota unavailable for the selected account"]);
      expect(providerUsageMock.loadProviderUsageSummary).toHaveBeenCalledWith(
        expect.objectContaining({ requiredAuthProfileId: profileId }),
      );
    });
  });

  it("reports the resumed native Claude account despite an automatic saved-token preference", async () => {
    providerUsageMock.loadProviderUsageSummary.mockImplementation(async (options) => ({
      updatedAt: Date.now(),
      providers:
        options?.requiredAuthProfileId === "anthropic:claude-cli"
          ? [
              {
                provider: "anthropic",
                displayName: "Claude",
                windows: [{ label: "5h", usedPercent: 89 }],
              },
            ]
          : [],
    }));
    const text = await renderStatus({
      provider: "anthropic",
      model: "claude-sonnet-5",
      resolvedHarness: "claude-cli",
      sessionEntry: {
        ...statusDefaults.sessionEntry,
        authProfileOverride: "anthropic:work",
        authProfileOverrideSource: "auto",
        cliSessionBindings: { "claude-cli": { sessionId: "native-conversation" } },
      },
    });
    expectText(text, ["native (claude-cli)", "5h 11% left"], ["anthropic:work"]);
  });

  it.each([undefined, "google:work", "anthropic:work"])(
    "binds Codex usage to the displayed account with override %s",
    async (authProfileOverride) => {
      registerStatusCodexHarness();
      providerUsageMock.loadProviderUsageSummary.mockResolvedValue({
        updatedAt: Date.now(),
        providers: [
          { provider: "openai", displayName: "OpenAI", windows: [{ label: "5h", usedPercent: 9 }] },
        ],
      });

      await withTempHome(async (dir) => {
        saveStatusTestAuthProfiles(dir, true);

        const text = await renderStatus({
          cfg: codexRuntimeConfig,
          sessionEntry: {
            ...statusDefaults.sessionEntry,
            authProfileOverride,
          },
        });

        const providerUsageCall = providerUsageMock.loadProviderUsageSummary.mock.calls.find(
          ([params]) => params?.providers?.includes("openai"),
        );
        expect(text).toContain("oauth (openai:status)");
        expect(providerUsageCall?.[0]).toMatchObject({
          auth: expectedCodexRuntimeUsageAuth,
          requiredAuthProfileId: "openai:status",
        });
      });
    },
  );

  it.each([undefined, "openai:status"])(
    "uses native Codex quota in a user home despite a saved profile %s",
    async (authProfileOverride) => {
      registerStatusCodexHarness();
      mockSelectedProviderUsage();
      await withTempHome(async (dir) => {
        saveStatusTestAuthProfiles(dir, true);
        const text = await renderStatus({
          cfg: {
            ...codexRuntimeConfig,
            plugins: { entries: { codex: { config: { appServer: { homeScope: "user" } } } } },
          },
          sessionEntry: {
            ...statusDefaults.sessionEntry,
            authProfileOverride,
            authProfileOverrideSource: authProfileOverride ? "user" : undefined,
          },
        });
        expectText(text, ["native (codex)", "5h 91% left"], ["openai:status"]);
        const [call] = providerUsageMock.loadProviderUsageSummary.mock.calls[0] ?? [];
        expect(call?.requiredAuthProfileId).toBeUndefined();
        expect(call?.auth).toEqual([
          { provider: "openai", token: "codex-app-server", hookProvider: "codex" },
        ]);
      });
    },
  );

  it.each(["explicit switch", "reset to default"])(
    "uses the OpenClaw account after leaving native Codex via %s",
    async (change) => {
      const explicit = change === "explicit switch";
      registerStatusCodexHarness();
      mockSelectedProviderUsage();
      await withTempHome(async (dir) => {
        saveStatusTestAuthProfiles(dir, true);
        const text = await renderStatus({
          cfg: {
            ...baseCfg,
            agents: {
              defaults: {
                models: {
                  "openai/gpt-5.5": { agentRuntime: { id: explicit ? "codex" : "openclaw" } },
                },
              },
            },
            plugins: { entries: { codex: { config: { appServer: { homeScope: "user" } } } } },
          },
          sessionEntry: {
            ...statusDefaults.sessionEntry,
            agentHarnessId: "codex",
            agentRuntimeOverride: explicit ? "openclaw" : undefined,
            agentRuntimeOverrideSource: explicit ? "user" : undefined,
            authProfileOverride: "openai:status",
            authProfileOverrideSource: "user",
          },
        });
        expectText(text, ["oauth (openai:status)", "5h 91% left"], ["native (codex)"]);
        const [call] = providerUsageMock.loadProviderUsageSummary.mock.calls[0] ?? [];
        expect(call?.auth).toBeUndefined();
        expect(call?.requiredAuthProfileId).toBe("openai:status");
      });
    },
  );

  it("does not query an unrelated Codex account for a missing manual selection", async () => {
    registerStatusCodexHarness();
    await withTempHome(async (dir) => {
      saveStatusTestAuthProfiles(dir);
      const text = await renderStatus({
        cfg: codexRuntimeConfig,
        sessionEntry: {
          ...statusDefaults.sessionEntry,
          authProfileOverride: "openai:missing",
          authProfileOverrideSource: "user",
        },
      });
      expect(text).not.toContain("openai:status");
      expect(providerUsageMock.loadProviderUsageSummary).not.toHaveBeenCalled();
    });
  });

  it("uses the session-selected provider for /status usage when runtime state is stale", async () => {
    mockSelectedProviderUsage();

    const text = await renderStatus({
      cfg: deepseekConfig,
      sessionEntry: {
        sessionId: "sess-status-stale-runtime-selected-usage",
        updatedAt: 0,
        providerOverride: "openai",
        modelOverride: "gpt-5.5",
        modelOverrideSource: "user",
        modelProvider: "deepseek",
        model: "deepseek-v4-flash",
      },
      statusChannel: "telegram",
      provider: "deepseek",
      model: "deepseek-v4-flash",
      contextTokens: 1_000_000,
      modelAuthOverride: "oauth (openai:status)",
      activeModelAuthOverride: "api-key",
    });

    expectSelectedUsage(text);
  });

  it("uses provider-qualified model overrides for /status usage lookup", async () => {
    await withTempHome(
      async (dir) => {
        saveStatusTestAuthProfiles(dir);
        mockSelectedProviderUsage();
        const text = await renderStatus({
          cfg: {
            ...deepseekConfig,
            models: {
              providers: {
                openai: {
                  baseUrl: "https://chatgpt.com/backend-api/codex",
                  models: [{ ...codexStatusModel, contextWindow: 258_000, contextTokens: 258_000 }],
                },
              },
            },
            auth: { order: { openai: ["openai:status"] } },
          },
          sessionEntry: {
            sessionId: "sess-status-qualified-session-selected-usage",
            updatedAt: 0,
            modelOverride: "openai/gpt-5.5",
          },
          statusChannel: "telegram",
          provider: "deepseek",
          model: "deepseek-v4-flash",
          contextTokens: 1_000_000,
        });

        expectSelectedUsage(text, ["oauth (openai:status)", "Context: ?/258k"]);
      },
      { env: { OPENAI_API_KEY: undefined } },
    );
  });

  it("clamps off to the active provider's always-thinking level", async () => {
    activeProviderThinkingMock.resolveThinkingProfile.mockReturnValue({
      levels: [{ id: "max", label: "max" }],
      defaultLevel: "max",
    });

    const text = await renderStatus({
      sessionEntry: { sessionId: "sess-status-kimi-k3", updatedAt: 0, thinkingLevel: "off" },
      provider: "moonshot",
      model: "kimi-k3",
      contextTokens: 262_144,
      resolvedThinkLevel: "off",
      modelAuthOverride: "api-key",
      activeModelAuthOverride: "api-key",
    });

    expect(text).toContain("think max");
    expect(activeProviderThinkingMock.resolveThinkingProfile).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "moonshot",
        context: expect.objectContaining({ modelId: "kimi-k3" }),
      }),
    );
  });
});

describe("buildStatusReply error handling", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("delivers a fixed generic reply and logs details when status rendering throws", async () => {
    const logError = vi.spyOn(logger, "logError").mockImplementation(() => {});
    vi.spyOn(statusText, "buildStatusReplyParts").mockRejectedValue(
      new Error("Unexpected rendering error"),
    );
    const reply = await buildStatusReplyForTest({});

    expect(reply).toEqual({ text: "⚠️ Status: error rendering response" });
    expect(logError).toHaveBeenCalledWith(expect.stringContaining("Unexpected rendering error"));
  });

  it("returns a generic reply and logs details when plugin health collection fails", async () => {
    const logError = vi.spyOn(logger, "logError").mockImplementation(() => {});
    pluginHealthRuntimeMock.collectInstalledPluginHealthSnapshot.mockRejectedValueOnce(
      new Error("Cannot find module 'internal/path'"),
    );

    const reply = await pluginsReply(true);

    expect(reply?.text).toBe("⚠️ Plugins: health unavailable");
    expect(logError).toHaveBeenCalledWith(
      expect.stringContaining("Cannot find module 'internal/path'"),
    );
  });
});
it("shows per-agent thinkingDefault in the status card", async () => {
  await buildKiraStatusReply(kiraConfig);
  const cfg = {
    ...kiraConfig,
    agents: {
      ...kiraConfig.agents,
      entries: { kira: { model: "openai/gpt-5.4", thinkingDefault: "xhigh" } },
    },
  } satisfies OpenClawConfig;

  const reply = await buildKiraStatusReply(cfg);
  expect(reply?.text).toContain("think xhigh");
});

describe("status fallback policy", () => {
  const cfg: OpenClawConfig = {
    ...baseCfg,
    plugins: { enabled: false },
    agents: { defaults: { model: { primary: "origin/default", fallbacks: ["backup/rescue"] } } },
  };
  const pinned = {
    sessionId: "status-policy",
    updatedAt: 1,
    providerOverride: "child",
    modelOverride: "chosen",
    modelOverrideSource: "user" as const,
  };

  it("shows inherited child backups in order without changing the selected model", async () => {
    const entry = {
      ...pinned,
      spawnDepth: 1,
      modelOverrideFallbackOriginProvider: "child",
      modelOverrideFallbackOriginModel: "chosen",
    };
    const before = structuredClone(entry);
    const render = () =>
      renderStatus({
        cfg,
        sessionKey: "agent:main:subagent:status-policy",
        sessionEntry: entry,
        provider: "child",
        model: "chosen",
        resolvedHarness: "openclaw",
        modelAuthOverride: "api-key",
        activeModelAuthOverride: "api-key",
      });
    const text = await render();
    expect(text).toContain("Model: child/chosen");
    expect(text.match(/Fallback chain: ([^\n]+)/)?.[1]).toBe("backup/rescue");
    expect(text).not.toContain("pinned session");
    expect(text).not.toContain("child/default");
    expect(entry).toEqual(before);
    applyModelOverrideToSessionEntry({
      entry,
      selection: { provider: "child", model: "chosen", isDefault: false },
    });
    expect(await render()).not.toContain("Fallback chain:");
  });

  it("shows aliased backups for a human pin but keeps host status strict", async () => {
    const config: OpenClawConfig = {
      ...cfg,
      agents: {
        defaults: {
          ...cfg.agents!.defaults,
          models: { "backup/rescue": { alias: "rescue-route" } },
        },
        entries: { main: { model: { primary: "origin/default", fallbacks: ["rescue-route"] } } },
      },
    };
    const render = (kind: "external_user" | "internal_system") =>
      buildStatusReply({
        ...buildCommandTestParams("/status", config, { InputProvenance: { kind } }),
        sessionEntry: pinned,
        provider: "origin",
        model: "default",
        resolvedHarness: "openclaw",
        pluginHealthLineOverride: "",
        modelAuthOverride: "api-key",
        activeModelAuthOverride: "api-key",
        includeTranscriptUsage: false,
      });
    expect((await render("external_user"))?.text).toContain("Fallback chain: backup/rescue");
    expect((await render("internal_system"))?.text).not.toContain("Fallback chain:");
    const active = await renderStatus({
      cfg: config,
      sessionEntry: withActiveStatusModelIdentity(pinned, { provider: "backup", model: "rescue" }),
      fallbackSessionEntry: pinned,
      modelSelectionContext: "chat",
      resolvedHarness: "openclaw",
      modelAuthOverride: "api-key",
      activeModelAuthOverride: "api-key",
    });
    expect(active).toContain("Fallback chain: backup/rescue");
    expect(pinned.modelOverride).toBe("chosen");
  });

  it("keeps a same-primary CLI pin strict until an explicit reset to default", async () => {
    cliBackendsTesting.setDepsForTest({ resolveRuntimeCliBackends: createClaudeCliBackends });
    const config: OpenClawConfig = {
      ...cfg,
      agents: {
        defaults: {
          model: { primary: "claude-cli/chosen", fallbacks: ["backup/rescue"] },
        },
      },
    };
    const entry = { ...pinned, providerOverride: "claude-cli" };
    const render = () =>
      renderStatus({
        cfg: config,
        sessionEntry: entry,
        provider: "claude-cli",
        model: "chosen",
        resolvedHarness: "claude-cli",
        modelSelectionContext: "chat",
        modelAuthOverride: "native",
        activeModelAuthOverride: "native",
      });
    expect(await render()).not.toContain("Fallback chain:");
    applyModelOverrideToSessionEntry({
      entry,
      selection: { provider: "claude-cli", model: "chosen", isDefault: true },
      explicitDefaultSelection: true,
    });
    expect(entry.modelOverrideSource).toBe("default");
    expect(await render()).toContain("Fallback chain: backup/rescue");
  });
});

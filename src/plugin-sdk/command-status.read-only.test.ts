import "../test-utils/prepare-compiled-subprocesses.js";
import { describe, expect, it, vi } from "vitest";
import { model as modelDefinition } from "../agents/model-catalog-fixtures.test-support.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.sqlite-entry.js";
import { loadExactSessionEntryReadOnly } from "../config/sessions/session-accessor.sqlite-exact-read.js";
import { SESSION_TOTAL_TOKENS_VERSION } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { resolveDirectStatusReplyForSessionCore } from "./command-status.runtime.js";

// mock-isolation: Keep native plugin credentials and external CLI accounts outside this fixture.
vi.mock("../agents/auth-profiles.runtime.js", async () => {
  const { createExternalAuthRuntime } = await import("../agents/auth-profiles/external-auth.js");
  const { createAuthProfileStoreRuntime } = await import("../agents/auth-profiles/store.js");
  const runtime = createAuthProfileStoreRuntime(
    createExternalAuthRuntime(
      () => [],
      async (_params, run) => run(),
    ),
  );
  return {
    ensureAuthProfileStoreAsync: runtime.ensureAuthProfileStoreWithoutExternalProfilesAsync,
    prepareAuthProfileProvider: runtime.prepareAuthProfileProvider,
  };
});

// mock-isolation: Render auth labels from the real owned credential store without native CLI overlays.
vi.mock("../agents/auth-profiles/store-runtime.js", async () => {
  const { createExternalAuthRuntime } = await import("../agents/auth-profiles/external-auth.js");
  const { createAuthProfileStoreRuntime } = await import("../agents/auth-profiles/store.js");
  const runtime = createAuthProfileStoreRuntime(
    createExternalAuthRuntime(
      () => [],
      async (_params, run) => run(),
    ),
  );
  return {
    ...runtime,
    ensureAuthProfileStoreAsync: runtime.ensureAuthProfileStoreWithoutExternalProfilesAsync,
  };
});

vi.mock("../infra/provider-usage.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/provider-usage.js")>()),
  loadProviderUsageSummary: async () => ({ updatedAt: 1, providers: [] }),
}));

// mock-isolation: Model discovery is external I/O; selection and its live identity guard stay real.
vi.mock("../agents/model-catalog.runtime.js", () => ({
  loadPreparedModelCatalogSnapshot: async () => ({ entries: [], authoritative: true }),
  loadProviderScopedThinkingCatalog: async () => [],
}));

vi.mock("../plugins/current-plugin-metadata-snapshot.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/current-plugin-metadata-snapshot.js")>()),
  getCurrentPluginMetadataSnapshot: () => createPluginMetadataSnapshotFixture(),
}));

const model = "claude-opus-4-6";
const sessionKey = "agent:main:primary";
const cfg: OpenClawConfig = {
  agents: {
    ownership: "explicit",
    entries: { main: {} },
    defaults: {
      model: { primary: `anthropic/${model}`, fallbacks: ["openai/backup"] },
      models: { [`anthropic/${model}`]: {} },
      thinkingDefault: "off",
      reasoningDefault: "off",
    },
  },
  session: { mainKey: "primary" },
};

function directStatus(config = cfg) {
  return resolveDirectStatusReplyForSessionCore({
    cfg: config,
    sessionKey: "main",
    channel: "discord",
    senderIsOwner: true,
    isAuthorizedSender: true,
    isGroup: false,
    defaultGroupActivation: () => "mention",
  });
}

describe("direct status selection is read-only", () => {
  it.each([
    { source: "auto", available: true },
    { source: "auto", available: false },
    { source: "user", available: true },
    { source: "user", available: false },
  ] as const)(
    "renders an $source auth pin (available=$available) without changing it",
    async ({ source, available }) => {
      await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
        await state.writeConfig(cfg);
        setRuntimeConfigSnapshot(cfg);
        await state.writeAuthProfiles({
          version: 1,
          profiles: available
            ? {
                "anthropic:status": {
                  type: "api_key",
                  provider: "anthropic",
                  key: "synthetic-status-key",
                },
              }
            : {},
        });
        const target = { agentId: "main", sessionKey, env: state.env };
        replaceSessionEntrySync(target, {
          sessionId: "status-pinned-session",
          updatedAt: 1,
          modelProvider: "anthropic",
          model,
          authProfileOverride: "anthropic:status",
          authProfileOverrideSource: source,
        });
        const before = loadExactSessionEntryReadOnly(target)?.entry;
        expect(before?.authProfileOverride).toBe("anthropic:status");

        const result = await directStatus();

        expect(result?.text).toContain(`🧠 Model: anthropic/${model}`);
        expect(result?.text).toContain(`🧵 Session: ${sessionKey}`);
        expect(loadExactSessionEntryReadOnly(target)?.entry).toEqual(before);
      });
    },
  );

  it.each([false, true])(
    "separates the selected model from the last reply (channel override=%s)",
    async (channelOverride) => {
      await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
        const config: OpenClawConfig = {
          ...cfg,
          channels: channelOverride
            ? { modelByChannel: { discord: { "123": "openai/backup" } } }
            : undefined,
          models: {
            providers: {
              openai: {
                baseUrl: "https://backup.example.test",
                models: [modelDefinition("backup", "Backup", { contextWindow: 200_000 })],
              },
              anthropic: {
                baseUrl: "https://primary.example.test",
                models: [modelDefinition(model, model, { contextWindow: 1_048_576 })],
              },
            },
          },
        };
        await state.writeConfig(config);
        setRuntimeConfigSnapshot(config);
        replaceSessionEntrySync(
          { agentId: "main", sessionKey, env: state.env },
          {
            sessionId: "previous-answer",
            updatedAt: 1,
            groupId: "123",
            modelProvider: "openai",
            model: "backup",
            contextTokens: 1_048_576,
            totalTokens: 49_000,
            totalTokensFresh: true,
            totalTokensVersion: SESSION_TOTAL_TOKENS_VERSION,
          },
        );
        const result = await directStatus(config);
        const primary = `anthropic/${model}`;
        expect(result?.text).toContain(`Model: ${channelOverride ? "openai/backup" : primary}`);
        expect(result?.text?.includes("channel override")).toBe(channelOverride);
        if (channelOverride) {
          expect(result?.text).toContain("Context: 49k/200k");
          expect(result?.text).not.toContain("Context: 49k/1.0m");
        }
        expect(result?.text).toContain(
          `Fallback chain: ${channelOverride ? primary : "openai/backup"}`,
        );
      });
    },
  );

  it.each([false, true])(
    "uses a model-only parent selection (local override=%s)",
    async (localOverride) => {
      await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
        const config: OpenClawConfig = {
          ...cfg,
          agents: {
            ...cfg.agents,
            defaults: {
              ...cfg.agents?.defaults,
              models: {
                ...cfg.agents?.defaults?.models,
                "openai/backup": {},
                "openai/gpt-5.4": {},
              },
            },
          },
        };
        await state.writeConfig(config);
        setRuntimeConfigSnapshot(config);
        const parent = {
          agentId: "main",
          sessionKey: "agent:main:discord:channel:100",
          env: state.env,
        };
        const thread = {
          agentId: "main",
          sessionKey: "agent:main:discord:channel:200",
          env: state.env,
        };
        replaceSessionEntrySync(parent, {
          sessionId: "parent",
          updatedAt: 1,
          providerOverride: "openai",
          modelOverride: "backup",
          modelOverrideSource: "user",
        });
        if (localOverride) {
          replaceSessionEntrySync(thread, {
            sessionId: "thread",
            updatedAt: 1,
            providerOverride: "openai",
            modelOverride: "gpt-5.4",
            modelOverrideSource: "user",
          });
        }
        const before = loadExactSessionEntryReadOnly(thread)?.entry;
        const result = await resolveDirectStatusReplyForSessionCore({
          cfg: config,
          sessionKey: thread.sessionKey,
          modelParentSessionKey: parent.sessionKey,
          channel: "discord",
          senderIsOwner: true,
          isAuthorizedSender: true,
          isGroup: true,
          defaultGroupActivation: () => "mention",
        });
        expect(result?.text).toContain(`Model: openai/${localOverride ? "gpt-5.4" : "backup"}`);
        expect(loadExactSessionEntryReadOnly(thread)?.entry).toEqual(before);
      });
    },
  );

  it("uses the saved provider for a bare model override", async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const config = {
        ...cfg,
        agents: {
          ...cfg.agents,
          defaults: {
            ...cfg.agents?.defaults,
            models: { ...cfg.agents?.defaults?.models, "openai/gpt-5.4": {} },
          },
        },
      };
      await state.writeConfig(config);
      setRuntimeConfigSnapshot(config);
      replaceSessionEntrySync(
        { agentId: "main", sessionKey, env: state.env },
        { sessionId: "bare", updatedAt: 1, modelProvider: "openai", modelOverride: "gpt-5.4" },
      );
      expect((await directStatus(config))?.text).toContain("Model: openai/gpt-5.4");
    });
  });

  it("does not reset a disallowed saved model while rendering status", async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      await state.writeConfig(cfg);
      setRuntimeConfigSnapshot(cfg);
      const target = { agentId: "main", sessionKey, env: state.env };
      replaceSessionEntrySync(target, {
        sessionId: "status-model-session",
        updatedAt: 1,
        modelProvider: "anthropic",
        model,
        providerOverride: "anthropic",
        modelOverride: "no-longer-allowed-model",
        modelOverrideSource: "user",
      });
      const before = loadExactSessionEntryReadOnly(target)?.entry;
      expect(before?.modelOverride).toBe("no-longer-allowed-model");

      const result = await directStatus();

      expect(result?.text).toContain("anthropic/no-longer-allowed-model");
      expect(result?.text).toContain("Fallback chain: openai/backup");
      expect(result?.text).toContain(`🧵 Session: ${sessionKey}`);
      expect(loadExactSessionEntryReadOnly(target)?.entry).toEqual(before);
    });
  });
});

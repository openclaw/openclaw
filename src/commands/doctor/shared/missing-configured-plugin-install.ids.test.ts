import { afterEach, describe, expect, it, vi } from "vitest";
import * as channelCatalog from "../../../channels/plugins/catalog.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { initializeNativeSessionCatalogPreferences } from "../../../plugins/native-session-catalog-config.js";
import * as providerInstallCatalog from "../../../plugins/provider-install-catalog.js";
import {
  collectConfiguredOfficialProviderPluginIds,
  collectConfiguredWebSearchPluginIds,
} from "./configured-provider-plugin-ids.js";
import { collectUpdateDeferredPluginIds } from "./missing-configured-plugin-install.candidates.js";
import { collectConfiguredPluginIds } from "./missing-configured-plugin-install.ids.js";

describe("Doctor plugin installation intent", () => {
  afterEach(() => vi.restoreAllMocks());

  it("keeps explicit Moonshot selection scoped to inference or search", () => {
    const plugins = { entries: { kimi: { enabled: true } } };
    const env = { KIMI_API_KEY: "test-shared-key" };
    const search = { plugins, tools: { web: { search: { provider: "kimi" } } } };
    const model = { plugins, agents: { defaults: { model: "moonshot/kimi-k3" } } };
    expect(collectConfiguredOfficialProviderPluginIds({ cfg: search, env })).toEqual(["kimi"]);
    expect(collectConfiguredWebSearchPluginIds(model, env, "selected")).toEqual([]);
    expect(collectConfiguredWebSearchPluginIds(model, env, "backfill")).toEqual([]);
  });

  it.each([
    ["kimi", "https://models.example.test/v1", false, true],
    ["kimi", "https://models.example.test/v1", true, true],
    ["kimi-code", "https://models.example.test/v1", true, true],
    ["kimi-code", "https://api.kimi.com/coding/", false, false],
    ["kimi", "https://api.kimi.com/coding/v1", false, false],
    ["kimi", "https://api.kimi.com/coding/", false, false],
    ["kimi", "https://api.kimi.ai/coding/", false, false],
    ["kimi-code", "https://api.kimi.ai/coding/v1", false, false],
    ["kimi", "https://api.kimi.ai/v1", true, true],
  ] as const)(
    "distinguishes %s at %s with plugin entry %s",
    (provider, baseUrl, enabled, moonshot) => {
      const cfg: OpenClawConfig = {
        plugins: enabled ? { entries: { kimi: { enabled: true } } } : undefined,
        models: { providers: { [provider]: { baseUrl, api: "openai-completions", models: [] } } },
        agents: { defaults: { model: `${provider}/kimi-k3` } },
      };
      const env = { KIMI_API_KEY: "test-shared-key" };
      expect(collectConfiguredOfficialProviderPluginIds({ cfg, env })).toEqual(
        moonshot ? ["kimi", "moonshot"] : ["kimi"],
      );
      for (const mode of ["selected", "backfill"] as const) {
        expect(collectConfiguredWebSearchPluginIds(cfg, env, mode)).toEqual(
          moonshot ? ["moonshot"] : [],
        );
      }
    },
  );

  it.each([
    { plugins: { entries: { Kimi: { enabled: true } } }, model: undefined, moonshot: false },
    { plugins: { entries: { Kimi: { enabled: false } } }, model: "kimi/k3", moonshot: true },
    { plugins: { deny: ["Kimi"] }, model: "kimi/k3", moonshot: true },
    { plugins: { allow: ["Kimi"] }, model: undefined, moonshot: false },
    { plugins: { allow: ["Moonshot"] }, model: "kimi/k3", moonshot: true },
    { plugins: { allow: ["kimi", "moonshot"] }, model: "kimi/k3", moonshot: true },
  ])("respects case-insensitive Kimi plugin settings: $plugins", ({ plugins, model, moonshot }) => {
    const cfg = { plugins, agents: { defaults: { model } } };
    const env = { KIMI_API_KEY: "test-shared-key" };
    expect(collectConfiguredOfficialProviderPluginIds({ cfg, env }).includes("moonshot")).toBe(
      moonshot,
    );
    expect(collectConfiguredWebSearchPluginIds(cfg, env, "backfill").includes("moonshot")).toBe(
      moonshot,
    );
  });

  it("does not let an excluded Kimi profile claim the shared key", () => {
    const cfg: OpenClawConfig = {
      plugins: { allow: ["moonshot", "groq"] },
      auth: { profiles: { coding: { provider: "kimi-coding", mode: "api_key" } } },
    };
    const env = { KIMI_API_KEY: "test-shared-key" };
    expect(collectConfiguredPluginIds(cfg, env)).toContain("moonshot");
    expect(collectConfiguredWebSearchPluginIds(cfg, env, "selected")).toContain("moonshot");
  });

  it("prefers a self-hosted endpoint over a leftover Kimi Coding auth alias", () => {
    const cfg: OpenClawConfig = {
      plugins: { allow: ["kimi"], entries: { kimi: { enabled: true } } },
      models: { providers: { kimi: { baseUrl: "https://models.example.test/v1", models: [] } } },
      auth: { profiles: { old: { provider: "kimi-coding", mode: "api_key" } } },
    };
    const env = { KIMI_API_KEY: "test-shared-key" };
    expect(collectConfiguredOfficialProviderPluginIds({ cfg, env })).toContain("moonshot");
    expect(collectConfiguredWebSearchPluginIds(cfg, env, "selected")).toContain("moonshot");
    expect(collectConfiguredWebSearchPluginIds(cfg, env, "backfill")).toContain("moonshot");
  });

  it.each<{
    name: string;
    cfg: OpenClawConfig;
    env: NodeJS.ProcessEnv;
    expected: string[];
  }>([
    {
      name: "uses the explicitly enabled Kimi plugin",
      cfg: { plugins: { entries: { kimi: { enabled: true } } } },
      env: { KIMI_API_KEY: "test-kimi-code-key" },
      expected: ["kimi"],
    },
    {
      name: "uses the selected Kimi model",
      cfg: { agents: { defaults: { model: { primary: "kimi/k3" } } } },
      env: { KIMI_API_KEY: "test-kimi-code-key" },
      expected: ["kimi"],
    },
    {
      name: "uses a configured Kimi auth alias",
      cfg: { auth: { profiles: { coding: { provider: "kimi-coding", mode: "api_key" } } } },
      env: { KIMI_API_KEY: "test-kimi-code-key", MOONSHOT_API_KEY: "   " },
      expected: ["kimi"],
    },
    {
      name: "preserves ambiguous discovery with an empty Kimi entry",
      cfg: { plugins: { entries: { kimi: {} } } },
      env: { KIMI_API_KEY: "test-shared-key", GROQ_API_KEY: "test-groq-key" },
      expected: ["kimi", "moonshot", "groq"],
    },
    {
      name: "keeps both candidates when the Kimi settings object is empty",
      cfg: { plugins: { entries: { kimi: { config: {} } } } },
      env: { KIMI_API_KEY: "test-shared-key" },
      expected: ["kimi", "moonshot"],
    },
    {
      name: "preserves unrelated environment discoveries",
      cfg: { plugins: { entries: { kimi: { enabled: true } } } },
      env: { KIMI_API_KEY: "test-kimi-code-key", GROQ_API_KEY: "test-groq-key" },
      expected: ["kimi", "groq"],
    },
    {
      name: "retains dedicated Moonshot credentials",
      cfg: { plugins: { entries: { kimi: { enabled: true } } } },
      env: { KIMI_API_KEY: "test-kimi-code-key", MOONSHOT_API_KEY: "test-moonshot-key" },
      expected: ["kimi", "moonshot"],
    },
    {
      name: "retains an explicitly selected Moonshot plugin",
      cfg: { plugins: { entries: { kimi: { enabled: true }, moonshot: { enabled: true } } } },
      env: { KIMI_API_KEY: "test-shared-key" },
      expected: ["kimi", "moonshot"],
    },
    {
      name: "retains an explicitly selected Moonshot model",
      cfg: {
        plugins: { entries: { kimi: { enabled: true } } },
        agents: { defaults: { model: { primary: "moonshot/kimi-k3" } } },
      },
      env: { KIMI_API_KEY: "test-shared-key" },
      expected: ["kimi", "moonshot"],
    },
    {
      name: "retains explicitly selected Moonshot web search",
      cfg: {
        plugins: { entries: { kimi: { enabled: true } } },
        tools: { web: { search: { provider: "kimi" } } },
      },
      env: { KIMI_API_KEY: "test-shared-key" },
      expected: ["kimi", "moonshot"],
    },
    {
      name: "retains a Moonshot auth profile",
      cfg: {
        plugins: { entries: { kimi: { enabled: true } } },
        auth: { profiles: { other: { provider: "moonshot", mode: "api_key" } } },
      },
      env: { KIMI_API_KEY: "test-shared-key" },
      expected: ["kimi", "moonshot"],
    },
    {
      name: "preserves discovery when neither provider is configured",
      cfg: {},
      env: { KIMI_API_KEY: "test-shared-key" },
      expected: ["kimi", "moonshot"],
    },
  ])("$name when discovering shared environment credentials", ({ cfg, env, expected }) => {
    expect(collectConfiguredPluginIds(cfg, env)).toEqual(new Set(expected));
  });

  it("does not read unrelated provider catalogs for an environment-selected provider", () => {
    vi.spyOn(providerInstallCatalog, "resolveProviderInstallCatalogEntries").mockImplementation(
      () => {
        throw new Error("Unrelated provider catalog is unavailable");
      },
    );
    expect(collectConfiguredPluginIds({}, { GROQ_API_KEY: "test-provider-key" })).toEqual(
      new Set(["groq"]),
    );
  });

  it("does not read install catalogs without selected plugins or channels", () => {
    vi.spyOn(channelCatalog, "listRawChannelPluginCatalogEntries").mockImplementation(() => {
      throw new Error("Unrelated channel catalog is unavailable");
    });
    vi.spyOn(providerInstallCatalog, "resolveProviderInstallCatalogEntries").mockImplementation(
      () => {
        throw new Error("Unrelated provider catalog is unavailable");
      },
    );
    expect(
      collectUpdateDeferredPluginIds({
        cfg: {},
        env: {},
        configuredPluginIds: new Set(),
        configuredChannelIds: new Set(),
      }),
    ).toEqual(new Set());
  });

  it("does not install plugins merely to persist fresh native conversation opt-outs", () => {
    const cfg = initializeNativeSessionCatalogPreferences({});
    expect(collectConfiguredPluginIds(cfg, {})).toEqual(new Set());
  });

  it("preserves explicit enablement as installation intent", () => {
    const cfg = initializeNativeSessionCatalogPreferences({
      plugins: { entries: { codex: { enabled: true } } },
    });
    expect(collectConfiguredPluginIds(cfg, {})).toEqual(new Set(["codex"]));
  });

  it("retains a selected runtime even when its native conversations are disabled", () => {
    const cfg: OpenClawConfig = initializeNativeSessionCatalogPreferences({
      agents: { defaults: { models: { "example/starter": { agentRuntime: { id: "codex" } } } } },
    });
    expect(collectConfiguredPluginIds(cfg, {}).has("codex")).toBe(true);
  });
});

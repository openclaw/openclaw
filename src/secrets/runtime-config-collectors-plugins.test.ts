import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/config.js";
import type { PluginManifestRegistry } from "../plugins/manifest-registry.js";
import type { PluginManifestSecretInputPath } from "../plugins/manifest-types.js";
import type { PluginOrigin } from "../plugins/types.js";
import * as fetchProviders from "../plugins/web-fetch-providers.runtime.js";
import {
  collectPluginConfigAssignments,
  collectStandaloneWebFetchAssignments,
} from "./runtime-config-collectors-plugins.js";
import { createResolverContext, type ResolverContext } from "./runtime-shared.js";

const { loadPluginManifestRegistryForPluginRegistryMock } = vi.hoisted(() => ({
  loadPluginManifestRegistryForPluginRegistryMock: vi.fn(),
}));

vi.mock("../config/io.plugin-metadata.js", () => ({
  resolveConfigWidePluginManifestRegistry: () => loadPluginManifestRegistryForPluginRegistryMock(),
}));

vi.mock("../plugins/plugin-registry.js", () => ({
  loadPluginManifestRegistryForPluginRegistry: loadPluginManifestRegistryForPluginRegistryMock,
}));

vi.mock("../plugins/bundled-plugin-metadata.js", () => ({
  findBundledPluginMetadataById: () => undefined,
  listBundledPluginMetadata: () => [],
}));

function asConfig(value: unknown): OpenClawConfig {
  return { agents: { entries: { main: {} } }, ...(value as OpenClawConfig) };
}

function makeContext(
  sourceConfig: OpenClawConfig,
  manifestRegistry?: Pick<PluginManifestRegistry, "plugins">,
): ResolverContext {
  return createResolverContext({
    sourceConfig,
    env: { OPENCLAW_STATE_DIR: process.env.OPENCLAW_TEST_HOME },
    manifestRegistry,
  });
}

function envRef(id: string) {
  return { source: "env" as const, provider: "default", id };
}

function contractRecord(id: string, paths: PluginManifestSecretInputPath[]) {
  return { id, origin: "config" as const, configContracts: { secretInputs: { paths } } };
}

function createPluginConfig(
  pluginId: string,
  config: Record<string, unknown>,
  entry: Record<string, unknown> = { enabled: true },
  plugins: Record<string, unknown> = {},
): OpenClawConfig {
  return asConfig({ plugins: { ...plugins, entries: { [pluginId]: { ...entry, config } } } });
}

function collectAssignments(
  config: OpenClawConfig,
  origins?: Array<[string, PluginOrigin]>,
  context = makeContext(config),
): ResolverContext {
  collectPluginConfigAssignments({
    config,
    defaults: undefined,
    context,
    loadablePluginOrigins: origins && new Map(origins),
  });
  return context;
}

it("does not discover standalone sibling credentials when another loadable plugin owns the saved fetch selection", async () => {
  const config = asConfig({
    tools: { web: { fetch: { provider: "chosen" }, search: { enabled: false } } },
    plugins: {
      allow: ["scraper", "preferred"],
      entries: {
        scraper: {
          enabled: true,
          config: { webFetch: { option: true }, webSearch: { apiKey: envRef("SCRAPER_API_KEY") } },
        },
        preferred: { enabled: true },
      },
    },
  });
  loadPluginManifestRegistryForPluginRegistryMock.mockReturnValue({
    plugins: [
      {
        id: "scraper",
        origin: "bundled",
        contracts: {
          tools: ["scrape"],
          webFetchProviders: ["reader"],
          webSearchProviders: ["search"],
        },
      },
      { id: "preferred", origin: "bundled", contracts: { webFetchProviders: ["chosen"] } },
    ],
  });
  const resolve = vi
    .spyOn(fetchProviders, "resolvePluginWebFetchProvidersAsync")
    .mockResolvedValue([]);
  try {
    const context = makeContext(config);
    await collectStandaloneWebFetchAssignments({
      config,
      context,
      defaults: undefined,
      loadablePluginOrigins: new Map([
        ["scraper", "bundled"],
        ["preferred", "bundled"],
      ]),
    });
    expect(resolve).not.toHaveBeenCalled();
    expect(context.assignments).toEqual([]);
  } finally {
    resolve.mockRestore();
  }
});

it.each(["exec", "no standalone tool", "other selected"] as const)(
  "only prepares an independently declared standalone file connection: %s",
  async (kind) => {
    const ref = {
      source: kind === "exec" ? ("exec" as const) : ("file" as const),
      provider: "fixture",
      id: "/key",
    };
    const config = createPluginConfig("scraper", { webSearch: { apiKey: ref } });
    config.tools = {
      web: {
        search: { enabled: false },
        fetch: kind === "other selected" ? { provider: "preferred" } : {},
      },
    };
    const path = "plugins.entries.scraper.config.webSearch.apiKey";
    loadPluginManifestRegistryForPluginRegistryMock.mockReturnValue({
      plugins: [
        {
          id: "scraper",
          origin: "bundled",
          contracts: {
            webFetchProviders: ["reader"],
            webSearchProviders: ["search"],
            tools: kind === "no standalone tool" ? [] : ["scrape"],
          },
        },
        { id: "preferred", origin: "bundled", contracts: { webFetchProviders: ["preferred"] } },
      ],
    });
    const { createWebFetchTestProvider } =
      await import("../test-utils/web-provider-runtime.test-helpers.js");
    const resolve = vi
      .spyOn(fetchProviders, "resolvePluginWebFetchProvidersAsync")
      .mockResolvedValue([
        createWebFetchTestProvider({
          id: "reader",
          pluginId: "scraper",
          credentialPath: "plugins.entries.scraper.config.webFetch.apiKey",
          getConfiguredCredentialFallback: () => ({ path, value: ref }),
        }),
      ]);
    try {
      const context = makeContext(config);
      await collectStandaloneWebFetchAssignments({ config, context, defaults: undefined });
      if (kind === "other selected") {
        expect(context.assignments.map((a) => a.path)).toEqual([path]);
        expect(config.tools.web?.fetch?.provider).toBe("preferred");
      } else {
        expect(resolve).not.toHaveBeenCalled();
        expect(context.assignments).toEqual([]);
      }
    } finally {
      resolve.mockRestore();
    }
  },
);

describe("collectPluginConfigAssignments", () => {
  beforeEach(() => {
    loadPluginManifestRegistryForPluginRegistryMock.mockReset();
    loadPluginManifestRegistryForPluginRegistryMock.mockReturnValue({
      plugins: [
        {
          id: "acpx",
          origin: "bundled",
          configContracts: {
            secretInputs: {
              bundledDefaultEnabled: false,
              paths: [{ path: "mcpServers.*.env.*", expected: "string" }],
            },
          },
        },
        { id: "other", origin: "config" },
      ],
      diagnostics: [],
    });
  });

  it.each([{}, { example: { enabled: true } }, { example: { enabled: true, config: {} } }])(
    "skips contract discovery when no plugin config can match a path",
    (entries) => {
      const context = collectAssignments(asConfig({ plugins: { entries } }));
      expect(context.assignments).toEqual([]);
      expect(context.warnings).toEqual([]);
      expect(loadPluginManifestRegistryForPluginRegistryMock).not.toHaveBeenCalled();
    },
  );

  it("keeps dotted plugin identities and plugin-local route paths distinct", () => {
    const pluginIds = ["foo.config.bar", "foo"] as const;
    loadPluginManifestRegistryForPluginRegistryMock.mockReturnValue({
      plugins: pluginIds.map((id) =>
        contractRecord(id, [
          { path: id === "foo" ? "bar.config.token" : "token", ownerKind: "route" },
        ]),
      ),
      diagnostics: [],
    });

    const context = collectAssignments(
      asConfig({
        plugins: {
          entries: {
            "foo.config.bar": { enabled: true, config: { token: envRef("DOTTED_TOKEN") } },
            foo: { enabled: true, config: { bar: { config: { token: envRef("NESTED_TOKEN") } } } },
          },
        },
      }),
      pluginIds.map((id) => [id, "config"]),
    );

    expect(context.assignments).toMatchObject([
      {
        path: 'plugins.entries["foo.config.bar"].config.token',
        ownerKind: "route",
        ownerId: 'plugins.entries["foo.config.bar"].config.token',
        ref: { id: "DOTTED_TOKEN" },
      },
      {
        path: "plugins.entries.foo.config.bar.config.token",
        ownerKind: "route",
        ownerId: "plugins.entries.foo.config.bar.config.token",
        ref: { id: "NESTED_TOKEN" },
      },
    ]);
  });

  it("collects and applies dotted wildcard keys separately from nested record keys", () => {
    loadPluginManifestRegistryForPluginRegistryMock.mockReturnValue({
      plugins: [contractRecord("distinct-keys", [{ path: "*.token" }, { path: "*.*.token" }])],
      diagnostics: [],
    });
    const config = createPluginConfig("distinct-keys", {
      "alpha.beta": { token: envRef("DOTTED_TOKEN") },
      alpha: { beta: { token: envRef("NESTED_TOKEN") } },
    });
    const context = collectAssignments(config, [["distinct-keys", "config"]]);

    expect(context.assignments).toMatchObject([
      {
        path: 'plugins.entries.distinct-keys.config["alpha.beta"].token',
        ref: { id: "DOTTED_TOKEN" },
      },
      {
        path: "plugins.entries.distinct-keys.config.alpha.beta.token",
        ref: { id: "NESTED_TOKEN" },
      },
    ]);
    context.assignments[0]?.apply("resolved-dotted");
    context.assignments[1]?.apply("resolved-nested");
    expect(config.plugins?.entries?.["distinct-keys"]?.config).toMatchObject({
      "alpha.beta": { token: "resolved-dotted" },
      alpha: { beta: { token: "resolved-nested" } },
    });
  });

  it("collects from a supplied manifest registry without cold registry loading", () => {
    const config = createPluginConfig("prepared-plugin", {
      credentials: { token: envRef("PREPARED_TOKEN") },
    });
    const context = makeContext(config, {
      plugins: [
        contractRecord("prepared-plugin", [
          { path: "credentials.token", expected: "string" },
        ]) as never,
      ],
    });

    collectAssignments(config, [["prepared-plugin", "config"]], context);

    expect(context.assignments.map((assignment) => assignment.path)).toEqual([
      "plugins.entries.prepared-plugin.config.credentials.token",
    ]);
    expect(loadPluginManifestRegistryForPluginRegistryMock).not.toHaveBeenCalled();
  });

  it("collects across multiple acpx servers only", () => {
    const config = createPluginConfig("acpx", {
      mcpServers: {
        s1: { command: "a", env: { K1: envRef("K1") } },
        s2: { command: "b", env: { K2: envRef("K2"), K3: envRef("K3") } },
      },
    });
    config.plugins!.entries!.other = {
      enabled: true,
      config: { mcpServers: { s3: { command: "c", env: { K4: envRef("K4") } } } },
    };
    const context = collectAssignments(config, [
      ["acpx", "bundled"],
      ["other", "config"],
    ]);

    expect(context.assignments.map(({ path }) => path).toSorted()).toEqual([
      "plugins.entries.acpx.config.mcpServers.s1.env.K1",
      "plugins.entries.acpx.config.mcpServers.s2.env.K2",
      "plugins.entries.acpx.config.mcpServers.s2.env.K3",
    ]);
  });

  it("collects inline env-template refs while leaving normal strings literal", () => {
    const config = createPluginConfig("acpx", {
      mcpServers: {
        s1: {
          command: "node",
          env: { INLINE: "${INLINE_KEY}", SECOND: "${SECOND_KEY}", LITERAL: "hello" },
        },
      },
    });
    const context = collectAssignments(config, [["acpx", "bundled"]]);
    expect(context.assignments.map(({ path }) => path)).toEqual([
      "plugins.entries.acpx.config.mcpServers.s1.env.INLINE",
      "plugins.entries.acpx.config.mcpServers.s1.env.SECOND",
    ]);
  });

  it.each([
    ["disabled entry", { enabled: false }, {}, true],
    ["not explicitly enabled", {}, { enabled: true }, true],
    ["not loadable", { enabled: true }, {}, false],
  ] as const)("ignores acpx credentials when %s", (_label, entry, plugins, loadable) => {
    const config = createPluginConfig(
      "acpx",
      { mcpServers: { s1: { command: "node", env: { K1: envRef("K1") } } } },
      entry,
      plugins,
    );
    const context = collectAssignments(config, loadable ? [["acpx", "bundled"]] : []);
    expect(context.assignments).toHaveLength(0);
    expect(context.warnings).toContainEqual(
      expect.objectContaining({
        code: "SECRETS_REF_IGNORED_INACTIVE_SURFACE",
        path: "plugins.entries.acpx.config.mcpServers.s1.env.K1",
      }),
    );
  });
});

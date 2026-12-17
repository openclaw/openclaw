import { expect, it, vi } from "vitest";
import { createThemeDefinitionFixture } from "../../test/helpers/theme-fixture.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { OpenClawSchema } from "../config/zod-schema.js";
import { listPluginThemes, findPluginTheme } from "../plugins/theme-catalog.js";
import { getCanonicalUserPreferences } from "../state/user-preferences.js";
import { prepareControlUiBootstrapPreferences } from "./control-ui-bootstrap-preferences.js";
import { dispatchProfile } from "./server/client-fixtures.test-support.js";

vi.mock("../plugins/theme-catalog.js", () => ({
  listPluginThemes: vi.fn(() => []),
  findPluginTheme: vi.fn(() => undefined),
}));

// mock-isolation: the projection uses synthetic preferences without a Gateway/SQLite owner.
vi.mock("../state/user-preferences.js", () => ({
  getCanonicalUserPreferences: vi.fn(async (_profileId: string, keys: string[]) => ({
    entries: {
      "ui.themeMode": "light",
      ...(keys.includes("ui.personalSessionGroups")
        ? {
            "ui.personalSessionGroups": [
              { id: "focus", label: "Focus", sessionKeys: ["agent:main:work"] },
            ],
          }
        : {}),
    },
  })),
}));

it("includes only the viewer's presentation data and redacts MCP credentials", async () => {
  using jsonSchema = vi.spyOn(OpenClawSchema, "toJSONSchema");
  const config: OpenClawConfig = {
    ui: { prefs: { locale: "de" } },
    tts: {
      provider: "openai",
      maxTextLength: 1234,
      providers: { openai: { apiKey: "synthetic-speech-secret" } },
    },
    models: {
      providers: {
        fixture: {
          apiKey: "synthetic-provider-secret",
          baseUrl: "https://example.test",
          models: [],
        },
      },
    },
    mcp: {
      servers: {
        fixture: {
          url: "https://example.test/synthetic-path-secret/mcp",
          headers: { Authorization: "synthetic-header-secret" },
          env: { TOKEN: "synthetic-env-secret" },
        },
      },
    },
  };
  const bootstrap = await prepareControlUiBootstrapPreferences(config, {
    operatorScopes: ["operator.admin"],
    authenticatedUserProfile: dispatchProfile("synthetic-viewer"),
  });
  expect(bootstrap).toMatchObject({
    profileId: "synthetic-viewer",
    config: {
      ui: { prefs: { locale: "de" } },
      gateway: { controlUi: { experimental: { templates: true } } },
      tts: { maxTextLength: 1234 },
      mcp: { servers: { fixture: { url: "https://example.test" } } },
    },
    entries: {
      "ui.themeMode": "light",
    },
  });
  expect(bootstrap?.entries).not.toHaveProperty(["ui.personalSessionGroups"]);
  expect(getCanonicalUserPreferences).toHaveBeenCalledWith(
    "synthetic-viewer",
    expect.arrayContaining(["ui.themeMode", "ui.railShortcuts"]),
  );
  expect(JSON.stringify(bootstrap)).not.toMatch(
    /synthetic-(provider|path|header|env|speech)-secret/,
  );
  expect(jsonSchema).not.toHaveBeenCalled();
  const reader = await prepareControlUiBootstrapPreferences(config, {
    operatorScopes: ["operator.approvals"],
  });
  expect(reader?.config).toBeUndefined();
  expect(reader?.entries).toBeUndefined();
});

it.each([
  { tts: undefined, expected: null },
  { tts: {}, expected: {} },
])(
  "distinguishes unconfigured speech from its default limit ($expected)",
  async ({ tts, expected }) => {
    const bootstrap = await prepareControlUiBootstrapPreferences(
      { tts },
      {
        operatorScopes: ["operator.admin"],
      },
    );
    expect(bootstrap?.config).toHaveProperty("tts", expected);
  },
);

it("projects only the selected personal definition without loading the plugin catalog", async () => {
  const definition = createThemeDefinitionFixture();
  vi.mocked(getCanonicalUserPreferences)
    .mockImplementationOnce(async () => ({
      profileId: "viewer",
      entries: { "ui.theme": "user/violet", "ui.themeMode": "dark" },
    }))
    .mockImplementationOnce(async () => ({
      profileId: "viewer",
      entries: { "ui.themeDefinition.violet": definition },
    }));
  const bootstrap = await prepareControlUiBootstrapPreferences(
    {},
    { operatorScopes: ["operator.read"], authenticatedUserProfile: dispatchProfile("viewer") },
  );
  expect(bootstrap?.theme).toMatchObject({
    theme: { id: "user/violet", source: "user" },
    definition,
    current: { id: "user/violet", mode: "dark" },
  });
  expect(bootstrap?.entries).not.toHaveProperty("ui.themeDefinition.violet");
  expect(getCanonicalUserPreferences).toHaveBeenLastCalledWith("viewer", [
    "ui.themeDefinition.violet",
  ]);
  expect(listPluginThemes).not.toHaveBeenCalled();
  expect(findPluginTheme).not.toHaveBeenCalled();
});

it("projects a selected plugin from prepared metadata, without enumerating other themes", async () => {
  const definition = createThemeDefinitionFixture();
  vi.mocked(findPluginTheme).mockReturnValueOnce({
    id: "space-pack/xenovessel",
    name: definition.name,
    description: definition.description,
    source: "plugin",
    pluginId: "space-pack",
    modes: ["dark"],
    definition,
  });
  vi.mocked(getCanonicalUserPreferences).mockImplementationOnce(async () => ({
    profileId: "viewer",
    entries: { "ui.theme": "space-pack/xenovessel" },
  }));
  const bootstrap = await prepareControlUiBootstrapPreferences(
    {},
    { operatorScopes: ["operator.read"], authenticatedUserProfile: dispatchProfile("viewer") },
  );
  expect(bootstrap?.theme).toMatchObject({
    definition,
    current: { id: "space-pack/xenovessel", effectiveMode: "dark" },
  });
  expect(findPluginTheme).toHaveBeenLastCalledWith("space-pack/xenovessel");
  expect(listPluginThemes).not.toHaveBeenCalled();
});

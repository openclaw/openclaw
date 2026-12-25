import { validateJsonSchemaValue } from "openclaw/plugin-sdk/json-schema-runtime";
import { describe, expect, it } from "vitest";
import manifest from "../../openclaw.plugin.json" with { type: "json" };
import { resolveCodexComputerUseConfig } from "./config-options.js";
import { readCodexPluginConfig } from "./config-parsing.js";
import nativeConfig from "./fixtures/native-plugin-config.json" with { type: "json" };

describe("native Codex config contract", () => {
  it("admits the macOS catalog fixture without requiring supervision", () => {
    expect(validateJsonSchemaValue({ schema: manifest.configSchema, value: nativeConfig }).ok).toBe(
      true,
    );
    expect(readCodexPluginConfig(nativeConfig)).toEqual(nativeConfig);
  });
});

it.each([
  [{}, false],
  [{ autoInstall: true }, true],
  [{ enabled: false, autoInstall: true }, false],
  [{ pluginName: "computer-use" }, true],
  [{ mcpServerName: "custom-driver" }, true],
] as const)(
  "preserves Computer Use opt-in through manifest defaults for %j",
  (computerUse, enabled) => {
    const result = validateJsonSchemaValue({
      schema: manifest.configSchema,
      value: { computerUse },
      applyDefaults: true,
    });
    if (!result.ok) {
      throw new Error(result.errors.map((error) => error.text).join(", "));
    }
    const config = readCodexPluginConfig(result.value);
    expect(resolveCodexComputerUseConfig({ pluginConfig: config, env: {} })).toMatchObject({
      enabled,
      autoInstall: "autoInstall" in computerUse && computerUse.autoInstall,
    });
  },
);

it("admits the documented worker-hosted opt-in through the manifest and runtime parser", () => {
  const config = { appServer: { workerHostedCloud: true } };
  expect(validateJsonSchemaValue({ schema: manifest.configSchema, value: config }).ok).toBe(true);
  expect(readCodexPluginConfig(config)).toEqual(config);
});

it.each([
  "ftp://strict.example.test/v1",
  "https://user@strict.example.test/v1",
  "https://strict.example.test/v1?route=x",
  "https://strict.example.test/v1#section",
])("rejects an invalid direct-tool endpoint in both config owners", (endpoint) => {
  const config = { appServer: { directToolEndpoints: [endpoint] } };
  expect(validateJsonSchemaValue({ schema: manifest.configSchema, value: config }).ok).toBe(false);
  expect(() => readCodexPluginConfig(config)).toThrow("appServer.directToolEndpoints");
});

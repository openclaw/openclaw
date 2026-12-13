import { validateJsonSchemaValue } from "openclaw/plugin-sdk/json-schema-runtime";
import { describe, expect, it } from "vitest";
import manifest from "../../openclaw.plugin.json" with { type: "json" };
import { readCodexPluginConfig } from "./config-parsing.js";
import nativeConfig from "./fixtures/native-plugin-config.json" with { type: "json" };

describe("native Codex config contract", () => {
  it("admits the macOS catalog fixture without requiring supervision", () => {
    // The Swift catalog test consumes these same bytes through its real config reader.
    expect(validateJsonSchemaValue({ schema: manifest.configSchema, value: nativeConfig }).ok).toBe(
      true,
    );
    expect(readCodexPluginConfig(nativeConfig)).toEqual(nativeConfig);
  });
});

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

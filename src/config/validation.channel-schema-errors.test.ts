import { describe, expect, it } from "vitest";
import type { PluginManifestRecord, PluginManifestRegistry } from "../plugins/manifest-registry.js";
import { createPluginManifestRecordFixture } from "../plugins/plugin-metadata.test-support.js";
import { collectRawBundledChannelConfigIssues } from "./validation-channel-rules.js";
import {
  validateConfigObjectWithPlugins,
  validateConfigObjectRawWithPlugins,
} from "./validation.js";

const malformedSchema = {
  type: "object",
  properties: { mode: { $ref: "#/$defs/Mode" } },
};

function createRegistry(origin: PluginManifestRecord["origin"]): PluginManifestRegistry {
  return {
    diagnostics: [],
    plugins: [
      createPluginManifestRecordFixture({
        id: "schema-owner",
        channels: ["schema-channel"],
        channelConfigs: { "schema-channel": { schema: malformedSchema } },
        manifestPath: "/plugins/schema-owner/openclaw.plugin.json",
        origin,
        rootDir: "/plugins/schema-owner",
        source: "/plugins/schema-owner/index.js",
      }),
    ],
  };
}

function validate(origin: PluginManifestRecord["origin"]) {
  return validateConfigObjectRawWithPlugins(
    { channels: { "schema-channel": {} } },
    { pluginMetadataSnapshot: { manifestRegistry: createRegistry(origin) } },
  );
}

describe("channel schema error ownership", () => {
  it.each([
    ["true", true],
    ["false", false],
    ["empty string", ""],
    ["whitespace", "  "],
    ["null", null],
    ["number", 1],
    ["array", []],
    ["object", {}],
    ["nonempty string", "true"],
  ] as const)("explains Synology Chat joinIntro (%s)", (_, joinIntro) => {
    const result = validateConfigObjectWithPlugins({
      channels: {
        "synology-chat": { joinIntro, accounts: { default: { joinIntro }, work: { joinIntro } } },
      },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      for (const field of ["joinIntro", "accounts.default.joinIntro", "accounts.work.joinIntro"]) {
        expect(result.issues).toContainEqual(
          expect.objectContaining({
            path: "channels.synology-chat." + field,
            message: expect.stringContaining(
              "Synology Chat does not support joinIntro. Run openclaw doctor --fix",
            ),
          }),
        );
      }
    }
  });

  it.each(["omission", "join_intro", "JoinIntro"])("accepts Synology Chat %s", (key) => {
    const settings = key === "omission" ? {} : { [key]: true };
    const input = { ...settings, accounts: { default: settings, work: settings } };
    const result = validateConfigObjectWithPlugins({ channels: { "synology-chat": input } });
    expect(result.ok && result.config.channels?.["synology-chat"]).toEqual(input);
  });

  it.each([
    ["synology-chat", { joinIntro: true }, false],
    ["synology-chat", { accounts: { work: { joinIntro: false } } }, false],
    ["buzz", { joinIntro: true }, false],
    ["discord", { joinIntro: true }, true],
  ] as const)("validates joinIntro by channel for %s %j", (id, input, ok) => {
    const result = validateConfigObjectWithPlugins({ channels: { [id]: input } });
    expect(result.ok).toBe(ok);
    if (!result.ok) {
      expect(result.issues).toContainEqual(
        expect.objectContaining({
          path:
            id === "buzz"
              ? "channels.buzz"
              : "channels." + id + ("accounts" in input ? ".accounts.work" : "") + ".joinIntro",
        }),
      );
    }
  });

  it("reports how to replace unsupported Synology Chat pairing at each config path", () => {
    const issues = collectRawBundledChannelConfigIssues({
      channels: {
        "synology-chat": {
          dmPolicy: "pairing",
          accounts: { work: { dmPolicy: "pairing" }, alerts: { dmPolicy: "open" } },
        },
      },
    });
    expect(issues).toEqual(
      ["dmPolicy", "accounts.work.dmPolicy"].map((field) =>
        expect.objectContaining({
          path: "channels.synology-chat." + field,
          message: expect.stringContaining("allowedUserIds"),
        }),
      ),
    );
  });

  it("reports malformed external channel schemas as scoped issues", () => {
    const result = validate("global");

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.issues).toContainEqual(
        expect.objectContaining({
          path: "channels.schema-channel",
          message: expect.stringContaining("invalid schema"),
        }),
      );
    }
  });

  it("keeps malformed bundled channel schemas on the throwing path", () => {
    expect(() => validate("bundled")).toThrow("invalid schema");
  });
});

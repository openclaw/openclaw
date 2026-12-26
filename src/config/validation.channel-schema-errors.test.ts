import { describe, expect, it } from "vitest";
import type { PluginManifestRecord, PluginManifestRegistry } from "../plugins/manifest-registry.js";
import { createPluginManifestRecordFixture } from "../plugins/plugin-metadata.test-support.js";
import { collectRawBundledChannelConfigIssues } from "./validation-channel-rules.js";
import { validateConfigObjectRawWithPlugins } from "./validation.js";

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

  it.each([
    [{ sharePointFolder: "Team:Reports" }, "channels.msteams.sharePointFolder"],
    [{ sharePointFolder: "\uD800Reports" }, "channels.msteams.sharePointFolder"],
    [
      { accounts: { support: { sharePointFolder: "CON" } } },
      "channels.msteams.accounts.support.sharePointFolder",
    ],
    [
      { accounts: { support: { sharePointFolder: "Team:Reports" } } },
      "channels.msteams.accounts.support.sharePointFolder",
    ],
    [{ sharePointFolder: "Team Reports" }, undefined],
    [{ sharePointFolder: "Équipe 📁" }, undefined],
  ])("validates Microsoft Teams SharePoint folder names in %j", (msteams, rejectedPath) => {
    const result = validateConfigObjectRawWithPlugins(
      { channels: { msteams } },
      { pluginMetadataSnapshot: { manifestRegistry: { plugins: [], diagnostics: [] } } },
    );

    if (!rejectedPath) {
      expect(result).toMatchObject({ ok: true });
      return;
    }
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.issues).toEqual([
        expect.objectContaining({
          path: rejectedPath,
          message: expect.stringContaining(
            'for example "Bot Uploads". It cannot contain / \\ " # % * : < > ? |, end with a period, start with ~ or be longer than 255 characters. Leave it unset or blank to use OpenClawShared. The file card opens the file directly, so readers need access through this folder or another SharePoint grant. The separate sharing link gives access only to people who open it: the chat members in a group chat, or anyone signed in to the organization in a channel. Choose a folder whose permissions fit the chat or channel.',
          ),
        }),
      ]);
    }
  });

  it("keeps field help off Microsoft Teams SharePoint folder type errors", () => {
    const result = validateConfigObjectRawWithPlugins(
      { channels: { msteams: { sharePointFolder: 42 } } },
      { pluginMetadataSnapshot: { manifestRegistry: { plugins: [], diagnostics: [] } } },
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.issues).toHaveLength(1);
      expect(result.issues[0]?.path).toBe("channels.msteams.sharePointFolder");
      expect(result.issues[0]?.message).not.toContain("OpenClawShared");
    }
  });
});

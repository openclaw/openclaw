import { afterEach, describe, expect, it } from "vitest";
import { resolveMarkdownTableMode } from "../../../config/markdown-tables.js";
import type { OpenClawConfig } from "../../../config/types.js";
import {
  resetPluginRuntimeStateForTest,
  setActivePluginRegistry,
} from "../../../plugins/runtime.js";
import { createTestRegistry } from "../../../test-utils/channel-plugins.js";
import { getBundledChannelPluginAsync } from "./test-helpers/bundled-channel-plugin-loader.js";

const EXPECTED_BULLET_DEFAULT_CHANNELS = ["signal", "whatsapp"] as const;

afterEach(() => {
  resetPluginRuntimeStateForTest();
});

describe("bundled channel markdown table defaults", () => {
  it.each(EXPECTED_BULLET_DEFAULT_CHANNELS)(
    "%s resolves to bullets by default and preserves explicit overrides",
    async (channel) => {
      const plugin = await getBundledChannelPluginAsync(channel);
      expect(plugin, `${channel} bundled plugin must load`).toBeDefined();
      expect(plugin!.messaging?.defaultMarkdownTableMode).toBe("bullets");

      setActivePluginRegistry(
        createTestRegistry([{ pluginId: channel, plugin: plugin!, source: "test" }]),
      );

      expect(resolveMarkdownTableMode({ channel, supportsBlockTables: true })).toBe("bullets");
      expect(resolveMarkdownTableMode({ channel, cfg: {}, accountId: "default" })).toBe("bullets");

      const channelOverrideCfg = {
        channels: {
          [channel]: {
            markdown: { tables: "code" as const },
            accounts: {
              ops: { markdown: { tables: "off" as const } },
            },
          },
        },
      } as OpenClawConfig;

      expect(
        resolveMarkdownTableMode({
          channel,
          cfg: channelOverrideCfg,
          accountId: "default",
        }),
      ).toBe("code");
      expect(
        resolveMarkdownTableMode({
          channel,
          cfg: channelOverrideCfg,
          accountId: "ops",
        }),
      ).toBe("off");
    },
  );
});

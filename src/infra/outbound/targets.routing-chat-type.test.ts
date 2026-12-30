import { afterEach, expect, it } from "vitest";
import type { ChannelPlugin } from "../../channels/plugins/types.public.js";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import { createTestRegistry } from "../../test-utils/channel-plugins.js";
import { inferRoutingChatType } from "./targets.js";

afterEach(() => {
  setActivePluginRegistry(createTestRegistry([]));
});

it.each([
  {
    channel: "discord",
    groups: ["channel:111", "111", "discord:channel:111", "discord:111"],
    dm: "discord:user:222",
  },
  {
    channel: "feishu",
    groups: ["chat:oc_g", "feishu:oc_g", "lark:group:oc_g", "feishu:lark:oc_g", "unknown"],
    dm: "lark:ou_owner",
  },
  { channel: "imessage", groups: ["chat_id:12", "imessage:chat123", "chat123"] },
  {
    channel: "matrix",
    groups: ["!a:example.org", "matrix:room:!a:example.org"],
    dm: "matrix:@u:example.org",
  },
  {
    channel: "mattermost",
    groups: ["channel:abc", "mattermost:channel:abc", "mattermost:abc", "mattermost:#town"],
    dm: "mattermost:@owner",
  },
  {
    channel: "msteams",
    groups: ["conversation:19:a@thread.v2", "teams:19:a@thread.tacv2", "teams:conversation:a:1x"],
    dm: "teams:user:00000000-0000-4000-8000-000000000001",
  },
  { channel: "signal", groups: ["signal:group:abc=", "signal:abc="], dm: "signal:+15551234567" },
  {
    channel: "slack",
    groups: ["channel:C123", "slack:channel:C123", "slack:C123", "slack:#general", "slack:D123"],
    dm: "slack:user:U123",
  },
  {
    channel: "telegram",
    groups: ["-1001", "tg:group:-1001", "telegram:-1001:topic:4", "tg:@publicgroup"],
    dm: "tg:1001",
  },
  { channel: "whatsapp", groups: ["1203@g.us", "whatsapp:group:1203@g.us"], dm: "+15551234567" },
])("confirms only a recognized DM address on $channel", async ({ channel, groups, dm }) => {
  const module = await loadBundledPluginFacade<Record<string, ChannelPlugin>>({
    pluginId: channel,
    artifactBasename: channel === "telegram" ? "api.ts" : "channel-plugin-api.ts",
  });
  const plugin = module[`${channel}Plugin`] ?? expect.fail(`missing ${channel} plugin`);
  setActivePluginRegistry(createTestRegistry([{ pluginId: channel, plugin, source: "test" }]));
  expect(groups.filter((to) => inferRoutingChatType(channel, to).confirmed)).toEqual([]);
  if (dm) {
    expect(inferRoutingChatType(channel, dm)).toEqual({ chatType: "direct", confirmed: true });
  }
});

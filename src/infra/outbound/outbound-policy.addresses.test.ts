import { afterEach, expect, it } from "vitest";
import type { ChannelPlugin } from "../../channels/plugins/types.public.js";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import { createTestRegistry } from "../../test-utils/channel-plugins.js";
import { enforceCrossContextPolicy } from "./outbound-policy.js";
import { inferRoutingChatType } from "./targets.js";

afterEach(() => {
  setActivePluginRegistry(createTestRegistry([]));
});

it.each([
  {
    channel: "discord",
    group: ["channel:111", "discord:channel:111"],
    otherGroup: "channel:112",
    unconfirmed: ["111", "discord:111"],
    dm: "discord:user:222",
  },
  {
    channel: "feishu",
    group: ["", "feishu:", "lark:"].flatMap((provider) =>
      ["oc_g", "chat:oc_g", "group:oc_g", "channel:oc_g", "oc_g:topic:om_1"].map(
        (id) => `${provider}${id}`,
      ),
    ),
    otherGroup: "chat:oc_other",
    unconfirmed: ["feishu:lark:oc_g", "unknown", "dm:", "lark:open_id:"],
    dm: "lark:ou_owner",
  },
  {
    channel: "imessage",
    group: ["chat_id:12", "imessage:chat_id:12"],
    otherGroup: "chat_id:13",
    unconfirmed: ["imessage:chat123", "chat123"],
  },
  {
    channel: "matrix",
    group: ["!a:b.c", "room:!a:b.c", "matrix:!a:b.c", "matrix:room:!a:b.c"],
    otherGroup: "!z:b.c",
    unconfirmed: ["@", "matrix:@"],
    dm: "matrix:@u:b.c",
  },
  {
    channel: "mattermost",
    group: ["channel:abc"],
    otherGroup: "channel:abd",
    unconfirmed: ["mattermost:channel:abc", "mattermost:abc", "mattermost:#town", "@"],
    dm: "mattermost:@owner",
  },
  {
    channel: "msteams",
    group: ["", "msteams:", "teams:"].flatMap((provider) =>
      ["19:a@thread.tacv2", "conversation:19:a@thread.tacv2;messageid=1"].map(
        (id) => `${provider}${id}`,
      ),
    ),
    otherGroup: "19:z@thread.tacv2",
    unconfirmed: ["teams:conversation:a:1x"],
    dm: "teams:user:00000000-0000-4000-8000-000000000001",
  },
  {
    channel: "signal",
    group: ["group:abc=", "signal:group:abc="],
    otherGroup: "group:abd=",
    unconfirmed: ["signal:abc="],
    dm: "signal:+15551234567",
  },
  {
    channel: "slack",
    group: ["channel:C123", "C123", "#C123"],
    otherGroup: "channel:C124",
    unconfirmed: ["slack:channel:C123", "slack:C123", "slack:#general", "slack:D123"],
    dm: "slack:user:U123",
  },
  {
    channel: "telegram",
    group: ["", "telegram:", "tg:", "telegram:group:", "tg:group:"].flatMap((provider) =>
      ["-1001", "-1001:topic:42", "-1001:topic:99", "-1001:direct-topic:42"].map(
        (id) => `${provider}${id}`,
      ),
    ),
    otherGroup: "telegram:group:-1002:topic:42",
    unconfirmed: ["tg:@publicgroup", "tg:group:"],
    dm: "tg:1001",
  },
  {
    channel: "whatsapp",
    group: ["", "whatsapp:", "group:", "whatsapp:group:"].map((provider) => `${provider}1203@g.us`),
    otherGroup: "1204@g.us",
    unconfirmed: [],
    dm: "+15551234567",
  },
])(
  "reads every $channel address of a conversation the same way",
  async ({ channel, group, otherGroup, unconfirmed, dm }) => {
    const module = await loadBundledPluginFacade<Record<string, ChannelPlugin>>({
      pluginId: channel,
      artifactBasename: channel === "telegram" ? "api.ts" : "channel-plugin-api.ts",
    });
    const plugin = module[`${channel}Plugin`] ?? expect.fail(`missing ${channel} plugin`);
    setActivePluginRegistry(createTestRegistry([{ pluginId: channel, plugin, source: "test" }]));

    const empty = ["", "user:", "user: "].flatMap((id) => [id, `${channel}:${id}`]);
    const confirmed = [...group, ...unconfirmed, ...empty].filter(
      (to) => inferRoutingChatType(channel, to).confirmed,
    );
    expect(confirmed).toEqual([]);
    if (dm) {
      expect(inferRoutingChatType(channel, dm)).toEqual({ chatType: "direct", confirmed: true });
    }

    const refuses = (source: string, to: string) => {
      try {
        enforceCrossContextPolicy({
          channel,
          action: "send",
          args: { to },
          toolContext: {
            currentChannelProvider: channel,
            currentChannelId: source,
            currentChatType: "group",
          },
          cfg: { tools: { message: { crossContext: { confineChatTypes: ["group"] } } } },
        });
        return false;
      } catch (error) {
        expect(String(error)).toContain("Cross-context messaging denied");
        return true;
      }
    };
    const wronglyRefused = group.flatMap((source) =>
      group.filter((to) => refuses(source, to)).map((to) => `${source} -> ${to}`),
    );
    expect(wronglyRefused).toEqual([]);
    const outside = [otherGroup, ...(dm ? [dm] : [])];
    const wronglyAllowed = group.flatMap((source) =>
      outside.filter((to) => !refuses(source, to)).map((to) => `${source} -> ${to}`),
    );
    expect(wronglyAllowed).toEqual([]);
  },
);

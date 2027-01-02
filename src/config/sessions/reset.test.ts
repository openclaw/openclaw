import { beforeEach, describe, expect, it } from "vitest";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import { createSessionConversationTestRegistry } from "../../test-utils/session-conversation-registry.js";
import type { SessionConfig } from "../types.base.js";
import { resolveSessionResetPolicy } from "./reset-policy.js";
import { resolveChannelResetConfig, resolveSessionResetType } from "./reset.js";

describe("session reset thread detection", () => {
  beforeEach(() => {
    setActivePluginRegistry(createSessionConversationTestRegistry());
  });

  it("does not treat Feishu conversation ids with embedded :topic: as thread suffixes", () => {
    expect(
      resolveSessionResetType({
        sessionKey:
          "agent:main:feishu:group:oc_group_chat:topic:om_topic_root:sender:ou_topic_user",
      }),
    ).toBe("group");
  });

  it("still treats Telegram :topic: suffixes as thread sessions", () => {
    expect(
      resolveSessionResetType({ sessionKey: "agent:main:telegram:group:-100123:topic:77" }),
    ).toBe("thread");
  });

  it.each(["constructor", "toString", "valueOf", "hasOwnProperty", "__proto__"])(
    "ignores inherited resetByChannel entries for %s",
    (channel) => {
      const sessionCfg: SessionConfig = {
        reset: { mode: "idle", idleMinutes: 30 },
        resetByChannel: { discord: { mode: "daily", atHour: 6 } },
      };
      expect(resolveChannelResetConfig({ sessionCfg, channel })).toBeUndefined();
      expect(
        resolveSessionResetPolicy({
          sessionCfg,
          resetType: "direct",
          resetOverride: resolveChannelResetConfig({ sessionCfg, channel }),
        }),
      ).toMatchObject({ mode: "idle", idleMinutes: 30 });
      expect(
        resolveSessionResetPolicy({
          sessionCfg,
          resetType: "direct",
          resetOverride: resolveChannelResetConfig({ sessionCfg, channel: "discord" }),
        }),
      ).toMatchObject({ mode: "daily", atHour: 6 });
    },
  );
});

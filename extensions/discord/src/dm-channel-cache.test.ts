import { beforeEach, describe, expect, it } from "vitest";
import {
  clearDiscordDmChannelCacheForTest,
  lookupDiscordDmChannelId,
  lookupDiscordDmRecipient,
  rememberDiscordDmChannel,
} from "./dm-channel-cache.js";

describe("Discord DM channel cache", () => {
  beforeEach(() => {
    clearDiscordDmChannelCacheForTest();
  });

  it("scopes entries to the effective account and credential", () => {
    const named = { accountId: "named", token: "token-a" };
    rememberDiscordDmChannel(named, "111", "222");

    expect(lookupDiscordDmRecipient(named, "111")).toBe("222");
    expect(lookupDiscordDmChannelId(named, "222")).toBe("111");
    expect(lookupDiscordDmRecipient({ accountId: "default", token: "token-a" }, "111")).toBe(
      undefined,
    );
    expect(lookupDiscordDmRecipient({ accountId: "named", token: "token-b" }, "111")).toBe(
      undefined,
    );
    expect(lookupDiscordDmChannelId({ accountId: "default", token: "token-b" }, "222")).toBe(
      undefined,
    );
  });

  it("remembers non-DM channels without a reverse entry", () => {
    const scope = { accountId: "default", token: "token-a" };
    rememberDiscordDmChannel(scope, "333", null);

    expect(lookupDiscordDmRecipient(scope, "333")).toBeNull();
    expect(lookupDiscordDmChannelId(scope, "333")).toBeUndefined();
  });
});

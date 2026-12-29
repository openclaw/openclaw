import { describe, expect, it } from "vitest";
import { bindVerifiedDiscordRequesterSource } from "./verified-requester-source.js";

describe("verified Discord requester run binding", () => {
  const source = Object.freeze({
    version: 1 as const,
    provider: "discord" as const,
    accountId: "default",
    senderId: "owner",
    channelId: "new-channel",
    guildId: "guild",
    channelType: 0,
  });
  const live = {
    source,
    trigger: "user",
    provider: "discord",
    accountId: source.accountId,
    senderId: source.senderId,
    nativeChannelId: source.channelId,
    liveDispatch: true,
  };

  it("binds the unmodified record to the exact live requester", () => {
    expect(bindVerifiedDiscordRequesterSource(live)).toBe(source);
  });

  it.each([
    { liveDispatch: false },
    { trigger: "cron" },
    { trigger: "event" },
    { provider: "telegram" },
    { accountId: "another-account" },
    { senderId: "another-sender" },
    { nativeChannelId: "reply-thread" },
    { source: undefined },
  ])("returns no fact if the dispatch or requester differs (%j)", (override) => {
    expect(bindVerifiedDiscordRequesterSource({ ...live, ...override })).toBeUndefined();
  });
});

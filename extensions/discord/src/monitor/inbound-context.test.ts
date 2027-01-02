import { describe, expect, it } from "vitest";
import { resolveDiscordChannelConfig } from "./allow-list.js";
import { createDiscordSupplementalContextAccessChecker } from "./inbound-context.js";

describe("Discord inbound context helpers", () => {
  it("matches supplemental context senders through role allowlists", () => {
    const isAllowed = createDiscordSupplementalContextAccessChecker({
      channelConfig: {
        allowed: true,
        roles: ["role:ops", "123"],
      },
      isGuild: true,
    });

    expect(
      isAllowed({
        id: "user-2",
        memberRoleIds: ["123"],
      }),
    ).toBe(true);
    expect(
      isAllowed({
        id: "user-3",
        memberRoleIds: ["999"],
      }),
    ).toBe(false);
  });

  it("matches supplemental context senders by plain username when name matching is enabled", () => {
    const isAllowed = createDiscordSupplementalContextAccessChecker({
      channelConfig: {
        allowed: true,
        users: ["alice"],
      },
      allowNameMatching: true,
      isGuild: true,
    });

    expect(
      isAllowed({
        id: "user-2",
        name: "Alice",
        tag: "Alice#1234",
      }),
    ).toBe(true);
  });

  it("checks supplemental context senders against every entry for the channel name", () => {
    const guildInfo = { channels: { caf: {}, café: { users: ["111"] } } };
    const isAllowed = createDiscordSupplementalContextAccessChecker({
      channelConfig: resolveDiscordChannelConfig({
        guildInfo,
        channelId: "246",
        channelName: "café",
        channelSlug: "caf",
      }),
      guildInfo,
      isGuild: true,
    });

    expect(isAllowed({ id: "111" })).toBe(true);
    expect(isAllowed({ id: "222" })).toBe(false);
  });
});

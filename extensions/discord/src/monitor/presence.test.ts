import { describe, expect, it } from "vitest";
import { resolveDiscordPresenceUpdate } from "./presence.js";

describe("resolveDiscordPresenceUpdate", () => {
  const online = { status: "online", activities: [], since: null, afk: false };

  it.each([
    { config: {}, expected: online },
    { config: { status: "dnd" }, expected: { ...online, status: "dnd" } },
  ] as const)("sets $expected.status presence without activity", ({ config, expected }) => {
    expect(resolveDiscordPresenceUpdate(config)).toEqual(expected);
  });

  it("includes custom activity by default", () => {
    expect(resolveDiscordPresenceUpdate({ activity: "Helping humans" })).toEqual({
      ...online,
      activities: [{ type: 4, name: "Custom Status", state: "Helping humans" }],
    });
  });

  it("respects explicit activityType", () => {
    expect(resolveDiscordPresenceUpdate({ activity: "test", activityType: 3 })).toMatchObject({
      activities: [{ type: 3, name: "test" }],
    });
  });

  it("sets streaming URL for type 1", () => {
    expect(
      resolveDiscordPresenceUpdate({
        activity: "Live",
        activityType: 1,
        activityUrl: "https://twitch.tv/test",
      }),
    ).toEqual({
      ...online,
      activities: [{ type: 1, name: "Live", url: "https://twitch.tv/test" }],
    });
  });
});

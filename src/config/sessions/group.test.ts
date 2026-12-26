import { describe, expect, it } from "vitest";
import type { MsgContext } from "../../auto-reply/templating.js";
import { buildGroupDisplayTitle } from "./group-display.js";
import { resolveGroupSessionKey } from "./group.js";

describe("resolveGroupSessionKey", () => {
  it("preserves Signal group ids from the originating target", () => {
    const mixedGroupId = "VWATodkf2hc8zdOS76q9Tb0+5Bi522E03qLdaQ/9ypg=";
    const ctx = {
      Provider: "signal",
      ChatType: "group",
      From: "signal:+15551234567",
      OriginatingTo: `signal:group:${mixedGroupId}`,
    } satisfies Partial<MsgContext>;

    expect(resolveGroupSessionKey(ctx as MsgContext)).toEqual({
      key: `signal:group:${mixedGroupId}`,
      channel: "signal",
      id: mixedGroupId,
      chatType: "group",
    });
  });

  it("preserves empty opaque segments in originating group ids", () => {
    const ctx = {
      Provider: "matrix",
      ChatType: "channel",
      From: "matrix:channel:!room:[2001:db8::1]",
    } satisfies Partial<MsgContext>;

    expect(resolveGroupSessionKey(ctx as MsgContext)).toEqual({
      key: "matrix:channel:!room:[2001:db8::1]",
      channel: "matrix",
      id: "!room:[2001:db8::1]",
      chatType: "channel",
    });
  });

  it("rejects empty structural group-route segments", () => {
    const ctx = {
      Provider: "telegram",
      ChatType: "group",
      From: "telegram::group:room",
    } satisfies Partial<MsgContext>;

    expect(resolveGroupSessionKey(ctx as MsgContext)).toBeNull();
  });
});

describe("buildGroupDisplayTitle", () => {
  it("prefers the native channel name with optional space prefix", () => {
    expect(buildGroupDisplayTitle({ groupChannel: "general" })).toBe("#general");
    expect(buildGroupDisplayTitle({ groupChannel: "#general", space: "Acme" })).toBe(
      "Acme #general",
    );
    expect(buildGroupDisplayTitle({ groupChannel: "general", subject: "Topic" })).toBe("#general");
  });

  it("prefers a named Discord thread over the parent channel label", () => {
    expect(
      buildGroupDisplayTitle({
        provider: "discord",
        groupChannel: "#general",
        space: "1578088371077644418",
        topicName: "Slow nightly backup",
      }),
    ).toBe("Slow nightly backup");
    expect(
      buildGroupDisplayTitle({
        provider: "discord",
        subject: "OpenClaw Devs",
        topicName: "Slow nightly backup",
      }),
    ).toBe("OpenClaw Devs / Slow nightly backup");
    expect(
      buildGroupDisplayTitle({
        provider: "discord",
        subject: "#general",
        topicName: "Slow nightly backup",
      }),
    ).toBe("Slow nightly backup");
  });

  it("keeps the existing group title precedence for non-Discord providers", () => {
    expect(
      buildGroupDisplayTitle({
        provider: "telegram",
        groupChannel: "#Project Team",
        topicName: "Planning",
      }),
    ).toBe("#Project Team");
    expect(buildGroupDisplayTitle({ provider: "telegram", topicName: "Planning" })).toBe(
      "Planning",
    );
    expect(
      buildGroupDisplayTitle({ subject: "OpenClaw Devs", topicName: "Slow nightly backup" }),
    ).toBe("OpenClaw Devs / Slow nightly backup");
  });

  it("falls back to the chat subject, then the space, then undefined", () => {
    expect(buildGroupDisplayTitle({ subject: "OpenClaw Devs" })).toBe("OpenClaw Devs");
    expect(buildGroupDisplayTitle({ space: "Acme" })).toBe("Acme");
    expect(buildGroupDisplayTitle({})).toBeUndefined();
    expect(buildGroupDisplayTitle({ subject: "  " })).toBeUndefined();
  });
});

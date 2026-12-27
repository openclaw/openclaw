import { describe, expect, it } from "vitest";
import { projectSessionSharingDelivery } from "../config/sessions/session-entry-provenance.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { resolveTelegramSessionGroup } from "./session-channel-group.js";

function entry(groupId: string, topic?: string): SessionEntry {
  const target = topic ? `${groupId}:topic:${topic}` : groupId;
  return {
    sessionId: "channel-session",
    updatedAt: 1,
    createdVia: "channel",
    delivery: {
      kind: "external",
      route: {
        channel: "telegram",
        accountId: "default",
        target: { to: `telegram:${target}` },
        ...(topic ? { thread: { id: topic } } : {}),
      },
      context: {},
      origin: { provider: "telegram", chatType: "group", nativeChannelId: target },
    },
  };
}

describe("Telegram session group provenance", () => {
  it.each([
    ["-100123450001", undefined],
    ["-100123450001", "7641"],
    ["-123456", undefined],
    ["-123456", "42"],
  ])("accepts a consistent channel-created group %s topic %s", (groupId, topic) => {
    const suffix = topic ? `:topic:${topic}` : "";
    expect(
      resolveTelegramSessionGroup(
        `agent:main:telegram:group:${groupId}${suffix}`,
        entry(groupId, topic),
      ),
    ).toEqual({
      accountId: "default",
      groupId,
    });
  });

  it("keeps the chat-only General route when native ingress refreshes the origin", () => {
    const source = entry("-123456", "1");
    if (source.delivery?.kind !== "external") {
      throw new Error("expected external route");
    }
    const key = "agent:main:telegram:group:-123456:topic:1";
    const { route, origin } = source.delivery;
    route.target = { to: "telegram:-123456" };
    expect(resolveTelegramSessionGroup(key, source)).toEqual({
      accountId: "default",
      groupId: "-123456",
    });
    origin.nativeChannelId = "-123456:topic:2";
    expect(resolveTelegramSessionGroup(key, source)).toBeUndefined();
    origin.nativeChannelId = "-123456:topic:1";
    route.thread = { id: "2" };
    expect(resolveTelegramSessionGroup(key, source)).toBeUndefined();
    origin.nativeChannelId = "-123456:topic:2";
    expect(
      resolveTelegramSessionGroup("agent:main:telegram:group:-123456:topic:2", source),
    ).toBeUndefined();
  });

  it.each([undefined, "42", "1"])(
    "reads a projected legacy group with exact channel evidence (topic %s)",
    (topic) => {
      const source = entry("-123456", topic);
      if (source.delivery?.kind !== "external") {
        throw new Error("expected external route");
      }
      const target = topic ? `-123456:topic:${topic}` : "-123456";
      const key = `agent:main:telegram:group:${target}`;
      const origin = source.delivery.origin;
      delete origin.nativeChannelId;
      origin.from = `telegram:group:${target}`;
      origin.accountId = "default";
      origin.to = topic === "1" ? "telegram:-123456" : `telegram:${target}`;
      origin.threadId = topic;
      source.delivery.route.target = { to: origin.to };
      const projected = () =>
        resolveTelegramSessionGroup(key, {
          ...source,
          delivery: projectSessionSharingDelivery(source.delivery),
        });
      expect(projected()).toEqual({ accountId: "default", groupId: "-123456" });
      expect(
        resolveTelegramSessionGroup(key, { ...source, access: { mode: "creator" } }),
      ).toBeUndefined();
      for (const change of [
        { from: undefined },
        { to: undefined },
        { accountId: undefined },
        { from: "telegram:group:-999" },
        { to: "telegram:-999" },
        { threadId: "99" },
        { nativeChannelId: "-999" },
        { nativeChannelId: "" },
      ]) {
        source.delivery.origin = { ...origin, ...change };
        expect(projected()).toBeUndefined();
      }
    },
  );

  it("rejects GUI provenance and explicit private ACL even with a Telegram-looking route", () => {
    const key = "agent:main:telegram:group:-123456:topic:42";
    const source = entry("-123456", "42");
    expect(resolveTelegramSessionGroup(key, { ...source, access: { mode: "source" } })).toEqual({
      accountId: "default",
      groupId: "-123456",
    });
    expect(resolveTelegramSessionGroup(key, { ...source, createdVia: "operator" })).toBeUndefined();
    expect(
      resolveTelegramSessionGroup(key, { ...source, access: { mode: "creator" } }),
    ).toBeUndefined();
    expect(resolveTelegramSessionGroup(key, { ...source, visibility: "draft" })).toBeUndefined();
    expect(resolveTelegramSessionGroup(key, { ...source, incognito: true })).toBeUndefined();
  });

  it("rejects direct sessions, missing account, and mismatched groups or topics", () => {
    const source = entry("-123456", "42");
    expect(
      resolveTelegramSessionGroup("agent:main:telegram:direct:123456", source),
    ).toBeUndefined();
    expect(
      resolveTelegramSessionGroup("agent:main:telegram:group:-123456:topic:43", source),
    ).toBeUndefined();
    expect(
      resolveTelegramSessionGroup("agent:main:telegram:group:-987654:topic:42", source),
    ).toBeUndefined();
    if (source.delivery?.kind !== "external") {
      throw new Error("expected external route");
    }
    source.delivery.route.accountId = undefined;
    expect(
      resolveTelegramSessionGroup("agent:main:telegram:group:-123456:topic:42", source),
    ).toBeUndefined();
  });
});

import {
  createDirectoryTestRuntime,
  expectDirectorySurface,
} from "openclaw/plugin-sdk/channel-test-helpers";
import { expectDefined } from "openclaw/plugin-sdk/expect-runtime";
import { describe, expect, it } from "vitest";
import { zaloPlugin } from "./channel.js";

describe("zalo directory", () => {
  it("does not claim ambiguous bare chat ids as canonical sessions", async () => {
    const route = await zaloPlugin.messaging?.resolveOutboundSessionRoute?.({
      cfg: {},
      agentId: "main",
      target: "123456789",
    });

    expect(route?.recipientSessionExact).toBe(false);
  });

  it("distinguishes user ids from group ids", () => {
    expect(zaloPlugin.messaging?.inferTargetChatType?.({ to: "user:123" })).toBe("direct");
    expect(zaloPlugin.messaging?.inferTargetChatType?.({ to: "group:456" })).toBe("group");
  });

  it("normalizes spaced zalo prefixes in allowFrom and pairing entries", async () => {
    const directory = expectDirectorySurface(zaloPlugin.directory);
    const allowFrom = ["  zalo:123  ", "  zl:234  ", " 345 "];
    const params = {
      cfg: { channels: { zalo: { allowFrom } } },
      runtime: createDirectoryTestRuntime(),
    };
    const peers = await directory.listPeers(params);
    expect(peers).toStrictEqual([
      { kind: "user", id: "123" },
      { kind: "user", id: "234" },
      { kind: "user", id: "345" },
    ]);

    await expect(directory.listGroups(params)).resolves.toStrictEqual([]);

    expect(zaloPlugin.pairing?.normalizeAllowEntry?.("  zalo:123  ")).toBe("123");
    expect(zaloPlugin.messaging?.normalizeTarget?.("  zl:234  ")).toBe("zalo:234");
  });

  it("recognizes opaque Bot API chat ids as direct targets", () => {
    const looksLikeId = expectDefined(
      zaloPlugin.messaging?.targetResolver?.looksLikeId,
      "Zalo target resolver",
    );

    expect(looksLikeId("123456", "123456")).toBe(true);
    expect(looksLikeId("3becaa50ae12474c1e03", "3becaa50ae12474c1e03")).toBe(true);
    expect(looksLikeId("abc.xyz", "abc.xyz")).toBe(true);
    expect(looksLikeId("zalo:49270a5f8f1c66423f0d", "49270a5f8f1c66423f0d")).toBe(true);
    expect(looksLikeId("zalo:abc.xyz", "abc.xyz")).toBe(true);
    expect(looksLikeId("zl:3becaa50ae12474c1e03", "3becaa50ae12474c1e03")).toBe(true);
    expect(looksLikeId("zl:abc.xyz", "abc.xyz")).toBe(true);
    expect(looksLikeId("support", "support")).toBe(true);
    expect(looksLikeId("zalo:  ", "")).toBe(false);
  });
});

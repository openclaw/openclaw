// Zalo tests cover channelirectory plugin behavior.
import {
  createDirectoryTestRuntime,
  expectDirectorySurface,
} from "openclaw/plugin-sdk/channel-test-helpers";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import type { RuntimeEnv } from "openclaw/plugin-sdk/runtime-env";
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

  const runtimeEnv = createDirectoryTestRuntime() as RuntimeEnv;
  const directory = expectDirectorySurface(zaloPlugin.directory);

  async function expectPeersFromAllowFrom(allowFrom: string[]) {
    const cfg = {
      channels: {
        zalo: {
          allowFrom,
        },
      },
    } as unknown as OpenClawConfig;

    const peers = await directory.listPeers({
      cfg,
      accountId: undefined,
      query: undefined,
      limit: undefined,
      runtime: runtimeEnv,
    });
    expect(peers).toStrictEqual([
      { kind: "user", id: "123" },
      { kind: "user", id: "234" },
      { kind: "user", id: "345" },
    ]);

    await expect(
      directory.listGroups({
        cfg,
        accountId: undefined,
        query: undefined,
        limit: undefined,
        runtime: runtimeEnv,
      }),
    ).resolves.toStrictEqual([]);
  }

  it("normalizes spaced zalo prefixes in allowFrom and pairing entries", async () => {
    await expectPeersFromAllowFrom(["  zalo:123  ", "  zl:234  ", " 345 "]);

    expect(zaloPlugin.pairing?.normalizeAllowEntry?.("  zalo:123  ")).toBe("123");
    expect(zaloPlugin.messaging?.normalizeTarget?.("  zl:234  ")).toBe("zalo:234");
  });

  it("recognizes opaque Bot API chat ids as direct targets", () => {
    const looksLikeId = zaloPlugin.messaging?.targetResolver?.looksLikeId;
    if (!looksLikeId) {
      throw new Error("expected Zalo target resolver");
    }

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

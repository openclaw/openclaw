import { describe, expect, it } from "vitest";
import { twitchPlugin } from "../../../extensions/twitch/api.js";
import type { OpenClawConfig } from "../../config/config.js";
import { resolveOutboundTarget } from "./targets.js";

function publishedTwitchConfig(allowFrom?: string[]): OpenClawConfig {
  return {
    channels: {
      twitch: {
        username: "bot",
        accessToken: "oauth:test",
        clientId: "cid",
        channel: "home",
        ...(allowFrom ? { allowFrom } : {}),
      },
    },
  } as OpenClawConfig;
}

async function resolve(
  mode: "implicit" | "heartbeat" | "explicit",
  to: string,
  cfg: OpenClawConfig,
) {
  return await resolveOutboundTarget({
    channel: "twitch",
    plugin: twitchPlugin,
    to,
    cfg,
    mode,
  });
}

describe("twitch restricted delivery", () => {
  it("reads a v2026.12.1 root allowFrom through outbound target resolution", async () => {
    const cfg = publishedTwitchConfig(["user:alice", "dm:bob"]);
    expect(twitchPlugin.config.resolveAllowFrom?.({ cfg, accountId: "default" })).toEqual([
      "user:alice",
      "dm:bob",
    ]);

    for (const mode of ["implicit", "heartbeat"] as const) {
      const refused = await resolve(mode, "#anychannel", cfg);
      expect(refused.ok).toBe(false);
      if (!refused.ok) {
        expect(refused.error.message).toBe(
          "Direct-message addresses are unsupported in Twitch allowFrom. Use Twitch user IDs.",
        );
      }
    }
  });

  it("keeps channel delivery for a documented numeric user id", async () => {
    const cfg = publishedTwitchConfig(["123456789"]);
    for (const mode of ["implicit", "heartbeat"] as const) {
      await expect(resolve(mode, "#home", cfg)).resolves.toEqual({ ok: true, to: "home" });
      await expect(resolve(mode, "#other", cfg)).resolves.toEqual({ ok: true, to: "other" });
    }
  });

  it("keeps empty, wildcard, channel, and explicit delivery", async () => {
    await expect(resolve("implicit", "#anychannel", publishedTwitchConfig())).resolves.toEqual({
      ok: true,
      to: "anychannel",
    });
    await expect(resolve("heartbeat", "#anychannel", publishedTwitchConfig([]))).resolves.toEqual({
      ok: true,
      to: "anychannel",
    });
    await expect(resolve("implicit", "#other", publishedTwitchConfig(["*"]))).resolves.toEqual({
      ok: true,
      to: "other",
    });
    const listed = publishedTwitchConfig(["#home"]);
    await expect(resolve("heartbeat", "#home", listed)).resolves.toEqual({
      ok: true,
      to: "home",
    });
    const rejected = await resolve("implicit", "#other", listed);
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) {
      expect(rejected.error.message).toBe("Delivering to Twitch requires target <channel-name>");
    }
    await expect(
      resolve("explicit", "#anychannel", publishedTwitchConfig(["user:alice", "dm:bob"])),
    ).resolves.toEqual({ ok: true, to: "anychannel" });
  });
});

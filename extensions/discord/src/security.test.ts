import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { describe, expect, it } from "vitest";
import { resolveDiscordAccount } from "./accounts.js";
import { discordSecurityAdapter } from "./security.js";

describe("discordSecurityAdapter.resolveDmPolicy", () => {
  it("normalizes numeric pk entries and classifies snowflake and tag entries", () => {
    const cfg = { channels: { discord: { token: "test-token" } } } as OpenClawConfig;
    const account = resolveDiscordAccount({ cfg, accountId: "default" });
    const policy = discordSecurityAdapter.resolveDmPolicy?.({
      cfg,
      accountId: "default",
      account,
    });

    expect(policy?.classifyEntryAuthentication?.("123456789012345678")).toBe("verified");
    expect(policy?.classifyEntryAuthentication?.("alice#0001")).toBe("mutable");
    expect(policy?.classifyEntryAuthentication?.("alice")).toBe("mutable");
    expect(policy?.normalizeEntry?.("pk:123456789012345678")).toBe("123456789012345678");
    expect(policy?.normalizeEntry?.("pk: 123456789012345678")).toBe("123456789012345678");
  });
});

describe("discordSecurityAdapter.collectWarnings", () => {
  it("records an intentional open groupPolicy as a non-blocking posture advisory", () => {
    const cfg = {
      channels: {
        discord: {
          token: "test-token",
          groupPolicy: "open",
        },
      },
    } as OpenClawConfig;
    const account = resolveDiscordAccount({ cfg, accountId: "default" });

    expect(
      discordSecurityAdapter.collectWarnings?.({
        cfg,
        account,
      }),
    ).toEqual([
      {
        checkId: "channels.discord.groups.open",
        severity: "warn",
        title: "Discord security warning",
        detail:
          'Discord guilds: groupPolicy="open" with no guild/channel allowlist; any channel can trigger (mention-gated). Set channels.discord.groupPolicy="allowlist" and configure channels.discord.guilds.<id>.channels.',
      },
    ]);
  });
});

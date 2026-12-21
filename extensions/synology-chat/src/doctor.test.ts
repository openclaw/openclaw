import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { describe, expect, it } from "vitest";
import { normalizeCompatibilityConfig } from "./doctor-contract.js";
import { synologyChatDoctor } from "./doctor.js";

async function collectWarnings(cfg: OpenClawConfig): Promise<string[]> {
  return (
    (await synologyChatDoctor.collectPreviewWarnings?.({
      cfg,
      doctorFixCommand: "openclaw doctor --fix",
    })) ?? []
  );
}

describe("synologyChatDoctor", () => {
  it("removes stale joinIntro settings once without changing other fields", () => {
    const cfg = {
      channels: {
        "synology-chat": {
          joinIntro: true,
          botName: "NAS",
          accounts: { work: { joinIntro: false, enabled: false } },
        },
      },
    };
    const repair = normalizeCompatibilityConfig({ cfg });
    expect(repair.config.channels?.["synology-chat"]).toEqual({
      botName: "NAS",
      accounts: { work: { enabled: false } },
    });
    expect(repair.changes).toHaveLength(2);
    expect(normalizeCompatibilityConfig({ cfg: repair.config }).changes).toEqual([]);
  });

  it("repairs pairing at both scopes without changing allowlists or supported policies", async () => {
    const cfg = {
      channels: {
        "synology-chat": {
          dmPolicy: "pairing",
          allowedUserIds: ["123"],
          accounts: {
            work: { dmPolicy: "pairing", allowedUserIds: "456" },
            empty: { dmPolicy: "pairing", allowedUserIds: [] },
            open: { dmPolicy: "open", allowedUserIds: ["*"] },
            disabled: { dmPolicy: "disabled" },
            inherited: { botName: "NAS" },
          },
        },
      },
    } satisfies OpenClawConfig;
    const repair = synologyChatDoctor.normalizeCompatibilityConfig?.({ cfg });
    expect(repair?.config.channels?.["synology-chat"]).toEqual({
      dmPolicy: "allowlist",
      allowedUserIds: ["123"],
      accounts: {
        ...cfg.channels["synology-chat"].accounts,
        work: { dmPolicy: "allowlist", allowedUserIds: "456" },
        empty: { dmPolicy: "allowlist", allowedUserIds: [] },
      },
    });
    expect(repair?.changes).toHaveLength(3);
    expect(cfg.channels["synology-chat"].dmPolicy).toBe("pairing");
  });

  it("reports an attachment-only setup gap without calling the account unconfigured", async () => {
    const warnings = await collectWarnings({
      channels: {
        "synology-chat": {
          enabled: true,
          token: "token",
          incomingUrl: "https://nas.example.com/incoming",
        },
      },
    });
    expect(warnings.join("\n")).toContain("attachments are unavailable");
    expect(warnings.join("\n")).toContain("Text and inbound messages are unaffected");
  });

  it("accepts a valid exact HTTPS callback and reports invalid values", async () => {
    const valid = await collectWarnings({
      channels: {
        "synology-chat": {
          enabled: true,
          token: "token",
          incomingUrl: "https://nas.example.com/incoming",
          webhookUrl: "https://gateway.example.com/webhook/synology?proxy=keep",
        },
      },
    });
    expect(valid).toEqual([]);

    const invalid = await collectWarnings({
      channels: {
        "synology-chat": {
          enabled: true,
          token: "token",
          incomingUrl: "https://nas.example.com/incoming",
          webhookUrl: "http://gateway.example.com/webhook/synology",
        },
      },
    });
    expect(invalid.join("\n")).toContain("must be an absolute HTTPS URL");
  });

  it("requires a named route to configure its own exact public callback", async () => {
    const warnings = await collectWarnings({
      channels: {
        "synology-chat": {
          token: "base-token",
          incomingUrl: "https://nas.example.com/incoming",
          webhookUrl: "https://gateway.example.com/webhook/synology",
          accounts: {
            work: {
              token: "work-token",
              webhookPath: "/webhook/synology-work",
            },
          },
        },
      },
    });

    expect(warnings.join("\n")).toContain(
      "channels.synology-chat.accounts.work.webhookUrl: attachments are unavailable",
    );
  });
});

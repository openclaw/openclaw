import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { describe, expect, it } from "vitest";
import { hasTelegramAccountConfig, listTelegramAccountIds } from "./account-config.js";
import { isTelegramIngressPolicyEnabled } from "./telegram-ingress-account-policy.js";

describe("Telegram ingress policy opt-in", () => {
  it("does not give a binding-named account the root opt-in when the accounts map is empty", () => {
    const cfg: OpenClawConfig = {
      bindings: [{ match: { channel: "telegram", accountId: "ops" }, agentId: "ops" }],
      channels: { telegram: { botToken: "1:test", beforeChannelIngress: true } },
    };

    expect(listTelegramAccountIds(cfg)).toEqual(["default", "ops"]);
    expect(hasTelegramAccountConfig(cfg, "ops")).toBe(true);
    expect(isTelegramIngressPolicyEnabled(cfg, "default")).toBe(true);
    expect(isTelegramIngressPolicyEnabled(cfg, "ops")).toBe(false);
  });

  it("keeps the root opt-in for the implicit default account when another named account exists", () => {
    const cfg: OpenClawConfig = {
      channels: { telegram: { beforeChannelIngress: true, accounts: { named: {} } } },
    };

    expect(isTelegramIngressPolicyEnabled(cfg, "default")).toBe(true);
    expect(isTelegramIngressPolicyEnabled(cfg, "named")).toBe(false);
  });

  it("reads the opt-in from the account entry, never from the root", () => {
    const optedIn: OpenClawConfig = {
      channels: {
        telegram: {
          beforeChannelIngress: true,
          accounts: { named: { beforeChannelIngress: true } },
        },
      },
    };

    expect(isTelegramIngressPolicyEnabled(optedIn, "named")).toBe(true);
    expect(
      isTelegramIngressPolicyEnabled(
        { channels: { telegram: { accounts: { named: { beforeChannelIngress: true } } } } },
        "default",
      ),
    ).toBe(false);
    expect(
      isTelegramIngressPolicyEnabled(
        { channels: { telegram: { beforeChannelIngress: true, accounts: { default: {} } } } },
        "default",
      ),
    ).toBe(false);
  });
});

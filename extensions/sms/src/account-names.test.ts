import { describe, expect, it } from "vitest";
import { inspectSmsAccount, resolveSmsAccount } from "./accounts.js";
import { smsPlugin } from "./channel.js";
import { SmsConfigSchema } from "./config-schema.js";

describe("SMS account display names", () => {
  it.each([
    { scenario: "named account", accounts: [{ accountId: "alpha", name: "Alerts" }] },
    { scenario: "sibling account", accounts: [{ accountId: "beta", name: "Support" }] },
    { scenario: "inherited name", accounts: [{ accountId: "inherited", name: "Parent" }] },
    { scenario: "configured default", accounts: [{ accountId: undefined, name: "Support" }] },
    {
      scenario: "interleaved accounts",
      accounts: [
        { accountId: "alpha", name: "Alerts" },
        { accountId: "beta", name: "Support" },
        { accountId: "alpha", name: "Alerts" },
      ],
    },
  ])(
    "keeps the $scenario label consistent across account and status readers",
    async ({ accounts }) => {
      const cfg = {
        channels: {
          sms: SmsConfigSchema.parse({
            name: "Parent",
            defaultAccount: "beta",
            accounts: {
              alpha: { name: "Alerts", fromNumber: "+15555550101" },
              beta: { name: "Support", fromNumber: "+15555550102" },
              inherited: { fromNumber: "+15555550103" },
            },
          }),
        },
      };
      for (const { accountId, name } of accounts) {
        const account = resolveSmsAccount(cfg, accountId);
        expect(inspectSmsAccount(cfg, accountId).name).toBe(name);
        expect(smsPlugin.config.describeAccount?.(account, cfg).name).toBe(name);
        const snapshot = await smsPlugin.status?.buildAccountSnapshot?.({ cfg, account });
        expect(snapshot?.name).toBe(name);
      }
    },
  );

  it.each([
    {
      name: undefined,
      fromNumber: "+15555550101",
      messagingServiceSid: "MG-test",
      expected: "+15555550101",
    },
    {
      name: "  ",
      fromNumber: "+15555550101",
      messagingServiceSid: "MG-test",
      expected: "+15555550101",
    },
    { name: undefined, fromNumber: "", messagingServiceSid: "MG-test", expected: "MG-test" },
    { name: undefined, fromNumber: "", messagingServiceSid: "", expected: "SMS" },
  ])(
    "preserves the existing $expected fallback",
    async ({ name, fromNumber, messagingServiceSid, expected }) => {
      const cfg = { channels: { sms: { name, fromNumber, messagingServiceSid } } };
      const account = resolveSmsAccount(cfg);
      expect(inspectSmsAccount(cfg).name).toBe(expected);
      expect(smsPlugin.config.describeAccount?.(account, cfg).name).toBe(expected);
      const snapshot = await smsPlugin.status?.buildAccountSnapshot?.({ cfg, account });
      expect(snapshot?.name).toBe(expected);
    },
  );
});

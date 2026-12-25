import { createQueuedWizardPrompter } from "openclaw/plugin-sdk/plugin-test-runtime";
import { moveSingleAccountChannelSectionToDefaultAccount } from "openclaw/plugin-sdk/setup";
import { describe, expect, it } from "vitest";
import { whatsappSetupPlugin } from "./channel.setup.js";
import {
  createSeparatePhoneHarness,
  createWhatsAppAllowlistModeInput,
  createWhatsAppPersonalPhoneHarness,
  createWhatsAppRootAllowFromConfig,
  createWhatsAppWorkAccountConfig,
  expectWhatsAppAllowlistModeSetup,
  expectWhatsAppDefaultAccountAccessNote,
  expectWhatsAppOpenPolicySetup,
  expectWhatsAppPersonalPhoneSetup,
  expectWhatsAppWorkAccountAccessNote,
  expectWhatsAppWorkAccountOpenAccess,
  runFinalizeWithHarness,
  whatsappConfig,
  workConfig,
} from "./setup-test-helpers.js";

describe("WhatsApp setup access", () => {
  it.each(["work", ""])("writes scoped DM policy for selected account %j", async (accountId) => {
    const harness = createSeparatePhoneHarness(["separate", "open"]);
    const named = await runFinalizeWithHarness({
      harness,
      accountId,
      cfg: createWhatsAppWorkAccountConfig(accountId ? {} : { defaultAccount: "work" }),
    });

    expectWhatsAppWorkAccountOpenAccess(named.cfg);
    expectWhatsAppWorkAccountAccessNote(harness);
  });

  it("enables allowlist self-chat mode for personal-phone setup", async () => {
    const harness = createWhatsAppPersonalPhoneHarness();

    const result = await runFinalizeWithHarness({ harness });

    expectWhatsAppPersonalPhoneSetup(result.cfg);
  });

  it("forces wildcard allowFrom for open policy without allowFrom follow-up prompts", async () => {
    const harness = createSeparatePhoneHarness(["separate", "open"]);

    const result = await runFinalizeWithHarness({
      harness,
      cfg: createWhatsAppRootAllowFromConfig(),
    });

    expectWhatsAppOpenPolicySetup(result.cfg, harness);
  });

  it("asks for numbers directly when an allowlist has no senders", async () => {
    const harness = createQueuedWizardPrompter({
      confirmValues: [false],
      ...createWhatsAppAllowlistModeInput(),
    });
    const result = await runFinalizeWithHarness({ harness });

    expect(harness.select).toHaveBeenCalledTimes(2);
    expectWhatsAppAllowlistModeSetup(result.cfg);
  });

  it.each([
    { policy: "allowlist", mode: "keep", expected: ["+15555550123"] },
    { policy: "allowlist", mode: "list", expected: ["15555550124"] },
    { policy: "pairing", mode: "unset", expected: undefined },
  ])(
    "offers the sender choices for $policy and applies $mode",
    async ({ policy, mode, expected }) => {
      const harness = createSeparatePhoneHarness(["separate", policy, mode]);
      if (mode === "list") {
        harness.text.mockResolvedValueOnce("+15555550124");
      }
      const result = await runFinalizeWithHarness({
        harness,
        cfg: createWhatsAppRootAllowFromConfig(),
      });

      const choices = policy === "pairing" ? ["keep", "unset", "list"] : ["keep", "list"];
      expect(harness.select).toHaveBeenLastCalledWith(
        expect.objectContaining({
          options: choices.map((value) => expect.objectContaining({ value })),
        }),
      );
      expect(result.cfg.channels?.whatsapp?.dmPolicy).toBe(policy);
      expect(result.cfg.channels?.whatsapp?.allowFrom).toEqual(expected);
    },
  );

  it.each([
    [["separate", "allowlist"], "Invalid WhatsApp allowFrom list"],
    [["personal"], "Invalid WhatsApp owner number"],
  ] as const)("rejects undefined input for %j", async (selectValues, error) => {
    const harness = createSeparatePhoneHarness([...selectValues]);
    harness.text.mockResolvedValueOnce(undefined);
    await expect(runFinalizeWithHarness({ harness })).rejects.toThrow(error);
  });

  it("surfaces mixed-case default-account group warning paths for named accounts", () => {
    const warnings = whatsappSetupPlugin.security?.collectWarnings?.({
      cfg: whatsappConfig({
        accounts: {
          Default: { groupPolicy: "open" },
          work: { authDir: "/tmp/work" },
        },
      }),
      accountId: "work",
      account: {
        accountId: "work",
        enabled: true,
        sendReadReceipts: true,
        authDir: "/tmp/work",
        isLegacyAuthDir: false,
        groupPolicy: "open",
      },
    });

    expect(warnings).toEqual([
      {
        checkId: "channels.whatsapp.groups.open",
        severity: "warn",
        title: "WhatsApp security warning",
        detail:
          'WhatsApp groups: groupPolicy="open" with no channels.whatsapp.accounts.Default.groups allowlist; any group can add + ping (mention-gated). Set channels.whatsapp.accounts.Default.groupPolicy="allowlist" + channels.whatsapp.accounts.Default.groupAllowFrom or configure channels.whatsapp.accounts.Default.groups.',
      },
    ]);
  });

  it.each(["default", "Default"])(
    "writes scoped DM policy to %s without duplicate keys",
    async (key) => {
      const harness = createSeparatePhoneHarness(["separate", "open"]);
      const authDir = "/tmp/default-auth";
      const result = await runFinalizeWithHarness({
        harness,
        cfg: workConfig({
          accounts: {
            work: { authDir: "/tmp/work" },
            ...(key === "Default" ? { Default: { authDir } } : {}),
          },
        }),
      });
      const channel = result.cfg.channels?.whatsapp;
      expect(channel?.dmPolicy).toBeUndefined();
      expect(channel?.allowFrom).toBeUndefined();
      expect(channel?.accounts?.[key]).toMatchObject({ dmPolicy: "open", allowFrom: ["*"] });
      if (key === "Default") {
        expect(channel?.accounts?.Default?.authDir).toBe(authDir);
        expect(channel?.accounts?.default).toBeUndefined();
      } else {
        expectWhatsAppDefaultAccountAccessNote(harness);
      }
    },
  );

  it("keeps shared root policy while writing an explicit scoped auth directory", () => {
    const cfg = whatsappConfig({
      dmPolicy: "allowlist",
      allowFrom: ["+15550001111"],
      accounts: { work: { authDir: "/synthetic/work" } },
    });
    const setup = whatsappSetupPlugin.setupContract!;
    const preserved = moveSingleAccountChannelSectionToDefaultAccount({
      cfg,
      channelKey: "whatsapp",
      setupSurface: setup,
    });
    expect(preserved).toEqual(cfg);
    const next = setup.applyAccountConfig({
      cfg: preserved,
      accountId: "default",
      input: { authDir: "/synthetic/default" },
    });
    expect(next.channels?.whatsapp?.accounts).toEqual({
      work: { authDir: "/synthetic/work" },
      default: { enabled: true, authDir: "/synthetic/default" },
    });
    expect(next.channels?.whatsapp?.allowFrom).toEqual(["+15550001111"]);
  });
});

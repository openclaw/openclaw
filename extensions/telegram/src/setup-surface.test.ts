import {
  createPluginSetupWizardConfigure,
  createQueuedWizardPrompter,
  createTestWizardPrompter,
  runSetupWizardConfigure,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { DEFAULT_ACCOUNT_ID } from "openclaw/plugin-sdk/setup";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRuntimeSpies } from "../../test-support/runtime-spies.js";
import { telegramSetupPlugin } from "./channel.setup.js";
import { probeTelegram } from "./probe.js";
import { telegramSetupContract } from "./setup-core.js";
import { telegramSetupDmPolicy } from "./setup-surface.helpers.js";
import { telegramSetupWizard } from "./setup-surface.js";
import { resolveTelegramToken } from "./token.js";

vi.mock(import("./probe.js"), async (importOriginal) => ({
  ...(await importOriginal()),
  probeTelegram: vi.fn(),
}));

async function setupBot(...textValues: string[]) {
  const { prompter } = createQueuedWizardPrompter({ textValues });
  const { cfg } = await runSetupWizardConfigure({
    configure: createPluginSetupWizardConfigure(telegramSetupPlugin),
    cfg: { channels: { telegram: { accounts: { default: { botToken: "previous" } } } } },
    prompter,
    options: { secretInputMode: "plaintext" as const },
  });
  return { token: resolveTelegramToken(cfg).token, prompter };
}

describe("Telegram setup", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("checks each correction and keeps only the accepted bot", async () => {
    vi.mocked(probeTelegram)
      .mockResolvedValueOnce({ ok: false, status: 401, elapsedMs: 1 })
      .mockResolvedValueOnce({ ok: false, status: 404, elapsedMs: 1 })
      .mockResolvedValueOnce({ ok: true, elapsedMs: 1 });
    const { token, prompter } = await setupBot("mistyped", "revoked", "corrected");
    expect(token).toBe("corrected");
    expect(prompter.note).toHaveBeenCalledWith(
      expect.stringMatching(/Telegram rejected.*@BotFather/),
      "Telegram connection",
    );
  });
  it("allows offline setup with a connection warning", async () => {
    vi.mocked(probeTelegram).mockResolvedValueOnce({ ok: false, status: null, elapsedMs: 1 });
    const { token, prompter } = await setupBot("bot-secret");
    expect(token).toBe("bot-secret");
    expect(prompter.note).toHaveBeenCalledWith(
      expect.stringMatching(/offline\.\nDocs: .*docs\.openclaw\.ai\/cli\/channels/),
      "Telegram connection",
    );
  });
  it.each([
    { telegram: { botToken: "fixture" }, expected: "*" },
    { telegram: { tokenFile: "/fixture/telegram" }, expected: "*" },
    { telegram: {}, expected: undefined },
    { telegram: { accounts: { work: {} } }, expected: undefined },
  ])(
    "checks whether a bound account can inherit channel credentials for $telegram",
    ({ telegram, expected }) => {
      const accountId = telegramSetupContract.resolveBindingAccountId?.({
        cfg: {
          channels: { telegram },
          bindings: [
            {
              agentId: "main",
              match: {
                channel: "telegram",
                accountId: "alerts",
                peer: { kind: "direct", id: "42" },
              },
            },
          ],
        },
        agentId: "support",
      });
      expect(accountId).toBe(expected);
    },
  );

  it("enables environment credentials without authoring an inline or file token", () => {
    const input = {
      cfg: {},
      accountId: DEFAULT_ACCOUNT_ID,
      input: { useEnv: true },
    };
    expect(telegramSetupContract.validateInput?.(input)).toBeNull();
    expect(telegramSetupContract.applyAccountConfig(input).channels?.telegram).toEqual({
      enabled: true,
    });
  });
  it.each([
    [undefined, true],
    [false, false],
  ])("prepares wildcard mention gating with authored=%s", async (authored, expected) => {
    const telegram = {
      botToken: "tok",
      ...(authored !== undefined ? { groups: { "*": { requireMention: authored } } } : {}),
    };
    const result = await telegramSetupWizard.prepare?.({
      cfg: { channels: { telegram } },
      accountId: DEFAULT_ACCOUNT_ID,
      credentialValues: {},
      runtime: createRuntimeSpies(),
      prompter: createTestWizardPrompter(),
    });

    expect(result?.cfg?.channels?.telegram?.groups?.["*"]?.requireMention).toBe(expected);
  });
  it.each([
    { name: "explicit named account", dmPolicy: "allowlist", accountId: "alerts" },
    { name: "configured default account", dmPolicy: "pairing", accountId: undefined },
  ] as const)("opens $name without changing root or siblings", ({ dmPolicy, accountId }) => {
    const work = { botToken: "tok-work", dmPolicy: "disabled" as const, allowFrom: ["456"] };
    const root = { defaultAccount: "alerts", dmPolicy, allowFrom: ["123"] };
    const next = telegramSetupDmPolicy.setPolicy(
      {
        channels: {
          telegram: {
            ...root,
            accounts: { alerts: { botToken: "tok", dmPolicy: "allowlist" }, work },
          },
        },
      },
      "open",
      accountId,
    );
    expect(next.channels?.telegram).toMatchObject({
      ...root,
      accounts: { alerts: { dmPolicy: "open", allowFrom: ["123", "*"] } },
    });
    expect(next.channels?.telegram?.accounts?.work).toEqual(work);
  });
  it("accepts numeric sender ids only", async () => {
    const globalFetch = vi.fn().mockRejectedValue(new Error("global fetch should not be called"));
    vi.stubGlobal("fetch", globalFetch);

    const resolved = await telegramSetupWizard.allowFrom?.resolveEntries({
      cfg: {},
      accountId: DEFAULT_ACCOUNT_ID,
      credentialValues: { token: "tok" },
      entries: ["@user"],
    });
    expect(resolved).toEqual([{ input: "@user", resolved: false, id: null }]);
    expect(globalFetch).not.toHaveBeenCalled();
  });
});

import fs from "node:fs";
import path from "node:path";
import {
  createPluginSetupWizardConfigure,
  createQueuedWizardPrompter,
  createTestWizardPrompter,
  runSetupWizardConfigure,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import {
  DEFAULT_ACCOUNT_ID,
  moveSingleAccountChannelSectionToDefaultAccount,
  type OpenClawConfig,
} from "openclaw/plugin-sdk/setup";
import { formatCliCommand } from "openclaw/plugin-sdk/setup-tools";
import { resolvePreferredOpenClawTmpDir, tempWorkspaceSync } from "openclaw/plugin-sdk/temp-path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRuntimeSpies } from "../../test-support/runtime-spies.js";
import { setTelegramReadsAllGroupMessages } from "./bot-settings.js";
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

vi.mock(import("./bot-settings.js"), async (importOriginal) => ({
  ...(await importOriginal()),
  setTelegramReadsAllGroupMessages: vi.fn(async () => {}),
}));

type TelegramConfig = NonNullable<NonNullable<OpenClawConfig["channels"]>["telegram"]>;
type ConfigureParams = Parameters<ReturnType<typeof createPluginSetupWizardConfigure>>[0];
type PostWriteHook = Parameters<
  NonNullable<NonNullable<ConfigureParams["options"]>["onPostWriteHook"]>
>[0];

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
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.mocked(setTelegramReadsAllGroupMessages).mockClear();
    vi.mocked(probeTelegram).mockReset();
  });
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
  it.each([
    { name: "turns it off", passes: [[false, true]], applied: [true] },
    { name: "turns it on", passes: [[true, false]], applied: [false] },
    { name: "keeps the current setting", passes: [[false, false]], applied: [] },
    {
      name: "drops a change the next pass declines",
      passes: [
        [false, true],
        [false, false],
      ],
      applied: [],
    },
    {
      name: "drops a change when the next pass cannot check",
      passes: [
        [false, true],
        [null, true],
      ],
      applied: [],
    },
  ] satisfies { name: string; passes: [boolean | null, boolean][]; applied: boolean[] }[])(
    "$name only after saving",
    async ({ passes, applied }) => {
      const hooks = new Map<string, PostWriteHook>();
      let cfg: OpenClawConfig = {
        channels: { telegram: { accounts: { default: { botToken: "previous" } } } },
      };
      for (const [current, answer] of passes) {
        vi.mocked(probeTelegram).mockResolvedValueOnce({
          ok: true,
          elapsedMs: 1,
          bot: { username: "my_bot", canReadAllGroupMessages: current },
        });
        const { prompter } = createQueuedWizardPrompter({ textValues: ["bot-secret"] });
        const confirm = vi.fn(async ({ message }: { message: string }) =>
          message.includes("every message") ? answer : false,
        );
        ({ cfg } = await runSetupWizardConfigure({
          configure: createPluginSetupWizardConfigure(telegramSetupPlugin),
          cfg,
          prompter: { ...prompter, confirm },
          options: {
            secretInputMode: "plaintext" as const,
            onPostWriteHook: (hook: PostWriteHook) =>
              hooks.set(`${hook.channel}:${hook.accountId}`, hook),
          },
        }));
        if (current !== null) {
          expect(confirm).toHaveBeenCalledWith({
            message: expect.stringContaining(
              "Let @my_bot receive every message in all its groups?",
            ),
            initialValue: current,
          });
        }
      }
      expect(setTelegramReadsAllGroupMessages).not.toHaveBeenCalled();
      for (const hook of hooks.values()) {
        await hook.run({ cfg, runtime: createRuntimeSpies() });
      }
      expect(vi.mocked(setTelegramReadsAllGroupMessages).mock.calls).toEqual(
        applied.map((readAll) => [
          {
            token: "bot-secret",
            readAll,
            connection: expect.objectContaining({ accountId: "default" }),
          },
        ]),
      );
    },
  );
  it.each<{ name: string; telegram: NonNullable<OpenClawConfig["channels"]>["telegram"] }>([
    { name: "removed", telegram: undefined },
    { name: "deleted", telegram: { enabled: true, accounts: {} } },
    { name: "disabled", telegram: { enabled: false, botToken: "bot-secret" } },
    {
      name: "a duplicate of another account",
      telegram: {
        accounts: { alerts: { botToken: "bot-secret" }, default: { botToken: "bot-secret" } },
      },
    },
    {
      name: "a duplicate of a disabled account",
      telegram: {
        accounts: {
          alerts: { enabled: false, botToken: "bot-secret" },
          default: { botToken: "bot-secret" },
        },
      },
    },
    {
      name: "replaced by another account",
      telegram: { accounts: { other: { botToken: "other-secret" } } },
    },
  ])("leaves the bot alone when the saved account is $name", async ({ telegram }) => {
    vi.mocked(probeTelegram).mockResolvedValueOnce({
      ok: true,
      elapsedMs: 1,
      bot: { username: "my_bot", canReadAllGroupMessages: false },
    });
    const { prompter } = createQueuedWizardPrompter({ textValues: ["bot-secret"] });
    let hook: PostWriteHook | undefined;
    await runSetupWizardConfigure({
      configure: createPluginSetupWizardConfigure(telegramSetupPlugin),
      cfg: { channels: { telegram: { accounts: { default: { botToken: "previous" } } } } },
      prompter: {
        ...prompter,
        confirm: async ({ message }) => message.includes("every message"),
      },
      options: {
        secretInputMode: "plaintext" as const,
        onPostWriteHook: (next: PostWriteHook) => {
          hook = next;
        },
      },
    });
    await hook?.run({ cfg: { channels: { telegram } }, runtime: createRuntimeSpies() });
    expect(hook).toBeDefined();
    expect(setTelegramReadsAllGroupMessages).not.toHaveBeenCalled();
  });
  it("turns privacy mode back on when setup keeps a protected token", async () => {
    const workspace = tempWorkspaceSync({
      rootDir: resolvePreferredOpenClawTmpDir(),
      prefix: "openclaw-telegram-setup-",
    });
    try {
      const secrets = path.join(workspace.dir, "secrets.json");
      fs.writeFileSync(secrets, JSON.stringify({ telegram: "stored-secret" }), { mode: 0o600 });
      vi.mocked(probeTelegram).mockResolvedValueOnce({
        ok: true,
        elapsedMs: 1,
        bot: { username: "my_bot", canReadAllGroupMessages: true },
      });
      const { prompter } = createQueuedWizardPrompter({});
      let hook: PostWriteHook | undefined;
      const { cfg } = await runSetupWizardConfigure({
        configure: createPluginSetupWizardConfigure(telegramSetupPlugin),
        cfg: {
          secrets: { providers: { vault: { source: "file", path: secrets, mode: "json" } } },
          channels: {
            telegram: { botToken: { source: "file", provider: "vault", id: "/telegram" } },
          },
        },
        prompter: { ...prompter, confirm: async ({ message }) => message.includes("Keep it?") },
        options: {
          secretInputMode: "plaintext" as const,
          onPostWriteHook: (next: PostWriteHook) => {
            hook = next;
          },
        },
      });
      const { botToken } = cfg.channels?.telegram ?? {};
      await hook?.run({
        cfg: {
          ...cfg,
          channels: {
            telegram: { accounts: { alerts: { botToken }, default: { botToken } } },
          },
        },
        runtime: createRuntimeSpies(),
      });
      expect(setTelegramReadsAllGroupMessages).not.toHaveBeenCalled();
      await hook?.run({
        cfg: {
          ...cfg,
          channels: {
            telegram: {
              accounts: { alerts: { enabled: false, botToken }, default: { botToken } },
            },
          },
        },
        runtime: createRuntimeSpies(),
      });
      expect(setTelegramReadsAllGroupMessages).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ token: "stored-secret", readAll: false }),
      );
    } finally {
      workspace.cleanup();
    }
  });
  it("does not check another bot when the selected token file is unavailable", async () => {
    const { prompter } = createQueuedWizardPrompter({});
    await runSetupWizardConfigure({
      configure: createPluginSetupWizardConfigure(telegramSetupPlugin),
      cfg: {
        channels: { telegram: { tokenFile: "/missing/telegram-token", botToken: "other-secret" } },
      },
      prompter: { ...prompter, confirm: async ({ message }) => message.includes("Keep it?") },
      options: { secretInputMode: "plaintext" as const, onPostWriteHook: vi.fn() },
    });
    expect(probeTelegram).not.toHaveBeenCalled();
  });
  it("edits allowed senders without reading a protected token", async () => {
    const { prompter } = createQueuedWizardPrompter({ textValues: ["123456789"] });
    const next = await telegramSetupDmPolicy.promptAllowFrom?.({
      cfg: {
        channels: {
          telegram: { botToken: { source: "file", provider: "vault", id: "/telegram" } },
        },
      },
      prompter,
      accountId: DEFAULT_ACCOUNT_ID,
    });
    expect(next?.channels?.telegram?.allowFrom).toEqual(["123456789"]);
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
  it("shows the allowlist command for a named Telegram account", async () => {
    const { prompter } = createQueuedWizardPrompter({ textValues: [] });
    await telegramSetupWizard.finalize?.({
      cfg: { channels: { telegram: { accounts: { work: { dmPolicy: "pairing" } } } } },
      accountId: "work",
      credentialValues: {},
      runtime: createRuntimeSpies(),
      prompter,
      forceAllowFrom: false,
    });
    expect(prompter.note).toHaveBeenCalledWith(
      expect.stringContaining(
        formatCliCommand(
          `openclaw config set channels.telegram.accounts.work.allowFrom "['YOUR_USER_ID']"`,
        ),
      ),
      "Telegram DM access warning",
    );
  });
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
  ])("saves wildcard mention gating with authored=%s", async (authored, expected) => {
    vi.mocked(probeTelegram).mockResolvedValueOnce({ ok: true, elapsedMs: 1 });
    const telegram = {
      botToken: "tok",
      ...(authored !== undefined ? { groups: { "*": { requireMention: authored } } } : {}),
    };
    const result = await telegramSetupWizard.finalize?.({
      cfg: { channels: { telegram } },
      accountId: DEFAULT_ACCOUNT_ID,
      credentialValues: {},
      runtime: createRuntimeSpies(),
      prompter: createTestWizardPrompter(),
      forceAllowFrom: false,
    });

    expect(result?.cfg?.channels?.telegram?.groups?.["*"]?.requireMention).toBe(expected);
  });
  it.each<{ name: string; root: TelegramConfig }>([
    { name: "token", root: { botToken: "main-token" } },
    { name: "token file", root: { tokenFile: "/run/secrets/telegram" } },
    {
      name: "protected token",
      root: { botToken: { source: "file", provider: "vault", id: "/telegram" } },
    },
  ])("adds a named account beside the main $name", async ({ root }) => {
    const accounts = { work: { botToken: "work-token" } };
    const cfg: OpenClawConfig = { channels: { telegram: { ...root, accounts } } };
    const added = telegramSetupContract.applyAccountConfig({
      cfg: moveSingleAccountChannelSectionToDefaultAccount({
        cfg,
        channelKey: "telegram",
        setupSurface: telegramSetupContract,
      }),
      accountId: "alerts",
      input: { token: "alerts-token" },
    });
    vi.mocked(probeTelegram).mockResolvedValueOnce({ ok: true, elapsedMs: 1 });
    const { prompter, confirm } = createQueuedWizardPrompter({ textValues: ["alerts-token"] });
    const guided = await runSetupWizardConfigure({
      configure: createPluginSetupWizardConfigure(telegramSetupPlugin),
      cfg,
      prompter,
      accountOverrides: { telegram: "alerts" },
      options: { secretInputMode: "plaintext" as const },
    });
    for (const next of [added, guided.cfg]) {
      expect(next.channels?.telegram).toMatchObject({
        ...root,
        accounts: { ...accounts, alerts: { botToken: "alerts-token" } },
      });
      expect(next.channels?.telegram?.accounts?.work).toEqual(accounts.work);
    }
    expect(confirm).not.toHaveBeenCalled();
  });
  it("offers an existing named account the shared token it already uses", async () => {
    vi.mocked(probeTelegram).mockResolvedValueOnce({ ok: true, elapsedMs: 1 });
    const { prompter } = createQueuedWizardPrompter();
    const confirm = vi.fn(async () => true);
    const { cfg } = await runSetupWizardConfigure({
      configure: createPluginSetupWizardConfigure(telegramSetupPlugin),
      cfg: {
        channels: {
          telegram: {
            botToken: "shared-token",
            accounts: { default: { enabled: false }, work: {} },
          },
        },
      },
      prompter: { ...prompter, confirm },
      accountOverrides: { telegram: "work" },
      options: { secretInputMode: "plaintext" as const },
    });
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ initialValue: true }));
    expect(resolveTelegramToken(cfg, { accountId: "work" }).token).toBe("shared-token");
  });
  it("does not create a default account from the channel name", () => {
    const cfg: OpenClawConfig = {
      channels: { telegram: { name: "Work Bot", accounts: { work: { botToken: "work-token" } } } },
    };
    const next = telegramSetupContract.applyAccountConfig({
      cfg: moveSingleAccountChannelSectionToDefaultAccount({
        cfg,
        channelKey: "telegram",
        setupSurface: telegramSetupContract,
      }),
      accountId: "ops",
      input: { token: "ops-token" },
    });
    expect(Object.keys(next.channels?.telegram?.accounts ?? {})).toEqual(["work", "ops"]);
    expect(next.channels?.telegram?.accounts?.work?.name).toBe("Work Bot");
  });
  it("keeps the saved account when its name is written differently and groups are set up", async () => {
    vi.mocked(probeTelegram).mockResolvedValueOnce({ ok: true, elapsedMs: 1 });
    const { prompter } = createQueuedWizardPrompter({ textValues: [] });
    const accounts = {
      "Work Team": {
        botToken: "work-token",
        allowFrom: ["77"],
        groups: { "*": { requireMention: false } },
      },
    };
    const { cfg } = await runSetupWizardConfigure({
      configure: createPluginSetupWizardConfigure(telegramSetupPlugin),
      cfg: { channels: { telegram: { botToken: "main-token", accounts } } },
      prompter: { ...prompter, confirm: vi.fn(async () => true) },
      accountOverrides: { telegram: "work-team" },
      options: { secretInputMode: "plaintext" as const },
    });
    expect(cfg.channels?.telegram?.accounts).toEqual(accounts);
  });
  it("asks for a token when the account name is written differently", async () => {
    vi.mocked(probeTelegram).mockResolvedValueOnce({ ok: true, elapsedMs: 1 });
    const { prompter } = createQueuedWizardPrompter({ textValues: ["new-token"] });
    const confirm = vi.fn(async () => true);
    const { cfg } = await runSetupWizardConfigure({
      configure: createPluginSetupWizardConfigure(telegramSetupPlugin),
      cfg: {
        channels: {
          telegram: {
            botToken: "main-token",
            accounts: { "Work Team": { botToken: "work-token" } },
          },
        },
      },
      prompter: { ...prompter, confirm },
      accountOverrides: { telegram: "work-team" },
      options: { secretInputMode: "plaintext" as const },
    });
    expect(confirm).not.toHaveBeenCalled();
    expect(resolveTelegramToken(cfg, { accountId: "work-team" }).token).toBe("new-token");
    expect(resolveTelegramToken(cfg, { accountId: "default" }).token).toBe("main-token");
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

it.each(["open", "disabled"] as const)(
  "keeps a %s DM policy for the default bot away from other bots",
  (policy) => {
    const alerts = { botToken: "alerts-token" };
    const cfg = { channels: { telegram: { accounts: { alerts } } } } as OpenClawConfig;
    const next = telegramSetupDmPolicy.setPolicy(cfg, policy, "default");
    expect(next.channels?.telegram?.accounts?.default?.dmPolicy).toBe(policy);
    expect(next.channels?.telegram?.accounts?.alerts).toEqual(alerts);
    expect(next.channels?.telegram?.dmPolicy).toBeUndefined();
    expect(next.channels?.telegram?.allowFrom).toBeUndefined();
    expect(telegramSetupDmPolicy.resolveConfigKeys?.(cfg, "default")).toEqual({
      policyKey: "channels.telegram.accounts.default.dmPolicy",
      allowFromKey: "channels.telegram.accounts.default.allowFrom",
    });
  },
);

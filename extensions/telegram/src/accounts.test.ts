import { createPluginRuntimeMock } from "openclaw/plugin-sdk/channel-test-helpers";
import type { OpenClawConfig, TelegramAccountConfig } from "openclaw/plugin-sdk/config-contracts";
import { createCanonicalAgentConfigFixture, withEnv } from "openclaw/plugin-sdk/test-env";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  listEnabledTelegramAccounts,
  listTelegramAccountIds,
  mergeTelegramAccountConfig,
  resolveDefaultTelegramAccountId,
  resolveTelegramAccount,
} from "./accounts.js";
import { normalizeAllowFrom } from "./bot-access.js";
import { isTelegramDmAccessAllowed } from "./dm-access.js";
import { setTelegramRuntime } from "./runtime.js";
import { clearTelegramRuntimeForTest } from "./runtime.test-support.js";

function telegramConfig(
  telegram: NonNullable<OpenClawConfig["channels"]>["telegram"],
  rest: Omit<OpenClawConfig, "channels"> = {},
): OpenClawConfig {
  return { ...rest, channels: { telegram } };
}
const namedAccounts = {
  primary: { botToken: "tok-primary" },
  secondary: { botToken: "tok-secondary" },
};
const binding = (accountId: string, agentId = "primary", channel = "telegram") => ({
  agentId,
  match: { channel, accountId },
});

describe("resolveTelegramAccount", () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each(["account", "channel"] as const)(
    "does not fall back from a denied env ref when the %s is disabled",
    (scope) => {
      vi.stubEnv("TELEGRAM_SHARED_TEST_TOKEN", "denied-token");
      vi.stubEnv("TELEGRAM_BOT_TOKEN", "ambient-token");
      const cfg = telegramConfig(
        {
          enabled: scope !== "channel",
          botToken: "root-token",
          defaultAccount: "default",
          accounts: {
            default: { botToken: "default-token" },
            work: {
              enabled: scope !== "account",
              botToken: { source: "env", provider: "retired", id: "TELEGRAM_SHARED_TEST_TOKEN" },
            },
          },
        },
        { secrets: { providers: { retired: { source: "env", allowlist: ["OTHER_TOKEN"] } } } },
      );

      expect(resolveTelegramAccount({ cfg, accountId: "work" })).toMatchObject({
        accountId: "work",
        enabled: false,
        token: "",
        tokenSource: "none",
        tokenStatus: "missing",
      });
    },
  );

  it("does not fall back to ambient credentials from an inherited denied env ref", () => {
    vi.stubEnv("TELEGRAM_SHARED_TEST_TOKEN", "denied-token");
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "ambient-token");
    const cfg = telegramConfig(
      {
        botToken: { source: "env", provider: "retired", id: "TELEGRAM_SHARED_TEST_TOKEN" },
        accounts: { default: { enabled: false }, work: { botToken: "work-token" } },
      },
      { secrets: { providers: { retired: { source: "env", allowlist: ["OTHER_TOKEN"] } } } },
    );

    expect(resolveTelegramAccount({ cfg, accountId: "default" })).toMatchObject({
      accountId: "default",
      enabled: false,
      token: "",
      tokenSource: "none",
      tokenStatus: "missing",
    });
  });

  it("still rejects a denied env ref on an enabled account", () => {
    vi.stubEnv("TELEGRAM_SHARED_TEST_TOKEN", "denied-token");
    const cfg = telegramConfig(
      {
        accounts: {
          work: {
            botToken: { source: "env", provider: "retired", id: "TELEGRAM_SHARED_TEST_TOKEN" },
          },
        },
      },
      { secrets: { providers: { retired: { source: "env", allowlist: ["OTHER_TOKEN"] } } } },
    );

    expect(() => resolveTelegramAccount({ cfg, accountId: "work" })).toThrow(
      /not allowlisted in secrets\.providers\.retired\.allowlist/,
    );
  });

  it.each([
    [undefined, undefined, "work", "tok-work", "config"],
    [undefined, "default", "default", "", "none"],
    [" Secondary ", undefined, "secondary", "tok-secondary", "config"],
    ["secondary", "primary", "primary", "tok-primary", "config"],
  ])(
    "resolves default and explicit account credentials: %j, %s",
    (defaultAccount, requested, accountId, token, tokenSource) => {
      const configuredDefault = defaultAccount !== undefined;
      const account = withEnv({ TELEGRAM_BOT_TOKEN: configuredDefault ? "tok-env" : "" }, () =>
        resolveTelegramAccount({
          cfg: telegramConfig(
            configuredDefault
              ? { botToken: "tok-top-level", defaultAccount, accounts: namedAccounts }
              : { accounts: { work: { botToken: "tok-work" } } },
          ),
          accountId: requested,
        }),
      );
      expect(account).toMatchObject({ accountId, tokenSource, token });
    },
  );

  it("does not resolve disabled account tokens when listing enabled accounts", () => {
    const cfg = telegramConfig({
      accounts: {
        disabled: {
          enabled: false,
          botToken: { source: "exec", provider: "vault", id: "telegram/disabled" },
        },
        work: { botToken: "tok-work" },
      },
    }) as unknown as OpenClawConfig;

    const accounts = listEnabledTelegramAccounts(cfg);

    expect(accounts).toMatchObject([{ accountId: "work", token: "tok-work" }]);
  });

  it("does not resolve a disabled account's unresolved SecretRef token", () => {
    const cfg = {
      channels: {
        telegram: {
          accounts: {
            disabled: {
              enabled: false,
              botToken: { source: "exec", provider: "vault", id: "telegram/disabled" },
            },
            work: { botToken: "tok-work" },
          },
        },
      },
    } as unknown as OpenClawConfig;

    const account = resolveTelegramAccount({ cfg, accountId: "disabled" });

    expect(account.accountId).toBe("disabled");
    expect(account.enabled).toBe(false);
    expect(account.token).toBe("");
    expect(account.tokenSource).toBe("none");
  });

  it("still fails closed on an enabled account's unresolved SecretRef token", () => {
    const cfg = {
      channels: {
        telegram: {
          accounts: {
            work: { botToken: { source: "exec", provider: "vault", id: "telegram/work" } },
          },
        },
      },
    } as unknown as OpenClawConfig;

    expect(() => resolveTelegramAccount({ cfg, accountId: "work" })).toThrow(
      /channels\.telegram\.accounts\.work\.botToken: unresolved SecretRef/i,
    );
  });

  it("preserves normalized agent-bound accounts and default-agent selection", () => {
    const cfg = telegramConfig(
      { botToken: "tok-default", accounts: { Alerts: { botToken: "tok-alerts" } } },
      {
        agents: { entries: { primary: {} } },
        bindings: [
          binding(" Ops Team "),
          binding("ops-team", "another"),
          binding("*", "ignored"),
          binding("slack-only", "ignored", "slack"),
        ],
      },
    ) as unknown as OpenClawConfig;

    expect(listTelegramAccountIds(cfg)).toEqual(["alerts", "default", "ops-team"]);
    expect(resolveDefaultTelegramAccountId(cfg)).toBe("ops-team");
  });

  it("keeps the implicit default account when named accounts are added to top-level credentials (#82780)", () => {
    const cfg = telegramConfig(
      {
        botToken: "tok-default",
        accounts: { fusion: { enabled: false, name: "Fusion", botToken: "tok-fusion" } },
      },
      { bindings: [binding("fusion", "fusion")] },
    ) as unknown as OpenClawConfig;

    expect(listTelegramAccountIds(cfg)).toEqual(["default", "fusion"]);
    expect(resolveDefaultTelegramAccountId(cfg)).toBe("default");

    expect(listEnabledTelegramAccounts(cfg)).toMatchObject([
      { accountId: "default", token: "tok-default", tokenSource: "config" },
    ]);
  });
});

describe("resolveDefaultTelegramAccountId", () => {
  it("selects an account without requiring an ambient agent during legacy repair", () => {
    expect(
      resolveDefaultTelegramAccountId(
        telegramConfig(
          { defaultAccount: "work", accounts: { alerts: {}, work: {} } },
          { agents: { entries: { main: {}, research: {} } } },
        ),
      ),
    ).toBe("work");
  });

  it("uses explicit channel defaults after Doctor repairs a legacy roster", () => {
    const workBinding = binding("work", "main");
    const { config } = createCanonicalAgentConfigFixture({
      channels: { telegram: { defaultAccount: "alerts", accounts: { alerts: {}, work: {} } } },
      agents: { entries: { main: { default: true }, research: {} } },
      bindings: [workBinding],
    });
    expect(config.agents?.ownership).toBe("explicit");
    expect(config.agents?.entries?.main).not.toHaveProperty("default");
    expect(config.agents?.defaults?.systemAgent).toEqual({ agentId: "main" });
    expect(config.bindings).toContainEqual(workBinding);
    expect(resolveDefaultTelegramAccountId(config)).toBe("alerts");
  });
});

describe("mergeTelegramAccountConfig", () => {
  afterEach(clearTelegramRuntimeForTest);
  function mergeRestricted(allowFrom: string[], root: TelegramAccountConfig = {}) {
    return mergeTelegramAccountConfig(
      telegramConfig({
        enabled: true,
        allowFrom: ["123"],
        ...root,
        accounts: { alerts: { botToken: "bot-token", dmPolicy: "open", allowFrom } },
      }),
      "alerts",
    );
  }
  it.each([
    { root: { port: 9000 }, account: undefined, expected: { port: 9000 } },
    { root: { port: 9000 }, account: false, expected: false },
    { root: false, account: undefined, expected: false },
    { root: false, account: { port: 9001 }, expected: { port: 9001 } },
  ] as const)(
    "preserves legacy listener inheritance and false override %j",
    ({ root, account, expected }) => {
      const cfg: OpenClawConfig = telegramConfig({
        legacyWebhook: root,
        accounts: { alerts: account === undefined ? {} : { legacyWebhook: account } },
      });
      expect(mergeTelegramAccountConfig(cfg, "alerts").legacyWebhook).toEqual(expected);
    },
  );

  it("drops account wildcard DM access when top-level allowFrom is restrictive", async () => {
    setTelegramRuntime(createPluginRuntimeMock());
    const merged = mergeRestricted(["*"], { dmPolicy: "allowlist" });
    expect(merged).toMatchObject({ botToken: "bot-token", dmPolicy: "open", allowFrom: ["123"] });
    for (const senderId of [123, 456]) {
      expect(
        await isTelegramDmAccessAllowed({
          accountId: "alerts",
          dmPolicy: "open",
          chatId: 42,
          effectiveDmAllow: normalizeAllowFrom(merged.allowFrom),
          msg: {
            message_id: 1,
            date: 1,
            chat: { id: 42, type: "private", first_name: "Ada" },
            from: { id: senderId, is_bot: false, first_name: "Ada" },
            text: "hello",
          },
        }),
      ).toBe(senderId === 123);
    }
  });

  it("keeps explicit account allowlist entries while dropping a conflicting wildcard", () => {
    expect(mergeRestricted(["456", "*"]).allowFrom).toEqual(["456"]);
  });
});

describe("resolveTelegramAccount groups inheritance (#30673)", () => {
  const groups = { "-100123": { requireMention: false } };
  const defaultAccount = { botToken: "123:default" };
  const dev = { botToken: "456:dev" };
  it.each<[Record<string, TelegramAccountConfig>, string, TelegramAccountConfig["groups"]]>([
    [{ default: { ...defaultAccount, groups: {} } }, "default", groups],
    [{ default: defaultAccount, dev }, "dev", groups],
    [{ default: defaultAccount, dev: { ...dev, groups: {} } }, "dev", {}],
  ])(
    "inherits groups only when not explicitly isolated: %j %s %j (#79427)",
    (accounts, accountId, expected) => {
      const cfg = telegramConfig({ groups, accounts });
      expect(resolveTelegramAccount({ cfg, accountId }).config.groups).toEqual(expected);
    },
  );
});

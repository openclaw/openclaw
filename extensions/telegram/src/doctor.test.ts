import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mergeTelegramAccountConfig } from "./account-config.js";
import { telegramDoctor } from "./doctor.js";

const resolveCommandSecretRefsViaGatewayMock = vi.hoisted(() => vi.fn());
const listTelegramAccountIdsMock = vi.hoisted(() => vi.fn());
const inspectTelegramAccountMock = vi.hoisted(() => vi.fn());
const lookupTelegramChatIdMock = vi.hoisted(() => vi.fn());
const DOCTOR_FIX_COMMAND = "openclaw doctor --fix";

function telegramConfig<T extends object>(telegram: T) {
  return { channels: { telegram } };
}

function telegramAccessGroupConfig(allowFrom: string[], member = "111"): OpenClawConfig {
  return {
    ...telegramConfig({ botToken: "123:abc", allowFrom }),
    accessGroups: { owners: { type: "message.senders", members: { telegram: [member] } } },
  };
}

async function collectPreviewWarnings(cfg: OpenClawConfig, env?: NodeJS.ProcessEnv) {
  const collect = telegramDoctor.collectPreviewWarnings;
  if (!collect) {
    throw new Error("expected Telegram preview warning collector");
  }
  return await collect({ cfg, doctorFixCommand: DOCTOR_FIX_COMMAND, env });
}

async function collectWebhookNotes(cfg: OpenClawConfig, env: NodeJS.ProcessEnv = {}) {
  const run = telegramDoctor.runConfigSequence;
  if (!run) {
    throw new Error("expected Telegram Doctor config sequence");
  }
  const notes = await run({ cfg, env, shouldRepair: false });
  return { infoNotes: notes.infoNotes ?? [], warningNotes: notes.warningNotes ?? [] };
}

async function repairConfig(cfg: OpenClawConfig) {
  const repair = telegramDoctor.repairConfig;
  if (!repair) {
    throw new Error("expected Telegram config repair adapter");
  }
  return await repair({ cfg, doctorFixCommand: DOCTOR_FIX_COMMAND });
}

function collectEmptyAllowlistWarnings(
  params: Parameters<NonNullable<typeof telegramDoctor.collectEmptyAllowlistExtraWarnings>>[0],
) {
  const collect = telegramDoctor.collectEmptyAllowlistExtraWarnings;
  if (!collect) {
    throw new Error("expected Telegram empty-allowlist warning collector");
  }
  return collect(params);
}

vi.mock("openclaw/plugin-sdk/runtime", () => {
  return {
    getChannelsCommandSecretTargetIds: () => ["channels"],
    resolveCommandSecretRefsViaGateway: resolveCommandSecretRefsViaGatewayMock,
  };
});

vi.mock("./accounts.js", async () => {
  const actual = await vi.importActual<typeof import("./accounts.js")>("./accounts.js");
  return {
    ...actual,
    listTelegramAccountIds: listTelegramAccountIdsMock,
  };
});

vi.mock("./account-inspect.js", async () => {
  const actual =
    await vi.importActual<typeof import("./account-inspect.js")>("./account-inspect.js");
  return {
    ...actual,
    inspectTelegramAccount: inspectTelegramAccountMock,
  };
});

vi.mock("./api-fetch.js", async () => {
  const actual = await vi.importActual<typeof import("./api-fetch.js")>("./api-fetch.js");
  return {
    ...actual,
    lookupTelegramChatId: lookupTelegramChatIdMock,
  };
});

describe("telegram doctor", () => {
  beforeEach(() => {
    resolveCommandSecretRefsViaGatewayMock.mockReset().mockImplementation(async ({ config }) => ({
      resolvedConfig: config,
      diagnostics: [],
      targetStatesByPath: {},
      hadUnresolvedTargets: false,
    }));
    listTelegramAccountIdsMock.mockReset().mockReturnValue(["default"]);
    inspectTelegramAccountMock.mockReset().mockReturnValue({
      enabled: true,
      token: "tok",
      tokenSource: "config",
      tokenStatus: "available",
    });
    lookupTelegramChatIdMock.mockReset();
  });

  it("migrates explicit webhook ports and explains how to move the callback", async () => {
    const normalized = telegramDoctor.normalizeCompatibilityConfig!({
      cfg: telegramConfig({
        botToken: "tok",
        webhookUrl: "https://example.test/hook",
        webhookSecret: "secret",
        webhookPath: "/hook",
        webhookPort: 8787,
        webhookHost: "127.0.0.1",
      }) satisfies OpenClawConfig,
    });
    expect(normalized.config.channels?.telegram).toMatchObject({
      legacyWebhook: { port: 8787, host: "127.0.0.1" },
    });
    expect(normalized.config.channels?.telegram).not.toHaveProperty("webhookPort");
    expect(normalized.config.channels?.telegram).not.toHaveProperty("webhookHost");
    const notes = await collectWebhookNotes(normalized.config);
    expect(notes.infoNotes).toContainEqual(expect.stringContaining("Gateway port 18789/hook"));
    expect(notes.warningNotes).toEqual([]);
  });

  it("preserves canonical root and account opt-outs while retiring listener keys", () => {
    const { config } = telegramDoctor.normalizeCompatibilityConfig!({
      cfg: {
        channels: {
          telegram: {
            legacyWebhook: false,
            webhookPort: 8787,
            accounts: {
              inherited: { webhookPort: 9000 },
              disabled: { legacyWebhook: false, webhookHost: "0.0.0.0" },
            },
          },
        },
      } satisfies OpenClawConfig,
    });
    expect(config.channels?.telegram).not.toHaveProperty("webhookPort");
    for (const accountId of ["inherited", "disabled"]) {
      const account = mergeTelegramAccountConfig(config, accountId);
      expect(account.legacyWebhook).toBe(false);
      expect(account).not.toHaveProperty("webhookPort");
      expect(account).not.toHaveProperty("webhookHost");
    }
  });

  it.each([
    {
      name: "unknown public Gateway",
      publicOrigin: undefined,
      webhookUrl: "https://callback.example.test/hook",
      webhookPath: "/hook",
      accounts: ["default"],
    },
    {
      name: "proxy on the Gateway origin with a different path",
      publicOrigin: "https://gateway.example.test",
      webhookUrl: "https://gateway.example.test/proxy",
      webhookPath: "/hook",
      accounts: ["default"],
    },
    {
      name: "exact public Gateway route and query",
      publicOrigin: "https://gateway.example.test",
      webhookUrl: "https://gateway.example.test/hook?tenant=one",
      webhookPath: "/hook?tenant=one",
      accounts: [],
    },
    {
      name: "same route with a different query",
      publicOrigin: "https://gateway.example.test",
      webhookUrl: "https://gateway.example.test/hook?tenant=two",
      webhookPath: "/hook?tenant=one",
      accounts: ["default"],
    },
    {
      name: "protected Gateway route",
      publicOrigin: "https://gateway.example.test",
      webhookUrl: "https://gateway.example.test/%61pi/channels/telegram",
      webhookPath: "/%61pi/channels/telegram",
      accounts: ["default"],
    },
  ])(
    "reports historical listener eligibility for $name without rewriting the callback",
    (entry) => {
      const cfg: OpenClawConfig = {
        gateway: { publicOrigin: entry.publicOrigin },
        channels: {
          telegram: {
            botToken: "123:synthetic",
            webhookUrl: entry.webhookUrl,
            webhookPath: entry.webhookPath,
          },
        },
      };
      const migrated = telegramDoctor.normalizeCompatibilityConfig!({ cfg });
      expect(migrated.historicalWebhookAccountIds).toEqual(entry.accounts);
      expect(migrated.config).toEqual(cfg);
      expect(migrated.changes).toEqual([]);
    },
  );

  it.each([
    { legacyWebhook: undefined, description: "no legacy listener is configured" },
    { legacyWebhook: { port: 9000 }, description: "legacy listener 127.0.0.1:9000" },
    {
      legacyWebhook: false as const,
      description: "no legacy listener is configured",
    },
  ])("describes the effective listener %j", async ({ legacyWebhook, description }) => {
    const cfg: OpenClawConfig = {
      channels: {
        telegram: { botToken: "tok", webhookUrl: "https://example.test/hook", legacyWebhook },
      },
    };
    const notes = await collectWebhookNotes(cfg);
    expect(notes.infoNotes).toContainEqual(expect.stringContaining(description));
    expect(notes.warningNotes).toEqual([]);
    expect((await collectPreviewWarnings(cfg)).join("\n")).not.toContain("legacy listener");
  });

  it("describes raw SecretRef-backed webhook config without resolving credentials", async () => {
    const notes = await collectWebhookNotes(
      telegramConfig({
        botToken: { source: "file" as const, provider: "fixture", id: "/bot-token" },
        webhookSecret: "synthetic-webhook-secret",
        webhookUrl: "https://example.test/hook",
      }),
    );
    expect(notes.infoNotes).toContainEqual(
      expect.stringContaining("no legacy listener is configured"),
    );
    expect(notes.warningNotes).toEqual([]);
    expect(resolveCommandSecretRefsViaGatewayMock).not.toHaveBeenCalled();
    expect(inspectTelegramAccountMock).not.toHaveBeenCalled();
    expect(lookupTelegramChatIdMock).not.toHaveBeenCalled();
  });

  it.each([
    { botToken: "tok" },
    { botToken: "tok", webhookUrl: "https://example.test/hook", enabled: false },
    {
      botToken: "tok",
      webhookUrl: "https://example.test/hook",
      accounts: { default: { enabled: false } },
    },
  ])("omits webhook notes for polling or disabled accounts %j", async (telegram) => {
    expect(await collectWebhookNotes({ channels: { telegram } })).toEqual({
      infoNotes: [],
      warningNotes: [],
    });
  });

  it("preserves account identifiers while removing retired tuning only at config scopes", () => {
    const normalize = telegramDoctor.normalizeCompatibilityConfig!;
    const accountIds = [
      "retry",
      "timeoutSeconds",
      "mediaGroupFlushMs",
      "pollingStallThresholdMs",
      "errorCooldownMs",
    ];
    const account = {
      botToken: "123:synthetic",
      timeoutSeconds: 1,
      mediaGroupFlushMs: 2,
      pollingStallThresholdMs: 3,
      errorCooldownMs: 4,
      retry: { attempts: 2 },
      groups: {
        "-100": {
          errorCooldownMs: 3,
          toolsBySender: { retry: { allow: ["read"] } },
          topics: { "1": { errorCooldownMs: 4, requireMention: true } },
        },
      },
      direct: {
        "123": {
          errorCooldownMs: 5,
          topics: { "2": { errorCooldownMs: 6, enabled: true } },
        },
      },
    };
    const cfg = telegramConfig({
      ...account,
      accounts: Object.fromEntries(accountIds.map((id) => [id, account])),
    }) as unknown as OpenClawConfig;
    const before = structuredClone(cfg);
    const expected = {
      botToken: "123:synthetic",
      groups: {
        "-100": {
          toolsBySender: { retry: { allow: ["read"] } },
          topics: { "1": { requireMention: true } },
        },
      },
      direct: { "123": { topics: { "2": { enabled: true } } } },
    };

    const result = normalize({ cfg });
    expect(result.config.channels?.telegram).toEqual({
      ...expected,
      accounts: Object.fromEntries(accountIds.map((id) => [id, expected])),
    });
    expect(cfg).toEqual(before);
    expect(normalize({ cfg: result.config })).toEqual({
      config: result.config,
      changes: [],
      historicalWebhookAccountIds: [],
    });
  });

  it("removes retired group history context mode keys", () => {
    expect(
      telegramDoctor.legacyConfigRules?.some((rule) =>
        rule.match?.(
          {
            includeGroupHistoryContext: "mention-only",
          },
          {},
        ),
      ),
    ).toBe(true);
    expect(
      telegramDoctor.legacyConfigRules?.some((rule) =>
        rule.match?.(
          {
            work: { includeGroupHistoryContext: "none" },
          },
          {},
        ),
      ),
    ).toBe(true);

    const normalize = telegramDoctor.normalizeCompatibilityConfig;
    if (!normalize) {
      throw new Error("expected telegram compatibility normalizer");
    }

    const result = normalize({
      cfg: telegramConfig({
        includeGroupHistoryContext: "none",
        historyLimit: 12,
        accounts: {
          work: {
            includeGroupHistoryContext: "none",
            historyLimit: 4,
          },
          ops: {
            includeGroupHistoryContext: "recent",
          },
        },
      }) as never,
    });

    const telegram = result.config.channels?.telegram;
    expect(Object.hasOwn(telegram ?? {}, "includeGroupHistoryContext")).toBe(false);
    expect(telegram?.historyLimit).toBe(0);
    expect(Object.hasOwn(telegram?.accounts?.work ?? {}, "includeGroupHistoryContext")).toBe(false);
    expect(telegram?.accounts?.work?.historyLimit).toBe(0);
    expect(Object.hasOwn(telegram?.accounts?.ops ?? {}, "includeGroupHistoryContext")).toBe(false);
    expect(telegram?.accounts?.ops?.historyLimit).toBe(12);
    expect(result.changes).toEqual([
      "Removed channels.telegram.includeGroupHistoryContext and set historyLimit to 0; Telegram group history is always on for groups and bounded by historyLimit.",
      "Removed channels.telegram.accounts.work.includeGroupHistoryContext and set historyLimit to 0; Telegram group history is always on for groups and bounded by historyLimit.",
      "Removed channels.telegram.accounts.ops.includeGroupHistoryContext and set historyLimit to 12; Telegram group history is always on for groups and bounded by historyLimit.",
    ]);
  });

  it("finds invalid allowFrom entries across scopes", async () => {
    const warnings = await collectPreviewWarnings(
      telegramConfig({
        allowFrom: ["@top"],
        accounts: {
          work: {
            allowFrom: ["tg:@work", -1001234567890],
            groups: { "-100123": { topics: { "99": { allowFrom: ["@topic"] } } } },
          },
        },
      }) as unknown as OpenClawConfig,
    );

    expect(warnings).toContain(
      "- Telegram allowFrom contains 4 invalid sender entries (e.g. @top); Telegram authorization requires positive numeric sender user IDs.",
    );
    expect(warnings[1]).toContain(DOCTOR_FIX_COMMAND);
  });

  it("reports access group members separately from invalid literal entries", async () => {
    const accessGroups = {
      owners: {
        type: "message.senders",
        members: { "*": ["111"], telegram: ["222", "alice", "tg:*", "tg: 333"] },
      },
      aud: { type: "discord.channelAudience", guildId: "guild", channelId: "channel" },
      dc: { type: "message.senders", members: { discord: ["111"] } },
    } satisfies OpenClawConfig["accessGroups"];
    Object.assign(accessGroups, {
      bad: { type: "message.senders" },
      obj: { type: "message.senders", members: { telegram: [{ toString: 1 }] } },
    });
    const warnings = await collectPreviewWarnings({
      ...telegramConfig({
        allowFrom: [
          "accessGroup:owners",
          "tg:accessGroup:owners",
          ...["ghost", "aud", "bad", "obj", "dc"].map((name) => `accessGroup:${name}`),
        ],
      }),
      accessGroups,
    });
    expect(warnings).toEqual([
      expect.stringContaining("1 invalid sender entry (e.g. tg:accessGroup:owners)"),
      expect.stringContaining(DOCTOR_FIX_COMMAND),
      expect.stringContaining("4 invalid sender groups"),
      expect.stringMatching(/accessGroups\.owners\.members\.telegram .*\(e\.g\. alice\)/),
    ]);
    expect(warnings.slice(2).join(" ")).not.toContain("--fix");
  });

  it("accepts numeric Telegram access group members", async () => {
    const cfg = telegramAccessGroupConfig(["accessGroup:owners"]);
    Object.assign(cfg, {
      accessGroups: { owners: { type: "message.senders", members: { telegram: [111] } } },
    });
    expect(await collectPreviewWarnings(cfg)).toEqual([]);
  });

  it.each([
    { name: "absent" },
    { name: "null", accessGroups: null },
    { name: "an array", accessGroups: [{ type: "message.senders", members: {} }] },
  ])("warns about a group reference when accessGroups is $name", async ({ accessGroups }) => {
    const cfg: OpenClawConfig = telegramConfig({ allowFrom: ["accessGroup:0"] });
    Object.assign(cfg, accessGroups === undefined ? {} : { accessGroups });
    expect(await collectPreviewWarnings(cfg)).toEqual([
      expect.stringContaining("invalid sender group (accessGroup:0)"),
    ]);
  });

  it("formats group-policy and empty-allowlist warnings", () => {
    const warnings = collectEmptyAllowlistWarnings({
      account: {
        botToken: "123:abc",
        groupPolicy: "allowlist",
        groups: { ops: { allow: true } },
      },
      channelName: "telegram",
      prefix: "channels.telegram",
    });

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('groupPolicy is "allowlist"');
  });

  it("warns when Telegram groups use a non-object shape", async () => {
    const cfg = telegramConfig({
      groups: ["-1001234567890"],
      accounts: {
        work: {
          groups: null,
        },
      },
    }) as unknown as OpenClawConfig;

    const warnings = await collectPreviewWarnings(cfg);
    expect(warnings[0]).toContain("object map keyed by Telegram group/chat id");
    expect(warnings[1]).toContain('channels.telegram.groups."-1001234567890".topics."99"');
    expect(warnings[1]).toContain(DOCTOR_FIX_COMMAND);
  });

  it.each(["accessGroup:ghost", "accessGroup: "])(
    "does not request a bot token to repair %s",
    async (reference) => {
      const cfg = telegramConfig({ allowFrom: [reference] });
      const warnings = await collectPreviewWarnings(cfg);
      expect(warnings).toEqual([expect.stringContaining(reference.trim())]);
      expect(warnings[0]).toContain("accessGroups");
      expect(warnings[0]).not.toContain(DOCTOR_FIX_COMMAND);
      const result = await repairConfig(cfg);
      expect(result.warnings).toEqual(warnings);
      expect(resolveCommandSecretRefsViaGatewayMock).not.toHaveBeenCalled();
      expect(lookupTelegramChatIdMock).not.toHaveBeenCalled();
      expect(result.config).toBe(cfg);
      expect(result.changes).toEqual([]);
    },
  );

  it.each(["tg:*", "telegram:*"])("keeps %s when a username resolves", async (entry) => {
    lookupTelegramChatIdMock.mockResolvedValue("222");
    const result = await repairConfig(
      telegramConfig({ botToken: "123:abc", allowFrom: ["111", entry, "@bob"] }),
    );
    expect(result.config.channels?.telegram?.allowFrom).toEqual(["111", entry, "222"]);
  });

  it("repairs only the username alongside a missing group", async () => {
    lookupTelegramChatIdMock.mockResolvedValue("222");
    const cfg = telegramConfig({
      botToken: "123:abc",
      allowFrom: ["accessGroup:ghost", "accessGroup:", "@bob"],
    });
    const warnings = await collectPreviewWarnings(cfg);
    expect(warnings).toContainEqual(expect.stringContaining("accessGroup:ghost"));
    expect(warnings).toContainEqual(expect.stringContaining(DOCTOR_FIX_COMMAND));
    const result = await repairConfig(cfg);
    expect(result.warnings).toEqual([expect.stringContaining("2 invalid sender groups")]);
    expect(lookupTelegramChatIdMock.mock.calls).toEqual([
      [expect.objectContaining({ chatId: "@bob" })],
    ]);
    expect(result.config.channels?.telegram?.allowFrom).toEqual([
      "accessGroup:ghost",
      "accessGroup:",
      "222",
    ]);
  });

  it.each([
    ["111", ["111"]],
    [" tg:111 ", ["111"]],
    ["111,222", "111,222"],
    ["-1001234567890", "-1001234567890"],
    ["*", "*"],
    ["alice", "alice"],
  ])("changes text to a list only for one valid sender: %s", async (text, expected) => {
    const lists = { allowFrom: text, groupAllowFrom: text };
    const cfg = telegramConfig({ ...lists, accounts: { work: lists } } as never);

    const result = await repairConfig(cfg);

    const repaired = { allowFrom: expected, groupAllowFrom: expected };
    expect(result.config.channels?.telegram).toEqual({ ...repaired, accounts: { work: repaired } });
    expect(result.changes).toHaveLength(Array.isArray(expected) ? 4 : 0);
  });

  it.each([[["@testuser"]], ["@testuser"]])(
    "repairs username %j to a numeric id",
    async (allowFrom) => {
      lookupTelegramChatIdMock.mockResolvedValue("111");

      const result = await repairConfig(
        telegramConfig({
          botToken: "123:abc",
          allowFrom,
        }) as unknown as OpenClawConfig,
      );

      expect(result.config.channels?.telegram?.allowFrom).toEqual(["111"]);
      expect(result.changes.join("\n")).toContain("@testuser");
    },
  );

  it.each([
    [["@publicgroup", "@testuser"], "-1001234567890"],
    ["@publicgroup", "-1001234567890"],
    ["@publicgroup", null],
  ])(
    "keeps and names a username that is not a person: %j resolves to %s",
    async (allowFrom, id) => {
      lookupTelegramChatIdMock.mockImplementation(async ({ chatId }) =>
        chatId === "@publicgroup" ? id : "111",
      );
      const { config, warnings } = await repairConfig(
        telegramConfig({ botToken: "123:abc", allowFrom }) as unknown as OpenClawConfig,
      );
      expect(config.channels?.telegram?.allowFrom).toEqual(
        Array.isArray(allowFrom) ? ["@publicgroup", "111"] : ["@publicgroup"],
      );
      expect(warnings).toEqual([
        expect.stringContaining("channels.telegram.allowFrom: left @publicgroup unchanged"),
      ]);
    },
  );

  it("leaves invalid group members for preview without resolving credentials", async () => {
    const cfg = telegramAccessGroupConfig(["accessGroup:owners"], "alice");
    const result = await repairConfig(cfg);
    expect(resolveCommandSecretRefsViaGatewayMock).not.toHaveBeenCalled();
    expect(lookupTelegramChatIdMock).not.toHaveBeenCalled();
    expect(result.config).toBe(cfg);
    expect(result.changes).toEqual([]);
  });

  it("resolves a username while preserving and deduplicating group references", async () => {
    lookupTelegramChatIdMock.mockImplementation(async ({ chatId }) =>
      chatId === "@bob" ? "222" : null,
    );
    const cfg = telegramAccessGroupConfig(["accessGroup:owners", " accessGroup:owners ", "@bob"]);
    const result = await repairConfig(cfg);
    expect(lookupTelegramChatIdMock.mock.calls).toEqual([
      [expect.objectContaining({ chatId: "@bob" })],
    ]);
    expect(result.config.channels?.telegram?.allowFrom).toEqual(["accessGroup:owners", "222"]);
    expect(result.config.accessGroups).toEqual(cfg.accessGroups);
  });

  it("looks up a prefixed group-like entry as a literal sender", async () => {
    await repairConfig(telegramAccessGroupConfig(["tg:accessGroup:owners"]));
    expect(lookupTelegramChatIdMock.mock.calls).toEqual([
      [expect.objectContaining({ chatId: "@accessGroup:owners" })],
    ]);
  });

  it("reports a negative sender ID beside a valid group like a direct numeric sender", async () => {
    const result = await repairConfig(telegramAccessGroupConfig(["accessGroup:owners", "-100123"]));
    expect(lookupTelegramChatIdMock).not.toHaveBeenCalled();
    expect(result.changes).toEqual([
      "- channels.telegram.allowFrom: invalid sender entry -100123; allowFrom requires positive numeric Telegram user IDs. Move group chat IDs under channels.telegram.groups.",
    ]);
  });

  it("surfaces negative chat ids as invalid allowFrom sender entries", async () => {
    const result = await repairConfig(
      telegramConfig({
        allowFrom: [-1001234567890],
      }) as unknown as OpenClawConfig,
    );

    expect(result.config.channels?.telegram?.allowFrom).toEqual([-1001234567890]);
    expect(result.changes).toEqual([
      "- channels.telegram.allowFrom: invalid sender entry -1001234567890; allowFrom requires positive numeric Telegram user IDs. Move group chat IDs under channels.telegram.groups.",
    ]);
  });

  it("warns when @username entries cannot be resolved because configured tokens are unavailable", async () => {
    resolveCommandSecretRefsViaGatewayMock.mockResolvedValueOnce({
      resolvedConfig: telegramConfig({
        accounts: {
          inactive: {
            allowFrom: ["@testuser"],
          },
        },
      }),
      diagnostics: [],
      targetStatesByPath: {},
      hadUnresolvedTargets: false,
    });
    listTelegramAccountIdsMock.mockReturnValue(["inactive"]);
    inspectTelegramAccountMock.mockReturnValue({
      enabled: false,
      token: "",
      tokenSource: "env",
      tokenStatus: "configured_unavailable",
      config: {},
    });

    const result = await repairConfig(
      telegramConfig({
        accounts: {
          inactive: {
            botToken: { source: "env", provider: "default", id: "TELEGRAM_BOT_TOKEN" },
            allowFrom: ["@testuser"],
          },
        },
      }) as unknown as OpenClawConfig,
    );

    expect(result.config.channels?.telegram?.accounts?.inactive?.allowFrom).toEqual(["@testuser"]);
    expect(result.changes).toEqual([
      "- Telegram account inactive: failed to inspect bot token (configured but unavailable in this command path).",
      "- Telegram allowFrom contains @username entries, but configured Telegram bot credentials are unavailable in this command path; cannot auto-resolve.",
    ]);
  });

  it.each(
    ["/health", "/healthz", "/ready", "/readyz", "/startup", "/startupz"].flatMap((path) => [
      path,
      `${path}?token=known`,
    ]),
  )("warns only when a selected webhook account uses reserved %s", async (reservedPath) => {
    listTelegramAccountIdsMock.mockReturnValue(["ops"]);
    const cfg = {
      channels: {
        telegram: {
          enabled: true,
          webhookUrl: "https://example.test/healthz",
          webhookPath: "/healthz",
          legacyWebhook: { port: 8787 },
          accounts: {
            ops: {
              botToken: "123:abc",
              webhookUrl: "https://example.test/ops",
              webhookPath: "/ops",
            },
          },
        },
      },
    } satisfies OpenClawConfig;

    expect((await collectWebhookNotes(cfg)).warningNotes.join("\n")).not.toContain("reserved");

    cfg.channels.telegram.accounts.ops.webhookUrl = `https://example.test${reservedPath}`;
    cfg.channels.telegram.accounts.ops.webhookPath = reservedPath;

    const warnings = (await collectWebhookNotes(cfg)).warningNotes.join("\n");
    expect(warnings).toContain(
      `Telegram account "ops" resolves webhookPath to ${reservedPath}, which is reserved`,
    );
    expect(warnings).toContain(
      reservedPath === "/healthz"
        ? "This account cannot start until its webhook path is changed."
        : "The legacy listener remains available",
    );

    const disabledCfg = {
      ...cfg,
      channels: { telegram: { ...cfg.channels.telegram, enabled: false } },
    } satisfies OpenClawConfig;
    expect((await collectWebhookNotes(disabledCfg)).warningNotes.join("\n")).not.toContain(
      "reserved",
    );
  });

  it.each(["/api/channels/telegram", "/%61pi/channels/telegram"])(
    "explains Gateway authentication for webhook path %s",
    async (webhookPath) => {
      const notes = await collectWebhookNotes({
        channels: {
          telegram: {
            botToken: "tok",
            webhookUrl: "https://example.test/hook",
            webhookPath,
            webhookSecret: "secret",
          },
        },
      });
      expect(notes.warningNotes).toContainEqual(
        expect.stringContaining(
          "requires Gateway authentication. Set webhookPath to /telegram-webhook",
        ),
      );
    },
  );

  it("keeps Doctor notes available for a malformed webhook path", async () => {
    const notes = await collectWebhookNotes(
      telegramConfig({
        botToken: "tok",
        webhookUrl: "https://example.test/hook",
        webhookPath: "http://[",
        webhookSecret: "secret",
      }),
    );
    expect(notes.infoNotes).toContainEqual(
      expect.stringContaining("no legacy listener is configured"),
    );
    expect(notes.warningNotes.join("\n")).not.toContain("reserved for Gateway checks");
  });

  it("identifies an explicit default account in the webhook path warning", async () => {
    listTelegramAccountIdsMock.mockReturnValue(["default"]);
    const cfg = {
      channels: {
        telegram: {
          accounts: {
            default: {
              botToken: "123:abc",
              webhookUrl: "https://example.test/healthz",
              webhookPath: "/healthz",
              legacyWebhook: { port: 8787 },
            },
          },
        },
      },
    } satisfies OpenClawConfig;

    expect((await collectWebhookNotes(cfg)).warningNotes.join("\n")).toContain(
      "This account cannot start until its webhook path is changed.",
    );
    expect((await collectWebhookNotes(cfg)).warningNotes.join("\n")).toContain(
      'Telegram account "default" resolves webhookPath to /healthz, which is reserved',
    );
  });

  it("warns and repairs Telegram apiRoot values that include the bot endpoint", async () => {
    const cfg = telegramConfig({
      apiRoot: "https://api.telegram.org/bot123456:ABC",
      accounts: {
        work: {
          apiRoot: "https://proxy.example.test/custom/%62ot234567%3ADEF/?query=ignored#fragment",
        },
      },
    }) as unknown as OpenClawConfig;

    expect(await collectPreviewWarnings(cfg)).toContain(
      "- channels.telegram.apiRoot points at a full Telegram bot endpoint; apiRoot must be the Bot API root only. Telegram refuses this value until it is repaired.",
    );

    const repaired = await repairConfig(cfg);
    expect(repaired.config.channels?.telegram?.apiRoot).toBe("https://api.telegram.org");
    expect(repaired.config.channels?.telegram?.accounts?.work?.apiRoot).toBe(
      "https://proxy.example.test/custom",
    );
    expect(repaired.changes).toEqual([
      "- channels.telegram.apiRoot: removed trailing /bot<TOKEN> from Telegram apiRoot.",
      "- channels.telegram.accounts.work.apiRoot: removed trailing /bot<TOKEN> from Telegram apiRoot.",
    ]);
  });

  it("warns when default env fallback token is missing after migration", async () => {
    const cfg = telegramConfig({
      allowFrom: ["123"],
    }) as unknown as OpenClawConfig;

    inspectTelegramAccountMock.mockReturnValueOnce({
      enabled: true,
      token: "",
      tokenSource: "none",
      tokenStatus: "missing",
      configured: false,
      config: {},
    });
    const missingEnvWarning =
      "- channels.telegram: default account has no available bot token, and TELEGRAM_BOT_TOKEN is absent in this doctor environment. After migration, verify TELEGRAM_BOT_TOKEN is present in the state-dir .env or configure channels.telegram.botToken / channels.telegram.accounts.default.botToken as a SecretRef.";
    expect(await collectPreviewWarnings(cfg, {})).toContain(missingEnvWarning);

    inspectTelegramAccountMock.mockReturnValueOnce({
      enabled: true,
      token: "123:tok",
      tokenSource: "env",
      tokenStatus: "available",
      configured: true,
      config: {},
    });
    expect(await collectPreviewWarnings(cfg, { TELEGRAM_BOT_TOKEN: "123:tok" })).not.toContain(
      missingEnvWarning,
    );
  });
});

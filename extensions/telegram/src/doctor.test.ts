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
    });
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
      }),
    );

    expect(warnings).toContain(
      "- Telegram allowFrom contains 4 invalid sender entries (e.g. @top); Telegram authorization requires positive numeric sender user IDs.",
    );
    expect(warnings[1]).toContain(DOCTOR_FIX_COMMAND);
  });

  it.each<Record<string, string[]>>([
    { "*": [" 111 "], telegram: ["tg:222"] },
    { telegram: ["111"] },
    { discord: ["discord:111", "discord:222"] },
    { telegram: ["*"] },
  ])("accepts static access groups with members %j", async (members) => {
    const cfg: OpenClawConfig = {
      ...telegramConfig({ botToken: "123:abc", allowFrom: ["accessGroup:owners"] }),
      accessGroups: { owners: { type: "message.senders", members } },
    };
    await expect(collectPreviewWarnings(cfg)).resolves.toStrictEqual([]);
    inspectTelegramAccountMock.mockClear();
    const result = await repairConfig(cfg);
    expect(result.config).toBe(cfg);
    expect(result.changes).toStrictEqual([]);
    expect(resolveCommandSecretRefsViaGatewayMock).not.toHaveBeenCalled();
    expect(inspectTelegramAccountMock).not.toHaveBeenCalled();
    expect(lookupTelegramChatIdMock).not.toHaveBeenCalled();
  });

  it("counts invalid static members by bucket without printing their values", async () => {
    const cfg: OpenClawConfig = {
      ...telegramConfig({ botToken: "123:abc", allowFrom: ["accessGroup:owners"] }),
      accessGroups: {
        owners: {
          type: "message.senders",
          members: {
            "*": ["discord:secret_123"],
            telegram: ["111", "@secret_handle", "tg:*", "tg: 111", "accessGroup:nested"],
          },
        },
        nested: { type: "message.senders", members: { telegram: ["222", "333"] } },
      },
    };
    const warnings = await collectPreviewWarnings(cfg);
    expect(warnings).toStrictEqual([
      '- channels.telegram.allowFrom references accessGroup:owners, whose shared accessGroups.owners.members["*"] bucket contains 1 non-numeric entry that will not match Telegram. Move channel-specific non-numeric IDs under their own channel key (for example members.discord) if intended for another channel, and place positive numeric Telegram user IDs under accessGroups.owners.members.telegram.',
      "- channels.telegram.allowFrom references accessGroup:owners, whose accessGroups.owners.members.telegram contains 4 invalid non-numeric Telegram sender entries. Replace them with positive numeric Telegram user IDs directly in accessGroups.owners.members.telegram.",
    ]);
    for (const value of [
      "discord:secret_123",
      "@secret_handle",
      "tg:*",
      "tg: 111",
      "accessGroup:nested",
    ]) {
      expect(warnings.join("\n")).not.toContain(value);
    }
    inspectTelegramAccountMock.mockClear();
    await expect(repairConfig(cfg)).resolves.toStrictEqual({ config: cfg, changes: [] });
    expect(resolveCommandSecretRefsViaGatewayMock).not.toHaveBeenCalled();
    expect(inspectTelegramAccountMock).not.toHaveBeenCalled();
    expect(lookupTelegramChatIdMock).not.toHaveBeenCalled();
  });

  it.each([
    [
      "missing",
      "- channels.telegram.allowFrom references accessGroup:missing, which is not defined under accessGroups and grants no access (fail-closed). Define accessGroups.missing or remove the reference.",
    ],
    [
      "audience",
      '- channels.telegram.allowFrom references accessGroup:audience (type "discord.channelAudience"), which is not supported on Telegram and grants no access (fail-closed). Use a static message.senders group or remove the reference.',
    ],
  ])(
    "describes an unavailable access group %s without trying to repair it",
    async (name, warning) => {
      const cfg: OpenClawConfig = {
        ...telegramConfig({ botToken: "123:abc", allowFrom: [`accessGroup:${name}`] }),
        accessGroups: {
          audience: { type: "discord.channelAudience", guildId: "guild", channelId: "channel" },
        },
      };
      await expect(collectPreviewWarnings(cfg)).resolves.toStrictEqual([warning]);
      inspectTelegramAccountMock.mockClear();
      const result = await repairConfig(cfg);
      expect(result.config).toBe(cfg);
      expect(result.changes).toStrictEqual([]);
      expect(resolveCommandSecretRefsViaGatewayMock).not.toHaveBeenCalled();
      expect(inspectTelegramAccountMock).not.toHaveBeenCalled();
      expect(lookupTelegramChatIdMock).not.toHaveBeenCalled();
    },
  );

  it.each(["accessGroup:", "accessGroup:   ", "tg:accessGroup:owners"])(
    "preserves malformed access group syntax %j and describes the manual repair",
    async (entry) => {
      const cfg = telegramConfig({ botToken: "123:abc", allowFrom: [entry] });
      const hint = `- channels.telegram.allowFrom: malformed accessGroup entry ${entry.trim()}; use exact "accessGroup:<name>" without a channel prefix, or remove it`;
      await expect(collectPreviewWarnings(cfg)).resolves.toStrictEqual([`${hint}.`]);
      inspectTelegramAccountMock.mockClear();
      const result = await repairConfig(cfg);
      expect(result.config).toBe(cfg);
      expect(result.changes).toStrictEqual([`${hint} (not auto-resolved by doctor --fix).`]);
      expect(resolveCommandSecretRefsViaGatewayMock).not.toHaveBeenCalled();
      expect(inspectTelegramAccountMock).not.toHaveBeenCalled();
      expect(lookupTelegramChatIdMock).not.toHaveBeenCalled();
    },
  );

  it.each(["bad handle", "-bad handle", "-badhandle"])(
    "offers only a manual numeric-ID replacement for %j",
    async (entry) => {
      const cfg = telegramConfig({ botToken: "123:abc", allowFrom: [entry] });
      await expect(collectPreviewWarnings(cfg)).resolves.toStrictEqual([
        `- Telegram allowFrom contains 1 invalid sender entries (e.g. ${entry}); Telegram authorization requires positive numeric sender user IDs.`,
        "- Replace other invalid entries directly with positive numeric Telegram user IDs (not auto-resolved by doctor --fix).",
      ]);
      inspectTelegramAccountMock.mockClear();
      const result = await repairConfig(cfg);
      expect(result.config).toBe(cfg);
      expect(result.changes).toStrictEqual([
        `- channels.telegram.allowFrom: invalid sender entry ${entry}; allowFrom requires positive numeric Telegram user IDs. Replace it directly with a positive numeric Telegram user ID (not auto-resolved by doctor --fix).`,
      ]);
      expect(resolveCommandSecretRefsViaGatewayMock).not.toHaveBeenCalled();
      expect(inspectTelegramAccountMock).not.toHaveBeenCalled();
      expect(lookupTelegramChatIdMock).not.toHaveBeenCalled();
    },
  );

  it.each(["accessGroup:owners", "tg:accessGroup:owners"])(
    "only resolves the username when mixed with %j",
    async (reference) => {
      const cfg: OpenClawConfig = {
        ...telegramConfig({ botToken: "123:abc", allowFrom: [reference, "@alice", "123"] }),
        accessGroups: { owners: { type: "message.senders", members: { telegram: ["222"] } } },
      };
      const original = structuredClone(cfg);
      lookupTelegramChatIdMock.mockResolvedValueOnce("111");
      const result = await repairConfig(cfg);
      expect(lookupTelegramChatIdMock).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ chatId: "@alice" }),
      );
      expect(result.config.channels?.telegram?.allowFrom).toStrictEqual([reference, "111", "123"]);
      expect(result.config.accessGroups).toStrictEqual(original.accessGroups);
      expect(cfg).toStrictEqual(original);
    },
  );

  const manualInvalidHandleHint =
    "- channels.telegram.allowFrom: invalid sender entry -badhandle; allowFrom requires positive numeric Telegram user IDs. Replace it directly with a positive numeric Telegram user ID (not auto-resolved by doctor --fix).";

  it.each([
    {
      resolution: "111",
      expected: ["111", "-badhandle"],
      reusedConfig: false,
      changes: ["- channels.telegram.allowFrom: resolved @alice -> 111", manualInvalidHandleHint],
    },
    {
      resolution: null,
      expected: ["@alice", "-badhandle"],
      reusedConfig: true,
      changes: [manualInvalidHandleHint],
    },
  ])(
    "keeps manual hints during username repair with result $resolution",
    async ({ resolution, expected, reusedConfig, changes }) => {
      const cfg = telegramConfig({ botToken: "123:abc", allowFrom: ["@alice", "-badhandle"] });
      await expect(collectPreviewWarnings(cfg)).resolves.toStrictEqual([
        "- Telegram allowFrom contains 2 invalid sender entries (e.g. @alice); Telegram authorization requires positive numeric sender user IDs.",
        '- Run "openclaw doctor --fix" to auto-resolve @username entries to numeric IDs (requires a Telegram bot token). Replace other invalid entries directly with positive numeric Telegram user IDs (not auto-resolved by doctor --fix).',
      ]);
      lookupTelegramChatIdMock.mockResolvedValueOnce(resolution);
      const result = await repairConfig(cfg);
      expect(lookupTelegramChatIdMock).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ chatId: "@alice" }),
      );
      expect(result.config.channels?.telegram?.allowFrom).toStrictEqual(expected);
      expect(Object.is(result.config, cfg)).toBe(reusedConfig);
      expect(result.changes).toStrictEqual(changes);
    },
  );

  it("keeps the first five manual hints in priority order when no token is available", async () => {
    const cfg = telegramConfig({
      allowFrom: ["accessGroup:", "bad one", "bad two", "@alice", "-100", "bad three", "bad four"],
    });
    inspectTelegramAccountMock.mockReturnValueOnce({ tokenSource: "none" });
    const result = await repairConfig(cfg);
    expect(result.config).toBe(cfg);
    expect(result.changes).toStrictEqual([
      "- Telegram allowFrom contains @username entries, but no Telegram bot token is available in this command path; cannot auto-resolve.",
      "- channels.telegram.allowFrom: invalid sender entry -100; allowFrom requires positive numeric Telegram user IDs. Move group chat IDs under channels.telegram.groups.",
      ...["bad one", "bad two", "bad three", "bad four"].map(
        (entry) =>
          `- channels.telegram.allowFrom: invalid sender entry ${entry}; allowFrom requires positive numeric Telegram user IDs. Replace it directly with a positive numeric Telegram user ID (not auto-resolved by doctor --fix).`,
      ),
    ]);
    expect(lookupTelegramChatIdMock).not.toHaveBeenCalled();
  });

  it("projects and protects access groups across account, group and topic lists", async () => {
    const cfg: OpenClawConfig = {
      ...telegramConfig({
        botToken: "123:abc",
        allowFrom: ["@alice"],
        groupAllowFrom: ["accessGroup:groupSenders"],
        accounts: { work: { allowFrom: ["accessGroup:accountSenders"] } },
        groups: {
          "-100": {
            allowFrom: ["accessGroup:chatSenders"],
            topics: { "99": { allowFrom: ["accessGroup:topicSenders"] } },
          },
        },
      }),
      accessGroups: {
        accountSenders: { type: "message.senders", members: { telegram: ["111"] } },
        groupSenders: { type: "message.senders", members: { telegram: ["111"] } },
        chatSenders: { type: "message.senders", members: { telegram: ["111"] } },
        topicSenders: { type: "message.senders", members: { telegram: ["@topic_secret"] } },
      },
    };
    const warnings = await collectPreviewWarnings(cfg);
    expect(warnings).toHaveLength(3);
    expect(warnings[0]).toContain("1 invalid sender entries (e.g. @alice)");
    expect(warnings[2]).toContain(
      "channels.telegram.groups.-100.topics.99.allowFrom references accessGroup:topicSenders",
    );
    expect(warnings.join("\n")).not.toContain("@topic_secret");
    lookupTelegramChatIdMock.mockResolvedValueOnce("222");
    const result = await repairConfig(cfg);
    expect(result.config.channels?.telegram).toStrictEqual({
      ...cfg.channels?.telegram,
      allowFrom: ["222"],
    });
    expect(result.config.accessGroups).toStrictEqual(cfg.accessGroups);
    expect(lookupTelegramChatIdMock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ chatId: "@alice" }),
    );
  });

  it("ignores malformed list elements and empty Telegram-prefixed values", async () => {
    const allowFrom = ["tg:", "111"];
    Object.assign(allowFrom, { 2: null, 3: {}, 4: true, 5: ["@array"] });
    const cfg = telegramConfig({ botToken: "123:abc", allowFrom });
    await expect(collectPreviewWarnings(cfg)).resolves.toStrictEqual([]);
    const result = await repairConfig(cfg);
    expect(result.config).toBe(cfg);
    expect(result.changes).toStrictEqual([]);
    expect(resolveCommandSecretRefsViaGatewayMock).not.toHaveBeenCalled();
    expect(lookupTelegramChatIdMock).not.toHaveBeenCalled();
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
      accounts: {
        work: {},
      },
    });
    Object.assign(cfg.channels.telegram, { groups: ["-1001234567890"] });
    Object.assign(cfg.channels.telegram.accounts.work, { groups: null });

    const warnings = await collectPreviewWarnings(cfg);
    expect(warnings[0]).toContain("object map keyed by Telegram group/chat id");
    expect(warnings[1]).toContain('channels.telegram.groups."-1001234567890".topics."99"');
    expect(warnings[1]).toContain(DOCTOR_FIX_COMMAND);
  });

  it("repairs @username entries to numeric ids", async () => {
    lookupTelegramChatIdMock.mockResolvedValue("111");

    const result = await repairConfig(
      telegramConfig({
        botToken: "123:abc",
        allowFrom: ["@testuser"],
      }),
    );

    expect(result.config.channels?.telegram?.allowFrom).toEqual(["111"]);
    expect(result.changes[0]).toContain("@testuser");
  });

  it("surfaces negative chat ids as invalid allowFrom sender entries", async () => {
    const result = await repairConfig(
      telegramConfig({
        allowFrom: [-1001234567890],
      }),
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
            botToken: { source: "env" as const, provider: "default", id: "TELEGRAM_BOT_TOKEN" },
            allowFrom: ["@testuser"],
          },
        },
      }),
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
    });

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
    });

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

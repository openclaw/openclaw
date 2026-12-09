import { describe, expect, it, vi } from "vitest";
import type { ChannelPlugin } from "../channels/plugins/types.public.js";
import type { OpenClawConfig } from "../config/config.js";
import type { DmScope } from "../config/types.base.js";
import { createChannelTestPluginBase } from "../test-utils/channel-plugins.js";
import { collectChannelSecurityFindingsCore } from "./audit-channel.js";
import { runSecurityAuditCore } from "./audit.js";
import type { SecurityAuditFinding } from "./audit.types.js";

const { readChannelAllowFromStoreMock } = vi.hoisted(() => ({
  readChannelAllowFromStoreMock: vi.fn<() => Promise<string[]>>().mockResolvedValue([]),
}));

vi.mock("../pairing/pairing-store.read.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../pairing/pairing-store.read.js")>()),
  readChannelAllowFromStore: readChannelAllowFromStoreMock,
}));

const getFinding = (findings: SecurityAuditFinding[], checkId: string) =>
  findings.find((entry) => entry.checkId === checkId);
const openAccount = () => ({ policy: "open", allowFrom: ["*"] });
const mayShare = {
  title: expect.stringContaining("may share"),
  detail: expect.stringContaining("can resolve to the same session bucket"),
};

function collisionFindings(findings: SecurityAuditFinding[]): SecurityAuditFinding[] {
  return findings.filter((finding) => finding.checkId.includes(".dm.session_collision."));
}

type Accounts = Record<string, { policy?: string; allowFrom: Array<string | number> }>;
function createDmPlugin(
  accounts: Accounts = { default: { policy: "allowlist", allowFrom: ["user-a", "user-b"] } },
  dmRouting?: NonNullable<ChannelPlugin["security"]>["dmRouting"],
  id: "telegram" | "whatsapp" | "discord" = "whatsapp",
) {
  const accountIds = Object.keys(accounts);
  const security: NonNullable<ChannelPlugin["security"]> = {
    resolveDmPolicy: ({ accountId }: { accountId?: string | null }) => {
      const resolvedAccountId = accountId ?? "default";
      const policy = accounts[resolvedAccountId];
      return policy
        ? {
            policy: policy.policy ?? "allowlist",
            allowFrom: policy.allowFrom,
            policyPath: `channels.${id}.accounts.${resolvedAccountId}.dmPolicy`,
            allowFromPath: `channels.${id}.accounts.${resolvedAccountId}.`,
            approveHint: `approve ${resolvedAccountId}`,
            ...(id === "telegram"
              ? { normalizeEntry: (raw: string) => raw.replace(/^(telegram|tg):/i, "") }
              : {}),
          }
        : null;
    },
    ...(dmRouting ? { dmRouting } : {}),
  };

  return {
    ...createChannelTestPluginBase({
      id,
      label: { telegram: "Telegram", whatsapp: "WhatsApp", discord: "Discord" }[id],
      config: {
        listAccountIds: () => accountIds,
        defaultAccountId: () => accountIds[0] ?? "default",
        inspectAccount: (_cfg, accountId) => ({
          accountId: accountId ?? "default",
          enabled: true,
          configured: true,
        }),
      },
    }),
    security,
  } satisfies ChannelPlugin;
}

function dmBinding(id: string, dmScope: DmScope, accountId?: string) {
  return {
    agentId: "main",
    match: {
      channel: "whatsapp",
      peer: { kind: "direct" as const, id },
      ...(accountId ? { accountId } : {}),
    },
    session: { dmScope },
  };
}

describe("security audit channel dm policy", () => {
  it("reports unowned DM routes without losing sibling findings in audit mode", async () => {
    const findings = await collectChannelSecurityFindingsCore({
      mode: "audit",
      cfg: {
        agents: { entries: { main: {}, research: {} } },
        bindings: [{ agentId: "research", match: { channel: "whatsapp", accountId: "owned" } }],
      },
      plugins: [
        createDmPlugin({
          finite: { allowFrom: ["user-a", "user-b"] },
          open: openAccount(),
          owned: { allowFrom: ["user-c", "user-d"] },
        }),
      ],
    });

    for (const account of ["finite", "open"]) {
      expect(
        getFinding(findings, `channels.whatsapp.routing.owner_missing.${account}`),
      ).toMatchObject({
        severity: "warn",
        remediation: expect.stringContaining(`whatsapp:${account}`),
      });
    }
    expect(
      findings.filter((finding) => finding.checkId.includes(".routing.owner_missing.")),
    ).toHaveLength(2);
    expect(getFinding(findings, "channels.whatsapp.dm.open")?.severity).toBe("critical");
    expect(collisionFindings(findings)).toHaveLength(1);
    expect(collisionFindings(findings)[0]?.detail).toContain("owned");
  });

  it("keeps producer-owned channel severity through the audit summary", async () => {
    const checkId = "channels.whatsapp.test.open_access";
    const disabledAccounts = { default: { policy: "disabled", allowFrom: [] } };
    const plugin = createDmPlugin(disabledAccounts);
    plugin.security.collectWarnings = () => [
      {
        checkId,
        severity: "critical",
        title: "warning",
        detail: "open access",
      },
    ];

    const auditOptions = { config: {}, includeFilesystem: false } as const;
    const baseline = await runSecurityAuditCore({
      ...auditOptions,
      plugins: [createDmPlugin(disabledAccounts)],
    });
    const report = await runSecurityAuditCore({ ...auditOptions, plugins: [plugin] });

    expect(getFinding(report.findings, checkId)).toMatchObject({
      severity: "critical",
      detail: "open access",
    });
    expect(report.summary.critical).toBe(baseline.summary.critical + 1);
  });

  it.each([
    ...[true, false].map((linked) => ({
      name: linked ? "identity-linked aliases" : "distinct principals",
      cfg: {
        session: {
          dmScope: "main" as const,
          ...(linked ? { identityLinks: { alice: ["whatsapp:user-a", "whatsapp:user-b"] } } : {}),
        },
      },
      plugins: [createDmPlugin()],
      expected: linked ? [] : [{}],
    })),
    {
      name: "separate collision topologies",
      cfg: {
        agents: { entries: { alpha: {}, beta: {} } },
        session: { dmScope: "main" as const },
        bindings: ["a", "b", "c", "d"].map((accountId, index) => ({
          agentId: index < 2 ? "alpha" : "beta",
          match: { channel: "whatsapp", accountId },
        })),
      },
      plugins: [
        createDmPlugin({
          a: { allowFrom: ["user-a"] },
          b: { allowFrom: ["user-b"] },
          c: { allowFrom: ["user-c"] },
          d: { allowFrom: ["user-d"] },
        }),
      ],
      expected: [{}, {}],
    },
    {
      name: "per-channel wildcard intersects a concrete sender on the same channel",
      expected: [mayShare],
      cfg: { session: { dmScope: "per-channel-peer" as const } },
      plugins: [
        createDmPlugin(
          {
            open: openAccount(),
            finite: { allowFrom: ["user-b"] },
          },
          {
            resolveDmRoute: ({ principalId }) =>
              principalId === undefined ? { kind: "core" } : undefined,
          },
        ),
      ],
    },
    {
      name: "per-peer wildcard subsumes an overlapping per-channel wildcard",
      expected: [mayShare],
      cfg: {},
      plugins: (["whatsapp", "telegram"] as const).map((id) =>
        createDmPlugin(
          { open: openAccount() },
          {
            resolveDmScope: () => (id === "whatsapp" ? "per-peer" : "per-channel-peer"),
          },
          id,
        ),
      ),
    },
    {
      name: "finite probe bindings cannot hide an open-DM collision",
      expected: [{}],
      cfg: {
        session: { dmScope: "main" },
        bindings: [1, 2].map((n) =>
          dmBinding(`__openclaw_audit_unmatched_dm_${n}__`, "per-channel-peer"),
        ),
      } satisfies OpenClawConfig,
      plugins: [createDmPlugin({ default: openAccount() })],
    },
    {
      name: "exact DM bindings admitted by wildcard policy",
      expected: [
        {
          title: "DM principals share a session",
          detail: expect.stringContaining("2 distinct admitted DM principals"),
        },
      ],
      cfg: {
        session: { dmScope: "per-account-channel-peer" },
        bindings: [dmBinding("bound-a", "main", "*"), dmBinding("bound-b", "main", " WORK ")],
      } satisfies OpenClawConfig,
      plugins: [createDmPlugin({ work: openAccount() })],
    },
  ])("audits collision topology for $name", async ({ cfg, plugins, expected }) => {
    const findings = await collectChannelSecurityFindingsCore({ cfg, plugins });
    const collisions = collisionFindings(findings);
    expect(collisions).toEqual(expected.map((shape) => expect.objectContaining(shape)));
    if (expected.length > 1) {
      expect(new Set(collisions.map((finding) => finding.checkId)).size).toBe(2);
      expect(new Set(collisions.map((finding) => finding.detail)).size).toBe(2);
    }
  });

  it("warns when custom finite routing omits an unknown-principal policy", async () => {
    const findings = await collectChannelSecurityFindingsCore({
      cfg: { session: { dmScope: "main" } },
      plugins: [
        createDmPlugin(
          { default: openAccount() },
          {
            resolveDmRoute: ({ principalId, route }) =>
              principalId === undefined ? undefined : { sessionKey: route.sessionKey },
          },
        ),
      ],
    });

    const finding = getFinding(
      findings,
      "channels.whatsapp.dm.wildcard_routing_unverified.default",
    );
    expect(finding?.detail).toContain("resolveDmRoute returned no unknown-principal policy");
  });
});

describe("security audit DM access groups", () => {
  const audience: NonNullable<OpenClawConfig["accessGroups"]>[string] = {
    type: "discord.channelAudience",
    guildId: "guild",
    channelId: "channel",
  };
  const collisionId = "channels.dm.session_collision.telegram-default.1";
  const telegramCollision = expect.objectContaining({
    checkId: collisionId,
    severity: "warn",
    title: "DM principals share a session",
    detail: expect.stringMatching(
      /^Collision topology 1: 2 distinct admitted DM principals from telegram-default /,
    ),
  });

  async function auditAccessGroups(params: {
    allowFrom?: Accounts[string]["allowFrom"];
    policy?: string;
    cfg?: OpenClawConfig;
    channel?: "telegram" | "discord";
  }) {
    const visitedPrincipals: Array<string | undefined> = [];
    const findings = await collectChannelSecurityFindingsCore({
      cfg: { session: { dmScope: "main" }, ...params.cfg },
      plugins: [
        createDmPlugin(
          {
            default: {
              policy: params.policy,
              allowFrom: params.allowFrom ?? ["accessGroup:owners"],
            },
          },
          {
            resolveDmRoute: ({ principalId }) => {
              visitedPrincipals.push(principalId);
              return principalId === undefined ? { kind: "core" } : undefined;
            },
          },
          params.channel ?? "telegram",
        ),
      ],
    });
    return { findings, visitedPrincipals };
  }

  it.each([
    {
      members: ["111111111"],
      identityLinks: undefined,
      principals: ["111111111"],
      collisions: [],
    },
    {
      members: ["111111111", "tg:222222222"],
      identityLinks: undefined,
      principals: ["111111111", "222222222"],
      collisions: [telegramCollision],
    },
    {
      members: ["111111111", "tg:222222222"],
      identityLinks: { alice: ["telegram:111111111", "telegram:222222222"] },
      principals: ["111111111", "222222222"],
      collisions: [],
    },
  ])(
    "audits static members $members with identity links $identityLinks",
    async ({ members, identityLinks, principals, collisions }) => {
      const { findings, visitedPrincipals } = await auditAccessGroups({
        cfg: {
          accessGroups: { owners: { type: "message.senders", members: { telegram: members } } },
          session: { dmScope: "main", identityLinks },
        },
      });
      expect(visitedPrincipals).toStrictEqual(principals);
      expect(getFinding(findings, "channels.telegram.dm.locked")).toBeUndefined();
      expect(collisionFindings(findings)).toStrictEqual(collisions);
    },
  );

  it.each([
    {
      bucket: "telegram",
      policy: "allowlist",
      allowFrom: ["accessGroup:owners"],
      openInvalid: false,
    },
    { bucket: "*", policy: "allowlist", allowFrom: ["accessGroup:owners"], openInvalid: false },
    { bucket: "telegram", policy: "open", allowFrom: ["accessGroup:owners"], openInvalid: true },
    { bucket: "*", policy: "open", allowFrom: ["accessGroup:owners", "*"], openInvalid: false },
  ])(
    "audits a bare static wildcard in $bucket with policy $policy and allowFrom $allowFrom",
    async ({ bucket, policy, allowFrom, openInvalid }) => {
      const { findings, visitedPrincipals } = await auditAccessGroups({
        policy,
        allowFrom,
        cfg: {
          accessGroups: { owners: { type: "message.senders", members: { [bucket]: ["*"] } } },
        },
      });
      expect(visitedPrincipals).toStrictEqual([undefined]);
      expect(collisionFindings(findings)).toStrictEqual([telegramCollision]);
      expect(getFinding(findings, "channels.telegram.dm.locked")).toBeUndefined();
      expect(Boolean(getFinding(findings, "channels.telegram.dm.open_invalid"))).toBe(openInvalid);
    },
  );

  it.each([
    { entry: "111", principals: ["111"] },
    { entry: "tg:*", principals: [] },
  ])("requires a direct bare wildcard for open mode with $entry", async ({ entry, principals }) => {
    const { findings, visitedPrincipals } = await auditAccessGroups({
      policy: "open",
      allowFrom: ["accessGroup:owners", "tg:*"],
      cfg: {
        accessGroups: { owners: { type: "message.senders", members: { telegram: [entry] } } },
      },
    });
    expect(getFinding(findings, "channels.telegram.dm.open_invalid")?.severity).toBe("warn");
    expect(visitedPrincipals).toStrictEqual(principals);
    expect(collisionFindings(findings)).toStrictEqual([]);
  });

  it.each<Record<string, string[]>>([
    { telegram: ["@alice", "tg:*", "tg: 111", "-100123", "discord:123"] },
    { telegram: ["accessGroup:nested"] },
    { discord: ["discord:111", "discord:222"] },
  ])("locks Telegram DMs when the selected group only has members %j", async (members) => {
    const { findings, visitedPrincipals } = await auditAccessGroups({
      cfg: {
        accessGroups: {
          owners: { type: "message.senders", members },
          nested: { type: "message.senders", members: { telegram: ["111", "222"] } },
        },
      },
    });
    expect(visitedPrincipals).toStrictEqual([]);
    expect(getFinding(findings, "channels.telegram.dm.locked")?.severity).toBe("info");
    expect(collisionFindings(findings)).toStrictEqual([]);
  });

  it.each<Record<string, string[]>>([
    { telegram: ["111111111", "@alice"] },
    { telegram: ["111111111", "tg: 222"] },
    { "*": ["discord:123"], telegram: ["111111111"] },
  ])("admits only the numeric Telegram member from %j", async (members) => {
    const { findings, visitedPrincipals } = await auditAccessGroups({
      cfg: { accessGroups: { owners: { type: "message.senders", members } } },
    });
    expect(visitedPrincipals).toStrictEqual(["111111111"]);
    expect(getFinding(findings, "channels.telegram.dm.locked")).toBeUndefined();
    expect(collisionFindings(findings)).toStrictEqual([]);
  });

  it("reports missing group names and prototype keys as fail-closed", async () => {
    const { findings, visitedPrincipals } = await auditAccessGroups({
      allowFrom: ["missing", "toString", "constructor", "__proto__"].map(
        (name) => `accessGroup:${name}`,
      ),
      cfg: { accessGroups: { audience } },
    });
    expect(visitedPrincipals).toStrictEqual([]);
    expect(getFinding(findings, "channels.telegram.dm.access_group_missing")).toStrictEqual({
      checkId: "channels.telegram.dm.access_group_missing",
      severity: "warn",
      title: "Telegram DM allowlist references missing access group",
      detail:
        "channels.telegram.accounts.default.allowFrom references undefined access group(s) (accessGroup:missing, accessGroup:toString, accessGroup:constructor, accessGroup:__proto__); missing groups fail closed and grant no DM access.",
    });
    expect(getFinding(findings, "channels.telegram.dm.locked")?.severity).toBe("info");
    expect(collisionFindings(findings)).toStrictEqual([]);
  });

  it.each([
    {
      channel: "telegram" as const,
      severity: "warn",
      lockedSeverity: "info",
      title: "Telegram DM allowlist uses unsupported dynamic access group",
      detail:
        "channels.telegram.accounts.default.allowFrom references non-static access group(s) unsupported on telegram (accessGroup:audience (discord.channelAudience)); unsupported dynamic groups fail closed and grant no DM access.",
    },
    {
      channel: "discord" as const,
      severity: "info",
      lockedSeverity: undefined,
      title: "Discord DM allowlist uses dynamic access group",
      detail:
        "channels.discord.accounts.default.allowFrom references dynamic access group(s) (accessGroup:audience (discord.channelAudience)); static audit cannot enumerate dynamic group members or multi-user DM session collisions offline.",
    },
  ])(
    "reports dynamic groups on $channel with severity $severity",
    async ({ channel, severity, lockedSeverity, title, detail }) => {
      const { findings, visitedPrincipals } = await auditAccessGroups({
        channel,
        allowFrom: ["accessGroup:audience"],
        cfg: { accessGroups: { audience } },
      });
      expect(visitedPrincipals).toStrictEqual([]);
      expect(getFinding(findings, `channels.${channel}.dm.access_group_dynamic`)).toStrictEqual({
        checkId: `channels.${channel}.dm.access_group_dynamic`,
        severity,
        title,
        detail,
      });
      expect(getFinding(findings, `channels.${channel}.dm.locked`)?.severity).toBe(lockedSeverity);
      expect(collisionFindings(findings)).toStrictEqual([]);
    },
  );

  it("filters malformed group syntax and non-string/number list entries", async () => {
    const allowFrom = ["accessGroup:", "accessGroup:   ", "tg:accessGroup:owners", "tg:"];
    Object.assign(allowFrom, { 4: null, 5: {}, 6: true, 7: ["111"] });
    const { findings, visitedPrincipals } = await auditAccessGroups({
      allowFrom,
      cfg: {
        accessGroups: {
          owners: { type: "message.senders", members: { telegram: ["111", "222"] } },
        },
      },
    });
    expect(visitedPrincipals).toStrictEqual([]);
    expect(getFinding(findings, "channels.telegram.dm.locked")?.severity).toBe("info");
    expect(findings.find(({ checkId }) => checkId.includes(".access_group_"))).toBeUndefined();
    expect(collisionFindings(findings)).toStrictEqual([]);
  });

  it("combines a static Telegram member with a pairing-store sender", async () => {
    readChannelAllowFromStoreMock.mockResolvedValueOnce(["222"]);
    const { findings, visitedPrincipals } = await auditAccessGroups({
      policy: "pairing",
      cfg: {
        accessGroups: { owners: { type: "message.senders", members: { telegram: ["111"] } } },
      },
    });
    expect(visitedPrincipals).toStrictEqual(["111", "222"]);
    expect(getFinding(findings, collisionId)?.detail).toMatch(
      /^Collision topology 1: 2 distinct admitted DM principals /,
    );
    expect(getFinding(findings, "channels.telegram.dm.locked")).toBeUndefined();
  });

  it.each(["accessGroup:owners", "tg:accessGroup:owners"])(
    "admits no Telegram principal from the pairing-store entry %j",
    async (entry) => {
      readChannelAllowFromStoreMock.mockResolvedValueOnce([entry]);
      const { findings, visitedPrincipals } = await auditAccessGroups({
        policy: "pairing",
        allowFrom: [],
        cfg: {
          accessGroups: {
            owners: { type: "message.senders", members: { telegram: ["111", "222"] } },
          },
        },
      });
      expect(visitedPrincipals).toStrictEqual([]);
      expect(getFinding(findings, "channels.telegram.dm.locked")?.severity).toBe("info");
      expect(findings.find(({ checkId }) => checkId.includes(".access_group_"))).toBeUndefined();
      expect(collisionFindings(findings)).toStrictEqual([]);
    },
  );

  it("keeps disabled DM access groups out of the audit findings", async () => {
    const { findings, visitedPrincipals } = await auditAccessGroups({
      policy: "disabled",
      allowFrom: ["accessGroup:missing", "accessGroup:audience"],
      cfg: { accessGroups: { audience } },
    });
    expect(visitedPrincipals).toStrictEqual([]);
    expect(getFinding(findings, "channels.telegram.dm.disabled")?.severity).toBe("info");
    expect(getFinding(findings, "channels.telegram.dm.locked")).toBeUndefined();
    expect(findings.find(({ checkId }) => checkId.includes(".access_group_"))).toBeUndefined();
    expect(collisionFindings(findings)).toStrictEqual([]);
  });
});

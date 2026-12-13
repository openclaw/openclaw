import { describe, expect, it } from "vitest";
import type { ChannelPlugin } from "../channels/plugins/types.public.js";
import type { OpenClawConfig } from "../config/config.js";
import type { DmScope } from "../config/types.base.js";
import { loadBundledPluginFacade } from "../test-utils/bundled-plugin-public-surface.js";
import { createChannelTestPluginBase } from "../test-utils/channel-plugins.js";
import { collectChannelSecurityFindingsCore } from "./audit-channel.js";
import { runSecurityAuditCore } from "./audit.js";
import type { SecurityAuditFinding } from "./audit.types.js";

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
  withEntryAuthentication = false,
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
            ...(withEntryAuthentication
              ? {
                  classifyEntryAuthentication: (raw: string) => {
                    const authentication = /^\d+$/.test(raw) ? "verified" : "mutable";
                    return ["*", "chat:*", "pk:"].includes(raw) ? undefined : authentication;
                  },
                  normalizeEntry: (raw: string) => {
                    const entry = raw.trim();
                    return entry === "*" ? "" : entry.replace(/^chat:/, "");
                  },
                }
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
        inspectAccount: (cfg, accountId) => ({
          accountId: accountId ?? "default",
          enabled: true,
          configured: true,
          ...(withEntryAuthentication ? { config: cfg.channels?.[id] } : {}),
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
  const owners = "accessGroup:owners";
  const ghost = "accessGroup:ghost";
  const audience = { type: "discord.channelAudience", guildId: "guild", channelId: "channel" };
  const id1 = "111";
  const id2 = "222";
  const senders = (members: Record<string, unknown[]>) => ({ type: "message.senders", members });

  it.each<{
    name: string;
    members?: unknown[];
    accessGroups?: unknown;
    allowFrom?: Array<string | number>;
    names?: boolean;
    classify?: boolean;
    open?: boolean;
    locked?: boolean;
    collisions?: number;
    inert?: boolean;
    preview?: boolean;
  }>([
    { name: "numeric members", members: [id1, id2], collisions: 1 },
    { name: "mutable members with matching off", members: ["alice", "bob"], locked: true },
    {
      name: "mutable members with name matching enabled",
      members: ["alice", "bob"],
      names: true,
      collisions: 1,
      preview: true,
    },
    { name: "direct mutable entries", allowFrom: ["alice", "bob"], collisions: 1, inert: true },
    { name: "prefixed wildcard", members: ["chat:*", id1] },
    { name: "bare wildcard", members: ["*"], collisions: 1 },
    { name: "literal wildcard and missing group", allowFrom: ["*", ghost], collisions: 1 },
    { name: "literal wildcard", allowFrom: ["*"], collisions: 1 },
    {
      name: "open DMs with a wildcard group and a missing or null group",
      members: ["*"],
      allowFrom: [owners, ghost],
      open: true,
      collisions: 1,
    },
    { name: "missing group", allowFrom: [ghost], locked: true },
    { name: "prototype key", members: [id1], allowFrom: ["accessGroup:toString"], locked: true },
    ...[id1, ghost].map((entry) => ({
      name: `dynamic group with ${entry}`,
      accessGroups: { aud: audience },
      allowFrom: ["accessGroup:aud", entry],
      collisions: 1,
    })),
    {
      name: "shared and channel members",
      accessGroups: { owners: senders({ "*": [id1], discord: [id2] }) },
      collisions: 1,
    },
    { name: "duplicate group and direct ID", members: [id1], allowFrom: [owners, id1] },
    { name: "other channel", accessGroups: { owners: senders({ telegram: [id1] }) }, locked: true },
    { name: "wildcard and missing", members: ["*"], allowFrom: [owners, ghost], collisions: 1 },
    { name: "unclassified Discord member", members: ["pk:"], locked: true },
    { name: "unclassified members", members: ["user-a", "user-b"], classify: false, collisions: 1 },
    {
      name: "wildcard padded with spaces",
      accessGroups: { team1: senders({ discord: [" * "] }) },
      allowFrom: ["accessGroup:team1", id1],
      collisions: 1,
    },
    { name: "normalized wildcard padded with a space", members: ["chat: *", id1], names: true },
    { name: "malformed member", members: [{ toString: 1 }] },
    {
      name: "array of groups",
      accessGroups: [senders({ discord: [id2] })],
      allowFrom: ["accessGroup:0", id1],
      collisions: 1,
    },
    { name: "null groups", accessGroups: null, locked: true },
    { name: "number in a member list", members: [111, id2], collisions: 1 },
  ])("audits $name", async (scenario) => {
    const { members, allowFrom = [owners], names = false, classify = true, open } = scenario;
    const { accessGroups = members && { owners: senders({ discord: members }) } } = scenario;
    const cfg: OpenClawConfig = {
      channels: { discord: { dangerouslyAllowNameMatching: names } },
      session: { dmScope: "main" },
    };
    Object.assign(cfg, accessGroups === undefined ? {} : { accessGroups });
    const plugin = createDmPlugin(
      { default: { policy: open ? "open" : "allowlist", allowFrom } },
      undefined,
      "discord",
      classify,
    );
    const findings = await collectChannelSecurityFindingsCore({ cfg, plugins: [plugin] });
    const prefix = "channels.discord";
    expect(getFinding(findings, `${prefix}.dm.locked`)?.severity).toBe(
      scenario.locked ? "info" : undefined,
    );
    expect(collisionFindings(findings)).toHaveLength(scenario.collisions ?? 0);
    if (open) {
      const checkId = `${prefix}.dm.open_invalid`;
      expect(getFinding(findings, checkId)).toBeUndefined();
      Object.assign(cfg, { accessGroups: { ...cfg.accessGroups, ghost: null } });
      const fallback = await collectChannelSecurityFindingsCore({ cfg, plugins: [plugin] });
      expect(getFinding(fallback, checkId)?.severity).toBe("warn");
    }
    if (scenario.preview) {
      expect(
        getFinding(findings, `${prefix}.allowFrom.dangerous_name_matching_enabled`)?.detail,
      ).toContain("0 of 1");
    }
    if (scenario.inert) {
      expect(getFinding(findings, `${prefix}.allowFrom.mutable_entries_inert`)?.detail).toContain(
        "2 of 2",
      );
    }
  });
});

describe("security audit Telegram DM access groups", () => {
  it.each([
    { name: "non-numeric members", members: ["alice", "@bob", "-100123"], locked: "info" },
    { name: "mixed members", members: ["111", "tg:alice"], locked: undefined },
    { name: "blank members", members: [" ", "\t"], locked: undefined },
  ])("audits $name", async ({ members, locked }) => {
    const { telegramPlugin } = await loadBundledPluginFacade<{ telegramPlugin: ChannelPlugin }>({
      pluginId: "telegram",
      artifactBasename: "api.js",
    });
    const findings = await collectChannelSecurityFindingsCore({
      cfg: {
        session: { dmScope: "main" },
        accessGroups: { owners: { type: "message.senders", members: { telegram: members } } },
        channels: {
          telegram: {
            enabled: true,
            botToken: "123456:TEST-TOKEN",
            dmPolicy: "allowlist",
            allowFrom: ["accessGroup:owners"],
          },
        },
      },
      plugins: [telegramPlugin],
    });
    expect(getFinding(findings, "channels.telegram.dm.locked")?.severity).toBe(locked);
    expect(collisionFindings(findings)).toHaveLength(0);
  });
});

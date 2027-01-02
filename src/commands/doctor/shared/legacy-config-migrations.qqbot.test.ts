import { mkdirSync, writeFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { pickSandboxToolPolicy } from "../../../agents/sandbox-tool-policy.js";
import type { SandboxToolPolicy } from "../../../agents/sandbox/types.js";
import { createToolPolicyMatcher } from "../../../agents/tool-policy-match.js";
import { findLegacyConfigIssues } from "../../../config/legacy.js";
import { getRecord } from "../../../config/legacy.shared.js";
import { widenOfficialExternalChannelSecretSchema } from "../../../config/official-external-channel-secret-schema.js";
import { ToolPolicySchema } from "../../../config/zod-schema.agent-runtime.js";
import { addChannelAllowFromStoreEntry } from "../../../pairing/pairing-store.js";
import { validateJsonSchemaValue } from "../../../plugins/schema-validator.js";
import { withOpenClawTestState } from "../../../test-utils/openclaw-test-state.js";
import { LEGACY_CONFIG_MIGRATIONS_QQBOT } from "./legacy-config-migrations.qqbot.js";
import { maybeRepairOpenPolicyAllowFrom } from "./open-policy-allowfrom.js";

const locked = ["openclaw:approval-disabled"];
const groupsOff = { groupPolicy: "disabled" };
const installed = vi.hoisted(() => ({ load: (): Record<string, unknown> => ({}) }));
vi.mock("../../../plugins/installed-plugin-index-record-reader.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  loadInstalledPluginIndexInstallRecordsSync: () => installed.load(),
}));

afterEach(() => {
  vi.unstubAllEnvs();
  installed.load = () => ({});
});

function migrate(raw: Record<string, unknown>) {
  const config = structuredClone(raw);
  const changes: string[] = [];
  for (const migration of LEGACY_CONFIG_MIGRATIONS_QQBOT) {
    migration.apply(config, changes);
  }
  return { config, changes, qqbot: getRecord(getRecord(config.channels)?.qqbot) };
}

function migrateChannel(qqbot: Record<string, unknown>) {
  return migrate({ channels: { qqbot } });
}

describe("Tencent QQBot 2.0 config migrations", () => {
  it("keeps environment credentials private and approvals locked through later repairs", () => {
    vi.stubEnv("QQBOT_APP_ID", "environment-app");
    vi.stubEnv("QQBOT_CLIENT_SECRET", "placeholder");
    const { config, qqbot } = migrate({});
    expect(qqbot).toEqual({ enabled: true, dmPolicy: "open", allowFrom: locked });
    expect(JSON.stringify(config)).not.toContain("placeholder");
    const repaired = maybeRepairOpenPolicyAllowFrom(config);
    expect(repaired).toEqual({ config, changes: [] });
    const schema = widenOfficialExternalChannelSecretSchema({
      channelId: "qqbot",
      schema: { type: "object", additionalProperties: true },
    });
    expect(
      validateJsonSchemaValue({
        cacheKey: "qqbot-doctor-order-regression",
        schema: schema ?? {},
        value: qqbot,
      }).ok,
    ).toBe(true);
  });

  const onlyM1 = { groupSenderAllowFrom: ["M1"] };
  it.each([
    [{}, { groupPolicy: "open" }],
    [{ allowFrom: [] }, { groupPolicy: "open" }],
    [{ allowFrom: ["*"] }, { groupPolicy: "open" }],
    [{ allowFrom: ["M1", "*"] }, { groupPolicy: "open" }],
    [{ groupPolicy: "allowlist", allowFrom: ["*"] }, { groupPolicy: "open" }],
    [{ allowFrom: ["qqbot:m1"] }, onlyM1],
    [{ allowFrom: ["M1", ...locked] }, onlyM1],
    [{ groupPolicy: "allowlist", allowFrom: ["M1"] }, onlyM1],
    [{ allowFrom: ["*"], groupAllowFrom: ["M1"] }, onlyM1],
    [{ groupPolicy: "allowlist", allowFrom: ["M2"], groupAllowFrom: ["M1"] }, onlyM1],
    [{ allowFrom: locked }, { groupPolicy: "disabled" }],
    [{ dmPolicy: "open", allowFrom: locked }, {}],
    [{ groupPolicy: "allowlist" }, { groupPolicy: "disabled" }],
    [
      { groupPolicy: "allowlist", groupAllowFrom: ["*"] },
      { groupPolicy: "allowlist", groupAllowFrom: ["*"] },
    ],
    [{ groupPolicy: "open", allowFrom: ["M1"] }, { groupPolicy: "open" }],
    [{ groupPolicy: "disabled", allowFrom: ["M1"] }, { groupPolicy: "disabled" }],
  ])("keeps who can use the bot in groups: %j", (entry, expected) => {
    installed.load = () => ({ qqbot: {} });
    const { config, qqbot } = migrateChannel({ ...entry, accounts: { work: entry } });
    const work = getRecord(getRecord(qqbot?.accounts)?.work) ?? {};
    for (const { groupPolicy, groupAllowFrom, groupSenderAllowFrom } of [qqbot ?? {}, work]) {
      expect({ groupPolicy, groupAllowFrom, groupSenderAllowFrom }).toEqual(expected);
    }
    const again = migrate(config);
    expect(again.changes).toEqual([]);
    expect(again.config).toEqual(config);
  });

  it.each([
    [{ groupPolicy: "allowlist", execApprovals: {} }, "disabled"],
    [{ dmPolicy: "open", allowFrom: locked, execApprovals: {} }, undefined],
  ])("keeps command users out of the group settings: %j", (qqbot, groupPolicy) => {
    installed.load = () => ({ qqbot: {} });
    const raw = { commands: { allowFrom: { qqbot: ["M9"] } }, channels: { qqbot } };
    const first = migrate(raw).config;
    const entry = getRecord(getRecord(first.channels)?.qqbot);
    expect(entry?.groupPolicy).toBe(groupPolicy);
    expect(entry?.groupSenderAllowFrom).toBeUndefined();
    expect(migrate(first).config).toEqual(first);
  });

  it.each([
    [{}, undefined, false],
    [{}, "2026.12.23", false],
    [{}, "2026.7.35", true],
    [{ qqbot: {} }, "2026.12.23", true],
    [{ "openclaw-qqbot": { version: "2.0.5" } }, "2026.7.35", false],
    [{ qqbot: {}, "openclaw-qqbot": { version: "2.0.5" } }, "2026.12.23", false],
    [{ qqbot: {}, "openclaw-qqbot": { version: "2.0.5" } }, "2026.7.35", true],
    [{ "openclaw-qqbot": { resolvedName: "@openclaw/qqbot" } }, "2026.12.23", true],
  ])("knows if a group list names people: records %j, version %s", (records, version, people) => {
    installed.load = () => records;
    const groups = { groupPolicy: "allowlist", groupAllowFrom: ["ID1"] };
    const raw = { meta: { lastTouchedVersion: version }, channels: { qqbot: groups } };
    expect(migrate(raw).qqbot).toMatchObject(people ? { groupSenderAllowFrom: ["ID1"] } : groups);
    expect(
      findLegacyConfigIssues(raw).some((issue) => issue.message.includes("group access")),
    ).toBe(people);
  });

  it.each([
    [{ allowFrom: ["M1"] }, {}, true],
    [{ allowFrom: ["M1"], groupPolicy: "allowlist" }, {}, true],
    [{ allowFrom: ["M1"], groupSenderAllowFrom: ["M1"] }, {}, false],
    [{ ...groupsOff, allowFrom: ["M1"], accounts: { work: { allowFrom: ["M1"] } } }, {}, true],
    [{ allowFrom: ["M1"] }, { "openclaw-qqbot": {} }, false],
    [{ ...groupsOff, allowFrom: ["accessGroup:oncall"] }, { qqbot: {} }, true],
    [{ ...groupsOff, allowFrom: ["accessGroup:oncall"] }, { "openclaw-qqbot": {} }, true],
    [
      { allowFrom: ["M1"], groupPolicy: "allowlist" },
      { "openclaw-qqbot": { version: "2.0.3" } },
      true,
    ],
  ])("finds access to convert in %j with records %j", (qqbot, records, found) => {
    installed.load = () => records;
    expect(findLegacyConfigIssues({ channels: { qqbot } })).toHaveLength(found ? 1 : 0);
  });

  it.each([
    ["2.0.3", { groupPolicy: "allowlist" }, "open"],
    ["2.0.4", { groupPolicy: "allowlist", groupAllowFrom: [] }, "open"],
    ["2.0.5", { groupPolicy: "allowlist" }, "allowlist"],
    ["2.0.3", { groupPolicy: "allowlist", groupAllowFrom: ["GROUP1"] }, "allowlist"],
    ["2.0.3", { groupPolicy: "disabled" }, "disabled"],
  ])("keeps the groups QQBot %s answers in: %j", (version, groups, expected) => {
    installed.load = () => ({ "openclaw-qqbot": { version } });
    const entry = { dmPolicy: "allowlist", ...groups };
    const { config, qqbot } = migrateChannel({ ...entry, accounts: { work: entry } });
    const converted = { ...entry, groupPolicy: expected, allowFrom: locked };
    expect(qqbot).toEqual({ ...converted, accounts: { work: converted } });
    expect(migrate(config).changes).toEqual([]);
  });

  it("keeps access groups that could use the bot in groups", () => {
    installed.load = () => ({ qqbot: {} });
    const { qqbot } = migrateChannel({ groupAllowFrom: ["accessGroup:oncall", "m1"] });
    expect(qqbot).toMatchObject({ groupSenderAllowFrom: ["accessGroup:oncall", "M1"] });
    expect(migrateChannel({ allowFrom: ["accessGroup:oncall"] }).qqbot).toEqual({
      allowFrom: locked,
      dmPolicy: "pairing",
      directSenderAllowFrom: ["accessGroup:oncall"],
      groupSenderAllowFrom: ["accessGroup:oncall"],
    });
  });

  const m9: string[] = ["M9"];
  const team = "accessGroup:oncall";
  const approvers = { execApprovals: { approvers: ["M9"] } };
  const chat = (allowFrom: string[], ...people: string[]) => ({
    allowFrom,
    dmPolicy: "pairing",
    directSenderAllowFrom: people,
  });
  it.each<[Record<string, unknown>, string[] | undefined, Record<string, unknown>]>([
    [{ allowFrom: [team] }, undefined, chat(locked, team)],
    [{ allowFrom: ["M9", team] }, m9, chat(m9, team)],
    [{ allowFrom: ["M9", "qqbot:m1"] }, m9, chat(m9, "M1")],
    [{ allowFrom: ["M1"] }, ["*"], chat(locked, "M1")],
    [{ allowFrom: ["M9", "M1"], ...approvers }, undefined, chat(m9, "M1")],
    [{ allowFrom: ["M9", "M1"], ...approvers }, ["*"], chat(m9, "M1")],
    [{ allowFrom: ["M9"], ...approvers }, ["*"], { allowFrom: m9, directSenderAllowFrom: [] }],
    [{ allowFrom: ["M1", "*"] }, m9, { allowFrom: m9, dmPolicy: "open" }],
    [{ allowFrom: ["M1"], dmPolicy: "disabled" }, m9, { allowFrom: locked, dmPolicy: "disabled" }],
    [{ allowFrom: ["M9"] }, m9, { allowFrom: m9 }],
  ])("keeps who can message the bot directly: %j, commands %j", (access, commands, expected) => {
    installed.load = () => ({ qqbot: {} });
    const entry = { ...groupsOff, ...access };
    const { config, qqbot, changes } = migrate({
      ...(commands ? { commands: { allowFrom: { qqbot: commands } } } : {}),
      channels: { qqbot: { ...entry, accounts: { work: entry } } },
    });
    const converted = { ...groupsOff, ...expected };
    expect(qqbot).toEqual({ ...converted, accounts: { work: converted } });
    expect(changes.filter((line) => line.includes("gets a pairing code"))).toHaveLength(
      expected.dmPolicy === "pairing" ? 2 : 0,
    );
    expect(findLegacyConfigIssues(config)).toEqual([]);
    expect(migrate(config)).toMatchObject({ changes: [], config });
  });

  it("leaves group access alone once QQBot 2 is installed", () => {
    installed.load = () => ({ "openclaw-qqbot": {} });
    const { changes } = migrateChannel({ dmPolicy: "allowlist", allowFrom: ["M1"] });
    expect(changes).toEqual([]);
    expect(migrateChannel({ allowFrom: ["M9", team] }).qqbot).toEqual(chat(m9, team));
  });

  it("allocates distinct file SecretRefs for root and colliding account aliases", () => {
    const secrets = [
      ["clientSecret", "qqbot-client-secret", "root"],
      ["accounts.ops.clientSecret", "qqbot-ops-client-secret", "ops"],
      ["accounts.Ops.clientSecret", "qqbot-ops-client-secret-2", "other"],
    ] as const;
    const { config, qqbot } = migrateChannel({
      clientSecretFile: "/run/secrets/root",
      accounts: {
        ops: { clientSecretFile: "/run/secrets/ops" },
        Ops: { clientSecretFile: "/run/secrets/other" },
      },
    });
    for (const [key, provider] of secrets) {
      expect(qqbot).toHaveProperty(key, { source: "file", provider, id: "value" });
    }
    const providers = Object.fromEntries(
      secrets.map(([, provider, name]) => [
        provider,
        { source: "file", path: `/run/secrets/${name}`, mode: "singleValue" },
      ]),
    );
    expect(config).toHaveProperty("secrets.providers", providers);
    expect(JSON.stringify(config)).not.toContain("clientSecretFile");
  });

  it.each([
    [{ agentFilter: ["ops", "main"] }, "agents: ops, main"],
    [{ sessionFilter: ["qqbot:group"] }, "sessions: qqbot:group"],
    [{ agentFilter: ["ops"], sessionFilter: ["group"] }, "agents: ops; sessions: group"],
  ])("explains why approvals limited by %j are off", (filters, limits) => {
    const reason = `Approvals for channels.qqbot were limited to ${limits}. QQBot 2.0 can't keep that limit, so they're off. Anyone you add can approve for all agents and sessions. `;
    const execApprovals = { approvers: ["M9"], ...filters };
    for (const allowFrom of [["M9"], [], "M9"]) {
      const { changes, qqbot } = migrateChannel({ allowFrom, execApprovals });
      expect(qqbot?.allowFrom).toEqual(locked);
      expect(changes.filter((change) => change.startsWith(reason))).toHaveLength(1);
      const off = migrateChannel({
        allowFrom,
        execApprovals: { ...execApprovals, enabled: false },
      });
      expect(off.changes.join("\n")).not.toContain("were limited to");
    }
  });

  it("keeps approvals off when a limit can't be read", () => {
    const agentFilter = [{ toString: "ops" }];
    const { qqbot } = migrateChannel({
      allowFrom: ["M9"],
      execApprovals: { approvers: ["M9"], agentFilter },
    });
    expect(qqbot?.allowFrom).toEqual(locked);
  });

  it("intersects normalized approvers with each account's chat access", () => {
    const { config, qqbot } = migrateChannel({
      allowFrom: ["chat-admin", "qqbot:shared-admin"],
      execApprovals: { approvers: ["approval-admin", "QQBot:SHARED-ADMIN"] },
      accounts: {
        denied: { dmPolicy: "allowlist", allowFrom: [], execApprovals: { approvers: ["admin"] } },
        open: { allowFrom: ["*"], execApprovals: { approvers: ["admin"] } },
      },
    });
    expect(qqbot).toMatchObject({
      allowFrom: ["SHARED-ADMIN"],
      accounts: {
        denied: { dmPolicy: "allowlist", allowFrom: locked },
        open: { dmPolicy: "open", allowFrom: ["ADMIN"] },
      },
    });
    expect(JSON.stringify(config)).not.toContain("execApprovals");
  });

  it("locks unrepresentable approvals while preserving a representable account fallback", () => {
    const { config, qqbot } = migrateChannel({
      allowFrom: ["*"],
      execApprovals: { enabled: false, approvers: ["admin"] },
      accounts: {
        filtered: { execApprovals: { approvers: ["admin"], agentFilter: ["ops"] } },
        fallback: { allowFrom: ["admin"], execApprovals: { enabled: "auto" } },
      },
    });
    expect(qqbot).toMatchObject({
      allowFrom: locked,
      dmPolicy: "open",
      accounts: {
        filtered: { allowFrom: locked, dmPolicy: "open" },
        fallback: { allowFrom: ["ADMIN"] },
      },
    });
    expect(JSON.stringify(config)).not.toContain("execApprovals");
  });

  it("reconciles command operators with each account without promoting chat-only users", () => {
    const channel = {
      allowFrom: ["operator", "chat-only"],
      accounts: { denied: { dmPolicy: "allowlist", allowFrom: ["chat-only"] } },
    };
    const raw = {
      commands: { allowFrom: { qqbot: ["operator"] } },
      channels: { qqbot: channel },
    };
    const operatorRule = LEGACY_CONFIG_MIGRATIONS_QQBOT[0]?.legacyRules?.find((rule) =>
      rule.message.includes("commands.allowFrom approval operators"),
    );
    expect(operatorRule?.match?.(raw.channels.qqbot, raw)).toBe(true);
    const { config, qqbot } = migrate(raw);
    expect(qqbot).toMatchObject({
      ...chat(["OPERATOR"], "CHAT-ONLY"),
      accounts: { denied: chat(locked, "CHAT-ONLY") },
    });
    expect(operatorRule?.match?.(qqbot, config)).toBe(false);
    expect(migrate(config).changes).toEqual([]);
  });

  const operatorsM9 = { allowFrom: { qqbot: ["M9"] } };
  const needsReconcile = (raw: { channels: { qqbot: unknown } }) =>
    LEGACY_CONFIG_MIGRATIONS_QQBOT[0]?.legacyRules
      ?.find((rule) => rule.message.includes("commands.allowFrom approval operators"))
      ?.match?.(raw.channels.qqbot, raw);

  it.each<[string, () => Record<string, unknown>, "kept" | "listed"]>([
    ["only the Tencent plugin", () => ({ "openclaw-qqbot": {} }), "kept"],
    ["only the previous plugin", () => ({ qqbot: {} }), "listed"],
    ["both plugins", () => ({ qqbot: {}, "openclaw-qqbot": {} }), "listed"],
    [
      "the previous plugin under the new ID",
      () => ({ "openclaw-qqbot": { spec: "@openclaw/qqbot@1.9.0" } }),
      "listed",
    ],
    ["no plugin", () => ({}), "listed"],
    [
      "unreadable records",
      () => {
        throw new Error("unreadable");
      },
      "listed",
    ],
  ])("handles people the owner added later with %s: %s", (_name, load, result) => {
    installed.load = load;
    const raw = {
      commands: operatorsM9,
      channels: {
        qqbot: {
          ...groupsOff,
          allowFrom: ["M9", "M1", "M3"],
          accounts: { work: { ...groupsOff, allowFrom: ["M1"] } },
        },
      },
    };
    expect(needsReconcile(raw)).toBe(result !== "kept");
    const { config, qqbot } = migrate(raw);
    expect(qqbot).toEqual(
      result === "kept"
        ? raw.channels.qqbot
        : {
            ...groupsOff,
            ...chat(m9, "M1", "M3"),
            accounts: { work: { ...groupsOff, ...chat(locked, "M1") } },
          },
    );
    const second = migrate(config);
    expect(second.changes).toEqual([]);
    expect(second.config).toEqual(config);
  });

  it("ignores a leftover record of the previous plugin in recent settings", () => {
    installed.load = () => ({ qqbot: {}, "openclaw-qqbot": { version: "2.0.3" } });
    const { config, qqbot } = migrate({
      meta: { lastTouchedVersion: "2026.12.23" },
      commands: operatorsM9,
      channels: { qqbot: { allowFrom: ["M9", "M1"], groupPolicy: "allowlist" } },
    });
    expect(qqbot).toEqual({ allowFrom: ["M9", "M1"], groupPolicy: "open" });
    expect(migrate(config).changes).toEqual([]);
  });

  it("leaves group access alone in recent settings without install records", () => {
    const raw = {
      meta: { lastTouchedVersion: "2026.12.23" },
      channels: { qqbot: { allowFrom: ["M1"] } },
    };
    expect(findLegacyConfigIssues(raw)).toEqual([]);
    expect(migrate(raw).config).toEqual(raw);
  });

  it.each([{ qqbot: {} }, { "openclaw-qqbot": {} }])(
    "limits converted approvers to command operators in one pass with %j",
    (records) => {
      installed.load = () => records;
      const { config, qqbot } = migrate({
        commands: operatorsM9,
        channels: {
          qqbot: {
            ...groupsOff,
            allowFrom: ["M1", "M9"],
            execApprovals: { approvers: ["M1", "M9"] },
            accounts: {
              work: { ...groupsOff, allowFrom: ["M1"], execApprovals: { approvers: ["M1"] } },
            },
          },
        },
      });
      expect(qqbot).toEqual({
        ...groupsOff,
        ...chat(m9, "M1"),
        accounts: { work: { ...groupsOff, ...chat(locked, "M1") } },
      });
      expect(migrate(config).changes).toEqual([]);
    },
  );

  it.each<[string, Record<string, unknown>]>([
    ["accounts.default", { accounts: { default: { allowFrom: ["M9", "M1"] } } }],
    ["defaultAccount", { defaultAccount: "default" }],
    ["a prefixed ID", { allowFrom: ["M9", "qqbot:M1"] }],
    ["a lowercase ID", { allowFrom: ["m9", "M1"] }],
    ["clientSecretFile", { clientSecretFile: "/run/secrets/qqbot" }],
    ["nativeTransport", { streaming: { nativeTransport: true } }],
    ["commandLevel", { groups: { "*": { commandLevel: "all" } } }],
    ["tools", { groups: { G1: { tools: { deny: ["*"] } } } }],
    ["toolsBySender", { groups: { G1: { toolsBySender: { M9: { deny: ["*"] } } } } }],
  ])("still limits an old config with %s after the Tencent plugin is installed", (_name, old) => {
    installed.load = () => ({ "openclaw-qqbot": {} });
    const { config, qqbot } = migrate({
      commands: operatorsM9,
      channels: { qqbot: { allowFrom: ["M9", "M1"], ...old } },
    });
    expect(qqbot).toMatchObject(chat(m9, "M1"));
    expect(migrate(config).changes).toEqual([]);
  });

  it.each<[string, Record<string, unknown>]>([
    ["execApprovals", { execApprovals: { approvers: ["M1", "M9"] } }],
    ["clientSecretFile", { clientSecretFile: "/run/secrets/work" }],
    ["tools", { groups: { G1: { tools: { deny: ["*"] } } } }],
  ])("keeps the owner's root list when only accounts.work still has %s", (_name, old) => {
    installed.load = () => ({ "openclaw-qqbot": {} });
    const { changes, config, qqbot } = migrate({
      commands: operatorsM9,
      channels: {
        qqbot: {
          allowFrom: ["M9", "M1"],
          accounts: { work: { allowFrom: ["M9", "M1"], ...old } },
        },
      },
    });
    expect(qqbot?.allowFrom).toEqual(["M9", "M1"]);
    expect(qqbot?.accounts).toMatchObject({ work: { allowFrom: ["M9"] } });
    expect(changes.filter((change) => change.includes("still message the bot"))).toEqual([
      expect.stringContaining("M1. They're now in channels.qqbot.accounts.work.directSender"),
    ]);
    const second = migrate(config);
    expect(second.changes).toEqual([]);
    expect(second.config).toEqual(config);
  });

  it.each<[string, Record<string, unknown>]>([
    ["defaultAccount selects it", { defaultAccount: "work" }],
    ["it takes over old root group tools", { groups: { G1: { tools: { deny: ["*"] } } } }],
  ])("limits accounts.work when %s", (_name, old) => {
    installed.load = () => ({ "openclaw-qqbot": {} });
    const { config, qqbot } = migrate({
      commands: operatorsM9,
      channels: { qqbot: { ...old, accounts: { work: { allowFrom: ["M9", "M1"] } } } },
    });
    expect(qqbot?.accounts).toMatchObject({ work: { allowFrom: ["M9"] } });
    expect(migrate(config).changes).toEqual([]);
  });

  it.each([
    ["empty", " ", "file"],
    ["set", "synthetic", "setting"],
    ["an incomplete reference", { source: "env", provider: "", id: "QQ_SECRET" }, "setting"],
  ])("with clientSecret %s, keeps the login from the %s", (_name, clientSecret, kept) => {
    const file = (path: string) => ({ clientSecret, clientSecretFile: path });
    const { config, qqbot } = migrateChannel({
      ...file("/run/secrets/root"),
      accounts: { work: file("/run/secrets/work") },
    });
    const work = getRecord(getRecord(qqbot?.accounts)?.work);
    const provider = (name: string) => ({ source: "file", provider: name, id: "value" });
    expect([qqbot?.clientSecret, work?.clientSecret]).toEqual(
      kept === "setting"
        ? [clientSecret, clientSecret]
        : [provider("qqbot-client-secret"), provider("qqbot-work-client-secret")],
    );
    expect(JSON.stringify(config)).not.toContain("clientSecretFile");
  });

  it.each([{ clientSecret: "" }, {}])(
    "keeps the channel on for accounts.work when the root has %j and an empty secret file",
    (secret) => {
      const work = { appId: "3", clientSecret: "synthetic" };
      const { config, qqbot } = migrateChannel({
        enabled: true,
        ...secret,
        clientSecretFile: "",
        accounts: { work },
      });
      expect(qqbot).toMatchObject({ enabled: true, ...secret, accounts: { work } });
      expect(qqbot).not.toHaveProperty("clientSecretFile");
      expect(migrate(config).changes).toEqual([]);
    },
  );

  it("keeps the owner's accounts.work list when only the root still has an old field", () => {
    installed.load = () => ({ "openclaw-qqbot": {} });
    const { changes, config, qqbot } = migrate({
      commands: operatorsM9,
      channels: {
        qqbot: {
          allowFrom: ["M9", "M1", "M3"],
          clientSecretFile: "/run/secrets/qqbot",
          accounts: { work: { allowFrom: ["M9", "M1"] } },
        },
      },
    });
    expect(qqbot).toMatchObject(chat(m9, "M1", "M3"));
    expect(qqbot?.accounts).toEqual({ work: { allowFrom: ["M9", "M1"] } });
    expect(changes).toContainEqual(
      expect.stringContaining("M1, M3. They're now in channels.qqbot.directSenderAllowFrom"),
    );
    const second = migrate(config);
    expect(second.changes).toEqual([]);
    expect(second.config).toEqual(config);
  });

  it("names people dropped when accounts.default replaces the root list", () => {
    installed.load = () => ({ "openclaw-qqbot": {} });
    const { changes, config, qqbot } = migrateChannel({
      allowFrom: ["M9", "M5"],
      accounts: { default: { allowFrom: ["M9"] } },
    });
    expect(qqbot?.allowFrom).toEqual(["M9"]);
    expect(changes).toContainEqual(expect.stringContaining("channels.qqbot.allowFrom: M5. "));
    expect(migrate(config).changes).toEqual([]);
  });

  it("names people who keep only direct chat because they weren't approvers", () => {
    const { changes, qqbot } = migrateChannel({
      allowFrom: ["M9", "M1"],
      execApprovals: { approvers: ["M9"] },
    });
    expect(qqbot).toMatchObject(chat(m9, "M1"));
    expect(changes).toContainEqual(expect.stringContaining("message the bot directly: M1. "));
    expect(changes.join("\n")).not.toContain("Removed from");
  });

  it.each<[string, string | undefined, boolean, boolean]>([
    ["allowlist", "M2", false, false],
    ["allowlist", "M1", false, true],
    ["allowlist", undefined, false, true],
    ["allowlist", undefined, true, false],
    ["pairing", "M2", false, true],
  ])(
    "with %s and %s paired (old file: %s), moves people: %s",
    async (dmPolicy, paired, file, moves) => {
      await withOpenClawTestState({ label: "qqbot-paired" }, async (state) => {
        if (paired) {
          await addChannelAllowFromStoreEntry({ channel: "qqbot", entry: paired });
        }
        if (file) {
          mkdirSync(state.statePath("credentials"), { recursive: true });
          writeFileSync(state.statePath("credentials", "qqbot-default-allowFrom.json"), "{}");
        }
        const entry = { ...groupsOff, dmPolicy, allowFrom: ["M9", "M1"] };
        const { qqbot, changes } = migrate({
          commands: { allowFrom: { qqbot: ["M9"] } },
          channels: { qqbot: { ...entry, accounts: { work: entry } } },
        });
        const moved = { dmPolicy: "pairing", allowFrom: m9, directSenderAllowFrom: ["M1"] };
        const waiting = { ...groupsOff, ...moved, dmPolicy };
        expect(qqbot).toEqual({
          ...(moves ? { ...groupsOff, ...moved } : waiting),
          accounts: { work: file ? waiting : { ...groupsOff, ...moved } },
        });
        const stopped = changes.filter((line) => line.includes("any more: M1. "));
        expect(stopped.length > 0).toBe(!moves);
        expect(stopped.some((line) => line.includes("bot too: M2."))).toBe(!moves && !file);
        const again = migrate({
          commands: { allowFrom: { qqbot: ["M9"] } },
          channels: { qqbot: structuredClone(qqbot) },
        });
        expect(again.qqbot).toEqual(qqbot);
      });
    },
  );

  it.each<[string, Record<string, unknown>, boolean, string?]>([
    [
      "M1",
      { oncall: { type: "message.senders", members: { qqbot: ["M1"] } } },
      true,
      "accessGroup: oncall",
    ],
    ["M1", { oncall: { type: "message.senders", members: { qqbot: ["m1"] } } }, true],
    ["M1", { oncall: { type: "message.senders", members: { "*": ["M1"] } } }, true],
    ["M2", { oncall: { type: "message.senders", members: { qqbot: ["M1"] } } }, false],
    ["M1", { oncall: { type: "message.senders", members: { telegram: ["M1"] } } }, false],
    ["M1", { other: { type: "message.senders", members: { qqbot: ["M1"] } } }, false],
    ["M1", { oncall: { type: "discord.channelAudience", members: { qqbot: ["M1"] } } }, false],
  ])(
    "with %s paired and access groups %j, moves the group: %s",
    async (paired, groups, moves, entry = team) => {
      await withOpenClawTestState({ label: "qqbot-group-paired" }, async () => {
        await addChannelAllowFromStoreEntry({ channel: "qqbot", entry: paired });
        const { qqbot } = migrate({
          accessGroups: groups,
          commands: { allowFrom: { qqbot: ["M9"] } },
          channels: { qqbot: { ...groupsOff, dmPolicy: "allowlist", allowFrom: ["M9", entry] } },
        });
        expect(qqbot).toEqual({
          ...groupsOff,
          allowFrom: m9,
          dmPolicy: moves ? "pairing" : "allowlist",
          directSenderAllowFrom: [entry],
        });
      });
    },
  );

  it("doesn't let in people whose direct sender list had no effect", async () => {
    await withOpenClawTestState({ label: "qqbot-listed" }, async () => {
      const entry = { ...groupsOff, dmPolicy: "allowlist", directSenderAllowFrom: ["M2"] };
      const { qqbot, changes } = migrate({
        commands: { allowFrom: { qqbot: ["M9"] } },
        channels: { qqbot: { ...entry, allowFrom: ["M9", "M1"] } },
      });
      expect(qqbot).toEqual({ ...entry, allowFrom: m9, directSenderAllowFrom: ["M2", "M1"] });
      expect(changes.join("\n")).toContain("could then message the bot too: M2.");
    });
  });

  it("still separates an open list from approvals with the Tencent plugin installed", () => {
    installed.load = () => ({ "openclaw-qqbot": {} });
    const { qqbot } = migrate({
      commands: operatorsM9,
      channels: { qqbot: { allowFrom: ["*"] } },
    });
    expect(qqbot).toEqual({ dmPolicy: "open", allowFrom: ["M9"] });
  });

  it("flattens default-account overrides without opening an empty allowlist", () => {
    const { qqbot } = migrateChannel({
      dmPolicy: "open",
      allowFrom: [],
      defaultAccount: "default",
      accounts: { default: { appId: "default-app", dmPolicy: "allowlist" } },
    });
    expect(qqbot).toEqual({
      appId: "default-app",
      dmPolicy: "allowlist",
      allowFrom: locked,
      groupPolicy: "open",
    });
  });

  const closed = { dmPolicy: "allowlist", allowFrom: locked };
  const open = { dmPolicy: "open", allowFrom: locked };
  it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
    ["a number", { allowFrom: 42 }, closed],
    ["text", { allowFrom: "OWNER1" }, closed],
    ["an object", { allowFrom: { id: "OWNER1" } }, closed],
    ["only bad entries", { allowFrom: [{}, null, " "] }, closed],
    ["text with approvers", { allowFrom: "OWNER1", execApprovals: { approvers: ["A"] } }, closed],
    [
      "text with pairing and approvers",
      { dmPolicy: "pairing", allowFrom: "OWNER1", execApprovals: { approvers: ["A"] } },
      { dmPolicy: "pairing", allowFrom: locked },
    ],
    ["text with allowlist", { dmPolicy: "allowlist", allowFrom: "OWNER1" }, closed],
    ["text with open", { dmPolicy: "open", allowFrom: "OWNER1" }, open],
    [
      "text with disabled",
      { dmPolicy: "disabled", allowFrom: "OWNER1" },
      { dmPolicy: "disabled", allowFrom: locked },
    ],
    [
      "text with pairing",
      { dmPolicy: "pairing", allowFrom: "OWNER1" },
      { dmPolicy: "pairing", allowFrom: locked },
    ],
    ["a wildcard", { allowFrom: ["*"] }, open],
    ["an empty list", { allowFrom: [] }, open],
    ["null", { allowFrom: null }, open],
    ["a missing value", {}, open],
    ["one usable entry", { allowFrom: ["OWNER1", {}] }, { allowFrom: ["OWNER1", {}] }],
  ])("repairs direct-message access for %s", (_name, direct, access) => {
    const entry = { ...groupsOff, ...direct };
    const expected = { ...groupsOff, ...access };
    const root = migrateChannel(entry);
    expect(root.qqbot).toEqual(expected);
    expect(migrateChannel(root.qqbot ?? {}).changes).toEqual([]);

    const named = migrateChannel({
      ...groupsOff,
      allowFrom: ["OWNER1"],
      accounts: { second: entry },
    });
    expect(named.qqbot).toEqual({
      ...groupsOff,
      allowFrom: ["OWNER1"],
      accounts: { second: expected },
    });
  });

  it.each([
    [undefined, "allowlist", "Closed direct messages"],
    ["allowlist", "allowlist", "Closed direct messages"],
    ["disabled", "disabled", "Closed direct messages", ' and dmPolicy to "allowlist"'],
    ["pairing", "pairing", "Limited direct messages to paired users"],
  ])(
    "does not admit command operators through an unusable allowFrom (dmPolicy: %s)",
    (dmPolicy, expectedPolicy, summary, policyHint = "") => {
      const { config, qqbot, changes } = migrate({
        commands: { allowFrom: { qqbot: ["OPERATOR"] } },
        channels: {
          qqbot: { ...groupsOff, ...(dmPolicy ? { dmPolicy } : {}), allowFrom: "OWNER1" },
        },
      });
      expect(qqbot).toEqual({ ...groupsOff, dmPolicy: expectedPolicy, allowFrom: locked });
      expect(changes).toEqual([
        `${summary} and locked native approvals for channels.qqbot because channels.qqbot.allowFrom is not a usable list. To allow someone, set it to a list of their QQ OpenIDs${policyHint}; anyone listed can also approve actions and run admin commands.`,
      ]);
      expect(migrate(config).changes).toEqual([]);
    },
  );

  it.each([
    [["qqbot: *"], { dmPolicy: "open", allowFrom: locked, groupPolicy: "open" }],
    [["M9", "qqbot: *"], { dmPolicy: "open", allowFrom: ["M9"], groupPolicy: "open" }],
    [["qqbot:"], { dmPolicy: "allowlist", allowFrom: locked, groupSenderAllowFrom: [""] }],
    [["M9", "qqbot:"], { allowFrom: ["M9", ""], groupSenderAllowFrom: ["M9", ""] }],
    [["qqbot: M9"], { allowFrom: [" M9"], groupSenderAllowFrom: [" M9"] }],
  ])("keeps the same people for allowFrom %j after two runs", (allowFrom, expected) => {
    const { config, qqbot } = migrate(migrateChannel({ allowFrom }).config);
    expect(qqbot).toEqual(expected);
    expect(migrate(config).changes).toEqual([]);
  });

  it.each([
    [{ execApprovals: {} }, { allowFrom: { qqbot: [] } }],
    [{}, { allowFrom: { qqbot: [] } }],
    [{}, {}],
  ])(
    "keeps an account closed when its allowFrom has only a bare prefix: %j %j",
    (entry, commands) => {
      const work = { ...entry, allowFrom: ["qqbot:"], directSenderAllowFrom: ["M2"] };
      const { config, qqbot } = migrate({
        commands,
        channels: { qqbot: { appId: "1", accounts: { work } } },
      });
      expect(qqbot).toMatchObject({
        dmPolicy: "open",
        accounts: { work: { dmPolicy: "allowlist" } },
      });
      expect(migrate(config).qqbot).toMatchObject({
        accounts: { work: { dmPolicy: "allowlist", allowFrom: locked } },
      });
    },
  );

  it("selects the lowercase named default without closing wildcard DMs", () => {
    const { qqbot } = migrateChannel({
      defaultAccount: "Ops",
      accounts: {
        Ops: { ...groupsOff, appId: "uppercase-app", allowFrom: ["qqbot:upper"] },
        ops: {
          ...groupsOff,
          appId: "lowercase-app",
          dmPolicy: "allowlist",
          allowFrom: ["*", "QQBot:ops-user"],
        },
      },
    });
    expect(Object.keys(getRecord(qqbot?.accounts) ?? {})).toEqual(["ops", "Ops"]);
    expect(qqbot).not.toHaveProperty("defaultAccount");
    expect(qqbot).toHaveProperty("accounts", {
      ops: { ...groupsOff, appId: "lowercase-app", dmPolicy: "open", allowFrom: ["OPS-USER"] },
      Ops: { ...groupsOff, appId: "uppercase-app", allowFrom: ["UPPER"] },
    });
  });

  it.each([undefined, "work"])(
    "moves a main bot that is off to its own account with defaultAccount=%s",
    (defaultAccount) => {
      const work = { appId: "3", clientSecret: "synthetic", allowFrom: ["M9"] };
      const other = { ...work, appId: "4" };
      const { changes, config, qqbot } = migrateChannel({
        enabled: true,
        appId: "2",
        clientSecret: "synthetic",
        allowFrom: ["M9"],
        ...(defaultAccount ? { defaultAccount } : {}),
        accounts: { default: { enabled: false, name: "Main" }, "main-bot": other, work },
      });
      expect(qqbot).toMatchObject({ enabled: true, accounts: { work, "main-bot": other } });
      expect(qqbot).not.toHaveProperty("appId");
      expect(qqbot).not.toHaveProperty("clientSecret");
      expect(getRecord(qqbot?.accounts)?.["main-bot-2"]).toMatchObject({
        enabled: false,
        name: "Main",
        appId: "2",
        clientSecret: "synthetic",
        allowFrom: ["M9"],
      });
      expect(Object.keys(getRecord(qqbot?.accounts) ?? {})[0]).toBe(defaultAccount ?? "main-bot");
      expect(changes.join("\n")).toContain("which is off, to channels.qqbot.accounts.main-bot-2");
      expect(migrate(config).changes).toEqual([]);
    },
  );

  it("limits approvals for a main bot that is off to the command operators", () => {
    installed.load = () => ({ "openclaw-qqbot": {} });
    const { qqbot } = migrate({
      commands: { allowFrom: { qqbot: ["M9"] } },
      channels: {
        qqbot: {
          appId: "2",
          clientSecret: "synthetic",
          accounts: {
            default: { enabled: false, allowFrom: ["M9", "M1"] },
            work: { appId: "3", clientSecret: "synthetic", allowFrom: ["M9"] },
          },
        },
      },
    });
    expect(getRecord(qqbot?.accounts)?.["main-bot"]).toMatchObject({ allowFrom: ["M9"] });
  });

  it.each([
    [
      "an environment secret",
      { appId: "2" },
      { clientSecret: { source: "env", provider: "default", id: "QQBOT_CLIENT_SECRET" } },
    ],
    ["an unusable secret file", { clientSecretFile: "" }, {}],
  ])("moves a main bot that is off with %s", (_name, main, expected) => {
    const work = { appId: "3", clientSecret: "synthetic", allowFrom: ["M9"] };
    const { qqbot } = migrateChannel({
      enabled: true,
      accounts: { default: { ...main, enabled: false }, work },
    });
    expect(qqbot).toMatchObject({
      enabled: true,
      accounts: { "main-bot": { ...expected, enabled: false }, work },
    });
  });

  it.each([
    [["Main-Bot"], "main-bot-2"],
    [["main bot", "MAIN-BOT-2"], "main-bot-3"],
    [["work"], "main-bot"],
  ])("gives a moved main bot its own name next to %j", (names, expected) => {
    const named = Object.fromEntries(names.map((name) => [name, { ...groupsOff, appId: "3" }]));
    const { config, qqbot } = migrateChannel({
      appId: "2",
      clientSecret: "synthetic",
      accounts: { default: { enabled: false }, ...named },
    });
    expect(Object.keys(getRecord(qqbot?.accounts) ?? {})).toEqual([...names, expected]);
    expect(qqbot).toHaveProperty(["accounts", expected, "appId"], "2");
    expect(migrate(config).changes).toEqual([]);
  });

  it.each([
    ["stays off when only the main bot is on", false, true, { work: groupsOff }, false],
    ["is turned off with its only bot", true, false, {}, false],
    ["is on when its main bot is", undefined, true, { work: groupsOff }, true],
  ])("the channel %s", (_name, enabled, mainEnabled, accounts, expected) => {
    const { qqbot } = migrateChannel({
      ...(enabled === undefined ? {} : { enabled }),
      appId: "2",
      accounts: { default: { enabled: mainEnabled }, ...accounts },
    });
    expect(qqbot?.enabled).toBe(expected);
    expect(qqbot?.appId).toBe("2");
  });

  it("keeps every account when integer keys prevent putting the named default first", () => {
    const { changes, qqbot } = migrateChannel({
      defaultAccount: "ops",
      accounts: { "123": groupsOff, ops: groupsOff },
    });
    expect(qqbot).not.toHaveProperty("defaultAccount");
    expect(Object.keys(getRecord(qqbot?.accounts) ?? {})).toEqual(["123", "ops"]);
    expect(changes.join("\n")).toContain('now go through "123"');
  });

  it.each([
    ["work", 'now go through the main bot. To send one through "work"'],
    ["missing", "Removed invalid channels.qqbot.defaultAccount=missing"],
  ])("merges accounts.default when defaultAccount is %s", (defaultAccount, note) => {
    const work = { ...groupsOff, appId: "3", allowFrom: ["M9"] };
    const { changes, config, qqbot } = migrateChannel({
      ...groupsOff,
      appId: "2",
      allowFrom: ["M9"],
      defaultAccount,
      accounts: { default: { allowFrom: ["M1"], name: "Main" }, work },
    });
    expect(qqbot).toEqual({
      ...groupsOff,
      appId: "2",
      name: "Main",
      allowFrom: ["M1"],
      accounts: { work },
    });
    expect(changes.join("\n")).toContain(note);
    expect(migrate(config).changes).toEqual([]);
  });

  it("maps native streaming switches to their effective wire behavior", () => {
    const { qqbot } = migrateChannel({
      streaming: { mode: "off", c2cStreamApi: true },
      accounts: { staticOnly: { streaming: { mode: "partial", nativeTransport: false } } },
    });
    expect(qqbot?.streaming).toEqual({ mode: "partial" });
    expect(qqbot).toHaveProperty("accounts.staticOnly.streaming", { mode: "off" });
  });

  it("maps group tool policies without broadening existing restrictions", () => {
    const groups = [
      ["full", { tools: { allow: [] } }, "full"],
      ["wildcard", { tools: { allow: ["*"] } }, "full"],
      ["empty", { tools: {} }, "full"],
      ["emptyDeny", { tools: { deny: [] } }, "full"],
      ["restricted", { tools: { deny: ["write", "exec", "read"] } }, "none"],
      ["none", { tools: { deny: ["*"] } }, "none"],
      ["custom", { tools: { allow: ["read"] } }, "none"],
      ["sender", { toolsBySender: { admin: { allow: [] } } }, "none"],
      ["coexist", { toolPolicy: "full", tools: { deny: ["*"] } }, "none"],
    ] as const;
    const { qqbot } = migrateChannel({
      groups: Object.fromEntries(groups.map(([id, input]) => [id, input])),
    });
    expect(qqbot?.groups).toEqual(
      Object.fromEntries(groups.map(([id, , toolPolicy]) => [id, { toolPolicy }])),
    );
  });

  it.each<[string, Record<string, unknown>, string, boolean]>([
    ["text", { tools: "synthetic-value" }, "none", true],
    ["a number", { tools: 42 }, "none", true],
    ["false", { tools: false }, "none", true],
    ["a list", { tools: ["synthetic-value"] }, "none", true],
    ["deny as text", { tools: { deny: "synthetic-value" } }, "none", true],
    ["allow as text", { tools: { allow: "synthetic-value" } }, "none", true],
    ["alsoAllow as text", { tools: { alsoAllow: "synthetic-value" } }, "none", true],
    ["a usable alsoAllow", { tools: { alsoAllow: ["read"] } }, "full", false],
    ["a misspelled key", { tools: { denny: ["exec"] } }, "none", true],
    ["allow with alsoAllow", { tools: { allow: ["*"], alsoAllow: ["read"] } }, "none", true],
    ["deny as null", { tools: { allow: ["*"], deny: null } }, "none", true],
    ["a nested wildcard", { tools: { allow: [["*"]] } }, "none", true],
    ["a wildcard beside a number", { tools: { allow: ["*", 42] } }, "none", true],
    ["text over full", { toolPolicy: "full", tools: "synthetic-value" }, "none", true],
    ["an empty object", { tools: {} }, "full", false],
    ["null", { tools: null }, "full", false],
    ["empty lists", { tools: { allow: [], deny: [] } }, "full", false],
    [
      "an empty object under restricted",
      { toolPolicy: "restricted", tools: {} },
      "restricted",
      false,
    ],
  ])("migrates group tools given as %s", (_name, group, toolPolicy, blocked) => {
    const { config, changes, qqbot } = migrateChannel({ groups: { g1: group } });
    expect(qqbot?.groups).toEqual({ g1: { toolPolicy } });
    const notice = changes.filter((change) => change.includes("isn't a usable tool policy"));
    expect(notice).toHaveLength(blocked ? 1 : 0);
    expect(changes.join("\n")).not.toContain("synthetic-value");
    if (blocked) {
      expect(notice[0]).toContain("channels.qqbot.groups.g1.tools");
    }
    expect(migrate(config).changes).toEqual([]);
  });

  it.each<[string, Record<string, unknown>]>([
    ["the documented deny list", { tools: { deny: ["exec", "read", "write"] } }],
    ["one denied tool", { tools: { deny: ["exec"] } }],
    ["one allowed tool", { tools: { allow: ["read"] } }],
    ["everything denied", { tools: { deny: ["*"] } }],
    ["an additional tool", { tools: { alsoAllow: ["read"] } }],
    ["an empty policy", { tools: {} }],
    ["a wildcard", { tools: { allow: ["*"] } }],
    ["a deny list over restricted", { toolPolicy: "restricted", tools: { deny: ["exec"] } }],
    ["a deny list over none", { toolPolicy: "none", tools: { deny: ["exec"] } }],
  ])("allows no blocked tool after migrating %s", (_name, group) => {
    const pluginPolicies: Record<string, SandboxToolPolicy | undefined> = {
      full: undefined,
      restricted: { allow: [] },
      none: { allow: [], deny: ["*"] },
    };
    const before = createToolPolicyMatcher(
      pickSandboxToolPolicy(ToolPolicySchema.parse(group.tools)),
    );
    const { qqbot } = migrateChannel({ groups: { G1: group } });
    const toolPolicy = getRecord(getRecord(qqbot?.groups)?.G1)?.toolPolicy;
    expect(Object.keys(pluginPolicies)).toContain(toolPolicy);
    const after = createToolPolicyMatcher(pluginPolicies[String(toolPolicy)]);
    const tools = ["exec", "read", "write", "message", "web_search"];
    expect(tools.filter((tool) => after(tool) && !before(tool))).toEqual([]);
  });

  it("says that every tool is off when a deny list becomes none", () => {
    const { changes } = migrateChannel({ groups: { G1: { tools: { deny: ["exec"] } } } });
    expect(changes).toContain(
      'Tools are now off for messages in channels.qqbot.groups.G1, because Tencent QQBot 2.0 can\'t block single tools or senders. toolPolicy "full" allows all tools.',
    );
  });

  it.each([
    ["one denied tool", { tools: { deny: ["exec"] } }, true],
    ["everything denied", { tools: { deny: ["*"] } }, true],
    ["no limit", { tools: {} }, false],
  ])("says that the group's automations fail after migrating %s", (_name, group, fails) => {
    const { changes } = migrateChannel({
      groups: { G1: group, "*": structuredClone(group) },
    });
    for (const groupId of ["G1", "*"]) {
      const notices = changes.filter((change) =>
        change.startsWith(
          `Automations created in a group that uses channels.qqbot.groups.${groupId} fail`,
        ),
      );
      expect(notices).toHaveLength(fails ? 1 : 0);
      expect(notices.every((notice) => notice.includes("for that group only"))).toBe(true);
    }
  });

  it.each<[string, Record<string, unknown>, Record<string, unknown>, boolean, RegExp]>([
    [
      "adds the lowercase entry with only the tool policy",
      { G1: { tools: { deny: ["exec"] }, requireMention: false, name: "Room" } },
      {
        G1: { toolPolicy: "none", requireMention: false, name: "Room" },
        g1: { toolPolicy: "none" },
      },
      true,
      /Added channels\.qqbot\.groups\.g1\.toolPolicy=none to keep all tools off for channels\.qqbot\.groups\.G1/,
    ],
    [
      "keeps an existing lowercase policy and says that it decides",
      { G1: { tools: { deny: ["exec"] } }, g1: { toolPolicy: "full" } },
      { G1: { toolPolicy: "none" }, g1: { toolPolicy: "full" } },
      false,
      /groups\.g1 already exists and decides which tools channels\.qqbot\.groups\.G1 can use/,
    ],
    [
      "keeps an unreadable lowercase entry",
      { G1: { tools: { deny: ["exec"] } }, g1: "synthetic-value" },
      { G1: { toolPolicy: "none" }, g1: "synthetic-value" },
      false,
      /groups\.g1 already exists and decides/,
    ],
    [
      "keeps the lowercase entry's own converted limit",
      { G1: { tools: { deny: ["exec"] } }, g1: { tools: {} } },
      { G1: { toolPolicy: "none" }, g1: { toolPolicy: "full" } },
      false,
      /groups\.g1 already exists and decides/,
    ],
    [
      "fills a missing policy and keeps the lowercase entry's name",
      { G1: { tools: { deny: ["exec"] } }, g1: { name: "Room" } },
      { G1: { toolPolicy: "none" }, g1: { name: "Room", toolPolicy: "none" } },
      true,
      /Added channels\.qqbot\.groups\.g1\.toolPolicy=none/,
    ],
    [
      "reads the lowercase entry after converting it",
      { G1: { tools: { deny: ["exec"] } }, g1: { tools: { deny: ["exec"] } } },
      { G1: { toolPolicy: "none" }, g1: { toolPolicy: "none" } },
      true,
      /Moved channels\.qqbot\.groups\.g1\.tools/,
    ],
    [
      "doesn't loosen the default for a group without a limit",
      { "*": { toolPolicy: "none" }, G1: { tools: {} } },
      { "*": { toolPolicy: "none" }, G1: { toolPolicy: "full" } },
      false,
      /Moved channels\.qqbot\.groups\.G1\.tools/,
    ],
  ])("%s", (_name, groups, expected, saysOff, message) => {
    const { config, changes, qqbot } = migrateChannel({
      groups,
      accounts: { ops: { groups: structuredClone(groups) } },
    });
    expect(qqbot?.groups).toEqual(expected);
    expect(qqbot).toHaveProperty("accounts.ops.groups", expected);
    expect(changes.join("\n")).toMatch(message);
    expect(
      changes.some((change) =>
        change.startsWith("Tools are now off for messages in channels.qqbot.groups.G1,"),
      ),
    ).toBe(saysOff);
    expect(migrate(config).changes).toEqual([]);
  });

  const denyList = () => ({ tools: { deny: ["exec", "read", "write"] } });
  const allowAll = { tools: { allow: ["*"] } };
  it.each<[string, Record<string, unknown>, Record<string, unknown>, RegExp | undefined]>([
    [
      "a deny list",
      { "*": denyList(), G1: allowAll, G2: denyList() },
      {
        "*": { toolPolicy: "none" },
        G1: { toolPolicy: "full" },
        g1: { toolPolicy: "full" },
        G2: { toolPolicy: "none" },
        g2: { toolPolicy: "none" },
      },
      /Added channels\.qqbot\.groups\.g1\.toolPolicy=full to keep all tools on for channels\.qqbot\.groups\.G1/,
    ],
    [
      "sender limits",
      { "*": { toolsBySender: { M1: { deny: ["exec"] } } }, G1: allowAll },
      { "*": { toolPolicy: "none" }, G1: { toolPolicy: "full" }, g1: { toolPolicy: "full" } },
      /g1\.toolPolicy=full to keep all tools on for channels\.qqbot\.groups\.G1/,
    ],
    [
      "a deny list beside an existing lowercase entry",
      { G1: allowAll, g1: { name: "Room" }, "*": denyList() },
      { G1: { toolPolicy: "full" }, g1: { name: "Room" }, "*": { toolPolicy: "none" } },
      /groups\.g1 already exists and decides which tools channels\.qqbot\.groups\.G1 can use/,
    ],
    [
      "no tool settings",
      { "*": { requireMention: false }, G1: allowAll },
      { "*": { requireMention: false }, G1: { toolPolicy: "full" } },
      undefined,
    ],
    [
      "a deny list over a default that was already off",
      { "*": { toolPolicy: "none", ...denyList() }, G1: allowAll },
      { "*": { toolPolicy: "none" }, G1: { toolPolicy: "full" } },
      undefined,
    ],
  ])("handles an allowed group when the default has %s", (_name, groups, expected, message) => {
    const { config, changes, qqbot } = migrateChannel({ groups });
    expect(qqbot?.groups).toEqual(expected);
    if (message) {
      expect(changes.join("\n")).toMatch(message);
    } else {
      expect(changes.join("\n")).not.toContain("groups.g1");
    }
    expect(migrate(config).changes).toEqual([]);
  });

  const none = { toolPolicy: "none" };
  const full = { toolPolicy: "full" };
  it.each([
    ["a default rule", { "*": { requireMention: false, ...denyList() } }, { "*": none }],
    ["a rule for one group", { G1: denyList() }, { G1: none, g1: none }],
    [
      "a blocked default and an allowed group",
      { "*": denyList(), G1: allowAll },
      { "*": none, G1: full, g1: full },
    ],
    [
      "an allowed default and a blocked group",
      { "*": allowAll, G1: denyList() },
      { "*": full, G1: none, g1: none },
    ],
    [
      "one allowed sender",
      { "*": { toolsBySender: { M1: { allow: ["*"] }, "*": { deny: ["*"] } } } },
      { "*": none },
    ],
    ["an allow list", { "*": { tools: { allow: ["read"] } } }, { "*": none }],
    ["an unusable rule", { "*": { tools: "read" } }, { "*": none }],
    [
      "a group that's already off",
      { "*": denyList(), G1: { ...allowAll, ...none }, g2: none },
      { "*": none, G1: none, g1: none, g2: none },
    ],
    ["a group that's already on", { "*": denyList(), G1: full }, { "*": none, G1: {} }],
    [
      "a lowercase entry without a rule",
      { "*": denyList(), G1: allowAll, g1: { name: "Room" } },
      { "*": none, G1: full, g1: {} },
    ],
    [
      "an allowed group over a default that was already off",
      { "*": none, G1: allowAll },
      { "*": none, G1: full, g1: full },
    ],
    [
      "an empty sender list beside a rule",
      { "*": { toolsBySender: {} }, G1: denyList() },
      { "*": {}, G1: none, g1: none },
    ],
    ["only an empty sender list", { "*": { toolsBySender: {} } }, { "*": {} }],
    [
      "a blocked default and a group with an empty rule",
      { "*": denyList(), G1: { tools: {} } },
      { "*": none, G1: full, g1: full },
    ],
    [
      "a sender list that limits nobody beside a rule",
      { "*": { toolsBySender: { M1: { allow: ["*"] } } }, G1: denyList() },
      { "*": {}, G1: none, g1: none },
    ],
    [
      "only a sender list that limits nobody",
      { "*": { toolsBySender: { M1: { allow: ["*"] } } } },
      { "*": {} },
    ],
    ["only converted rules", { "*": none }, undefined],
    ["no tool rules", { "*": { requireMention: false } }, undefined],
  ])("keeps the root's group tools for named accounts with %s", (_name, groups, expected) => {
    const { config, changes, qqbot } = migrateChannel({
      enabled: false,
      groups,
      accounts: { ops: { appId: "2" }, work: { appId: "3", groups: null } },
    });
    const accounts = getRecord(qqbot?.accounts);
    expect(getRecord(accounts?.ops)?.groups).toEqual(expected);
    expect(getRecord(accounts?.work)?.groups).toEqual(expected ?? null);
    expect(changes.some((change) => change.includes("accounts.ops.groups"))).toBe(
      expected !== undefined,
    );
    expect(migrate(config).changes).toEqual([]);
  });

  it.each([
    ["no senders", { toolsBySender: {} }, {}],
    ["an unlimited sender", { toolsBySender: { M1: { allow: ["*"] } } }, {}],
    ["a rule", denyList(), none],
  ])("keeps %s after the retired plugin rewrites the root's groups", (_name, rule, expected) => {
    const { config, qqbot } = migrateChannel({
      groups: { "*": rule },
      accounts: { work: { appId: "2" } },
    });
    expect(qqbot?.groups).toEqual({ "*": none });
    Object.assign(qqbot ?? {}, { groups: { "*": { tools: { deny: ["*"] } } } });
    const again = migrate(config).qqbot;
    expect(again?.groups).toEqual({ "*": none });
    expect(again).toHaveProperty("accounts.work.groups", { "*": expected });
  });

  it("keeps an account's own groups and reads an empty list like before", () => {
    const groups = { "*": denyList() };
    const own = { G2: { requireMention: true } };
    const convert = (accounts: Record<string, unknown>) =>
      getRecord(migrateChannel({ groups, accounts }).qqbot?.accounts);

    const separate = convert({ ops: { groups: own }, work: { groups: {} } });
    expect(getRecord(separate?.ops)?.groups).toEqual(own);
    expect(getRecord(separate?.work)?.groups).toEqual({});
    const single = convert({ work: { groups: {} } });
    expect(getRecord(single?.work)?.groups).toEqual({ "*": none });
    const withDefault = convert({ default: {}, work: { groups: {} } });
    expect(getRecord(withDefault?.work)?.groups).toEqual({});
  });

  it("names an account whose groups can't take the root's tool rules", () => {
    const { config, changes, qqbot } = migrateChannel({
      groups: { "*": denyList() },
      accounts: { work: { groups: false } },
    });
    expect(getRecord(getRecord(qqbot?.accounts)?.work)?.groups).toBe(false);
    expect(changes).toContainEqual(
      expect.stringContaining("channels.qqbot.accounts.work.groups isn't a list of groups"),
    );
    expect(migrate(config).changes).toEqual([]);
  });

  it("doesn't combine a group with another account's default", () => {
    const { qqbot } = migrateChannel({
      groups: { G1: allowAll },
      accounts: { ops: { groups: { "*": denyList() } } },
    });
    expect(qqbot?.groups).toEqual({ G1: { toolPolicy: "full" } });
    expect(qqbot).toHaveProperty("accounts.ops.groups", { "*": { toolPolicy: "none" } });
  });

  it("leaves uppercase groups that were already converted alone", () => {
    const { changes, qqbot } = migrateChannel({ groups: { G1: { toolPolicy: "none" } } });
    expect(qqbot?.groups).toEqual({ G1: { toolPolicy: "none" } });
    expect(changes.join("\n")).not.toContain("groups.g1");
  });

  it("removes command levels and locks only accounts with restrictive group commands", () => {
    const { config, qqbot } = migrateChannel({
      groups: { public: { commandLevel: "all" }, sensitive: { commandLevel: "safety" } },
      accounts: {
        default: { groupPolicy: "open" },
        unrestricted: { groups: { "*": { commandLevel: "all" } } },
        strict: { groups: { "*": { commandLevel: "strict" } } },
      },
    });
    expect(qqbot).toMatchObject({
      groupPolicy: "disabled",
      groups: { public: {}, sensitive: {} },
      accounts: {
        unrestricted: { groups: { "*": {} } },
        strict: { groupPolicy: "disabled", groups: { "*": {} } },
      },
    });
    expect(qqbot).toHaveProperty("accounts.unrestricted.groupPolicy", "open");
    expect(JSON.stringify(config)).not.toContain("commandLevel");
  });

  it.each([
    ["allowFrom names people", { allowFrom: ["M9", "M1"] }, undefined, "open"],
    ["commands.allowFrom names people", { allowFrom: ["*"] }, { qqbot: ["M9"] }, "open"],
    ["commands.allowFrom allows everyone", { allowFrom: ["M9"] }, { qqbot: ["*"] }, "disabled"],
    ["commands.allowFrom is empty", { allowFrom: ["M9"] }, { qqbot: [] }, "disabled"],
    ["allowFrom allows everyone", { allowFrom: ["M9", "*"] }, undefined, "disabled"],
    ["allowFrom is empty", { allowFrom: [] }, undefined, "disabled"],
    ["allowFrom is missing", {}, undefined, "disabled"],
    ["allowFrom has an access group", { allowFrom: ["accessGroup:ops"] }, undefined, "disabled"],
  ])("with restricted group commands, when %s", (_name, entry, allowFrom, groupPolicy) => {
    const { config } = migrate({
      ...(allowFrom ? { commands: { allowFrom } } : {}),
      channels: {
        qqbot: {
          ...entry,
          groupPolicy: "open",
          groups: { G1: { commandLevel: "strict" }, G2: { requireMention: false } },
        },
      },
    });
    expect(config).toHaveProperty("channels.qqbot.groupPolicy", groupPolicy);
    expect(config).toHaveProperty("channels.qqbot.groups", {
      G1: {},
      G2: { requireMention: false },
    });
    expect(migrate(config).changes).toEqual([]);
  });

  it.each([
    ["commands.allowFrom has a spaced *", {}, { qqbot: ["M9", "qqbot: *"] }],
    ["allowFrom has a spaced *", { allowFrom: ["M9", "qqbot: *"] }, undefined],
    ["commands.allowFrom has only a bare prefix", {}, { qqbot: ["qqbot:"] }],
    ["allowFrom has only a bare prefix", { allowFrom: ["qqbot:"] }, undefined],
  ])("keeps restricted group commands locked when %s", (_name, entry, allowFrom) => {
    const { config, qqbot } = migrate({
      ...(allowFrom ? { commands: { allowFrom } } : {}),
      channels: {
        qqbot: { ...entry, groupPolicy: "open", groups: { G1: { commandLevel: "strict" } } },
      },
    });
    expect(qqbot?.groupPolicy).toBe("disabled");
    expect(migrate(config).qqbot?.groupPolicy).toBe("disabled");
  });

  it.each([
    ["is also in allowFrom", ["M9"], undefined, undefined],
    ["is not in allowFrom", ["M9", "M2"], undefined, "disabled"],
    ["is an access group", ["accessGroup:ops"], undefined, "disabled"],
    ["is not in commands.allowFrom", ["M9", "M2"], { qqbot: ["M9"] }, undefined],
  ])("with restricted group commands, when someone in the group list %s", (...row) => {
    const [, groupAllowFrom, allowFrom, groupPolicy] = row;
    installed.load = () => ({ qqbot: {} });
    const { config, qqbot } = migrate({
      ...(allowFrom ? { commands: { allowFrom } } : {}),
      channels: {
        qqbot: {
          allowFrom: ["M9", "M1"],
          groupPolicy: "allowlist",
          groupAllowFrom,
          groups: { G1: { commandLevel: "strict" } },
        },
      },
    });
    expect(qqbot?.groupSenderAllowFrom).toEqual(groupAllowFrom);
    expect(qqbot?.groupPolicy).toBe(groupPolicy);
    expect(migrate(config).changes).toEqual([]);
  });

  it.each([
    ["can be used by everyone", ["M9"], { allowFrom: ["*"] }, "disabled"],
    ["keeps the named people", ["M9"], { groupPolicy: "open" }, "open"],
    ["names people itself", ["*"], { allowFrom: ["M9"] }, "open"],
    ["lists someone else for groups", ["M9"], { groupSenderAllowFrom: ["M2"] }, "disabled"],
  ])("with restricted group commands, when accounts.default %s", (...row) => {
    const [, allowFrom, account, groupPolicy] = row;
    const { qqbot } = migrateChannel({
      allowFrom,
      groupPolicy: "open",
      groups: { "*": { commandLevel: "strict" } },
      accounts: { default: account },
    });
    expect(qqbot?.groupPolicy).toBe(groupPolicy);
  });
});

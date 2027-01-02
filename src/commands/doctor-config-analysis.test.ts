import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { resolveConfiguredModelFallbacks } from "../agents/model-selection-resolve.js";
import { retainLegacyDefaultAgentId } from "../config/legacy.default-agent-owner.js";
import {
  createConfigResolutionFacts,
  setConfigResolutionFacts,
} from "../config/resolution-facts.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { withEnv, withEnvAsync } from "../test-utils/env.js";
import {
  noteConfigAdvisories,
  noteDoctorHookConfigWarnings,
  stripUnknownConfigKeys,
} from "./doctor-config-analysis.js";

const { noteMock, resolveEnabledProviderPluginIdsMock, manifestPlugins, installed } = vi.hoisted(
  () => ({
    noteMock: vi.fn(),
    resolveEnabledProviderPluginIdsMock: vi.fn(),
    manifestPlugins: [] as unknown[],
    installed: { records: {} as Record<string, unknown> },
  }),
);

vi.mock("../../packages/terminal-core/src/note.js", () => ({ note: noteMock }));
// mock-isolation: Synthetic plugin activity keeps advisory coverage independent of installed providers.
vi.mock("../plugins/providers.js", () => ({
  resolveEnabledProviderPluginIds: resolveEnabledProviderPluginIdsMock,
}));
// mock-isolation: Unit tests do not discover installed plugins; load one manifest explicitly.
vi.mock("../plugins/manifest-contract-eligibility.js", () => ({
  loadManifestMetadataSnapshot: () => ({ manifestRegistry: { plugins: manifestPlugins } }),
}));
// mock-isolation: The installed QQBot version decides whether its tool policy is reported.
vi.mock("../plugins/installed-plugin-index-record-reader.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  loadInstalledPluginIndexInstallRecordsSync: () => installed.records,
}));
vi.mock("../plugins/installed-plugin-index-records.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  loadInstalledPluginIndexInstallRecordsSync: () => installed.records,
}));
beforeEach(() => {
  noteMock.mockClear();
  installed.records = { "openclaw-qqbot": { source: "npm", version: "2.0.5" } };
  resolveEnabledProviderPluginIdsMock.mockReset().mockReturnValue([]);
  manifestPlugins.length = 0;
});

function expectContains(message: unknown, fragments: string[]) {
  for (const fragment of fragments) {
    expect(message).toContain(fragment);
  }
}

async function collectWarnings(cfg: OpenClawConfig): Promise<string[]> {
  await noteConfigAdvisories(cfg, (_config, run) => run());
  return noteMock.mock.calls.map(([message]) => String(message));
}

async function collectImplicitFallbackClobberWarnings(cfg: unknown): Promise<string[]> {
  return (await collectWarnings(cfg as OpenClawConfig)).flatMap((body) => body.split(/\n(?=- )/));
}

describe("doctor config analysis helpers", () => {
  it.each(["missing", "pending"] as const)(
    "reports %s hook credentials with guidance without exposing or rewriting the token",
    (kind) => {
      const cfg: OpenClawConfig = {
        hooks: { enabled: true, token: "synthetic-private-hook-value" },
      };
      setConfigResolutionFacts(
        cfg,
        createConfigResolutionFacts(
          kind === "missing" ? [{ varName: "MISSING_HOOK_SECRET", configPath: "hooks.token" }] : [],
          kind === "pending" ? new Map([["hooks.token", "PENDING_HOOK_SECRET"]]) : new Map(),
        ),
      );
      noteDoctorHookConfigWarnings(cfg, "/virtual/.openclaw/openclaw.json");
      const message = String(noteMock.mock.calls[0]?.[0]);
      expectContains(message, [
        "hooks.token has an unresolved environment reference",
        "CLI and service environments may differ",
        "openclaw config set hooks.enabled false",
      ]);
      expect(message).not.toContain("synthetic-private-hook-value");
      expect(cfg.hooks?.token).toBe("synthetic-private-hook-value");
    },
  );

  it.each([true, false])("does not warn about literal hook tokens (enabled=%s)", (enabled) => {
    noteDoctorHookConfigWarnings(
      { hooks: { enabled, token: "synthetic-literal-hook-value" } },
      "/virtual/.openclaw/openclaw.json",
    );
    expect(noteMock).not.toHaveBeenCalled();
  });

  it("warns when hooks transformsDir points outside the hook transforms root", () => {
    const transformsDir = "/virtual/.openclaw/workspace/skills/linear-webhook";
    noteDoctorHookConfigWarnings(
      { hooks: { enabled: true, token: "hook-secret", transformsDir } },
      "/virtual/.openclaw/openclaw.json",
    );

    expect(noteMock).toHaveBeenCalledExactlyOnceWith(expect.any(String), "Doctor warnings");
    expectContains(noteMock.mock.calls[0]?.[0], [
      "hooks.transformsDir:",
      transformsDir,
      "/virtual/.openclaw/hooks/transforms",
      "move custom transforms there or remove hooks.transformsDir",
    ]);
  });

  it("requires a durable default designation despite retained migration provenance", async () => {
    const cfg = retainLegacyDefaultAgentId(
      {
        agents: { ownership: "explicit", entries: { ops: {}, research: {} } },
      } satisfies OpenClawConfig,
      "ops",
    );

    await collectWarnings(cfg);

    expect(noteMock).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("openclaw config set agents.defaults.systemAgent.agentId <id>"),
      "Agent ownership",
    );
  });

  it("classifies external OpenCode overrides only while their plugins are active", async () => {
    const provider = {
      baseUrl: "https://opencode.ai/zen/v1",
      api: "openai-completions" as const,
      models: [],
    };
    const cfg: OpenClawConfig = {
      models: { providers: { opencode: provider, "opencode-go": provider } },
    };

    await collectWarnings(cfg);
    expect(noteMock).not.toHaveBeenCalled();

    resolveEnabledProviderPluginIdsMock.mockReturnValue(["opencode", "opencode-go"]);
    await collectWarnings(cfg);
    expect(noteMock).toHaveBeenCalledWith(
      expect.stringMatching(
        /plugin-provided OpenCode Zen catalog[\s\S]*plugin-provided OpenCode Go catalog/u,
      ),
      "OpenCode",
    );
  });

  it.each([
    [
      { hooks: { mappings: [{ id: "example", unexpected: true }] } },
      { hooks: { mappings: [{ id: "example" }] } },
      "hooks.mappings[0].unexpected",
    ],
    [
      { agents: { defaults: { $include: "./agent-defaults.json5" } }, unexpected: true },
      { agents: { defaults: { $include: "./agent-defaults.json5" } } },
      "unexpected",
    ],
  ])("strips unknown keys but preserves include syntax in %j", (input, config, removed) => {
    expect(stripUnknownConfigKeys(input as never)).toEqual({ config, removed: [removed] });
  });

  it.each(["personal", "corporate"])(
    "removes the unreleased %s preset without expanding or erasing explicit policy",
    (preset) => {
      const security = { audit: { suppressions: [{ checkId: "example.check" }] } };
      const tools = { exec: { mode: "deny" as const }, fs: { workspaceOnly: true } };
      const input = { security: { ...security, preset }, tools };
      expect(stripUnknownConfigKeys(input)).toEqual({
        config: { security, tools },
        removed: ["security.preset"],
      });
    },
  );

  it("preserves heartbeat migration input while stripping unrelated unknown keys", () => {
    const config = {
      agents: {
        defaults: { heartbeat: { every: "30m", activeHours: { start: "09:00", end: "17:00" } } },
        entries: { ops: { heartbeat: { every: "1h", target: "telegram", to: "123" } } },
      },
      channels: { defaults: { heartbeatVisibility: { showAlerts: false } } },
      unexpected: true,
    };

    const result = stripUnknownConfigKeys(config);

    expect(result.removed).toEqual(["unexpected"]);
    expect(result.config).toEqual({
      agents: {
        defaults: { heartbeat: { every: "30m", activeHours: { start: "09:00", end: "17:00" } } },
        entries: { ops: { heartbeat: { every: "1h", target: "telegram", to: "123" } } },
      },
      channels: { defaults: { heartbeatVisibility: { showAlerts: false } } },
    });
  });

  it.each([undefined, "1"])(
    "cleans unowned keys during updates (post-core=%s), preserving deferred inputs",
    (postCore) => {
      withEnv(
        {
          OPENCLAW_UPDATE_IN_PROGRESS: "true",
          OPENCLAW_UPDATE_POST_CORE_CONVERGENCE: postCore,
        },
        () => {
          const input = { hooks: {}, deferred: { setting: true }, unexpected: true };
          const result = stripUnknownConfigKeys(input, [["deferred", "setting"]]);
          expect(result.config).toEqual({ hooks: {}, deferred: { setting: true } });
          expect(result.removed).toEqual(["unexpected"]);
          expect(input.unexpected).toBe(true);
        },
      );
    },
  );
});

describe("collectImplicitFallbackClobberWarnings", () => {
  const defaults = { primary: "openai/gpt-5.5", fallbacks: ["openai/gpt-5.4"] };
  const listConfig = (list: unknown, model: unknown = defaults) => ({
    agents: { defaults: { model }, list },
  });
  it("warns when a canonical agent model suppresses default fallbacks", async () => {
    const cfg: OpenClawConfig = {
      agents: {
        defaults: { model: defaults },
        entries: { ops: { model: { primary: "openai/gpt-5.3" } } },
      },
    };

    expect(resolveConfiguredModelFallbacks({ cfg, agentId: "ops" })).toEqual([]);
    const warnings = await collectImplicitFallbackClobberWarnings(cfg);
    expect(warnings).toHaveLength(1);
    expectContains(warnings[0], [
      "agents.entries.ops.model",
      "leaving the agent with no fallbacks",
      'add "fallbacks": [...]',
    ]);
  });

  it.each([
    [
      "defaults has no fallbacks",
      { primary: "openai/gpt-5.5" },
      [{ id: "ops", model: "openai/gpt-5.3" }],
    ],
    ["no per-agent model is configured", defaults, [{ id: "ops" }, { id: "researcher" }]],
    ["agents.list is malformed", defaults, { ops: { id: "ops", model: "openai/gpt-5.3" } }],
  ])("returns empty when %s", async (_name, model, list) => {
    expect(await collectImplicitFallbackClobberWarnings(listConfig(list, model))).toEqual([]);
  });

  it("warns for each offending agent independently", async () => {
    const warnings = await collectImplicitFallbackClobberWarnings(
      listConfig([
        { id: "ops", model: "openai/gpt-5.3" },
        { id: "researcher", model: { primary: "openai/gpt-5.4" } },
      ]),
    );
    expect(warnings).toStrictEqual([
      [
        '- agents.list[0].model (id=ops) is "openai/gpt-5.3", a bare string with no fallbacks. At runtime this clobbers agents.defaults.model.fallbacks (openai/gpt-5.4), leaving the agent with no fallbacks.',
        '  Fix: add "fallbacks": [...] to inherit or override, or "fallbacks": [] to explicitly disable.',
      ].join("\n"),
      [
        '- agents.list[1].model (id=researcher) is { primary: "openai/gpt-5.4" }, a object with no explicit "fallbacks" key. At runtime this clobbers agents.defaults.model.fallbacks (openai/gpt-5.4), leaving the agent with no fallbacks.',
        '  Fix: add "fallbacks": [...] to inherit or override, or "fallbacks": [] to explicitly disable.',
      ].join("\n"),
    ]);
  });
});

describe("deprecated configured models", () => {
  it("warns for configured deprecated models even without a reason or replacement", async () => {
    manifestPlugins.push({
      id: "fixture",
      origin: "bundled",
      modelCatalog: {
        providers: {
          fixture: {
            baseUrl: "https://models.example.com",
            models: [
              { id: "old", name: "Old model", status: "deprecated", replacedBy: "family/new" },
              { id: "legacy", name: "Legacy model", status: "deprecated" },
              { id: "unused", name: "Unused model", status: "deprecated" },
              { id: "family/new", name: "New model" },
            ],
          },
        },
      },
    });
    const model = { primary: "fixture/old", fallbacks: ["fixture/legacy", "fixture/family/new"] };
    const cfg: OpenClawConfig = { agents: { defaults: { model } } };
    const original = structuredClone(cfg);
    expect(await collectWarnings(cfg)).toEqual([
      [
        "- fixture/legacy (agents.defaults.model.fallbacks.0): This model is deprecated. Choose a replacement model.",
        "- fixture/old (agents.defaults.model.primary): This model is deprecated. Consider fixture/family/new.",
      ].join("\n"),
    ]);
    expect(cfg).toEqual(original);

    noteMock.mockClear();
    cfg.models = { providers: { fixture: { baseUrl: "https://proxy.example.com", models: [] } } };
    expect(await collectWarnings(cfg)).toEqual([]);
  });

  it("warns with the Google catalog reason and leaves configured refs unchanged", async () => {
    const manifest = JSON.parse(
      readFileSync(
        new URL("../../extensions/google/openclaw.plugin.json", import.meta.url),
        "utf8",
      ),
    );
    manifestPlugins.push({ ...manifest, origin: "bundled" });
    const cfg: OpenClawConfig = {
      agents: {
        defaults: {
          model: { primary: "google/gemini-2.5-pro", fallbacks: ["google/gemini-2.5-flash-lite"] },
        },
        entries: { ops: { model: { primary: "google/gemini-2.5-pro", fallbacks: [] } } },
      },
    };

    expect(await collectWarnings(cfg)).toEqual([
      "- google/gemini-2.5-pro (agents.defaults.model.primary, agents.entries.ops.model.primary): Google serves gemini-2.5-pro as gemini-3.8-flash from Dec 1, 2026, billed at that model's rate. Choose a replacement model.",
    ]);
    expect(cfg.agents?.defaults?.model).toEqual({
      primary: "google/gemini-2.5-pro",
      fallbacks: ["google/gemini-2.5-flash-lite"],
    });
  });
});

describe("origin warnings", () => {
  const server = (identity?: "shared" | "per-requester") => ({
    url: "https://mcp.example.com",
    auth: "oauth" as const,
    ...(identity ? { oauth: { identity } } : {}),
  });
  const mcp = { servers: { docs: server("per-requester") } };
  it.each<[string, OpenClawConfig, string[]]>([
    [
      "sandbox proxy origin",
      { gateway: { auth: { mode: "trusted-proxy" } } },
      ["mcp.apps.sandboxOrigin is not set", "sandbox listener"],
    ],
    [
      "sandbox proxy origin",
      {
        gateway: { auth: { mode: "trusted-proxy" } },
        mcp: { apps: { sandboxOrigin: "https://widgets.example.com" } },
      },
      [],
    ],
    [
      "MCP callback origin",
      { mcp },
      ["gateway.publicOrigin is not set", "senders can complete MCP sign-in"],
    ],
    ["MCP callback origin", { mcp, gateway: { publicOrigin: "https://gateway.example.com" } }, []],
    [
      "MCP callback origin",
      { mcp: { servers: { shared: server("shared"), implicit: server() } } },
      [],
    ],
    ["MCP callback origin", {}, []],
  ])("%s for %j", async (_name, cfg, fragments) => {
    const warnings = await collectWarnings(cfg);
    expect(warnings).toHaveLength(fragments.length ? 1 : 0);
    expectContains(warnings[0], fragments);
  });

  it.each([
    [{ work: { appId: "2" } }, 1],
    [{}, 0],
    [{ work: { appId: "2", enabled: false } }, 0],
  ])("names cron settings that send to QQ without a bot for %j", async (accounts, count) => {
    const to = "qqbot:c2c:M9";
    const warnings = await collectWarnings({
      channels: { qqbot: { appId: "1", accounts } },
      cron: {
        delivery: { to },
        failureAlert: { channel: "qqbot", to, accountId: "default" },
        agents: { main: { failureAlert: { channel: "qqbot", to } } },
      },
    });
    expect(warnings).toHaveLength(count);
    if (count > 0) {
      expectContains(warnings[0], [
        "naming a bot: cron.delivery, cron.agents.main.failureAlert.",
        "one of: default, work.",
      ]);
    }
  });

  it("names QQBot groups whose restricted policy leaves their tools available", async () => {
    const restricted = { toolPolicy: "restricted" };
    const none = { toolPolicy: "none" };
    const warnings = await collectWarnings({
      channels: {
        qqbot: {
          appId: "1",
          groups: { ABC1: restricted, abc2: none, ABC3: restricted, abc3: none, abc4: {} },
          accounts: {
            work: { appId: "2", groups: { "*": none, abc5: restricted, ABC6: restricted } },
            idle: { groups: { abc8: restricted } },
            off: { appId: "4", enabled: false, groups: { abc9: restricted } },
            default: { appId: "3", groups: { abc7: restricted } },
          },
        },
      },
    });

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(
      "plugin 2.0.5: channels.qqbot.groups.ABC1, channels.qqbot.accounts.work.groups.abc5.",
    );
  });

  it.each([
    [{ enabled: false }, {}, {}, undefined],
    [{}, { enabled: false }, {}, "channels.qqbot.accounts.work.groups.*"],
    [{}, {}, { enabled: false }, "channels.qqbot.groups.abc1"],
  ])("names only running QQBot accounts for %j, %j, %j", async (channel, main, work, path) => {
    const group = { toolPolicy: "restricted" };
    const accounts = { default: main, work: { appId: "2", groups: { "*": group }, ...work } };
    const qqbot = { appId: "1", groups: { abc1: group }, accounts, ...channel };
    const [warning] = await collectWarnings({ channels: { qqbot } });

    expect(warning?.match(/channels\.qqbot[^\s,]*(?=[.,]\s)/gu)?.join(",")).toBe(path);
    expect(warning?.includes("every group without") ?? false).toBe(path?.endsWith("*") ?? false);
  });

  it.each([
    ["1", {}, "channels.qqbot.groups.abc1"],
    [undefined, {}, undefined],
    [" ", {}, undefined],
    ["1", { enabled: false }, undefined],
  ])("reads the main QQBot app ID from QQBOT_APP_ID=%j with %j", async (appId, main, path) => {
    const groups = { abc1: { toolPolicy: "restricted" } };
    const clientSecret = { source: "env", provider: "default", id: "QQ_SECRET" };
    const qqbot = { clientSecret, groups, accounts: { work: { groups } }, ...main };
    const [warning] = await withEnvAsync({ QQBOT_APP_ID: appId }, () =>
      collectWarnings({ channels: { qqbot } }),
    );

    expect(warning?.match(/channels\.qqbot[^\s,]*(?=[.,]\s)/gu)?.join(",")).toBe(path);
  });

  it.each([
    [undefined, 0],
    [{ source: "npm", version: "2.0.6" }, 0],
    [{ source: "npm", resolvedVersion: "2.0.5" }, 1],
    [{ source: "npm", version: "2.0.1" }, 1],
    [{ source: "npm", version: "2.0.2" }, 1],
  ])("checks the QQBot version in install record %j", async (record, count) => {
    installed.records = record ? { "openclaw-qqbot": record } : {};
    const qqbot = { appId: "1", groups: { abc1: { toolPolicy: "restricted" } } };
    expect(await collectWarnings({ channels: { qqbot } })).toHaveLength(count);
  });

  it.each<[string, Record<string, unknown>, string | undefined]>([
    ["one other account", { work: { appId: "app-2" } }, "its other account (work) is off too"],
    [
      "two other accounts",
      {
        work: { appId: "app-2" },
        team: { appId: "app-3", enabled: true },
        off: { appId: "app-4", enabled: false },
      },
      "its other accounts (work, team) are off too",
    ],
    ["an account without an app ID", { work: { enabled: true } }, undefined],
    ["an account that is off itself", { work: { appId: "app-2", enabled: false } }, undefined],
    ["only the main account", { default: { appId: "app-1" } }, undefined],
  ])("names QQBot accounts that are off with the channel: %s", async (_name, accounts, text) => {
    const main = { appId: "app-1", clientSecret: "main-secret" };
    const off = await collectWarnings({
      channels: { qqbot: { ...main, enabled: false, accounts } },
    });
    expect(off).toEqual(text ? [expect.stringContaining(text)] : []);
    expect(off.join("\n")).not.toMatch(/app-\d|main-secret/);
    noteMock.mockClear();
    expect(await collectWarnings({ channels: { qqbot: { enabled: true, accounts } } })).toEqual([]);
  });

  it.each([
    [{ groupPolicy: "allowlist" }, "The bot answers in no group"],
    [{ groupPolicy: "allowlist", groupAllowFrom: ["qqbot:m1"] }, "as groups, not people"],
    [{ groupAllowFrom: ["M1"] }, "as groups, not people"],
    [{ groupPolicy: "allowlist", groupAllowFrom: ["M1", "GROUP1"] }, undefined],
    [{ groupPolicy: "allowlist", groupAllowFrom: ["*"] }, undefined],
    [{ groupPolicy: "disabled" }, undefined],
    [{ groupPolicy: "disabled", groups: {} }, undefined],
    [
      { groupPolicy: "disabled", groups: { "*": {} } },
      'because channels.qqbot.groupPolicy is "disabled"',
    ],
    [
      { groupPolicy: "disabled", groups: { "*": {} }, groupAllowFrom: ["M1"] },
      "2. Remove people from channels.qqbot.groupAllowFrom, because QQBot 2 reads that list as group IDs. Then remove channels.qqbot.groupPolicy. Everyone in the group can then read the bot's answers",
    ],
    [{}, undefined],
  ])("notes QQBot accounts that answer in no group: %j", async (groups, text) => {
    const qqbot = { appId: "app-1", allowFrom: ["M1"], ...groups };
    expect(await collectWarnings({ channels: { qqbot } })).toEqual(
      text ? [expect.stringContaining(text)] : [],
    );
  });

  it.each([
    [undefined, true],
    ["allowlist", true],
    ["pairing", false],
  ])("leads from QQBot access groups in allowFrom to the check, %s", async (dmPolicy, checks) => {
    const qqbot = { appId: "app-1", dmPolicy, allowFrom: ["M1", "accessGroup:oncall"] };
    const notes = await collectWarnings({ channels: { qqbot } });
    expect(notes).toEqual([
      expect.stringContaining("doesn't read access groups in channels.qqbot.allowFrom"),
    ]);
    expect(notes[0]?.includes("then run openclaw doctor again")).toBe(checks);
  });

  it.each(["open", "disabled"])(
    "accepts QQBot access groups with dmPolicy %s",
    async (dmPolicy) => {
      const qqbot = { appId: "app-1", dmPolicy, allowFrom: ["M1", "accessGroup:oncall"] };
      expect(await collectWarnings({ channels: { qqbot } })).toEqual([]);
    },
  );

  it.each<[string | undefined, string, Record<string, unknown>, boolean]>([
    ["2026.7.35", "openclaw-qqbot", {}, true],
    ["2026.7.35", "openclaw-qqbot", { groupPolicy: "open" }, true],
    ["2026.7.35", "openclaw-qqbot", { groupAllowFrom: ["M1"] }, false],
    ["2026.7.35", "openclaw-qqbot", { allowFrom: ["accessGroup:oncall"] }, true],
    ["2026.8.1", "openclaw-qqbot", {}, false],
    [undefined, "openclaw-qqbot", {}, false],
    ["2026.7.35", "qqbot", {}, false],
    ["2026.7.35", "openclaw-qqbot", { groupSenderAllowFrom: ["M1"] }, false],
    ["2026.7.35", "openclaw-qqbot", { groupSenderAllowFrom: [] }, false],
    ["2026.7.35", "openclaw-qqbot", { groupPolicy: "disabled" }, false],
    ["2026.7.35", "openclaw-qqbot", { allowFrom: ["*"] }, false],
    ["2026.7.35", "openclaw-qqbot", { allowFrom: ["openclaw:approval-disabled"] }, false],
  ])(
    "warns about open QQBot groups in a config from %s with %s and %j",
    async (lastTouchedVersion, plugin, access, warned) => {
      installed.records = { [plugin]: { version: "2.0.5" } };
      const work = { appId: "app-2", allowFrom: ["M1"], ...access };
      const notes = await collectWarnings({
        meta: { lastTouchedVersion },
        channels: { qqbot: { appId: "app-1", groupPolicy: "disabled", accounts: { work } } },
      });
      expect(notes.filter((text) => text.includes("Everyone in a group can use this bot"))).toEqual(
        warned
          ? [expect.stringContaining("in channels.qqbot.accounts.work.groupSenderAllowFrom, and")]
          : [],
      );
    },
  );

  it.each([
    ["2026.7.35", { groupAllowFrom: ["M1"] }, true],
    ["2026.7.35", { groupAllowFrom: ["M1"], groupPolicy: undefined }, true],
    ["2026.7.35", { groupAllowFrom: ["M1", "M9"] }, true],
    ["2026.7.35", { groupAllowFrom: ["*"] }, false],
    ["2026.12.23", { groupAllowFrom: ["M1"] }, false],
  ])(
    "asks about people in groupAllowFrom in a config from %s with %j",
    async (lastTouchedVersion, groups, asked) => {
      installed.records = { "openclaw-qqbot": { version: "2.0.5" } };
      const access = { groupPolicy: "allowlist", allowFrom: ["M9"], ...groups };
      const notes = await collectWarnings({
        meta: { lastTouchedVersion },
        channels: { qqbot: { appId: "app-1", ...access } },
      });
      const text = "move them to channels.qqbot.groupSenderAllowFrom";
      expect(notes.some((entry) => entry.includes(text))).toBe(asked);
      expect(notes.join("\n")).not.toContain("group's OpenID");
    },
  );

  it.each([
    [undefined, ["M1", "accessGroup:oncall"], true],
    ["allowlist", ["M1", "accessGroup:oncall"], true],
    ["allowlist", [], false],
    ["pairing", ["M1"], false],
    ["disabled", ["M1"], false],
  ])("notes QQBot people who wait for pairing: %s, %j", async (dmPolicy, people, noted) => {
    const work = { appId: "app-2", dmPolicy, allowFrom: ["M9"], directSenderAllowFrom: people };
    const notes = await collectWarnings({
      channels: { qqbot: { appId: "app-1", allowFrom: ["M9"], accounts: { work } } },
    });
    expect(notes).toEqual(
      noted ? [expect.stringContaining("directly: M1, accessGroup:oncall. They're in")] : [],
    );
    expect(notes.join("\n").includes('"/allowlist list dm channel=qqbot account=work"')).toBe(
      noted,
    );
  });

  it("notes QQBot accounts whose allowFrom names no one", async () => {
    const locked = "openclaw:approval-disabled";
    const silent = { appId: "app-1", dmPolicy: "allowlist", allowFrom: [locked] };
    const accounts = {
      work: { ...silent, dmPolicy: undefined, allowFrom: [locked, locked] },
      named: { ...silent, allowFrom: [locked, "M1"] },
      open: { ...silent, dmPolicy: "open" },
      off: { ...silent, enabled: false },
    };
    expect(await collectWarnings({ channels: { qqbot: { ...silent, accounts } } })).toEqual([
      expect.stringContaining("channels.qqbot.allowFrom names no one"),
      expect.stringContaining("channels.qqbot.accounts.work.allowFrom names no one"),
    ]);
  });

  it.each([
    [undefined, "qqbot", false],
    [{ discord: ["D1"] }, "qqbot", false],
    [{ "*": ["M9"] }, "qqbot", true],
    [{ "*": ["M9"], qqbot: [] }, "none", true],
    [{ "*": ["M9"] }, "openclaw-qqbot", false],
  ])(
    "says when Doctor keeps added people from approving: %j with %s",
    async (allowFrom, plugin, moves) => {
      installed.records = { [plugin]: { version: "2.0.5" } };
      const qqbot = { appId: "app-1", allowFrom: ["openclaw:approval-disabled"] };
      const [text] = await collectWarnings({ commands: { allowFrom }, channels: { qqbot } });
      expect(text).toContain("channels.qqbot.allowFrom names no one");
      expect(text?.includes("so they can't approve requests")).toBe(moves);
    },
  );

  it.each([
    [undefined, "openclaw-qqbot", undefined],
    [{ discord: ["D1"] }, "openclaw-qqbot", undefined],
    [{ qqbot: ["m9", "M1", "M2"] }, "openclaw-qqbot", undefined],
    [{ "*": ["*"] }, "openclaw-qqbot", undefined],
    [{ qqbot: ["M9"] }, "qqbot", undefined],
    [{ qqbot: ["M9"] }, "openclaw-qqbot", "M1, M2"],
    [{ "*": ["M9"] }, "openclaw-qqbot", "M1, M2"],
  ])("names people outside commands.allowFrom %j with %s", async (allowFrom, plugin, people) => {
    installed.records = { [plugin]: { version: "2.0.5" } };
    const qqbot = {
      appId: "app-1",
      allowFrom: ["M9", "M1", "M2", "openclaw:approval-disabled"],
    };
    expect(await collectWarnings({ commands: { allowFrom }, channels: { qqbot } })).toEqual(
      people
        ? [expect.stringContaining(`name them: ${people}. To stop that, remove them from`)]
        : [],
    );
  });
});

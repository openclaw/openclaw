import { afterEach, assert, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { MSTeamsConfig } from "../../config/types.msteams.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import { createChannelTestPluginBase } from "../../test-utils/channel-plugins.js";
import {
  createNonExitingRuntimeEnv,
  createRuntimeEnv,
} from "../../test-utils/plugin-runtime-env.js";
import {
  applyChannelAccountRemoval,
  applyPreparedChannelAccountConfiguration,
  prepareChannelAccountConfiguration,
} from "./account-config-mutation.js";
import { defineChannelSetupContract } from "./setup-contract.js";
import type { ChannelPlugin } from "./types.plugin.js";

const runtime = createNonExitingRuntimeEnv();

function prepare(
  plugin: ChannelPlugin,
  input: unknown,
  overrides: Partial<Parameters<typeof prepareChannelAccountConfiguration>[0]> = {},
) {
  return prepareChannelAccountConfiguration({
    cfg: {},
    plugin,
    resolveInput: () => input,
    runtime,
    ...overrides,
  });
}

it("prepares, validates, applies, and reports lifecycle changes in order", async () => {
  const callOrder: string[] = [];
  function record<T>(name: string, result: T) {
    callOrder.push(name);
    return result;
  }
  const beforePersistentEffect = async () => record("authority", undefined);
  const cfg = { channels: { "test-chat": { token: "old-token" } } } satisfies OpenClawConfig;
  const plugin = {
    ...createChannelTestPluginBase({ id: "test-chat" }),
    setup: {
      singleAccountKeysToMove: ["token"],
      prepareAccountConfigInput: ({ input }: { input: Record<string, unknown> }) =>
        record("prepare", { ...input, token: "prepared-token" }),
      validateInput: ({ input }: { input: Record<string, unknown> }) =>
        record("validate", input.token === "prepared-token" ? null : "input was not prepared"),
      applyAccountConfig: ({ cfg: inputCfg, previousCfg, accountId, input }) => {
        callOrder.push("apply");
        expect(previousCfg).toBe(cfg);
        const accounts: Record<string, { token: string }> =
          inputCfg.channels?.["test-chat"]?.accounts ?? {};
        const updated = { ...accounts, [accountId]: { token: (input as { token: string }).token } };
        return { channels: { "test-chat": { accounts: updated } } };
      },
    },
    lifecycle: {
      onAccountConfigChanged: ({ prevCfg, nextCfg, accountId }) => {
        callOrder.push("lifecycle");
        expect(prevCfg).toBe(cfg);
        expect(accountId).toBe("work");
        expect(nextCfg.channels?.["test-chat"]).toMatchObject({
          accounts: {
            default: { token: "old-token" },
            work: { token: "prepared-token" },
          },
        });
      },
    },
  } as ChannelPlugin;

  const options = { cfg, runtime, requestedAccountId: "Work", beforePersistentEffect };
  const prepared = await prepare(plugin, { token: "raw-token" }, options);
  assert(prepared.ok, "expected prepared account configuration");

  const applied = await applyPreparedChannelAccountConfiguration({
    ...options,
    channel: "test-chat",
    prepared: prepared.value,
  });

  expect(callOrder).toEqual([
    "authority",
    "prepare",
    "validate",
    "apply",
    "authority",
    "lifecycle",
  ]);
  expect(applied.accountId).toBe("work");
  expect(applied.input).toEqual({ token: "prepared-token" });
});

it.each([
  ["rejects unknown options before mutation", "token", "string", { unknownOption: true }, false],
  ["accepts use-env without env metadata", "useEnv", "boolean", { useEnv: true }, true],
] as const)("setup contract %s", async (_name, key, kind, input, ok) => {
  const applyAccountConfig = vi.fn(({ cfg }) => cfg);
  const plugin = {
    ...createChannelTestPluginBase({ id: "typed-chat" }),
    setupContract: defineChannelSetupContract({
      fields: {
        [key]: {
          kind,
          cli: { flags: key === "token" ? "--token <token>" : "--use-env", description: key },
        },
      },
      adapter: { applyAccountConfig },
    }),
  } as ChannelPlugin;

  const prepared = await prepare(plugin, input);
  expect(prepared.ok).toBe(ok);
  if (!ok) {
    expect(prepared).toEqual({
      ok: false,
      error: { kind: "invalid-input", message: "Unsupported setup option: unknownOption" },
    });
    expect(applyAccountConfig).not.toHaveBeenCalled();
  }
});

it("does not resolve input when the channel has no account setup capability", async () => {
  const resolveInput = vi.fn(() => {
    throw new Error("input should stay lazy");
  });
  const plugin = createChannelTestPluginBase({ id: "read-only-chat" }) as ChannelPlugin;

  const prepared = await prepare(plugin, undefined, { resolveInput });

  expect(prepared).toEqual({ ok: false, error: { kind: "unsupported" } });
  expect(resolveInput).not.toHaveBeenCalled();
});

describe("Feishu account removal", () => {
  let plugin: ChannelPlugin<unknown>;
  beforeAll(async () => {
    const { feishuPlugin } = await loadBundledPluginFacade<{
      feishuPlugin: ChannelPlugin<unknown>;
    }>({
      pluginId: "feishu",
      artifactBasename: "channel-plugin-api.js",
    });
    plugin = feishuPlugin;
  });

  const primary = { appId: "cli_primary", appSecret: "primary-secret" };
  const work = { appId: "cli_work", appSecret: "work-secret" };
  const groups = { oc_shared: { requireMention: false } };
  const other = { enabled: false };

  async function addDefault(cfg: OpenClawConfig, requestedAccountId = "default") {
    const prepared = await prepare(plugin, {}, { cfg, requestedAccountId });
    assert(prepared.ok, "expected default Feishu setup to succeed");
    const { nextConfig } = await applyPreparedChannelAccountConfiguration({
      cfg,
      runtime,
      channel: "feishu",
      prepared: prepared.value,
    });
    expect(nextConfig.channels?.other).toEqual(other);
    expect(plugin.configSchema?.runtime?.safeParse(nextConfig.channels?.feishu).success).toBe(true);
    expect(plugin.config.resolveAccount(nextConfig, "default")).toMatchObject({ enabled: true });
    return nextConfig.channels?.feishu;
  }

  async function remove(feishu: object, accountId: string, action: "delete" | "disable") {
    const cfg = structuredClone({ channels: { feishu, other } });
    const result = await applyChannelAccountRemoval({ cfg, plugin, runtime, accountId, action });
    assert(result.ok, "expected Feishu account removal to succeed");
    expect(result.value.nextConfig.channels?.other).toEqual(other);
    return result.value.nextConfig;
  }

  it.each([
    ["default", "work", work],
    ["work", "default", primary],
  ] as const)("deletes only %s and keeps %s with shared groups", async (target, kept, account) => {
    const next = await remove(
      { defaultAccount: "default", groups, accounts: { default: primary, work } },
      target,
      "delete",
    );
    expect(next.channels?.feishu).toMatchObject({ groups, accounts: { [kept]: account } });
    expect(plugin.config.listAccountIds(next)).toEqual([kept]);
    expect(plugin.config.defaultAccountId?.(next)).toBe(kept);
  });

  it.each([
    { ...primary, groups, accounts: { work } },
    { defaultAccount: "!!!", groups, accounts: { default: primary, work } },
  ])("removes the default identity without leaving a dangling selector", async (cfg) => {
    const schema = plugin.configSchema?.runtime;
    expect(schema?.safeParse(cfg).success).toBe(true);
    const next = await remove(cfg, "default", "delete");
    expect(next.channels?.feishu).toEqual({ groups, accounts: { work } });
    expect(schema?.safeParse(next.channels?.feishu).success).toBe(true);
  });

  it.each([
    { appSecret: { source: "env", provider: "default", id: "FEISHU_TEST_UNSET_SECRET" } },
    { appSecret: "${FEISHU_TEST_UNSET_SECRET}" },
  ])("keeps the shared reference at the same path after default removal", async ({ appSecret }) => {
    const shared = { appSecret, groups, accounts: { work: { appId: "cli_work" } } };
    const next = await remove({ appId: "cli_primary", ...shared }, "default", "delete");
    expect(next.channels?.feishu).toEqual(shared);
    expect(plugin.config.listAccountIds(next)).toEqual(["work"]);
    expect(plugin.config.resolveAccount(next, "work")).toMatchObject({
      config: { appId: "cli_work", appSecret, groups },
    });
  });

  it("retains the shared webhook settings even when a sibling overrides them", async () => {
    const webhook = {
      connectionMode: "webhook",
      verificationToken: "fixture-verify",
      encryptKey: "fixture-encrypt",
    };
    const sibling = { ...work, verificationToken: "work-verify", encryptKey: "work-encrypt" };
    const cfg = { ...webhook, accounts: { default: primary, work: sibling } };
    const schema = plugin.configSchema?.runtime;
    expect(schema?.safeParse(cfg).success).toBe(true);
    const next = await remove(cfg, "default", "delete");
    expect(next.channels?.feishu).toEqual({ ...webhook, accounts: { work: sibling } });
    expect(schema?.safeParse(next.channels?.feishu).success).toBe(true);
  });

  it("keeps shared values in place when the sibling depends on both default fields", async () => {
    const feishu = { ...primary, accounts: { work: { enabled: true } } };
    await expect(remove(feishu, "default", "delete")).rejects.toThrow("still inherit");
  });

  it.each([
    { groups, accounts: { default: primary, Work: work } },
    { defaultAccount: "Work", groups, accounts: { default: primary, work } },
  ])("removes the stored account and clears its selector", async (cfg) => {
    expect(plugin.configSchema?.runtime?.safeParse(cfg).success).toBe(true);
    const next = await remove(cfg, "work", "delete");
    expect(next.channels?.feishu).toEqual({ groups, accounts: { default: primary } });
  });

  it("rejects ambiguous stored account names without selecting a sibling", async () => {
    const cfg = { accounts: { work, Work: primary } };
    await expect(remove(cfg, "work", "delete")).rejects.toThrow("duplicate Feishu");
    await expect(remove(cfg, "work", "disable")).rejects.toThrow("duplicate Feishu");
  });

  it.each(["default", "Default"])(
    "rejects an unconfigured %s before it can displace a named bot",
    async (id) => {
      const cfg = { channels: { feishu: { groups, accounts: { work, backup: primary } }, other } };
      const before = structuredClone(cfg);
      await expect(addDefault(cfg, id)).rejects.toThrow("Choose an existing Feishu account");
      expect(cfg).toEqual(before);
      expect(plugin.config.defaultAccountId?.(cfg)).toBe("backup");
    },
  );

  it("restores a sole stored default disabled at channel level", async () => {
    const accounts = { default: { ...primary, enabled: false } };
    expect(await addDefault({ channels: { feishu: { enabled: false, accounts }, other } })).toEqual(
      {
        enabled: true,
        accounts: { default: { ...primary, enabled: true } },
      },
    );
  });

  it.each([
    {
      layout: "named bot",
      requestedAccountId: "work",
      target: "work",
      feishu: { accounts: { default: primary, work: { ...work, enabled: false } } },
    },
    {
      layout: "stored default",
      requestedAccountId: "Default",
      target: "default",
      feishu: { accounts: { default: { ...primary, enabled: false }, work } },
    },
    {
      layout: "implicit default",
      requestedAccountId: undefined,
      target: "default",
      feishu: { ...primary, accounts: { work } },
    },
  ])(
    "refuses to add the $layout on a disabled channel",
    async ({ feishu, requestedAccountId, target }) => {
      const cfg = { channels: { feishu: { ...feishu, enabled: false, groups }, other } };
      const before = structuredClone(cfg);
      const prepared = await prepare(plugin, {}, { cfg, requestedAccountId });
      assert(prepared.ok, "expected Feishu setup to resolve the selected bot");
      expect(prepared.value.accountId).toBe(target);
      await expect(
        applyPreparedChannelAccountConfiguration({
          cfg,
          runtime,
          channel: "feishu",
          prepared: prepared.value,
        }),
      ).rejects.toThrow("channels.feishu.enabled");
      expect(cfg).toEqual(before);
    },
  );

  it("refuses to toggle a punctuation alias instead of the implicit default", async () => {
    const cfg = { ...primary, accounts: { "default.": primary, work } };
    await expect(remove(cfg, "default", "disable")).rejects.toThrow("duplicate Feishu");
    await expect(addDefault({ channels: { feishu: cfg, other } })).rejects.toThrow(
      "duplicate Feishu",
    );
  });

  it("removes the section for a lone implicit default", async () => {
    const next = await remove(primary, "default", "delete");
    expect(next.channels).toEqual({ other });
  });

  it.each(["default", "Default", "default."])(
    "disables and re-enables only the stored %s account",
    async (key) => {
      const next = await remove({ accounts: { [key]: primary, work } }, "default", "disable");
      expect(next.channels?.feishu).toEqual({
        accounts: { [key]: { ...primary, enabled: false }, work },
      });
      expect(plugin.config.resolveAccount(next, key)).toMatchObject({ enabled: false });
      expect(plugin.config.resolveAccount(next, "work")).toMatchObject({ enabled: true });
      expect(await addDefault(next)).toEqual({
        accounts: { [key]: { ...primary, enabled: true }, work },
      });
    },
  );

  it("round-trips the implicit default beside a named bot", async () => {
    const cfg = { ...primary, defaultAccount: "work", accounts: { work }, groups };
    const next = await remove(cfg, "default", "disable");
    expect(next.channels?.feishu).toEqual({
      ...cfg,
      accounts: { work, default: { enabled: false } },
    });
    expect(await addDefault(next)).toEqual({
      ...cfg,
      accounts: { work, default: { enabled: true } },
    });
  });

  it.each([{}, { accounts: {}, defaultAccount: "router-d" }])(
    "keeps the lone default at channel scope for %j",
    async (selection) => {
      const cfg = { ...primary, ...selection };
      expect(plugin.configSchema?.runtime?.safeParse(cfg).success).toBe(true);
      const next = await remove(cfg, "default", "disable");
      expect(plugin.configSchema?.runtime?.safeParse(next.channels?.feishu).success).toBe(true);
      expect(next.channels?.feishu).toEqual({ ...cfg, enabled: false });
      expect(await addDefault(next)).toEqual({ ...cfg, enabled: true });
    },
  );
});

describe("MSTeams account configuration", () => {
  let msteamsSetupPlugin: ChannelPlugin<unknown>;
  beforeAll(async () => {
    ({ msteamsSetupPlugin } = await loadBundledPluginFacade<{
      msteamsSetupPlugin: ChannelPlugin<unknown>;
    }>({ pluginId: "msteams", artifactBasename: "setup-plugin-api.js" }));
  });

  const teamsRuntime = createRuntimeEnv();
  const credentials = (id: string) => ({ appId: `${id}-app`, appPassword: `${id}-secret` });
  const webhookPath = "/teams/messages";

  const policy = () => ({
    tenantId: "shared-tenant",
    dmPolicy: "allowlist" as const,
    allowFrom: ["owner"],
    groupPolicy: "allowlist" as const,
    webhook: { path: webhookPath },
  });
  const storedAuth = { ...credentials("stored"), tenantId: "stored-tenant" };
  function teamsConfig(section: MSTeamsConfig): OpenClawConfig {
    return { channels: { msteams: section } };
  }
  function account(cfg: OpenClawConfig, id = "default") {
    return msteamsSetupPlugin.config.resolveAccount(cfg, id);
  }
  function expectAvailable(cfg: OpenClawConfig, config: object, id = "default") {
    expect(account(cfg, id)).toMatchObject({ configured: true, tokenStatus: "available", config });
  }

  async function configure(cfg: OpenClawConfig, accountId: string, input: unknown) {
    const prepared = await prepare(msteamsSetupPlugin, input, {
      cfg,
      runtime: teamsRuntime,
      requestedAccountId: accountId,
    });
    if (!prepared.ok) {
      throw new Error(JSON.stringify(prepared.error));
    }
    const { nextConfig } = await applyPreparedChannelAccountConfiguration({
      cfg,
      runtime: teamsRuntime,
      channel: "msteams",
      prepared: prepared.value,
    });
    return nextConfig;
  }

  beforeEach(() => {
    for (const key of [
      "APP_ID",
      "APP_PASSWORD",
      "TENANT_ID",
      "AUTH_TYPE",
      "CERTIFICATE_PATH",
      "USE_MANAGED_IDENTITY",
    ]) {
      vi.stubEnv(`MSTEAMS_${key}`, "");
    }
  });
  afterEach(() => vi.unstubAllEnvs());

  it.each([true, false])(
    "preserves root policy and enabled=%s through host promotion",
    async (enabled) => {
      const cfg = teamsConfig({
        ...policy(),
        enabled,
        ...credentials("default"),
        legacyWebhook: { port: 3978 },
      });
      const next = await configure(cfg, "support", credentials("support"));
      expect(next.channels?.msteams).toMatchObject({
        ...policy(),
        accounts: { default: credentials("default"), support: credentials("support") },
      });
      expect(account(next)).toMatchObject({ enabled, config: { webhook: { path: webhookPath } } });
      const support = account(next, "support");
      expect(support).toMatchObject({
        enabled: true,
        config: {
          tenantId: "shared-tenant",
          allowFrom: ["owner"],
          groupPolicy: "allowlist",
          webhook: { path: "/teams/messages/support" },
        },
      });
      expect(support).not.toHaveProperty("config.legacyWebhook");
    },
  );

  it("selects environment auth and retains the requested path without changing sibling authority", async () => {
    vi.stubEnv("MSTEAMS_APP_ID", "environment-app");
    vi.stubEnv("MSTEAMS_TENANT_ID", "environment-tenant");
    vi.stubEnv("MSTEAMS_AUTH_TYPE", "federated");
    vi.stubEnv("MSTEAMS_USE_MANAGED_IDENTITY", "true");
    const cfg = teamsConfig({
      ...storedAuth,
      tenantId: "shared-tenant",
      authType: "secret",
      webhook: { path: webhookPath },
      accounts: { sibling: credentials("sibling") },
    });
    const next = await configure(cfg, "default", {
      useEnv: true,
      webhookPath: "/teams/environment",
    });
    expectAvailable(next, { webhook: { path: "/teams/environment" } });
    vi.stubEnv("MSTEAMS_APP_ID", "");
    expect(account(next)).toMatchObject({ configured: false, tokenStatus: "missing" });
    expectAvailable(
      next,
      {
        webhook: { path: "/teams/messages/sibling" },
        ...credentials("sibling"),
        tenantId: "shared-tenant",
      },
      "sibling",
    );
    expect(next.channels?.msteams?.webhook?.path).toBe(webhookPath);
  });

  it("rejects incomplete environment auth even when persisted credentials are complete", async () => {
    vi.stubEnv("MSTEAMS_APP_ID", "partial-env-app");
    await expect(configure(teamsConfig(storedAuth), "default", { useEnv: true })).rejects.toThrow(
      "requires complete secret, certificate, or managed-identity environment credentials",
    );
  });

  it("accepts a complete explicit secret replacement over federated environment auth", async () => {
    vi.stubEnv("MSTEAMS_AUTH_TYPE", "federated");
    const replacement = { ...credentials("new"), tenantId: "new-tenant" };
    const next = await configure({}, "default", { useEnv: true, ...replacement });
    expectAvailable(next, { authType: "secret", ...replacement });
  });
});

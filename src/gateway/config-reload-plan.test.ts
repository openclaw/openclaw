import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ChannelPlugin } from "../channels/plugins/types.plugin.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createTestPluginApi } from "../plugin-sdk/plugin-test-api.js";
import type { OpenClawPluginDefinition } from "../plugins/plugin-definition.types.js";
import { createEmptyPluginRegistry } from "../plugins/registry.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../plugins/runtime.js";
import { normalizeAccountId } from "../routing/account-id.js";
import { loadBundledPluginFacade } from "../test-utils/bundled-plugin-public-surface.js";
import { createChannelTestPluginBase, createTestRegistry } from "../test-utils/channel-plugins.js";
import { diffConfigPaths, diffGatewayReloadPaths } from "./config-diff.js";
import {
  buildGatewayReloadPlan,
  isNoopGatewayReloadPlan,
  listConfigReloadRefinementPrefixes,
  resolveConfigReloadMetadata,
  resolvePluginInstallReloadMetadata,
} from "./config-reload-plan.js";

describe("Gateway core reload policy", () => {
  beforeEach(() => setActivePluginRegistry(createEmptyPluginRegistry()));
  afterEach(() => resetPluginRuntimeStateForTest());

  it("restarts enabled OpenClaw ID services even when configured to offer v1", () => {
    const v2 = { gateway: { openclawId: { protocol: "v2" as const, enabled: true } } };
    const v1 = { gateway: { openclawId: { enabled: true } } };
    for (const [previousConfig, candidateConfig] of [
      [v1, v1],
      [v1, v2],
      [v2, v1],
      [v2, v2],
    ] as const) {
      expect(
        buildGatewayReloadPlan(
          ["gateway.openclawId.discoveryUrl", "gateway.openclawId.loaderDomain"],
          {
            previousConfig,
            candidateConfig: {
              gateway: {
                openclawId: {
                  ...candidateConfig.gateway.openclawId,
                  discoveryUrl: "https://discovery.example",
                  loaderDomain: "claws.example",
                },
              },
            },
          },
        ).restartReasons,
      ).toEqual(["gateway.openclawId.discoveryUrl", "gateway.openclawId.loaderDomain"]);
    }
    expect(buildGatewayReloadPlan(["gateway.openclawId.protocol"]).restartGateway).toBe(true);
    expect(buildGatewayReloadPlan(["gateway.openclawId.discoveryUrl"]).restartGateway).toBe(false);
    const off = { gateway: { openclawId: { enabled: false } } };
    for (const [previousConfig, candidateConfig] of [
      [off, v1],
      [v1, off],
    ]) {
      expect(
        buildGatewayReloadPlan(["gateway.openclawId.enabled"], { previousConfig, candidateConfig })
          .restartGateway,
      ).toBe(false);
    }
    expect(
      buildGatewayReloadPlan(["gateway.openclawId.enabled", "gateway.openclawId.discoveryUrl"], {
        previousConfig: v1,
        candidateConfig: off,
      }).restartGateway,
    ).toBe(false);
  });

  it("hot-applies DeepSeek search credentials without replacing plugin resources", async () => {
    const { default: deepseek } = await loadBundledPluginFacade<{
      default: OpenClawPluginDefinition;
    }>({ pluginId: "deepseek", artifactBasename: "index.ts" });
    const registry = createEmptyPluginRegistry();
    deepseek.register?.(
      createTestPluginApi({
        id: "deepseek",
        registerReload(registration) {
          registry.reloads.push({ pluginId: "deepseek", source: "test", registration });
        },
      }),
    );
    setActivePluginRegistry(registry);
    const keyPath = "plugins.entries.deepseek.config.webSearch.apiKey";
    const config = (apiKey: unknown): OpenClawConfig => ({
      plugins: { entries: { deepseek: { enabled: true, config: { webSearch: { apiKey } } } } },
    });
    const previous = config({ source: "env", provider: "default", id: "DEEPSEEK_API_KEY" });
    const candidate = config({ source: "store", provider: "default", id: "DEEPSEEK_API_KEY" });
    for (const [before, after] of [
      [previous, candidate],
      [config(undefined), candidate],
      [candidate, config(undefined)],
    ] as const) {
      const paths = diffGatewayReloadPaths(before, after, listConfigReloadRefinementPrefixes());
      const plan = buildGatewayReloadPlan(paths, {
        previousConfig: before,
        candidateConfig: after,
      });
      expect(
        plan.hotReasons.some((path) => path === keyPath || path.startsWith(keyPath + ".")),
      ).toBe(true);
      expect(plan.reloadPlugins).toBe(false);
      expect(plan.disposeMcpRuntimes).toBe(false);
      expect(plan.restartGateway).toBe(false);
    }
    expect(
      buildGatewayReloadPlan([keyPath + ".source", "plugins.entries.deepseek.enabled"])
        .reloadPlugins,
    ).toBe(true);
    expect(buildGatewayReloadPlan(["plugins.entries.deepseek.config.other"]).reloadPlugins).toBe(
      true,
    );
    expect(
      buildGatewayReloadPlan([keyPath + ".source"], {
        pluginLifecycle: {
          pluginIds: ["deepseek"],
          reason: "reload",
          operationId: "explicit-reload",
        },
      }).reloadPlugins,
    ).toBe(true);
  });

  it("hot-applies visitor limits while preserving replacement for resource changes", async () => {
    const { default: visitor } = await loadBundledPluginFacade<{
      default: OpenClawPluginDefinition;
    }>({ pluginId: "visitor-access", artifactBasename: "index.ts" });
    const registry = createEmptyPluginRegistry();
    if (visitor.reload) {
      registry.reloads.push({
        pluginId: "visitor-access",
        source: "test",
        registration: visitor.reload,
      });
    }
    setActivePluginRegistry(registry);
    const limits = ["maxVisitors", "defaultTtlDays"].map(
      (key) => `plugins.entries.visitor-access.config.${key}`,
    );
    expect(buildGatewayReloadPlan(limits)).toMatchObject({
      reloadPlugins: false,
      restartGateway: false,
    });
    for (const key of ["accountId", "appId", "apiToken", "policyName"]) {
      expect(
        buildGatewayReloadPlan([...limits, `plugins.entries.visitor-access.config.${key}`])
          .reloadPlugins,
      ).toBe(true);
    }
    expect(
      buildGatewayReloadPlan(limits, {
        pluginLifecycle: {
          pluginIds: ["visitor-access"],
          reason: "reload",
          operationId: "code-replacement",
        },
      }).reloadPlugins,
    ).toBe(true);
  });

  it.each(["memory-core", "none"])(
    "reloads the selected index for provider or DM isolation changes (memory slot: %s)",
    async (memorySlot) => {
      const { default: memory } = await loadBundledPluginFacade<{
        default: OpenClawPluginDefinition;
      }>({ pluginId: "memory-core", artifactBasename: "index.ts" });
      if (!memory.register) {
        throw new Error("Memory plugin must expose its registration entry point");
      }
      const registry = createEmptyPluginRegistry();
      memory.register(
        createTestPluginApi({
          id: "memory-core",
          config: { plugins: { slots: { memory: memorySlot } } },
          registerReload(registration) {
            registry.reloads.push({ pluginId: "memory-core", source: "test", registration });
          },
          registerService(service) {
            registry.services.push({
              pluginId: "memory-core",
              source: "test",
              origin: "bundled",
              id: service.id,
              service,
            });
          },
        }),
      );
      setActivePluginRegistry(registry);
      for (const path of [
        "models.providers.ollama.baseUrl",
        "models.providers.ollama.apiKey",
        "models.providers.ollama.headers",
        "models.providers.ollama",
        "models.providers",
        "session.dmScope",
        "bindings",
      ]) {
        const plan = buildGatewayReloadPlan([path]);
        expect(plan.restartGateway, path).toBe(false);
        expect(plan.reloadPlugins, path).toBe(false);
        expect(plan.restartServices, path).toEqual(
          new Set(memorySlot === "memory-core" ? ["memory-core-index"] : []),
        );
      }
      expect(buildGatewayReloadPlan(["models.mode"]).restartServices).toEqual(new Set());
    },
  );

  it.each([
    [["Root", "Ada"], ["Ada"], "Root", "canonical", "root"],
    [["Root"], ["Root"], "Root", "canonical", "root"],
    [["Root"], [], "Root", "exact", "Root"],
    [["Root"], ["root"], "Root", "exact", null],
    [["Root", "root"], ["root"], "Root", "exact", null],
    [["Root", "root"], ["root"], "Root", "canonical", null],
    [["root"], ["root", "Root"], "Root", "canonical", null],
    [["work"], [], "work", "implicit-default", null],
    [[], ["work"], "work", "implicit-default", null],
    [["work", "ada"], ["work", "ada"], "work", "disable", null],
    [["ada"], ["ada", "work"], "work", "canonical", "work"],
    [["Default"], [], "Default", "canonical", null],
    [["team.ops"], [], "team.ops", "canonical", null],
    [["team", "team.ops"], ["team"], "team.ops", "canonical", null],
  ] satisfies [
    string[],
    string[],
    string,
    "exact" | "canonical" | "implicit-default" | "disable",
    string | null,
  ][])("plans account reload %j -> %j for %s (%s)", (before, after, key, mode, target) => {
    const config = (ids: string[], disabled?: string): OpenClawConfig => ({
      channels: {
        irc: { accounts: Object.fromEntries(ids.map((id) => [id, { enabled: id !== disabled }])) },
      },
    });
    const plugin: ChannelPlugin = {
      ...createChannelTestPluginBase({ id: "irc" }),
      reload: { configPrefixes: ["channels.irc"], accountScopedRestart: true },
      config: {
        listAccountIds: (cfg) => {
          const ids = Object.entries(cfg.channels?.irc?.accounts ?? {})
            .filter(([, account]) => account.enabled !== false)
            .map(([id]) => id);
          if (mode === "implicit-default" && ids.length === 0) {
            return ["default"];
          }
          return mode === "exact" ? ids : [...new Set(ids.map(normalizeAccountId))];
        },
        resolveAccount: () => ({}),
      },
    };
    setActivePluginRegistry(createTestRegistry([{ pluginId: "irc", plugin, source: "test" }]));
    const path = `channels.irc.accounts.${key}${mode === "disable" ? ".enabled" : ""}`;
    const plan = buildGatewayReloadPlan([path], {
      previousConfig: config(before),
      candidateConfig: config(after, mode === "disable" ? key : undefined),
    });
    expect(plan.restartChannels).toEqual(new Set(target === null ? ["irc"] : []));
    expect(plan.restartChannelAccounts).toEqual(
      target === null ? new Map() : new Map([["irc", new Set([target])]]),
    );
  });

  it.each([
    { change: "allow", mode: "noop" },
    { change: "remove-policy", mode: "noop" },
    { change: "project-grant", mode: "noop" },
    { change: "default", mode: "hot" },
    { change: "github-assignment", mode: "hot" },
    { change: "remove-role", mode: "hot" },
    { change: "mixed-role", mode: "hot" },
    { change: "mixed-gateway", mode: "restart" },
    { change: "effective-scopes", mode: "hot" },
    { change: "authored-scopes", mode: "hot" },
    { change: "missing-effective", mode: "hot" },
    { change: "missing-authored", mode: "hot" },
  ])("preserves reload ownership for role change: $change", ({ change, mode }) => {
    const roleName = "reader.modelPolicy.allow";
    const previous: OpenClawConfig = {
      gateway: {
        roles: {
          default: roleName,
          definitions: {
            [roleName]: {
              agents: "*",
              scopes: ["operator.write"],
              sessions: { others: "view" },
              modelPolicy: { allow: ["fixture/a", "fixture/b"] },
            },
            staff: { agents: "*", scopes: ["operator.admin"], sessions: { others: "write" } },
          },
        },
      },
    };
    const candidate = structuredClone(previous);
    const roles = candidate.gateway!.roles!;
    const role = roles.definitions[roleName]!;
    switch (change) {
      case "allow":
        role.modelPolicy = { allow: ["fixture/b"] };
        break;
      case "remove-policy":
        delete role.modelPolicy;
        break;
      case "project-grant":
        role.projects = ["handbook"];
        roles.definitions.staff!.projects = "*";
        break;
      case "default":
        roles.default = "staff";
        break;
      case "github-assignment":
        roles.assignments = { byGithubLogin: { "release-operator": "staff" } };
        break;
      case "remove-role":
        delete roles.definitions.staff;
        break;
      case "mixed-role":
        role.modelPolicy!.deny = ["fixture/a"];
        roles.definitions.staff!.agents = [];
        break;
      case "mixed-gateway":
        role.modelPolicy!.deny = ["fixture/a"];
        candidate.gateway!.port = 18790;
        break;
      case "effective-scopes":
      case "authored-scopes":
        role.modelPolicy!.deny = ["fixture/a"];
        role.scopes = ["operator.read"];
        break;
      case "missing-effective":
      case "missing-authored":
        role.modelPolicy!.deny = ["fixture/a"];
        break;
    }
    const previousCompareConfig = structuredClone(previous);
    const candidateCompareConfig = structuredClone(candidate);
    if (change === "effective-scopes") {
      candidateCompareConfig.gateway!.roles!.definitions[roleName]!.scopes = ["operator.write"];
    } else if (change === "authored-scopes") {
      role.scopes = ["operator.write"];
    }
    const changedPaths = diffGatewayReloadPaths(
      previousCompareConfig,
      candidateCompareConfig,
      listConfigReloadRefinementPrefixes(),
    );
    const plan = buildGatewayReloadPlan(changedPaths, {
      previousConfig: change === "missing-effective" ? undefined : previous,
      candidateConfig: candidate,
      previousCompareConfig: change === "missing-authored" ? undefined : previousCompareConfig,
      candidateCompareConfig,
    });
    expect(plan.restartGateway).toBe(mode === "restart");
    expect(isNoopGatewayReloadPlan(plan)).toBe(mode === "noop");
    if (mode === "noop") {
      expect(plan.noopPaths).toEqual(changedPaths);
    } else if (mode === "hot") {
      expect(plan.hotReasons).toEqual(changedPaths);
    }
  });

  it.each([
    ...[
      "mcp.apps.enabled",
      "gateway.auth.token",
      "gateway.bind",
      "gateway.controlUi.root",
      "browser.enabled",
      "gateway.auth.mode",
      "discovery.wideArea.domain",
      "security.unknownPolicy",
      "secrets.egressProxy.enabled",
      "env.shellEnv.enabled",
      "env.vars.OPENCLAW_STATE_DIR",
      "env.vars.openclaw_state_dir",
      "env.vars.OPENCLAW_GATEWAY_PORT",
      "env.vars.OPENCLAW_GATEWAY_TOKEN",
      "env.vars.OPENCLAW_GATEWAY_PASSWORD",
      "env.vars.OPENCLAW_SKIP_CANVAS_HOST",
      "env.vars.OPENCLAW_SKIP_CRON",
      "env.vars.OPENCLAW_SKIP_GMAIL_WATCHER",
      "env.vars.OPENCLAW_SSH_PORT",
      "env.vars.OPENCLAW_TAILNET_DNS",
      "env.vars.OPENCLAW_CLI_PATH",
      "env.vars.TELNYX_API_KEY",
      "env.vars.PLIVO_AUTH_TOKEN",
      "env.vars.NGROK_AUTHTOKEN",
      "env.vars.TWILIO_AUTH_TOKEN",
      "env.vars.OTEL_SERVICE_NAME",
      "env.vars.HOME",
      "env.OPENCLAW_STATE_DIR",
    ].map((path) => ({ path, restart: true })),
    ...[
      "tools.codeMode.enabled",
      "gateway.controlUi.experimental.customPlugins",
      "gateway.controlUi.experimental.templates",
      "gateway.controlUi.experimental.chatBubbles",
      "gateway.controlUi.experimental.audioRecordings",
      "gateway.controlUi.experimental.composerPredictions",
      "gateway.controlUi.experimental.composerPredictions.enabled",
      "gateway.controlUi.experimental.composerPredictions.model",
      "env.vars.OPENROUTER_API_KEY",
      "env.vars.OPENAI_API_KEY",
      "env.OPENROUTER_API_KEY",
    ].map((path) => ({
      path,
      restart: false,
    })),
    { path: "agents.defaults.model", restart: false },
  ])("classifies reload path: $path", ({ path, restart }) => {
    const plan = buildGatewayReloadPlan([path]);
    expect(plan.restartGateway).toBe(restart);
    expect(plan.restartReasons).toEqual(restart ? [path] : []);
    expect(plan.hotReasons).toEqual(restart ? [] : [path]);
    expect(resolveConfigReloadMetadata(path).kind).toBe(restart ? "restart" : "hot");
  });

  it("refines newly added and removed env.vars entries down to individual keys", () => {
    const refinementPrefixes = listConfigReloadRefinementPrefixes();
    const withProviderKey: OpenClawConfig = {
      env: { vars: { OPENROUTER_API_KEY: "sk-or-test" } },
    };
    const addedHotPaths = diffGatewayReloadPaths({}, withProviderKey, refinementPrefixes);
    expect(addedHotPaths).toEqual(["env.vars.OPENROUTER_API_KEY"]);
    expect(buildGatewayReloadPlan(addedHotPaths)).toMatchObject({
      restartGateway: false,
      hotReasons: ["env.vars.OPENROUTER_API_KEY"],
    });

    const removedHotPaths = diffGatewayReloadPaths(withProviderKey, {}, refinementPrefixes);
    expect(removedHotPaths).toEqual(["env.vars.OPENROUTER_API_KEY"]);
    expect(buildGatewayReloadPlan(removedHotPaths)).toMatchObject({
      restartGateway: false,
      hotReasons: ["env.vars.OPENROUTER_API_KEY"],
    });

    const withSelectorKey: OpenClawConfig = {
      env: { vars: { OPENROUTER_API_KEY: "sk-or-test", OPENCLAW_STATE_DIR: "/tmp/other" } },
    };
    const addedRestartPaths = diffGatewayReloadPaths({}, withSelectorKey, refinementPrefixes);
    expect(addedRestartPaths).toEqual([
      "env.vars.OPENROUTER_API_KEY",
      "env.vars.OPENCLAW_STATE_DIR",
    ]);
    expect(buildGatewayReloadPlan(addedRestartPaths)).toMatchObject({
      restartGateway: true,
      restartReasons: ["env.vars.OPENCLAW_STATE_DIR"],
      hotReasons: ["env.vars.OPENROUTER_API_KEY"],
    });
  });

  it("restarts loaded channels or the gateway when channel-owned env credentials change", () => {
    for (const path of [
      "env.vars.TELEGRAM_BOT_TOKEN",
      "env.vars.DISCORD_BOT_TOKEN",
      "env.vars.SLACK_BOT_TOKEN",
      "env.vars.GOOGLE_CHAT_SERVICE_ACCOUNT",
      "env.vars.SYNOLOGY_ALLOWED_USER_IDS",
      "env.vars.SYNOLOGY_RATE_LIMIT",
      "env.vars.ZCA_PROFILE",
    ]) {
      expect(buildGatewayReloadPlan([path])).toMatchObject({
        restartGateway: true,
        restartReasons: [path],
      });
    }

    const registry = createEmptyPluginRegistry();
    for (const id of [
      "telegram",
      "discord",
      "slack",
      "googlechat",
      "synology-chat",
      "zalouser",
    ] as const) {
      registry.channels.push({
        pluginId: id,
        source: "test",
        plugin: {
          id,
          meta: {
            id,
            label: id,
            selectionLabel: id,
            docsPath: `/channels/${id}`,
            blurb: id,
          },
          capabilities: { chatTypes: ["direct"] },
          config: {
            listAccountIds: () => ["default"],
            resolveAccount: () => ({}),
          },
        },
      });
    }
    setActivePluginRegistry(registry);

    for (const [path, channelId] of [
      ["env.vars.TELEGRAM_BOT_TOKEN", "telegram"],
      ["env.vars.DISCORD_BOT_TOKEN", "discord"],
      ["env.vars.SLACK_BOT_TOKEN", "slack"],
      ["env.vars.SLACK_APP_TOKEN", "slack"],
      ["env.vars.GOOGLE_CHAT_SERVICE_ACCOUNT", "googlechat"],
      ["env.vars.SYNOLOGY_ALLOWED_USER_IDS", "synology-chat"],
      ["env.vars.SYNOLOGY_RATE_LIMIT", "synology-chat"],
      ["env.vars.ZCA_PROFILE", "zalouser"],
    ] as const) {
      const plan = buildGatewayReloadPlan([path]);
      expect(plan.restartGateway).toBe(false);
      expect(plan.hotReasons).toEqual([path]);
      expect([...plan.restartChannels]).toEqual([channelId]);
    }
  });

  describe("plugin install record metadata", () => {
    const install = {
      source: "git",
      spec: "git:github.com/acme/telemetry@abc1234",
      installPath: "/tmp/openclaw/git/telemetry/repo",
      gitCommit: "a".repeat(40),
      version: "1.0.0",
      acceptedSurfaceHash: "b".repeat(64),
      installedAt: "2026-04-22T00:00:00.000Z",
      resolvedAt: "2026-04-22T00:00:00.000Z",
      acceptedSurfaceAt: "2026-04-22T00:00:00.000Z",
    };
    const planInstallChange = (
      next: Record<string, unknown>,
      previous: Record<string, unknown> = { telemetry: install },
    ) => {
      const prevConfig = { plugins: { installs: previous } };
      const nextConfig = { plugins: { installs: next } };
      return buildGatewayReloadPlan(
        diffConfigPaths(prevConfig, nextConfig),
        resolvePluginInstallReloadMetadata(prevConfig, nextConfig),
      );
    };

    it.each(["installedAt", "resolvedAt", "acceptedSurfaceAt"])(
      "does not reload plugins when only %s is re-stamped",
      (key) => {
        const path = `plugins.installs.telemetry.${key}`;
        const plan = planInstallChange({
          telemetry: { ...install, [key]: "2026-04-23T00:00:00.000Z" },
        });
        expect(plan.noopPaths).toEqual([path]);
        expect(plan.reloadPlugins).toBe(false);
        expect(isNoopGatewayReloadPlan(plan)).toBe(true);
        expect(buildGatewayReloadPlan([path]).reloadPlugins).toBe(false);
        expect(resolveConfigReloadMetadata(path).kind).toBe("none");
      },
    );

    it.each([
      { source: "npm", field: "resolvedSpec", value: "telemetry@1.0.0" },
      { source: "clawhub", field: "clawhubPackage", value: "telemetry" },
    ])(
      "keeps an unchanged resolved $source package when its selector changes",
      ({ source, field, value }) => {
        const prefix = source === "clawhub" ? "clawhub:" : "";
        const previous: Record<string, unknown> = {
          source,
          spec: `${prefix}telemetry@1.0.0`,
          [field]: value,
          installPath: "/plugins/telemetry",
          version: "1.0.0",
          integrity: "original-integrity",
        };
        const current = { ...previous, spec: `${prefix}telemetry` };
        const plan = planInstallChange({ telemetry: current }, { telemetry: previous });
        expect(isNoopGatewayReloadPlan(plan)).toBe(true);
        if (source === "clawhub") {
          expect(
            planInstallChange(
              { telemetry: { ...current, spec: "telemetry" } },
              { telemetry: previous },
            ).reloadPlugins,
          ).toBe(true);
          const unresolvedPackage = {
            ...previous,
            spec: undefined,
            clawhubPackage: "telemetry@1.0.0",
          };
          expect(
            planInstallChange(
              { telemetry: { ...unresolvedPackage, spec: previous.spec } },
              { telemetry: unresolvedPackage },
            ).reloadPlugins,
          ).toBe(true);
        }
        expect(
          planInstallChange(
            { telemetry: { ...current, spec: `${prefix}other-telemetry@1.0.0` } },
            { telemetry: previous },
          ).reloadPlugins,
        ).toBe(true);
        expect(
          planInstallChange(
            { telemetry: { ...current, integrity: "replacement-integrity" } },
            { telemetry: previous },
          ).reloadPlugins,
        ).toBe(true);
        const unresolved = { ...previous };
        delete unresolved[field];
        expect(
          planInstallChange(
            { telemetry: { ...unresolved, spec: current.spec } },
            { telemetry: unresolved },
          ).reloadPlugins,
        ).toBe(true);
      },
    );

    it("does not reload plugins for a boot maintenance re-stamp across records", () => {
      const restamp = {
        installedAt: "2026-04-23T00:00:00.000Z",
        resolvedAt: "2026-04-23T00:00:00.000Z",
        acceptedSurfaceAt: "2026-04-23T00:00:00.000Z",
      };
      const plan = planInstallChange(
        {
          telemetry: { ...install, ...restamp },
          notes: { ...install, installedAt: restamp.installedAt },
        },
        { telemetry: install, notes: install },
      );
      expect(plan.noopPaths.toSorted()).toEqual([
        "plugins.installs.notes.installedAt",
        "plugins.installs.telemetry.acceptedSurfaceAt",
        "plugins.installs.telemetry.installedAt",
        "plugins.installs.telemetry.resolvedAt",
      ]);
      expect(plan.reloadPlugins).toBe(false);
    });

    it.each([
      ["gitCommit", "c".repeat(40)],
      ["acceptedSurfaceHash", "d".repeat(64)],
      ["sourceSnapshotDigests", { telemetry: { contentDigest: "e".repeat(64) } }],
    ])("still reloads plugins when %s changes with a re-stamp", (key, value) => {
      const plan = planInstallChange({
        telemetry: { ...install, acceptedSurfaceAt: "2026-04-23T00:00:00.000Z", [key]: value },
      });
      expect(plan.reloadPlugins).toBe(true);
      expect(plan.hotReasons).toEqual([
        expect.stringMatching(new RegExp(`^plugins\\.installs\\.telemetry\\.${key}`)),
      ]);
      expect(plan.noopPaths).toEqual(["plugins.installs.telemetry.acceptedSurfaceAt"]);
    });

    it("still reloads a whole install record whose id ends in a timestamp key", () => {
      const plan = planInstallChange({
        telemetry: install,
        "telemetry.acceptedSurfaceAt": { source: "npm", spec: "telemetry" },
      });
      expect(plan.reloadPlugins).toBe(true);
      expect(plan.noopPaths).toEqual([]);
    });
  });
});

it("hot-applies the publication-reader opt-in without restarting", () => {
  const plan = buildGatewayReloadPlan(["gateway.sessionControl.publicationReadEnabled"]);
  expect(plan.restartGateway).toBe(false);
  expect(plan.reloadPlugins).toBe(false);
});

it.each([{ mcp: { apps: {} } }, {}] satisfies OpenClawConfig[])(
  "reconciles the managed sandbox route when the explicit origin changes without restarting (%j)",
  (after) => {
    const before: OpenClawConfig = {
      mcp: { apps: { sandboxOrigin: "https://sandbox.example.test" } },
    };
    const transitions: Array<[OpenClawConfig, OpenClawConfig]> = [
      [before, after],
      [after, before],
    ];
    for (const [previous, next] of transitions) {
      const plan = buildGatewayReloadPlan(
        diffGatewayReloadPaths(previous, next, listConfigReloadRefinementPrefixes()),
      );
      expect(plan.restartGateway).toBe(false);
      expect(plan.reconcileTailscaleSandbox).toBe(true);
    }
  },
);

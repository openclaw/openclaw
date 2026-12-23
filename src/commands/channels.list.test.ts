import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stripAnsi } from "../../packages/terminal-core/src/ansi.js";
import type { ChannelPluginCatalogEntry } from "../channels/plugins/catalog.js";
import type { ChannelPlugin } from "../channels/plugins/types.plugin.js";
import type { ChannelAccountSnapshot } from "../channels/plugins/types.public.js";
import { makeCatalogEntry, makeMeta } from "../flows/channel-setup.test-helpers.js";
import type { resolvePluginControlPlaneWorkspace } from "../plugins/control-plane-workspace.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import { createTestConfigSnapshot, createTestRuntime } from "./test-runtime-config-helpers.js";

const mocks = vi.hoisted(() => ({
  metadataSnapshot: {
    plugins: [],
    index: { plugins: [] },
    discovery: { candidates: [], diagnostics: [] },
  },
  readConfigFileSnapshot: vi.fn(),
  resolveCommandConfigWithSecrets: vi.fn(async ({ config }: { config: unknown }) => ({
    resolvedConfig: config,
    effectiveConfig: config,
    diagnostics: [],
  })),
  listReadOnlyChannelPluginsForConfig: vi.fn<() => ChannelPlugin[]>(() => []),
  resolveChannelAccountSnapshot: vi.fn(),
  listTrustedChannelPluginCatalogEntries: vi.fn<() => ChannelPluginCatalogEntry[]>(() => []),
  listPluginContributionIds: vi.fn<() => readonly string[]>(() => []),
  resolveMissingOfficialExternalChannelPluginRepairHints: vi.fn(),
  callGateway: vi.fn(),
  resolvePluginControlPlaneWorkspace: vi.fn<typeof resolvePluginControlPlaneWorkspace>(() => ({
    workspaceDir: "/tmp/workspace",
    workspaceScope: "selected",
  })),
  resolvePluginMetadataSnapshot: vi.fn(),
}));

vi.mock("../config/config.js", () => ({
  readConfigFileSnapshot: mocks.readConfigFileSnapshot,
}));

vi.mock("../cli/command-config-resolution.js", () => ({
  resolveCommandConfigWithSecrets: mocks.resolveCommandConfigWithSecrets,
}));

vi.mock("../gateway/call.js", () => ({
  callGateway: mocks.callGateway,
}));

vi.mock("../plugins/plugin-metadata-snapshot.js", () => ({
  resolvePluginMetadataSnapshot: mocks.resolvePluginMetadataSnapshot,
}));

vi.mock("../plugins/control-plane-workspace.js", () => ({
  resolvePluginControlPlaneWorkspace: mocks.resolvePluginControlPlaneWorkspace,
}));

vi.mock("../cli/command-secret-targets.js", () => ({
  getChannelsCommandSecretTargetIds: () => new Set<string>(),
}));

// mock-isolation: Supply exact channel plugins without plugin discovery or saved-auth probes.
vi.mock("../channels/plugins/read-only.js", () => ({
  listReadOnlyChannelPluginsForConfigAsync: mocks.listReadOnlyChannelPluginsForConfig,
}));

vi.mock("../channels/plugins/status.js", () => ({
  resolveChannelAccountSnapshot: mocks.resolveChannelAccountSnapshot,
}));

vi.mock("./channel-setup/trusted-catalog.js", () => ({
  listTrustedChannelPluginCatalogEntries: mocks.listTrustedChannelPluginCatalogEntries,
}));

vi.mock("../plugins/plugin-registry.js", () => ({
  listPluginContributionIds: mocks.listPluginContributionIds,
}));

vi.mock("../plugins/official-external-plugin-repair-hints.js", () => ({
  resolveMissingOfficialExternalChannelPluginRepairHints:
    mocks.resolveMissingOfficialExternalChannelPluginRepairHints,
}));

import { expectText } from "../test-utils/text-assertions.js";
import { channelsListCommand } from "./channels/list.js";

function createMockChannelPlugin(overrides: {
  id?: string;
  label?: string;
  accountIds?: string[];
}): ChannelPlugin {
  const id = overrides.id ?? "telegram";
  return {
    id,
    meta: makeMeta(id, overrides.label ?? "Telegram", { blurb: overrides.label ?? "Telegram" }),
    capabilities: { chatTypes: ["direct"] },
    config: {
      listAccountIds: () => overrides.accountIds ?? [],
      resolveAccount: () => ({}),
    },
  };
}

function createCatalogEntry(id: string, label: string): ChannelPluginCatalogEntry {
  return makeCatalogEntry(id, label, {
    pluginId: `@openclaw/${id}`,
    meta: makeMeta(id, label, { blurb: label }),
  });
}

function useDiscordAccount(
  credentials: Partial<ChannelAccountSnapshot> = { configured: false, tokenSource: "none" },
) {
  mocks.listReadOnlyChannelPluginsForConfig.mockReturnValue([
    createMockChannelPlugin({ id: "discord", label: "Discord", accountIds: ["default"] }),
  ]);
  mocks.resolveChannelAccountSnapshot.mockResolvedValue({
    accountId: "default",
    enabled: true,
    ...credentials,
  });
}

function loggedText(runtime: ReturnType<typeof createTestRuntime>): string {
  const value = runtime.log.mock.calls[0]?.[0];
  if (typeof value !== "string") {
    throw new Error("expected runtime log text");
  }
  return value;
}

describe("channels list", () => {
  const runtime = createTestRuntime();
  afterEach(() => vi.unstubAllEnvs());

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.readConfigFileSnapshot.mockReset().mockResolvedValue(createTestConfigSnapshot({}));
    mocks.listReadOnlyChannelPluginsForConfig.mockReset();
    mocks.resolveChannelAccountSnapshot.mockReset();
    mocks.listTrustedChannelPluginCatalogEntries.mockReset();
    mocks.listPluginContributionIds.mockReset();
    mocks.resolveMissingOfficialExternalChannelPluginRepairHints.mockReset();
    mocks.resolveMissingOfficialExternalChannelPluginRepairHints.mockReturnValue([]);
    mocks.callGateway.mockReset();
    mocks.callGateway.mockRejectedValue(new Error("gateway unavailable"));
    mocks.resolvePluginControlPlaneWorkspace.mockReset();
    mocks.resolvePluginMetadataSnapshot.mockReturnValue(mocks.metadataSnapshot);
  });

  it("keeps shared inventory when an explicit multi-agent roster has no system owner", async () => {
    const config = {
      agents: {
        ownership: "explicit" as const,
        entries: { main: {}, research: {} },
      },
    };
    mocks.resolvePluginControlPlaneWorkspace.mockReturnValue({
      workspaceScope: "omitted",
      diagnostic: {
        level: "warn",
        code: "workspace-scope-omitted",
        message: "Workspace plugin discovery was skipped for this explicit roster.",
      },
    });
    mocks.listTrustedChannelPluginCatalogEntries.mockReturnValue([
      createCatalogEntry("qqbot", "QQ Bot"),
    ]);
    mocks.listPluginContributionIds.mockReturnValue(["qqbot"]);
    mocks.readConfigFileSnapshot.mockResolvedValue(createTestConfigSnapshot(config));

    await channelsListCommand({ all: true, json: true }, runtime);

    const payload = JSON.parse(loggedText(runtime)) as {
      chat: Record<string, { installed: boolean }>;
      diagnostics?: Array<{ code?: string }>;
    };
    expect(payload.chat.qqbot?.installed).toBe(true);
    expect(payload.diagnostics).toContainEqual(
      expect.objectContaining({ code: "workspace-scope-omitted" }),
    );
  });

  it("sanitizes channel labels only in terminal output", async () => {
    const control = "\u001B]0;channels-list-injection\u0007";
    const accountId = `${control}default\nforged-row`;
    const channelLabel = `${control}Telegram 🦞\r\nAdmin`;
    const accountName = `${control}Primary\tAccount`;
    mocks.listReadOnlyChannelPluginsForConfig.mockReturnValue([
      createMockChannelPlugin({ label: channelLabel, accountIds: [accountId] }),
    ]);
    mocks.resolveChannelAccountSnapshot.mockResolvedValue({
      accountId,
      name: accountName,
      configured: true,
      enabled: true,
    });
    const config = { channels: { telegram: { accounts: { [accountId]: {} } } } };
    mocks.readConfigFileSnapshot.mockResolvedValue(createTestConfigSnapshot(config));

    const textRuntime = createTestRuntime();
    await channelsListCommand({}, textRuntime);

    const textOutput = loggedText(textRuntime);
    expectText(textOutput, [], ["\u001B", "\nforged-row"]);
    expectText(textOutput, ["Telegram 🦞\\r\\nAdmin", "\\nforged-row", "Primary\\tAccount"]);

    const jsonRuntime = createTestRuntime();
    await channelsListCommand({ json: true }, jsonRuntime);
    const payload = JSON.parse(loggedText(jsonRuntime)) as {
      chat?: Record<string, { accounts: string[] }>;
    };
    expect(payload.chat?.telegram?.accounts).toStrictEqual([accountId]);
  });

  it("sanitizes catalog-only channel labels in terminal output but not JSON", async () => {
    const control = "\u001B]0;catalog-injection\u0007\u001B[2J";
    const label = `${control}QQ Bot\r\nAdmin\tgroup`;
    mocks.listTrustedChannelPluginCatalogEntries.mockReturnValue([
      createCatalogEntry("qqbot", label),
    ]);

    const textRuntime = createTestRuntime();
    await channelsListCommand({ all: true }, textRuntime);

    const textOutput = loggedText(textRuntime);
    expectText(textOutput, [], ["\u001B", "\nAdmin"]);
    expect(textOutput).toContain("QQ Bot\\r\\nAdmin\\tgroup");
    expect(textOutput.replaceAll("\n", "")).not.toMatch(/\p{Cc}/u);

    const jsonRuntime = createTestRuntime();
    await channelsListCommand({ all: true, json: true }, jsonRuntime);
    const payload = JSON.parse(loggedText(jsonRuntime)) as {
      chat?: Record<string, { label: string }>;
    };
    expect(payload.chat?.qqbot?.label).toBe(label);
  });

  it("prefers reachable gateway account snapshots over command-local token state", async () => {
    useDiscordAccount();
    mocks.callGateway.mockResolvedValue({
      channelAccounts: {
        discord: [
          {
            accountId: "default",
            name: "clawsweeper",
            configured: true,
            tokenSource: "env",
            tokenStatus: "available",
            enabled: true,
          },
          { accountId: "ops", name: "operator", configured: true, tokenSource: "env" },
        ],
      },
    });

    await channelsListCommand({ all: true }, runtime);

    expect(mocks.callGateway).toHaveBeenCalledWith({
      method: "channels.status",
      params: { probe: false, timeoutMs: 5000 },
      timeoutMs: 5000,
    });
    const output = stripAnsi(loggedText(runtime));
    const accountLines = output.split("\n").filter((line) => line.startsWith("- Discord "));
    expect(accountLines).toHaveLength(2);
    expect(accountLines[0]).toContain("Discord default (clawsweeper):");
    expect(accountLines[1]).toContain("Discord ops (operator):");
    expectText(output, ["token=env"], ["not configured", "token=none"]);
  });

  it("falls back to command-local account snapshots when gateway status is unavailable", async () => {
    useDiscordAccount();

    await channelsListCommand({ all: true }, runtime);

    const output = stripAnsi(loggedText(runtime));
    expectText(output, ["Discord default:", "not configured", "token=none"]);

    runtime.log.mockClear();
    const scope = new AsyncWorkScope();
    const reason = new Error("channels list interrupted");
    mocks.callGateway.mockImplementation(async () => {
      scope.beginClose(reason);
      throw new Error("gateway unavailable");
    });
    await expect(scope.run(() => channelsListCommand({ all: true }, runtime))).rejects.toBe(reason);
    expect(runtime.log).not.toHaveBeenCalled();
    await scope.drain();
  });

  it("marks configured-but-unavailable credential sources in text output", async () => {
    useDiscordAccount({
      configured: true,
      tokenSource: "config",
      tokenStatus: "configured_unavailable",
    });

    await channelsListCommand({ all: true }, runtime);

    const output = stripAnsi(loggedText(runtime));
    expectText(output, ["configured", "token=config-unavailable"]);
  });

  it("default output shows recovery for a missing plugin with env credentials", async () => {
    mocks.listTrustedChannelPluginCatalogEntries.mockReturnValue([
      createCatalogEntry("mattermost", "Mattermost"),
    ]);
    const actual = await vi.importActual<
      typeof import("../plugins/official-external-plugin-repair-hints.js")
    >("../plugins/official-external-plugin-repair-hints.js");
    mocks.resolveMissingOfficialExternalChannelPluginRepairHints.mockImplementation(
      actual.resolveMissingOfficialExternalChannelPluginRepairHints,
    );
    vi.stubEnv("MATTERMOST_URL", "https://mattermost.example.test");
    vi.stubEnv("MATTERMOST_BOT_TOKEN", "test-token");

    await channelsListCommand({}, runtime);

    const output = stripAnsi(loggedText(runtime));
    expect(output).toContain("Mattermost");
    expect(output).toContain("not installed");
    expect(output).toContain("configured");
    expect(output).toContain("disabled");
    expect(output).toContain(
      "run openclaw plugins install npm:@openclaw/mattermost or openclaw doctor --fix",
    );
    expect(output).not.toContain("no configured chat channels");
  });

  it("--all surfaces bundled-but-unconfigured plugins with installed=true / not configured", async () => {
    mocks.listReadOnlyChannelPluginsForConfig.mockReturnValue([
      createMockChannelPlugin({ id: "discord", label: "Discord", accountIds: [] }),
    ]);
    mocks.resolveChannelAccountSnapshot.mockResolvedValue({
      accountId: "default",
      configured: false,
      enabled: false,
    });

    await channelsListCommand({}, runtime);
    const noAllOutput = stripAnsi(loggedText(runtime));
    expect(noAllOutput).not.toContain("Discord default:");

    runtime.log.mockClear();
    await channelsListCommand({ all: true }, runtime);
    const allOutput = stripAnsi(loggedText(runtime));
    expectText(allOutput, ["Discord default:", "installed", "not configured", "disabled"]);
  });

  it("--all JSON exposes 'origin' tag (configured / available / installable)", async () => {
    mocks.listReadOnlyChannelPluginsForConfig.mockReturnValue([
      createMockChannelPlugin({ id: "telegram", accountIds: ["default"] }),
      createMockChannelPlugin({ id: "discord", label: "Discord", accountIds: [] }),
    ]);
    mocks.listTrustedChannelPluginCatalogEntries.mockReturnValue([
      { ...createCatalogEntry("qqbot", "QQ Bot"), officialDocsPath: "/channels/qqbot" },
      { ...createCatalogEntry("telegram", "Telegram"), officialDocsPath: "/channels/telegram" },
    ]);
    mocks.listPluginContributionIds.mockReturnValue(["telegram"]);
    mocks.readConfigFileSnapshot.mockResolvedValue(
      createTestConfigSnapshot({
        channels: {
          telegram: { accounts: { default: { botToken: "x:y" } } },
        },
      }),
    );

    await channelsListCommand({ json: true, all: true }, runtime);

    const payload = JSON.parse(loggedText(runtime)) as {
      chat: Record<string, { origin: string; installed: boolean }>;
    };
    expect(payload.chat.telegram?.origin).toBe("configured");
    expect(payload.chat.telegram?.installed).toBe(true);
    expect(payload.chat.discord?.origin).toBe("available");
    expect(payload.chat.discord?.installed).toBe(true);
    expect(payload.chat.qqbot?.origin).toBe("installable");
    expect(payload.chat.qqbot?.installed).toBe(false);
    expect(payload.chat.telegram).toMatchObject({
      label: "Telegram",
      docsPath: "/channels/telegram",
    });
    expect(payload.chat.qqbot).toMatchObject({ label: "QQ Bot", docsPath: "/channels/qqbot" });
    expect(payload.chat.discord).toMatchObject({ label: "Discord" });
    expect(payload.chat.discord).not.toHaveProperty("docsPath");
  });

  it("keeps saved accounts listed when their channel is disabled", async () => {
    mocks.listTrustedChannelPluginCatalogEntries.mockReturnValue([
      { ...createCatalogEntry("telegram", "Telegram"), officialDocsPath: "/channels/telegram" },
    ]);
    mocks.listPluginContributionIds.mockReturnValue(["telegram"]);
    mocks.readConfigFileSnapshot.mockResolvedValue(
      createTestConfigSnapshot({
        channels: {
          telegram: {
            enabled: false,
            accounts: {
              work: { botToken: "synthetic-work" },
              spare: { botToken: "synthetic-spare", name: "Spare bot" },
            },
          },
        },
      }),
    );

    const textRuntime = createTestRuntime();
    await channelsListCommand({}, textRuntime);
    const textOutput = stripAnsi(loggedText(textRuntime));
    expect(textOutput).toContain("Telegram spare (Spare bot):");
    expect(textOutput).toContain("Telegram work:");
    expect(textOutput).not.toContain("no configured chat channels");
    const disabledAccountLines = textOutput
      .split("\n")
      .filter((line) => line.startsWith("- Telegram "));
    expect(disabledAccountLines).toHaveLength(2);
    for (const line of disabledAccountLines) {
      expect(line).toContain("installed");
      expect(line).toContain("configured");
      expect(line).toContain("disabled");
    }

    const expectedJson = {
      accounts: ["spare", "work"],
      label: "Telegram",
      docsPath: "/channels/telegram",
      installed: true,
      origin: "configured",
    };
    for (const opts of [{ json: true }, { json: true, all: true }]) {
      const jsonRuntime = createTestRuntime();
      await channelsListCommand(opts, jsonRuntime);
      expect(JSON.parse(loggedText(jsonRuntime))).toEqual({
        chat: { telegram: expectedJson },
      });
    }
  });

  it("includes a saved top-level default account alongside named accounts when disabled", async () => {
    mocks.listTrustedChannelPluginCatalogEntries.mockReturnValue([
      { ...createCatalogEntry("telegram", "Telegram"), officialDocsPath: "/channels/telegram" },
    ]);
    mocks.listPluginContributionIds.mockReturnValue(["telegram"]);
    mocks.readConfigFileSnapshot.mockResolvedValue(
      createTestConfigSnapshot({
        channels: {
          telegram: {
            enabled: false,
            botToken: "synthetic-default",
            accounts: { work: { botToken: "synthetic-work" } },
          },
        },
      }),
    );

    const jsonRuntime = createTestRuntime();
    await channelsListCommand({ json: true }, jsonRuntime);
    expect(JSON.parse(loggedText(jsonRuntime))).toEqual({
      chat: {
        telegram: {
          accounts: ["default", "work"],
          label: "Telegram",
          docsPath: "/channels/telegram",
          installed: true,
          origin: "configured",
        },
      },
    });

    const textRuntime = createTestRuntime();
    await channelsListCommand({}, textRuntime);
    const textOutput = stripAnsi(loggedText(textRuntime));
    expect(textOutput).toContain("Telegram default:");
    expect(textOutput).toContain("Telegram work:");
  });

  it("does not invent disabled default accounts from metadata or policy-only settings", async () => {
    mocks.listTrustedChannelPluginCatalogEntries.mockReturnValue([
      createCatalogEntry("msteams", "Microsoft Teams"),
      createCatalogEntry("telegram", "Telegram"),
    ]);
    mocks.listPluginContributionIds.mockReturnValue(["msteams", "telegram"]);
    mocks.readConfigFileSnapshot.mockResolvedValue(
      createTestConfigSnapshot({
        channels: {
          msteams: { enabled: false, legacyWebhook: false },
          telegram: { enabled: false, dmPolicy: "open", allowFrom: ["*"] },
        },
      }),
    );

    const jsonRuntime = createTestRuntime();
    await channelsListCommand({ json: true }, jsonRuntime);
    expect(JSON.parse(loggedText(jsonRuntime))).toEqual({ chat: {} });

    const textRuntime = createTestRuntime();
    await channelsListCommand({}, textRuntime);
    expect(stripAnsi(loggedText(textRuntime))).toContain("no configured chat channels");
  });

  it("reports a missing channel plugin as not installed for disabled saved accounts", async () => {
    mocks.listTrustedChannelPluginCatalogEntries.mockReturnValue([]);
    mocks.listPluginContributionIds.mockReturnValue([]);
    mocks.readConfigFileSnapshot.mockResolvedValue(
      createTestConfigSnapshot({
        channels: {
          telegram: {
            enabled: false,
            accounts: { work: { botToken: "synthetic-work" } },
          },
        },
      }),
    );

    const jsonRuntime = createTestRuntime();
    await channelsListCommand({ json: true }, jsonRuntime);
    expect(JSON.parse(loggedText(jsonRuntime))).toEqual({
      chat: {
        telegram: {
          accounts: ["work"],
          label: "telegram",
          installed: false,
          origin: "configured",
        },
      },
    });

    const textRuntime = createTestRuntime();
    await channelsListCommand({}, textRuntime);
    const textOutput = stripAnsi(loggedText(textRuntime));
    const line = textOutput.split("\n").find((entry) => entry.startsWith("- telegram work:"));
    expect(line).toBeDefined();
    expect(line).toContain("not installed");
  });

  it("does not restore disabled channels without saved account config from env", async () => {
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "synthetic-env-token");
    mocks.listTrustedChannelPluginCatalogEntries.mockReturnValue([
      createCatalogEntry("telegram", "Telegram"),
    ]);
    mocks.listPluginContributionIds.mockReturnValue(["telegram"]);
    mocks.readConfigFileSnapshot.mockResolvedValue(
      createTestConfigSnapshot({ channels: { telegram: { enabled: false } } }),
    );

    const jsonRuntime = createTestRuntime();
    await channelsListCommand({ json: true }, jsonRuntime);
    expect(JSON.parse(loggedText(jsonRuntime))).toEqual({ chat: {} });

    const textRuntime = createTestRuntime();
    await channelsListCommand({}, textRuntime);
    expect(stripAnsi(loggedText(textRuntime))).toContain("no configured chat channels");
  });
});

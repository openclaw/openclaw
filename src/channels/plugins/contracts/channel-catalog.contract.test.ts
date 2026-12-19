import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { isAgentToolExecutionAvailable } from "../../../agents/agent-tool-availability.js";
import { createOpenClawCodingToolsInternalAsync } from "../../../agents/agent-tools.js";
import { resolveRuntimeChannelPromptContext } from "../../../agents/runtime-capabilities.js";
import { buildAgentSystemPrompt } from "../../../agents/system-prompt.js";
import { createBaseOnlyToolConstructionPlan } from "../../../agents/test-helpers/tool-construction-plan.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../../../config/io.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { isPrereleaseSemverVersion } from "../../../infra/npm-registry-spec.js";
import {
  resetPluginRuntimeStateForTest,
  setActivePluginRegistry,
} from "../../../plugins/runtime.js";
import { createTestRegistry } from "../../../test-utils/channel-plugins.js";
import { getBundledChannelPluginAsync } from "./test-helpers/bundled-channel-plugin-loader.js";
import {
  describeBundledMetadataOnlyChannelCatalogContract,
  describeChannelCatalogEntryContract,
  describeOfficialFallbackChannelCatalogContract,
} from "./test-helpers/channel-plugin-catalog-contract-suites.js";

async function registerChannels(ids: string) {
  const channels = await Promise.all(
    ids.split(" ").map(async (pluginId) => {
      const plugin = await getBundledChannelPluginAsync(pluginId);
      assert(plugin, `Missing bundled channel plugin for ${pluginId}`);
      return { pluginId, plugin, source: "test" };
    }),
  );
  setActivePluginRegistry(createTestRegistry(channels));
  return channels;
}

afterEach(() => {
  resetPluginRuntimeStateForTest();
  clearRuntimeConfigSnapshot();
});

for (const [channelId, npmSpec, alias] of [
  ["msteams", "@openclaw/msteams", "teams"],
  ["wecom", "@wecom/wecom-openclaw-plugin@2026.7.2", "wework"],
  ["yuanbao", "openclaw-plugin-yuanbao@2.18.2", "yb"],
  ["openclaw-zaloclawbot", "@zalo-platforms/openclaw-zaloclawbot@0.1.4", "zaloclawbot"],
] as const) {
  describeChannelCatalogEntryContract({ channelId, npmSpec, alias });
}

const whatsappPackageJson = JSON.parse(
  fs.readFileSync(path.join(process.cwd(), "extensions", "whatsapp", "package.json"), "utf8"),
) as {
  name?: string;
  version?: string;
  openclaw?: { install?: { npmSpec?: string } };
};
const whatsappNpmSpec = whatsappPackageJson.openclaw?.install?.npmSpec ?? whatsappPackageJson.name;
const whatsappVersion = whatsappPackageJson.version;
if (!whatsappNpmSpec || !whatsappVersion) {
  throw new Error("missing package metadata for whatsapp");
}
const whatsappCatalog = {
  pluginId: "whatsapp",
  channelId: "whatsapp",
  packageName: "@openclaw/whatsapp",
  npmSpec: "@openclaw/whatsapp",
  meta: {
    id: "whatsapp",
    label: "WhatsApp",
    selectionLabel: "WhatsApp (QR link)",
    detailLabel: "WhatsApp Web",
    docsPath: "/channels/whatsapp",
    blurb: "works with your own number; recommend a separate phone + eSIM.",
  },
};
describeBundledMetadataOnlyChannelCatalogContract({ ...whatsappCatalog, defaultChoice: "npm" });
describeOfficialFallbackChannelCatalogContract({
  ...whatsappCatalog,
  npmSpec: isPrereleaseSemverVersion(whatsappVersion)
    ? `${whatsappNpmSpec}@${whatsappVersion}`
    : whatsappNpmSpec,
  externalNpmSpec: "@vendor/whatsapp-fork",
  externalLabel: "WhatsApp Fork",
});

const config: OpenClawConfig = {
  agents: { entries: { main: {} } },
  plugins: { enabled: false },
  tools: { allow: ["ask_user"] },
};

it.each([
  { messageChannel: "webchat", available: true },
  { messageChannel: "discord", available: true },
  { messageChannel: "slack", available: true },
  { messageChannel: "telegram", available: true },
  { messageChannel: "whatsapp", available: false },
  { messageChannel: "imessage", available: false },
  { messageChannel: "signal", available: false },
  { messageChannel: "mattermost", available: false },
  { messageChannel: "unknown-channel", available: false },
  { messageChannel: "webchat", available: false, deny: true },
])(
  "uses the inbound $messageChannel capability (available: $available, deny: $deny)",
  async ({ messageChannel, available, deny }) => {
    setRuntimeConfigSnapshot(config);
    await registerChannels("discord imessage mattermost signal slack telegram whatsapp");
    const tools = await createOpenClawCodingToolsInternalAsync({
      config: deny ? { ...config, tools: { allow: ["ask_user"], deny: ["ask_user"] } } : config,
      sessionKey: "agent:main:run",
      messageChannel,
      messageProvider: "discord",
      toolConstructionPlan: {
        includeBaseCodingTools: false,
        includeShellTools: false,
        includeChannelTools: false,
        includeOpenClawTools: true,
        includePluginTools: false,
      },
    });
    const askUser = tools.find((tool) => tool.name === "ask_user");
    expect(askUser !== undefined).toBe(!deny);
    expect(askUser !== undefined && isAgentToolExecutionAvailable(askUser)).toBe(available);
  },
);
it.each([
  ["work", "oc_shared", ["read"], undefined],
  ["personal", "oc_shared", ["write"], undefined],
  ["WORK", "oc_shared", ["read"], undefined],
  ["work", "oc_upper", ["write"], undefined],
  ["work", "oc_missing", ["read"], undefined],
  ["inherited", "oc_shared", ["read", "write"], undefined],
  ["default", "oc_shared", ["read", "write"], undefined],
  [undefined, "oc_shared", ["read", "write"], undefined],
  ["work", "oc_team", ["read", "edit"], { accounts: { Work: { groups: {} } } }],
  [
    "work",
    "oc_mention",
    ["read", "write"],
    { accounts: { Work: { groups: { oc_mention: { requireMention: true } } } } },
  ],
  [
    "work",
    "oc_parent:topic:om_topic",
    ["read"],
    {
      groups: undefined,
      accounts: {
        Work: {
          groups: {
            oc_parent: { tools: { allow: ["read"] } },
            "*": { tools: { allow: ["write"] } },
          },
        },
      },
    },
  ],
  [
    "work",
    "oc_parent:topic:om_topic:sender:ou_sender",
    ["read"],
    {
      groups: undefined,
      accounts: {
        Work: {
          groups: {
            "oc_parent:topic:om_topic": { tools: { allow: ["read"] } },
            oc_parent: { tools: { allow: ["write"] } },
            "*": { tools: { allow: ["edit"] } },
          },
        },
      },
    },
  ],
  [
    "work",
    "oc_inherited:topic:om_topic",
    ["read"],
    {
      groups: {
        oc_inherited: { tools: { allow: ["read", "write"] } },
        "*": { tools: { allow: ["read"] } },
      },
      accounts: { Work: {} },
    },
  ],
  [
    "work",
    "oc_mention_parent:topic:om_topic",
    ["read"],
    {
      groups: { oc_mention_parent: { tools: { allow: ["read"] } } },
      accounts: {
        Work: {
          groups: {
            "oc_mention_parent:topic:om_topic": { requireMention: true },
            "*": { tools: { allow: ["write"] } },
          },
        },
      },
    },
  ],
  [
    "work",
    "oc_fallback:topic:om_topic:sender:ou_sender",
    ["read"],
    {
      groups: undefined,
      accounts: {
        Work: {
          groups: {
            "oc_fallback:topic:om_topic:sender:ou_sender": { requireMention: true },
            "oc_fallback:topic:om_topic": { tools: { allow: ["read", "write"] } },
            "*": { tools: { allow: ["read"] } },
          },
        },
      },
    },
  ],
  [
    "work",
    "oc_empty_tools",
    ["read", "write"],
    { accounts: { Work: { groups: { oc_empty_tools: { tools: {} } } } } },
  ],
  [
    "work",
    "oc_empty_root:topic:om_topic",
    ["read"],
    {
      groups: {
        "oc_empty_root:topic:om_topic": { tools: {} },
        oc_empty_root: { tools: { allow: ["read"] } },
      },
      accounts: {
        Work: {
          groups: {
            "oc_empty_root:topic:om_topic": { requireMention: true },
            "*": { tools: { allow: ["write"] } },
          },
        },
      },
    },
  ],
  [
    "work",
    "oc_empty_allow",
    ["read", "edit", "write"],
    { accounts: { Work: { groups: { oc_empty_allow: { tools: { allow: [] } } } } } },
  ],
  [
    "work",
    "oc_empty_deny",
    ["read", "edit", "write"],
    { accounts: { Work: { groups: { oc_empty_deny: { tools: { deny: [] } } } } } },
  ],
  [
    "work",
    "oc_selected:topic:om_topic",
    ["read", "edit", "write"],
    {
      groups: undefined,
      accounts: {
        Work: {
          groups: {
            "oc_selected:topic:om_topic": { requireMention: true },
            oc_selected: { tools: { deny: ["write"] } },
          },
        },
      },
    },
  ],
  [
    "work",
    "oc_selected_empty:topic:om_topic",
    ["read", "edit", "write"],
    {
      groups: undefined,
      accounts: {
        Work: {
          groups: {
            "oc_selected_empty:topic:om_topic": { tools: {} },
            oc_selected_empty: { tools: { deny: ["write"] } },
          },
        },
      },
    },
  ],
] as const)(
  "limits Feishu coding tools for account %s in %s to %j",
  async (accountId, groupId, expectedTools, overrides) => {
    const cfg: OpenClawConfig = {
      ...config,
      tools: { allow: ["read", "write", "edit"] },
      channels: {
        feishu: {
          defaultAccount: overrides ? undefined : "personal",
          groups: {
            "*": { tools: { allow: ["read", "write"] } },
            OC_TEAM: { tools: { deny: ["write"] } },
          },
          accounts: {
            Work: {
              groups: {
                oc_shared: { tools: { allow: ["read"] } },
                OC_UPPER: { tools: { allow: ["write"] } },
                "*": { tools: { allow: ["read"] } },
              },
            },
            personal: { groups: { oc_shared: { tools: { allow: ["write"] } } } },
            inherited: {},
          },
          ...overrides,
        },
      },
    };
    setRuntimeConfigSnapshot(cfg);
    const [feishu] = await registerChannels("feishu");
    assert(feishu);
    const validation = feishu.plugin.configSchema?.runtime?.safeParse(cfg.channels?.feishu);
    expect(validation).toMatchObject({ success: true });
    const tools = await createOpenClawCodingToolsInternalAsync({
      config: cfg,
      sessionKey: `agent:main:feishu:group:${groupId}`,
      messageProvider: "feishu",
      agentAccountId: accountId,
      toolConstructionPlan: createBaseOnlyToolConstructionPlan(),
    });
    expect(tools.filter(isAgentToolExecutionAvailable).map((tool) => tool.name)).toEqual(
      expectedTools,
    );
  },
);

it.each([{ capabilities: undefined }, { capabilities: ["inlineButtons"] }])(
  "does not advertise unsupported callbacks with capabilities $capabilities",
  async ({ capabilities }) => {
    await registerChannels("feishu");
    const feishu = {
      enabled: true,
      appId: "cli_test",
      appSecret: "synthetic-secret",
      capabilities,
    };
    const context = resolveRuntimeChannelPromptContext({
      cfg: { channels: { feishu } },
      channel: "feishu",
    });
    const prompt = buildAgentSystemPrompt({
      workspaceDir: "/workspace",
      toolNames: ["message"],
      runtimeInfo: {
        channel: context.runtimeChannel,
        capabilities: context.runtimeCapabilities,
        customInlineButtonHint: context.customInlineButtonHint,
      },
      messageToolHints: context.messageToolHints,
    });
    expect(prompt).toContain("`ask_user`");
    expect(prompt).not.toContain("feishu.capabilities.inlineButtons");
    expect(prompt).not.toContain('"action":{"type":"callback"');
  },
);

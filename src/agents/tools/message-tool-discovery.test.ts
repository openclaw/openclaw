import { expectDefined } from "@openclaw/normalization-core";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listMessageActionDiscoveryChannels } from "../../channels/plugins/message-action-discovery.js";
import * as preparedCatalogModule from "../../plugins/prepared-message-tool-catalog.js";

const { readDeliveryMock, getChannelPluginMock, getBootstrapChannelPluginMock } = vi.hoisted(
  () => ({
    readDeliveryMock: vi.fn(),
    getChannelPluginMock: vi.fn(),
    getBootstrapChannelPluginMock: vi.fn(),
  }),
);

vi.mock("../../channels/plugins/bootstrap-registry.js", () => ({
  getBootstrapChannelPlugin: getBootstrapChannelPluginMock,
}));
vi.mock("../../config/sessions/delivery-info.js", () => ({
  readExactSessionDeliveryContext: readDeliveryMock,
}));
vi.mock("../../channels/plugins/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../channels/plugins/index.js")>()),
  getChannelPlugin: getChannelPluginMock,
}));

import type { PreparedMessageToolCatalog } from "../../channels/plugins/message-action-discovery.js";
import { resolveBundledChannelMessageToolDiscoveryAdapter } from "../../channels/plugins/message-tool-api.js";
import type {
  ChannelMessageActionDiscoveryContext,
  ChannelMessageToolDiscovery,
  ChannelMessageToolSchemaContribution,
  ChannelPlugin,
} from "../../channels/plugins/types.public.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { settlePreparedMessageToolCatalog } from "../../plugins/prepared-message-tool-catalog.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../plugins/runtime.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import {
  createChannelTestPluginBase,
  createTestRegistry,
} from "../../test-utils/channel-plugins.js";
import {
  buildMessageToolDescription,
  hasMessageToolSourceConversation,
  resolveEffectiveCurrentChannelContextForRequest,
  resolveMessageToolDiscoveryAsync,
  resolveMessageToolDiscovery,
  type MessageToolDiscoveryParams,
} from "./message-tool-discovery.js";

const canonicalSpace = "spaces/AAQA1bC2dEf";
const foldedSpace = "spaces/aaqa1bc2def";
const options = {
  currentChannelProvider: "webchat",
  agentSessionKey: `agent:main:googlechat:group:${foldedSpace}`,
};
const request = { config: {}, action: "send" as const, params: {} };
type DiscoveryChannel = PreparedMessageToolCatalog["channels"][number];
function channel(
  id: string,
  actions: ChannelMessageToolDiscovery["actions"],
  properties?: ChannelMessageToolSchemaContribution["properties"],
  capabilities?: ChannelMessageToolDiscovery["capabilities"],
) {
  return {
    id,
    reconcilesUnknownSend: false,
    actions: {
      describeMessageTool: () => ({
        actions,
        capabilities,
        ...(properties && { schema: { visibility: "all-configured", properties } }),
      }),
    },
  } satisfies DiscoveryChannel;
}
function catalog(channels: PreparedMessageToolCatalog["channels"]): PreparedMessageToolCatalog {
  return { version: 1, channels, getChannel: (id) => channels.find((entry) => entry.id === id) };
}
function discover(params: MessageToolDiscoveryParams) {
  const { actions, schema } = resolveMessageToolDiscovery(params);
  return {
    actions,
    schema,
    properties: expectDefined(asOptionalRecord(schema.properties), "message schema properties"),
    description: buildMessageToolDescription(actions),
  };
}

it.each([
  [undefined, false],
  [{ currentChannelProvider: "telegram" }, false],
  [{ currentChannelId: "123" }, false],
  [{ currentChannelProvider: "telegram", currentChannelId: "heartbeat" }, false],
  [{ currentChannelProvider: "telegram", currentChannelId: "channel:agent:main:main" }, false],
  [{ currentChannelProvider: "telegram", currentMessagingTarget: "123" }, true],
  [{ currentChannelProvider: "webchat", agentSessionKey: "agent:main:telegram:direct:123" }, true],
  [
    {
      currentChannelProvider: "webchat",
      currentChannelId: "agent:main:telegram:group:-100123",
      agentSessionKey: "agent:main:telegram:group:-100123",
    },
    false,
  ],
] as const)("reports source routing for %o", (context, expected) => {
  expect(hasMessageToolSourceConversation(context)).toBe(expected);
});

describe("session-derived message destinations", () => {
  beforeEach(() => {
    getBootstrapChannelPluginMock.mockReset();
    readDeliveryMock.mockReset().mockReturnValue({
      channel: "googlechat",
      to: `googlechat:${canonicalSpace}`,
      accountId: "default",
    });
    getChannelPluginMock.mockReset().mockReturnValue({
      config: { listAccountIds: () => ["default"] },
      messaging: { targetIdComparison: "case-sensitive" },
    });
  });

  it.each([
    ["canonical group", "googlechat", `googlechat:${canonicalSpace}`, "default", canonicalSpace],
    ["missing delivery", undefined, undefined, undefined, foldedSpace],
    ["another channel", "slack", canonicalSpace, undefined, foldedSpace],
    ["another peer", "googlechat", "spaces/Other", undefined, foldedSpace],
    ["another account", "googlechat", canonicalSpace, "other", foldedSpace],
    ["direct account and thread", "googlechat", canonicalSpace, "work", canonicalSpace],
  ])("recovers only the matching route: %s", async (_name, provider, to, accountId, expected) => {
    const direct = accountId === "work";
    readDeliveryMock.mockReturnValue(provider ? { channel: provider, to, accountId } : undefined);
    expect(
      await resolveEffectiveCurrentChannelContextForRequest(
        direct
          ? {
              ...options,
              agentSessionKey: `agent:main:googlechat:work:direct:${foldedSpace}:thread:Thread1`,
            }
          : options,
        direct ? { ...request, accountId: "work" } : request,
      ),
    ).toEqual({
      accountId: direct ? "work" : undefined,
      currentChannelProvider: "googlechat",
      currentChannelId: expected,
      currentMessagingTarget: expected,
      currentChatType: direct ? "direct" : "group",
      currentThreadTs: direct ? "Thread1" : undefined,
    });
  });

  it.each([
    { name: "selected aliases", selected: true, hasAliases: true, expected: foldedSpace },
    { name: "selected absence", selected: true, hasAliases: false, expected: canonicalSpace },
    { name: "unselected bootstrap", selected: false, hasAliases: false, expected: foldedSpace },
  ])(
    "uses $name when deciding whether to recover a destination",
    async ({ selected, hasAliases, expected }) => {
      getBootstrapChannelPluginMock.mockReturnValue({
        actions: { messageActionTargetAliases: { read: { aliases: ["messageId"] } } },
      });
      const readChannel = channel("googlechat", ["read"]);
      const selectedCatalog = catalog(
        hasAliases
          ? [
              {
                ...readChannel,
                actions: {
                  ...readChannel.actions,
                  messageActionTargetAliases: { read: { aliases: ["messageId"] } },
                },
              },
            ]
          : [],
      );
      expect(
        (
          await resolveEffectiveCurrentChannelContextForRequest(options, {
            ...request,
            action: "read",
            params: { messageId: "message-1" },
            preparedMessageToolCatalog: selected ? selectedCatalog : undefined,
          })
        ).currentMessagingTarget,
      ).toBe(expected);
      if (selected) {
        expect(getBootstrapChannelPluginMock).not.toHaveBeenCalled();
      }
    },
  );

  it.each<{
    name: string;
    params?: Record<string, unknown>;
    discovery?: boolean;
    lowercase?: boolean;
    inbound?: boolean;
  }>([
    { name: "explicit target", params: { target: "spaces/Explicit" } },
    { name: "explicit to", params: { to: "spaces/Explicit" } },
    { name: "explicit channelId", params: { channelId: "spaces/Explicit" } },
    { name: "explicit targets", params: { targets: ["spaces/Explicit"] } },
    { name: "reusable discovery", discovery: true },
    { name: "lowercase-canonical channel", lowercase: true },
    { name: "normal inbound destination", inbound: true },
  ])("avoids delivery reads for $name", async ({ params, discovery, lowercase, inbound }) => {
    if (lowercase) {
      getChannelPluginMock.mockReturnValue({ messaging: { targetIdComparison: "lowercase" } });
    }
    const result = await resolveEffectiveCurrentChannelContextForRequest(
      inbound
        ? { ...options, currentChannelProvider: "googlechat", currentChannelId: canonicalSpace }
        : options,
      discovery ? undefined : { ...request, params: params ?? {} },
    );
    if (inbound) {
      expect(result.currentChannelId).toBe(canonicalSpace);
    } else if (!discovery) {
      expect(result.currentMessagingTarget).toBe(foldedSpace);
    }
    expect(readDeliveryMock).not.toHaveBeenCalled();
  });
});

describe("message tool discovery cache stability", () => {
  it("shows threadId only for bindings that can use it and separates the cached schemas", () => {
    const flat = { ...channel("flat", ["send"]), acceptsThreadId: false };
    const root = { ...channel("topic", ["send"]), acceptsThreadId: true };
    const fields = (channels: DiscoveryChannel[]) =>
      discover({
        cfg: {},
        preparedMessageToolCatalog: catalog(channels),
      }).properties;
    expect(fields([flat])).not.toHaveProperty("threadId");
    expect(fields([root, flat])).toHaveProperty("threadId");
    expect(fields([flat])).not.toHaveProperty("threadId");
    expect(fields([channel("external", ["send"])])).toHaveProperty("threadId");
    expect(buildMessageToolDescription(["read"], false)).not.toContain("threadId");
  });

  it.each(["current", "bound", "scheduled"])(
    "keeps threadId for a permitted read without threaded delivery (%s)",
    (scope) => {
      const current = { ...channel("whatsapp", ["send"]), acceptsThreadId: false };
      const reader = {
        id: "discord",
        reconcilesUnknownSend: false,
        acceptsThreadId: false,
        actions: {
          describeMessageTool: ({
            accountId,
          }: ChannelMessageActionDiscoveryContext): ChannelMessageToolDiscovery => ({
            actions: accountId ? [] : ["read"],
          }),
        },
      };
      const fields = (allow: string[], enabled = true) =>
        discover({
          cfg: {
            channels: { discord: { enabled } },
            bindings: [
              { agentId: "main", match: { channel: scope === "bound" ? reader.id : current.id } },
            ],
            tools: {
              message: { actions: { allow }, crossContext: { allowAcrossProviders: false } },
            },
          },
          currentChannelProvider: scope === "current" ? reader.id : current.id,
          agentId: "main",
          ...(scope === "scheduled" && {
            isScheduledRun: true,
            scheduledAccountScope: { accountId: "ops", discoverDiscordRead: true },
          }),
          preparedMessageToolCatalog: catalog([reader, current]),
        });
      const allowed = fields(["read"]);
      expect(allowed.actions).toEqual(["read"]);
      expect(allowed.properties).toHaveProperty("threadId");
      expect(fields(["send"]).properties).not.toHaveProperty("threadId");
      expect(fields(["read"], false).properties).not.toHaveProperty("threadId");
    },
  );

  it("exposes threadId for allowed controls independently of delivery support", () => {
    const controls = {
      ...channel("slack", [
        "thread-close",
        "thread-reopen",
        "topic-edit",
        "topic-create",
        "thread-list",
        "send",
      ]),
      acceptsThreadId: false,
    };
    const other = { ...channel("whatsapp", ["send"]), acceptsThreadId: false };
    const fields = (
      allow: string[],
      currentChannelProvider = controls.id,
      allowAcrossProviders = true,
    ) =>
      discover({
        cfg: {
          bindings: [{ agentId: "main", match: { channel: controls.id } }],
          tools: { message: { actions: { allow }, crossContext: { allowAcrossProviders } } },
        },
        currentChannelProvider,
        agentId: "main",
        preparedMessageToolCatalog: catalog([controls, other]),
      }).properties;
    for (const action of ["thread-close", "thread-reopen", "topic-edit"]) {
      expect(fields([action])).toHaveProperty("threadId");
      expect(fields([action], other.id)).toHaveProperty("threadId");
      expect(fields([action], other.id, false)).not.toHaveProperty("threadId");
    }
    expect(fields(["topic-create", "thread-list", "send"])).not.toHaveProperty("threadId");
    expect(fields(["send"], other.id)).not.toHaveProperty("threadId");
  });

  it("keeps threadId for permitted cross-channel sends without importing foreign fields", async () => {
    const flat = { ...channel("whatsapp", ["send", "react"]), acceptsThreadId: false };
    const slack = {
      ...channel("slack", ["send", "poll"], { foreignField: Type.Optional(Type.String()) }),
      acceptsThreadId: true,
      outboundDiscovery: channel("slack", ["send"]).actions,
    };
    const foreign = vi.spyOn(slack.actions, "describeMessageTool");
    const sender = vi.spyOn(slack.outboundDiscovery, "describeMessageTool");
    const params = {
      currentChannelProvider: flat.id,
      agentId: "main",
      preparedMessageToolCatalog: catalog([flat, slack]),
    };
    const cfg = { channels: { slack: { enabled: true } } };
    const blocked = { message: { crossContext: { allowAcrossProviders: false } } };
    const denied = { ...cfg, tools: blocked };
    const discoverFields = (config: OpenClawConfig) =>
      discover({ ...params, cfg: config }).properties;
    expect(discoverFields({ channels: { slack: { enabled: false } } })).not.toHaveProperty(
      "threadId",
    );
    expect(discoverFields(denied)).not.toHaveProperty("threadId");
    expect(
      discoverFields({ ...cfg, agents: { entries: { main: { tools: blocked } } } }),
    ).not.toHaveProperty("threadId");
    expect(
      discoverFields({ ...cfg, tools: { message: { actions: { allow: ["react"] } } } }),
    ).not.toHaveProperty("threadId");
    expect(sender).not.toHaveBeenCalled();
    const result = await resolveMessageToolDiscoveryAsync({ ...params, cfg });
    expect(result.actions).toEqual(["react", "send"]);
    expect(result.schema.properties).not.toHaveProperty("foreignField");
    expect(result.schema.properties).toHaveProperty("threadId");
    expect(
      discoverFields({
        ...denied,
        agents: {
          entries: {
            main: { tools: { message: { crossContext: { allowAcrossProviders: true } } } },
          },
        },
      }),
    ).toHaveProperty("threadId");
    expect(discoverFields(denied)).not.toHaveProperty("threadId");
    expect(foreign).not.toHaveBeenCalled();
    expect(getBootstrapChannelPluginMock).not.toHaveBeenCalled();
    const bindings = [{ agentId: "main", match: { channel: "slack" } }];
    expect(discoverFields({ ...denied, bindings })).not.toHaveProperty("threadId");
    expect(discoverFields({ ...cfg, bindings })).toHaveProperty("threadId");
    expect(discoverFields({ ...denied, bindings })).not.toHaveProperty("threadId");
  });

  it.each([
    "poll",
    "thread-reply",
    "upload-file",
    "sendAttachment",
    "sendWithEffect",
    "send",
  ] as const)(
    "allows an unbound native %s destination without requiring a text sender",
    async (action) => {
      const flat = { ...channel("signal", ["send"]), acceptsThreadId: false };
      const native = {
        ...channel("workchat", [action], { foreignField: Type.Optional(Type.String()) }),
        acceptsThreadId: true,
      };
      const params = {
        currentChannelProvider: flat.id,
        currentAccountId: "personal",
        preparedMessageToolCatalog: catalog([flat, native]),
        cfg: { tools: { message: { actions: { allow: [action] } } } },
      };
      const result = discover(params);
      expect(result.actions).toEqual([action]);
      expect(result.properties).toHaveProperty("threadId");
      expect(result.properties).not.toHaveProperty("foreignField");
      expect((await resolveMessageToolDiscoveryAsync(params)).schema.properties).toHaveProperty(
        "threadId",
      );
      for (const cfg of [
        { ...params.cfg, channels: { workchat: { enabled: false } } },
        {
          tools: {
            message: { ...params.cfg.tools.message, crossContext: { allowAcrossProviders: false } },
          },
        },
      ]) {
        expect(discover({ ...params, cfg }).properties).not.toHaveProperty("threadId");
      }
    },
  );

  it.each([
    "poll",
    "thread-reply",
    "upload-file",
    "sendAttachment",
    "sendWithEffect",
    "sticker",
  ] as const)(
    "does not infer threaded %s from an unbound sender that only supports text",
    (action) => {
      const current = { ...channel("signal", ["send"]), acceptsThreadId: false };
      const sender = {
        ...channel("workchat", ["send"]),
        acceptsThreadId: true,
        outboundDiscovery: channel("workchat", ["send"]).actions,
      };
      const result = discover({
        currentChannelProvider: current.id,
        preparedMessageToolCatalog: catalog([current, sender]),
        cfg: { tools: { message: { actions: { allow: [action] } } } },
      });
      expect(result.actions).toEqual([action]);
      expect(result.properties).not.toHaveProperty("threadId");
    },
  );

  it("discovers an unbound poll through the active plugin registry", () => {
    const current = {
      ...createChannelTestPluginBase({
        id: "signal",
        capabilities: { chatTypes: ["direct"], threads: false },
      }),
      actions: channel("signal", ["send"]).actions,
    };
    const native = {
      ...createChannelTestPluginBase({
        id: "workchat",
        capabilities: { chatTypes: ["group"], threads: true },
      }),
      actions: channel("workchat", ["poll"]).actions,
    };
    const registry = createTestRegistry(
      [current, native].map((plugin) => ({ pluginId: plugin.id, source: "test", plugin })),
    );
    setActivePluginRegistry(registry);
    const unprepared = vi
      .spyOn(preparedCatalogModule, "getPreparedMessageToolCatalog")
      .mockReturnValue(undefined);
    try {
      expect(
        discover({
          currentChannelProvider: current.id,
          cfg: { tools: { message: { actions: { allow: ["poll"] } } } },
        }).properties,
      ).toHaveProperty("threadId");
    } finally {
      unprepared.mockRestore();
      resetPluginRuntimeStateForTest();
    }
  });

  it("keeps threadId only for permitted cross-channel sticker destinations", async () => {
    const { telegramPlugin } = await loadBundledPluginFacade<{ telegramPlugin: ChannelPlugin }>({
      pluginId: "telegram",
      artifactBasename: "channel-plugin-api.js",
    });
    const signal = {
      ...createChannelTestPluginBase({
        id: "signal",
        capabilities: { chatTypes: ["direct"], threads: false },
      }),
      actions: channel("signal", ["send", "react"]).actions,
    };
    const registry = createTestRegistry(
      [signal, telegramPlugin].map((plugin) => ({ pluginId: plugin.id, source: "test", plugin })),
    );
    const preparedMessageToolCatalog = expectDefined(
      settlePreparedMessageToolCatalog(registry),
      "prepared channels",
    );
    const account = {
      botToken: "test-telegram-token",
      actions: { sticker: true, sendMessage: false },
    };
    const telegram = {
      accounts: {
        work: account,
        off: { ...account, botToken: "test-disabled-bot", enabled: false },
      },
    };
    const message = { actions: { allow: ["sticker"] } };
    const params = {
      currentChannelProvider: signal.id,
      currentAccountId: "personal",
      preparedMessageToolCatalog,
      cfg: { channels: { telegram }, tools: { message } },
    };
    const result = discover(params);
    expect(result.actions).toEqual(["sticker"]);
    expect(result.properties).toHaveProperty("threadId");
    expect(result.properties).not.toHaveProperty("iconColor");
    expect((await resolveMessageToolDiscoveryAsync(params)).schema.properties).toHaveProperty(
      "threadId",
    );
    const fields = (overrides: Partial<MessageToolDiscoveryParams>) =>
      discover({ ...params, ...overrides }).properties;
    expect(
      fields({ scheduledAccountScope: { channels: ["telegram"], accountId: "off" } }),
    ).not.toHaveProperty("threadId");
    expect(
      fields({ scheduledAccountScope: { channels: ["telegram"], accountId: "work" } }),
    ).toHaveProperty("threadId");
    const excluded: OpenClawConfig[] = [
      {
        ...params.cfg,
        channels: {
          telegram: { accounts: { work: account, off: { ...account, enabled: false } } },
        },
      },
      { ...params.cfg, channels: { telegram: { ...telegram, enabled: false } } },
      {
        ...params.cfg,
        channels: { telegram: { accounts: { work: { ...account, actions: { sticker: false } } } } },
      },
      {
        ...params.cfg,
        tools: { message: { ...message, crossContext: { allowAcrossProviders: false } } },
      },
      { ...params.cfg, tools: { message: { actions: { allow: ["sticker-search"] } } } },
    ];
    for (const cfg of excluded) {
      expect(fields({ cfg })).not.toHaveProperty("threadId");
    }
    const other = {
      ...channel("slack", ["send", "sticker"]),
      acceptsThreadId: true,
      outboundDiscovery: channel("slack", ["send"]).actions,
    };
    expect(
      fields({
        preparedMessageToolCatalog: catalog([
          expectDefined(preparedMessageToolCatalog.getChannel(signal.id), "signal"),
          other,
        ]),
      }),
    ).not.toHaveProperty("threadId");
    setActivePluginRegistry(registry);
    const unprepared = vi
      .spyOn(preparedCatalogModule, "getPreparedMessageToolCatalog")
      .mockReturnValue(undefined);
    try {
      expect(fields({ preparedMessageToolCatalog: undefined })).toHaveProperty("threadId");
    } finally {
      unprepared.mockRestore();
      resetPluginRuntimeStateForTest();
    }
  });

  it("keeps the Zalo Personal reaction recipient without enabling threaded delivery", async () => {
    const { zalouserPlugin: plugin } = await loadBundledPluginFacade<{
      zalouserPlugin: ChannelPlugin;
    }>({
      pluginId: "zalouser",
      artifactBasename: "channel-plugin-api.js",
    });
    const registry = createTestRegistry([{ pluginId: plugin.id, source: "test", plugin }]);
    const preparedMessageToolCatalog = expectDefined(
      settlePreparedMessageToolCatalog(registry),
      "Zalo Personal catalog",
    );
    expect(preparedMessageToolCatalog.getChannel(plugin.id)?.acceptsThreadId).toBe(false);
    const fields = (allow: string[]) =>
      discover({
        cfg: {
          channels: { zalouser: { enabled: true } },
          tools: { message: { actions: { allow } } },
        },
        currentChannelProvider: plugin.id,
        preparedMessageToolCatalog,
      });
    expect(fields(["send"]).properties).not.toHaveProperty("threadId");
    const reactions = fields(["react"]);
    expect(reactions.actions).toEqual(["react"]);
    expect(reactions.properties.threadId).toMatchObject({ type: "string" });
    expect(fields(["send", "react"]).properties).toHaveProperty("threadId");
    expect(fields(["send"]).properties).not.toHaveProperty("threadId");
  });

  it("limits actions and fields to the session's channel bindings with stable bytes", async () => {
    const channels = [
      channel("qa-primary", ["send", "react"], {
        primaryLabel: Type.Optional(Type.String()),
      }),
      channel("qa-secondary", ["send", "poll"], { ballotLabel: Type.Optional(Type.String()) }, [
        "presentation",
      ]),
      channel("qa-unrelated", ["event-create"], { unrelatedLabel: Type.Optional(Type.String()) }),
    ];
    const discoverBindings = (bindings: OpenClawConfig["bindings"], orderedChannels = channels) =>
      resolveMessageToolDiscoveryAsync({
        cfg: { bindings },
        agentId: "main",
        currentChannelProvider: "qa-primary",
        preparedMessageToolCatalog: catalog(orderedChannels),
      });
    const single = await discoverBindings([]);
    expect(single.actions).toEqual(["react", "send"]);
    expect(single.schema.properties).toHaveProperty("emoji");
    for (const field of ["pollId", "eventName", "ballotLabel", "unrelatedLabel", "presentation"]) {
      expect(single.schema.properties).not.toHaveProperty(field);
    }
    const bindings: OpenClawConfig["bindings"] = [
      { agentId: "main", match: { channel: "qa-secondary", accountId: "*" } },
      { agentId: "other", match: { channel: "qa-unrelated" } },
    ];
    const multi = await discoverBindings(bindings);
    expect(multi.actions).toEqual(["poll", "react", "send"]);
    expect(multi.schema.properties).toHaveProperty("ballotLabel");
    expect(multi.schema.properties).toHaveProperty("presentation");
    expect(multi.schema.properties).not.toHaveProperty("eventName");
    expect(multi.schema.properties).not.toHaveProperty("unrelatedLabel");
    expect(
      JSON.stringify(await discoverBindings(bindings.toReversed(), channels.toReversed())),
    ).toBe(JSON.stringify(multi));
  });

  it("falls back to the normalized allowlist when no discovered action matches", () => {
    const result = discover({
      cfg: { tools: { message: { actions: { allow: ["read", "edit", "read"] } } } },
      currentChannelProvider: "telegram",
      preparedMessageToolCatalog: catalog([channel("telegram", ["send", "react"])]),
    });
    expect(result.schema.properties.action).toMatchObject({ enum: ["edit", "read"] });
    expect(result.description).not.toContain("react");
  });
});

describe("message tool discovery without a current channel", () => {
  it.each([
    { allow: undefined, actions: ["broadcast", "send"], compact: true },
    { allow: ["broadcast"], actions: ["broadcast"], compact: true },
    { allow: ["send", "react"], actions: ["react", "send"], compact: false },
  ])("keeps the fields needed by $actions", ({ allow, actions, compact }) => {
    const deliveryTag = Type.Optional(Type.String());
    const {
      actions: discovered,
      schema,
      properties,
    } = discover({
      cfg: { tools: { message: { actions: { allow } } } },
      preparedMessageToolCatalog: catalog([
        channel("telegram", compact ? ["send"] : ["send", "react"], { deliveryTag }, [
          "presentation",
          "delivery-pin",
        ]),
      ]),
    });

    expect(discovered).toEqual(actions);
    for (const field of ["target", "targets", "media", "attachments", "presentation", "delivery"]) {
      expect(properties).toHaveProperty(field);
    }
    expect(properties.deliveryTag).toEqual(deliveryTag);
    expect(Object.hasOwn(properties, "messageId")).toBe(!compact);
    for (const field of ["pollId", "eventName", "deleteDays", "activityState"]) {
      expect(properties).not.toHaveProperty(field);
    }
    const payload = {
      action: compact ? "broadcast" : "send",
      target: "telegram:chat:one",
      targets: ["telegram:chat:one", "telegram:chat:two"],
      message: "Hello",
      attachments: [{ type: "file", media: "https://example.com/report.txt" }],
      presentation: { blocks: [{ type: "text", text: "Report" }] },
      delivery: { pin: true },
      deliveryTag: "report",
    };
    expect(Value.Check(schema, payload)).toBe(true);
    expect(Value.Check(schema, { ...payload, deliveryTag: 1 })).toBe(false);
  });
});

describe("scheduled account discovery", () => {
  const cfg: OpenClawConfig = {
    bindings: [
      { agentId: "main", match: { channel: "slack" } },
      { agentId: "main", match: { channel: "telegram" } },
    ],
    channels: {
      slack: {
        accounts: {
          ops: { botToken: "xoxb-scheduled-discovery" },
          disabled: { enabled: false, botToken: "xoxb-disabled-discovery" },
        },
      },
    },
  };

  beforeEach(() => {
    getBootstrapChannelPluginMock.mockReset();
    getChannelPluginMock.mockReset();
  });
  afterEach(() => resetPluginRuntimeStateForTest());

  function registerChannels(foreignContexts?: ChannelMessageActionDiscoveryContext[]) {
    const plugins = [
      {
        ...createChannelTestPluginBase({ id: "slack" }),
        actions: expectDefined(
          resolveBundledChannelMessageToolDiscoveryAdapter("slack"),
          "Slack public message-tool discovery adapter",
        ),
      },
    ];
    if (foreignContexts) {
      plugins.push({
        ...createChannelTestPluginBase({ id: "telegram" }),
        actions: {
          describeMessageTool: (context) => {
            foreignContexts.push(context);
            return {
              actions: context.accountId === "disabled" ? ["send", "poll"] : ["send"],
              schema: {
                visibility: "all-configured",
                properties: {
                  foreignHint: Type.Optional(
                    Type.String({ description: `Account: ${String(context.accountId)}` }),
                  ),
                },
              },
            };
          },
        },
      });
    }
    const registry = createTestRegistry(
      plugins.map((plugin) => ({ pluginId: plugin.id, source: "test", plugin })),
    );
    setActivePluginRegistry(registry);
    return expectDefined(settlePreparedMessageToolCatalog(registry), "prepared message catalog");
  }

  it.each([
    { origin: "external", owner: "ops", delivery: "disabled", readable: true },
    { origin: "external", owner: "disabled", delivery: "ops", readable: false },
    { origin: "local", owner: "ops", delivery: "disabled", readable: true },
    { origin: "local", owner: "disabled", delivery: "ops", readable: false },
  ])(
    "uses the $origin creator account $owner instead of delivery account $delivery",
    ({ origin, owner, delivery, readable }) => {
      registerChannels();
      const result = discover({
        cfg,
        currentChannelProvider: origin === "external" ? "slack" : undefined,
        currentAccountId: delivery,
        isScheduledRun: true,
        scheduledAccountScope: {
          ...(origin === "external" ? { channels: ["slack"] } : {}),
          accountId: owner,
        },
      });

      expect(result.actions.includes("read")).toBe(readable);
      expect(
        Value.Check(result.schema, {
          action: "read",
          channel: "slack",
          target: "channel:C123",
          limit: 1,
        }),
      ).toBe(readable);
      expect(result.properties.topLevel !== undefined).toBe(readable);
      expect(result.properties.presentation !== undefined).toBe(readable);
      expect(result.description.includes("read")).toBe(readable);
    },
  );

  it.each([
    [undefined, false],
    [undefined, true],
    ["slack", false],
    ["slack", true],
    ["telegram", false],
    ["telegram", true],
  ] as const)(
    "preserves foreign discovery for primary %s (prepared catalog: %s)",
    (currentChannelProvider, prepared) => {
      const foreignContexts: ChannelMessageActionDiscoveryContext[] = [];
      const preparedCatalog = registerChannels(foreignContexts);
      const params: MessageToolDiscoveryParams = {
        cfg,
        agentId: "main",
        currentChannelProvider,
        currentAccountId: "disabled",
        currentChannelId: "delivery-room",
        currentChatType: "channel",
        currentThreadTs: "delivery-thread",
        currentMessageId: "delivery-message",
        sessionKey: "agent:main:cron:scheduled-read",
        sessionId: "scheduled-session",
        ...(prepared ? { preparedMessageToolCatalog: preparedCatalog } : {}),
      };
      const baseline = discover(params);
      const baselineContexts = foreignContexts.splice(0);
      const scoped = discover({
        ...params,
        isScheduledRun: true,
        scheduledAccountScope: { channels: ["slack"], accountId: "ops" },
      });

      expect(scoped.actions).toContain("read");
      expect(
        Value.Check(scoped.schema, {
          action: "read",
          channel: "slack",
          target: "channel:C123",
          readAs: "bot",
        }),
      ).toBe(true);
      if (currentChannelProvider === "telegram") {
        expect(scoped.actions).not.toContain("channel-list");
      }
      expect(baseline.actions).not.toContain("read");
      expect(scoped.actions).toContain("poll");
      expect(baseline.properties).toHaveProperty("foreignHint");
      expect(scoped.properties.foreignHint).toEqual(baseline.properties.foreignHint);
      expect(foreignContexts.filter((context) => context.sessionKey)).toEqual(
        baselineContexts.filter((context) => context.sessionKey),
      );
      expect(
        Value.Check(scoped.schema, {
          action: "send",
          channel: "telegram",
          target: "chat:delivery",
          message: "hello",
          foreignHint: "retained",
        }),
      ).toBe(true);
    },
  );
});

it("checks the configured threaded sender of an unbound loaded plugin", () => {
  let configured = true;
  const flat = {
    ...createChannelTestPluginBase({
      id: "flat",
      capabilities: { chatTypes: ["direct"], threads: false },
    }),
    actions: channel("flat", ["send"]).actions,
  };
  const topic = {
    ...createChannelTestPluginBase({
      id: "topic",
      capabilities: { chatTypes: ["group"], threads: true },
      config: { isConfigured: () => configured },
    }),
    message: {
      send: { text: async () => ({ receipt: { platformMessageIds: [], parts: [], sentAt: 1 } }) },
    },
  };
  setActivePluginRegistry(
    createTestRegistry(
      [flat, topic].map((plugin) => ({ pluginId: plugin.id, source: "test", plugin })),
    ),
  );
  const unprepared = vi
    .spyOn(preparedCatalogModule, "getPreparedMessageToolCatalog")
    .mockReturnValue(undefined);
  try {
    const fields = () => discover({ cfg: {}, currentChannelProvider: "flat" }).properties;
    expect(fields()).toHaveProperty("threadId");
    configured = false;
    expect(fields()).not.toHaveProperty("threadId");
  } finally {
    unprepared.mockRestore();
    resetPluginRuntimeStateForTest();
  }
});

it("uses modern raw-plugin fallback and current configuration facts", () => {
  let configured = true;
  const plugin = {
    ...createChannelTestPluginBase({
      id: "fixture",
      config: {
        resolveAccount: () => ({ configured }),
        isConfigured: (account) => account.configured,
      },
    }),
    message: {
      send: { text: async () => ({ receipt: { platformMessageIds: [], parts: [], sentAt: 1 } }) },
    },
  };
  const registry = createTestRegistry([{ pluginId: "fixture", source: "test", plugin }]);
  setActivePluginRegistry(registry);
  const unprepared = vi
    .spyOn(preparedCatalogModule, "getPreparedMessageToolCatalog")
    .mockReturnValue(undefined);
  try {
    expect(listMessageActionDiscoveryChannels()[0]).toBe(plugin);
    const params = { cfg: {}, agentId: "main" };
    expect(resolveMessageToolDiscovery(params).available).toBe(true);
    configured = false;
    expect(resolveMessageToolDiscovery(params).available).toBe(false);
  } finally {
    unprepared.mockRestore();
    resetPluginRuntimeStateForTest();
  }
});

it("keeps WebChat replies while skipping disabled channel discovery", async () => {
  const plugin = channel("example", ["react"], { exampleField: Type.Optional(Type.String()) });
  const describeMessageTool = vi.spyOn(plugin.actions, "describeMessageTool");
  const preparedMessageToolCatalog = catalog([plugin]);
  const params = {
    cfg: { channels: { example: { enabled: false } } },
    currentChannelProvider: "webchat",
    preparedMessageToolCatalog,
  };
  const webchat = await resolveMessageToolDiscoveryAsync(params);
  expect(webchat.available).toBe(true);
  expect(webchat.actions).toEqual(["send"]);
  expect(webchat.schema.properties).not.toHaveProperty("exampleField");
  const current = resolveMessageToolDiscovery({ ...params, currentChannelProvider: "example" });
  expect(current.available).toBe(false);
  expect(describeMessageTool).not.toHaveBeenCalled();

  const restored = await resolveMessageToolDiscoveryAsync({ ...params, cfg: {} });
  expect(restored.actions).toContain("react");
  expect(restored.schema.properties).toHaveProperty("exampleField");
});

describe("channel-owned message tool fields", () => {
  const optional = () => Type.Optional(Type.String());
  const owned = (
    id: string,
    actions: ChannelMessageToolDiscovery["actions"],
    schema: ChannelMessageToolSchemaContribution[],
  ): DiscoveryChannel => ({
    id,
    reconcilesUnknownSend: false,
    actions: { describeMessageTool: () => ({ actions, schema }) },
  });
  const channels = [
    owned(
      "discord",
      ["send", "channel-list", "member-info", "emoji-upload"],
      [
        {
          actions: ["channel-list", "member-info", "emoji-upload"],
          visibility: "all-configured",
          properties: { guildId: optional() },
        },
        {
          actions: ["emoji-upload"],
          visibility: "all-configured",
          properties: { emojiName: optional() },
        },
        { actions: ["send"], visibility: "all-configured", properties: { components: optional() } },
      ],
    ),
    owned(
      "signal",
      ["send", "react"],
      [
        {
          actions: ["react"],
          visibility: "all-configured",
          properties: { targetAuthorUuid: optional() },
        },
      ],
    ),
    owned(
      "telegram",
      [
        "send",
        "delete",
        "edit",
        "emoji-list",
        "poll",
        "react",
        "read",
        "topic-create",
        "topic-edit",
      ],
      [{ visibility: "all-configured", properties: { effectId: optional() } }],
    ),
  ];
  const run = (params: Omit<MessageToolDiscoveryParams, "preparedMessageToolCatalog">) =>
    discover({ ...params, preparedMessageToolCatalog: catalog(channels) });
  const otherChannelFields = [
    "guildId",
    "roleId",
    "roleIds",
    "emojiName",
    "components",
    "targetAuthor",
    "targetAuthorUuid",
    "openId",
    "unionId",
    "memberIdType",
    "gifPlayback",
    "deleteDays",
    "position",
    "nsfw",
    "categoryId",
    "memberId",
    "userId",
  ];

  it("keeps other channels' fields out of a Telegram forum-topic turn", () => {
    const { actions, properties } = run({ cfg: {}, currentChannelProvider: "telegram" });
    expect(actions).toEqual([
      "delete",
      "edit",
      "emoji-list",
      "poll",
      "react",
      "read",
      "send",
      "topic-create",
      "topic-edit",
    ]);
    for (const field of otherChannelFields) {
      expect(properties, field).not.toHaveProperty(field);
    }
    for (const field of ["effectId", "chatId", "channelId", "name", "messageId", "pollId"]) {
      expect(properties, field).toHaveProperty(field);
    }
  });

  it("keeps a Discord turn's own fields without other channels' fields", () => {
    const { properties } = run({ cfg: {}, currentChannelProvider: "discord" });
    for (const field of ["guildId", "emojiName", "components", "userId", "memberId"]) {
      expect(properties, field).toHaveProperty(field);
    }
    for (const field of ["effectId", "targetAuthorUuid", "openId", "gifPlayback"]) {
      expect(properties, field).not.toHaveProperty(field);
    }
  });

  it("gates plugin fields by the allowlisted actions", () => {
    const layout = owned(
      "discord",
      ["send", "channel-move", "emoji-upload"],
      [
        {
          actions: ["channel-move", "category-delete"],
          visibility: "all-configured",
          properties: { position: optional(), categoryId: optional() },
        },
        {
          actions: ["emoji-upload"],
          visibility: "all-configured",
          properties: { emojiName: optional() },
        },
      ],
    );
    const { actions, properties } = discover({
      cfg: { tools: { message: { actions: { allow: ["channel-move"] } } } },
      currentChannelProvider: "discord",
      preparedMessageToolCatalog: catalog([layout]),
    });
    expect(actions).toEqual(["channel-move"]);
    expect(properties).toHaveProperty("position");
    expect(properties).toHaveProperty("categoryId");
    expect(properties).not.toHaveProperty("emojiName");
  });

  it.each([
    { name: "WebChat", params: { currentChannelProvider: "webchat" }, clawhub: true },
    { name: "a scheduled run", params: { isScheduledRun: true }, clawhub: false },
  ])("keeps configured channels' fields for $name", ({ params, clawhub }) => {
    const { properties } = run({ cfg: {}, ...params });
    for (const field of ["guildId", "emojiName", "components", "targetAuthorUuid", "effectId"]) {
      expect(properties, field).toHaveProperty(field);
    }
    expect(Object.hasOwn(properties, "clawhub")).toBe(clawhub);
    for (const field of ["openId", "unionId", "memberIdType", "gifPlayback"]) {
      expect(properties, field).not.toHaveProperty(field);
    }
  });

  it("keeps fields for a bound channel's cross-channel actions", () => {
    const { actions, properties } = run({
      cfg: { bindings: [{ agentId: "main", match: { channel: "discord" } }] },
      agentId: "main",
      currentChannelProvider: "telegram",
    });
    expect(actions).toEqual(
      expect.arrayContaining(["channel-list", "emoji-upload", "topic-create"]),
    );
    for (const field of ["guildId", "emojiName", "components", "effectId"]) {
      expect(properties, field).toHaveProperty(field);
    }
    expect(properties).not.toHaveProperty("targetAuthorUuid");
  });
});

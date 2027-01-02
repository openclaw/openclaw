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
} from "../../channels/plugins/types.public.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { settlePreparedMessageToolCatalog } from "../../plugins/prepared-message-tool-catalog.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../plugins/runtime.js";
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
  const { actions, channelActions, schema } = resolveMessageToolDiscovery(params);
  return {
    actions,
    channelActions,
    schema,
    properties: expectDefined(asOptionalRecord(schema.properties), "message schema properties"),
    description: buildMessageToolDescription(actions, channelActions),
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
    for (const field of ["target", "media", "attachments", "presentation", "delivery"]) {
      expect(properties).toHaveProperty(field);
    }
    expect(Object.hasOwn(properties, "targets")).toBe(actions.includes("broadcast"));
    expect(properties.deliveryTag).toEqual(deliveryTag);
    expect(Object.hasOwn(properties, "messageId")).toBe(!compact);
    for (const field of ["pollId", "eventName", "deleteDays", "activityState"]) {
      expect(properties).not.toHaveProperty(field);
    }
    const payload = {
      action: compact ? "broadcast" : "send",
      target: "telegram:chat:one",
      ...(actions.includes("broadcast")
        ? { targets: ["telegram:chat:one", "telegram:chat:two"] }
        : {}),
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

describe("multi-channel action attribution in tool description", () => {
  it("names channel-specific actions when bound channels support different actions", () => {
    const { actions, channelActions, description } = discover({
      cfg: {
        bindings: [
          { agentId: "main", match: { channel: "slack" } },
          { agentId: "main", match: { channel: "whatsapp" } },
        ],
      },
      agentId: "main",
      currentChannelProvider: "whatsapp",
      preparedMessageToolCatalog: catalog([
        channel("slack", ["send", "react", "read", "member-info", "channel-info"]),
        channel("whatsapp", ["send", "react", "poll", "upload-file"]),
      ]),
    });

    expect(actions).toEqual([
      "channel-info",
      "member-info",
      "poll",
      "react",
      "read",
      "send",
      "upload-file",
    ]);
    expect(channelActions).toEqual({
      slack: ["channel-info", "member-info", "react", "read", "send"],
      whatsapp: ["poll", "react", "send", "upload-file"],
    });
    expect(description).toContain(
      "Channel-specific actions: slack (channel-info, member-info, read); whatsapp (poll, upload-file).",
    );
  });

  it("omits channel-specific attribution when only one channel or identical actions are in scope", () => {
    const single = discover({
      cfg: { bindings: [{ agentId: "main", match: { channel: "whatsapp" } }] },
      agentId: "main",
      currentChannelProvider: "whatsapp",
      preparedMessageToolCatalog: catalog([channel("whatsapp", ["send", "react", "poll"])]),
    });
    expect(single.description).not.toContain("Channel-specific actions:");

    const identical = discover({
      cfg: {
        bindings: [
          { agentId: "main", match: { channel: "slack" } },
          { agentId: "main", match: { channel: "whatsapp" } },
        ],
      },
      agentId: "main",
      currentChannelProvider: "whatsapp",
      preparedMessageToolCatalog: catalog([
        channel("slack", ["send", "react"]),
        channel("whatsapp", ["send", "react"]),
      ]),
    });
    expect(identical.description).not.toContain("Channel-specific actions:");
  });

  it("does not label core send as channel-specific when a bound channel relies on core send", () => {
    const { description } = discover({
      cfg: {
        bindings: [
          { agentId: "main", match: { channel: "slack" } },
          { agentId: "main", match: { channel: "whatsapp" } },
        ],
      },
      agentId: "main",
      currentChannelProvider: "whatsapp",
      preparedMessageToolCatalog: catalog([
        channel("slack", ["send", "react", "read", "member-info"]),
        // WhatsApp's real describeMessageTool omits "send" and relies on core send.
        channel("whatsapp", ["react", "poll", "upload-file"]),
      ]),
    });

    expect(description).toContain(
      "Channel-specific actions: slack (member-info, read); whatsapp (poll, upload-file).",
    );
    expect(description).not.toContain("slack (member-info, read, send)");
  });

  it("preserves channel attribution when an allowlist empties another bound channel", () => {
    const { actions, channelActions, description } = discover({
      cfg: {
        bindings: [
          { agentId: "main", match: { channel: "slack" } },
          { agentId: "main", match: { channel: "whatsapp" } },
        ],
        tools: { message: { actions: { allow: ["read", "member-info"] } } },
      },
      agentId: "main",
      currentChannelProvider: "whatsapp",
      preparedMessageToolCatalog: catalog([
        channel("slack", ["send", "react", "read", "member-info"]),
        channel("whatsapp", ["react", "poll", "upload-file"]),
      ]),
    });

    expect(actions).toEqual(["member-info", "read"]);
    expect(channelActions).toEqual({
      slack: ["member-info", "read"],
      whatsapp: [],
    });
    expect(description).toContain("Channel-specific actions: slack (member-info, read).");
  });
});

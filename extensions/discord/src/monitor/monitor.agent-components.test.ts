import { buildChannelInboundEventContext } from "openclaw/plugin-sdk/channel-inbound";
import { createPluginRuntimeMock } from "openclaw/plugin-sdk/channel-test-helpers";
import { installDiscordIngressTestRuntime } from "../test-support/ingress-runtime.js";

installDiscordIngressTestRuntime();
import { ChannelType, ComponentType } from "discord-api-types/v10";
import {
  consumeChannelAdmissionEvidence,
  readChannelContextAdmissionEvidence,
  withRegisteredChannelIngress,
} from "openclaw/plugin-sdk/channel-ingress-test-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { stampAgentControls } from "openclaw/plugin-sdk/interactive-runtime";
import { beforeAll, beforeEach, expect, it, vi } from "vitest";
import { discordPlugin } from "../../channel-plugin-api.js";
import { setDiscordPolicyBindings } from "../channel-policy-state.js";
import { clearDiscordComponentEntriesForTest } from "../components-registry.test-support.js";
import { parseCustomId } from "../internal/components.base.js";
import type {
  BaseComponentInteraction,
  BaseMessageInteractiveComponent,
  ComponentData,
} from "../internal/discord.js";
import * as discordRuntime from "../runtime.js";
import { createComponentButtonInteraction } from "../test-support/component-interactions.test-support.js";
import {
  dispatchPluginInteractiveHandlerMock,
  dispatchReplyMock,
  readSessionUpdatedAtMock,
  recordInboundSessionMock,
  resetDiscordComponentRuntimeMocks,
  resolveStorePathMock,
} from "../test-support/component-runtime.js";
import type { AgentComponentContext } from "./agent-components.types.js";
import { clearDiscordChannelInfoCacheForTest } from "./message-channel-info.test-support.js";

type Controls = typeof import("./agent-components.js");
let controls: Controls;
let buildDiscordComponentMessage: typeof import("../components.js").buildDiscordComponentMessage;
let readDiscordComponentSpec: typeof import("../components.js").readDiscordComponentSpec;
let buildDiscordPresentationComponents: typeof import("../shared-interactive.js").buildDiscordPresentationComponents;
let lastBody: unknown;

const context = (allowFrom = ["123456789"]) =>
  ({
    cfg: { channels: { discord: {} } } satisfies OpenClawConfig,
    accountId: "default",
    dmPolicy: "allowlist",
    allowFrom,
    discordConfig: {},
    token: "token",
    channelRuntime: {
      inbound: createPluginRuntimeMock({
        channel: { inbound: { buildContext: buildChannelInboundEventContext } },
      }).channel.inbound,
    },
  }) as Parameters<Controls["createAgentComponentControls"][number]>[0];

beforeAll(async () => {
  controls = await import("./agent-components.js");
  ({ buildDiscordComponentMessage, readDiscordComponentSpec } = await import("../components.js"));
  ({ buildDiscordPresentationComponents } = await import("../shared-interactive.js"));
});

beforeEach(() => {
  clearDiscordComponentEntriesForTest();
  clearDiscordChannelInfoCacheForTest();
  setDiscordPolicyBindings("default", []);
  resetDiscordComponentRuntimeMocks();
  lastBody = undefined;
  dispatchReplyMock.mockClear().mockImplementation(async (params) => {
    lastBody = params.ctx.BodyForAgent;
    return { queuedFinal: false, counts: { block: 0, final: 0, tool: 0 } };
  });
  recordInboundSessionMock.mockClear().mockResolvedValue(undefined);
  readSessionUpdatedAtMock.mockClear().mockReturnValue(undefined);
  resolveStorePathMock.mockClear().mockReturnValue("/tmp/openclaw-sessions-test.json");
  dispatchPluginInteractiveHandlerMock.mockReset().mockResolvedValue({
    matched: false,
    handled: false,
    duplicate: false,
  });
});

function sendMarked(blocks: Record<string, unknown>[]) {
  const { presentation } = stampAgentControls({ presentation: { blocks } });
  const spec = readDiscordComponentSpec(
    buildDiscordPresentationComponents(
      presentation as Parameters<typeof buildDiscordPresentationComponents>[0],
    ),
  );
  if (!spec) {
    throw new Error("expected Discord components");
  }
  const message = buildDiscordComponentMessage({ spec, sessionKey: "sender-session" });
  return message.components.map((component) => component.serialize()) as Array<{
    type: number;
    components?: Array<{ type: number; components?: Array<{ custom_id?: string }> }>;
  }>;
}

const controlIds = (components: ReturnType<typeof sendMarked>) =>
  components.flatMap((top) =>
    (top.components ?? []).flatMap((row) =>
      (row.components ?? []).flatMap((control) => (control.custom_id ? [control.custom_id] : [])),
    ),
  );

async function tap(params: {
  components: ReturnType<typeof sendMarked>;
  customId: string;
  type: number;
  values?: string[];
  allowFrom?: string[];
  ctx?: AgentComponentContext;
  thread?: {
    id: string;
    parentId?: string;
    parent?: { name: string };
    guildId: string;
    name?: string;
    type?: ChannelType;
  };
  update?: ReturnType<typeof vi.fn>;
  editReply?: ReturnType<typeof vi.fn>;
  fetchChannel?: (id: string) => Promise<unknown>;
}) {
  const ctx = params.ctx ?? context(params.allowFrom);
  const registered: BaseMessageInteractiveComponent[] = [
    ...controls.createAgentComponentControls.map((create) => create(ctx)),
    ...controls.createDiscordComponentControls.map((create) => create(ctx)),
  ];
  const key = (control: BaseMessageInteractiveComponent, id: string) =>
    (control.customIdParser ?? parseCustomId)(id).key;
  const control =
    registered.find(
      (entry) =>
        entry.type === params.type && key(entry, entry.customId) === key(entry, params.customId),
    ) ??
    registered.find((entry) => entry.type === params.type && key(entry, entry.customId) === "*");
  const update = params.update ?? vi.fn().mockResolvedValue(undefined);
  const acknowledge = vi.fn().mockResolvedValue(undefined);
  const fixture = createComponentButtonInteraction({
    rawData: {
      guild_id: params.thread?.guildId,
      channel_id: params.thread?.id ?? "dm-channel",
      id: "interaction-1",
      data: { custom_id: params.customId },
      message: { id: "msg-1", components: params.components },
    } as unknown as BaseComponentInteraction["rawData"],
    channel: params.thread ? { type: ChannelType.PublicThread, ...params.thread } : undefined,
    values: params.values ?? [],
    ...(params.fetchChannel ? { client: { fetchChannel: params.fetchChannel } } : {}),
    editReply: params.editReply,
    update,
    acknowledge,
  } as unknown as Partial<BaseComponentInteraction>);
  await control?.run(fixture.interaction, parseCustomId(params.customId).data as ComponentData);
  return { ...fixture, update, acknowledge };
}

it.each([
  ["typed callback", { label: "Pick", action: { type: "callback", value: "pick:a" } }, "pick:a"],
  ["legacy value", { label: "Pick", value: "/pick a" }, "/pick a"],
])("delivers a %s button after the component registry is gone", async (_name, button, value) => {
  const components = sendMarked([
    { type: "text", text: "Pick one" },
    { type: "buttons", buttons: [button] },
  ]);
  const [customId] = controlIds(components);
  clearDiscordComponentEntriesForTest();

  const { reply, update } = await tap({
    components,
    customId: customId!,
    type: ComponentType.Button,
  });

  expect(reply).not.toHaveBeenCalled();
  expect(lastBody).toBe(`callback_data: ${value}`);
  expect(update).toHaveBeenCalledExactlyOnceWith({
    components: [
      expect.objectContaining({
        type: ComponentType.Container,
        components: [
          expect.objectContaining({ type: ComponentType.TextDisplay }),
          expect.objectContaining({
            type: ComponentType.ActionRow,
            components: [expect.objectContaining({ custom_id: customId, disabled: true })],
          }),
        ],
      }),
    ],
  });
  expect(dispatchPluginInteractiveHandlerMock.mock.calls[0]?.[0]).toMatchObject({
    data: `::${value}`,
  });
});

it("routes the unrouted member's callback to the same bound subagent as text", async () => {
  const { registerSessionBindingAdapter, unregisterSessionBindingAdapter } =
    await import("openclaw/plugin-sdk/thread-bindings-session-runtime");
  const { resolveDiscordPreflightRoute } = await import("./message-handler.routing-preflight.js");
  const bound = "agent:worker:subagent:bound-thread";
  const { createThreadBinding } = await import("./message-handler.preflight.test-helpers.js");
  const record = createThreadBinding({ targetSessionKey: bound, metadata: { agentId: "worker" } });
  const { conversationId: id, parentConversationId: parentId, ...scope } = record.conversation;
  const thread = { id, parentId: parentId!, guildId: "guild-1" };
  const adapter = {
    ...scope,
    listBySession: () => [record],
    resolveByConversation: (ref: { conversationId: string }) =>
      ref.conversationId === thread.id ? record : null,
  };
  const cfg: OpenClawConfig = {
    agents: { ownership: "explicit", entries: { primary: {}, worker: {} } },
    channels: { discord: { groupPolicy: "open" } },
    bindings: [
      {
        agentId: "primary",
        match: { channel: "discord", guildId: thread.guildId, roles: ["role-a"] },
      },
    ],
  };
  const components = sendMarked([
    {
      type: "buttons",
      buttons: [{ label: "Pick", action: { type: "callback", value: "pick:b" } }],
    },
  ]);
  const update = vi.fn().mockResolvedValue(undefined);
  const editReply = vi.fn().mockResolvedValue(undefined);
  const click = () =>
    tap({
      ctx: { ...context(), cfg, discordConfig: cfg.channels?.discord },
      thread,
      components,
      customId: controlIds(components)[0]!,
      type: ComponentType.Button,
      update,
      editReply,
    });
  const outbound = await import("openclaw/plugin-sdk/channel-outbound");
  const results = [{ channel: "discord", messageId: "button-reply" }];
  const send = vi.spyOn(outbound, "sendDurableMessageBatch").mockResolvedValue({
    status: "sent",
    results,
    receipt: outbound.createMessageReceiptFromOutboundResults({ results }),
  });
  registerSessionBindingAdapter(adapter);
  try {
    const { interaction } = createComponentButtonInteraction();
    const typed = await resolveDiscordPreflightRoute({
      preflight: { cfg, accountId: scope.accountId, data: { guild_id: thread.guildId } },
      author: interaction.user!,
      isDirectMessage: false,
      isGroupDm: false,
      messageChannelId: thread.id,
      memberRoleIds: [],
      earlyThreadParentId: thread.parentId,
    });
    expect(typed.baseSessionKey).toBe(bound);
    dispatchReplyMock.mockImplementationOnce(async ({ dispatcherOptions }) => {
      await dispatcherOptions.deliver({ text: "Picked B" }, { kind: "final" });
      return { queuedFinal: true, counts: { block: 0, final: 1, tool: 0 } };
    });
    await click();
    expect(dispatchReplyMock.mock.calls[0]?.[0].ctx).toMatchObject({
      SessionKey: bound,
      BodyForAgent: "callback_data: pick:b",
    });
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]?.[0]).toMatchObject({
      to: `channel:${thread.id}`,
      payloads: [{ text: "Picked B" }],
      session: { key: bound, agentId: "worker" },
    });
    expect(JSON.stringify(update.mock.calls)).toContain('"disabled":true');
  } finally {
    send.mockRestore();
    unregisterSessionBindingAdapter({ ...scope, adapter });
  }
  update.mockClear();
  await expect(click()).rejects.toMatchObject({ code: "AGENT_SELECTION_REQUIRED" });
  expect(update).not.toHaveBeenCalled();
  dispatchPluginInteractiveHandlerMock.mockImplementationOnce(async (input) => {
    const { onMatched } = input as Parameters<
      typeof import("../interactive-dispatch.js").dispatchDiscordPluginInteractiveHandler
    >[0];
    await onMatched?.();
    return { matched: true, handled: false, duplicate: false };
  });
  await expect(click()).rejects.toMatchObject({ code: "AGENT_SELECTION_REQUIRED" });
  expect(editReply).toHaveBeenCalledWith({ components });
});

it.each([
  ["known", "246"],
  ["unknown", undefined],
])(
  "uses the server's current tool rules for a button in a thread whose parent is %s",
  async (_name, parentId) => {
    const server = {
      tools: { deny: ["exec"] },
      channels: { "*": {}, focus: { tools: { allow: ["*"] } } },
    };
    const config = (guild: object): OpenClawConfig => ({
      channels: { discord: { groupPolicy: "allowlist", guilds: { "145": guild } } },
    });
    const cfg = config({ ...server, toolsBySender: { "id:123456789": { allow: ["exec"] } } });
    const components = sendMarked([{ type: "buttons", buttons: [{ label: "A", value: "a" }] }]);

    await tap({
      components,
      customId: controlIds(components)[0]!,
      type: ComponentType.Button,
      thread: { id: "357", parentId, guildId: "145", name: "focus" },
      ctx: {
        ...context(),
        cfg,
        discordConfig: cfg.channels?.discord,
        guildEntries: { "145": { channels: { "*": {} } } },
      },
    });

    const payload = dispatchReplyMock.mock.calls[0]![0].ctx;
    expect(payload).toMatchObject({ GroupChannel: "#focus", GroupSubject: "#focus" });
    const policy = (current: OpenClawConfig) =>
      payload.ConversationToolPolicy ??
      discordPlugin.groups?.resolveToolPolicy?.({
        cfg: current,
        accountId: payload.AccountId,
        groupId: "357",
        groupParentId: payload.ThreadParentId,
        groupChannel: payload.GroupPolicyChannel ?? payload.GroupChannel,
        groupSpace: payload.GroupSpace,
        senderId: payload.SenderId,
      });
    expect(policy(cfg)).toEqual({ allow: ["exec"] });
    expect(policy(config(server))).toEqual({ deny: ["exec"] });
  },
);

it.each(["ops_room", "🔥"])("uses the tool rules of a button's channel named %s", async (name) => {
  const guilds = { "145": { channels: { [`#${name}`]: { tools: { deny: ["exec"] } } } } };
  const cfg: OpenClawConfig = { channels: { discord: { groupPolicy: "allowlist", guilds } } };
  const components = sendMarked([{ type: "buttons", buttons: [{ label: "A", value: "a" }] }]);
  await tap({
    components,
    customId: controlIds(components)[0]!,
    type: ComponentType.Button,
    thread: { id: "357", guildId: "145", name, type: ChannelType.GuildText },
    ctx: {
      ...context(),
      cfg,
      discordConfig: cfg.channels?.discord,
      guildEntries: {
        "145": { id: "145", channels: { "*": {}, [`#${name}`]: { enabled: true } } },
      },
    },
  });
  const payload = dispatchReplyMock.mock.calls[0]![0].ctx;
  expect(
    discordPlugin.groups?.resolveToolPolicy?.({
      cfg,
      accountId: payload.AccountId,
      groupId: "357",
      groupChannel: payload.GroupPolicyChannel ?? payload.GroupChannel,
      groupSpace: payload.GroupSpace,
    }),
  ).toEqual({ deny: ["exec"] });
});

const lobby = async () => ({ type: ChannelType.GuildText, name: "lobby" });

async function tapInThread(params: {
  parentId?: string;
  parent?: { name: string };
  guild: object;
  fetchChannel: (id: string) => Promise<unknown>;
  isPolicyCurrent?: () => boolean;
  allowFrom?: string[];
  components?: ReturnType<typeof sendMarked>;
}) {
  const cfg: OpenClawConfig = {
    channels: { discord: { groupPolicy: "allowlist", guilds: { "145": params.guild } } },
  };
  const components =
    params.components ?? sendMarked([{ type: "buttons", buttons: [{ label: "A", value: "a" }] }]);
  const result = await tap({
    components,
    customId: controlIds(components)[0]!,
    type: ComponentType.Button,
    thread: {
      id: "357",
      parentId: params.parentId,
      parent: params.parent,
      guildId: "145",
      name: "focus",
    },
    fetchChannel: params.fetchChannel,
    ctx: {
      ...context(params.allowFrom),
      cfg,
      discordConfig: cfg.channels?.discord,
      guildEntries: { "145": params.guild },
      isPolicyCurrent: params.isPolicyCurrent,
    },
  });
  const payload = dispatchReplyMock.mock.calls.at(-1)?.[0].ctx;
  const policy =
    payload &&
    (payload.ConversationToolPolicy ??
      discordPlugin.groups?.resolveToolPolicy?.({
        cfg,
        accountId: payload.AccountId,
        groupId: "357",
        groupParentId: payload.ThreadParentId,
        groupChannel: payload.GroupPolicyChannel ?? payload.GroupChannel,
        groupSpace: payload.GroupSpace,
        senderId: payload.SenderId,
      }));
  const prompt =
    payload &&
    discordPlugin.groups?.resolveSystemPrompt?.({
      cfg,
      chatType: "channel",
      recorded: false,
      accountId: payload.AccountId,
      groupId: "357",
      groupParentId: payload.ThreadParentId,
      groupChannel: payload.GroupPolicyChannel,
      groupSpace: payload.GroupSpace,
    });
  return { ...result, payload, policy, prompt };
}

const missing = async () => {
  throw new Error("Unknown Channel");
};
const cafe = async () => ({ type: ChannelType.GuildText, name: "café" });
const tryAgain = "Could not load this thread's channel. Try this interaction again.";
const unauthorized = "You are not authorized to use this button.";
const deny = { tools: { deny: ["exec"] } };
const allow = { tools: { allow: ["*"] } };
const bothLimits = { ...allow.tools, ...deny.tools };

it.each([
  {
    name: "the parent channel's deny",
    guild: { ...allow, channels: { "*": {}, lobby: deny } },
    expected: deny.tools,
  },
  {
    name: "the parent channel's allow",
    guild: { ...deny, channels: { "*": {}, lobby: allow } },
    expected: allow.tools,
  },
  {
    name: "the deny of a parent channel that loads on the second try",
    guild: { ...allow, channels: { "*": {}, lobby: deny } },
    fetchChannel: vi.fn(lobby).mockRejectedValueOnce(new Error("temporary network failure")),
    expected: deny.tools,
    requests: 2,
  },
  {
    name: "the deny of a parent channel with an accent in its name",
    guild: { ...allow, channels: { "*": {}, café: deny, caf: allow } },
    fetchChannel: cafe,
    expected: bothLimits,
  },
  {
    name: "the deny of a parent channel listed by its short name",
    guild: { ...allow, channels: { "*": {}, caf: deny } },
    fetchChannel: cafe,
    expected: bothLimits,
  },
  {
    name: "the server's deny beside the allow of a parent listed by its short name",
    guild: { ...deny, channels: { "*": {}, caf: { ...allow, users: ["123456789"] } } },
    fetchChannel: cafe,
    expected: bothLimits,
  },
  {
    name: "the allow of a parent channel with an accent that lists the sender",
    guild: {
      ...deny,
      channels: { "*": {}, café: { ...allow, users: ["123456789"] }, caf: {} },
    },
    fetchChannel: cafe,
    expected: allow.tools,
  },
  {
    name: "the deny of a parent channel named with digits",
    guild: { ...allow, channels: { "*": {}, "2024": deny } },
    fetchChannel: async () => ({ type: ChannelType.GuildText, name: "2024" }),
    expected: deny.tools,
  },
  {
    name: "the server's rules without channel names in the settings",
    guild: {
      ...deny,
      channels: { "*": {}, "135000000000009999": allow, "#135000000000008888": allow },
    },
    fetchChannel: missing,
    expected: deny.tools,
    requests: 0,
  },
  {
    name: "the allow of a parent channel listed with #",
    guild: {
      ...deny,
      channels: { "*": {}, "#lobby": { ...allow, users: ["123456789"] } },
    },
    expected: allow.tools,
  },
  {
    name: "the allow of a named # parent that lists the sender",
    parent: { name: "café" },
    guild: {
      ...deny,
      channels: { "*": {}, "#café": { ...allow, users: ["123456789"] } },
    },
    expected: allow.tools,
    requests: 0,
  },
  {
    name: "the server's rules in a named second garden without a wildcard entry",
    parent: { name: "garden" },
    guild: {
      ...deny,
      channels: { "135000000000000444": { ...allow, users: ["1"] }, garden: allow },
    },
    expected: bothLimits,
    requests: 0,
  },
  {
    name: "the server's rules in a second garden that lists the sender",
    guild: {
      ...deny,
      channels: {
        "*": {},
        "135000000000000444": { ...allow, users: ["123456789"] },
        garden: { ...allow, users: ["123456789"] },
      },
    },
    fetchChannel: async () => ({ type: ChannelType.GuildText, name: "garden" }),
    expected: bothLimits,
  },
  {
    name: "the server's rules beside another channel's ID",
    guild: { ...deny, channels: { "*": {}, "222222222222222222": allow, meadow: {} } },
    fetchChannel: async () => ({ type: ChannelType.GuildText, name: "222222222222222222" }),
    expected: deny.tools,
  },
  {
    name: "the server's rules beside another channel's # ID",
    guild: { ...deny, channels: { "*": {}, "#222222222222222222": allow, meadow: {} } },
    fetchChannel: async () => ({ type: ChannelType.GuildText, name: "222222222222222222" }),
    expected: deny.tools,
  },
  {
    name: "the parent's entry by ID",
    guild: { ...allow, channels: { "*": {}, "9001": deny, lobby: allow } },
    fetchChannel: missing,
    expected: deny.tools,
    requests: 0,
  },
  {
    name: "the thread's own entry",
    guild: { ...allow, channels: { "*": {}, "357": deny, lobby: { enabled: false } } },
    fetchChannel: missing,
    expected: deny.tools,
    requests: 0,
  },
])("applies $name to a button in a thread", async ({ requests = 1, ...row }) => {
  setDiscordPolicyBindings("default", [
    { guildKey: "145", channelKey: "garden", channelId: "135000000000000444" },
  ]);
  const fetchChannel = vi.fn(row.fetchChannel ?? lobby);
  const { payload, policy } = await tapInThread({
    parentId: "9001",
    parent: row.parent,
    guild: row.guild,
    fetchChannel,
  });

  expect(policy).toEqual(row.expected);
  expect(payload).toMatchObject({ GroupChannel: "#focus", GroupSubject: "#focus" });
  expect(fetchChannel).toHaveBeenCalledTimes(requests);
});

it.each([
  { name: "no wildcard entry", channels: { lobby: {} }, requests: 0 },
  {
    name: "a disabled wildcard entry",
    channels: { "*": { enabled: false }, lobby: {} },
    requests: 0,
  },
  {
    name: "a wildcard entry without the sender",
    channels: { "*": { users: ["1"] }, lobby: { users: ["123456789"] } },
    requests: 0,
  },
  {
    name: "a parent beside a disabled entry for its short name",
    channels: { "*": {}, café: {}, caf: { enabled: false } },
    fetchChannel: cafe,
  },
  {
    name: "a parent beside an entry for its short name without the sender",
    channels: { "*": {}, café: {}, caf: { users: ["1"] } },
    fetchChannel: cafe,
  },
  {
    name: "a named parent beside a disabled entry for its short name",
    parent: { name: "café" },
    channels: { "*": {}, café: {}, caf: { enabled: false } },
    requests: 0,
  },
  { name: "a disabled parent channel", channels: { "*": {}, lobby: { enabled: false } } },
  { name: "a parent channel without the sender", channels: { "*": {}, lobby: { users: ["1"] } } },
  { name: "a # parent without the sender", channels: { "*": {}, "#lobby": { users: ["1"] } } },
  {
    name: "a parent channel with an accent without the sender",
    channels: { "*": {}, café: { users: ["1"] }, caf: {} },
    fetchChannel: cafe,
  },
  {
    name: "a parent listed by its short name without the sender",
    channels: { "*": {}, caf: { users: ["1"] } },
    fetchChannel: cafe,
  },
  {
    name: "a disabled parent listed by its short name",
    channels: { "*": {}, caf: { enabled: false } },
    fetchChannel: cafe,
  },
  {
    name: "a disabled parent beside an open entry for its short name",
    channels: { "*": {}, café: { enabled: false }, caf: {} },
    fetchChannel: cafe,
  },
  {
    name: "a named # parent without the sender",
    parent: { name: "café" },
    channels: { "*": {}, "#café": { users: ["1"] } },
    requests: 0,
  },
  {
    name: "a named parent without the sender beside an open channel",
    parent: { name: "café" },
    channels: { "*": {}, café: { users: ["1"] }, caf: {} },
    requests: 0,
  },
  {
    name: "a second garden without the sender",
    channels: { "*": {}, "135000000000000444": { users: ["1"] }, garden: { users: ["1"] } },
    fetchChannel: async () => ({ type: ChannelType.GuildText, name: "garden" }),
  },
  {
    name: "a parent channel that can't be loaded",
    channels: { "*": {}, lobby: {} },
    fetchChannel: missing,
    notice: tryAgain,
    requests: 2,
  },
  {
    name: "an unknown parent channel",
    parentId: undefined,
    channels: { "*": {}, lobby: {} },
    notice: tryAgain,
    requests: 0,
  },
])("refuses a button in a thread with $name", async (row) => {
  setDiscordPolicyBindings("default", [
    { guildKey: "145", channelKey: "garden", channelId: "135000000000000444" },
  ]);
  const fetchChannel = vi.fn(row.fetchChannel ?? lobby);
  const { reply, update } = await tapInThread({
    parentId: "parentId" in row ? row.parentId : "9001",
    parent: row.parent,
    guild: { channels: row.channels },
    fetchChannel,
  });

  expect(dispatchReplyMock).not.toHaveBeenCalled();
  expect(update).not.toHaveBeenCalled();
  expect(reply).toHaveBeenCalledExactlyOnceWith({
    content: row.notice ?? unauthorized,
    ephemeral: true,
  });
  expect(fetchChannel).toHaveBeenCalledTimes(row.requests ?? 1);
});

it.each([undefined, { name: "lobby" }])(
  "uses the parent entry's prompt and command rights for an accepted button: %o",
  async (parent) => {
    const { payload, prompt } = await tapInThread({
      parentId: "9001",
      parent,
      allowFrom: ["1"],
      guild: {
        channels: {
          "*": { systemPrompt: "Wildcard" },
          lobby: { systemPrompt: "Parent", users: ["123456789"] },
        },
      },
      fetchChannel: lobby,
    });

    expect(payload).toMatchObject({ CommandAuthorized: true });
    expect(payload?.GroupSystemPrompt).toBeUndefined();
    expect(prompt).toBe("Parent");
  },
);

it("accepts the next click after the parent channel loaded too slowly", async () => {
  const load = createDeferred<unknown>();
  const fetchChannel = vi.fn(() => load.promise);
  const params = {
    parentId: "9001",
    guild: { channels: { "*": {}, lobby: deny } },
    fetchChannel,
    components: sendMarked([{ type: "buttons", buttons: [{ label: "A", value: "a" }] }]),
  };
  vi.useFakeTimers();
  try {
    const pending = tapInThread(params);
    await vi.waitFor(() => expect(fetchChannel).toHaveBeenCalledOnce());
    await vi.advanceTimersByTimeAsync(1_000);
    const first = await pending;
    expect(first.update).not.toHaveBeenCalled();
    expect(first.reply).toHaveBeenCalledExactlyOnceWith({ content: tryAgain, ephemeral: true });
  } finally {
    vi.useRealTimers();
  }
  load.resolve(await lobby());
  await load.promise;
  const { policy } = await tapInThread(params);

  expect(dispatchReplyMock).toHaveBeenCalledOnce();
  expect(policy).toEqual(deny.tools);
  expect(fetchChannel).toHaveBeenCalledTimes(1);
});

it("keeps the button usable when access changes while the parent channel loads", async () => {
  let current = true;
  const params = {
    parentId: "9001",
    guild: { channels: { "*": {}, lobby: {} } },
    fetchChannel: async () => {
      current = false;
      return await lobby();
    },
    isPolicyCurrent: () => current,
    components: sendMarked([{ type: "buttons", buttons: [{ label: "A", value: "a" }] }]),
  };
  const { reply, update } = await tapInThread(params);

  expect(update).not.toHaveBeenCalled();
  expect(dispatchReplyMock).not.toHaveBeenCalled();
  expect(reply).toHaveBeenCalledExactlyOnceWith({
    content: "Access policy changed. Try this interaction again.",
    ephemeral: true,
  });
  current = true;
  await tapInThread(params);
  expect(dispatchReplyMock).toHaveBeenCalledOnce();
});

it("starts a tapped turn under the sender's ingress decision bound to it", async () => {
  const base = context();
  await withRegisteredChannelIngress(
    {
      plugin: discordPlugin,
      config: base.cfg,
      setRuntime: (runtime) => {
        vi.spyOn(discordRuntime, "getDiscordRuntime").mockReturnValue(runtime);
      },
    },
    async (runtime) => {
      const components = sendMarked([{ type: "buttons", buttons: [{ label: "A", value: "a" }] }]);
      const [customId] = controlIds(components);

      await tap({
        components,
        customId: customId!,
        type: ComponentType.Button,
        ctx: { ...base, channelRuntime: runtime.channel },
      });

      const turn = dispatchReplyMock.mock.calls[0]?.[0].ctx;
      expect(turn).toMatchObject({
        ChatType: "direct",
        ConversationRoutePeerId: "123456789",
        MessageSid: "interaction-1",
        ReplyThreading: { implicitCurrentMessage: "deny" },
      });
      expect(
        consumeChannelAdmissionEvidence(readChannelContextAdmissionEvidence(turn!)),
      ).toMatchObject({ ingressState: "present", invoker: { state: "present", kind: "person" } });
    },
  );
});

it("delivers an agent select choice after the component registry is gone", async () => {
  const components = sendMarked([
    { type: "select", placeholder: "Size", options: [{ label: "M", value: "size:m" }] },
  ]);
  const [customId] = controlIds(components);
  clearDiscordComponentEntriesForTest();

  await tap({
    components,
    customId: customId!,
    type: ComponentType.StringSelect,
    values: ["::size:m"],
  });

  expect(lastBody).toBe("callback_data: size:m");
});

it("disables only the agent's controls; a reusable tap leaves the message alone", async () => {
  const components = sendMarked([
    {
      type: "buttons",
      buttons: [
        { label: "Pick", value: "pick" },
        { label: "Docs", action: { type: "url", url: "https://example.com/docs" } },
        { label: "Refresh", value: "refresh", reusable: true },
      ],
    },
  ]);
  const [pickId, refreshId] = controlIds(components);

  const pick = await tap({ components, customId: pickId!, type: ComponentType.Button });
  expect(pick.update).toHaveBeenCalledExactlyOnceWith({
    components: [
      expect.objectContaining({
        components: [
          {
            type: ComponentType.ActionRow,
            components: [
              expect.objectContaining({ custom_id: pickId, disabled: true }),
              expect.not.objectContaining({ disabled: true }),
              expect.objectContaining({ custom_id: refreshId, disabled: true }),
            ],
          },
        ],
      }),
    ],
  });
  const docs = pick.update.mock.calls[0]?.[0].components[0].components[0].components[1];
  expect(docs).toMatchObject({ label: "Docs", url: "https://example.com/docs" });

  const refresh = await tap({ components, customId: refreshId!, type: ComponentType.Button });
  expect(refresh.update).not.toHaveBeenCalled();
  expect(lastBody).toBe("callback_data: refresh");
});

it("disables the controls of a controls-only message so a second tap cannot fire", async () => {
  const components = sendMarked([{ type: "buttons", buttons: [{ label: "Pick", value: "pick" }] }]);
  const [customId] = controlIds(components);

  const { update } = await tap({
    components,
    customId: customId!,
    type: ComponentType.Button,
  });
  expect(lastBody).toBe("callback_data: pick");
  const [{ components: updated }] = update.mock.calls[0]!;
  expect(controlIds(updated)).toEqual([customId]);
  expect(JSON.stringify(updated)).toContain('"disabled":true');
});

it("consumes an agent control that a plugin handler claims", async () => {
  dispatchPluginInteractiveHandlerMock.mockImplementation(async (params: unknown) => {
    // SAFETY: the Discord plugin dispatcher always passes its respond helpers.
    const { respond } = params as { respond: { acknowledge: () => Promise<void> } };
    await respond.acknowledge();
    return { matched: true, handled: true, duplicate: false };
  });
  const components = sendMarked([
    { type: "buttons", buttons: [{ label: "Confirm", value: "orders:confirm" }] },
  ]);
  const [customId] = controlIds(components);

  const { update, acknowledge } = await tap({
    components,
    customId: customId!,
    type: ComponentType.Button,
  });

  expect(dispatchPluginInteractiveHandlerMock).toHaveBeenCalledOnce();
  expect(dispatchPluginInteractiveHandlerMock.mock.calls[0]?.[0]).toMatchObject({
    data: "::orders:confirm",
  });
  expect(JSON.stringify(update.mock.calls[0]?.[0])).toContain('"disabled":true');
  expect(acknowledge).not.toHaveBeenCalled();
  expect(dispatchReplyMock).not.toHaveBeenCalled();
});

it("gives a plugin handler the selected option labels of a stateless select", async () => {
  dispatchPluginInteractiveHandlerMock.mockResolvedValue({
    matched: true,
    handled: true,
    duplicate: false,
  });
  const components = sendMarked([
    { type: "select", placeholder: "Size", options: [{ label: "Medium", value: "sizes:m" }] },
  ]);
  const [customId] = controlIds(components);

  await tap({
    components,
    customId: customId!,
    type: ComponentType.StringSelect,
    values: ["::sizes:m"],
  });

  expect(dispatchPluginInteractiveHandlerMock.mock.calls[0]?.[0]).toMatchObject({
    data: "::sizes:m",
    ctx: { interaction: { kind: "select", values: ["Medium"] } },
  });
});

it.each([
  ["short first", ["pick", "x".repeat(120)]],
  ["long first", ["x".repeat(120), "pick"]],
])(
  "renders all agent controls through the registry when one value does not fit (%s)",
  (_name, values) => {
    const components = sendMarked([
      { type: "buttons", buttons: values.map((value, index) => ({ label: `${index}`, value })) },
      { type: "select", placeholder: "Size", options: [{ label: "M", value: "size:m" }] },
    ]);
    const ids = controlIds(components);
    expect(ids).toHaveLength(3);
    expect(ids.filter((id) => /^agent(?:sel)?:/u.test(id))).toEqual([]);
  },
);

it("keeps duplicate agent values distinct in one message", () => {
  const components = sendMarked([
    {
      type: "buttons",
      buttons: [
        { label: "A", value: "same" },
        { label: "B", value: "same" },
      ],
    },
    { type: "select", placeholder: "One", options: [{ label: "X", value: "x" }] },
    { type: "select", placeholder: "Two", options: [{ label: "X", value: "x" }] },
  ]);
  const ids = controlIds(components);
  expect(ids).toHaveLength(4);
  expect(new Set(ids).size).toBe(4);
});

it("rejects an agent control tapped by a sender outside the allowlist", async () => {
  const components = sendMarked([{ type: "buttons", buttons: [{ label: "A", value: "a" }] }]);
  const [customId] = controlIds(components);

  const { reply, update } = await tap({
    components,
    customId: customId!,
    type: ComponentType.Button,
    allowFrom: ["999"],
  });

  expect(reply).toHaveBeenCalledWith({
    content: "You are not authorized to use this button.",
    ephemeral: true,
  });
  expect(update).not.toHaveBeenCalled();
  expect(dispatchReplyMock).not.toHaveBeenCalled();
});

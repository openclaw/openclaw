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
  thread?: { id: string; parentId?: string; guildId: string; name?: string };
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
    channel: params.thread ? { ...params.thread, type: ChannelType.PublicThread } : undefined,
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
        guildEntries: { "145": { channels: { "*": {}, focus: {} } } },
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

const lobby = async () => ({ type: ChannelType.GuildText, name: "lobby" });

async function tapInThread(params: {
  parentId?: string;
  guild: object;
  fetchChannel: (id: string) => Promise<unknown>;
  isPolicyCurrent?: () => boolean;
  value?: string;
}) {
  const cfg: OpenClawConfig = {
    channels: { discord: { groupPolicy: "allowlist", guilds: { "145": params.guild } } },
  };
  const components = sendMarked([
    { type: "buttons", buttons: [{ label: "A", value: params.value ?? "a" }] },
  ]);
  const result = await tap({
    components,
    customId: controlIds(components)[0]!,
    type: ComponentType.Button,
    thread: { id: "357", parentId: params.parentId, guildId: "145", name: "focus" },
    fetchChannel: params.fetchChannel,
    ctx: {
      ...context(),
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
  return { ...result, payload, policy };
}

it.each([
  {
    name: "the parent channel's deny",
    parentId: "9001",
    guild: { tools: { allow: ["*"] }, channels: { "*": {}, lobby: { tools: { deny: ["exec"] } } } },
    fetchChannel: lobby,
    expected: { deny: ["exec"] },
    requests: 1,
  },
  {
    name: "the parent channel's allow",
    parentId: "9002",
    guild: { tools: { deny: ["exec"] }, channels: { "*": {}, lobby: { tools: { allow: ["*"] } } } },
    fetchChannel: lobby,
    expected: { allow: ["*"] },
    requests: 1,
  },
  {
    name: "the deny of a parent channel with an accent in its name",
    parentId: "9007",
    guild: {
      tools: { allow: ["*"] },
      channels: { "*": {}, café: { tools: { deny: ["exec"] } }, caf: { tools: { allow: ["*"] } } },
    },
    fetchChannel: async () => ({ type: ChannelType.GuildText, name: "café" }),
    expected: { deny: ["exec"] },
    requests: 1,
  },
  {
    name: "the server's rules when only a similar channel has an entry",
    parentId: "9008",
    guild: { tools: { deny: ["exec"] }, channels: { "*": {}, caf: { tools: { allow: ["*"] } } } },
    fetchChannel: async () => ({ type: ChannelType.GuildText, name: "café" }),
    expected: { deny: ["exec"] },
    requests: 1,
  },
  {
    name: "the server's rules when the parent can't be loaded",
    parentId: "9003",
    guild: { tools: { deny: ["exec"] }, channels: { "*": {}, lobby: { tools: { allow: ["*"] } } } },
    fetchChannel: async () => {
      throw new Error("Unknown Channel");
    },
    expected: { deny: ["exec"] },
    requests: 1,
  },
  {
    name: "the server's rules when the parent is unknown",
    parentId: undefined,
    guild: { tools: { deny: ["exec"] }, channels: { "*": {}, lobby: { tools: { allow: ["*"] } } } },
    fetchChannel: lobby,
    expected: { deny: ["exec"] },
    requests: 0,
  },
])("applies $name to a button in a thread", async (row) => {
  const fetchChannel = vi.fn(row.fetchChannel);
  const { payload, policy } = await tapInThread({ ...row, fetchChannel });

  expect(policy).toEqual(row.expected);
  expect(payload).toMatchObject({ GroupChannel: "#focus", GroupSubject: "#focus" });
  expect(fetchChannel).toHaveBeenCalledTimes(row.requests);
});

it.each([
  { name: "no wildcard entry", channels: { lobby: {} }, accepted: false },
  {
    name: "a disabled wildcard entry",
    channels: { "*": { enabled: false }, lobby: {} },
    accepted: false,
  },
  {
    name: "a wildcard entry without the sender",
    channels: { "*": { users: ["1"] }, lobby: { users: ["123456789"] } },
    accepted: false,
  },
  {
    name: "an enabled wildcard entry",
    channels: { "*": {}, lobby: { enabled: false } },
    accepted: true,
  },
])("keeps button access in a thread with $name", async ({ channels, accepted }) => {
  const fetchChannel = vi.fn(lobby);
  const { reply } = await tapInThread({ parentId: "9004", guild: { channels }, fetchChannel });

  expect(dispatchReplyMock).toHaveBeenCalledTimes(accepted ? 1 : 0);
  expect(reply).toHaveBeenCalledTimes(accepted ? 0 : 1);
  if (!accepted) {
    expect(fetchChannel).not.toHaveBeenCalled();
  }
});

it("starts turns in click order while the parent channel loads", async () => {
  const load = createDeferred<unknown>();
  const fetchChannel = vi.fn(() => load.promise);
  const params = { parentId: "9005", guild: { channels: { "*": {} } }, fetchChannel };
  const first = tapInThread({ ...params, value: "first" });
  await vi.waitFor(() => expect(fetchChannel).toHaveBeenCalledTimes(1));
  const second = tapInThread({
    ...params,
    value: "second",
    fetchChannel: vi.fn(lobby),
  });
  await new Promise((resolve) => {
    setTimeout(resolve, 50);
  });
  expect(dispatchReplyMock).not.toHaveBeenCalled();

  load.resolve(await lobby());
  await Promise.all([first, second]);
  expect(dispatchReplyMock.mock.calls.map(([call]) => call.ctx.BodyForAgent)).toEqual([
    "callback_data: first",
    "callback_data: second",
  ]);
  expect(fetchChannel).toHaveBeenCalledTimes(1);
});

it("does not start a turn when access changes while the parent channel loads", async () => {
  let current = true;
  const { reply, update } = await tapInThread({
    parentId: "9006",
    guild: { channels: { "*": {} } },
    fetchChannel: async () => {
      current = false;
      return await lobby();
    },
    isPolicyCurrent: () => current,
  });

  expect(update).toHaveBeenCalledTimes(1);
  expect(dispatchReplyMock).not.toHaveBeenCalled();
  expect(reply).toHaveBeenCalledExactlyOnceWith({
    content: "Access policy changed. Send your request again.",
    ephemeral: true,
  });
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

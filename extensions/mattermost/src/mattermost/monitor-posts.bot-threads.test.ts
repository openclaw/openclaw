import { buildChannelInboundEventContext } from "openclaw/plugin-sdk/channel-inbound";
import {
  consumeChannelAdmissionEvidence,
  readChannelContextAdmissionEvidence,
  withRegisteredChannelIngress,
} from "openclaw/plugin-sdk/channel-ingress-test-runtime";
import { resolveChannelGroupRequireMention } from "openclaw/plugin-sdk/channel-policy";
import { createPluginRuntimeMock } from "openclaw/plugin-sdk/channel-test-helpers";
import { isControlCommandMessage } from "openclaw/plugin-sdk/command-detection";
import { shouldHandleTextCommands } from "openclaw/plugin-sdk/command-surface";
import { withOpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { expect, it, vi } from "vitest";
import { mattermostPlugin } from "../channel.js";
import { setMattermostRuntime } from "../runtime.js";
import type { MattermostConfig } from "../types.js";
import { resolveMattermostAccount } from "./accounts.js";
import type { MattermostIngressPost } from "./monitor-ingress.js";
import { createMattermostPostHandler } from "./monitor-posts.js";
import type { MattermostMonitorContext } from "./monitor-types.js";
import type { OpenClawConfig } from "./runtime-api.js";

const dispatch = vi.hoisted(() => vi.fn());
const hasParticipation = vi.hoisted(() => vi.fn());
const body = "Continue the discussion";
const threadPolicy = (requireMentionInBotThreads: boolean) => ({ requireMentionInBotThreads });

vi.mock("./monitor-turn.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./monitor-turn.js")>()),
  dispatchMattermostInboundTurn: dispatch,
}));
vi.mock("./thread-participation.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./thread-participation.js")>()),
  hasMattermostThreadParticipationWithPersistence: hasParticipation,
}));
vi.mock("openclaw/plugin-sdk/channel-inbound", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/channel-inbound")>()),
  resolveInboundSessionEnvelopeContextAsync: async () => ({ envelopeOptions: {} }),
}));

function setup(
  config: Partial<MattermostConfig> = {},
  botUsername = "bot",
  accountId = "default",
  cfgExtra: OpenClawConfig = {},
) {
  dispatch.mockReset();
  hasParticipation.mockReset().mockResolvedValue(false);
  const mattermost: MattermostConfig = {
    baseUrl: "https://chat.example.test",
    botToken: "fixture-token",
    requireMention: true,
    groupPolicy: "open",
    historyLimit: 0,
    ...config,
  };
  const cfg: OpenClawConfig = { ...cfgExtra, channels: { ...cfgExtra.channels, mattermost } };
  const account = resolveMattermostAccount({ cfg, accountId });
  const core = createPluginRuntimeMock();
  core.channel.inbound.buildContext = buildChannelInboundEventContext;
  core.channel.mentions.buildMentionRegexes = () => [];
  core.channel.groups.resolveRequireMention = resolveChannelGroupRequireMention;
  core.channel.commands.shouldHandleTextCommands = () => false;
  setMattermostRuntime(core);
  const root = { id: "root", channel_id: "room", user_id: "bot" };
  const request = vi.fn(async (endpoint: string) => {
    expect(endpoint).toBe("/posts/root");
    return root;
  });
  const monitor = {
    cfg,
    account,
    core,
    client: { request, baseUrl: account.baseUrl, token: account.botToken },
    botUserId: "bot",
    botUsername,
    groupPolicy: account.config.groupPolicy ?? "open",
    pairing: { readAllowFromStore: async () => [] },
    resources: {
      resolveChannelInfo: async () => ({ id: "room", type: "O" }),
      resolveUserInfo: async (id: string) => ({ id, username: id }),
      resolveMattermostMedia: async () => [],
    },
    runtime: { log: vi.fn(), error: vi.fn() },
    logVerboseMessage: vi.fn(),
  } as unknown as MattermostMonitorContext;
  const handler = createMattermostPostHandler(monitor);
  const receivePost = (post: Partial<MattermostIngressPost>) =>
    handler(
      { id: "follow-up", channel_id: "room", user_id: "sender", message: body, ...post },
      { data: { sender_name: "sender" } },
    );
  const receive = (message = body, id = "follow-up") =>
    receivePost({ id, root_id: "root", message });
  return { core, monitor, root, request, receive, receivePost };
}

it("retains host admission for an ordinary post in its final thread session", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const f = setup({
      requireMention: false,
      groupPolicy: "allowlist",
      groupAllowFrom: ["sender"],
    });
    await withRegisteredChannelIngress(
      { plugin: mattermostPlugin, config: f.monitor.cfg, setRuntime: setMattermostRuntime },
      async (runtime) => {
        f.core.channel.inbound.ingress = runtime.channel.inbound.ingress;
        f.core.channel.inbound.buildContext = runtime.channel.inbound.buildContext;
        f.core.channel.routing.resolveAgentRoute = runtime.channel.routing.resolveAgentRoute;
        await f.receive();
        const context = dispatch.mock.calls[0]?.[1].ctxPayload;
        expect(context).toMatchObject({
          SessionKey: "agent:main:mattermost:channel:room:thread:root",
          SenderId: "sender",
          MessageSid: "follow-up",
          NativeChannelId: "room",
          MessageThreadId: "root",
        });
        expect(
          consumeChannelAdmissionEvidence(readChannelContextAdmissionEvidence(context)),
        ).toMatchObject({
          ingressState: "present",
          invoker: {
            state: "present",
            kind: "person",
            rawPrincipalRef: JSON.stringify(["mattermost", "default", "sender"]),
          },
          decisionCoverage: "enforced",
        });
      },
    );
  });
});

const policy = {
  implicitMentions: { threadParticipation: true },
  accounts: { work: { implicitMentions: { threadParticipation: false } } },
};
const relaxedThread = { ...threadPolicy(true), groups: { "*": threadPolicy(false) } };
const explicitOnly = {
  implicitMentions: { threadParticipation: false },
  groupAllowFrom: ["sender"],
};
const mention = "@bot continue the discussion";
const mentioned = { BodyForAgent: "continue the discussion", WasMentioned: true };
const commanded = {
  ...mentioned,
  BodyForAgent: "/reset",
  CommandAuthorized: true,
  CommandSource: "text",
};
const threadReply = { BodyForAgent: body, MessageThreadId: "root" };
const accountRequirement = { requireMention: false, ...threadPolicy(true) };
const groupRequirement = {
  ...threadPolicy(false),
  groups: { "*": threadPolicy(false), room: threadPolicy(true) },
};
type Options = {
  activation?: string;
  commands?: boolean;
  accountId?: string;
  engaged?: boolean;
  botUsername?: string;
  rootAuthor?: string;
  rootError?: boolean;
  request?: boolean;
};
const explicit = { activation: mention, commands: true };
const onchar = { ...explicitOnly, chatmode: "onchar" } satisfies Partial<MattermostConfig>;
const activatedChat = {
  WasMentioned: true,
  commandText: "",
  CommandAuthorized: false,
  CommandTurn: { kind: "normal" },
};
const noMention = threadPolicy(false);
const noDetector = { botUsername: "", rootAuthor: "someone-else", engaged: false };
const disabled = { ...noMention, groupPolicy: "disabled" } satisfies Partial<MattermostConfig>;
const denied = {
  ...noMention,
  groupPolicy: "allowlist",
  groupAllowFrom: ["trusted"],
} satisfies Partial<MattermostConfig>;
it.each([
  ["default follow-up", {}, { BodyForAgent: body, WasMentioned: true }],
  ["channel policy", policy, { AccountId: "default", WasMentioned: true }],
  ["account participation override", policy, null, { accountId: "work" }],
  ["wildcard bot-thread override", relaxedThread, threadReply, { engaged: false }],
  ["explicit mention", explicitOnly, mentioned, explicit],
  ["authorized command", explicitOnly, commanded, { ...explicit, activation: "/reset" }],
  [
    "bang-prefixed chat from an authorized sender",
    onchar,
    { ...activatedChat, RawBody: "! hello team", BodyForAgent: "hello team" },
    { ...explicit, activation: "! hello team" },
  ],
  [
    "a slash command quoted after a custom chat trigger",
    { ...onchar, oncharPrefixes: ["??"] },
    { ...activatedChat, RawBody: "?? /reset", BodyForAgent: "/reset" },
    { ...explicit, activation: "?? /reset" },
  ],
  ["an explicit command in onchar mode", onchar, commanded, { ...explicit, activation: "/reset" }],
  [
    "an explicit Bash request after a mention",
    onchar,
    { commandText: "/bash help", BodyForAgent: "/bash help", CommandAuthorized: true },
    { ...explicit, activation: "@bot /bash help" },
  ],
  [
    "an explicit command that also matches a chat prefix",
    { ...onchar, oncharPrefixes: ["/"] },
    { commandText: "/reset", CommandAuthorized: true, CommandSource: "text" },
    { ...explicit, activation: "/reset" },
  ],
  [
    "a bang outside the configured chat prefixes",
    { ...onchar, oncharPrefixes: [">"] },
    { commandText: "!poll", CommandAuthorized: true },
    { ...explicit, activation: "@bot !poll" },
  ],
  ["account bot-thread requirement", accountRequirement, true, { activation: mention }],
  ["exact group bot-thread requirement", groupRequirement, true, { activation: mention }],
  ["another author's thread without detectors", threadPolicy(true), true, noDetector],
  ["unreadable root", noMention, null, { rootError: true, request: true, engaged: false }],
  ["disabled group", disabled, null, { request: false }],
  ["unlisted sender", denied, null, { request: false }],
] satisfies Array<[string, Partial<MattermostConfig>, object | true | null, Options?]>)(
  "applies %s",
  async (_name, config, expected, options: Options = {}) => {
    const { activation, commands, accountId = "default", engaged = true } = options;
    const f = setup(config, options.botUsername ?? "bot", accountId);
    if (options.rootAuthor) {
      f.root.user_id = options.rootAuthor;
    }
    if (options.rootError) {
      f.request.mockRejectedValue(new Error("Mattermost API 403 Forbidden"));
    }
    if (commands) {
      f.core.channel.commands.isControlCommandMessage = isControlCommandMessage;
      f.core.channel.commands.shouldHandleTextCommands = shouldHandleTextCommands;
    }
    hasParticipation.mockResolvedValue(engaged);
    if (activation) {
      await f.receive();
      expect(dispatch).not.toHaveBeenCalled();
    }
    await f.receive(activation, activation ? "activated-follow-up" : undefined);
    expect(dispatch).toHaveBeenCalledTimes(expected ? 1 : 0);
    if (expected && expected !== true) {
      expect(dispatch.mock.calls[0]?.[1].ctxPayload).toMatchObject(expected);
    }
    if (options.request !== undefined) {
      expect(f.request.mock.calls.length > 0).toBe(options.request);
    }
  },
);

const botPost = {
  id: "post-1",
  user_id: "other-bot",
  message: "status update",
  create_at: 1_714_000_000_000,
  props: { from_bot: "true" },
};

const human = { user_id: "alice", props: {} };
const botMentioned = { message: "@bot status update" };
it.each([
  ["default admits bot posts", {}, {}, true],
  ["allowBots=false ignores bot posts", { allowBots: false }, {}, false],
  ["allowBots=false keeps human posts", { allowBots: false }, human, true],
  ["mentions drops an unmentioned bot post", { allowBots: "mentions" }, {}, false],
  ["mentions admits an explicit mention", { allowBots: "mentions" }, botMentioned, true],
  ["mentions keeps unmentioned human posts", { allowBots: "mentions" }, human, true],
  [
    "channel override beats wildcard and account",
    { allowBots: false, groups: { "*": { allowBots: false }, room: { allowBots: true } } },
    {},
    true,
  ],
  ["wildcard override beats account", { groups: { "*": { allowBots: false } } }, {}, false],
] satisfies Array<[string, Partial<MattermostConfig>, Partial<MattermostIngressPost>, boolean]>)(
  "%s",
  async (_name, config, post, admitted) => {
    await setup({ requireMention: false, ...config }).receivePost({ ...botPost, ...post });
    expect(dispatch).toHaveBeenCalledTimes(admitted ? 1 : 0);
  },
);

it("does not count thread participation as a mention for allowBots=mentions", async () => {
  const { receivePost: receive } = setup({ allowBots: "mentions", requireMention: true });
  hasParticipation.mockResolvedValue(true);

  await receive({ ...botPost, root_id: "root" });
  expect(dispatch).not.toHaveBeenCalled();

  await receive({ ...botPost, ...human, id: "post-2", root_id: "root" });
  expect(dispatch).toHaveBeenCalledOnce();
});

it("reports bot-pair facts with merged loop protection config", async () => {
  const { receivePost: receive } = setup(
    {
      requireMention: false,
      botLoopProtection: { windowSeconds: 600 },
      groups: {
        "*": { botLoopProtection: { cooldownSeconds: 1800, maxEventsPerWindow: 10 } },
        room: { botLoopProtection: { maxEventsPerWindow: 6 } },
      },
    },
    "bot",
    "default",
    { channels: { defaults: { botLoopProtection: { enabled: true } } } },
  );

  await receive(botPost);
  await receive({ ...botPost, ...human, id: "post-2" });

  expect(dispatch.mock.calls.map(([, params]) => params.botLoopProtection)).toEqual([
    {
      scopeId: "default",
      conversationId: "room",
      senderId: "other-bot",
      receiverId: "bot",
      eventId: "post-1",
      config: { windowSeconds: 600, cooldownSeconds: 1800, maxEventsPerWindow: 6 },
      defaultsConfig: { enabled: true },
      defaultEnabled: true,
      nowMs: 1_714_000_000_000,
    },
    undefined,
  ]);
});

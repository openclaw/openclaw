import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { feishuPlugin } from "../extensions/feishu/api.js";
import { googlechatPlugin } from "../extensions/googlechat/api.js";
import { imessagePlugin } from "../extensions/imessage/api.js";
import { ircPlugin } from "../extensions/irc/api.js";
import { linePlugin } from "../extensions/line/api.js";
import { matrixPlugin } from "../extensions/matrix/api.js";
import { nextcloudTalkPlugin } from "../extensions/nextcloud-talk/api.js";
import { finalizeInboundContext } from "../src/auto-reply/reply/inbound-context.js";
import {
  prepareReplyConversation,
  resolveConversationSystemPrompt,
  selectSystemPromptConversation,
} from "../src/auto-reply/reply/prompt-session-context.js";
import type { MsgContext } from "../src/auto-reply/templating.js";
import { resolveGroupSessionKey } from "../src/config/sessions/group.js";
import { deriveSessionMetaPatch, deriveSessionOrigin } from "../src/config/sessions/metadata.js";
import type { SessionEntry } from "../src/config/sessions/types.js";
import type { OpenClawConfig } from "../src/config/types.openclaw.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../src/plugins/runtime.js";
import { createTestRegistry } from "../src/test-utils/channel-plugins.js";
import { normalizeSessionDeliveryState } from "../src/utils/delivery-context.shared.js";

type Rules = Record<string, { systemPrompt?: string; requireMention?: boolean }>;
type Chat = Pick<
  MsgContext,
  | "From"
  | "OriginatingTo"
  | "ChatType"
  | "GroupSubject"
  | "GroupChannel"
  | "GroupSpace"
  | "GroupPolicyChannel"
  | "MessageThreadId"
>;
type Channel = {
  id: string;
  map: "groups" | "rooms";
  own: string;
  other: string;
  otherCase?: string;
  unknown: string;
  group: (id: string) => Chat;
  direct: (id: "1" | "2") => Chat;
  wildcard: string | undefined;
  entryWithoutPrompt: string | undefined;
  otherCaseRule?: string;
  ownAfterAnotherGroup: string | undefined;
};

const lineId = (kind: "C" | "U", digit: string) => `${kind}${digit.repeat(31)}a`;
const channels: Channel[] = [
  {
    id: "googlechat",
    map: "groups",
    own: "spaces/AbCdEf1",
    other: "spaces/XyZ2",
    otherCase: "spaces/abcdef1",
    unknown: "googlechat:somewhere",
    group: (id) => ({
      From: "googlechat:users/1",
      OriginatingTo: `googlechat:${id}`,
      ChatType: "channel",
      GroupSpace: "Operations",
      GroupPolicyChannel: id,
    }),
    direct: (id) => ({
      From: `googlechat:users/${id}`,
      OriginatingTo: `googlechat:spaces/Dm${id}`,
      ChatType: "direct",
    }),
    wildcard: "Any",
    entryWithoutPrompt: undefined,
    otherCaseRule: "Any",
    ownAfterAnotherGroup: "Own",
  },
  {
    id: "irc",
    map: "groups",
    own: "#Ops",
    other: "#random",
    otherCase: "#oPS",
    unknown: "irc:two words",
    group: (id) => ({
      From: `channel:${id}`,
      OriginatingTo: `channel:${id}`,
      ChatType: "group",
      GroupSubject: id,
    }),
    direct: (id) => ({
      From: `irc:nick${id}`,
      OriginatingTo: `irc:nick${id}`,
      ChatType: "direct",
    }),
    wildcard: undefined,
    entryWithoutPrompt: undefined,
    otherCaseRule: "Own",
    ownAfterAnotherGroup: "Own",
  },
  {
    id: "line",
    map: "groups",
    own: lineId("C", "1"),
    other: lineId("C", "2"),
    otherCase: lineId("C", "1").toLowerCase(),
    unknown: "line:somewhere",
    group: (id) => ({
      From: `line:group:${id}`,
      OriginatingTo: `line:group:${id}`,
      ChatType: "group",
      GroupSubject: "Operations",
    }),
    direct: (id) => ({
      From: `line:${lineId("U", id)}`,
      OriginatingTo: `line:${lineId("U", id)}`,
      ChatType: "direct",
    }),
    wildcard: "Any",
    entryWithoutPrompt: "Any",
    otherCaseRule: "Any",
    ownAfterAnotherGroup: "Own",
  },
  {
    id: "nextcloud-talk",
    map: "rooms",
    own: "abcd1234",
    other: "efgh5678",
    otherCase: "ABCD1234",
    unknown: "nextcloud-talk:zzzz9999",
    group: (id) => ({
      From: `nextcloud-talk:room:${id}`,
      OriginatingTo: `nextcloud-talk:${id}`,
      ChatType: "group",
      GroupSubject: "Operations",
    }),
    direct: (id) => ({
      From: `nextcloud-talk:person${id}`,
      OriginatingTo: `nextcloud-talk:direct${id}`,
      ChatType: "direct",
    }),
    wildcard: "Any",
    entryWithoutPrompt: undefined,
    otherCaseRule: "Own",
    ownAfterAnotherGroup: "Own",
  },
  {
    id: "imessage",
    map: "groups",
    own: "7",
    other: "8",
    unknown: "chat_id:99",
    group: (id) => ({
      From: `imessage:group:${id}`,
      OriginatingTo: `chat_id:${id}`,
      ChatType: "group",
      GroupSubject: "Operations",
    }),
    direct: (id) => ({
      From: `imessage:+1555000000${id}`,
      OriginatingTo: `chat_id:4${id}`,
      ChatType: "direct",
    }),
    wildcard: "Any",
    entryWithoutPrompt: "Any",
    ownAfterAnotherGroup: undefined,
  },
  {
    id: "matrix",
    map: "groups",
    own: "!Ops:example.org",
    other: "!Random:example.org",
    otherCase: "!ops:example.org",
    unknown: "room:!elsewhere:example.org",
    group: (id) => ({
      From: `matrix:channel:${id}`,
      OriginatingTo: `room:${id}`,
      ChatType: "channel",
      GroupSubject: "Operations",
      GroupChannel: id,
    }),
    direct: (id) => ({
      From: `matrix:@user${id}:example.org`,
      OriginatingTo: `room:!Dm${id}:example.org`,
      ChatType: "direct",
    }),
    wildcard: "Any",
    entryWithoutPrompt: undefined,
    otherCaseRule: "Any",
    ownAfterAnotherGroup: "Own",
  },
  {
    id: "feishu",
    map: "groups",
    own: "oc_ops1",
    other: "oc_random2",
    otherCase: "OC_Ops1",
    unknown: "chat:oc_elsewhere",
    group: (id) => ({
      From: "feishu:ou_user1",
      OriginatingTo: `chat:${id}`,
      ChatType: "group",
      GroupSubject: "Operations",
    }),
    direct: (id) => ({
      From: `feishu:ou_user${id}`,
      OriginatingTo: `user:ou_user${id}`,
      ChatType: "direct",
    }),
    wildcard: "Any",
    entryWithoutPrompt: undefined,
    otherCaseRule: "Own",
    ownAfterAnotherGroup: "Own",
  },
];

describe.each(channels)("$id group instructions", (channel) => {
  beforeEach(() => {
    setActivePluginRegistry(
      createTestRegistry(
        [
          googlechatPlugin,
          ircPlugin,
          linePlugin,
          nextcloudTalkPlugin,
          imessagePlugin,
          matrixPlugin,
          feishuPlugin,
        ].map((plugin) => ({ pluginId: plugin.id, source: "test", plugin })),
      ),
    );
  });
  afterEach(() => resetPluginRuntimeStateForTest());

  const config = (rules: Rules, accounts?: Record<string, Rules>): OpenClawConfig => ({
    channels: {
      [channel.id]: {
        [channel.map]: rules,
        ...(accounts
          ? {
              accounts: Object.fromEntries(
                Object.entries(accounts).map(([id, own]) => [id, { [channel.map]: own }]),
              ),
            }
          : {}),
      },
    },
  });
  const message = (chat: Chat, accountId: string) =>
    finalizeInboundContext({
      Body: "Hello",
      Provider: channel.id,
      Surface: channel.id,
      OriginatingChannel: channel.id,
      AccountId: accountId,
      ...chat,
    });
  const live = (cfg: OpenClawConfig, chat: Chat, accountId = "default") => {
    const ctx = message(chat, accountId);
    return resolveConversationSystemPrompt({
      cfg,
      conversation: prepareReplyConversation({
        ctx,
        groupResolution: resolveGroupSessionKey(ctx) ?? undefined,
      }),
      recorded: false,
      messagePrompt: ctx.GroupSystemPrompt,
    });
  };
  const followUp = (
    cfg: OpenClawConfig,
    to: string | undefined,
    latest: Chat,
    accountId = "default",
    threadId?: string,
  ) => {
    const ctx = message(latest, accountId);
    const sessionEntry: SessionEntry = {
      sessionId: "conversation",
      updatedAt: 1,
      chatType: "direct",
      ...deriveSessionMetaPatch({ ctx, sessionKey: "agent:main:main" }),
      delivery: normalizeSessionDeliveryState({
        context: {
          channel: channel.id,
          to: latest.OriginatingTo,
          accountId,
          threadId: latest.MessageThreadId,
        },
        origin: deriveSessionOrigin(ctx),
      }),
    };
    const event = { InternalTurnSource: "event" } as const;
    const recorded = prepareReplyConversation({ ctx: event, sessionEntry });
    return resolveConversationSystemPrompt({
      cfg,
      conversation: selectSystemPromptConversation(
        prepareReplyConversation({
          ctx: {
            ...event,
            Provider: channel.id,
            OriginatingChannel: channel.id,
            OriginatingTo: to,
            AccountId: accountId,
            MessageThreadId: threadId,
          },
          sessionEntry,
        }),
        recorded,
        sessionEntry,
      ),
      recorded: true,
    });
  };
  const own = channel.group(channel.own);
  const other = channel.group(channel.other);
  const rules: Rules = {
    "*": { systemPrompt: "Any" },
    [channel.own]: { systemPrompt: "Own" },
    [channel.other]: { systemPrompt: "Other" },
  };

  it.each<[string, Rules, string | undefined]>([
    ["its own entry", rules, "Own"],
    ["an edited entry", { ...rules, [channel.own]: { systemPrompt: "Edited" } }, "Edited"],
    ["a removed rule", {}, undefined],
    ["the wildcard", { "*": { systemPrompt: "Any" } }, channel.wildcard],
    [
      "an entry without a prompt",
      { "*": { systemPrompt: "Any" }, [channel.own]: { requireMention: false } },
      channel.entryWithoutPrompt,
    ],
    [
      "an entry with a blank prompt",
      { "*": { systemPrompt: "Any" }, [channel.own]: { systemPrompt: " " } },
      undefined,
    ],
    ...(channel.otherCase
      ? [
          [
            "an entry in another letter case",
            { "*": { systemPrompt: "Any" }, [channel.otherCase]: { systemPrompt: "Own" } },
            channel.otherCaseRule,
          ] satisfies [string, Rules, string | undefined],
        ]
      : []),
  ])("uses the same rule live and in a follow-up: %s", (_name, configured, expected) => {
    const cfg = config(configured);
    expect({
      live: live(cfg, own),
      followUp: followUp(cfg, own.OriginatingTo, own),
      withoutAddress: followUp(cfg, undefined, own),
    }).toEqual({ live: expected, followUp: expected, withoutAddress: expected });
  });

  it("answers its own group while another group is the session's latest", () => {
    expect(followUp(config(rules), own.OriginatingTo, other)).toBe(channel.ownAfterAnotherGroup);
  });

  it.runIf(channel.id === "matrix" || channel.id === "feishu")(
    "uses the group's rule in a thread or topic",
    () => {
      const cfg = config(rules);
      const thread = { ...own, MessageThreadId: "$Root1" };
      expect(live(cfg, thread)).toBe("Own");
      for (const latest of [thread, { ...own, MessageThreadId: "$Root2" }, own, other]) {
        expect(followUp(cfg, own.OriginatingTo, latest, "default", "$Root1")).toBe("Own");
      }
      expect(followUp(cfg, undefined, thread)).toBe("Own");
    },
  );

  it("keeps each account's own rules", () => {
    const cfg = config(
      { [channel.own]: { systemPrompt: "Shared" } },
      {
        home: { [channel.own]: { systemPrompt: "Home" } },
        work: { [channel.own]: { systemPrompt: "Work" } },
      },
    );
    for (const [accountId, expected] of [
      ["home", "Home"],
      ["work", "Work"],
    ] as const) {
      expect(live(cfg, own, accountId)).toBe(expected);
      expect(followUp(cfg, own.OriginatingTo, own, accountId)).toBe(expected);
    }
  });

  it("gives direct chats and unknown addresses no rule", () => {
    const cfg = config(rules);
    const direct = channel.direct("1");
    expect(live(cfg, direct)).toBeUndefined();
    for (const latest of [direct, channel.direct("2"), own]) {
      expect(followUp(cfg, direct.OriginatingTo, latest)).toBeUndefined();
      expect(followUp(cfg, channel.unknown, latest)).toBeUndefined();
    }
  });

  it("finds the rule for a session recorded before the update", () => {
    expect(
      followUp(config(rules), own.OriginatingTo, { ...own, GroupPolicyChannel: undefined }),
    ).toBe("Own");
  });
});

it("picks no Google Chat rule when an older session could match two spaces", () => {
  expect(
    googlechatPlugin.groups?.resolveSystemPrompt?.({
      cfg: {
        channels: {
          googlechat: {
            groups: {
              "*": { systemPrompt: "Any" },
              "spaces/AbC": { systemPrompt: "First" },
              "spaces/aBc": { systemPrompt: "Second" },
            },
          },
        },
      },
      chatType: "channel",
      recorded: true,
      groupId: "spaces/abc",
    }),
  ).toBeUndefined();
});

it("picks no Matrix wildcard while a room alias is unresolved", () => {
  expect(
    matrixPlugin.groups?.resolveSystemPrompt?.({
      cfg: {
        channels: {
          matrix: {
            groups: {
              "*": { systemPrompt: "Any" },
              "#ops:example.org": { systemPrompt: "Own" },
            },
          },
        },
      },
      chatType: "channel",
      recorded: true,
      groupId: "!Ops:example.org",
      groupChannel: "!Ops:example.org",
    }),
  ).toBeUndefined();
});

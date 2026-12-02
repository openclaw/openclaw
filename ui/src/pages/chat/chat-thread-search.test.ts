// @vitest-environment node
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { normalizeMessage } from "../../lib/chat/message-normalizer.ts";
import { messageRecoveryKey } from "./chat-message-recovery.ts";
import {
  groupsOf,
  messagesOf,
  message as chatMessage,
} from "./chat-thread-fixtures.test-support.ts";
import { createProps, type CachedChatItemsProps } from "./chat-thread.test-support.ts";
import { buildCachedChatItems, resetChatThreadState } from "./chat-thread.ts";

beforeEach(() => resetChatThreadState());
const user = chatMessage.bind(null, "user");
const assistant = chatMessage.bind(null, "assistant");
const messageGroups = (props: Partial<CachedChatItemsProps>) =>
  groupsOf(buildCachedChatItems(createProps(props)));

it.each([
  ["JSON Tree member", '"status": "ready"', '{"status":"ready"}'],
  ["fenced JSON Tree member", '"id": 9007199254740993', '```json\n{"id":9007199254740993}\n```'],
  [
    "Raw JSON across lines",
    '"left":"alpha", "right":"beta"',
    '{\n  "left":"alpha",\n  "right":"beta"\n}',
  ],
  ["inline code", "Title: fix(review)", "Title: `fix(review): keep proof`"],
  ["emphasis", "ready for review", "**Ready** for _review_"],
  ["plain prose whitespace", "17.\tSynthetic", "Transcript 0 message 17.\nSynthetic detail."],
  ["Unicode case folding", "ſearch", "**Search**"],
  ["composed query", "CAFÉ now", "**Cafe**\u0301 now"],
  ["decomposed query", "cafe\u0301 now", "**Café** now"],
  ["hex color", "Use #ffffff now", "**Use** #ffffff now"],
  ["link label", "see the docs", "See [the docs](https://docs.openclaw.ai/chat)"],
  ["link target", "docs.openclaw.ai/chat", "See [the docs](https://docs.openclaw.ai/chat)"],
  ["html block", "proof steps", "<details>\n<summary>Proof</summary>\n\nsteps\n</details>"],
  ["shortened file link", "open foo.ts now", "Open `/tmp/src/foo.ts` now"],
])("matches transcript search across %s", (_case, query, source) => {
  const texts = messageGroups({
    messages: [
      user("Unrelated prompt", 1_000),
      assistant(source, 1_001),
      assistant("Title: fix(other)", 1_002),
    ],
    searchOpen: true,
    searchQuery: query,
  }).flatMap((group) => group.messages.map(({ message }) => normalizeMessage(message).content));

  expect(texts).toEqual([[{ type: "text", text: source }]]);
});

it.each([
  ["raw HTML", "hello <b>world</b>"],
  ["a message above the parse budget", `**hello** world ${"x".repeat(40_000)}`],
  ["a JSON message", '{"value":"**hello** world"}'],
  ["text around an image", "Hello ![chart](https://example.com/chart.png) world"],
  [
    "text around a positioned image",
    [
      { type: "text", text: "Hello" },
      { type: "image", mimeType: "image/png", data: "cG5n" },
      { type: "text", text: "world" },
    ],
  ],
])("does not match across content the transcript renders differently: %s", (_case, source) => {
  const groups = messageGroups({
    messages: [assistant(source, 1_000)],
    searchOpen: true,
    searchQuery: "hello world",
  });

  expect(groups).toEqual([]);
});

it("matches across an expired pairing image in the same search", () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(1_000);
  onTestFinished(() => clock.mockRestore());
  const message = assistant([
    { type: "text", text: "Hello" },
    { type: "openclaw_pairing_qr", image_url: "data:image/png;base64,cG5n", expiresAtMs: 1_001 },
    { type: "text", text: "world" },
  ]);
  const props = { messages: [message], searchOpen: true, searchQuery: "hello world" };
  expect(messageGroups(props)).toEqual([]);
  clock.mockReturnValue(1_001);
  expect(messagesOf(messageGroups(props))).toEqual([message]);
});

it("does not omit a visible color when matching a phrase", () => {
  expect(
    messageGroups({
      messages: [assistant("**Use** #fff now", 1_000)],
      searchOpen: true,
      searchQuery: "Use now",
    }),
  ).toEqual([]);
});

it.each(["1. hello", "1.\nhello"])("does not treat ordered-list markers as prose: %s", (source) => {
  expect(
    messageGroups({
      messages: [assistant(source, 1_000)],
      searchOpen: true,
      searchQuery: "1.\thello",
    }),
  ).toEqual([]);
});

it("finds a sent skill by its current display name without labeling literal references", () => {
  const sent = user("Review $agent_transcript now", 1_000);
  const props = {
    messages: [
      sent,
      assistant("Review $agent_transcript now", 1_001),
      user("Review `$agent_transcript` now", 1_002),
    ],
    searchOpen: true,
    searchQuery: "Review Agent Transcript now",
  };
  const skillCommands = [
    {
      key: "agent_transcript",
      name: "agent_transcript",
      description: "Review a conversation",
      source: "skill",
      skillReferenceable: true,
      skillDisplayName: "Agent Transcript",
    },
  ] as const;
  expect(messageGroups(props)).toEqual([]);
  expect(messagesOf(messageGroups({ ...props, skillCommands }))).toEqual([sent]);
  expect(messageGroups(props)).toEqual([]);
});

it("keeps selected mention labels literal while searching surrounding formatting", () => {
  const source = "**Ask** @**Ada** now";
  const metadata = {
    __openclaw: { humanMentions: [{ profileId: "ada", start: 8, end: 16 }] },
  };
  const messages = [
    user(source, 1_000, metadata),
    assistant(
      [
        { type: "image", mimeType: "image/png", data: "cG5n" },
        { type: "text", text: source },
      ],
      1_001,
      metadata,
    ),
  ];
  expect(
    messagesOf(messageGroups({ messages, searchOpen: true, searchQuery: "Ask **Ada** now" })),
  ).toEqual(messages);
  expect(messageGroups({ messages, searchOpen: true, searchQuery: "Ask @Ada now" })).toEqual([]);
  expect(
    messagesOf(messageGroups({ messages, searchOpen: true, searchQuery: "@**Ada** now" })),
  ).toEqual(messages);
});

it("searches recovered Markdown with the document rendering budget", () => {
  const message = assistant("Preview", 1_000, { __openclaw: { id: "full", truncated: true } });
  const markdown = "**Use** #fff now " + "x".repeat(40_000);
  expect(
    messageGroups({
      messages: [message],
      searchOpen: true,
      searchQuery: "Use #fff now",
      messageRecovery: {
        revision: 1,
        messages: new Map([
          [messageRecoveryKey(undefined, "full"), { status: "loaded", markdown, revision: 1 }],
        ]),
      },
    }),
  ).toHaveLength(1);
});

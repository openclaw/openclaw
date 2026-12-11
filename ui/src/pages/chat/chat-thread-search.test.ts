// @vitest-environment node
import { beforeEach, expect, it, vi } from "vitest";
import { markdownVisibleTexts } from "../../components/markdown-visible-text.ts";
import { normalizeMessage } from "../../lib/chat/message-normalizer.ts";
import { messageRecoveryKey } from "./chat-message-recovery.ts";
import {
  groupsOf,
  messagesOf,
  message as chatMessage,
} from "./chat-thread-fixtures.test-support.ts";
import { createProps, type CachedChatItemsProps } from "./chat-thread.test-support.ts";
import { buildCachedChatItems, resetChatThreadState } from "./chat-thread.ts";
import { compileTranscriptSearch } from "./chat-transcript-query.ts";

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
  [
    "html block",
    "proof steps",
    "<details>\n<summary><strong>Proof</strong></summary>\n\nsteps\n</details>",
  ],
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
])("does not match across content the transcript renders differently: %s", (_case, source) => {
  const groups = messageGroups({
    messages: [assistant(source, 1_000)],
    searchOpen: true,
    searchQuery: "hello world",
  });

  expect(groups).toEqual([]);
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

it("finds phrases across session titles and keeps their references searchable", () => {
  const linked = assistant(
    "For the release, **see** agent:main:design-notes. This is ready.",
    1_000,
  );
  const props = { messages: [linked, assistant("Unrelated", 1_001)], searchOpen: true };
  let title: string | undefined = "Design notes";
  const find = (query: string) =>
    messagesOf(
      messageGroups({
        ...props,
        searchQuery: compileTranscriptSearch(query, (key) =>
          key === "agent:main:design-notes" ? title : undefined,
        ),
      }),
    );
  expect(find("design notes")).toEqual([linked]);
  expect(find("see Design notes")).toEqual([linked]);
  expect(find("Design notes. This")).toEqual([linked]);
  expect(find("agent:main:design-notes")).toEqual([linked]);
  expect(find("see agent:main:design-notes")).toEqual([linked]);
  expect(find("Release review")).toEqual([]);
  title = "Release review";
  expect(find("see Release review")).toEqual([linked]);
  expect(find("see Design notes")).toEqual([]);
  title = undefined;
  expect(find("see Release review")).toEqual([]);
  expect(find("see agent:main:design-notes")).toEqual([linked]);
});

it("reuses prepared session text until the current reader returns different titles", () => {
  const source = 'See agent:main:design-notes.\n\n~~~json\n{"status":"ready"}\n~~~';
  const read = markdownVisibleTexts({}, source, { assistant: true }).readSessionProjections!;
  let reads = 0;
  const design = () => {
    reads += 1;
    return "Design notes";
  };
  const first = read(design);
  expect(first).toHaveLength(2);
  expect(first.every(({ text }) => text.includes("See Design notes."))).toBe(true);
  expect(reads).toBe(1);
  expect(read(design)).toBe(first);
  expect(reads).toBe(2);
  expect(read(() => "Review notes").every(({ text }) => text.includes("See Review notes."))).toBe(
    true,
  );
  expect(read(design)).toEqual(first);
  expect(read(() => undefined)).toEqual([]);
});

it.each([
  ["See\n\nagent:main:design-notes.", "see Design notes"],
  ["agent:main:design-notes to agent:main:release-log.", "Design notes to Release log"],
  ["See agent:main:design-notes cafe\u0301.", "Design notes café"],
])("keeps title-boundary context searchable: %s", (source, query) => {
  const linked = assistant(source, 1_000);
  const searchQuery = compileTranscriptSearch(query, (key) =>
    key === "agent:main:design-notes" ? "Design notes" : "Release log",
  );
  expect(messagesOf(messageGroups({ messages: [linked], searchOpen: true, searchQuery }))).toEqual([
    linked,
  ]);
});

it("bounds unmatched title searches instead of rescanning unchanged prose", () => {
  const source =
    "Start " + "unchanged ".repeat(200) + "see agent:main:design-notes. " + "tail ".repeat(200);
  const lengths: number[] = [];
  const search = vi.spyOn(String.prototype, "search").mockImplementation(function (
    this: string,
    pattern,
  ) {
    if (pattern instanceof RegExp && pattern.source === "quiet\\s+cobalt\\s+release") {
      lengths.push(this.length);
    }
    return (typeof pattern === "string" ? new RegExp(pattern) : pattern)[Symbol.search](this);
  });
  try {
    expect(
      compileTranscriptSearch("quiet cobalt release", () => "Design notes").matches!(
        assistant(source, 1_000),
      ),
    ).toBe(false);
    expect(Math.max(...lengths)).toBeGreaterThan(2_000);
    expect(lengths.at(-1)).toBeLessThanOrEqual(
      "Design notes".length + 2 * ("quiet cobalt release".length - 1),
    );
  } finally {
    search.mockRestore();
  }
});

it("keeps selected mention labels literal while searching surrounding formatting", () => {
  const source = "**Ask** @**Ada** now";
  const message = user(source, 1_000, {
    __openclaw: { humanMentions: [{ profileId: "ada", start: 8, end: 16 }] },
  });
  expect(
    messageGroups({ messages: [message], searchOpen: true, searchQuery: "Ask **Ada** now" }),
  ).toHaveLength(1);
  expect(
    messageGroups({ messages: [message], searchOpen: true, searchQuery: "Ask @Ada now" }),
  ).toEqual([]);
  expect(
    messageGroups({ messages: [message], searchOpen: true, searchQuery: "@**Ada** now" }),
  ).toHaveLength(1);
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

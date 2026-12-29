// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { markdownVisibleTexts } from "../../components/markdown-visible-text.ts";
import type { ChatItem } from "../../lib/chat/chat-types.ts";
import { normalizeMessage } from "../../lib/chat/message-normalizer.ts";
import { messageRecoveryKey } from "./chat-message-recovery.ts";
import {
  groupsOf,
  messagesOf,
  message as chatMessage,
} from "./chat-thread-fixtures.test-support.ts";
import { buildItems, type CachedChatItemsProps } from "./chat-thread.test-support.ts";
import { resetChatThreadState } from "./chat-thread.ts";
import { compileTranscriptSearch } from "./chat-transcript-query.ts";

beforeEach(() => resetChatThreadState());
const user = chatMessage.bind(null, "user");
const assistant = chatMessage.bind(null, "assistant");
const messageGroups = (props: Partial<CachedChatItemsProps>) =>
  groupsOf(buildItems({ searchOpen: true, ...props }));
const searchMessage = (message: unknown, searchQuery: string) =>
  messageGroups({ messages: [message], searchQuery });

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
  [
    "formatted text above the previous parse budget",
    "hello world",
    `**hello** world ${"x".repeat(40_000)}`,
  ],
  [
    "bracketed formatted text above the JSON shortcut bound",
    "hello world",
    `[Contents](https://example.com/docs)\n\n**hello** world ${"x".repeat(50_000)}\n\n[end]`,
  ],
])("matches transcript search across %s", (_case, query, source) => {
  const texts = messageGroups({
    messages: [
      user("Unrelated prompt", 1_000),
      assistant(source, 1_001),
      assistant("Title: fix(other)", 1_002),
    ],
    searchQuery: query,
  }).flatMap((group) => group.messages.map(({ message }) => normalizeMessage(message).content));

  expect(texts).toEqual([[{ type: "text", text: source }]]);
});

it.each([
  ["raw HTML", "hello <b>world</b>"],
  ["a JSON message", '{"value":"**hello** world"}'],
  ["text around an image", "Hello ![chart](https://example.com/chart.png) world"],
])("does not match across content the transcript renders differently: %s", (_case, source) => {
  const groups = searchMessage(assistant(source, 1_000), "hello world");

  expect(groups).toEqual([]);
});

it("does not omit a visible color when matching a phrase", () => {
  expect(searchMessage(assistant("**Use** #fff now", 1_000), "Use now")).toEqual([]);
});

it.each(["1. hello", "1.\nhello"])("does not treat ordered-list markers as prose: %s", (source) => {
  expect(searchMessage(assistant(source, 1_000), "1.\thello")).toEqual([]);
});

it("finds a sent skill by its current display name without labeling literal references", () => {
  const sent = user("Review $agent_transcript now", 1_000);
  const props = {
    messages: [
      sent,
      assistant("Review $agent_transcript now", 1_001),
      user("Review `$agent_transcript` now", 1_002),
    ],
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
  const props = { messages: [linked, assistant("Unrelated", 1_001)] };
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
  expect(messagesOf(messageGroups({ messages: [linked], searchQuery }))).toEqual([linked]);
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
  expect(searchMessage(message, "Ask **Ada** now")).toHaveLength(1);
  expect(searchMessage(message, "Ask @Ada now")).toEqual([]);
  expect(searchMessage(message, "@**Ada** now")).toHaveLength(1);
});

it("searches recovered Markdown with the chat rendering budget", () => {
  const message = assistant("Preview", 1_000, { __openclaw: { id: "full", truncated: true } });
  const markdown = "**Use** #fff now " + "x".repeat(40_000);
  expect(
    messageGroups({
      messages: [message],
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

it("searches the formatted portion of an oversized recovered reply", () => {
  const message = assistant("Preview", 1_000, {
    __openclaw: { id: "full-oversized", truncated: true },
  });
  const markdown = `Use **blue** now\n\n${"x".repeat(150_000)}\n\nUse **green** now`;
  expect(markdown).not.toContain("Use blue now");
  const groups = (searchQuery: string) =>
    messageGroups({
      messages: [message],
      searchQuery,
      messageRecovery: {
        revision: 1,
        messages: new Map([
          [
            messageRecoveryKey(undefined, "full-oversized"),
            { status: "loaded", markdown, revision: 1 },
          ],
        ]),
      },
    });
  expect(groups("Use blue now")).toHaveLength(1);
  expect(groups("Use green now")).toHaveLength(1);
});

it("searches the formatted prefix of an oversized completed reply", () => {
  const markdown = `Use **blue** now\n\n${"x".repeat(150_000)}`;
  expect(markdown).not.toContain("Use blue now");
  expect(searchMessage(assistant(markdown, 1_000), "Use blue now")).toHaveLength(1);
});

it("finds a formatted live prefix when only the unfinished tail falls back", () => {
  const prefix = "Use **blue** now\n\n";
  const row = `| ${"wide cell ".repeat(70)} | ${"detail ".repeat(35)} |\n`;
  const source = `${prefix}| Heading | Detail |\n| --- | --- |\n${row.repeat(90)}`;
  expect(source.length).toBeGreaterThan(80_000);
  const stream = {
    kind: "stream",
    key: "live-formatted-prefix-fallback-tail",
    text: source,
    startedAt: 1_000,
    isStreaming: true,
  } satisfies Extract<ChatItem, { kind: "stream" }>;
  const findLive = (query: string) =>
    compileTranscriptSearch(query).matchesStreams!([stream], () => ({
      message: { role: "assistant", content: [{ type: "text", text: source }] },
    }));
  expect(findLive("Use blue now")).toBe(true);
  expect(findLive("Use **blue** now")).toBe(true);
});

it("matches live Find to the literal display fallback for reference-bearing streams", () => {
  const source = `Use **blue** now\n\n${"x".repeat(40_000)}\n\n[proof]: https://example.com/proof\n`;
  expect(source.length).toBeGreaterThan(40_000);
  const stream = {
    kind: "stream",
    key: "live-reference-budget",
    text: source,
    startedAt: 1_000,
    isStreaming: true,
  } satisfies Extract<ChatItem, { kind: "stream" }>;
  const findLive = (query: string) =>
    compileTranscriptSearch(query).matchesStreams!([stream], () => ({
      message: { role: "assistant", content: [{ type: "text", text: source }] },
    }));
  expect(findLive("Use blue now")).toBe(false);
  expect(findLive("Use **blue** now")).toBe(true);
  expect(searchMessage(assistant(source, 1_000), "Use blue now")).toHaveLength(1);
});

it.each([40_001, 139_000])(
  "keeps formatted Find visible for user, assistant, and recovered replies with %i characters of padding",
  (padding) => {
    const markdown = `Use **blue** now\n\n${"x".repeat(padding)}`;
    expect(searchMessage(user(markdown, 1_000), "Use blue now")).toHaveLength(1);
    expect(searchMessage(assistant(markdown, 1_000), "Use blue now")).toHaveLength(1);
    const recovered = assistant("Preview", 1_000, {
      __openclaw: { id: `recovered-${padding}`, truncated: true },
    });
    expect(
      messageGroups({
        messages: [recovered],
        searchQuery: "Use blue now",
        messageRecovery: {
          revision: 1,
          messages: new Map([
            [
              messageRecoveryKey(undefined, `recovered-${padding}`),
              { status: "loaded", markdown, revision: 1 },
            ],
          ]),
        },
      }),
    ).toHaveLength(1);
  },
);

it("normalizes line endings before cutting the Find projection", () => {
  const markdown = `${"a".repeat(138_900)}${"\r\n".repeat(1_000)}Use **blue** now`;
  expect(markdown.length).toBeGreaterThan(140_000);
  expect(markdown.replace(/\r\n/gu, "\n").length).toBeLessThan(140_000);
  expect(markdown).not.toContain("Use blue now");
  expect(searchMessage(user(markdown, 1_000), "Use blue now")).toHaveLength(1);
});

describe("recovered command output", () => {
  const recovered = {
    role: "custom",
    customType: "legacy-owed-exec-result:input-1",
    content:
      "Command output recovered after restart. The original requester could not be restored, so this output was saved without starting another turn.\n\nExec failed (amber-at, code 1, 4m):\n[build] compiled module_17.ts in 51ms\nBuild  **failed**",
    display: true,
    timestamp: 1_000,
  };
  const noticeTexts = (searchQuery: string) =>
    buildItems({ searchOpen: true, messages: [recovered], searchQuery }).flatMap((item) =>
      item.kind === "notice" ? [item.text] : [],
    );

  it.each(["original requester", "compiled module_17.ts", "Build **failed**"])(
    "keeps the notice when Find matches the text it shows: %s",
    (query) => {
      expect(noticeTexts(query)).toHaveLength(1);
    },
  );

  it.each(["no reply was started", "Build failed", "text"])(
    "drops the notice when Find matches only text it doesn't show: %s",
    (query) => {
      expect(noticeTexts(query)).toEqual([]);
    },
  );
});

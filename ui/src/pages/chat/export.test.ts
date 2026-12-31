import MarkdownIt from "markdown-it";
import { expect, it, vi } from "vitest";
import { useMockCleanup } from "../../test-helpers/mock-cleanup.ts";
import { buildChatMarkdown, exportChatMarkdown } from "./export.ts";

useMockCleanup({ realTimers: true });

const toolCall = {
  role: "assistant",
  content: [{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "notes.txt" } }],
};
const textBlock = (text: string, type = "output_text") => [{ type, text }];
function msg(role: string, content: unknown, extra: Record<string, unknown> = {}) {
  return { role, content, ...extra };
}
const header = "# Chat with OpenClaw\n\n";
const transcript = (messages: unknown[]) => buildChatMarkdown(messages, "OpenClaw");
const md = new MarkdownIt({ html: true });
const headingsIn = (markdown: string | null) =>
  md
    .parse(markdown ?? "", {})
    .filter((token) => token.type === "heading_open" && token.tag === "h2" && token.level === 0);
const withSummaries = (text: string, summaries: string[]) =>
  transcript([
    {
      role: "assistant",
      content: [
        { type: "text", text },
        ...summaries.map((summary, index) => ({
          type: "toolResult",
          details: {
            pluginView: {
              type: "plugin_view",
              pluginId: "incidents",
              viewId: "incident",
              version: 7,
              payload: {},
              summary,
              toolCallId: `call-${index}`,
              toolName: "show_incident",
            },
          },
        })),
      ],
    },
    msg("user", "Next turn", { senderLabel: "Kai" }),
  ]);

it("exports the canonical form of a requester-private command reply", () => {
  const content = textBlock("Setup code: [redacted]");
  const markdown = transcript([
    msg("assistant", textBlock("synthetic-private-code"), {
      openclawPrivateCommand: { content, text: "Setup code: [redacted]" },
    }),
  ]);
  expect(markdown).toContain("Setup code: [redacted]");
  expect(markdown).not.toContain("synthetic-private-code");
});

it("exports saved inline summaries for direct and nested results, without component payloads", () => {
  const view = {
    type: "plugin_view",
    pluginId: "incidents",
    viewId: "incident",
    version: 7,
    payload: { incidentId: "private-reference" },
    summary: "Incident is investigating.",
    toolCallId: "call",
    toolName: "show_incident",
  };
  const markdown = buildChatMarkdown(
    [
      {
        role: "assistant",
        runId: "second",
        content: [{ type: "toolResult", details: { pluginView: view } }],
      },
    ],
    "OpenClaw",
  );
  expect(markdown?.match(/Incident is investigating\./g)).toHaveLength(1);
  expect(markdown).not.toContain("private-reference");
  expect(markdown).not.toContain("plugin_view");
});

it.each([
  ["empty", []],
  ["tool-only", [toolCall]],
  ["image-only", [msg("assistant", [{ type: "image", data: "synthetic-image" }])]],
  ["commentary", [msg("assistant", "Checking notes", { phase: "commentary" })]],
  ["whitespace", [msg("toolResult", " \n\t")]],
] satisfies [string, unknown[]][])("does not download %s", (_name, messages) => {
  const createObjectURL = vi.spyOn(URL, "createObjectURL");
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click");

  expect(transcript(messages)).toBeNull();
  expect(exportChatMarkdown(messages, "OpenClaw")).toBe("empty");
  expect(createObjectURL).not.toHaveBeenCalled();
  expect(click).not.toHaveBeenCalled();
});

it("downloads one readable Markdown file for a populated transcript", async () => {
  vi.useFakeTimers();
  const createObjectURL = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:chat-export");
  const revokeObjectURL = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

  expect(
    exportChatMarkdown(
      [
        msg("user", "What can you export?", { timestamp: 1_000 }),
        msg("assistant", "A readable conversation.", { timestamp: 2_000 }),
      ],
      "OpenClaw",
    ),
  ).toBe("downloaded");

  expect(createObjectURL).toHaveBeenCalledOnce();
  expect(click).toHaveBeenCalledOnce();
  expect(revokeObjectURL).not.toHaveBeenCalled();
  await vi.runOnlyPendingTimersAsync();
  expect(revokeObjectURL).toHaveBeenCalledWith("blob:chat-export");
  const blob = createObjectURL.mock.calls[0]![0] as Blob;
  expect(blob).toMatchObject({ type: "text/markdown" });
  const markdown = await blob.text();
  expect(markdown).toContain("# Chat with OpenClaw");
  expect(markdown).toContain("## Message");
  expect(markdown).toContain("What can you export?");
  expect(markdown).toContain("## OpenClaw");
  expect(markdown).toContain("A readable conversation.");
});

it("uses transcript speaker normalization and preserves prepared literal control text", () => {
  const markdown = transcript([
    msg("USER", "Please check the build.", {
      senderLabel: "Kai (123e4567-e89b-12d3-a456-426614174000)",
    }),
    msg("ASSISTANT", textBlock("The build passed."), {
      __openclaw: { senderName: "Build assistant" },
      timestamp: 1_000,
    }),
    { ...toolCall, timestamp: 2_000 },
    msg("tool_result", "  exit 0\n", { toolCallId: "call-1" }),
    msg("assistant", "NO_REPLY"),
  ]);

  expect(markdown).toBe(
    header +
      "## Kai\n\nPlease check the build.\n\n" +
      "## Build assistant (1970-01-01T00:00:01.000Z)\n\nThe build passed.\n\n" +
      "## OpenClaw\n\nNO_REPLY\n",
  );
});

it("drops messages carrying a tool envelope, even with an assistant role", () => {
  expect(transcript([msg("assistant", "Body", { toolCallId: "" })])).toBeNull();
});

it("keeps a user turn whose content mixes in tool blocks", () => {
  const message = msg("user", [null, ...textBlock("Body", "text"), { type: "tool_result" }]);
  expect(transcript([message])).toBe(`${header}## Message\n\nBody\n`);
});

it("preserves imported content and attribution", () => {
  const body = "    indented code\n\nMEDIA:https://example.invalid/report.pdf";
  const framed =
    '<<<EXTERNAL_UNTRUSTED_CONTENT id="1234567890abcdef">>>\nSource: External\n---\n' +
    body +
    '\n<<<END_EXTERNAL_UNTRUSTED_CONTENT id="1234567890abcdef">>>';
  const message = {
    role: "assistant",
    senderLabel: "Imported assistant (123e4567-e89b-12d3-a456-426614174000)",
    __openclaw: { idempotencyKey: "fixture-catalog:thread:message", senderName: "Other name" },
    timestamp: "1000",
    content: framed,
  };
  const original = structuredClone(message);

  expect(transcript([message])).toBe(`${header}## Imported assistant\n\n${body}\n`);
  expect(message).toEqual(original);
});

it("closes unclosed fenced code blocks at turn boundaries without swallowing later headings", () => {
  const cases = [
    {
      input: "Intro\n```ts\nconst answer = 42;",
      expected: "Intro\n```ts\nconst answer = 42;\n```",
    },
    { input: "````md\n```js\nconst inner = 1;", expected: "````md\n```js\nconst inner = 1;\n````" },
    { input: "~~~\nline\n", expected: "~~~\nline\n~~~" },
    { input: "~~~~md\n~~~\n# inside\n", expected: "~~~~md\n~~~\n# inside\n~~~~" },
    { input: "  ```py\nx = 1", expected: "  ```py\nx = 1\n```" },
    { input: "```ts\rconst cr = 1;\r", expected: "```ts\rconst cr = 1;\r```" },
    {
      input: "```js\nconst ok = true;\n```\nAfter code.",
      expected: "```js\nconst ok = true;\n```\nAfter code.",
    },
    {
      input: "~~~js\nconst ok = true;\n~~~\nAfter tilde.",
      expected: "~~~js\nconst ok = true;\n~~~\nAfter tilde.",
    },
    {
      input: "1. item\n\n   ```js\n   x = 1\n\nNot indented",
      expected: "1. item\n\n   ```js\n   x = 1\n\nNot indented",
    },
    { input: "> ```js\n> quoted", expected: "> ```js\n> quoted" },
    { input: "```foo`bar\nplain", expected: "```foo`bar\nplain" },
    { input: "<!--\n```js\n-->\nVisible text.", expected: "<!--\n```js\n-->\nVisible text." },
    {
      input: "\uFEFFIntro\n```js\nconst answer = 42;",
      expected: "\uFEFFIntro\n```js\nconst answer = 42;\n```",
    },
    { input: "\uFEFF```js\nx", expected: "\uFEFF```js\nx" },
    {
      input: "<!-- comment -->\n```js\nconst afterComment = 1;",
      expected: "<!-- comment -->\n```js\nconst afterComment = 1;\n```",
    },
  ];

  for (const { input, expected } of cases) {
    const markdown = transcript([
      msg("assistant", input),
      msg("user", "Next turn", { senderLabel: "Kai" }),
    ]);
    expect(markdown).toBe(`${header}## OpenClaw\n\n${expected}\n\n## Kai\n\nNext turn\n`);
    expect(headingsIn(markdown)).toHaveLength(2);
  }
});

it("keeps a block that closes later in the same turn and closes a block that consumes a summary", () => {
  for (const { text, summaries, expected } of [
    {
      text: "```ts\nconst cut = 1;",
      summaries: ["Incident summary."],
      expected: "```ts\nconst cut = 1;\n```\n\nIncident summary.",
    },
    {
      text: "- Item\n\n  ```text\n  value",
      summaries: ["  ```"],
      expected: "- Item\n\n  ```text\n  value\n\n  ```",
    },
    {
      text: "> ```\n> value",
      summaries: ["> ```"],
      expected: "> ```\n> value\n\n> ```",
    },
    { text: "```\nvalue", summaries: ["```\nDone."], expected: "```\nvalue\n\n```\nDone." },
    {
      text: "<!-- notes",
      summaries: ["```\n-->\nIncident summary."],
      expected: "<!-- notes\n\n```\n-->\nIncident summary.",
    },
    {
      text: "<!-- notes",
      summaries: ["```\n-->\n~~~\ncut"],
      expected: "<!-- notes\n\n```\n-->\n~~~\ncut\n~~~",
    },
    {
      text: "~~~text\nfirst",
      summaries: ["second\n~~~\n**Done**"],
      expected: "~~~text\nfirst\n\nsecond\n~~~\n**Done**",
    },
    {
      text: "```\nfirst",
      summaries: ["second", "third\n```", "Incident summary."],
      expected: "```\nfirst\n\nsecond\n\nthird\n```\n\nIncident summary.",
    },
    {
      text: "````\nfirst",
      summaries: ["```\nsecond\n```", "Incident summary."],
      expected: "````\nfirst\n````\n\n```\nsecond\n```\n\nIncident summary.",
    },
  ]) {
    const markdown = withSummaries(text, summaries);
    expect(markdown).toBe(`${header}## OpenClaw\n\n${expected}\n\n## Kai\n\nNext turn\n`);
    expect(headingsIn(markdown)).toHaveLength(2);
  }
});

it("keeps later headings when closing a fence exposes an unfinished HTML comment", () => {
  const markdown = transcript([
    msg("assistant", "~~~text"),
    msg("user", "<!-- notes\n~~~", { senderLabel: "Kai" }),
    msg("assistant", "Visible reply"),
    msg("user", "-->", { senderLabel: "Kai" }),
  ]);
  expect(markdown).toBe(
    header +
      "## OpenClaw\n\n~~~text\n~~~\n\n" +
      "## Kai\n\n<!-- notes\n~~~\n-->\n\n" +
      "## OpenClaw\n\nVisible reply\n\n" +
      "## Kai\n\n-->\n",
  );
  expect(headingsIn(markdown)).toHaveLength(4);
});

it("closes a list fence before an indented summary", () => {
  const markdown = withSummaries("- Item\n\n  ```text\n  value", ["  **Done**"]);
  expect(markdown).toContain("  value\n  ```\n\n  **Done**");
  expect(md.render(markdown ?? "")).toContain("<strong>Done</strong>");
  expect(headingsIn(markdown)).toHaveLength(2);
});

it("ends an unfinished HTML comment before the next speaker heading", () => {
  const markdown = transcript([
    msg("assistant", "<!-- notes"),
    msg("user", "```\n-->\nVisible.", { senderLabel: "Kai" }),
    msg("assistant", "Last turn"),
  ]);
  expect(markdown).toBe(
    header +
      "## OpenClaw\n\n<!-- notes\n-->\n\n" +
      "## Kai\n\n```\n-->\nVisible.\n```\n\n" +
      "## OpenClaw\n\nLast turn\n",
  );
  expect(headingsIn(markdown)).toHaveLength(3);
});

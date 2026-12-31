import MarkdownIt from "markdown-it";
import { expect, it, vi } from "vitest";
import { renderCommonMarkHtml } from "../../../../packages/markdown-core/src/commonmark-html.js";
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
const htmlReader = new MarkdownIt({ html: true });
const plainReader = new MarkdownIt();
const readers = {
  "Markdown-it": (markdown: string) => htmlReader.render(markdown),
  "Markdown-it without HTML": (markdown: string) => plainReader.render(markdown),
  Micromark: renderCommonMarkHtml,
  "GitHub tag filter": (markdown: string) =>
    renderCommonMarkHtml(markdown).replace(/<(?=\/?(?:script|style|textarea|title)\b)/giu, "&lt;"),
};
const turnsAsSaved = (turns: string[][]) =>
  `${header}${turns.map((parts, index) => [`## Speaker ${index + 1}`, ...parts].join("\n\n")).join("\n\n")}\n`;
const exportTurns = (turns: string[][]) =>
  transcript(
    turns.map(([text, ...summaries], turn) => ({
      role: "assistant",
      senderLabel: `Speaker ${turn + 1}`,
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
              toolCallId: `call-${turn}-${index}`,
              toolName: "show_incident",
            },
          },
        })),
      ],
    })),
  ) ?? "";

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
    { input: "  ```py\nx = 1", expected: "  ```py\nx = 1\n  ```" },
    { input: "```ts\rconst cr = 1;\r", expected: "```ts\rconst cr = 1;\r```" },
    { input: "> ```js\n> quoted", expected: "> ```js\n> quoted\n> ```" },
    {
      input: "\uFEFFIntro\n```js\nconst answer = 42;",
      expected: "\uFEFFIntro\n```js\nconst answer = 42;\n```",
    },
    {
      input: "<!-- comment -->\n```js\nconst afterComment = 1;",
      expected: "<!-- comment -->\n```js\nconst afterComment = 1;\n```",
    },
    {
      input: "<details>\n```js\nconst cut = 1;",
      expected: "<details>\n```js\nconst cut = 1;\n <!--\n```text\n```\n-->\n\n</details>",
    },
  ];

  for (const { input, expected } of cases) {
    expect(exportTurns([[input], ["Next turn"]])).toBe(turnsAsSaved([[expected], ["Next turn"]]));
  }
});

it.each([
  "```js\nconst ok = true;\n```\nAfter code.",
  "~~~js\nconst ok = true;\n~~~\nAfter tilde.",
  "1. item\n\n   ```js\n   x = 1\n\nNot indented",
  "```foo`bar\nplain",
  "```md\n[x]: <note>\n```",
  "[x]: <note>\n\nSee `[y]: <note>`.",
  "[ref]: <a>\n:",
  "[x]: <a>\n---",
  '<img src="https://example.com/x.png">\n\n```js\nconst ok = true;\n```',
  "<details>\n\n- Item\n</details>",
  "- Item\n<br>",
  "- Item\n  <br>\n  Use `Array<string>`.",
  "1. Item\n   <br>\n   Use `Array<string>`.",
  "- Outer\n  - Inner\n    <br>\n    Use `Array<string>`.",
  "- Item\n<br>\n\nUse `Array<string>`.",
  "> Note\n    <br>\n    Use `Array<string>`.",
  "# Title\nText\n<br>\nUse `Array<string>`.",
  "<details>\n<summary>Log</summary>\n\n```js\nx\n```\n\n</details>\n\n<img src='x'>\n\nif a < b",
])("keeps a finished turn as it was saved: %j", (text) => {
  expect(exportTurns([[text], ["Next turn"]])).toBe(turnsAsSaved([[text], ["Next turn"]]));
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
      text: "- Item\n\n  ```text\n  value",
      summaries: ["  **Done**"],
      expected: "- Item\n\n  ```text\n  value\n  ```\n\n  **Done**",
    },
    { text: "```\nvalue", summaries: ["```\nDone."], expected: "```\nvalue\n\n```\nDone." },
    {
      text: "```\nvalue",
      summaries: ["```\nDone.\n```js\ncut"],
      expected: "```\nvalue\n\n```\nDone.\n```js\ncut\n```",
    },
    {
      text: "<details>\nLog",
      summaries: ["Done.\n\n</details>"],
      expected: "<details>\nLog\n\nDone.\n\n</details>",
    },
    {
      text: "<details>\nLog",
      summaries: ["Incident summary."],
      expected: "<details>\nLog\n\n</details>\n\nIncident summary.",
    },
    {
      text: "<details>\nLog",
      summaries: ["<details>\nSummary text"],
      expected: "<details>\nLog\n\n</details>\n\n<details>\nSummary text\n\n</details>",
    },
    {
      text: "<details>\nLog",
      summaries: ["<details>\n<summary>S</summary>\n\nSummary text\n\n</details>"],
      expected:
        "<details>\nLog\n\n</details>\n\n<details>\n<summary>S</summary>\n\nSummary text\n\n</details>",
    },
    {
      text: "<details>\nLog",
      summaries: ["More log.\n\n</details>\n\n<details>\nSecond"],
      expected: "<details>\nLog\n\nMore log.\n\n</details>\n\n<details>\nSecond\n\n</details>",
    },
    {
      text: "<!-- notes\n```",
      summaries: ["-->\nIncident summary."],
      expected: "<!-- notes\n```\n```\n\n-->\nIncident summary.",
    },
    {
      text: "<!-- notes",
      summaries: ["still notes\n-->\nIncident summary."],
      expected: "<!-- notes\n\nstill notes\n-->\nIncident summary.",
    },
    {
      text: "<!-- notes",
      summaries: ["Incident summary."],
      expected: "<!-- notes\n-->\n\nIncident summary.",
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
    {
      text: "> ```js\n> first",
      summaries: ["> Second", "Incident summary."],
      expected: "> ```js\n> first\n\n> Second\n\nIncident summary.",
    },
    {
      text: "[badge]: /badge.png",
      summaries: ["![<details>][badge]"],
      expected: "[badge]: /badge.png\n\n![<details>][badge]",
    },
  ]) {
    expect(exportTurns([[text, ...summaries], ["Next turn"]])).toBe(
      turnsAsSaved([[expected], ["Next turn"]]),
    );
  }
});

function visibleOutsideCode(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) {
    return node.textContent ?? "";
  }
  if (
    node.nodeType !== Node.ELEMENT_NODE ||
    /^(?:code|pre|details|textarea|script|style|title|template|select|svg|iframe|xmp)$/iu.test(
      node.nodeName,
    )
  ) {
    return "";
  }
  return Array.from(node.childNodes, visibleOutsideCode).join("");
}

it.each<{ name: string; turns: string[][] }>([
  {
    name: "a fence hiding an unfinished comment",
    turns: [["~~~text"], ["<!-- notes\n~~~"], ["Visible reply"], ["-->"]],
  },
  {
    name: "a fence hiding an unfinished box",
    turns: [["~~~text"], ["<details>\n~~~"], ["Visible reply"], ["</details>"]],
  },
  {
    name: "a fence marker in an unfinished comment",
    turns: [["<!-- notes"], ["```\n-->\nVisible."], ["Last turn"]],
  },
  {
    name: "a fence inside an unfinished comment before a summary",
    turns: [["<!-- notes\n```", "-->\nIncident summary."], ["Last turn"]],
  },
  {
    name: "a fence marker only one reader sees",
    turns: [["<details>\n```js\nx\n</details>"], ["```"], ["Visible reply"]],
  },
  {
    name: "a tag line after a list item",
    turns: [["- x\n</pre>\n</pre>\n```", "```"], ["```"], ["Visible reply"]],
  },
  {
    name: "a summary whose fence follows a blank line",
    turns: [["- x", "\n  ```\nfoo\n```"], ["Visible reply"]],
  },
  {
    name: "a tag line before a summary's fence",
    turns: [["- m\n<m r=''>\n**", "  ~~~"], ["~~~"], ["Visible reply"]],
  },
  {
    name: "a tag line inside an unfinished fence",
    turns: [["```"], ["<m r=''>"], ["```"], ["Visible reply"]],
  },
  {
    name: "a tag line before a later fence marker",
    turns: [["~~~"], ["<e>\n~~~"], ["Visible reply"]],
  },
  {
    name: "a list fence readers place differently",
    turns: [["  1. y\n\t```<select>"], ["Visible reply"]],
  },
  {
    name: "a box inside a tag GitHub shows as text",
    turns: [["<textarea>\n<details>"], ["Visible reply"], ["</details>"]],
  },
  {
    name: "a comment hiding a box before a summary",
    turns: [["<?php", "<details>", "Visible reply"], ["Last turn"]],
  },
  {
    name: "a fence in a box before a summary",
    turns: [["<div>\n```\nx\n</div>", "Visible reply"], ["Last turn"]],
  },
  ...[
    "<div hidden>",
    "<table>",
    "<template>",
    "<select>",
    "<pre>",
    "<script>",
    "<style>",
    "<textarea>",
    "<svg><title>",
    "a <b> c",
    "- item <u>",
    '<div class="cut',
    "<?php",
    "<!DOCTYPE",
    "<![CDATA[",
  ].map((text) => ({ name: text, turns: [[text], ["Visible reply"], ["Last turn"]] })),
])("keeps later messages visible in every reader after $name", ({ turns }) => {
  const markdown = exportTurns(turns);
  const speakers = turns.map((_, index) => `Speaker ${index + 1}`);
  const replies = turns.flat().filter((text) => /^(?:Visible reply|Last turn)$/u.test(text));
  const summaryLines = turns
    .flat()
    .flatMap((text) => text.split("\n"))
    .filter((line) => line === "Incident summary.");
  for (const [reader, render] of Object.entries(readers)) {
    const page = new DOMParser().parseFromString(render(markdown), "text/html").body;
    const visible = Array.from(page.children)
      .filter(({ localName }) => localName === "h2" || localName === "p")
      .map(({ innerHTML }) => innerHTML);
    expect(visible, reader).toEqual(expect.arrayContaining([...speakers, ...replies]));
    if (summaryLines.length) {
      const outsideCode = visibleOutsideCode(page);
      for (const line of summaryLines) {
        expect(outsideCode, reader).toContain(line);
      }
    }
  }
  let position = 0;
  for (const line of turns.flat().flatMap((text) => text.split("\n"))) {
    position = markdown.indexOf(line, position) + line.length;
    expect(position).toBeGreaterThanOrEqual(line.length);
  }
});

it("exports an unfinished remote image without calling DOMParser", () => {
  vi.stubGlobal(
    "DOMParser",
    class {
      parseFromString(): never {
        throw new Error("DOMParser must not be called");
      }
    },
  );
  let markdown = "";
  try {
    markdown = exportTurns([['<details>\n<img src="https://example.com/x.png">'], ["Next turn"]]);
  } finally {
    vi.unstubAllGlobals();
  }
  expect(markdown).toBe(
    turnsAsSaved([
      ['<details>\n<img src="https://example.com/x.png">\n\n</details>'],
      ["Next turn"],
    ]),
  );
});

it.each([
  { name: "a quote", text: "> quoted\n<a>", gitHub: "> quoted\n\n<a>" },
  { name: "a list item, written as empty", text: "- Item\n<b/>", gitHub: "- Item\n\n<b/>" },
  {
    name: "an indented line in a quote",
    text: "> > quoted\n    # title\nmore\n<a>",
    gitHub: "> > quoted\n    # title\nmore\n\n<a>",
  },
  {
    name: "a link target before a table",
    text: "[x]: <a>\na | b\n--- | ---",
    gitHub: "\\[x]: <a>\na | b\n--- | ---",
  },
  {
    name: "a link name before a table",
    text: "[x]: /url\n[y]: /url\na | b\n--- | ---\n\n![<details>][x]",
    gitHub: "\\[x]: /url\n[y]: /url\na | b\n--- | ---\n\n![<details>][x]",
  },
])("closes a tag only GitHub leaves open after $name", ({ text, gitHub }) => {
  const markdown = exportTurns([[text], ["Next turn"]]);
  expect(markdown).toContain(text);
  const page = new DOMParser().parseFromString(
    renderCommonMarkHtml(markdown.replace(text, gitHub)),
    "text/html",
  ).body;
  expect(page.lastElementChild?.outerHTML).toBe("<p>Next turn</p>");
  expect(page.lastElementChild?.previousElementSibling?.outerHTML).toBe("<h2>Speaker 2</h2>");
});

it("keeps links and images whose definition is in another message", () => {
  const turns = [
    ["![<details>][badge]"],
    ["[badge]: /badge.png\n\n[Mixed  Case]: /mixed"],
    ["Seen.", "![<details>][mixed case]"],
  ];
  expect(exportTurns(turns)).toBe(turnsAsSaved(turns));
  expect(exportTurns([["![<details>][badge]"], ["```md\n[badge]: /badge.png\n```"]])).toBe(
    turnsAsSaved([["![<details>][badge]\n\n</details>"], ["```md\n[badge]: /badge.png\n```"]]),
  );
});

it.each([
  {
    name: "linked",
    parts: (count: number) => [
      "Intro",
      ...Array.from({ length: count }, () => "See <https://example.com/incidents/1>"),
    ],
    exact: true,
  },
  {
    name: "formatted",
    parts: (count: number) => [
      "Intro",
      ...Array.from({ length: count }, () => "Line one<br>line two"),
    ],
    exact: true,
  },
  {
    name: "formatted inside a fence",
    parts: (count: number) => [
      "```ts\nconst x = 1;",
      ...Array.from({ length: count }, () => "Line one<br>line two"),
      "```",
    ],
    exact: true,
  },
  {
    name: "quoted fence",
    parts: (count: number) => [
      "Intro",
      ...Array.from({ length: count }, () => "> ```js\n> const x = 1;"),
      "Done.",
    ],
    exact: true,
  },
  {
    name: "open details",
    parts: (count: number) => ["Intro", ...Array.from({ length: count }, () => "<details>\nLog")],
    exact: false,
  },
])("renders many $name summaries without quadratic work", ({ parts, exact }) => {
  const render = vi.spyOn(MarkdownIt.prototype, "render");
  const measureRenderedChars = (count: number) => {
    render.mockClear();
    const turn = parts(count);
    const markdown = exportTurns([turn, ["Next turn"]]);
    if (exact) {
      expect(markdown).toBe(turnsAsSaved([[turn.join("\n\n")], ["Next turn"]]));
    }
    return render.mock.calls.reduce((sum, [input]) => sum + input.length, 0);
  };
  const base = measureRenderedChars(100);
  const doubled = measureRenderedChars(200);
  expect(doubled).toBeLessThanOrEqual(base * 2.5);
});

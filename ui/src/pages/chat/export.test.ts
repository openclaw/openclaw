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
const htmlReader = new MarkdownIt({ html: true });
const plainReader = new MarkdownIt();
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

it.each([
  { name: "backtick fence", input: "Intro\n```ts\nconst answer = 42;", closer: "\n```" },
  { name: "longer backtick fence", input: "````md\n```js\nconst inner = 1;", closer: "\n````" },
  { name: "tilde fence", input: "~~~\nline\n", closer: "~~~" },
  { name: "longer tilde fence", input: "~~~~md\n~~~\n# inside\n", closer: "~~~~" },
  { name: "indented fence", input: "  ```py\nx = 1", closer: "\n  ```" },
  { name: "CR line ending", input: "```ts\rconst cr = 1;\r", closer: "```" },
  { name: "CRLF line ending", input: "```ts\r\nconst crlf = 1;\r\n", closer: "```" },
  { name: "quoted fence", input: "> ```js\n> quoted", closer: "\n> ```" },
  { name: "bullet list fence", input: "- ```js\n  const x = 1;", closer: "\n  ```" },
  { name: "ordered list fence", input: "1. item\n\n   ```js\n   const x = 1;", closer: "\n   ```" },
  { name: "nested quote list fence", input: "> - ```js\n>   const x = 1;", closer: "\n>   ```" },
  { name: "BOM prefix", input: "\uFEFFIntro\n```js\nconst answer = 42;", closer: "\n```" },
  {
    name: "comment before fence",
    input: "<!-- comment -->\n```js\nconst afterComment = 1;",
    closer: "\n```",
  },
  { name: "4-space non-closer", input: "```js\nx\n    ```", closer: "\n```" },
])("closes unclosed $name without swallowing later headings", ({ input, closer }) => {
  const markdown = exportTurns([[input], ["Next turn"]]);
  expect(markdown).toBe(turnsAsSaved([[input + closer], ["Next turn"]]));
  const body = new DOMParser().parseFromString(htmlReader.render(markdown), "text/html").body;
  expect(body.lastElementChild?.outerHTML).toBe("<p>Next turn</p>");
  expect(body.lastElementChild?.previousElementSibling?.outerHTML).toBe("<h2>Speaker 2</h2>");
});

it.each([
  { name: "ordinary text", turns: [["Plain reply."], ["Next turn"]] },
  {
    name: "balanced backtick fence",
    turns: [["```js\nconst ok = true;\n```\nAfter code."], ["Next turn"]],
  },
  {
    name: "balanced tilde fence",
    turns: [["~~~js\nconst ok = true;\n~~~\nAfter tilde."], ["Next turn"]],
  },
  {
    name: "list fence ended by unindented text",
    turns: [["1. item\n\n   ```js\n   x = 1\n\nNot indented"], ["Next turn"]],
  },
  { name: "backtick info string", turns: [["```foo`bar\nplain"], ["Next turn"]] },
  { name: "BOM before a prose marker", turns: [["\uFEFF```ts\nvalue"], ["Next turn"]] },
  { name: "indented code block", turns: [["    ```js\n    not a fence"], ["Next turn"]] },
  { name: "comment hiding backticks", turns: [["<!--\n```js\n-->\nVisible text."], ["Next turn"]] },
  { name: "trailing spaces on closer", turns: [["```js\nx\n```   "], ["Next turn"]] },
  {
    name: "quoted multiline link definition",
    turns: [["> [badge\n> icon]: /badge.png"], ["![<details>][badge icon]"], ["Next turn"]],
  },
])("keeps $name unchanged byte for byte", ({ turns }) => {
  expect(exportTurns(turns)).toBe(turnsAsSaved(turns));
});

it("does not inject repair markers into unfinished HTML containing a fence", () => {
  const input = "<details>\n```js\nconst cut = 1;";
  const markdown = exportTurns([[input], ["Next turn"]]);
  expect(markdown).toBe(turnsAsSaved([[input], ["Next turn"]]));
  expect(markdown).not.toContain("<!--");
  expect(markdown).not.toContain("```text");
  const code = new DOMParser()
    .parseFromString(plainReader.render(markdown), "text/html")
    .querySelector("code");
  expect(code?.textContent).not.toContain("<!--");
  expect(code?.textContent).not.toContain("```text");
});

it.each([
  {
    name: "unclosed fence before plain summary",
    parts: ["```ts\nconst cut = 1;", "Incident summary."],
    expected: "```ts\nconst cut = 1;\n```\n\nIncident summary.",
  },
  {
    name: "list fence closed by summary",
    parts: ["- Item\n\n  ```text\n  value", "  ```"],
    expected: "- Item\n\n  ```text\n  value\n\n  ```",
  },
  {
    name: "list fence before bold summary",
    parts: ["- Item\n\n  ```text\n  value", "  **Done**"],
    expected: "- Item\n\n  ```text\n  value\n  ```\n\n  **Done**",
    bold: "Done",
  },
  {
    name: "summary closes then opens another fence",
    parts: ["```\nvalue", "```\nDone.\n```js\ncut"],
    expected: "```\nvalue\n\n```\nDone.\n```js\ncut\n```",
  },
  {
    name: "closer before final summary",
    parts: ["```\nfirst", "second", "third\n```", "Incident summary."],
    expected: "```\nfirst\n\nsecond\n\nthird\n```\n\nIncident summary.",
  },
  {
    name: "closer in final summary",
    parts: ["```\nfirst", "second", "third\n```"],
    expected: "```\nfirst\n\nsecond\n\nthird\n```",
  },
  {
    name: "longer fence, balanced summary",
    parts: ["````\nfirst", "```\nsecond\n```", "Incident summary."],
    expected: "````\nfirst\n````\n\n```\nsecond\n```\n\nIncident summary.",
  },
  {
    name: "mismatched tilde, bold summary",
    parts: ["- a\n\n  ```ts\n  x = 1", "  ~~~", "  **Done**"],
    expected: "- a\n\n  ```ts\n  x = 1\n  ```\n\n  ~~~\n  ~~~\n\n  **Done**",
    bold: "Done",
  },
  {
    name: "successive list fences",
    parts: ["10. Item\n\n    ```text\n    first", "    ~~~sh\n    second", "    **Done**"],
    expected:
      "10. Item\n\n    ```text\n    first\n    ```\n\n    ~~~sh\n    second\n    ~~~\n\n    **Done**",
    bold: "Done",
  },
  {
    name: "successive quoted list fences",
    parts: ["> - Item\n>\n>   ```text\n>   first", ">   ~~~sh\n>   second", ">   **Done**"],
    expected:
      "> - Item\n>\n>   ```text\n>   first\n>   ```\n\n>   ~~~sh\n>   second\n>   ~~~\n\n>   **Done**",
    bold: "Done",
  },
  {
    name: "a later closer in a list",
    parts: [
      "10. Item\n\n    ```text\n    first",
      "    middle\n    ```\n    ~~~sh\n    second",
      "    **Done**",
    ],
    expected:
      "10. Item\n\n    ```text\n    first\n\n    middle\n    ```\n    ~~~sh\n    second\n    ~~~\n\n    **Done**",
    bold: "Done",
  },
  {
    name: "two list items, later closer",
    parts: [
      "10. First\n\n    ```text\n    alpha",
      "11. Second\n\n    ```ts\n    beta",
      "    ```\n    **Done**",
    ],
    expected:
      "10. First\n\n    ```text\n    alpha\n    ```\n\n11. Second\n\n    ```ts\n    beta\n\n    ```\n    **Done**",
    bold: "Done",
  },
  {
    name: "list fence after parts ending in CR",
    parts: ["Intro\r", "Summary\r", "- ```ts\n  code\n\nOutside"],
    expected: "Intro\r\n\nSummary\r\n\n- ```ts\n  code\n\nOutside",
  },
  {
    name: "unclosed fence after parts ending in CR",
    parts: ["Intro\r", "Summary\r", "```ts\rcut\r", "**Done**"],
    expected: "Intro\r\n\nSummary\r\n\n```ts\rcut\r```\n\n**Done**",
    bold: "Done",
  },
  {
    name: "closer after eight open disclosures",
    parts: [
      ...Array.from({ length: 8 }, (_, index) => `<details>\nLog ${index + 1}`),
      "```ts\nconst x = 1;",
      "```\n**Done**",
    ],
    expected: [
      ...Array.from({ length: 8 }, (_, index) => `<details>\nLog ${index + 1}`),
      "```ts\nconst x = 1;",
      "```\n**Done**",
    ].join("\n\n"),
    bold: "Done",
  },
])("handles $name across turn parts", ({ parts, expected, bold }) => {
  const markdown = exportTurns([parts, ["Next turn"]]);
  expect(markdown).toBe(turnsAsSaved([[expected], ["Next turn"]]));
  if (bold) {
    const html = htmlReader.render(markdown);
    expect(html).toContain(`<strong>${bold}</strong>`);
  }
});

it.each(["plain", "fenced", "list-fenced"])("bounds parser work across %s summaries", (kind) => {
  const parse = vi.spyOn(MarkdownIt.prototype, "parse");
  const getLines = vi.spyOn(new MarkdownIt().block.State.prototype, "getLines");
  const measureWork = (count: number) => {
    parse.mockClear();
    getLines.mockClear();
    const indent = kind === "list-fenced" ? "    " : "";
    const marker = "```";
    const first = `${indent ? "10. Item\n\n" : ""}${indent}${marker}ts\n${indent}const first = 0;`;
    const summary =
      kind === "plain" ? "Summary line" : `${indent}${marker}ts\n${indent}const next = 1;`;
    const parts = [first, ...Array.from({ length: count }, () => summary)];
    const markdown = exportTurns([parts, ["Next turn"]]);
    const closed = parts.map((part, i) =>
      i === 0 || kind !== "plain" ? `${part}\n${indent}${marker}` : part,
    );
    expect(markdown).toBe(turnsAsSaved([[closed.join("\n\n")], ["Next turn"]]));
    return {
      parsed: parse.mock.calls.reduce((sum, [input]) => sum + input.length, 0),
      read: getLines.mock.results.reduce(
        (sum, result) => sum + (result.type === "return" ? result.value.length : 0),
        0,
      ),
    };
  };
  const base = measureWork(100);
  for (const count of [200, 400]) {
    const work = measureWork(count);
    expect(work.parsed).toBeLessThanOrEqual(base.parsed * (count / 100) * 1.25);
    expect(work.read).toBeLessThanOrEqual(base.read * (count / 100) * 1.25);
  }
});

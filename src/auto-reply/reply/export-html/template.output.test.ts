import { expect, it } from "vitest";
import * as html from "../../../../test/helpers/export-html-template.js";

function render(messages: unknown[], parents: Record<number, string> = {}) {
  return html.renderTemplate({
    header: { id: "session", timestamp: html.now() },
    entries: messages.map((message, index) => ({
      id: String(index),
      parentId: parents[index] ?? (index ? String(index - 1) : null),
      timestamp: html.now(),
      type: "message",
      message,
    })),
    leafId: String(messages.length - 1),
    systemPrompt: "",
    tools: [],
  });
}

function element(root: ParentNode, selector: string): Element {
  return html.requireElement(root.querySelector(selector), `missing ${selector}`);
}

function textOf(root: ParentNode, selector: string) {
  return Array.from(root.querySelectorAll(selector), (node) => node.textContent).join("\n");
}

it("renders named references in conversation text and preserves their spelling in inline code", async () => {
  const source = "&copy; *&copy;* `&copy;`";
  const { document } = await render([
    { role: "user", content: source },
    { role: "assistant", content: [{ type: "text", text: source }] },
  ]);
  for (const role of ["user", "assistant"]) {
    const paragraph = element(document, `#messages .${role}-message .markdown-content p`);
    expect(paragraph.textContent).toBe("© © &copy;");
    expect(element(paragraph, "em").textContent).toBe("©");
    expect(element(paragraph, "code").textContent).toBe("&copy;");
  }
});

it("keeps typed autolink labels literal and renders explicit link labels as Markdown", async () => {
  const url = "https://example.test/&copy;";
  const { document } = await render([{ role: "user", content: `<${url}> [*&copy;*](${url})` }]);

  const links = document.querySelectorAll("#messages .user-message .markdown-content a");
  expect(Array.from(links, (link) => [link.textContent, link.getAttribute("href")])).toEqual([
    [url, url],
    ["©", url],
  ]);
});

function read(path: string, id = "call") {
  return {
    role: "assistant",
    content: [{ type: "toolCall", id, name: "read", arguments: { path } }],
  };
}

function result(content: string, isError = false, toolCallId = "call") {
  return { role: "toolResult", toolCallId, content, isError };
}

it.each(["across turns", "in one message"])("matches repeated IDs %s in order", async (scope) => {
  const first = read("budget.txt");
  const second = read("missing.txt");
  const success = result("Budget: 200");
  const calls =
    scope === "across turns"
      ? [first, success, { role: "user", content: "Read the next file" }, second]
      : [{ role: "assistant", content: [...first.content, ...second.content] }, success];
  const { document } = await render([
    ...calls,
    result("File not found", true),
    read("pending.txt"),
  ]);

  expect(textOf(document, ".tool-execution.success .tool-output")).toBe("Budget: 200");
  expect(textOf(document, ".tool-execution.error .tool-output")).toBe("File not found");
  expect(textOf(document, ".tool-execution.pending .tool-path")).toBe("pending.txt");
  expect(textOf(document, ".tree-role-tool")).toBe("[read: budget.txt]\n[read: missing.txt]");
});

it("preserves an outer call when a nested call finishes first", async () => {
  const { document } = await render([
    read("outer.txt"),
    read("inner.txt", "nested"),
    result("Inner data", false, "nested"),
    result("Outer error", true),
  ]);

  expect(textOf(document, ".tool-execution.error .tool-output")).toBe("Outer error");
  expect(textOf(document, ".tool-execution.success .tool-output")).toBe("Inner data");
  expect(textOf(document, ".tree-role-tool")).toBe("[read: inner.txt]\n[read: outer.txt]");
});

it("uses the latest assistant message when a call ID is reused without a user turn", async () => {
  const { document } = await render([
    read("unfinished.txt"),
    {
      role: "assistant",
      content: [{ type: "toolCall", id: "call", name: "bash", arguments: { command: "pwd" } }],
    },
    { ...result("/project"), toolName: "bash" },
  ]);

  expect(textOf(document, ".tool-execution.pending .tool-path")).toBe("unfinished.txt");
  expect(textOf(document, ".tool-execution.success .tool-output")).toBe("/project");
  expect(textOf(document, ".tree-role-tool")).toBe("[bash: pwd]");
});

it("keeps a running call across user steering until its ID is reused", async () => {
  const { document } = await render(
    [
      read("unfinished.txt"),
      read("contacts.txt", "lookup"),
      { role: "user", content: "Use the work address" },
      result("Alice verified.", false, "lookup"),
      read("a.txt"),
      result("first"),
      result("second"),
    ],
    { 6: "4" },
  );
  expect(textOf(document, ".tool-execution.pending .tool-path")).toBe("unfinished.txt");
  expect(textOf(document, ".tool-output")).toBe("Alice verified.\nsecond");
  expect(textOf(document, ".tree-role-tool")).toBe(
    "[read: contacts.txt]\n[read: a.txt]\n[read: a.txt]",
  );
  html
    .requireElement(document.querySelector<HTMLElement>('.tree-node[data-id="5"]'), "first branch")
    .click();
  expect(textOf(document, ".tool-output")).toBe("Alice verified.\nfirst");
  expect(textOf(document, ".tool-execution.pending .tool-path")).toBe("unfinished.txt");
});

it.each([
  ["bash", "", false],
  ["bash", "", true],
  ["custom", "", true],
  ["bashExecution", "", true],
  ["write", "sample.ts", true],
  ["read", "Dockerfile", true],
  ["write", "sample.ts", false],
  ["read", "sample.html", true],
] as const)("preserves %s %s output (expanded=%s)", async (name, path, expanded) => {
  const offset = "<b data-offset-probe>untrusted</b>";
  const limit = name === "bash" ? 5 : 10;
  const lines = Array.from(
    { length: limit + Number(expanded) },
    (_, index) => `const v${index} = "<p>&</p>";\t// line`,
  );
  if (expanded && name !== "bash") {
    lines[lines.length - 1] = "";
  }
  const text = lines.join("\n");
  const range = path === "Dockerfile" ? { offset: 2, limit: 3 } : { offset };
  const args = { command: "echo", path, content: text, ...(name === "read" ? range : {}) };
  const { document } = await render(
    name === "bashExecution"
      ? [{ role: name, command: args.command, output: text, exitCode: 0 }]
      : [
          { role: "assistant", content: [{ type: "toolCall", id: name, name, arguments: args }] },
          { role: "toolResult", toolCallId: name, content: name === "write" ? "" : text },
        ],
  );
  if (name !== "bashExecution") {
    expect(document.querySelector('.tree-node[data-id="0"]')).toBeNull();
  }
  if (name === "read") {
    expect(textOf(document, ".line-numbers")).toBe(path === "Dockerfile" ? ":2-4" : `:${offset}`);
    expect(document.querySelector("#messages [data-offset-probe]")).toBeNull();
  }
  const output = element(document, ".tool-execution > .tool-output:last-child");
  expect(output.classList.contains("expandable")).toBe(expanded);
  const full = expanded ? element(output, ".output-full") : output;
  const selector = path ? "code.hljs" : ":scope > div:not(.expand-hint)";
  const expected = lines.map((line) => line.replace(/\t/g, "   "));
  expect(textOf(full, selector)).toBe(expected.join("\n"));
  if (expanded) {
    expect(textOf(element(output, ".output-preview"), selector)).toBe(
      expected.slice(0, limit).join("\n"),
    );
    expect(output.querySelector(".expand-hint")?.textContent).toBe("... (1 more lines)");
  }
  if (path) {
    const syntax = path === "Dockerfile" ? "span" : ".hljs-keyword, .hljs-tag";
    expect(full.querySelector(syntax) === null).toBe(path === "Dockerfile");
  }
});
it("restores all tree rows when Escape clears a search", async () => {
  const { document } = await render([
    { role: "user", content: "search-me" },
    { role: "assistant", content: "middle reply" },
    { role: "assistant", content: "current reply" },
  ]);
  const treeIds = () =>
    Array.from(document.querySelectorAll(".tree-node"), (node) => node.getAttribute("data-id"));
  const search = html.requireElement(
    document.querySelector<HTMLInputElement>("#tree-search"),
    "search input missing",
  );
  search.value = "search-me";
  const input = document.createEvent("Event");
  input.initEvent("input", true, false);
  search.dispatchEvent(input);
  expect(treeIds()).toEqual(["0", "2"]);

  const escape = document.createEvent("Event");
  escape.initEvent("keydown", true, true);
  Object.defineProperty(escape, "key", { value: "Escape" });
  document.dispatchEvent(escape);

  expect(search.value).toBe("");
  expect(treeIds()).toEqual(["0", "1", "2"]);
});

it("moves header token counts to the next unit when they round up to it", async () => {
  const { document } = await render([
    { role: "user", content: "hi" },
    {
      role: "assistant",
      content: [{ type: "text", text: "hello" }],
      usage: { input: 999_500, output: 9_960, cacheRead: 999_499, cacheWrite: 9_949 },
    },
  ]);
  const tokens = Array.from(document.querySelectorAll(".header-info .info-item")).find(
    (item) => item.querySelector(".info-label")?.textContent === "Tokens:",
  );
  expect(tokens?.querySelector(".info-value")?.textContent).toBe("↑1.0M ↓10k R999k W9.9k");
});

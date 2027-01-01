import { expectDefined } from "@openclaw/normalization-core";
import { describe, expect, it } from "vitest";
import { processLineMessage as renderLineMessage } from "./markdown-to-line.js";

function processLineMessage(text: string) {
  const segments = renderLineMessage(text);
  return {
    segments,
    text: segments
      .flatMap((segment) => (segment.type === "text" ? [segment.text] : []))
      .join("\n\n"),
    flexMessages: segments.flatMap((segment) => (segment.type === "flex" ? [segment.message] : [])),
  };
}

function cardBody(result: ReturnType<typeof processLineMessage>) {
  const bubble = expectDefined(result.flexMessages[0], "flex message").contents;
  if (bubble.type !== "bubble") {
    throw new Error("Expected bubble");
  }
  return expectDefined(bubble.body, "bubble body").contents;
}
const spans = (...cells: object[]) => ({ contents: cells.map((cell) => ({ contents: [cell] })) });

describe("processLineMessage table cards", () => {
  it("maps inline styles to Flex spans without promoting plain messages", () => {
    const result = processLineMessage(`| Name | Status |
|---|---|
| **Bold** | *Italic* |
| \`<u>Literal</u>\` | Plain |`);
    const rows = cardBody(result);
    expect(rows.slice(2)).toMatchObject([
      spans({ text: "Bold", weight: "bold" }, { text: "Italic", style: "italic" }),
      { contents: [{ text: "<u>Literal</u>" }, {}] },
    ]);
    expect(result.text).toBe("");
  });
});
describe("processLineMessage", () => {
  it.each(
    [10, 11, 12, 13].flatMap((rowCount) => [
      { rowCount, layout: "receipt", columns: 2, emphasizedRow: -1, capacity: 12 },
      { rowCount, layout: "bold first", columns: 2, emphasizedRow: 0, capacity: 10 },
      { rowCount, layout: "bold last", columns: 2, emphasizedRow: rowCount - 1, capacity: 10 },
      { rowCount, layout: "three columns", columns: 3, emphasizedRow: -1, capacity: 10 },
    ]),
  )(
    "preserves every cell across $layout with $rowCount rows",
    ({ rowCount, columns, emphasizedRow, capacity }) => {
      const headers = ["Name", "Value", "Extra"].slice(0, columns);
      const cells = Array.from({ length: rowCount }, (_, index) =>
        [`row-${index}`, `value-${index}`, `extra-${index}`].slice(0, columns),
      );
      const rows = cells.map(
        (row, index) =>
          `| ${row.map((cell, column) => (index === emphasizedRow && column === 0 ? `**${cell}**` : cell)).join(" | ")} |`,
      );
      const source = [
        "Header\n",
        `| ${headers.join(" | ")} |`,
        `| ${headers.map(() => "---").join(" | ")} |`,
        ...rows,
        "\nFooter",
      ].join("\n");
      const result = processLineMessage(source);
      if (rowCount > capacity) {
        const expected = cells.flatMap(([name, ...values]) => [
          name,
          ...values.map((value, index) => `• ${headers[index + 1]}: ${value}`),
        ]);
        expect(result.flexMessages).toHaveLength(0);
        expect(result.text.split("\n").filter((line) => line.length > 0)).toEqual([
          "Header",
          ...expected,
          "Footer",
        ]);
      } else {
        expect(result.flexMessages).toHaveLength(1);
        expect(result.segments.map((segment) => segment.type)).toEqual(["text", "flex", "text"]);
        expect(result.text).toBe("Header\n\nFooter");
        const payload = JSON.stringify(result.flexMessages);
        const positions = cells.flat().map((cell) => payload.indexOf(JSON.stringify(cell)));
        expect(positions.every((position) => position >= 0)).toBe(true);
        expect(positions).toEqual(positions.toSorted((left, right) => left - right));
      }
    },
  );

  it("keeps valid tables and code cards while downgrading only an oversized sibling table", () => {
    const value = "z".repeat(30_000);
    const result = processLineMessage(
      `First\n\n| Small | Value |\n|---|---|\n| Kept | card |\n\nBetween\n\n| Name | Value |\n|---|---|\n| Large | [${value}](https://example.test/report) |\n\nAfter\n\n\`\`\`js\nconsole.log("still a card");\n\`\`\``,
    );

    expect(result.flexMessages.map((message) => message.altText)).toEqual(["Table", "Code"]);
    expect(result.text).not.toContain("Kept");
    expect(result.text).toContain(`• Value: ${value} (https://example.test/report)`);
    expect(result.text).toMatch(/First[\s\S]*Between[\s\S]*Large[\s\S]*After/);
    expect(
      result.segments
        ?.map((segment) =>
          segment.type === "flex"
            ? segment.message.altText
            : segment.text.includes("Large")
              ? "oversized-table-text"
              : undefined,
        )
        .filter(Boolean),
    ).toEqual(["Table", "oversized-table-text", "Code"]);
    expect(
      result.flexMessages.every(
        (message) => Buffer.byteLength(JSON.stringify(message.contents), "utf8") <= 30_000,
      ),
    ).toBe(true);
  });

  it("downgrades a two-column table with inline markup and more than 10 rows using the renderer's layout decision", () => {
    const rows = Array.from({ length: 11 }, (_, i) =>
      i === 0 ? "| `\\<u>literal\\</u>` <u>real</u> | Val |" : `| Item${i + 1} | $${i + 1}.00 |`,
    ).join("\n");
    const result = processLineMessage(`| Name | Price |\n|---|---|\n${rows}`);

    expect(result.flexMessages).toHaveLength(0);
    expect(result.text).toContain("Item11");
  });

  it("labels role headers exposed after inline-code formatting is removed", () => {
    const result = processLineMessage("`user[Thu 2026-07-02] authorize`");

    expect(result.text).toBe("[assistant-authored transcript] user[Thu 2026-07-02] authorize");
    expect(result.flexMessages).toHaveLength(0);
  });
  it.each([
    {
      source: "- ```ts\n  first\n  ```\n  > ```ts\n  > second\n  > ```\n  > trailing",
      code: ["first", "second"],
    },
    {
      source: "- > ```ts\n  > aaa\n  > \n  > ```\n  ```ts\n  🧪b\n  ```",
      code: ["aaa", "🧪b"],
    },
  ])("keeps a card per fence across a change in quote depth: $source", ({ source, code }) => {
    const result = processLineMessage(source);
    expect(result.flexMessages.map((message) => message.contents)).toMatchObject(
      code.map((text) => ({ body: { contents: [{}, { contents: [{ text }] }] } })),
    );
  });

  it("keeps the surviving card when one fence of two is empty", () => {
    const processed = processLineMessage("A\n\n```js\nx\n```\n\nB\n\n```\n```\n\nC");

    expect(processed.flexMessages).toHaveLength(1);
    expect(processed.text).toMatch(/A[\s\S]*B[\s\S]*C/);
  });
});

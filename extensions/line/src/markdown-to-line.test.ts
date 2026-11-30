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
  it("preserves inline-code spaces when a table crosses the card row limit", () => {
    const seed = 0x39cecf1b;
    let state = seed;
    const spaces = () => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return " ".repeat(1 + ((state >>> 24) % 4));
    };
    const cell = (kind: number, value: string) => {
      const left = spaces();
      const right = spaces();
      switch (kind) {
        case 0:
          return { source: `\`${left}${value}\``, text: `${left}${value}` };
        case 1:
          return { source: `\`${value}${right}\``, text: `${value}${right}` };
        case 2:
          // CommonMark removes only the outer pair from a nonblank code span.
          return { source: `\` ${left}${value}${right} \``, text: `${left}${value}${right}` };
        case 3:
          return { source: `\`${left}${right}\``, text: `${left}${right}` };
        default:
          return { source: `${left}${value}${right}`, text: value };
      }
    };
    const rows = Array.from({ length: 10 }, (_, i) => ({
      label: cell(i % 5, `item-${i}`),
      value: cell((i + 2) % 5, `value-${i}`),
    }));
    const renderTable = (tableRows: typeof rows) =>
      processLineMessage(
        [
          "| ID | **Value** |",
          "|---|---|",
          ...tableRows.map(({ label, value }) => `| ${label.source} | ${value.source} |`),
        ].join("\n"),
      );

    const card = renderTable(rows);
    expect(card.segments.map(({ type }) => type)).toEqual(["flex"]);
    expect.soft(cardBody(card).slice(2), `card, seed ${seed}`).toMatchObject(
      rows.map(({ label, value }) => ({
        contents: [{ text: label.text }, { text: value.text }],
      })),
    );

    // Cross the styled table limit without moving either message edge.
    const fallbackRows = rows.toSpliced(1, 0, { label: cell(4, "extra"), value: cell(4, "ok") });
    const fallback = renderTable(fallbackRows);
    expect(fallback.segments.map(({ type }) => type)).toEqual(["text"]);
    expect
      .soft(fallback.text, `fallback, seed ${seed}`)
      .toBe(
        fallbackRows
          .map(({ label, value }) => `${label.text}\n• Value: ${value.text}`)
          .join("\n\n"),
      );
  });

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
  it("keeps the surviving card when one fence of two is empty", () => {
    const processed = processLineMessage("A\n\n```js\nx\n```\n\nB\n\n```\n```\n\nC");

    expect(processed.flexMessages).toHaveLength(1);
    expect(processed.text).toMatch(/A[\s\S]*B[\s\S]*C/);
  });
});

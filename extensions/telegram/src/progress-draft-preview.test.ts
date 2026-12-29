import { buildChannelProgressDraftLineForEntry as lineFor } from "openclaw/plugin-sdk/channel-outbound";
import { describe, expect, it, vi } from "vitest";
import { renderTelegramProgressDraftPreview as renderPreview } from "./progress-draft-preview.js";
import { createTelegramToolTiming } from "./progress-timing.js";

describe.each([false, true])("progress draft item labels (rich=%s)", (richMessages) => {
  function render(snapshot: Parameters<typeof renderPreview>[0], maxLineChars = 40) {
    return renderPreview(snapshot, { richMessages, toolProgress: true, maxLines: 8, maxLineChars });
  }

  it("preserves failures and omits timing for hidden, grouped and unmatched items", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-01-01T18:17:00Z"));
      const toolTiming = createTelegramToolTiming("UTC");
      const item = { itemId: "read-1", kind: "tool", name: "read" };
      const line = {
        id: item.itemId,
        kind: "tool",
        toolName: "read",
        label: "Read",
        detail: "file",
        status: "failed",
        text: "Read",
      } as const;
      const preview = (label: string, maxLineChars = 80) =>
        renderPreview(
          { lines: [{ ...line, label }] },
          { richMessages, toolTiming, toolProgress: true, maxLines: 5, maxLineChars },
        ).text;
      const normal = preview("Read");
      toolTiming.capture({ ...item, phase: "end" })?.();
      expect(preview("Read")).toBe(normal);
      toolTiming.capture({ ...item, phase: "start" })?.();
      vi.advanceTimersByTime(4000);
      toolTiming.capture({ ...item, phase: "end", status: "failed" })?.();
      expect(preview("Read")).toBe(
        richMessages
          ? "[18:17] Read · file failed · 4s"
          : "<b>[18:17]</b> <b>Read</b> · file <i>failed</i> · 4s",
      );
      expect(preview("Read ×2")).not.toContain("[18:17]");
      expect(preview("Read", 12)).toBe(render({ lines: [line] }, 12).text);
      toolTiming.capture({ ...item, hideFromChannelProgress: true })?.();
      expect(preview("Read")).toBe(normal);
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders plain notes as literal prose", () => {
    for (const label of [undefined, "Working"]) {
      const note = "**Check** <queue> & `jobs` https://example.test";
      const preview = render(
        { label, statusHeadline: note, statusHeadlineFormat: "plain", lines: [] },
        120,
      );
      expect(preview.linkPreview).toBe(false);
      if (richMessages) {
        expect(preview.richMessage).toMatchObject({
          skip_entity_detection: true,
          blocks: [
            ...(label ? [{ type: "paragraph", text: { type: "bold", text: label } }] : []),
            { type: "paragraph", text: label ? note : { type: "bold", text: note } },
          ],
        });
      } else {
        const escaped = "**Check** &lt;queue&gt; &amp; `jobs` https://example.test";
        expect(preview.text).toBe(label ? `<b>Working</b><br>${escaped}` : `<b>${escaped}</b>`);
      }
    }
  });

  it.each([
    [{ itemKind: "preamble", title: "Preamble", progressText: "**p**" }, false, ["<b>p</b>", "p"]],
    [
      { name: "read", title: "Read " + "/directory".repeat(8), status: "running" },
      false,
      undefined,
    ],
    [
      { name: "read", summary: "from…f", status: "failed" },
      true,
      ["📖 <b>Read</b> · from…f <i>failed</i>", "📖 Read · from…f failed"],
    ],
  ] as const)("renders item %j", (input, raw, expected) => {
    const line = lineFor(
      undefined,
      { event: "item", ...input },
      raw ? { toolIcons: true, detailMode: "raw" } : undefined,
    )!;
    const text = render({ lines: [line] }).text;
    if (expected === undefined) {
      expect(Array.from(text.replace(/<[^>]*>/g, "")).length).toBeLessThanOrEqual(40);
    } else {
      expect(text).toBe(expected[Number(richMessages)]);
    }
  });

  it.each([
    ["running", " <i>running</i>", " running"],
    ["completed", "", ""],
    ["failed", " <i>failed</i>", " failed"],
    [undefined, "", ""],
  ] as const)(
    "keeps tool icons separate from operation, context, and lifecycle (%s)",
    (status, htmlStatus, textStatus) => {
      const preview = render(
        {
          lines: [
            {
              kind: "tool",
              toolName: "nodes",
              icon: "🖥️",
              label: "Find executables",
              detail: "git, node, pnpm · Test node",
              status,
              text: "Nodes",
            },
          ],
        },
        120,
      );
      expect(preview.text).toBe(
        richMessages
          ? `🖥️ Find executables · git, node, pnpm · Test node${textStatus}`
          : `🖥️ <b>Find executables</b> · git, node, pnpm · Test node${htmlStatus}`,
      );
    },
  );

  it("budgets the complete raw command row", () => {
    for (const status of ["running", "completed"]) {
      const line = lineFor(
        { streaming: { mode: "progress", progress: { commandText: "raw" } } },
        {
          event: "item",
          name: "exec",
          itemId: "command-1",
          summary: "run sleep 3 → print text, sleep 3 && echo a long command suffix",
          status,
        },
        { toolIcons: true, detailMode: "raw" },
      )!;
      const text = render({ lines: [line] }).text.replace(/<[^>]*>/g, "");
      expect(Array.from(text).length).toBeLessThanOrEqual(40);
      expect(text).toContain("🛠️ Exec · ");
      expect(text).toContain("…");
      if (status === "running") {
        expect(text).toMatch(/ running$/);
      }
    }
  });
});

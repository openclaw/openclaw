import { expect, it } from "vitest";
import type { TranscriptRow } from "./chat-transcript-layout.ts";
import { TranscriptRowWindow } from "./chat-transcript-window.ts";

it("keeps the messages on screen when a very long one is added above them", () => {
  const window = new TranscriptRowWindow();
  const long = 20;
  const start = 23;
  const rows = Array.from({ length: 60 }, (_, index): TranscriptRow => ({
    kind: "content",
    key: `row-${index}`,
    content: null,
    estimatedSize: index === long ? 3000 : 100,
  }));
  window.restore({ rows, current: { start, end: 50, tail: 60, gap: 1000, above: 5200 } });
  expect(window.cover(100, 400)).toBe(true);
  for (const index of [long, long + 1, long + 2, start, start + 1, start + 2, start + 3]) {
    expect(window.contains(index)).toBe(true);
  }
});

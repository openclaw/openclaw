import { expect, it } from "vitest";
import { captureCodeModeOutput } from "./code-mode-json.js";
import { CodeModeNodeProgress } from "./code-mode-node-progress.js";

it.each([33, 128, 1024])(
  "retains the canonical output prefix within %d bytes after interruption",
  (limit) => {
    const progress = new CodeModeNodeProgress(limit);
    const entries = [
      { type: "text", text: "before 🦞" },
      { type: "json", value: { text: "界".repeat(100) } },
    ];
    for (const entry of entries) {
      progress.append(JSON.stringify(entry));
    }
    expect(progress.output()).toEqual(captureCodeModeOutput(entries, limit));
    progress.resetOutput();
    progress.append(JSON.stringify(entries[0]));
    expect(progress.output()).toEqual(captureCodeModeOutput([entries[0]], limit));
  },
);

it("keeps the output tail past the progress buffer for the host reader", () => {
  const worker = new CodeModeNodeProgress(256);
  const progress = new CodeModeNodeProgress(worker.buffer);
  for (let index = 0; index < 100; index++) {
    worker.append(JSON.stringify({ type: "text", text: `line ${index}` }));
  }
  const { source } = progress.output();
  expect(source).toMatchObject({ kind: "prefix" });
  expect(source.kind === "prefix" && source.tail).toMatch(/line 99"\}\]$/);
});

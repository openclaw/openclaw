import { expect, it } from "vitest";
import { createEmbeddedRunTerminalRetryState } from "./embedded-agent-runner/run/terminal-retry-state.js";

it("reports only the checkpoint outcomes observed during this Memory import", () => {
  const files = [
    { path: "MEMORY.md", sha256: "a" },
    { path: "memory/2026-10-01.md", sha256: "b" },
  ];
  const completed = files.map(({ path }) => path);
  const initial = createEmbeddedRunTerminalRetryState(true).completionCheck!.memoryScribe!;
  initial.observe({ files, completed: [] });
  initial.observe({ completed: [files[0]!.path] }, { ...files[0]!, sha256: "c" });
  expect(initial.report()).toMatch(
    /^Scribe status: needs attention.*Could not confirm the import for 2 files.*Start the import again/,
  );
  for (const file of files) {
    initial.observe({ completed: [file.path] }, file);
  }
  expect(initial.report()).toMatch(/done.*Processed 2 files/);
  initial.observe({ files: [{ path: "DREAMS.md" }], completed: [] });
  expect(initial.report()).toMatch(/^Scribe status: done.*Could not confirm the import for 1 file/);

  const rerun = createEmbeddedRunTerminalRetryState(true).completionCheck!.memoryScribe!;
  const stale = "I saved seven claims.\n\n_Scribe status : done — 5 files read, 4 items saved_";
  expect(rerun.formatReport(stale)).toMatch(/^Scribe status: needs attention.*did not check/);
  rerun.observe({ files, completed });
  expect(rerun.formatReport(stale)).toMatch(/^Scribe status: done.*Nothing new to import.*2 files/);
  expect(rerun.formatReport("Scribe status: failed — Import stopped.")).toBeUndefined();
});

it("keeps the Memory import open until the remaining LanceDB page is checked", () => {
  const work = createEmbeddedRunTerminalRetryState(true).completionCheck!.memoryScribe!;
  const row = { path: "lancedb:row", sha256: "a" };
  work.observe({ files: [row], completed: [row.path], nextOffset: 4 }, undefined, 0);
  work.observe({ files: [], completed: [] }, undefined, 8);
  expect(work.report()).toMatch(/needs attention.*More LanceDB memories/);
  work.observe({ files: [], completed: [] }, undefined, 4);
  expect(work.report()).toMatch(/done.*Already imported: 1 source/);
  work.observe({ files: [], completed: [], lanceDbStatus: "unavailable" }, undefined, 0);
  expect(work.report()).toMatch(/done.*LanceDB memories were skipped/);
});

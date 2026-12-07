import { expect, it } from "vitest";
import { createEmbeddedRunTerminalRetryState } from "./embedded-agent-runner/run/terminal-retry-state.js";

it("reports only the checkpoint outcomes observed during this Memory import", () => {
  const files = [
    { path: "MEMORY.md", sha256: "a" },
    { path: "memory/2026-10-01.md", sha256: "b" },
  ];
  const completed = files.map(({ path }) => path);
  const initial = createEmbeddedRunTerminalRetryState("memory").completionCheck!.memoryScribe!;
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

  const rerun = createEmbeddedRunTerminalRetryState("memory").completionCheck!.memoryScribe!;
  const stale = "I saved seven claims.\n\n_Scribe status : done — 5 files read, 4 items saved_";
  expect(rerun.formatReport(stale)).toMatch(/^Scribe status: needs attention.*did not check/);
  rerun.observe({ files, completed });
  expect(rerun.formatReport(stale)).toMatch(/^Scribe status: done.*Nothing new to import.*2 files/);
  expect(rerun.formatReport("Scribe status: failed — Import stopped.")).toBeUndefined();
});

it("requires a workspace check and the selected LanceDB pages, and reports the failed source", () => {
  const work = createEmbeddedRunTerminalRetryState("memory-saved").completionCheck!.memoryScribe!;
  work.observe({ files: [], completed: [], lanceDbStatus: "failed" }, undefined, null);
  expect(work.report()).toMatch(
    /needs attention.*did not check the selected Memory files.*Could not read LanceDB/,
  );
  work.observe({ files: [], completed: [] }, undefined, null);
  expect(work.report()).toMatch(/needs attention.*did not check the selected Memory files/);
  work.observe({ files: [], completed: [] });
  const row = { path: "lancedb:one", sha256: "a" };
  work.observe({ files: [row], completed: [row.path], nextCursor: "one" }, undefined, null);
  work.observe({ files: [], completed: [] }, undefined, "wrong");
  expect(work.report()).toMatch(/needs attention.*More LanceDB memories/);
  work.observe({ files: [], completed: [] }, undefined, "one");
  expect(work.report()).toMatch(/done.*Already imported: 1 source/);
});

it("cannot report a file-only check as a completed saved-memory import", () => {
  const work = createEmbeddedRunTerminalRetryState("memory-saved").completionCheck!.memoryScribe!;
  work.observe({ files: [], completed: [] });
  expect(work.report()).toMatch(/needs attention.*did not check the selected LanceDB memories/);
  work.observe({ files: [], completed: [], lanceDbStatus: "unavailable" }, undefined, null);
  expect(work.report()).toMatch(/done.*LanceDB memories were skipped/);
});

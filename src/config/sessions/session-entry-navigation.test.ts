import { expect, it } from "vitest";
import { normalizeSessionContextEntryBoundaries } from "./session-entry-navigation.js";
import { scanSessionTranscriptTree } from "./transcript-tree.js";

function message(id: string, parentId: string | null) {
  return { type: "message", id, parentId, message: { role: "user", content: "hello" } };
}

function compaction(firstKeptEntryId: string) {
  return {
    type: "compaction",
    id: "summary",
    parentId: "kept",
    firstKeptEntryId,
    summary: "Earlier work",
    tokensBefore: 100,
  };
}

it("resolves indexed and absent boundaries without reading unrelated history", () => {
  const entries = Array.from({ length: 64 }, (_, i) =>
    message(String(i), i ? String(i - 1) : null),
  );
  const { nodes } = scanSessionTranscriptTree([...entries, message("kept", "63")]);
  let reads = 0;
  for (const node of nodes) {
    const entry = node.entry;
    Object.defineProperty(node, "entry", {
      get() {
        reads++;
        return entry;
      },
    });
  }
  const branch = [
    compaction("kept"),
    { type: "reset", id: "reset", reason: "new", firstKeptEntryId: "absent" },
  ];
  const result = normalizeSessionContextEntryBoundaries(branch, nodes);
  expect(result).not.toBe(branch);
  expect(result).toEqual(branch);
  expect(reads).toBe(1);
});

it("still resolves an opaque target when another boundary points at an indexed entry", () => {
  const { nodes } = scanSessionTranscriptTree([
    message("kept", null),
    { type: "unknown", id: "opaque", parentId: "kept" },
  ]);
  const indexed = compaction("kept");
  const reset = {
    type: "reset",
    id: "reset",
    reason: "new",
    parentId: "summary",
    firstKeptEntryId: "opaque",
  };
  const result = normalizeSessionContextEntryBoundaries([indexed, reset], nodes);
  expect(result).toEqual([indexed, { ...reset, firstKeptEntryId: "kept" }]);
  expect(reset.firstKeptEntryId).toBe("opaque");
});

import { expect, it } from "vitest";
import { SessionManagerCore } from "./session-manager-core.js";
import { SessionManagerNavigation } from "./session-manager-navigation.js";
import type { SessionEntry } from "./session-manager-types.js";
import {
  sessionManagerReadPromptHistory,
  sessionManagerReadTranscriptBranch,
  type SessionManagerBoundedContext,
} from "./session-manager-view-types.js";

it.each(["compaction", "reset"] as const)(
  "reads the bounded %s branch without adopting a later physical leaf",
  (type) => {
    const timestamp = "2026-11-16T00:00:00.000Z";
    const message = (id: string, parentId: string | null): SessionEntry => ({
      type: "message",
      id,
      parentId,
      timestamp,
      message: { role: "user", content: id, timestamp: 0 },
    });
    const common = { id: "boundary", parentId: "opaque", timestamp, firstKeptEntryId: "omitted" };
    const boundary: SessionEntry =
      type === "compaction"
        ? { ...common, type, summary: "earlier context", tokensBefore: 10 }
        : { ...common, type, reason: "reset" };
    const events = [
      { type: "session", version: 4, id: "bounded", cwd: "/synthetic", timestamp },
      message("retained", null),
      { type: "future", id: "opaque", parentId: "retained" },
      boundary,
      message("selected", "boundary"),
      message("other-branch", null),
    ];
    const bounded: SessionManagerBoundedContext = {
      activeLeafEntryId: "selected",
      version: { generation: "bounded", rawSeq: 5, updatedAt: 1 },
      parents: new Map([
        ["retained", null],
        ["boundary", "opaque"],
        ["selected", "boundary"],
      ]),
      opaqueParents: new Map([["opaque", "retained"]]),
      firstKeptRanges: new Map([["boundary", { startIndex: 1, endIndex: 3 }]]),
      boundaryCount: 1,
      persistedSuffixStartSeq: 1,
      transcriptMutationAt: 1,
      limits: { compaction: true },
    };
    const branch = new SessionManagerNavigation({ events, bounded }).getBranch();
    expect(branch.map((entry) => entry.id)).toEqual(["retained", "boundary", "selected"]);
    expect(branch[1]).toMatchObject({ parentId: "retained", firstKeptEntryId: "retained" });
    const manager = new SessionManagerCore("/synthetic", undefined, events, bounded);
    expect(branch).toEqual(manager[sessionManagerReadTranscriptBranch]());
    expect(
      new SessionManagerCore("/synthetic", undefined, events, {
        ...bounded,
        boundaryCount: 3,
      })[sessionManagerReadPromptHistory](),
    ).toEqual({ entries: branch, historyBoundaryCount: 3 });
    const detached = new SessionManagerCore("/synthetic", undefined, events.slice(0, -1));
    const promptHistory = detached[sessionManagerReadPromptHistory]();
    expect(promptHistory.entries.map((entry) => entry.id)).toEqual([
      "retained",
      "boundary",
      "selected",
    ]);
    expect(promptHistory.historyBoundaryCount).toBe(1);
  },
);

it("stops a stored parent cycle without walking it once per loaded entry", () => {
  const timestamp = "2026-11-16T00:00:00.000Z";
  const message = (id: string, parentId: string | null): SessionEntry => ({
    type: "message",
    id,
    parentId,
    timestamp,
    message: { role: "user", content: id, timestamp: 0 },
  });
  const events = [
    { type: "session", version: 4, id: "cyclic", cwd: "/synthetic", timestamp },
    ...Array.from({ length: 1000 }, (_, index) =>
      message(`unrelated-${index}`, index ? `unrelated-${index - 1}` : null),
    ),
    message("first", "second"),
    message("second", "first"),
  ];
  class CountingNavigation extends SessionManagerNavigation {
    normalized = 0;
    protected override normalizeEntryParent(entry: SessionEntry): SessionEntry {
      this.normalized++;
      return super.normalizeEntryParent(entry);
    }
  }
  const navigation = new CountingNavigation({ events });
  navigation.normalized = 0;
  const branch = navigation.getBranch("second");
  expect(branch.map((entry) => entry.id)).toEqual(["first", "second"]);
  expect(navigation.normalized).toBeLessThanOrEqual(8);
});

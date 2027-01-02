import { describe, expect, it } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { GatewaySessionRow } from "../../api/types.ts";
import { waitForFast } from "../../test-helpers/wait-for.ts";
import { sessionsResult } from "./session-capability.test-support.ts";
import type { SessionCapability } from "./session-capability.ts";
import {
  patchReply,
  sessionChanged,
  sessionRow,
  sessionRpcHarness,
} from "./session-rpc.test-support.ts";

// The sidebar re-projects every row once when sidebarFactsRevision moves and otherwise only
// rows that changed. Each write below changes an answer the sidebar reads outside the row,
// so each must move it; a write that changes no answer must not.
function watch(sessions: SessionCapability) {
  let seen = sessions.sidebarFactsRevision;
  return () => {
    const next = sessions.sidebarFactsRevision;
    const moved = next !== seen;
    seen = next;
    return moved;
  };
}

function setup(
  rows: GatewaySessionRow[],
  routes: Record<string, (params?: unknown) => unknown> = {},
) {
  const harness = sessionRpcHarness({
    "sessions.list": () => sessionsResult(rows, 1),
    "sessions.subscribe": () => ({ subscribed: true }),
    ...routes,
  });
  return { ...harness, moved: watch(harness.sessions) };
}

describe("sidebar facts revision", () => {
  it("moves on a pull request summary change by value, once for several changes", () => {
    const { sessions, moved, publish } = setup([]);
    const key = "agent:main:pr";
    sessions.setPullRequestSummary(key, { numbers: [1], state: "open" });
    expect(moved()).toBe(true);
    sessions.setPullRequestSummary(key, { numbers: [1], state: "open" });
    expect(moved()).toBe(false);
    sessions.setPullRequestSummary(key, { numbers: [1], state: "merged" });
    sessions.setPullRequestSummary("agent:main:other", { numbers: [2], state: "open" });
    const before = sessions.sidebarFactsRevision;
    expect(moved()).toBe(true);
    expect(sessions.sidebarFactsRevision).toBe(before);
    sessions.setPullRequestSummary(key, undefined);
    expect(moved()).toBe(true);
    // A client replacement clears every summary.
    publish(true, {} as GatewayBrowserClient);
    expect(moved()).toBe(true);
    sessions.setPullRequestSummary(key, { numbers: [3], state: "open" });
    expect(moved()).toBe(true);
    sessions.dispose();
    expect(moved()).toBe(true);
  });

  it("moves once for pull request summaries on many rows, and not for equal rewrites", () => {
    const { sessions, moved } = setup([]);
    const keys = Array.from({ length: 1_000 }, (_, index) => `agent:main:pr-${index}`);
    keys.forEach((key, index) =>
      sessions.setPullRequestSummary(key, { numbers: [index], state: "open" }),
    );
    expect(moved()).toBe(true);
    // Equal summaries in new objects, as a page reload writes them, change no answer.
    keys.forEach((key, index) =>
      sessions.setPullRequestSummary(key, { numbers: [index], state: "open" }),
    );
    expect(moved()).toBe(false);
    keys.forEach((key, index) =>
      sessions.setPullRequestSummary(key, {
        numbers: [index],
        state: index % 100 === 0 ? "merged" : "open",
      }),
    );
    expect(moved()).toBe(true);
    expect(moved()).toBe(false);
  });

  it("moves when a created work session is prepared and again when its list row arrives", async () => {
    const key = "agent:main:created";
    const list = createDeferred<ReturnType<typeof sessionsResult>>();
    const { sessions, moved } = setup([], {
      "sessions.create": () => ({ key }),
      "sessions.list": () => list.promise,
    });
    await sessions.createResult(
      { agentId: "main", worktree: true },
      { reconciliation: "background" },
    );
    expect(sessions.isPreparedWorkSession(key)).toBe(true);
    expect(moved()).toBe(true);
    list.resolve(
      sessionsResult(
        [
          {
            key,
            kind: "direct",
            updatedAt: 2,
            worktree: { id: "wt", branch: "b", repoRoot: "/r" },
          },
        ],
        2,
      ),
    );
    await waitForFast(() => expect(sessions.isPreparedWorkSession(key)).toBe(false));
    expect(moved()).toBe(true);
  });

  it("moves when a deleted session retires its prepared flag and pull request summary", async () => {
    const key = "agent:main:retired";
    const { sessions, moved, changed } = setup([], {
      "sessions.create": () => ({ key }),
      "sessions.list": () => new Promise(() => {}),
    });
    await sessions.createResult(
      { agentId: "main", worktree: true },
      { reconciliation: "background" },
    );
    sessions.setPullRequestSummary(key, { numbers: [1], state: "open" });
    expect(moved()).toBe(true);
    changed({ sessionKey: key, reason: "delete", sessionId: "retired" });
    expect(sessions.isPreparedWorkSession(key)).toBe(false);
    expect(sessions.pullRequestSummary(key)).toBeUndefined();
    expect(moved()).toBe(true);
  });

  it.each(["dispose", "disconnect"] as const)(
    "moves when %s clears prepared work sessions",
    async (clear) => {
      const key = "agent:main:prepared";
      const { sessions, moved, publish } = setup([], {
        "sessions.create": () => ({ key }),
        "sessions.list": () => new Promise(() => {}),
      });
      await sessions.createResult(
        { agentId: "main", worktree: true },
        { reconciliation: "background" },
      );
      expect(moved()).toBe(true);
      if (clear === "dispose") {
        sessions.dispose();
      } else {
        publish(false);
      }
      expect(sessions.isPreparedWorkSession(key)).toBe(false);
      expect(moved()).toBe(true);
    },
  );

  it.each(["settled", "confirmed"] as const)(
    "moves when an archive starts and when it is %s, and tracks a later unarchive",
    async (outcome) => {
      const row = sessionRow("archive", { updatedAt: 1 });
      const { sessions, moved, changed } = setup([row]);
      await sessions.refresh({ force: true });
      moved();
      const finish = sessions.beginArchive(row.key, row.sessionId);
      expect(sessions.archiveVisibility(row.key)).toBe("pending");
      expect(moved()).toBe(true);
      // Starting the same archive again changes nothing.
      expect(sessions.beginArchive(row.key, row.sessionId)).toBeNull();
      expect(moved()).toBe(false);
      if (outcome === "confirmed") {
        changed({
          agentId: "main",
          reason: "patch",
          session: { ...row, archived: true, updatedAt: 2 },
          ts: 200,
        });
      }
      finish?.();
      expect(sessions.archiveVisibility(row.key)).toBe(
        outcome === "confirmed" ? "archived" : undefined,
      );
      expect(moved()).toBe(true);
      if (outcome === "confirmed") {
        changed({
          agentId: "main",
          reason: "patch",
          session: { ...row, archived: false, updatedAt: 3 },
          ts: 300,
        });
        await Promise.resolve();
        // Moves exactly when the visibility the sidebar reads changes.
        expect(moved()).toBe(sessions.archiveVisibility(row.key) !== "archived");
      }
    },
  );

  it("archives many rows for one move when nothing renders between them", async () => {
    const rows = Array.from({ length: 50 }, (_, index) => sessionRow(`bulk-${index}`));
    const { sessions, moved } = setup(rows);
    await sessions.refresh({ force: true });
    moved();
    const before = sessions.sidebarFactsRevision;
    rows.forEach((row) => sessions.beginArchive(row.key, row.sessionId));
    expect(sessions.sidebarFactsRevision).toBe(before + 1);
    expect(moved()).toBe(true);
  });

  it("moves when a deletion starts, rolls back, and confirms, and tracks a re-created key", async () => {
    const row = sessionRow("doomed", { updatedAt: 1 });
    let reply = createDeferred<unknown>();
    const { sessions, moved, changed } = setup([row], {
      "sessions.delete": () => reply.promise,
    });
    await sessions.refresh({ force: true });
    moved();
    const failed = sessions.delete(row.key).catch(() => undefined);
    expect(sessions.deletionState(row.key)).toBe("pending");
    expect(moved()).toBe(true);
    reply.resolve({ deleted: false });
    await failed;
    expect(sessions.deletionState(row.key)).toBeUndefined();
    expect(moved()).toBe(true);

    reply = createDeferred<unknown>();
    const deleted = sessions.delete(row.key);
    expect(moved()).toBe(true);
    reply.resolve({ deleted: true });
    await deleted;
    expect(sessions.deletionState(row.key)).toBe("confirmed");
    expect(moved()).toBe(true);
    changed({
      agentId: "main",
      reason: "create",
      session: { ...row, sessionId: "reborn", updatedAt: 3 },
      ts: 300,
    });
    await Promise.resolve();
    expect(moved()).toBe(sessions.deletionState(row.key) !== "confirmed");
  });

  it("moves when a delete event confirms a deletion and when a disconnect retires it", async () => {
    const row = sessionRow("gone", { updatedAt: 1 });
    const { sessions, moved, changed, publish } = setup([row], {
      "sessions.delete": () => new Promise(() => {}),
    });
    await sessions.refresh({ force: true });
    moved();
    changed({ sessionKey: row.key, reason: "delete", sessionId: row.sessionId });
    expect(sessions.deletionState(row.key)).toBe("confirmed");
    expect(moved()).toBe(true);
    const other = sessionRow("other").key;
    void sessions.delete(other).catch(() => undefined);
    expect(sessions.deletionState(other)).toBe("pending");
    expect(moved()).toBe(true);
    // A disconnect retires the unsent deletion; the revision moves exactly when a state does.
    const states = () => [sessions.deletionState(row.key), sessions.deletionState(other)];
    const before = states();
    publish(false);
    expect(moved()).toBe(states().some((state, index) => state !== before[index]));
  });

  it("moves when a pending move to the sidebar roots starts and settles", async () => {
    const row = sessionRow("child", { updatedAt: 1, parentSessionKey: "agent:main:parent" });
    const reply = createDeferred<unknown>();
    const { sessions, moved } = setup([row], { "sessions.patch": () => reply.promise });
    await sessions.refresh({ force: true });
    moved();
    const patch = sessions.patch(
      row.key,
      { sidebarRoot: true },
      { previewSidebarRoot: true, expectedSessionId: row.sessionId },
    );
    expect(sessions.sidebarRootPreview(row)).toBe(true);
    expect(moved()).toBe(true);
    reply.resolve(patchReply(row, { sidebarRoot: true, updatedAt: 2 }));
    await patch;
    await waitForFast(() => expect(sessions.sidebarRootPreview(row)).toBe(false));
    expect(moved()).toBe(true);
  });

  it("moves when a pending pinned move preview starts, retires, or settles", async () => {
    const row = sessionRow("pinned", { updatedAt: 1, category: "Research" });
    const reply = createDeferred<unknown>();
    const { sessions, moved } = setup([row], { "sessions.patch": () => reply.promise });
    await sessions.refresh({ force: true });
    moved();
    const patch = sessions.patch(
      row.key,
      { category: "Planning" },
      { previewPinnedMove: true, expectedSessionId: row.sessionId },
    );
    expect(sessions.sidebarPinnedMovePreview(row)).toBe(true);
    expect(moved()).toBe(true);
    sessions.retirePinnedMovePreview(row.key, "main");
    expect(sessions.sidebarPinnedMovePreview(row)).toBe(false);
    expect(moved()).toBe(true);
    reply.resolve(patchReply(row, { category: "Planning", updatedAt: 2 }));
    await patch;
  });

  it("stays put for row events that change no fact", async () => {
    const row = sessionRow("busy", { updatedAt: 1 });
    const { sessions, moved, emitEvent } = setup([row]);
    await sessions.refresh({ force: true });
    moved();
    for (let index = 2; index < 6; index += 1) {
      emitEvent(
        sessionChanged({ ...row, sessionKey: row.key, updatedAt: index, status: "running" }),
      );
    }
    expect(sessions.revision).toBeGreaterThan(0);
    expect(moved()).toBe(false);
  });
});

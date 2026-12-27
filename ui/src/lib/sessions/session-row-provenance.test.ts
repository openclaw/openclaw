// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import type { GatewaySessionRow } from "../../api/types.ts";
import { createSessionRowProvenance } from "./session-row-provenance.ts";

function row(fields: Partial<GatewaySessionRow>): GatewaySessionRow {
  return { key: "agent:main:preview", kind: "direct", sessionId: "preview", ...fields };
}

describe("session row provenance", () => {
  it("reuses a row identity within one read and rebuilds it on the next", () => {
    const provenance = createSessionRowProvenance();
    let reads = 0;
    const observed = {
      ...row({}),
      get sessionId() {
        reads += 1;
        return "preview";
      },
    };
    provenance.observeReadRow(observed, 1);
    const identity = provenance.identity(observed);
    expect(identity).toBeTruthy();
    reads = 0;
    provenance.observeReadRow(observed, 1);
    expect(provenance.identity(observed)).toBe(identity);
    expect(reads).toBe(0);
    provenance.observeReadRow(observed, 2);
    expect(provenance.identity(observed)).toBe(identity);
    expect(reads).toBeGreaterThan(0);
    expect(provenance.rowRevision(observed)).toBe(2);
  });

  it.each(["current", "offered"] as const)(
    "rechecks an unchanged pair when the %s row is read again",
    (reread) => {
      const provenance = createSessionRowProvenance();
      const current = row({ label: "Current" });
      const offered = row({ label: "Offered" });
      provenance.observeReadRow(offered, 1);
      provenance.observeReadRow(current, 2);
      expect(provenance.mergeRow(current, offered)).toBe(current);
      expect(provenance.mergeRow(current, offered)).toBe(current);

      if (reread === "current") {
        provenance.observeReadRow(current, 0);
      } else {
        provenance.observeReadRow(offered, 3);
      }
      const merged = provenance.mergeRow(current, offered);
      expect(merged.label).toBe("Offered");
      expect(provenance.rowRevision(merged)).toBe(reread === "current" ? 1 : 3);
    },
  );

  it("skips copying the current row when the offer adds nothing", () => {
    const provenance = createSessionRowProvenance();
    const offered = row({ snapshotAt: 10, label: "Earlier" });
    let reads = 0;
    const current = Object.freeze({
      ...row({ snapshotAt: 20, rowMode: "sidebar" }),
      get label() {
        reads += 1;
        return "Current";
      },
    });
    provenance.observeReadRow(offered, 1, undefined, false);
    provenance.observeReadRow(current, 2, undefined, false);
    const merged = provenance.mergeRow(current, offered);
    expect(reads).toBe(0);
    expect(merged).toBe(current);
    expect(provenance.rowRevision(merged)).toBe(2);
  });

  it("copies the current row when only the offered child links are fresher", () => {
    const provenance = createSessionRowProvenance();
    const current = Object.freeze(row({ label: "Current", childSessions: ["first"] }));
    const offered = row({ label: "Earlier", childSessions: ["second"] });
    provenance.observeReadRow(current, 1, undefined, false);
    provenance.observeReadRow(offered, 2, undefined, false);
    provenance.observeReadRow(current, 3, undefined, false);
    const merged = provenance.mergeRow(current, offered);
    expect(merged).toEqual({ ...current, childSessions: ["second"] });
    expect(provenance.rowRevision(merged)).toBe(3);
    expect(current.childSessions).toEqual(["first"]);
  });

  it("retains swarm children without changing the current summary", () => {
    const provenance = createSessionRowProvenance();
    const group = { groupId: "g", createdAt: 1, queued: 0, running: 1, done: 0, failed: 0 };
    const children = [{ sessionKey: "agent:main:child", status: "running" as const }];
    const summary = { groups: [group], otherActiveGroups: 0 };
    const current = Object.freeze(row({ snapshotAt: 20, swarm: summary }));
    const offered = row({
      snapshotAt: 10,
      swarm: { ...summary, groups: [{ ...group, children }] },
    });
    const merged = provenance.mergeRow(current, offered);
    expect(merged.swarm?.groups[0]?.children).toEqual(children);
    expect(current.swarm).toBe(summary);
  });

  it("checks only available values when filling a compact row", () => {
    const provenance = createSessionRowProvenance();
    const held = row({ snapshotAt: 10, derivedTitle: "Earlier", lastMessagePreview: "Preview" });
    const fresh = row({ snapshotAt: 20, rowMode: "compact", derivedTitle: "Current" });
    using assign = vi.spyOn(Object, "assign");
    using hasOwn = vi.spyOn(Object, "hasOwn");
    const merged = provenance.mergeRow(held, fresh);
    const checks = hasOwn.mock.calls.filter(([target]) => target === merged);

    expect(merged).toEqual({ ...fresh, lastMessagePreview: "Preview" });
    expect(checks).toHaveLength(2);
    expect(assign.mock.calls.filter(([target]) => target === merged)).toHaveLength(0);
  });

  it("retains omitted assistant enrichment but respects explicit clearing receipts", () => {
    const provenance = createSessionRowProvenance();
    const initial = row({
      snapshotAt: 10,
      lastAssistantMessage: { text: "Earlier reply", timestamp: 9 },
    });
    provenance.observeReadRow(initial, 1);
    const compact = Object.freeze(row({ rowMode: "compact", snapshotAt: 20 }));
    provenance.observeReadRow(compact, 2);
    const merged = provenance.mergeRow(initial, compact);
    expect(merged.lastAssistantMessage).toEqual({ text: "Earlier reply", timestamp: 9 });
    const cleared = { ...compact, snapshotAt: 30 };
    provenance.observeReadRow(cleared, 3);
    provenance.observeClears(cleared, ["lastAssistantMessage"]);
    expect(provenance.mergeRow(merged, cleared).lastAssistantMessage).toBeUndefined();
  });

  it("respects cleared fields when retaining child links from the active list", () => {
    const provenance = createSessionRowProvenance();
    const active = row({
      snapshotAt: 10,
      childSessions: ["agent:main:active"],
      derivedTitle: "Preview",
      lastAssistantMessage: { text: "Earlier reply", timestamp: 9 },
    });
    const all = row({
      snapshotAt: 20,
      rowMode: "compact",
      childSessions: ["agent:main:active", "agent:other:archived"],
      categorizedChildSessions: ["agent:other:archived"],
    });
    provenance.observeReadRow(active, 1, undefined, false);
    provenance.observeReadRow(all, 2, undefined, "all");
    provenance.observeClears(all, ["lastAssistantMessage"]);
    const merged = provenance.mergeRow(active, all);
    for (const result of [merged, provenance.mergeRow(merged, active)]) {
      expect(result.lastAssistantMessage).toBeUndefined();
      expect(result.derivedTitle).toBe("Preview");
      expect(result.childSessions).toEqual(active.childSessions);
      expect(result.categorizedChildSessions).toBeUndefined();
    }
    const refresh = { ...active, snapshotAt: 30 };
    provenance.observeReadRow(refresh, 3, undefined, false);
    const retained = provenance.mergeRow(all, refresh);
    expect(retained.childSessions).toEqual(all.childSessions);
    expect(retained.categorizedChildSessions).toEqual(all.categorizedChildSessions);
  });

  it("retains the sampling time of an unchanged accepted row", () => {
    const provenance = createSessionRowProvenance();
    const initial = row({ label: "Current", snapshotAt: 100 });
    provenance.observeReadRow(initial, 1);
    const newer = { ...initial, snapshotAt: 200 };
    provenance.observeReadRow(newer, 2);
    const accepted = provenance.mergeRow(initial, newer);
    expect(accepted.snapshotAt).toBe(200);
    const cached = { ...initial, label: "Earlier", snapshotAt: 150 };
    provenance.observeReadRow(cached, 3);
    expect(provenance.mergeRow(accepted, cached).label).toBe("Current");
  });

  it("admits unsampled writes and orders sampled rows before read revision", () => {
    const provenance = createSessionRowProvenance();
    const initial = row({ label: "Initial", snapshotAt: 100, updatedAt: 10 });
    const updated = row({ label: "Updated", updatedAt: 20 });
    provenance.observeReadRow(initial, 2);
    provenance.observeReadRow(updated, 1);
    const merged = provenance.mergeRow(initial, updated);
    expect(merged.label).toBe("Updated");

    const undated = row({ label: "Undated" });
    provenance.observeReadRow(undated, 3);
    expect(provenance.mergeRow(merged, undated).label).toBe("Undated");
    expect(provenance.mergeRow(undated, updated).label).toBe("Undated");

    const sampled = row({ label: "Newer write", snapshotAt: 100, updatedAt: 20 });
    const older = row({ label: "Older write", snapshotAt: 100, updatedAt: 10 });
    provenance.observeReadRow(sampled, 4);
    provenance.observeReadRow(older, 5);
    expect(provenance.mergeRow(sampled, older).label).toBe("Newer write");
  });

  it.each([
    ["descriptor-first", "compact"],
    ["compact-first", "compact"],
    ["descriptor-first", "dashboard"],
    ["compact-first", "dashboard"],
    ["descriptor-first", "sidebar"],
    ["compact-first", "sidebar"],
  ] as const)(
    "retains detail facts across %s %s reads and lets full reads clear them",
    (order, rowMode) => {
      const provenance = createSessionRowProvenance();
      const details = {
        thinkingLevels: [{ id: "high", label: "High" }],
        toolOverrides: { webSearch: false },
        goalWaitingChildren: 3,
        ...(rowMode !== "compact" ? { model: "test-model", totalTokens: 123 } : {}),
      };
      const expectedDetails = structuredClone(details);
      const descriptor = row({
        ...details,
        channel: "example",
        updatedAt: 100,
        snapshotAt: 100,
        label: "Before",
      });
      const compact = row({ rowMode, updatedAt: 200, snapshotAt: 200, label: "Current" });
      const reads: [GatewaySessionRow, GatewaySessionRow] =
        order === "descriptor-first" ? [descriptor, compact] : [compact, descriptor];
      provenance.observeReadRow(reads[0], 1);
      provenance.observeReadRow(reads[1], 2);
      const merged = provenance.mergeRow(reads[0], reads[1]);
      expect(merged).toMatchObject({ label: "Current", ...expectedDetails });
      expect(merged.channel).toBe(rowMode === "dashboard" ? "example" : undefined);

      const cleared = row({ updatedAt: 300, snapshotAt: 300, label: "Current" });
      provenance.observeReadRow(cleared, 3);
      const next = provenance.mergeRow(merged, cleared);
      expect(next.thinkingLevels).toBeUndefined();
      expect(next.toolOverrides).toBeUndefined();
      expect(next.goalWaitingChildren).toBeUndefined();
      expect(next.model).toBeUndefined();
      expect(next.totalTokens).toBeUndefined();
      expect(next.rowMode).toBeUndefined();
    },
  );
});

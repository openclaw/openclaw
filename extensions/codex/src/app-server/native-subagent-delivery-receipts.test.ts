import { describe, expect, it } from "vitest";
import { CodexNativeSubagentDeliveryReceipts } from "./native-subagent-delivery-receipts.js";
import type { CodexNativeSubagentNotification } from "./native-subagent-notification.js";

function waitReceipt(message: string, id = "wait"): CodexNativeSubagentNotification["receipts"] {
  return [{ id: `item/completed:${id}:child-thread`, agentPath: "child-thread", result: message }];
}

describe("native subagent delivery receipts", () => {
  it.each([
    { received: false, predecessorResult: "same" },
    { received: true, predecessorResult: "different" },
  ])(
    "defers successor acknowledgment behind unresolved evidence (received=$received, predecessor=$predecessorResult)",
    ({ received, predecessorResult }) => {
      const receipts = new CodexNativeSubagentDeliveryReceipts();
      receipts.track("first-run", ["child-thread"]);
      if (received) {
        expect(receipts.observe(waitReceipt("prior rendering", "initial"))).toEqual(["first-run"]);
      }
      receipts.track("second-run", ["child-thread"]);
      expect(receipts.observe(waitReceipt("shared result"))).toEqual([]);
      expect(receipts.record("second-run", ["child-thread"], "shared result")).toEqual([]);
      receipts.record(
        "first-run",
        ["child-thread"],
        predecessorResult === "same" ? "shared result" : "different result",
      );
      expect(receipts.track("second-run", ["child-thread"])).toEqual(
        predecessorResult === "same" ? [] : ["second-run"],
      );
      if (predecessorResult === "same") {
        expect(receipts.track("first-run", ["child-thread"])).toEqual(["first-run"]);
      }
    },
  );

  it.each([false, true])(
    "acknowledges a distinct successor after a resolved predecessor (received=%s)",
    (received) => {
      const receipts = new CodexNativeSubagentDeliveryReceipts();
      receipts.record("first-run", ["child-thread"], "first result");
      if (received) {
        expect(receipts.observe(waitReceipt("first result", "initial"))).toEqual(["first-run"]);
      }
      receipts.record("second-run", ["child-thread"], "second result");
      expect(receipts.observe(waitReceipt("second result"))).toEqual(["second-run"]);
    },
  );

  it.each(["first", "second"])(
    "requires agreement with a saved result before accepting %s",
    (result) => {
      const receipts = new CodexNativeSubagentDeliveryReceipts();
      const childThreadId = "child-thread";
      const first = { runId: "first", childThreadId };
      receipts.reserve([first]);
      expect(receipts.observe(waitReceipt(result))).toEqual([]);
      receipts.reserve([first, { runId: "second", childThreadId }]);
      expect(receipts.track("first", [childThreadId])).toEqual([]);
      expect(receipts.record("first", [childThreadId], "first")).toEqual(
        result === "first" ? ["first"] : [],
      );
      expect(receipts.record("second", [childThreadId], "second")).toEqual([]);
    },
  );

  it.each([false, true])("keeps a wait with its only reserved match (prior=%s)", (prior) => {
    const receipts = new CodexNativeSubagentDeliveryReceipts();
    const childThreadId = "child-thread";
    if (prior) {
      receipts.record("older", [childThreadId], "unrelated");
    }
    receipts.reserve([{ runId: "first", childThreadId }]);
    expect(receipts.observe(waitReceipt("earlier"))).toEqual([]);
    receipts.reserve([{ runId: "second", childThreadId }]);
    expect(receipts.track("second", [childThreadId])).toEqual([]);
    expect(receipts.record("second", [childThreadId], prior ? "earlier" : "different")).toEqual([]);
  });

  it.each([false, true])(
    "keeps a live successor after a saved predecessor (received=%s)",
    (received) => {
      const receipts = new CodexNativeSubagentDeliveryReceipts();
      const childThreadId = "child-thread";
      receipts.record("first", [childThreadId], "same");
      if (received) {
        expect(receipts.observe(waitReceipt("same", "initial"))).toEqual(["first"]);
      }
      receipts.track("second", [childThreadId]);
      receipts.reserve([{ runId: "first", childThreadId }]);
      expect(receipts.observe(waitReceipt("same"))).toEqual(received ? [] : ["first"]);
      expect(receipts.record("second", [childThreadId], "same")).toEqual([]);
    },
  );

  it("holds an early wait for a recovered predecessor and releases retired positions", () => {
    const receipts = new CodexNativeSubagentDeliveryReceipts();
    const childThreadId = "child-thread";
    receipts.track("second", [childThreadId]);
    receipts.reserve([
      { runId: "first", childThreadId },
      { runId: "second", childThreadId },
    ]);
    expect(receipts.observe(waitReceipt("earlier"))).toEqual([]);
    expect(receipts.record("second", [childThreadId], "later")).toEqual([]);
    expect(receipts.record("first", [childThreadId], "earlier")).toEqual(["first"]);
    receipts.reserve([
      { runId: "gone", childThreadId },
      { runId: "second", childThreadId },
    ]);
    expect(receipts.observe(waitReceipt("later", "next"))).toEqual([]);
    expect(receipts.reserve([])).toEqual([]);
    expect(receipts.observe(waitReceipt("later", "fresh"))).toEqual(["second"]);
  });

  it("limits an ambiguous wait to the reserved predecessor and known successor", () => {
    const receipts = new CodexNativeSubagentDeliveryReceipts();
    const childThreadId = "child-thread";
    const first = { runId: "first", childThreadId };
    const second = { runId: "second", childThreadId };
    receipts.reserve([first, second]);
    receipts.record("second", [childThreadId], "same");
    expect(receipts.observe(waitReceipt("same"))).toEqual([]);
    receipts.reserve([{ runId: "other", childThreadId }, first, second]);
    expect(receipts.record("other", [childThreadId], "same")).toEqual([]);
    expect(receipts.record("first", [childThreadId], "different")).toEqual(["second"]);
  });

  it("preserves an earlier position for a path receipt on a second failed scan", () => {
    const receipts = new CodexNativeSubagentDeliveryReceipts();
    const childThreadId = "child-thread";
    const order = [
      { runId: "first", childThreadId },
      { runId: "second", childThreadId },
    ];
    receipts.reserve(order);
    receipts.track("second", [childThreadId]);
    receipts.addAlias(childThreadId, "/root/worker");
    receipts.reserve(order);
    receipts.record("second", [childThreadId], "same");
    expect(
      receipts.observe([{ id: "message", agentPath: "/root/worker", result: "same" }]),
    ).toEqual([]);
    expect(receipts.record("first", [childThreadId], "same")).toEqual(["first"]);
  });

  it.each([true, false])(
    "keeps an ambiguous wait pending until the survivor reports a result (removed=%s)",
    (removed) => {
      const receipts = new CodexNativeSubagentDeliveryReceipts();
      const childThreadId = "child-thread";
      const second = { runId: "second", childThreadId };
      receipts.reserve([{ runId: "first", childThreadId }, second]);
      receipts.track("second", [childThreadId]);
      expect(receipts.observe(waitReceipt("earlier"))).toEqual([]);
      expect(receipts.reserve(removed ? [] : [second])).toEqual([]);
      expect(receipts.record("second", [childThreadId], "later")).toEqual([]);
      expect(receipts.observe(waitReceipt("later", "new"))).toEqual(["second"]);
    },
  );

  it("retains only receipts for the original saved positions across foreground release", () => {
    const receipts = new CodexNativeSubagentDeliveryReceipts();
    const childThreadId = "child-thread";
    const nativeTurnId = "first";
    const first = { runId: "codex-thread:child-thread", childThreadId, nativeTurnId };
    receipts.reserve([first]);
    expect(
      receipts.observe([
        ...waitReceipt("saved"),
        { id: "unrelated", agentPath: "unrelated", result: "different" },
      ]),
    ).toEqual([]);
    const discarded = receipts.retainUnresolved();
    discarded.reserve([]);
    expect(discarded.record("later", [childThreadId], "saved")).toEqual([]);
    const next = receipts.retainUnresolved();
    const canonical = { ...first, runId: "codex-thread:child-thread:turn:first" };
    next.reserve([canonical]);
    expect(next.record(canonical.runId, [childThreadId], "saved")).toEqual([canonical.runId]);
    expect(next.record("unrelated", ["unrelated"], "different")).toEqual([]);
  });

  it.each([true, false])(
    "keeps an early wait across release until the first turn is verified (first=%s)",
    (first) => {
      const receipts = new CodexNativeSubagentDeliveryReceipts();
      const childThreadId = "child-thread";
      const initial = { runId: "codex-thread:child-thread", childThreadId };
      const named = {
        runId: initial.runId + ":turn:identified",
        childThreadId,
        nativeTurnId: "identified",
      };
      receipts.reserve([initial]);
      expect(receipts.observe(waitReceipt("same"))).toEqual([]);
      receipts.reserve([named]);
      const detached = receipts.retainUnresolved();
      detached.reserve([named]);
      if (first) {
        detached.bindInitialTurn(childThreadId, named.runId);
      }
      expect(detached.record(named.runId, [childThreadId], "same")).toEqual(
        first ? [named.runId] : [],
      );
    },
  );

  it.each(["missing", "missing before alias", "different", "same"])(
    "keeps the original receipt order when a predecessor is %s across releases",
    (prior) => {
      const childThreadId = "child-thread";
      const first = { runId: "first", childThreadId };
      const second = { runId: "second", childThreadId };
      const receipts = new CodexNativeSubagentDeliveryReceipts();
      receipts.reserve([first, second]);
      const path = "/root/worker";
      expect(
        receipts.observe(
          prior === "missing before alias"
            ? [{ id: "final", agentPath: path, result: "same" }]
            : waitReceipt("same"),
        ),
      ).toEqual([]);
      const retained = receipts.retainUnresolved();
      if (prior === "same" || prior === "different") {
        expect(retained.record("first", [childThreadId], prior)).toEqual(
          prior === "same" ? ["first"] : [],
        );
      }
      expect(retained.reserve([second])).toEqual([]);
      const again = retained.retainUnresolved();
      again.reserve([second]);
      expect(again.addAlias(childThreadId, path)).toEqual([]);
      expect(again.record("second", [childThreadId], "same")).toEqual(
        prior === "different" ? ["second"] : [],
      );
    },
  );

  it("keeps a completed predecessor in the snapshot until the path resolves", () => {
    const receipts = new CodexNativeSubagentDeliveryReceipts();
    const childThreadId = "child-thread";
    const path = "/root/worker";
    receipts.reserve([
      { runId: "first", childThreadId },
      { runId: "second", childThreadId },
    ]);
    receipts.record("first", [childThreadId], "same");
    expect(receipts.observe([{ id: "final", agentPath: path, result: "same" }])).toEqual([]);
    expect(receipts.addAlias(childThreadId, path)).toEqual(["first"]);
    expect(receipts.record("second", [childThreadId, path], "same")).toEqual([]);
  });

  it.each(["child-thread", "another-thread", "not-yet-saved"])(
    "binds a late path to the original saved worker before release (%s)",
    (childThreadId) => {
      const receipts = new CodexNativeSubagentDeliveryReceipts();
      receipts.reserve([
        { runId: "initial", childThreadId: "child-thread", nativeTurnId: "initial" },
      ]);
      const path = "/root/worker";
      expect(receipts.observe([{ id: "final", agentPath: path, result: "same" }])).toEqual([]);
      if (childThreadId !== "not-yet-saved") {
        receipts.reserve([{ runId: "later", childThreadId, nativeTurnId: "later" }]);
      }
      expect(receipts.addAlias(childThreadId, path)).toEqual([]);
      expect(receipts.record("later", [childThreadId, path], "same")).toEqual(
        childThreadId === "child-thread" ? [] : ["later"],
      );
    },
  );

  it("stops holding unrelated assignments when a delayed wait path resolves", () => {
    const receipts = new CodexNativeSubagentDeliveryReceipts();
    const first = { runId: "first", childThreadId: "other-thread" };
    const next = { runId: "next", childThreadId: "other-thread" };
    const target = { runId: "target", childThreadId: "child-thread" };
    receipts.reserve([first, next, target]);
    expect(receipts.record("old", [next.childThreadId], "different")).toEqual([]);
    const path = "/root/worker";
    expect(receipts.observe([{ id: "early", agentPath: path, result: "same" }])).toEqual([]);
    receipts.reserve([next, target]);
    expect(receipts.pendingPeers("next").has("first")).toBe(true);
    expect(receipts.pendingPeers("next", "other").size).toBe(0);
    expect(receipts.pendingPeers("next", " same\n")).toEqual(new Set(["first", "target"]));
    expect(receipts.addAlias(target.childThreadId, path)).toEqual([]);
    expect(receipts.pendingPeers("next").size).toBe(0);
    expect(receipts.record("next", [next.childThreadId], "same")).toEqual([]);
    expect(receipts.record("target", [target.childThreadId], "same")).toEqual(["target"]);
  });

  it("limits delayed path receipts to the original assignment", () => {
    const receipts = new CodexNativeSubagentDeliveryReceipts();
    const first = { runId: "first", childThreadId: "child-thread" };
    const other = { runId: "other", childThreadId: "other-thread" };
    receipts.reserve([first]);
    const path = "/root/worker";
    expect(receipts.observe([{ id: "final", agentPath: path, result: "same" }])).toEqual([]);
    const retired = receipts.retainUnresolved();
    retired.reserve([other]);
    const transferred = receipts.retainUnresolved();
    transferred.reserve([first, other]);
    expect(transferred.addAlias(other.childThreadId, path)).toEqual([]);
    expect(transferred.record("other", [path], "same")).toEqual([]);
    expect(transferred.pendingPeers(first.runId).size).toBe(0);
    expect(retired.record("other", [path], "same")).toEqual([]);
    const resumed = receipts.retainUnresolved().retainUnresolved();
    resumed.reserve([first, other]);
    expect(resumed.record("other", [path], "same")).toEqual([]);
    expect(resumed.addAlias(first.childThreadId, path)).toEqual([]);
    expect(resumed.record("first", [first.childThreadId], "same")).toEqual(["first"]);
  });

  it.each(["same", "different"])(
    "keeps a duplicate off the separately restored successor (%s)",
    (result) => {
      const receipts = new CodexNativeSubagentDeliveryReceipts();
      const childThreadId = "child-thread";
      const first = { runId: "first", childThreadId, nativeTurnId: "one", canRestoreAlone: true };
      const second = { runId: "second", childThreadId, nativeTurnId: "two" };
      receipts.reserve([first]);
      receipts.record(first.runId, [childThreadId], "same");
      expect(receipts.observe(waitReceipt("same", "first"))).toEqual(["first"]);
      receipts.reserve([second]);
      receipts.record(second.runId, [childThreadId], result);
      expect(receipts.observe(waitReceipt(result, "next"))).toEqual(
        result === "different" ? ["second"] : [],
      );
      expect(receipts.awaitingReceipt(second.runId, childThreadId, false)).toBe(false);
      expect(receipts.pendingPeers(second.runId).size).toBe(0);
    },
  );

  it.each(["before", "after"])(
    "resolves a duplicate when delivery is confirmed %s the wait",
    (when) => {
      const receipts = new CodexNativeSubagentDeliveryReceipts();
      const childThreadId = "child-thread";
      const first = { runId: "first", childThreadId, nativeTurnId: "one", canRestoreAlone: true };
      const second = { runId: "second", childThreadId, nativeTurnId: "two" };
      receipts.reserve([second, first]);
      receipts.record(first.runId, [childThreadId], "same");
      receipts.record(second.runId, [childThreadId], "same");
      if (when === "before") {
        expect(receipts.confirmDelivery(first.runId)).toEqual([]);
      }
      expect(receipts.observe(waitReceipt("same"))).toEqual([]);
      expect(receipts.awaitingReceipt(second.runId, childThreadId, false)).toBe(when === "after");
      if (when === "after") {
        expect(receipts.confirmDelivery(first.runId)).toEqual([]);
      }
      expect(receipts.pendingPeers(second.runId).size).toBe(0);
      expect(receipts.awaitingReceipt(second.runId, childThreadId, false)).toBe(false);
      expect(receipts.received(first.runId)).toBe(false);
      expect(receipts.received(second.runId)).toBe(false);
      expect(receipts.reserve([second, first], [second.runId, first.runId])).toEqual([]);
      expect(receipts.observe(waitReceipt("same", "again"))).toEqual([]);
      expect(receipts.awaitingReceipt(second.runId, childThreadId, false)).toBe(false);
    },
  );

  it("remembers accepted native renderings", () => {
    const receipts = new CodexNativeSubagentDeliveryReceipts();
    receipts.track("first-run", ["child-thread"]);
    expect(receipts.observe(waitReceipt("first rendering", "first"))).toEqual(["first-run"]);
    expect(receipts.observe(waitReceipt("other rendering", "other"))).toEqual([]);
    receipts.record("first-run", ["child-thread"], "canonical result");
    receipts.record("second-run", ["child-thread"], "other rendering");
    expect(receipts.observe(waitReceipt("other rendering", "duplicate"))).toEqual([]);
    expect(receipts.track("second-run", ["child-thread"])).toEqual([]);
  });

  it("does not acknowledge a known different result even when only one outcome is known", () => {
    const receipts = new CodexNativeSubagentDeliveryReceipts();
    receipts.record("first-run", ["child-thread"], "first result");
    expect(receipts.observe(waitReceipt("second result"))).toEqual([]);
    expect(receipts.track("first-run", ["child-thread"])).toEqual([]);
  });

  it("attributes a multiline receipt to its predecessor after an equivalent successor result", () => {
    const receipts = new CodexNativeSubagentDeliveryReceipts();
    const multilineResult = "First line\n  Second line\tvalue";
    receipts.record("first-run", ["child-thread"], "First line Second line value");
    receipts.track("second-run", ["child-thread"]);
    expect(receipts.record("second-run", ["child-thread"], multilineResult)).toEqual([]);
    expect(receipts.observe(waitReceipt(multilineResult))).toEqual(["first-run"]);
    expect(receipts.track("second-run", ["child-thread"])).toEqual([]);
  });
});

import { describe, expect, it } from "vitest";
import type { AgentItemEventData } from "../infra/agent-activity-events.js";
import { ToolActivityPresentation } from "./tool-activity-presentation.js";

function complete(owner: ToolActivityPresentation, id: string, hidden = false) {
  const call = {
    toolCallId: id,
    activity: {
      itemId: `tool:${id}`,
      title: id,
      phase: "end",
      kind: "tool",
      status: "completed",
      ...(hidden ? { hideFromChannelProgress: true } : {}),
    } satisfies AgentItemEventData,
  };
  owner.complete(call);
}
const drain = (owner: ToolActivityPresentation) => [...owner.drain()].map((item) => item.itemId);

describe("live activity nesting", () => {
  it("links late parents and publishes each hidden wrapper once", () => {
    const owner = new ToolActivityPresentation();
    owner.start("leaf", "inner");
    complete(owner, "leaf");
    expect(drain(owner)).toEqual([]);
    owner.start("inner", "outer");
    owner.start("outer");
    complete(owner, "inner");
    complete(owner, "outer");
    expect(drain(owner)).toEqual(["tool:inner", "tool:outer"]);
    expect(drain(owner)).toEqual([]);
  });

  it("keeps cycle members separate while retaining their noncycle children", () => {
    const owner = new ToolActivityPresentation();
    owner.start("a", "b");
    owner.start("b", "a");
    owner.start("leaf", "a");
    complete(owner, "leaf");
    complete(owner, "a");
    complete(owner, "b");
    expect(drain(owner)).toEqual(["tool:a"]);
  });

  it("disconnects reused identities before they can hide their ancestors", () => {
    const owner = new ToolActivityPresentation();
    owner.start("root");
    owner.start("wrapper", "root");
    owner.start("leaf", "wrapper");
    complete(owner, "leaf");
    owner.start("wrapper", "root");
    complete(owner, "wrapper");
    complete(owner, "root");
    expect(drain(owner)).toEqual([]);
  });

  it("propagates visible grandchildren through a routine wrapper", () => {
    const owner = new ToolActivityPresentation();
    owner.start("root");
    owner.start("routine", "root");
    owner.start("leaf", "routine");
    complete(owner, "root");
    complete(owner, "routine", true);
    expect(drain(owner)).toEqual([]);
    complete(owner, "leaf");
    expect(drain(owner)).toEqual(["tool:root"]);
  });

  it("resolves replaced running dispatchers once on visible children without draining running retractions", () => {
    const owner = new ToolActivityPresentation();
    const startItem = (id: string, hidden = false): AgentItemEventData => ({
      itemId: `tool:${id}`,
      toolCallId: id,
      title: id,
      phase: "start",
      kind: "tool",
      status: "running",
      ...(hidden ? { hideFromChannelProgress: true } : {}),
    });

    owner.start("exec-parent", undefined, { activity: startItem("exec-parent") });
    owner.start("exec-child", "exec-parent", { activity: startItem("exec-child") });
    expect(owner.resolveReplacedRunningItemId("exec-child")).toBeUndefined();
    expect([...owner.drain()]).toEqual([]);

    owner.start("dispatch", undefined, {
      activity: startItem("dispatch"),
      hideWhileRunning: true,
    });
    owner.start("hidden-child", "dispatch", { activity: startItem("hidden-child", true) });
    expect(owner.resolveReplacedRunningItemId("hidden-child")).toBeUndefined();
    expect(owner.isReplacedWhileRunning("dispatch")).toBe(false);
    expect(owner.resolveRunningProgressTargetId("dispatch")).toBeUndefined();

    owner.start("visible-child", "dispatch", { activity: startItem("visible-child") });
    expect(owner.resolveReplacedRunningItemId("visible-child")).toBe("tool:dispatch");
    expect(owner.isReplacedWhileRunning("dispatch")).toBe(true);
    expect(owner.resolveRunningProgressTargetId("dispatch")).toBe("visible-child");
    expect([...owner.drain()]).toEqual([]);

    owner.start("second-visible-child", "dispatch", {
      activity: startItem("second-visible-child"),
    });
    expect(owner.resolveReplacedRunningItemId("second-visible-child")).toBeUndefined();
    expect(owner.resolveRunningProgressTargetId("dispatch")).toBeUndefined();

    complete(owner, "second-visible-child");
    expect(owner.resolveRunningProgressTargetId("dispatch")).toBe("visible-child");

    complete(owner, "visible-child");
    expect(owner.resolveRunningProgressTargetId("dispatch")).toBeUndefined();

    const failedCall = {
      toolCallId: "dispatch",
      activity: {
        itemId: "tool:dispatch",
        title: "dispatch",
        phase: "end",
        kind: "tool",
        status: "failed",
      } satisfies AgentItemEventData,
    };
    owner.complete(failedCall);
    expect(owner.isReplacedWhileRunning("dispatch")).toBe(false);
    expect([...owner.drain()]).toEqual([]);
  });

  it("routes single-child progress through nested dispatchers and isolates concurrent wrappers", () => {
    const owner = new ToolActivityPresentation();
    const startItem = (id: string): AgentItemEventData => ({
      itemId: `tool:${id}`,
      toolCallId: id,
      title: id,
      phase: "start",
      kind: "tool",
      status: "running",
    });

    owner.start("outer-1", undefined, { activity: startItem("outer-1"), hideWhileRunning: true });
    owner.start("inner-1", "outer-1", { activity: startItem("inner-1"), hideWhileRunning: true });
    expect(owner.resolveReplacedRunningItemId("inner-1")).toBe("tool:outer-1");

    owner.start("leaf-1", "inner-1", { activity: startItem("leaf-1") });
    expect(owner.resolveReplacedRunningItemId("leaf-1")).toBe("tool:inner-1");
    expect(owner.resolveRunningProgressTargetId("outer-1")).toBe("leaf-1");

    owner.start("outer-2", undefined, { activity: startItem("outer-2"), hideWhileRunning: true });
    owner.start("leaf-2", "outer-2", { activity: startItem("leaf-2") });
    expect(owner.resolveReplacedRunningItemId("leaf-2")).toBe("tool:outer-2");
    expect(owner.resolveRunningProgressTargetId("outer-1")).toBe("leaf-1");
    expect(owner.resolveRunningProgressTargetId("outer-2")).toBe("leaf-2");
  });
});

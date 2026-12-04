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
  it("marks only a visible target of a running dispatcher as a replacement", () => {
    const owner = new ToolActivityPresentation();
    const item = (id: string, status: AgentItemEventData["status"] = "running") =>
      ({
        itemId: `tool:${id}`,
        toolCallId: id,
        title: "Read",
        status,
      }) satisfies AgentItemEventData;
    owner.start("dispatcher", undefined, "tool:dispatcher");
    owner.start("target", "dispatcher");
    owner.start("independent");

    const hidden = { ...item("target"), hideFromChannelProgress: true };
    expect(owner.forChannel(hidden)).toBe(hidden);
    expect(owner.forChannel(item("independent"))).toEqual(item("independent"));
    expect(owner.forChannel(item("dispatcher"))).toEqual(item("dispatcher"));
    expect(owner.forChannel(item("target"))).toMatchObject({
      replacesProgressItemId: "tool:dispatcher",
    });
    complete(owner, "dispatcher");
    expect(owner.forChannel(item("target"))).toEqual(item("target"));
  });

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
});

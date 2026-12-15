import { expect, it, vi } from "vitest";
import type { RunOwnedChildResult } from "../../run-owned-children.js";
import { deliverRunJobResults } from "./attempt-run-jobs.js";

const join = vi.hoisted(() => ({
  children: undefined as RunOwnedChildResult[] | undefined,
  acknowledge: vi.fn(),
}));

vi.mock("../../run-owned-children.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../run-owned-children.js")>()),
  joinRunOwnedChildren: async () => ({
    children: join.children ?? [
      {
        runId: "child-1",
        sessionKey: "agent:main:subagent:c",
        status: "ok",
        result: "Done",
        error: "child diagnostic",
      },
    ],
    taints: () => true,
    acknowledge: join.acknowledge,
  }),
}));

it("delivers a network-marked child result with its error and taints the turn", async () => {
  const order: string[] = [];
  const acknowledge = await deliverRunJobResults({
    scopeKey: "agent:main:child-taint",
    signal: new AbortController().signal,
    watchdogAttempt: undefined,
    contextWindowTokens: () => 100_000,
    context: { agentId: "main", sessionKey: "agent:main:child-taint", runId: "run-1" },
    send: async (message) => {
      const [intro = "", framed] = message.content.split("\n", 2);
      expect(intro).not.toContain("child diagnostic");
      expect(framed).toBeDefined();
      expect(message.content.indexOf("Error: child diagnostic")).toBeGreaterThan(intro.length);
      order.push(`send:${message.content.includes("Done")}`);
    },
    markTainted: () => order.push("tainted"),
  });
  expect(acknowledge).toBeTypeOf("function");
  expect(order).toEqual(["tainted", "send:true"]);
});

it("delivers only the children that fit and acknowledges just those", async () => {
  join.children = ["a", "b", "c"].map((id) => ({
    runId: id,
    sessionKey: `agent:main:subagent:${id}`,
    status: "ok",
    result: id.repeat(3_000),
  }));
  join.acknowledge.mockClear();
  const sent: string[] = [];
  const acknowledge = await deliverRunJobResults({
    scopeKey: "agent:main:child-batch",
    signal: new AbortController().signal,
    watchdogAttempt: undefined,
    contextWindowTokens: () => 4_096,
    context: { agentId: "main", sessionKey: "agent:main:child-batch", runId: "run-1" },
    send: async (message) => {
      sent.push(message.content);
    },
  });
  acknowledge?.();
  const delivered = join.acknowledge.mock.calls[0]?.[0] as RunOwnedChildResult[];
  expect(delivered.length).toBeGreaterThan(0);
  expect(delivered.length).toBeLessThan(3);
  expect(sent[0]).toContain(delivered[0]?.sessionKey ?? "no delivered child");
  join.children = undefined;
});

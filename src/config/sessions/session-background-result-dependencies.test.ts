import { expect, it } from "vitest";
import { BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE } from "../../../packages/agent-core/src/harness/session/background-result-placement.js";
import { fitBackgroundResultDependencies } from "./session-background-result-dependencies.js";

function pendingResultEvent(id: string) {
  return {
    type: "message",
    id,
    message: {
      role: "assistant",
      provider: "openclaw",
      model: "automation-result",
      excludeFromContext: true,
      openclawModelPlacement: "pending",
      content: [{ type: "text", text: "Deferred result" }],
    },
  };
}

function placementEvent(id: string, resultEntryIds: string[]) {
  return {
    type: "custom",
    id,
    customType: BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE,
    data: { afterEntryId: null, resultEntryIds },
  };
}

it("reports and skips a placement whose payload is absent from the candidates", () => {
  const selected = [
    { seq: 1, serialized_bytes: 10 },
    { seq: 2, serialized_bytes: 10 },
  ];
  const candidates = [
    {
      seq: 1,
      serialized_bytes: 10,
      event: { type: "message", id: "m1", message: { role: "user", content: "hi" } },
    },
    { seq: 2, serialized_bytes: 10, event: placementEvent("placement", ["ghost-result"]) },
  ];
  const fitted = fitBackgroundResultDependencies(selected, candidates, 0);
  expect(fitted.unavailablePlacementResultIds).toEqual(["ghost-result"]);
  expect(fitted.rows.map((row) => row.seq)).toEqual([1, 2]);
  expect(fitted.serializedBytes).toBe(20);
  expect(fitted.truncated).toBe(false);
});

it("still retains a valid placed payload that sits outside the selected suffix", () => {
  const selected = [{ seq: 2, serialized_bytes: 10 }];
  const candidates = [
    { seq: 1, serialized_bytes: 12, event: pendingResultEvent("result-1") },
    { seq: 2, serialized_bytes: 10, event: placementEvent("placement", ["result-1"]) },
  ];
  const fitted = fitBackgroundResultDependencies(selected, candidates, 0);
  expect(fitted.unavailablePlacementResultIds).toEqual([]);
  expect(fitted.rows.map((row) => row.seq)).toEqual([1, 2]);
  expect(fitted.serializedBytes).toBe(22);
  expect(fitted.truncated).toBe(false);
});

it("keeps fitting the remaining placements when one payload is unavailable", () => {
  const selected = [
    { seq: 2, serialized_bytes: 10 },
    { seq: 3, serialized_bytes: 10 },
  ];
  const candidates = [
    { seq: 1, serialized_bytes: 12, event: pendingResultEvent("result-1") },
    { seq: 2, serialized_bytes: 10, event: placementEvent("placement-ok", ["result-1"]) },
    {
      seq: 3,
      serialized_bytes: 10,
      event: placementEvent("placement-dangling", ["gone-result"]),
    },
  ];
  const fitted = fitBackgroundResultDependencies(selected, candidates, 0);
  expect(fitted.unavailablePlacementResultIds).toEqual(["gone-result"]);
  // The valid payload is still pulled in despite the dangling sibling placement.
  expect(fitted.rows.map((row) => row.seq)).toEqual([1, 2, 3]);
  expect(fitted.serializedBytes).toBe(32);
});

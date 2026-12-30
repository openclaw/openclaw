import { expect, it } from "vitest";
import { BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE } from "../../../packages/agent-core/src/harness/session/background-result-placement.js";
import {
  iterateSessionContextEntryFacts,
  type SessionContextEntryFact,
} from "../../../packages/agent-core/src/harness/session/session.js";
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
  const fitted = fitBackgroundResultDependencies(selected.toReversed(), candidates, 0);
  expect(fitted.unavailableResultId).toBe("ghost-result");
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
  expect(fitted.unavailableResultId).toBeUndefined();
  expect(fitted.rows.map((row) => row.seq)).toEqual([1, 2]);
  expect(fitted.serializedBytes).toBe(22);
  expect(fitted.truncated).toBe(false);
});

it("resolves side appends in conversation order even when their storage order is reversed", () => {
  const cut = { seq: 4, serialized_bytes: 10, event: { type: "reset", id: "cut" } };
  const result = { seq: 3, serialized_bytes: 12, event: pendingResultEvent("result") };
  const marker = { seq: 2, serialized_bytes: 10, event: placementEvent("marker", ["result"]) };
  const selected = [{ seq: marker.seq, serialized_bytes: marker.serialized_bytes }];
  const fitted = fitBackgroundResultDependencies(selected, [cut, result, marker], 0, 22);
  expect(fitted.unavailableResultId).toBeUndefined();
  expect(fitted.rows.map((row) => row.seq)).toEqual([2, 3]);
  expect(fitted.serializedBytes).toBe(22);
  const retired = fitBackgroundResultDependencies(selected, [result, cut, marker], 0);
  expect(retired.unavailableResultId).toBe("result");
  expect(retired.rows).toEqual(selected);
  const future = fitBackgroundResultDependencies(selected, [marker, result, cut], 0);
  expect(future.unavailableResultId).toBe("result");
  expect(future.rows).toEqual(selected);
});

it("only reports missing results when the marker and its available payloads fit", () => {
  const selected = [
    { seq: 2, serialized_bytes: 10 },
    { seq: 3, serialized_bytes: 10 },
  ] as const;
  const candidates = [
    { seq: 1, serialized_bytes: 12, event: pendingResultEvent("result-1") },
    {
      ...selected[0],
      event: placementEvent("mixed", ["gone", "result-1", "result-1"]),
    },
    { ...selected[1], event: { type: "message", id: "next" } },
  ];
  const omitted = fitBackgroundResultDependencies(selected.toReversed(), candidates, 0, 20);
  expect(omitted.rows.map((row) => row.seq)).toEqual([3]);
  expect(omitted.truncated).toBe(true);
  expect(omitted.unavailableResultId).toBeUndefined();

  const admitted = fitBackgroundResultDependencies(selected.toReversed(), candidates, 0, 32);
  expect(admitted.rows.map((row) => row.seq)).toEqual([1, 2, 3]);
  expect(admitted.serializedBytes).toBe(32);
  expect(admitted.unavailableResultId).toBe("gone");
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
  const fitted = fitBackgroundResultDependencies(selected.toReversed(), candidates, 0);
  expect(fitted.unavailableResultId).toBe("gone-result");
  expect(fitted.rows.map((row) => row.seq)).toEqual([1, 2, 3]);
  expect(fitted.serializedBytes).toBe(32);
});

it("keeps marker validation strict and never substitutes an ordinary message for a result", () => {
  const ordinary = {
    type: "message",
    id: "delivered",
    message: { role: "assistant", content: "already sent" },
  };
  const selected = [{ seq: 2, serialized_bytes: 10 }];
  const fit = (event: unknown) =>
    fitBackgroundResultDependencies(
      selected,
      [
        { seq: 1, serialized_bytes: 12, event: ordinary },
        { seq: 2, serialized_bytes: 10, event },
      ],
      0,
    );
  const marker = placementEvent("placement", ["delivered", "ghost"]);
  const fitted = fit(marker);
  expect(fitted.unavailableResultId).toBe("delivered");
  expect(fitted.rows).toEqual(selected);
  expect(() => fit({ ...marker, data: { resultEntryIds: ["ghost"] } })).toThrow(
    "Invalid background result placement marker",
  );
});

it.each(["reset", "branch_summary"] as const)(
  "resolves only results available to a marker on its side of a %s",
  (type) => {
    const rows = [
      pendingResultEvent("old"),
      placementEvent("earlier", ["old"]),
      { type, id: "cut" },
      pendingResultEvent("new"),
      { type: "compaction", id: "summary" },
      placementEvent("later", ["old", "new", "future"]),
      pendingResultEvent("future"),
    ].map((event, seq) => ({ seq, serialized_bytes: 10, event }));
    const fitted = fitBackgroundResultDependencies(rows.slice(4, 6).toReversed(), rows, 0, 40, 4);
    expect(fitted.rows.map((row) => row.seq)).toEqual([3, 4, 5, 6]);
    expect(fitted.unavailableResultId).toBe("old");
    expect(fitted.firstBackgroundId).toBe("new");
    // A marker retained from before the cut still needs its own source.
    const retained = fitBackgroundResultDependencies(rows.slice(1, 3).toReversed(), rows, 0);
    expect(retained.rows.map((row) => row.seq)).toEqual([0, 1, 2, 6]);
    expect(retained.unavailableResultId).toBeUndefined();
  },
);

it("selects retained placements across a reset without reusing retired results on a later turn", () => {
  const fact = (id: string, type: SessionContextEntryFact["type"]): SessionContextEntryFact => ({
    id,
    type,
    pendingBackground: false,
    excluded: false,
    promptBoundary: false,
    promptUpdate: false,
  });
  const pending = (id: string): SessionContextEntryFact => ({
    ...fact(id, "message"),
    role: "assistant",
    pendingBackground: true,
    excluded: true,
  });
  const rows = [
    pending("before"),
    pending("unplaced"),
    { ...fact("kept", "custom"), placementResultIds: ["before"] },
    { ...fact("reset", "reset"), firstKeptEntryId: "kept" },
    pending("after"),
    { ...fact("current", "custom"), placementResultIds: ["unplaced", "after", "after"] },
  ];
  expect(
    Array.from(iterateSessionContextEntryFacts(rows), ({ entry, context }) => [entry.id, context]),
  ).toEqual([
    ["reset", "current"],
    ["before", "reset-retained"],
    ["after", "current"],
  ]);
});

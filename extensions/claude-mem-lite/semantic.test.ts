import { expect, it, vi } from "vitest";
import { anchorFor, neighbors, pattern, route } from "./semantic.js";

const vector = (i: number) => Array.from({ length: 384 }, (_, j) => Number(i === j));
function stub() {
  const fetch = vi.fn(async (_url: string, options: RequestInit) => {
    const { input } = JSON.parse(String(options.body)) as { input: string[] };
    return {
      ok: true,
      json: async () => ({
        data: input.map((text, index) => ({
          index,
          embedding: vector(
            text.includes("previous")
              ? 1
              : text.includes("colour") || text.includes("green")
                ? 2
                : 0,
          ),
        })),
      }),
    };
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}
it("removes the subject from local semantic ranking without returning a different subject", async () => {
  const mock = stub();
  try {
    const ids = await neighbors(
      ["Atlas size large", "Birch green", "Atlas green"],
      "Atlas colour?",
      "atlas",
      AbortSignal.timeout(2000),
    );
    expect(ids).toEqual([2]);
    expect(JSON.parse(String(mock.mock.calls[0]?.[1].body)).input).toEqual([
      "size large",
      "green",
      "colour?",
    ]);
  } finally {
    vi.unstubAllGlobals();
  }
});
it("does not confuse substring matches and whole terms", () => {
  expect(pattern(["Our carpentry team", "Car route"], "Car finish?")).toEqual({
    matched: ["car"],
    query: "item finish?",
  });
});
it("uses semantic examples to route previous-value queries without caching user text", async () => {
  const mock = stub();
  try {
    const signal = AbortSignal.timeout(2000);
    expect(await route("previous item", signal)).toEqual({ read: true, mode: "PRIOR" });
    mock.mockClear();
    await route("previous item", signal);
    expect(mock).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllGlobals();
  }
});
it("keeps the extended time examples separate from the original route cache", async () => {
  const mock = stub();
  try {
    const signal = AbortSignal.timeout(2000);
    await route("previous item", signal);
    mock.mockClear();
    expect(await route("previous item", signal, true)).toEqual({ read: true, mode: "PRIOR" });
    expect(mock.mock.calls.length).toBeGreaterThan(1);
    mock.mockClear();
    await route("previous item", signal);
    expect(mock).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllGlobals();
  }
});
it("keeps a single name on paraphrases but preserves paired names and exact matches", () => {
  const notes = ["Falcon height 2", "Maple width 5"];
  expect(anchorFor(notes, "Falcon width?", ["falcon", "width"])).toBe("falcon");
  expect(anchorFor(notes, "Falcon and Maple?", ["falcon", "maple"])).toBeUndefined();
  expect(anchorFor(notes, "Falcon height?", ["falcon", "height"])).toBeUndefined();
});
it("preserves both sides of a sparse compound name in an incomplete ledger", () => {
  const notes = Array.from(
    { length: 40 },
    (_, i) => "Project" + Math.floor(i / 6) + " skill" + (i % 6),
  );
  expect(pattern(notes, "Project1 skill3?", true).matched).toEqual(["project1", "skill3"]);
});

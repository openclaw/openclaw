import { describe, expect, it } from "vitest";
import { advanceAuthProfileCandidate } from "./advance.js";

function createHarness(params: {
  candidates: readonly string[];
  profileIndex: number;
  available?: ReadonlySet<string>;
}) {
  const attempted: string[] = [];
  const state = { profileIndex: params.profileIndex };
  const advance = () =>
    advanceAuthProfileCandidate({
      candidates: params.candidates,
      state,
      isAvailable: (candidate) => (params.available ?? new Set(params.candidates)).has(candidate),
      tryPrepare: async (candidate) => {
        attempted.push(candidate);
        return true;
      },
    });
  return { advance, attempted, state };
}

describe("advanceAuthProfileCandidate", () => {
  it("starts from the first candidate before any profile is selected", async () => {
    const { advance, attempted, state } = createHarness({
      candidates: ["a", "b"],
      profileIndex: -1,
    });

    await expect(advance()).resolves.toBe(true);

    expect(attempted).toEqual(["a"]);
    expect(state.profileIndex).toBe(0);
  });

  it("advances to the next candidate", async () => {
    const { advance, attempted, state } = createHarness({
      candidates: ["a", "b", "c"],
      profileIndex: 0,
    });

    await expect(advance()).resolves.toBe(true);

    expect(attempted).toEqual(["b"]);
    expect(state.profileIndex).toBe(1);
  });

  it("wraps to an earlier candidate once it is available again", async () => {
    const { advance, attempted, state } = createHarness({
      candidates: ["a", "b"],
      profileIndex: 1,
    });

    await expect(advance()).resolves.toBe(true);

    expect(attempted).toEqual(["a"]);
    expect(state.profileIndex).toBe(0);
  });

  it("skips unavailable candidates without retrying the current profile", async () => {
    const { advance, attempted, state } = createHarness({
      candidates: ["a", "b", "c"],
      profileIndex: 2,
      available: new Set(["b", "c"]),
    });

    await expect(advance()).resolves.toBe(true);

    expect(attempted).toEqual(["b"]);
    expect(state.profileIndex).toBe(1);
  });

  it("keeps walking when a candidate fails to prepare", async () => {
    const state = { profileIndex: 0 };
    const attempted: string[] = [];

    const advanced = await advanceAuthProfileCandidate({
      candidates: ["a", "b", "c"],
      state,
      isAvailable: () => true,
      tryPrepare: async (candidate) => {
        attempted.push(candidate);
        return candidate !== "b";
      },
    });

    expect(advanced).toBe(true);
    expect(attempted).toEqual(["b", "c"]);
    expect(state.profileIndex).toBe(2);
  });

  it("reports exhaustion when no other candidate is available", async () => {
    const { advance, attempted, state } = createHarness({
      candidates: ["a", "b"],
      profileIndex: 0,
      available: new Set(["a"]),
    });

    await expect(advance()).resolves.toBe(false);

    expect(attempted).toEqual([]);
    expect(state.profileIndex).toBe(2);
  });

  it("does not retry the only candidate", async () => {
    const { advance, attempted, state } = createHarness({
      candidates: ["a"],
      profileIndex: 0,
    });

    await expect(advance()).resolves.toBe(false);

    expect(attempted).toEqual([]);
    expect(state.profileIndex).toBe(1);
  });
});

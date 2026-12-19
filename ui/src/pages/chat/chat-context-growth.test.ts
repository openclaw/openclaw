import { describe, expect, it } from "vitest";
import { indexContextGrowth } from "./chat-context-growth.ts";

const call = (promptTokens: number, ids: string[]) => ({
  role: "assistant",
  content: ids.map((id) => ({ type: "toolCall", id, name: "read", arguments: { path: id } })),
  usage: { contextUsage: { state: "available", promptTokens, totalTokens: promptTokens + 10 } },
});

describe("indexContextGrowth", () => {
  it("leaves out call IDs that separate steps reuse", () => {
    const growth = indexContextGrowth([
      call(1000, ["shared-call"]),
      call(1500, ["unique-call"]),
      call(1700, ["shared-call"]),
      call(11700, []),
    ]);
    expect([...growth]).toEqual([["unique-call", { tokens: 200, shared: false }]]);
  });

  it("leaves out a measured call whose ID a later unmeasured call reuses", () => {
    const growth = indexContextGrowth([
      call(1000, ["shared-call"]),
      call(1500, []),
      { role: "user", content: "Again." },
      call(1600, ["shared-call"]),
    ]);
    expect([...growth]).toEqual([]);
  });

  it("does not measure growth from billing counters without a context snapshot", () => {
    const billed = (input: number, ids: string[]) => ({
      ...call(0, ids),
      usage: { input, output: 10, cacheRead: 0, cacheWrite: 0 },
    });
    expect([...indexContextGrowth([billed(1000, ["read-call"]), billed(1500, [])])]).toEqual([]);
  });
});

it("measures growth across a transcript notice between two replies", () => {
  const growth = indexContextGrowth([
    call(1000, ["read-call"]),
    {
      role: "assistant",
      provider: "openclaw",
      model: "delivery-mirror",
      content: [{ type: "text", text: "Learned: updated a skill." }],
    },
    call(1500, []),
  ]);
  expect([...growth]).toEqual([["read-call", { tokens: 500, shared: false }]]);
});

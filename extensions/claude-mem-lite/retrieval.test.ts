import { expect, it, vi } from "vitest";
import { rank, embed } from "./retrieval.js";
const facts = [
  "Our Atlas database is PostgreSQL.",
  "Our Birch logo is green.",
  "Our Atlas database is SQLite.",
  "Our Atlas database is PostgreSQL.",
  ...Array.from({ length: 8 }, (_, i) => "Other record " + i),
];
const query = "What is the Atlas database?";
it("keeps chronological versions including rollbacks", () => {
  expect(rank(facts, query, [], "timeline").ids).toEqual([0, 2, 3]);
});
it("bounds hybrid and compact contexts", () => {
  expect(rank(facts, query, [], "compact").ids).toEqual([2, 3]);
  expect(rank(facts, query, [], "hybrid").ids).toEqual([0, 2, 3]);
});
it("uses semantic neighbors without a literal overlap", () => {
  const r = rank(
    ["blue", "green", "red"],
    "sea",
    [
      [1, 0],
      [0, 1],
      [-1, 0],
      [1, 0],
    ],
    "compact",
  );
  expect(r.ids).toEqual([0, 1]);
});
it("delegates ambiguous queries and long histories", () => {
  expect(rank(facts, "Birch logo", [], "adaptive").resolve).toBe(false);
  expect(rank(facts, "What about the rest?", [], "adaptive").resolve).toBe(true);
  expect(rank([...facts, facts[2]!], query, [], "adaptive").resolve).toBe(true);
});
it("rejects malformed vectors and disables redirects", async () => {
  const mock = vi
    .fn()
    .mockResolvedValue({ ok: true, json: async () => ({ data: [{ index: 0, embedding: [] }] }) });
  vi.stubGlobal("fetch", mock);
  try {
    await expect(embed(["sample"], new AbortController().signal)).rejects.toThrow("Invalid vector");
    expect(mock).toHaveBeenCalledWith(
      "http://127.0.0.1:18467/v1/embeddings",
      expect.objectContaining({ redirect: "error" }),
    );
  } finally {
    vi.unstubAllGlobals();
  }
});
it("keeps all rollback positions for a short ambiguous timeline", () => {
  expect(rank([facts[0]!, facts[2]!, facts[3]!], query, [], "adaptive")).toEqual({
    ids: [0, 1, 2],
    resolve: true,
  });
});

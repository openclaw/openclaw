import { expect, it } from "vitest";
import { assertMemorySearchContract } from "./memory-provider-contract.js";

it.each([1, 2])("rejects an unadvertised cursor returned only at limit %i", async (limit) => {
  const reference = { providerId: "fixture", id: "orchid" };
  await expect(
    assertMemorySearchContract(
      {
        capabilities: {
          sources: ["memory"],
          pagination: false,
          candidates: [],
          projectFilter: false,
        },
        async search({ maxResults }) {
          return {
            hits: [{ reference, excerpt: "Orchid deployment" }],
            ...(maxResults === limit ? { nextCursor: "more" } : {}),
          };
        },
      },
      { query: "orchid", minScore: 0, expected: [reference] },
    ),
  ).rejects.toThrow("provider returned a cursor without pagination");
});

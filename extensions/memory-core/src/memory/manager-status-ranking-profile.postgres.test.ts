import assert from "node:assert/strict";
import { afterEach, describe, expect, it } from "vitest";
import { closeAllMemorySearchManagers, getMemorySearchManager } from "./index.js";
import { createPostgresIndexFixture } from "./postgres-index.test-support.js";

describe("PostgreSQL memory status rankingProfile contract", () => {
  const fixture = createPostgresIndexFixture(
    "memory_ranking_profile_status",
    "postgres",
    (workspace) => ({
      database: { engine: "postgres" },
      plugins: { enabled: false },
      agents: { entries: { main: { workspace } } },
      memory: {
        search: {
          provider: "none",
          fallback: "none",
          sources: ["memory"],
          query: { minScore: 0, rankingProfile: "lexical-priority" },
        },
      },
    }),
  );

  afterEach(() => fixture.run(() => closeAllMemorySearchManagers()));

  it.skipIf(fixture.unavailable)(
    "reports the configured profile as an applied no-op under PostgreSQL",
    async () =>
      fixture.run(async () => {
        const result = await getMemorySearchManager({
          cfg: fixture.config,
          agentId: "main",
          runInBackgroundContext: fixture.run,
        });
        assert(result.manager, result.error ?? "Expected memory manager");
        await result.manager.sync({ reason: "test", force: true });

        expect(result.manager.status().custom?.rankingProfile).toMatchObject({
          configured: "lexical-priority",
          active: "current",
          applied: false,
          note: expect.stringContaining("profile not applied on the PostgreSQL keyword path"),
          flags: {
            legacyKeywordFallback: false,
            gateVectorScoreCompletion: false,
            rawKeywordScaling: false,
          },
        });
      }),
  );
});

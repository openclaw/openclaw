import { describe, expect, it } from "vitest";
import { createManagerIndexFixture } from "./manager-index.test-support.js";

const memoryIndex = await import("./index.js");

describe("memory status rankingProfile contract", () => {
  const fixture = createManagerIndexFixture(memoryIndex);
  const { createConfig: createCfg, getPersistentManager } = fixture;

  it("reports the resolved active profile under custom.rankingProfile", async () => {
    const manager = await getPersistentManager(createCfg({ provider: "none" }));
    await manager.sync({ reason: "test" });
    const status = manager.status();
    expect(status.custom?.rankingProfile).toMatchObject({
      configured: "current",
      active: "current",
      applied: true,
      flags: {
        legacyKeywordFallback: false,
        gateVectorScoreCompletion: false,
        rawKeywordScaling: false,
      },
    });
    await manager.close();
  });

  it("reports the configured per-agent profile from resolved settings", async () => {
    const manager = await getPersistentManager(createCfg({ provider: "none" }));
    await manager.sync({ reason: "test" });
    // Simulate the resolver output for a per-agent override without widening
    // the fixture's public config surface.
    (
      manager as unknown as { settings: { query: { rankingProfile: string } } }
    ).settings.query.rankingProfile = "lexical-priority";
    const status = manager.status();
    expect(status.custom?.rankingProfile).toMatchObject({
      configured: "lexical-priority",
      active: "lexical-priority",
      applied: true,
      flags: {
        legacyKeywordFallback: true,
        gateVectorScoreCompletion: true,
        rawKeywordScaling: true,
      },
    });
    await manager.close();
  });
});

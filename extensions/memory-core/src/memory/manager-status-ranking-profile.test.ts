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
    const cfg = createCfg({ provider: "none" });
    cfg.agents = {
      ...cfg.agents,
      entries: {
        ...cfg.agents?.entries,
        main: {
          ...cfg.agents?.entries?.main,
          memory: {
            ...cfg.agents?.entries?.main?.memory,
            search: {
              ...cfg.agents?.entries?.main?.memory?.search,
              query: {
                ...cfg.agents?.entries?.main?.memory?.search?.query,
                rankingProfile: "lexical-priority",
              },
            },
          },
        },
      },
    };
    // Resolve through the real per-agent config path rather than mutating
    // manager internals, so schema shape + precedence stay exercised.
    const manager = await getPersistentManager(cfg);
    await manager.sync({ reason: "test" });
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

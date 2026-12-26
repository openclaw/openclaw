import { beforeEach, describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/config.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import {
  captureActivePluginRegistrySnapshot,
  rollbackStagedPluginRegistry,
  stageActivePluginRegistry,
} from "../plugins/runtime.js";
import { resolveMemorySearchConfig, resolveMemorySearchIndexConfig } from "./memory-search.js";
import type { ResolvedMemorySearchConfig } from "./memory-search.js";

function baseConfig(overrides: OpenClawConfig = {}): OpenClawConfig {
  return {
    ...overrides,
    plugins: overrides.plugins ?? { enabled: false },
  };
}

describe("memory search rankingProfile resolution", () => {
  beforeEach(({ onTestFinished }) => {
    const previous = captureActivePluginRegistrySnapshot();
    onTestFinished(() => {
      rollbackStagedPluginRegistry(previous);
    });
    stageActivePluginRegistry(createEmptyPluginRegistry(), null, "default");
  });

  it("defaults to current when the key is omitted", () => {
    const resolved = resolveMemorySearchConfig(baseConfig(), "main");
    expect(resolved?.query.rankingProfile).toBe("current");
  });

  it("resolves the shared memory.search.query scope", () => {
    const resolved = resolveMemorySearchConfig(
      baseConfig({ memory: { search: { query: { rankingProfile: "lexical-priority" } } } }),
      "main",
    );
    expect(resolved?.query.rankingProfile).toBe("lexical-priority");
  });

  it("prefers the per-agent entry scope over the shared scope", () => {
    const resolved = resolveMemorySearchConfig(
      baseConfig({
        memory: { search: { query: { rankingProfile: "lexical-priority" } } },
        agents: {
          entries: {
            main: { memory: { search: { query: { rankingProfile: "current" } } } },
          },
        },
      }),
      "main",
    );
    expect(resolved?.query.rankingProfile).toBe("current");
  });

  it("resolves the per-agent scope for --agent main through the index config too", () => {
    const cfg = baseConfig({
      memory: { search: { query: { rankingProfile: "current" } } },
      agents: {
        entries: {
          main: { memory: { search: { query: { rankingProfile: "lexical-priority" } } } },
        },
      },
    });
    expect(resolveMemorySearchConfig(cfg, "main")?.query.rankingProfile).toBe("lexical-priority");
    expect(resolveMemorySearchIndexConfig(cfg, "main")?.query.rankingProfile).toBe(
      "lexical-priority",
    );
  });

  it("keeps derived flags out of the resolved config shape", () => {
    const resolved = resolveMemorySearchConfig(
      baseConfig({ memory: { search: { query: { rankingProfile: "lexical-priority" } } } }),
      "main",
    );
    expect(resolved?.query).not.toHaveProperty("legacyKeywordFallback");
    expect(resolved?.query).not.toHaveProperty("gateVectorScoreCompletion");
    expect(resolved?.query).not.toHaveProperty("rawKeywordScaling");
    expect(resolved?.query).not.toHaveProperty("rankingFlags");
  });

  it("keeps the published query shape assignable without rankingProfile", () => {
    // Regression guard: `rankingProfile` is additive on the published shape, so
    // a consumer value built against the pre-profile fields still type-checks.
    const legacyQuery: ResolvedMemorySearchConfig["query"] = {
      maxResults: 6,
      minScore: 0.35,
      hybrid: {
        enabled: true,
        vectorWeight: 0.7,
        textWeight: 0.3,
        candidateMultiplier: 4,
        mmr: { enabled: true, lambda: 0.7 },
        temporalDecay: { enabled: true, halfLifeDays: 30 },
      },
    };
    expect(legacyQuery.rankingProfile).toBeUndefined();
  });
});

import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { useAgentDatabaseDirectories } from "../../../state/openclaw-agent-db-lifecycle.test-support.js";
import { preserveImplicitOpenAIMemorySearch } from "./implicit-openai-memory-search.js";

const EARLIER = { lastTouchedVersion: "2026.12.21" };
const OPENAI_KEY = { OPENAI_API_KEY: "sk-test" };

describe("preserveImplicitOpenAIMemorySearch", () => {
  const tempDirs = useAgentDatabaseDirectories();

  function run(cfg: OpenClawConfig, credentials: Record<string, string> = {}) {
    const env = { OPENCLAW_STATE_DIR: tempDirs.make("openclaw-implicit-memory-"), ...credentials };
    return preserveImplicitOpenAIMemorySearch(cfg, { env });
  }

  it.each<[string, OpenClawConfig, Record<string, string>]>([
    ["an OpenAI key", { meta: EARLIER }, OPENAI_KEY],
    ["an unstamped config with an OpenAI key", {}, OPENAI_KEY],
    [
      "a memory search key",
      { meta: EARLIER, memory: { search: { remote: { apiKey: "sk-memory" } } } },
      {},
    ],
  ])("writes the provider earlier releases used with %s", async (_name, cfg, credentials) => {
    const result = await run(cfg, credentials);
    expect(result.config.memory?.search?.provider).toBe("openai");
    expect(result.changes).toHaveLength(1);
  });

  it.each<[string, OpenClawConfig, Record<string, string>]>([
    ["no OpenAI key", { meta: EARLIER }, {}],
    ["a config from this release", { meta: { lastTouchedVersion: "2026.12.22" } }, OPENAI_KEY],
    ["a chosen provider", { meta: EARLIER, memory: { search: { provider: "none" } } }, OPENAI_KEY],
    [
      "memory search turned off",
      { meta: EARLIER, memory: { search: { enabled: false } } },
      OPENAI_KEY,
    ],
  ])("leaves the config alone with %s", async (_name, cfg, credentials) => {
    const result = await run(cfg, credentials);
    expect(result.config).toBe(cfg);
    expect(result.changes).toEqual([]);
  });
});

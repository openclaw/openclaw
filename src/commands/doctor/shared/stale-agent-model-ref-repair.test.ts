import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../../test/helpers/temp-dir.js";
import { DEFAULT_MODEL, DEFAULT_PROVIDER } from "../../../agents/defaults.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { maybeRepairOpenAICodexAuthConfig } from "../../doctor-auth-flat-profiles.js";
import { repairStaleAgentModelRefs } from "./stale-agent-model-ref-repair.js";

describe("repairStaleAgentModelRefs catalog reading", () => {
  const tempDirs = useAutoCleanupTempDirTracker(afterEach);

  it("preserves deferred Gemini primary, fallback and model-map references byte-for-byte", () => {
    const cfg: OpenClawConfig = {
      models: {
        mode: "replace",
        providers: {
          google: {
            baseUrl: "https://fixture.invalid",
            models: [
              {
                id: "kept",
                name: "Kept",
                reasoning: false,
                input: ["text"],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                contextWindow: 1000,
                maxTokens: 100,
              },
            ],
          },
        },
      },
      auth: {
        profiles: { "gemini:retained": { provider: "gemini", mode: "oauth" } },
        order: { gemini: ["gemini:retained"] },
      },
      agents: {
        defaults: {
          model: {
            primary: "gemini/gemini-4-hydrogen@gemini:retained",
            fallbacks: ["gemini/gemini-3.5-flash-lite"],
          },
          models: { "gemini/gemini-4-neon": { alias: "pilot-neon", params: { temperature: 0.4 } } },
        },
      },
      plugins: { entries: { gemini: { enabled: true } } },
    };
    const migrated = maybeRepairOpenAICodexAuthConfig(cfg, { profileIdMap: new Map() });
    expect(migrated.config).toEqual(cfg);
    const result = repairStaleAgentModelRefs(migrated.config, {
      env: { OPENCLAW_STATE_DIR: tempDirs.make("openclaw-doctor-deferred-gemini-") },
    });
    expect(result.config).toEqual(cfg);
    expect(result.changes).toEqual([]);
  });

  it("carries foreign and dangling Gemini order entries to Google without deferring migration", () => {
    const cfg: OpenClawConfig = {
      auth: {
        profiles: {
          "gemini:pilot": { provider: "gemini", mode: "oauth" },
          "google:other": { provider: "google", mode: "oauth" },
        },
        order: { gemini: ["gemini:pilot", "google:other", "foreign:missing"] },
      },
      agents: {
        defaults: {
          model: {
            primary: "gemini/gemini-4-hydrogen",
            fallbacks: ["gemini/gemini-3.5-flash-lite"],
          },
          models: { "gemini/gemini-4-neon": {} },
        },
      },
      plugins: { entries: { gemini: { enabled: true } } },
    };
    const profileIdMap = new Map([["gemini:pilot", "google:pilot"]]);
    const result = maybeRepairOpenAICodexAuthConfig(cfg, { profileIdMap });
    expect(result.config.auth?.order).toEqual({
      google: ["google:pilot", "google:other", "foreign:missing"],
    });
    expect(result.config.agents?.defaults).toEqual({
      model: { primary: "google/gemini-4-hydrogen", fallbacks: ["google/gemini-3.5-flash-lite"] },
      models: { "google/gemini-4-neon": {} },
    });
    expect(result.config.plugins?.entries).not.toHaveProperty("gemini");
    expect(result.changes.join(" ")).toContain("0 profiles deferred, 0 config model refs deferred");
    expect(maybeRepairOpenAICodexAuthConfig(result.config, { profileIdMap }).changes).toEqual([]);
  });

  it.each([true, false])(
    "respects CLI runtime availability in replace mode (enabled=%s)",
    (enabled) => {
      const cli = { agentRuntime: { id: "claude-cli" } };
      const result = repairStaleAgentModelRefs(
        {
          models: {
            mode: "replace",
            providers: {
              custom: { baseUrl: "http://127.0.0.1:9/v1", models: [{ id: "kept", name: "Kept" }] },
            },
          },
          plugins: { entries: { anthropic: { enabled } } },
          agents: {
            defaults: {
              model: {
                primary: "custom/kept",
                fallbacks: [
                  "anthropic/claude-sonnet-5-5",
                  "anthropic/claude-sonnet-5-5@work",
                  "anthropic/worker-only",
                  "deleted/model",
                ],
              },
              models: {
                "custom/kept": {},
                "anthropic/claude-sonnet-5-5": cli,
                "anthropic/api": {},
              },
            },
            entries: {
              worker: {
                model: {
                  primary: "anthropic/claude-haiku-4-5",
                  fallbacks: [
                    "anthropic/claude-sonnet-5-5",
                    "anthropic/claude-sonnet-5-5@work",
                    "anthropic/worker-only",
                    "deleted/model",
                  ],
                },
                models: { "anthropic/*": cli, "anthropic/claude-haiku-4-5": cli },
              },
            },
          },
        },
        { env: { OPENCLAW_STATE_DIR: tempDirs.make("openclaw-doctor-cli-pins-") } },
      );

      expect(result.warnings).toEqual([]);
      expect(result.config.agents?.defaults?.model).toEqual({
        primary: "custom/kept",
        fallbacks: enabled
          ? ["anthropic/claude-sonnet-5-5", "anthropic/claude-sonnet-5-5@work"]
          : [],
      });
      expect(result.config.agents?.defaults?.models).toEqual({
        "custom/kept": {},
        ...(enabled ? { "anthropic/claude-sonnet-5-5": cli } : {}),
      });
      expect(result.config.agents?.entries?.worker?.model).toEqual({
        ...(enabled ? { primary: "anthropic/claude-haiku-4-5" } : {}),
        fallbacks: enabled
          ? [
              "anthropic/claude-sonnet-5-5",
              "anthropic/claude-sonnet-5-5@work",
              "anthropic/worker-only",
            ]
          : [],
      });
      expect(result.config.agents?.entries?.worker?.models).toEqual(
        enabled ? { "anthropic/*": cli, "anthropic/claude-haiku-4-5": cli } : { "custom/kept": {} },
      );
    },
  );

  it.each(["enabled", "disabled", "not allowed"] as const)(
    "keeps an agent runtime's own models pinned to it only while its plugin can load (%s)",
    (scenario) => {
      const enabled = scenario === "enabled";
      const pinned = { agentRuntime: { id: "acp-opencode" } };
      const result = repairStaleAgentModelRefs(
        {
          plugins: {
            ...(scenario === "not allowed" ? { allow: ["openai"] } : {}),
            entries: { acpx: { enabled: scenario !== "disabled" } },
          },
          agents: {
            defaults: {
              model: {
                primary: "openai/gpt-5.5",
                fallbacks: ["acp-opencode/fixture-model", "absent/model", "deleted/model"],
              },
              models: {
                "openai/gpt-5.5": {},
                "acp-opencode/fixture-model": pinned,
                "absent/model": { agentRuntime: { id: "absent" } },
                "deleted/model": { agentRuntime: { id: "agentsapi" } },
              },
            },
          },
        },
        { env: { OPENCLAW_STATE_DIR: tempDirs.make("openclaw-doctor-harness-pins-") } },
      );

      expect(result.config.agents?.defaults?.model).toEqual({
        primary: "openai/gpt-5.5",
        fallbacks: enabled ? ["acp-opencode/fixture-model"] : [],
      });
      expect(result.config.agents?.defaults?.models).toEqual({
        "openai/gpt-5.5": {},
        ...(enabled ? { "acp-opencode/fixture-model": pinned } : {}),
      });
    },
  );

  it("repairs stale refs while preserving providers and comments in the agent catalog", () => {
    const stateDir = tempDirs.make("openclaw-doctor-model-catalog-");
    const agentDir = path.join(stateDir, "agents", "main", "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    const modelsPath = path.join(agentDir, "models.json");
    const catalog = `{
  // This catalog is author-owned.
  "providers": {
    "agent-local": {
      "baseUrl": "http://127.0.0.1:9/v1",
      "api": "openai-completions",
      "models": [{ "id": "kept", "name": "Kept" }],
    },
  },
}
`;
    fs.writeFileSync(modelsPath, catalog);

    const result = repairStaleAgentModelRefs(
      {
        agents: {
          defaults: {
            model: {
              primary: "deleted/primary",
              fallbacks: ["agent-local/kept", "deleted/fallback"],
            },
          },
          entries: { main: {} },
        },
      },
      { env: { OPENCLAW_STATE_DIR: stateDir } },
    );

    expect(result.warnings).toEqual([]);
    expect(result.config.agents?.defaults?.model).toEqual({
      primary: `${DEFAULT_PROVIDER}/${DEFAULT_MODEL}`,
      fallbacks: ["agent-local/kept"],
    });
    expect(fs.readFileSync(modelsPath, "utf8")).toBe(catalog);
  });
});

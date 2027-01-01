import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../../test/helpers/temp-dir.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { resolvePluginMetadataSnapshot } from "../../../plugins/plugin-metadata-snapshot.js";
import { repairStaleAgentModelRefs } from "./stale-agent-model-ref-repair.js";

describe("repairStaleAgentModelRefs catalog reading", () => {
  const tempDirs = useAutoCleanupTempDirTracker(afterEach);

  it.each([true, false])(
    "respects CLI and ACP runtime availability in replace mode (enabled=%s)",
    (enabled) => {
      const cliRefs = ["anthropic/claude-sonnet-5-5", "anthropic/claude-sonnet-5-5@work"];
      const cli = { agentRuntime: { id: "claude-cli" } };
      const env = { OPENCLAW_STATE_DIR: tempDirs.make("openclaw-doctor-cli-pins-") };
      const config: OpenClawConfig = {
        models: {
          mode: "replace",
          providers: {
            custom: { baseUrl: "http://127.0.0.1:9/v1", models: [] },
          },
        },
        plugins: { entries: { anthropic: { enabled }, acpx: { enabled } } },
        agents: {
          defaults: {
            model: {
              primary: "custom/kept",
              fallbacks: [
                ...cliRefs,
                "anthropic/worker-only",
                "acp-antigravity/gemini-pro",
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
                fallbacks: [...cliRefs, "anthropic/worker-only", "deleted/model"],
              },
              models: { "anthropic/*": cli, "anthropic/claude-haiku-4-5": cli },
            },
          },
        },
      };
      const snapshot = resolvePluginMetadataSnapshot({ config, env });
      const withoutApi = (owners: ReadonlyMap<string, readonly string[]>) =>
        new Map([...owners].filter(([provider]) => provider !== "anthropic"));
      const result = repairStaleAgentModelRefs(config, {
        env,
        pluginMetadataSnapshot: {
          ...snapshot,
          owners: {
            ...snapshot.owners,
            providers: withoutApi(snapshot.owners.providers),
            modelCatalogProviders: withoutApi(snapshot.owners.modelCatalogProviders),
            setupProviders: withoutApi(snapshot.owners.setupProviders),
          },
        },
      });

      expect(result.warnings).toEqual([]);
      expect(result.config.agents?.defaults?.model).toEqual({
        primary: "custom/kept",
        fallbacks: enabled ? [...cliRefs, "acp-antigravity/gemini-pro"] : [],
      });
      expect(result.config.agents?.defaults?.models).toEqual({
        "custom/kept": {},
        ...(enabled ? { "anthropic/claude-sonnet-5-5": cli } : {}),
      });
      expect(result.config.agents?.entries?.worker?.model).toEqual({
        ...(enabled ? { primary: "anthropic/claude-haiku-4-5" } : {}),
        fallbacks: enabled ? [...cliRefs, "anthropic/worker-only"] : [],
      });
      expect(result.config.agents?.entries?.worker?.models).toEqual(
        enabled ? { "anthropic/*": cli, "anthropic/claude-haiku-4-5": cli } : { "custom/kept": {} },
      );
    },
  );

  it.each(["enabled", "disabled", "not allowed"] as const)(
    "keeps saved models in replace mode only while their provider plugin can load (%s)",
    (scenario) => {
      const ref = "openai/gpt-6.1-sol";
      const model = () => ({ primary: ref, fallbacks: ["ollama/llama3", "deleted/model"] });
      const kept = { primary: ref, fallbacks: ["ollama/llama3"] };
      const options = {
        env: { OPENCLAW_STATE_DIR: tempDirs.make("openclaw-doctor-replace-mode-") },
      };
      const first = repairStaleAgentModelRefs(
        {
          models: {
            mode: "replace",
            providers: { ollama: { baseUrl: "http://127.0.0.1:11434", models: [] } },
          },
          plugins: {
            ...(scenario === "not allowed" ? { allow: ["ollama"] } : {}),
            entries: { openai: { enabled: scenario !== "disabled" } },
          },
          agents: {
            defaults: { model: model() },
            entries: { main: {}, worker: { model: model() } },
          },
        },
        options,
      );

      expect(first.config.agents?.defaults?.model).toEqual(
        scenario === "enabled" ? kept : { primary: "ollama/llama3" },
      );
      expect(first.config.agents?.entries?.worker?.model).toEqual(
        scenario === "enabled" ? kept : undefined,
      );
      expect(repairStaleAgentModelRefs(first.config, options).changes).toEqual([]);
    },
  );

  it("keeps saved models but runs a requested replacement when a plugin path is missing", () => {
    const stateDir = tempDirs.make("openclaw-doctor-replace-discovery-");
    const from = "openai/gpt-6.1-sol";
    const to = "openai/gpt-specific-fixture";
    const fallbacks = ["missing-plugin/model", "custom/kept"];
    const config = {
      models: {
        mode: "replace",
        providers: { custom: { baseUrl: "http://127.0.0.1:9/v1", models: [] } },
      },
      plugins: { load: { paths: [path.join(stateDir, "missing-plugin")] } },
      agents: { defaults: { model: { primary: from, fallbacks } }, entries: { main: {} } },
    };
    const env = { OPENCLAW_STATE_DIR: stateDir };

    const kept = repairStaleAgentModelRefs(config, { env });
    expect(kept.config).toEqual(config);
    expect(kept.warnings).toEqual([expect.stringContaining("plugin discovery is incomplete")]);

    const replaced = repairStaleAgentModelRefs(config, {
      env,
      modelReplacements: [{ from, to, accessProgram: "daybreak_blue" }],
    });
    expect(replaced.config.agents?.defaults?.model).toEqual({ primary: to, fallbacks });
  });

  it("prefers a configured provider over a plugin-only fallback as the new primary", () => {
    const result = repairStaleAgentModelRefs(
      {
        models: {
          mode: "replace",
          providers: { custom: { baseUrl: "http://127.0.0.1:9/v1", models: [] } },
        },
        plugins: { entries: { openai: { enabled: true } } },
        agents: {
          defaults: {
            model: { primary: "deleted/main", fallbacks: ["openai/gpt-6.1-sol", "custom/kept"] },
          },
          entries: { main: {} },
        },
      },
      { env: { OPENCLAW_STATE_DIR: tempDirs.make("openclaw-doctor-replace-primary-") } },
    );

    expect(result.config.agents?.defaults?.model).toEqual({
      primary: "custom/kept",
      fallbacks: ["openai/gpt-6.1-sol"],
    });
  });

  it.each(["enabled", "auto", "default", "AUTO", "disabled", "not allowed"] as const)(
    "keeps an agent runtime's own models only while its plugin can load (%s)",
    (scenario) => {
      const enabled = scenario !== "disabled" && scenario !== "not allowed";
      const id = scenario === "default" || scenario === "AUTO" ? scenario : "acp-antigravity";
      const ref = "acp-antigravity/gemini-pro";
      const pinned = scenario === "auto" ? {} : { agentRuntime: { id } };
      const result = repairStaleAgentModelRefs(
        {
          plugins: {
            ...(scenario === "not allowed" ? { allow: ["openai"] } : {}),
            entries: { acpx: { enabled: scenario !== "disabled" } },
          },
          agents: {
            defaults: {
              model: { primary: "openai/gpt-5.5", fallbacks: [ref, "deleted/model"] },
              models: {
                "openai/gpt-5.5": {},
                [ref]: pinned,
                "deleted/model": { agentRuntime: { id: "agentsapi" } },
              },
            },
          },
        },
        { env: { OPENCLAW_STATE_DIR: tempDirs.make("openclaw-doctor-harness-pins-") } },
      );

      expect(result.config.agents?.defaults?.model).toEqual({
        primary: "openai/gpt-5.5",
        fallbacks: enabled ? [ref] : [],
      });
      expect(result.config.agents?.defaults?.models).toEqual({
        "openai/gpt-5.5": {},
        ...(enabled ? { [ref]: pinned } : {}),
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
      primary: "agent-local/kept",
    });
    expect(fs.readFileSync(modelsPath, "utf8")).toBe(catalog);
  });
});

import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { renderSolidColorPngBase64 } from "../../test/helpers/live-image-probe.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { resolveAgentDir } from "../agents/agent-scope.js";
import { acquireAgentRunPreparedModelRuntime } from "../agents/prepared-model-runtime.js";
import { resetPreparedModelRuntimeSnapshotsForTest } from "../agents/prepared-model-runtime.test-support.js";
import { createDecisionTool } from "../agents/tools/decision-tool.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createImageProcessor } from "../media/image-processor.js";
import {
  clearPluginRegistryLoadCache,
  loadAndActivateRootPluginRegistry,
} from "../plugins/loader.js";
import { getPluginInstance } from "../plugins/plugin-instance-scope.js";
import { resetPluginRuntimeStateForTest } from "../plugins/runtime.js";
import { withEnvAsync } from "../test-utils/env.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import type { DecisionOutcome, DecisionOutcomeV2 } from "./host-outcomes.js";
import { prepareDecisionProviderReload } from "./provider-reload.js";
import type { DecisionBatchResultV2, DecisionBatchV2 } from "./types-v2.js";
import type { DecisionBatch } from "./types.js";

function logUsage(scenario: string, model: string, usage: DecisionBatchResultV2["usage"]) {
  const { inputTokens, outputTokens } = usage ?? {};
  console.log(JSON.stringify({ scenario, model, inputTokens, outputTokens }));
}

const routes = [
  {
    plugin: "openai",
    model: "gpt-6-luna",
    keyEnv: "OPENAI_API_KEY",
    providers: { openai: { baseUrl: "https://api.openai.com/v1", models: [] } },
    env: { OPENAI_BASE_URL: undefined },
  },
  ...["gemini-decision-1", "gemini-decision-2"].map((model) => ({
    plugin: "google",
    model,
    keyEnv: "GEMINI_API_KEY",
    providers: undefined,
    env: { GOOGLE_API_KEY: undefined },
  })),
].filter(
  (route) => process.env.OPENCLAW_LIVE_TEST === "1" && Boolean(process.env[route.keyEnv]?.trim()),
);
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

describe.skipIf(routes.length === 0)("registered Decision live flow", () => {
  it.each(routes)(
    "evaluates text and supported inline media through $plugin/$model decision_evaluate",
    async ({ plugin, model: modelId, providers, env: routeEnv }) => {
      const state = await createOpenClawTestState({ applyEnv: false });
      const workspaceDir = tempDirs.make("openclaw-decisions-live-");
      const config: OpenClawConfig = {
        agents: {
          defaults: { workspace: workspaceDir, decisionModel: `${plugin}/${modelId}` },
          entries: { main: {} },
        },
        ...(providers ? { models: { providers } } : {}),
        plugins: { allow: [plugin], slots: { memory: "none" } },
      };
      const env = {
        ...state.envVars,
        ...routeEnv,
        CODEX_HOME: path.join(state.root, "empty-codex"),
        OPENCLAW_DISABLE_BUNDLED_PLUGINS: undefined,
        OPENCLAW_BUNDLED_PLUGINS_DIR: path.resolve("extensions"),
        HTTP_PROXY: undefined,
        HTTPS_PROXY: undefined,
        ALL_PROXY: undefined,
        http_proxy: undefined,
        https_proxy: undefined,
        all_proxy: undefined,
      };
      try {
        await withEnvAsync(env, async () => {
          setRuntimeConfigSnapshot(config);
          const registry = await loadAndActivateRootPluginRegistry({
            config,
            workspaceDir,
            onlyPluginIds: [plugin],
            pluginSdkResolution: "src",
            preferBuiltPluginArtifacts: false,
            cache: false,
            env: {
              ...process.env,
              ...env,
            },
          });
          try {
            await using prepared = await acquireAgentRunPreparedModelRuntime(
              {
                config,
                agentId: "main",
                agentDir: resolveAgentDir(config, "main"),
                workspaceDir,
                loadRuntimePlugins: true,
                runtimePluginSelections: [{ provider: plugin, modelId, agentId: "main" }],
              },
              { catalogMode: "static" },
            );
            expect(
              prepared.snapshot.modelCatalog.entries.some(
                (row) => row.provider === plugin && row.id === modelId,
              ),
            ).toBe(true);
            expect(
              registry.decisionProviders.some((entry) => entry.host.provider.id === plugin),
            ).toBe(true);
            const tool = createDecisionTool("main", { config });
            if (!tool) {
              throw new Error("Configured decision_evaluate tool was not created");
            }
            const cases = [
              {
                message:
                  "Checkout is down for every customer. No payments can complete. Incident response is needed immediately.",
                route: "technical",
                incident: true,
              },
              {
                message:
                  "Please email me a copy of last month's invoice. Everything is working normally and this can wait until next week.",
                route: "billing",
                incident: false,
              },
            ];
            for (const scenario of cases) {
              const batch: DecisionBatch = {
                state: { message: scenario.message },
                questions: {
                  incident: {
                    type: "boolean",
                    instructions: "Does this need incident response?",
                    criteria: {
                      true: { includes: ["Widespread outage"] },
                      false: "Routine request",
                    },
                  },
                  route: {
                    type: "choice",
                    instructions: "Which team should handle this?",
                    criteria: {
                      technical: "Service failures and outages",
                      billing: ["Invoices", "Refunds"],
                    },
                  },
                  urgency: {
                    type: "score",
                    instructions: "Rate operational impact.",
                    criteria: ["No disruption", "One workflow blocked", "Widespread outage"],
                  },
                },
              };
              const reply = await tool.execute("live-decision", batch);
              const outcome = reply.details as DecisionOutcome;
              if (outcome.status !== "ok") {
                throw new Error("Decision unavailable: " + outcome.reason);
              }
              const { answers, usage, model } = outcome.result;
              expect(model).toBe(modelId);
              expect(outcome.provenance.providerId).toBe(plugin);
              expect(answers.route).toMatchObject({ type: "choice", choice: scenario.route });
              const incident = answers.incident;
              const urgency = answers.urgency;
              if (incident?.type !== "boolean" || urgency?.type !== "score") {
                throw new Error("Decision result is missing its Boolean or Score answer");
              }
              expect(incident.probabilityTrue > 0.5).toBe(scenario.incident);
              expect(urgency.score > 1).toBe(scenario.incident);
              expect(urgency.probabilities).toHaveLength(3);
              expect(usage?.inputTokens).toBeGreaterThan(0);
              expect(usage?.outputTokens).toBe(0);
              logUsage(scenario.route, model, usage);
            }
            const png = Buffer.from(renderSolidColorPngBase64({ r: 255, g: 0, b: 0 }), "base64");
            for (const format of ["png", "jpeg", "webp"] as const) {
              const image = await createImageProcessor().encode(png, { format });
              const batch: DecisionBatchV2 = {
                state: {
                  type: "image",
                  dataUri: `data:${image.mimeType};base64,${image.data.toString("base64")}`,
                  text: "Inspect the image.",
                },
                questions: {
                  red: {
                    type: "boolean",
                    instructions: "Does red cover more than half of the image?",
                    criteria: {
                      true: "More than 50% of the image area is red.",
                      false: "50% or less of the image area is red.",
                    },
                  },
                  color: {
                    type: "choice",
                    instructions: "Choose the dominant color.",
                    criteria: { red: "Red", blue: "Blue", green: "Green" },
                  },
                  intensity: {
                    type: "score",
                    instructions: "Rate how much of the image is red.",
                    criteria: ["None", "About half", "Nearly all"],
                  },
                },
              };
              const reply = await tool.execute("live-decision-image", {
                contractVersion: 2,
                ...batch,
              });
              const outcome = reply.details as DecisionOutcomeV2;
              if (outcome.status !== "ok") {
                throw new Error("Image Decision unavailable: " + outcome.reason);
              }
              const { answers, usage, model } = outcome.result;
              expect(outcome.provenance.providerId).toBe(plugin);
              expect(model).toBe(modelId);
              const { red, intensity, color } = answers;
              const imageDetails = JSON.stringify({
                format,
                probabilityTrue: red?.type === "boolean" ? red.probabilityTrue : undefined,
                score: intensity?.type === "score" ? intensity.score : undefined,
                redChoiceProbability:
                  color?.type === "choice" ? color.probabilities?.red : undefined,
              });
              expect(answers.color, imageDetails).toMatchObject({ type: "choice", choice: "red" });
              if (red?.type !== "boolean" || intensity?.type !== "score") {
                throw new Error("Image Decision is missing its Boolean or Score answer");
              }
              expect(red.probabilityTrue, imageDetails).toBeGreaterThan(0.5);
              expect(intensity.score, imageDetails).toBeGreaterThan(1);
              expect(usage?.inputTokens).toBeGreaterThan(0);
              expect(usage?.outputTokens).toBe(0);
              logUsage(image.mimeType, model, usage);
            }
            if (modelId === "gemini-decision-2") {
              for (const [type, mime, fixture, instructions, expected, other] of [
                [
                  "audio",
                  "audio/mpeg",
                  "batch-transcription.mp3",
                  "What is audible in the recording?",
                  "Speech",
                  "Doorbell",
                ],
                [
                  "video",
                  "video/mp4",
                  "red-h264.mp4",
                  "What is the dominant color in the video?",
                  "Red",
                  "Blue",
                ],
                [
                  "document",
                  "application/pdf",
                  "warehouse-color.pdf",
                  "What warehouse color is printed in the document?",
                  "Indigo",
                  "Orange",
                ],
              ] as const) {
                const data = await readFile(
                  new URL(`../../test/fixtures/media/${fixture}`, import.meta.url),
                  "base64",
                );
                const reply = await tool.execute("live-decision-" + type, {
                  contractVersion: 2,
                  state: { type, dataUri: `data:${mime};base64,${data}` },
                  questions: {
                    match: {
                      type: "choice",
                      instructions,
                      criteria: { [expected]: expected, [other]: other },
                    },
                  },
                });
                const outcome = reply.details as DecisionOutcomeV2;
                if (outcome.status !== "ok") {
                  throw new Error(`${mime} Decision unavailable: ${outcome.reason}`);
                }
                const { answers, usage, model } = outcome.result;
                expect(model).toBe(modelId);
                expect(answers.match).toMatchObject({ type: "choice", choice: expected });
                expect(outcome.provenance.providerId).toBe(plugin);
                expect(usage?.inputTokens).toBeGreaterThan(0);
                expect(usage?.outputTokens).toBe(0);
                logUsage(mime, model, usage);
              }
            }
          } finally {
            await resetPreparedModelRuntimeSnapshotsForTest();
            prepareDecisionProviderReload(registry, new Set([plugin]));
            for (const record of registry.plugins) {
              await getPluginInstance(record)?.dispose();
            }
          }
        });
      } finally {
        clearRuntimeConfigSnapshot();
        resetPluginRuntimeStateForTest();
        clearPluginRegistryLoadCache();
        await state.cleanup();
      }
    },
    180_000,
  );
});

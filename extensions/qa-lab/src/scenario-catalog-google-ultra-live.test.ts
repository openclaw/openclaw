import { describe, expect, it } from "vitest";
import { readQaScenarioById, readQaScenarioExecutionConfig } from "./scenario-catalog.js";
import { runLoadedScenarioFlow } from "./scenario-flow-runner.test-support.js";
import { selectQaFlowSuiteScenarios } from "./suite-planning.js";

const scenarioId = "google-ai-ultra-oauth-live";
const primaryModel = "google/gemini-3.5-flash-lite";

describe("QA Google AI Ultra live scenario catalog", () => {
  it("admits only the exact live model on the QA channel", () => {
    const scenario = readQaScenarioById(scenarioId);
    const live = { scenarios: [scenario], providerMode: "live-frontier" as const, primaryModel };
    expect(readQaScenarioExecutionConfig(scenarioId)).toMatchObject({
      requiredProviderMode: "live-frontier",
      requiredProvider: "google",
      requiredModel: "gemini-3.5-flash-lite",
      requiredChannelDriver: "qa-channel",
    });
    expect(selectQaFlowSuiteScenarios(live)).toEqual([scenario]);
    expect(selectQaFlowSuiteScenarios({ ...live, providerMode: "mock-openai" })).toEqual([]);
    expect(selectQaFlowSuiteScenarios({ ...live, primaryModel: "google/another-model" })).toEqual(
      [],
    );
    expect(selectQaFlowSuiteScenarios({ ...live, channelDriver: "crabline" })).toEqual([]);
  });

  it("records fixed evidence only after both worker phases pass", async () => {
    const env = { providerMode: "live-frontier", primaryModel };
    await expect(
      runLoadedScenarioFlow(scenarioId, {
        api: { env, proveGoogleUltraOAuthTurn: async () => ({ forcedRefreshPersisted: true }) },
      }),
    ).rejects.toThrow("did not prove both forced refresh and a plan-only Gemini text turn");
    await expect(
      runLoadedScenarioFlow(scenarioId, {
        api: {
          env,
          proveGoogleUltraOAuthTurn: async () => ({
            forcedRefreshPersisted: true,
            strictSameProfileTextTurn: true,
          }),
        },
      }),
    ).resolves.toMatchObject({
      status: "pass",
      steps: [
        {
          details:
            "Google AI Ultra device-bound OAuth refresh and plan-only Gemini text turn passed",
        },
      ],
    });
  });
});

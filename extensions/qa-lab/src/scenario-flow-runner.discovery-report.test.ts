import { describe, expect, it } from "vitest";
import { createQaBusState } from "./bus-state.js";
import * as discoveryEvaluation from "./discovery-eval.js";
import { createQaChannelTransport } from "./qa-channel-transport.js";
import { runLoadedScenarioFlow } from "./scenario-flow-runner.test-support.js";
import { runQaSuiteScenarioSteps } from "./suite-runtime-flow.js";

const report = [
  "Worked: inspected repo/qa/scenarios/index.yaml, repo/extensions/qa-lab/src/suite.ts, and repo/contributing/help/testing.md.",
  "Failed: none.",
  "Blocked: none.",
  "Follow-up: exercise report edits and delivery recovery.",
].join("\n");
const replacement = `${report}\nWorked: replacement report.`;
const scopeLeak = `${replacement}\nFinal QA tally update: all mandatory scenarios.`;

type PublishedReport = { text: string; deleted?: boolean };

async function runDiscoveryReportFlow(messages: PublishedReport[]) {
  const state = createQaBusState();
  const transport = createQaChannelTransport(state);
  const env = { providerMode: "live-frontier" };
  let promptCompleted = false;
  const result = await runLoadedScenarioFlow("source-docs-discovery-report", {
    state,
    api: {
      ...discoveryEvaluation,
      env,
      transport,
      reset: () => transport.reset(),
      waitForCondition: transport.waitForCondition,
      runScenario: runQaSuiteScenarioSteps,
      liveTurnTimeoutMs: () => 100,
      runAgentPrompt: async (
        boundEnv: typeof env,
        params: { sessionKey: string; message: string },
      ) => {
        expect(boundEnv).toBe(env);
        expect(params.sessionKey).toBe("agent:qa:discovery");
        expect(params.message).toContain("repo/qa/scenarios/index.yaml");
        for (const message of messages) {
          const published = state.addOutboundMessage({
            accountId: transport.accountId,
            to: "dm:qa-operator",
            text: message.text,
          });
          if (message.deleted) {
            state.deleteMessage({ accountId: transport.accountId, messageId: published.id });
          }
        }
        promptCompleted = true;
        return {
          started: { runId: "discovery-prompt-test-double", status: "accepted" },
          waited: { status: "ok" },
        };
      },
    },
  });
  expect(promptCompleted).toBe(true);
  return { result, messages: state.getSnapshot().messages };
}

describe("discovery report retention with a prompt test double", () => {
  it("rejects a deleted report even when an unrelated final message remains", async () => {
    const { result, messages } = await runDiscoveryReportFlow([
      { text: report, deleted: true },
      { text: "done" },
    ]);
    expect(messages).toMatchObject([
      { direction: "outbound", text: report, deleted: true },
      { direction: "outbound", text: "done" },
    ]);
    expect(messages[1]?.deleted).not.toBe(true);
    expect(result).toMatchObject({
      status: "fail",
      steps: [{ status: "fail", details: expect.stringContaining("timed out after 100ms") }],
    });
  });

  it.each<[string, PublishedReport[], string]>([
    [
      "a retained replacement after a deleted preview",
      [{ text: report, deleted: true }, { text: replacement }],
      replacement,
    ],
    [
      "the latest of multiple retained matching reports",
      [{ text: report }, { text: replacement }],
      replacement,
    ],
    [
      "a retained report shadowed by a deleted scope-leaking report",
      [{ text: report }, { text: scopeLeak, deleted: true }, { text: "done" }],
      report,
    ],
  ])("accepts %s", async (_name, messages, expectedReport) => {
    const { result } = await runDiscoveryReportFlow(messages);
    expect(result).toMatchObject({
      status: "pass",
      steps: [{ status: "pass", details: expectedReport }],
    });
  });

  it("still rejects the latest retained report when its scope check fails", async () => {
    const { result } = await runDiscoveryReportFlow([{ text: report }, { text: scopeLeak }]);
    expect(result).toMatchObject({
      status: "fail",
      steps: [
        {
          status: "fail",
          details: expect.stringContaining("discovery report drifted beyond scope:"),
        },
      ],
    });
  });
});

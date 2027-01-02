import { readFile } from "node:fs/promises";
import path from "node:path";
import { normalizeLowercaseStringOrEmpty } from "openclaw/plugin-sdk/string-coerce-runtime";
import { afterEach, describe, expect, it } from "vitest";
import { createQaBusState } from "./bus-state.js";
import * as modelSwitchEval from "./model-switch-eval.js";
import { normalizeModelRef, splitModelRef } from "./model-switch.test-support.js";
import { runLoadedScenarioFlow } from "./scenario-flow-runner.test-support.js";
import { createTempDirHarness } from "./temp-dir.test-helper.js";

const { makeTempDir, cleanup } = createTempDirHarness();
afterEach(cleanup);

const continuity = "the model handoff preserved the QA mission after rereading the scenario pack";
const richContinuity = continuity.replace("model handoff", "**model handoff**");
const readError = "alternate-model run did not return exact owned successful read evidence";

async function runToolContinuity(
  params: {
    reply?: string;
    outbound?: string;
    responseModel?: string;
    rerouted?: boolean;
    effective?: { provider?: string; model?: string };
    laterText?: string;
    primaryTools?: string[];
    tools?: string[];
    staleCode?: boolean;
    lostPreviousCode?: boolean;
  } = {},
) {
  const state = createQaBusState();
  const send = (text: string) =>
    state.addOutboundMessage({ accountId: "qa-channel", to: "dm:qa-operator", text });
  const workspaceDir = await makeTempDir("qa-switch-");
  let previousCode = "";
  let primaryCode = "";
  let call = 0;
  const runAgentPrompt = async (_env: unknown, prompt: { provider?: string; model?: string }) => {
    call += 1;
    const alternate: typeof params = call === 2 ? params : {};
    const runId = `run-${call}`;
    const { provider = "openai", model = "primary-model" } = prompt;
    const effective = { provider, model, ...alternate.effective };
    const responseModel = alternate.responseModel ?? effective.model;
    const mission = await readFile(path.join(workspaceDir, "QA_MODEL_SWITCH.md"), "utf8");
    const code = mission.split("\n", 1)[0] ?? "";
    const summary =
      call === 1
        ? "the QA scenario pack verifies source and docs"
        : (alternate.reply ?? continuity);
    if (call === 1) {
      primaryCode = code;
    }
    const recalledCode = call === 2 && !alternate.lostPreviousCode ? `${previousCode} ` : "";
    const replyText = `${summary} ${recalledCode}${alternate.staleCode ? previousCode : code}`;
    previousCode = code;
    send(alternate.outbound ?? replyText);
    if (alternate.laterText) {
      send(`${alternate.laterText} ${primaryCode} ${code}`);
    }
    return {
      started: { runId },
      waited: {
        status: "ok",
        terminalDelivery: { status: "sent", resultCount: 1 },
        terminalReply: { disposition: "visible", text: replyText },
        terminalReceipt: {
          runId,
          sessionId: "session-tools",
          turnId: `turn-${call}`,
          requested: { provider, model },
          effective: { ...effective, responseModel },
          successfulToolNames: (call === 1 ? params.primaryTools : alternate.tools) ?? ["read"],
          rerouted:
            alternate.rerouted ?? (effective.provider !== provider || responseModel !== model),
          terminalDisposition: "visible",
        },
      },
    };
  };
  const result = await runLoadedScenarioFlow("model-switch-tool-continuity", {
    state,
    api: {
      env: {
        providerMode: "mock-openai",
        primaryModel: "openai/primary-model",
        alternateModel: "OPENAI/alternate-alias",
        gateway: { workspaceDir },
      },
      splitModelRef,
      normalizeModelRef,
      normalizeLowercaseStringOrEmpty,
      resolveQaLiveTurnTimeoutMs: (_env: unknown, timeoutMs: number) => timeoutMs,
      ...modelSwitchEval,
      runAgentPrompt,
    },
  });
  return { ...result, primaryCode, alternateCode: previousCode };
}

describe("model-switch tool continuity terminal evidence", () => {
  it("invokes the canonical alias target and accepts run-owned delivery", async () => {
    const result = await runToolContinuity({
      reply: richContinuity,
      outbound: continuity,
      responseModel: "alternate-model-concrete",
      rerouted: false,
    });

    expect(result.status).toBe("pass");
    expect(result.modelSwitchEvidence).toMatchObject({
      primary: { runId: "run-1" },
      alternate: { runId: "run-2", successfulToolNames: ["read"] },
      terminalReply: {
        disposition: "visible",
        text: `${richContinuity} ${result.primaryCode} ${result.alternateCode}`,
      },
    });
    expect(result.steps[0]?.details).toBe(
      `${richContinuity} ${result.primaryCode} ${result.alternateCode}`,
    );
  });

  it.each(["read", "exec", "bash"])("accepts a fresh %s read on both model turns", async (tool) => {
    const tools = [tool];
    expect((await runToolContinuity({ primaryTools: tools, tools })).status).toBe("pass");
    await expect(runToolContinuity({ tools, staleCode: true })).rejects.toThrow(readError);
  });

  it("requires successful read evidence from both model turns", async () => {
    await expect(runToolContinuity({ primaryTools: [] })).rejects.toThrow(
      "default-model run did not return owned successful read evidence",
    );
    await expect(runToolContinuity({ tools: [] })).rejects.toThrow(readError);
  });

  it("rejects lost previous-answer context despite a successful fresh reread", async () => {
    await expect(runToolContinuity({ lostPreviousCode: true })).rejects.toThrow(
      "alternate-model terminal reply lost the previous answer's read code",
    );
  });

  it.each([
    { changed: "model", effective: { model: "fallback-model" } },
    { changed: "provider", effective: { provider: "fallback-provider" } },
  ])("requires changed $changed to be marked rerouted", async ({ effective }) => {
    const result = await runToolContinuity({ effective, rerouted: true });
    expect(result.status).toBe("pass");

    await expect(runToolContinuity({ effective, rerouted: false })).rejects.toThrow(readError);
  });

  it("rejects an unchanged alternate route reported as rerouted", async () => {
    await expect(runToolContinuity({ rerouted: true })).rejects.toThrow(readError);
  });

  it("does not borrow the previous code from a later outbound reply", async () => {
    await expect(
      runToolContinuity({
        lostPreviousCode: true,
        laterText: continuity,
      }),
    ).rejects.toThrow("alternate-model terminal reply lost the previous answer's read code");
  });
});

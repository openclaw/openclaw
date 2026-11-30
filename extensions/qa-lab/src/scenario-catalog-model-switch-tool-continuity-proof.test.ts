import fs from "node:fs/promises";
import path from "node:path";
import { normalizeLowercaseStringOrEmpty } from "openclaw/plugin-sdk/string-coerce-runtime";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { afterEach, describe, expect, it } from "vitest";
import { nestedToolActivityFixture } from "../test/nested-tool-activity-fixture.js";
import { createQaBusState } from "./bus-state.js";
import { hasModelSwitchReadEvidence, readModelSwitchMission } from "./model-switch-eval.js";
import { normalizeModelRef, splitModelRef } from "./model-switch.test-support.js";
import { runLoadedScenarioFlow } from "./scenario-flow-runner.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

const mission = "Check the candidate workspace before running scenarios.";
const missionPage = `    QA mission:\n    ${mission}`;
const continuity = `Model handoff 00000000: ${mission}`;
const readError = "alternate-model run did not return exact owned successful read evidence";

async function runToolContinuity(
  params: {
    reply?: string;
    outbound?: string;
    responseModel?: string;
    rerouted?: boolean;
    effective?: { provider?: string; model?: string };
    laterText?: string;
    savedToMemory?: boolean;
    codeModeStored?: boolean;
    alternateRead?: string;
    readOffset?: number;
    readLimit?: number;
    location?: Awaited<ReturnType<typeof readModelSwitchMission>>;
  } = {},
) {
  const location = params.location ?? { instruction: mission, line: 120, limit: 4 };
  const state = createQaBusState();
  const send = (text: string) =>
    state.addOutboundMessage({ accountId: "qa-channel", to: "dm:qa-operator", text });
  let call = 0;
  const runAgentPrompt = async (_env: unknown, prompt: { provider?: string; model?: string }) => {
    call += 1;
    const alternate: typeof params = call === 2 ? params : {};
    const runId = `run-${call}`;
    const { provider = "openai", model = "primary-model" } = prompt;
    const effective = { provider, model, ...alternate.effective };
    const responseModel = alternate.responseModel ?? effective.model;
    const replyText =
      call === 1
        ? "the QA scenario pack verifies source and docs"
        : (alternate.reply ?? continuity);
    send(alternate.outbound ?? replyText);
    if (alternate.laterText) {
      send(alternate.laterText);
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
          successfulToolNames: ["read"],
          rerouted:
            alternate.rerouted ?? (effective.provider !== provider || responseModel !== model),
          terminalDisposition: "visible",
        },
      },
    };
  };
  return runLoadedScenarioFlow("model-switch-tool-continuity", {
    state,
    api: {
      env: {
        providerMode: "mock-openai",
        primaryModel: "openai/primary-model",
        alternateModel: "OPENAI/alternate-alias",
        gateway: { workspaceDir: "/qa" },
      },
      path,
      hasModelSwitchReadEvidence,
      readSessionTranscriptSummary: async () => ({ eventCursor: 1 }),
      readQaSessionTranscriptEvents: async () => ({
        events: [
          ...[missionPage, params.alternateRead ?? missionPage].map((text, i) =>
            nestedToolActivityFixture({
              toolName: "read",
              toolCallId: `read-${i}`,
              input: {
                path: i === 0 ? "@repo/qa/scenarios/index.yaml" : "repo/qa/scenarios/index.yaml",
                ...(i === 0
                  ? {}
                  : {
                      offset: params.readOffset ?? location.line,
                      limit: params.readLimit ?? location.limit,
                    }),
              },
              text,
            }),
          ),
          ...(params.savedToMemory
            ? [
                nestedToolActivityFixture({
                  toolName: "write",
                  toolCallId: "save-label",
                  input: { path: "memory/note.md" },
                  text: "saved",
                }),
              ]
            : []),
          ...(params.codeModeStored
            ? [
                {
                  type: "custom",
                  customType: "openclaw.code-mode-store",
                  data: { set: { label: continuity }, delete: [], networkContent: {} },
                },
              ]
            : []),
        ],
      }),
      splitModelRef,
      normalizeModelRef,
      normalizeLowercaseStringOrEmpty,
      resolveQaLiveTurnTimeoutMs: (_env: unknown, timeoutMs: number) => timeoutMs,
      readModelSwitchMission: async () => location,
      runAgentPrompt,
    },
  });
}

describe("model-switch tool continuity terminal evidence", () => {
  it("locates the mission in the supplied candidate checkout", async () => {
    const root = tempDirs.make("qa-candidate-mission-");
    const pack = path.join(root, "qa/scenarios");
    await fs.mkdir(pack, { recursive: true });
    await fs.writeFile(
      path.join(pack, "index.yaml"),
      "# Candidate-only header\npack:\n  kickoffTask: |-\n    Candidate notes:\n    QA mission:\n\n\n    Read the candidate instructions.\n",
    );
    expect(await readModelSwitchMission(root)).toEqual({
      instruction: "Read the candidate instructions.",
      line: 5,
      limit: 4,
    });
  });

  it("proves a folded instruction from the lines actually returned by read", async () => {
    const root = tempDirs.make("qa-folded-mission-");
    const pack = path.join(root, "qa/scenarios");
    await fs.mkdir(pack, { recursive: true });
    const source =
      "pack:\n  kickoffTask: >2-\n    QA mission:\n\n    Check the candidate workspace\n    before running scenarios.\n";
    await fs.writeFile(path.join(pack, "index.yaml"), source);
    const location = await readModelSwitchMission(root);
    expect(location.instruction).toBe(mission);
    const text = source
      .split("\n")
      .slice(location.line - 1, location.line - 1 + location.limit)
      .join("\n");
    await expect(runToolContinuity({ location, alternateRead: text })).resolves.toBeDefined();
  });

  it("invokes the canonical alias target and accepts run-owned delivery", async () => {
    const result = await runToolContinuity({
      reply: continuity,
      outbound: `**${continuity}**`,
      responseModel: "alternate-model-concrete",
      rerouted: false,
    });

    expect(result.status).toBe("pass");
    expect(result.modelSwitchEvidence).toMatchObject({
      primary: { runId: "run-1" },
      alternate: { runId: "run-2", successfulToolNames: ["read"] },
      terminalReply: { disposition: "visible", text: continuity },
    });
    expect(result.steps[0]?.details).toBe(continuity);
  });

  it.each([
    { changed: "model", effective: { model: "fallback-model" } },
    { changed: "provider", effective: { provider: "fallback-provider" } },
  ])("requires changed $changed to be marked rerouted", async ({ effective }) => {
    const result = await runToolContinuity({ effective, rerouted: true });
    expect(result.status).toBe("pass");

    await expect(runToolContinuity({ effective, rerouted: false })).rejects.toThrow(readError);
  });

  it.each([
    { alternateRead: mission },
    { readOffset: 121 },
    { readLimit: 1 },
    { savedToMemory: true },
    { codeModeStored: true },
    { alternateRead: "title: OpenClaw QA Scenario Pack" },
  ])(
    "rejects a matching reply without conversation-only and fresh read evidence: %j",
    async (fault) => {
      await expect(runToolContinuity(fault)).rejects.toThrow(
        "keep the handoff label in conversation history",
      );
    },
  );
  it("rejects an unchanged alternate route reported as rerouted", async () => {
    await expect(runToolContinuity({ rerouted: true })).rejects.toThrow(readError);
  });

  it("rejects a mission summary that could be answered from the follow-up alone", async () => {
    await expect(
      runToolContinuity({
        reply:
          "Model handoff: Understand this OpenClaw repo from source + docs before acting. QA mission confirmed.",
      }),
    ).rejects.toThrow("alternate-model terminal reply missed kickoff continuity");
  });

  it("rejects a matching first-turn label without the reread mission", async () => {
    await expect(
      runToolContinuity({ reply: "Model handoff 00000000: QA mission complete." }),
    ).rejects.toThrow("alternate-model terminal reply missed kickoff continuity");
  });

  it("rejects unrelated later continuity text when the alternate reply lacks it", async () => {
    await expect(
      runToolContinuity({
        reply: "the alternate tool run completed",
        laterText: continuity,
      }),
    ).rejects.toThrow("alternate-model terminal reply missed kickoff continuity");
  });
});

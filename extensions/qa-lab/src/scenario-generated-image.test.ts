import fs from "node:fs/promises";
import path from "node:path";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import {
  isRecord,
  normalizeLowercaseStringOrEmpty,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createQaBusState } from "./bus-state.js";
import { extractGatewayMessageText } from "./gateway-log-sentinel.js";
import { createQaChannelTransport } from "./qa-channel-transport.js";
import { waitForQaTransportCondition } from "./qa-transport.js";
import { readQaScenarioById } from "./scenario-catalog.js";
import { runScenarioFlow } from "./scenario-flow-runner.js";
import { runLoadedScenarioFlow } from "./scenario-flow-runner.test-support.js";
import { runAgentPrompt } from "./suite-runtime-agent-process.js";
import { runQaSuiteScenarioSteps } from "./suite-runtime-flow.js";
import { formatTransportTranscript, waitForOutboundMessage } from "./suite-runtime-transport.js";
import { projectQaToolMessages } from "./tool-activity.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const observeStatusWait = vi.hoisted(() => vi.fn());
vi.mock("node:timers/promises", () => ({
  setTimeout: (ms: number) => {
    observeStatusWait();
    return new Promise((resolve) => {
      setTimeout(resolve, ms);
    });
  },
}));

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
  "base64",
);

async function runImageScenario(
  options: {
    fault?:
      | "late duplicate message"
      | "failed turn"
      | "initial acknowledgement only"
      | "wrong completion run"
      | "mismatched completion text";
    isGenerating?: () => boolean;
  } = {},
) {
  const scenario = readQaScenarioById("native-image-generation");
  if (!scenario.execution.flow) {
    throw new Error("expected native image flow");
  }
  const state = createQaBusState();
  const generatedPath = path.join(tempDirs.make("qa-generated-image-"), "generated.png");
  await fs.writeFile(generatedPath, png);
  const caption = "A QA lighthouse on the coast.";
  const taskId = "tool:image_generate:qa-image";
  const completionRunId = `image_generate:${taskId}:ok:agent-loop:attempt:1`;
  const attachment = {
    id: "generated-image",
    kind: "image" as const,
    mimeType: "image/png",
    contentBase64: png.toString("base64"),
  };
  const deliverImage = () =>
    state.addOutboundMessage({
      to: "dm:qa-operator",
      text: "",
      attachments: [attachment],
    });
  let settled = false;
  const sessionKey = "agent:qa:image-generate:test";
  const env = {
    providerMode: "live-frontier",
    runtimeId: "openclaw",
    gateway: {
      call: async (method: string, params: unknown) => {
        if (method === "tools.invoke") {
          expect(params).toEqual({
            name: "image_generate",
            args: { action: "status" },
            sessionKey,
            agentId: "qa",
          });
          const active = options.isGenerating?.() ?? false;
          settled = !active;
          return {
            ok: true,
            toolName: "image_generate",
            output: { details: { action: "status", active } },
          };
        }
        if (method === "chat.history") {
          expect(params).toEqual({ sessionKey, limit: 100, maxChars: 131072 });
          const actions = ["status", "generate", "status"];
          return {
            messages: [
              ...actions.flatMap((action, index) => {
                const call = {
                  role: "assistant",
                  content: [
                    {
                      type: "toolCall",
                      id: `image-${index}`,
                      name: "image_generate",
                      arguments: { action },
                    },
                  ],
                };
                return [
                  call,
                  {
                    role: "toolResult",
                    toolCallId: `image-${index}`,
                    toolName: "image_generate",
                    isError: false,
                    content:
                      action === "generate"
                        ? [
                            {
                              type: "text",
                              text: `Background task started for image generation (${taskId}). Do not call image_generate again for this request.`,
                            },
                          ]
                        : [],
                  },
                ];
              }),
              ...(options.fault === "initial acknowledgement only"
                ? []
                : [
                    {
                      role: "assistant",
                      content: [{ type: "text", text: caption }],
                      __openclaw: {
                        runId:
                          options.fault === "wrong completion run"
                            ? "initial-run"
                            : completionRunId,
                      },
                    },
                  ]),
            ],
          };
        }
        if (method === "agent") {
          if (options.isGenerating || options.fault === "initial acknowledgement only") {
            state.addOutboundMessage({
              to: "dm:qa-operator",
              text:
                options.fault === "initial acknowledgement only"
                  ? caption
                  : "Rendering the lighthouse.",
            });
          }
          return { runId: "image-run" };
        }
        if (method !== "agent.wait") {
          throw new Error(`unexpected RPC: ${method}`);
        }
        if (options.fault === "failed turn") {
          return { status: "error", error: "image generation failed" };
        }
        deliverImage();
        if (options.fault !== "initial acknowledgement only") {
          state.addOutboundMessage({
            to: "dm:qa-operator",
            text: options.fault === "mismatched completion text" ? "Unpersisted caption." : caption,
          });
        }
        return {
          status: "ok",
          terminalDelivery: { status: "sent", resultCount: 1 },
          terminalReply: { disposition: "visible", text: "A QA lighthouse on the coast." },
        };
      },
    },
    transport: { buildAgentDelivery: () => ({ channel: "qa-channel", to: "dm:qa-operator" }) },
    mock: null,
  };
  return runScenarioFlow({
    scenarioTitle: scenario.title,
    flow: scenario.execution.flow,
    api: {
      scenario,
      config: scenario.execution.config ?? {},
      env,
      state,
      fs,
      ensureImageGenerationConfigured: async () => {},
      createSession: async () => sessionKey,
      randomUUID: () => "test",
      normalizeLowercaseStringOrEmpty,
      projectQaToolMessages,
      extractGatewayMessageText,
      readEffectiveTools: async () => new Set(["image_generate"]),
      reset: () => state.reset(),
      runAgentPrompt,
      liveTurnTimeoutMs: (_env: unknown, value: number) => value,
      waitForOutboundMessage,
      waitForCondition: waitForQaTransportCondition,
      resolveGeneratedImagePath: async () => generatedPath,
      formatTransportTranscript,
      readSessionTranscriptSummary: async () => {
        if (options.fault === "late duplicate message") {
          deliverImage();
        }
        return {
          successfulToolCallCounts: { image_generate: options.isGenerating ? 2 : 1 },
          finalText: settled ? caption : "Rendering the lighthouse.",
        };
      },
      runScenario: runQaSuiteScenarioSteps,
    },
  });
}

describe("native image scenario delivery evidence", () => {
  it("correlates the public task receipt without private details after image completion", async () => {
    vi.useFakeTimers();
    const waiting = createDeferred<"waiting">();
    let active = true;
    observeStatusWait.mockImplementationOnce(() => waiting.resolve("waiting"));
    const result = runImageScenario({ isGenerating: () => active });
    try {
      expect(await Promise.race([waiting.promise, result])).toBe("waiting");
    } finally {
      active = false;
      await vi.runAllTimersAsync();
      await result;
      observeStatusWait.mockReset();
      vi.useRealTimers();
    }
    const outcome = await result;
    expect(outcome, outcome.details).toMatchObject({ status: "pass" });
  });

  it.each([
    ["late duplicate message", "expected exactly one generated-image delivery"],
    ["failed turn", "agent.wait returned error: image generation failed"],
  ] as const)("rejects %s", async (fault, error) => {
    expect(await runImageScenario({ fault })).toMatchObject({
      status: "fail",
      details: expect.stringContaining(error),
    });
  });

  it.each([
    "initial acknowledgement only",
    "wrong completion run",
    "mismatched completion text",
  ] as const)("rejects %s as completion evidence", async (fault) => {
    expect(await runImageScenario({ fault })).toMatchObject({
      status: "fail",
      details: expect.stringContaining("generated image completion was not persisted"),
    });
  });
});

describe("image roundtrip inspection with an RPC test double", () => {
  async function runRoundtrip(answer: {
    text?: string;
    progress?: string;
    deleted?: boolean;
    lateGenerationCaption?: boolean;
  }) {
    const state = createQaBusState();
    const transport = createQaChannelTransport(state);
    const generatedPath = path.join(tempDirs.make("qa-image-roundtrip-"), "generated.png");
    await fs.writeFile(generatedPath, png);
    const generationCaption = "Protocol note: generated the QA lighthouse image successfully.";
    const requests: Array<{ prompt: string; plannedToolName?: string; imageInputCount: number }> =
      [];
    const completedRuns: string[] = [];
    const publish = (text: string) =>
      state.addOutboundMessage({ accountId: transport.accountId, to: "dm:qa-operator", text });
    const env = {
      providerMode: "mock-openai",
      mock: { baseUrl: "http://qa-provider.test" },
      transport,
      gateway: {
        call: async (method: string, params: unknown) => {
          if (!isRecord(params)) {
            throw new Error(`unexpected ${method} parameters`);
          }
          if (method === "agent") {
            const firstTurn = requests.length === 0;
            expect(params).toMatchObject({ sessionKey: "agent:qa:image-roundtrip" });
            expect(params.message).toContain(
              firstTurn ? "Image generation check" : "Roundtrip image inspection check",
            );
            if (!firstTurn) {
              expect(params.attachments).toEqual([
                {
                  mimeType: "image/png",
                  fileName: "generated.png",
                  content: png.toString("base64"),
                },
              ]);
            }
            requests.push({
              prompt: String(params.message),
              ...(firstTurn ? { plannedToolName: "image_generate" } : {}),
              imageInputCount: Array.isArray(params.attachments) ? params.attachments.length : 0,
            });
            return { runId: `image-roundtrip-${requests.length}` };
          }
          if (method !== "agent.wait") {
            throw new Error(`unexpected RPC: ${method}`);
          }
          expect(params.runId).toBe(`image-roundtrip-${completedRuns.length + 1}`);
          completedRuns.push(String(params.runId));
          if (completedRuns.length === 1) {
            if (!answer.lateGenerationCaption) {
              publish(generationCaption);
            }
          } else {
            if (answer.progress) {
              publish(answer.progress);
            }
            if (answer.text !== undefined) {
              const message = publish(answer.text);
              if (answer.deleted) {
                state.deleteMessage({ accountId: transport.accountId, messageId: message.id });
              }
            }
            if (answer.lateGenerationCaption) {
              publish(generationCaption);
            }
          }
          const finalText = completedRuns.length === 1 ? generationCaption : answer.text;
          return {
            status: "ok",
            terminalReply:
              finalText === undefined
                ? { disposition: "empty" }
                : { disposition: "visible", text: finalText.trim() },
          };
        },
      },
    };
    const result = await runLoadedScenarioFlow("image-generation-roundtrip", {
      state,
      api: {
        env,
        transport,
        fs,
        path,
        normalizeLowercaseStringOrEmpty,
        ensureImageGenerationConfigured: async () => {},
        createSession: async () => "agent:qa:image-roundtrip",
        resolveGeneratedImagePath: async () => generatedPath,
        reset: () => transport.reset(),
        runAgentPrompt,
        fetchJson: async (url: string) => {
          expect(url).toBe(`${env.mock.baseUrl}/debug/requests`);
          return requests;
        },
        liveTurnTimeoutMs: () => 100,
        waitForCondition: transport.waitForCondition,
        waitForOutboundMessage,
        runScenario: runQaSuiteScenarioSteps,
      },
    });
    expect(completedRuns).toEqual(["image-roundtrip-1", "image-roundtrip-2"]);
    expect(requests).toMatchObject([
      { plannedToolName: "image_generate", imageInputCount: 0 },
      { imageInputCount: 1 },
    ]);
    return result;
  }

  it.each([
    ["a generic inspection answer", { text: "Acknowledged." }, "expected image inspection answer"],
    ["no inspection answer", {}, "image inspection returned no visible answer"],
    [
      "matching progress followed by a generic final answer",
      { progress: "Inspecting the lighthouse attachment.", text: "Acknowledged." },
      "expected image inspection answer",
    ],
    [
      "a deleted inspection answer",
      { text: "The QA lighthouse overlooks the sea.", deleted: true },
      "timed out after 100ms",
    ],
    [
      "a generic inspection followed by the late generation caption",
      { text: "Acknowledged.", lateGenerationCaption: true },
      "expected image inspection answer",
    ],
  ] as const)("rejects %s when generation replies overlap", async (_name, answer, error) => {
    expect(await runRoundtrip(answer)).toMatchObject({
      status: "fail",
      steps: [{ status: "fail", details: expect.stringContaining(error) }],
    });
  });

  it("accepts the retained inspection answer matching its run's final reply", async () => {
    const answer = "  The QA Lighthouse overlooks the sea.\n";
    expect(await runRoundtrip({ text: answer })).toMatchObject({
      status: "pass",
      steps: [{ status: "pass", details: expect.stringContaining(answer) }],
    });
  });
});

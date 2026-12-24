import type { AssistantMessage, Context } from "openclaw/plugin-sdk/llm";
import { withServer } from "openclaw/plugin-sdk/test-env";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  bedrockEvent,
  bedrockModel,
  collectStream,
  toolResult,
  userContext,
} from "./bedrock.test-support.js";
import stableSessionHistory from "./fixtures/stable-v2026.12.20-gpt-session-history.json" with { type: "json" };
import { streamSimpleBedrock } from "./stream.runtime.js";

const opaqueReasoning = Uint8Array.from([0xde, 0xad, 0xbe, 0xef]);
const opaqueReasoningBase64 = "3q2+7w==";

type Frame = readonly [type: string, payload: unknown];

const shellTool = {
  name: "shell",
  description: "Run a shell command",
  parameters: {
    type: "object",
    properties: { cmd: { type: "string" } },
    required: ["cmd"],
  },
};

const firstTurnFrames: Frame[] = [
  ["messageStart", { role: "assistant" }],
  [
    "contentBlockDelta",
    {
      contentBlockIndex: 0,
      delta: { reasoningContent: { redactedContent: opaqueReasoningBase64 } },
    },
  ],
  ["contentBlockStop", { contentBlockIndex: 0 }],
  ["contentBlockDelta", { contentBlockIndex: 1, delta: { text: "Part 1 done, calling shell" } }],
  ["contentBlockStop", { contentBlockIndex: 1 }],
  [
    "contentBlockStart",
    { contentBlockIndex: 2, start: { toolUse: { toolUseId: "call_1", name: "shell" } } },
  ],
  [
    "contentBlockDelta",
    { contentBlockIndex: 2, delta: { toolUse: { input: '{"cmd":"echo K-45"}' } } },
  ],
  ["contentBlockStop", { contentBlockIndex: 2 }],
  ["messageStop", { stopReason: "tool_use" }],
];

const secondTurnFrames: Frame[] = [
  ["messageStart", { role: "assistant" }],
  ["contentBlockDelta", { contentBlockIndex: 0, delta: { text: "3645, K-45" } }],
  ["contentBlockStop", { contentBlockIndex: 0 }],
  ["messageStop", { stopReason: "end_turn" }],
];

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function runToolBoundary(secondTurnTools: Context["tools"], savedTurn?: AssistantMessage) {
  vi.stubEnv("AWS_BEDROCK_SKIP_AUTH", "1");
  vi.stubEnv("AWS_BEDROCK_FORCE_HTTP1", "1");
  const requests: Array<Record<string, unknown>> = [];
  let turn = 0;
  let first!: AssistantMessage;
  let second!: AssistantMessage;
  let history: AssistantMessage[] = savedTurn ? [savedTurn] : [];
  await withServer(
    (request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        requests.push(
          JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>,
        );
        const frames = turn++ === 0 && savedTurn === undefined ? firstTurnFrames : secondTurnFrames;
        response.writeHead(200, { "content-type": "application/vnd.amazon.eventstream" });
        for (const [type, payload] of frames) {
          response.write(bedrockEvent(type, payload));
        }
        response.end();
      });
    },
    async (baseUrl) => {
      const model = bedrockModel({ id: "us.openai.gpt-6.2-sol", name: "GPT-6.2 Sol", baseUrl });
      const abort = new AbortController();
      try {
        if (savedTurn === undefined) {
          first = (
            await collectStream(
              streamSimpleBedrock(
                model,
                { ...userContext("Reason, then call shell"), tools: [shellTool] },
                { signal: abort.signal },
              ),
            )
          ).result;
          history = [first];
        }
        second = (
          await collectStream(
            streamSimpleBedrock(
              model,
              {
                messages: [
                  { role: "user", content: "Reason, then call shell", timestamp: 0 },
                  ...history,
                  toolResult("call_1", [{ type: "text", text: "K-45" }], "shell", false, 1),
                  { role: "user", content: "Report N and the command output", timestamp: 2 },
                ],
                tools: secondTurnTools,
              },
              { signal: abort.signal },
            ),
          )
        ).result;
      } finally {
        abort.abort();
      }
    },
  );
  return { requests, first, second };
}

function replayedRedactedContent(request: Record<string, unknown>) {
  const messages = request.messages as Array<{
    role: string;
    content?: Array<Record<string, unknown>>;
  }>;
  const assistant = messages.find((message) => message.role === "assistant");
  expect(assistant).toBeDefined();
  const content = assistant!.content!;
  const reasoning = content.find((block) => "reasoningContent" in block);
  expect(reasoning).toBeDefined();
  const redacted = (reasoning as { reasoningContent: { redactedContent: string } }).reasoningContent
    .redactedContent;
  expect(redacted).toBe(opaqueReasoningBase64);
  expect(Buffer.from(redacted, "base64")).toEqual(Buffer.from(opaqueReasoning));
  return content;
}

describe("Bedrock GPT redacted reasoning replay over the real SDK wire", () => {
  it("replays identical opaque bytes through a native tool-call continuation", async () => {
    const { requests, first, second } = await runToolBoundary([shellTool]);

    expect(requests).toHaveLength(2);
    expect(first.stopReason).toBe("toolUse");
    expect(first.content[0]).toMatchObject({
      type: "thinking",
      redacted: true,
      thinkingSignature: opaqueReasoningBase64,
    });
    expect(second.stopReason).toBe("stop");
    expect(second.content).toEqual([{ type: "text", text: "3645, K-45" }]);

    const content = replayedRedactedContent(requests[1]!);
    expect(content.some((block) => "toolUse" in block)).toBe(true);
  });

  it("replays identical opaque bytes through a tool-free continuation", async () => {
    const { requests, second } = await runToolBoundary([]);

    expect(second.stopReason).toBe("stop");

    const content = replayedRedactedContent(requests[1]!);
    expect(content.some((block) => "toolUse" in block)).toBe(false);
    expect(
      content.some(
        (block) =>
          typeof block.text === "string" &&
          (block.text as string).includes("[Assistant tool call]"),
      ),
    ).toBe(true);
  });

  it("replays a latest-stable saved session history after upgrade", async () => {
    expect(stableSessionHistory.source.version).toBe("v2026.12.20");
    const savedTurn = structuredClone(stableSessionHistory.savedTurn) as AssistantMessage;
    expect(savedTurn.content[0]).toMatchObject({
      type: "thinking",
      redacted: true,
      thinkingSignature: opaqueReasoningBase64,
    });

    const { requests, second } = await runToolBoundary([shellTool], savedTurn);

    expect(second.stopReason).toBe("stop");
    expect(second.content).toEqual([{ type: "text", text: "3645, K-45" }]);
    const content = replayedRedactedContent(requests[0]!);
    expect(content.some((block) => "toolUse" in block)).toBe(true);
  });

  it.each(["", "!!!not-base64!!!"])(
    "keeps a latest-stable saved turn usable when its opaque bytes are %j",
    async (thinkingSignature) => {
      const savedTurn = structuredClone(stableSessionHistory.savedTurn) as AssistantMessage;
      const thinking = savedTurn.content[0] as { thinkingSignature?: string };
      thinking.thinkingSignature = thinkingSignature;

      const { requests, second } = await runToolBoundary([shellTool], savedTurn);

      expect(second.stopReason).toBe("stop");
      expect(second.content).toEqual([{ type: "text", text: "3645, K-45" }]);
      const messages = requests[0]!.messages as Array<{
        role: string;
        content?: Array<Record<string, unknown>>;
      }>;
      const assistant = messages.find((message) => message.role === "assistant");
      expect(assistant?.content?.some((block) => "reasoningContent" in block)).toBe(false);
      expect(assistant?.content).toEqual([
        { text: "Part 1 done, calling shell" },
        { toolUse: { toolUseId: "call_1", name: "shell", input: { cmd: "echo K-45" } } },
      ]);
    },
  );
});

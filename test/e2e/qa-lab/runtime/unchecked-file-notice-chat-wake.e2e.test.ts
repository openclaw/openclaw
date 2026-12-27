import { setTimeout as delay } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { createQaGatewayChild } from "../../../../extensions/qa-lab/api.js";
import { stopQaGatewayFixture } from "../../../helpers/qa-gateway-cleanup.js";
import { runQaGatewayTestFixture } from "../../../helpers/qa-gateway-test-lifetime.js";
import { connectOperator, messageRole, messageText } from "./agent-session.test-support.js";
import { MODEL_REF, PROOF_TIMEOUT_MS } from "./cloud-worker-midturn-loss-fixture.js";
import {
  closeNativeProvider,
  createNativeProvider,
  listenNativeProvider,
  nativeModel,
  writeNativeCompletion,
} from "./native-provider-proof-fixture.js";

const [providerId, modelId] = MODEL_REF.split("/");
const SESSION_KEY = "agent:qa:unchecked-wake";
const PROMPT = "WAKE-PROOF start the background job.";
type CompletionRequest = { messages?: Array<{ role: string; content?: unknown }> };

const text = (content: unknown) => messageText({ content });

// The chat turn starts a background command and answers. When it exits, the wake-up turn
// runs a command, edits a file after it, then answers. Only a notice would ask for FINAL-B.
function scriptedProvider() {
  const replies: string[] = [];
  const wakeToolResults: string[] = [];
  const errors: unknown[] = [];
  const server = createNativeProvider(
    async (request, response, raw) => {
      if (request.url !== "/v1/chat/completions") {
        response.writeHead(400).end("unexpected request");
        return;
      }
      const messages = (JSON.parse(raw) as CompletionRequest).messages ?? [];
      const turnStart = messages.findLastIndex((m) => m.role === "user");
      const turnText = text(messages[turnStart]?.content);
      const turnToolResults = messages
        .slice(turnStart + 1)
        .filter((m) => m.role === "tool")
        .map((m) => text(m.content));
      const toolResults = turnToolResults.length;
      const reply = (content: string) => {
        replies.push(content);
        writeNativeCompletion(response, `wake-${replies.length}`, modelId!, content);
      };
      const call = (name: string, args: Record<string, unknown>) => {
        replies.push(name);
        writeNativeCompletion(
          response,
          `wake-${replies.length}`,
          modelId!,
          {
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id: `call-${replies.length}`,
                type: "function",
                function: { name, arguments: JSON.stringify(args) },
              },
            ],
          },
          "tool_calls",
        );
      };
      if (turnText.includes("Runtime notice")) {
        return reply("FINAL-B");
      }
      if (turnText.includes("WAKE-PROOF")) {
        return toolResults === 0
          ? call("exec", { command: "sleep 1", background: true })
          : reply("STARTED");
      }
      if (toolResults === 0) {
        return call("exec", { command: "printf CHECK-RAN" });
      }
      if (toolResults === 1) {
        return call("write", { path: "notes.md", content: "checked\n" });
      }
      wakeToolResults.push(...turnToolResults);
      return reply("FINAL-A");
    },
    (error, response) => {
      errors.push(error);
      response.destroy();
    },
  );
  return { server, replies, wakeToolResults, errors };
}

it.skipIf(process.platform === "win32")(
  "shows one answer when a finished background command wakes a chat turn that edits after its check",
  async (context) => {
    const owner = createQaGatewayChild();
    const provider = scriptedProvider();
    let operator: Awaited<ReturnType<typeof connectOperator>> | undefined;
    await runQaGatewayTestFixture(
      context,
      async () => {
        const baseUrl = await listenNativeProvider(provider.server);
        const providerConfig = {
          apiKey: "synthetic-wake-proof-key",
          api: "openai-completions" as const,
          baseUrl,
          models: [nativeModel(modelId!)],
        };
        const gateway = await owner.start({
          repoRoot: process.cwd(),
          providerBaseUrl: baseUrl,
          providerMode: "mock-openai",
          primaryModel: MODEL_REF,
          alternateModel: MODEL_REF,
          transportBaseUrl: "http://127.0.0.1",
          controlUiEnabled: false,
          mutateConfig: (config) => ({
            ...config,
            tools: { ...config.tools, exec: { ...config.tools?.exec, mode: "full" as const } },
            models: {
              ...config.models,
              providers: { ...config.models?.providers, [providerId!]: providerConfig },
            },
          }),
        });
        operator = await connectOperator(gateway, "Unchecked-file wake QA operator");
        await operator.request("chat.send", {
          sessionKey: SESSION_KEY,
          message: PROMPT,
          deliver: false,
          idempotencyKey: "wake-proof",
        });
        const answers = async () =>
          (
            await operator!.request<{ messages: unknown[] }>("chat.history", {
              sessionKey: SESSION_KEY,
            })
          ).messages
            .filter((m) => messageRole(m) === "assistant")
            .map((m) => messageText(m))
            .filter((answer) => answer.length > 0);
        await vi.waitFor(
          async () => expect((await answers()).some((a) => a.startsWith("FINAL"))).toBe(true),
          { timeout: PROOF_TIMEOUT_MS, interval: 200 },
        );
        // A notice would follow FINAL-A at once; give it time to land before reading the chat.
        await delay(3_000);

        expect(provider.replies).toEqual(["exec", "STARTED", "exec", "write", "FINAL-A"]);
        // The wake really ran its check and then changed a file, so the old gate would fire here.
        expect(provider.wakeToolResults).toHaveLength(2);
        expect(provider.wakeToolResults[0]).toContain("CHECK-RAN");
        expect(provider.wakeToolResults[1]).toMatch(/Successfully wrote \d+ bytes to .*notes\.md/u);
        expect(await answers()).toEqual(["STARTED", "FINAL-A"]);
        expect(provider.errors).toEqual([]);
      },
      async () => {
        await operator?.stopAndWait({ timeoutMs: 2_000 });
      },
      () => stopQaGatewayFixture(owner),
      () => closeNativeProvider(provider.server),
    );
  },
  PROOF_TIMEOUT_MS * 2,
);

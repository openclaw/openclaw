import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { createTrackedProvider } from "../src/gateway/test-helpers.tracked-provider.js";
import { writeRestartToolCall } from "./gateway-restart.test-support.js";
import { createOpenAiResponsesModelConfig } from "./helpers/openai-responses-model-fixture.js";
import { writeOpenAiResponsesText } from "./helpers/openai-responses-sse.js";
import {
  createOpenClawTestInstance,
  type OpenClawTestInstance,
} from "./helpers/openclaw-test-instance.js";
import { createDeferred } from "./helpers/promise.js";
import { runQaGatewayFixture } from "./helpers/qa-gateway-cleanup.js";

test("inbound-only A2A peers retrieve the answer after a child resumes the requester", async ({
  signal,
  onTestFailed,
}) => {
  const childRelease = createDeferred();
  const steps: string[] = [];
  let sequence = 0;
  let gateway: OpenClawTestInstance | undefined;
  const provider = createTrackedProvider(
    async (raw, response) => {
      const body = JSON.parse(raw) as { input?: unknown[]; tools?: Array<{ name?: string }> };
      const input = JSON.stringify(body.input ?? []);
      const ordinal = ++sequence;
      const reply = (text: string) =>
        writeOpenAiResponsesText(response, {
          text,
          messageId: `msg_${ordinal}`,
          responseId: `resp_${ordinal}`,
        });
      const call = (name: string, args: object) => {
        expect(body.tools?.map((tool) => tool.name)).toContain(name);
        writeRestartToolCall(response, "a2a", name, args, ordinal);
      };
      if (!body.tools?.length) {
        reply("A2A task proof");
      } else if (input.includes("A2A_CONTROL_REQUEST")) {
        steps.push("control answered");
        reply("A2A_CONTROL_ANSWER");
      } else if (input.includes("A2A_CHILD_REQUEST") && !input.includes("A2A_ROOT_REQUEST")) {
        steps.push("child held");
        await childRelease.promise;
        steps.push("child answered");
        reply("A2A_CHILD_DONE");
      } else if (input.includes("A2A_CHILD_DONE")) {
        steps.push("requester resumed and answered");
        reply("A2A_FINAL_AFTER_YIELD");
      } else if (steps.includes("spawn requested")) {
        expect(input).toContain("childSessionKey");
        steps.push("yield requested");
        call("sessions_yield", {});
      } else {
        expect(input).toContain("A2A_ROOT_REQUEST");
        steps.push("spawn requested");
        call("sessions_spawn", {
          task: "A2A_CHILD_REQUEST",
          context: "isolated",
          taskName: "a2a_child",
          expectsCompletionMessage: true,
        });
      }
    },
    { signal },
  );
  onTestFailed(() => {
    process.stderr.write(
      JSON.stringify({
        steps,
        providerErrors: provider.errors.map(String),
        gateway: gateway?.logs(),
      }) + "\n",
    );
  });
  await runQaGatewayFixture(
    async () => {
      const baseUrl = await provider.listen();
      gateway = await createOpenClawTestInstance({
        name: "a2a-yield-proof",
        signal,
        config: {
          ...createOpenAiResponsesModelConfig({
            baseUrl: baseUrl.replace(/\/v1$/, ""),
            providerId: "a2a-proof",
            modelId: "synthetic",
            reasoning: false,
            toolProfile: "full",
          }),
          plugins: { allow: ["a2a", "openai"], slots: { memory: "none" } },
          tools: {
            profile: "full",
            allow: ["sessions_spawn", "sessions_yield"],
            codeMode: false,
            toolSearch: false,
          },
          channels: {
            a2a: {
              enabled: true,
              replyTimeoutMs: 5000,
              rateLimitPerMinute: 0,
              peers: { hermes: { token: "a2a-proof-peer-token" } },
            },
          },
        },
        env: {
          OPENCLAW_SKIP_CHANNELS: undefined,
          OPENCLAW_SKIP_PROVIDERS: undefined,
          OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
          OPENCLAW_AGENT_RUNTIME: undefined,
        },
      });
      await gateway.startGateway();
      const endpoint = `http://127.0.0.1:${gateway.port}/a2a/v1`;
      const rpc = async (method: string, params: unknown) => {
        const response = await fetch(endpoint, {
          method: "POST",
          signal,
          headers: {
            "content-type": "application/json",
            authorization: "Bearer a2a-proof-peer-token",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: randomUUID(), method, params }),
        });
        expect(response.status).toBe(200);
        const body = await response.json();
        expect(body.error).toBeUndefined();
        return body.result;
      };
      const send = async (contextId: string, text: string) =>
        (
          await rpc("SendMessage", {
            message: { messageId: randomUUID(), contextId, role: "ROLE_USER", parts: [{ text }] },
          })
        ).task;
      const control = await send("control", "A2A_CONTROL_REQUEST");
      expect(control).toMatchObject({
        status: { state: "TASK_STATE_COMPLETED" },
        artifacts: [{ parts: [{ text: "A2A_CONTROL_ANSWER" }] }],
      });
      process.stdout.write(`CONTROL ${JSON.stringify(control)}\n`);
      const yielded = await send("yielded", "A2A_ROOT_REQUEST");
      await expect
        .poll(() => steps.includes("child held") && steps.includes("yield requested"), {
          timeout: 20_000,
        })
        .toBe(true);
      const beforeChild = await rpc("GetTask", { id: yielded.id });
      process.stdout.write(`BEFORE_CHILD ${JSON.stringify(beforeChild)}\n`);
      childRelease.resolve();
      await expect
        .poll(() => steps.includes("requester resumed and answered"), { timeout: 30_000 })
        .toBe(true);
      let finalTask = await rpc("GetTask", { id: yielded.id });
      await expect
        .poll(
          async () => {
            finalTask = await rpc("GetTask", { id: yielded.id });
            return (
              JSON.stringify(finalTask.artifacts).includes("A2A_FINAL_AFTER_YIELD") ||
              gateway!.logs().includes("no url configured for outbound A2A")
            );
          },
          { timeout: 20_000 },
        )
        .toBe(true);
      process.stdout.write(
        `AFTER_RESUME ${JSON.stringify({ task: finalTask, steps, outboundFailure: gateway.logs().includes("no url configured for outbound A2A") })}\n`,
      );
      expect(beforeChild.status.state).toBe("TASK_STATE_WORKING");
      expect(finalTask).toMatchObject({
        id: yielded.id,
        status: { state: "TASK_STATE_COMPLETED" },
        artifacts: [{ parts: [{ text: "A2A_FINAL_AFTER_YIELD" }] }],
      });
    },
    () => childRelease.resolve(),
    () => gateway?.cleanup(),
    () => provider.close(),
  );
}, 120_000);

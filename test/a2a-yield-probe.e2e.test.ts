import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { createTrackedProvider } from "../src/gateway/test-helpers.tracked-provider.js";
import { writeRestartToolCall } from "./gateway-restart.test-support.js";
import { createOpenAiResponsesModelConfig } from "./helpers/openai-responses-model-fixture.js";
import { writeOpenAiResponsesText } from "./helpers/openai-responses-sse.js";
import { createOpenClawTestInstance } from "./helpers/openclaw-test-instance.js";
import { createDeferred } from "./helpers/promise.js";
import { runQaGatewayFixture } from "./helpers/qa-gateway-cleanup.js";

test.for(["direct", "queued"] as const)(
  "A2A retains the task through subagent yield and resume (%s)",
  { timeout: 120_000 },
  async (mode, { signal, onTestFinished }) => {
    const childRelease = createDeferred();
    const queueRelease = createDeferred();
    const queueStarted = createDeferred();
    const steps: string[] = [];
    let sequence = 0;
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
        } else if (input.includes("A2A_CONTROL_REQUEST") && !input.includes("A2A_ROOT_REQUEST")) {
          queueStarted.resolve();
          if (mode === "queued") {
            await queueRelease.promise;
          }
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
            expectsCompletionMessage: true,
          });
        }
      },
      { signal },
    );
    let cleanupGateway = async () => {};
    onTestFinished(() =>
      runQaGatewayFixture(
        async () => {
          childRelease.resolve();
          queueRelease.resolve();
        },
        cleanupGateway,
        () => provider.close(),
      ),
    );
    const baseUrl = await provider.listen();
    const gateway = await createOpenClawTestInstance({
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
        ...(mode === "queued" ? { messages: { queue: { mode: "followup" as const } } } : {}),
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
    cleanupGateway = () => gateway.cleanup();
    await gateway.startGateway();
    const rpc = async (method: string, params: unknown) => {
      const response = await fetch(`http://127.0.0.1:${gateway.port}/a2a/v1`, {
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
    const get = (id: string) => rpc("GetTask", { id });
    const send = async (text: string) =>
      (
        await rpc("SendMessage", {
          message: {
            messageId: randomUUID(),
            contextId: mode,
            role: "ROLE_USER",
            parts: [{ text }],
          },
        })
      ).task;
    const completed = (text: string) => ({
      status: { state: "TASK_STATE_COMPLETED" },
      artifacts: [{ parts: [{ text }] }],
    });
    const controlRequest = send("A2A_CONTROL_REQUEST");
    await (mode === "queued" ? queueStarted.promise : controlRequest);
    const yielded = await send("A2A_ROOT_REQUEST");
    if (mode === "queued") {
      expect(steps).not.toContain("spawn requested");
    }
    queueRelease.resolve();
    await expect
      .poll(() => steps.includes("child held") && steps.includes("yield requested"), {
        timeout: 20_000,
      })
      .toBe(true);
    const beforeChild = await get(yielded.id);
    const controlTask = await get((await controlRequest).id);
    expect(yielded.id).not.toBe(controlTask.id);
    childRelease.resolve();
    await expect
      .poll(() => steps.includes("requester resumed and answered"), { timeout: 30_000 })
      .toBe(true);
    const outboundFailure = () => gateway.logs().includes("no url configured for outbound A2A");
    let finalTask = beforeChild;
    await expect
      .poll(
        async () => {
          finalTask = await get(yielded.id);
          return (
            JSON.stringify(finalTask.artifacts).includes("A2A_FINAL_AFTER_YIELD") ||
            outboundFailure()
          );
        },
        { timeout: 20_000 },
      )
      .toBe(true);
    process.stdout.write(
      `A2A_PROOF ${JSON.stringify({ mode, control: controlTask, beforeChild, finalTask, steps, outboundFailure: outboundFailure() })}\n`,
    );
    expect(provider.errors).toEqual([]);
    expect(controlTask).toMatchObject(completed("A2A_CONTROL_ANSWER"));
    expect(beforeChild).toMatchObject({ id: yielded.id, status: { state: "TASK_STATE_WORKING" } });
    expect(finalTask).toMatchObject({ id: yielded.id, ...completed("A2A_FINAL_AFTER_YIELD") });
    expect(outboundFailure()).toBe(false);
  },
);

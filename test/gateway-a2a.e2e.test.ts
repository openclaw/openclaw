import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { startQaMockOpenAiServer } from "../extensions/qa-lab/api.js";
import type { OpenClawConfig } from "../src/config/types.openclaw.js";
import { createTrackedProvider } from "../src/gateway/test-helpers.tracked-provider.js";
import { connectRestartClient, writeRestartToolCall } from "./gateway-restart.test-support.js";
import { createOpenAiResponsesModelConfig } from "./helpers/openai-responses-model-fixture.js";
import { writeOpenAiResponsesText } from "./helpers/openai-responses-sse.js";
import { createOpenClawTestInstance } from "./helpers/openclaw-test-instance.js";
import { createDeferred } from "./helpers/promise.js";
import { runQaGatewayFixture } from "./helpers/qa-gateway-cleanup.js";

async function createA2aGateway(
  baseUrl: string,
  tools: NonNullable<OpenClawConfig["tools"]>,
  messages?: OpenClawConfig["messages"],
  signal?: AbortSignal,
) {
  const gateway = await createOpenClawTestInstance({
    name: "a2a-correlated-replies",
    signal,
    config: {
      ...createOpenAiResponsesModelConfig({
        baseUrl: baseUrl.replace(/\/v1$/, ""),
        providerId: "a2a-proof",
        modelId: "a2a-proof",
        reasoning: false,
        toolProfile: tools.profile ?? "minimal",
      }),
      plugins: { allow: ["a2a", "openai"], slots: { memory: "none" } },
      tools,
      messages,
      channels: {
        a2a: {
          enabled: true,
          replyTimeoutMs: 5000,
          rateLimitPerMinute: 0,
          peers: {
            hermes: { token: "a2a-hermes-test-token" },
            crew: { token: "a2a-crew-test-token" },
          },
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
  const request = (method: string, params: unknown, token = "a2a-hermes-test-token") =>
    fetch(`http://127.0.0.1:${gateway.port}/a2a/v1`, {
      method: "POST",
      signal,
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: randomUUID(), method, params }),
    });
  return { gateway, request };
}

test("A2A correlates tasks under message-tool-only policy", async ({ onTestFinished }) => {
  const model = await startQaMockOpenAiServer({ modelRefs: ["a2a-proof/a2a-proof"] });
  let cleanupGateway = async () => {};
  onTestFinished(() => runQaGatewayFixture(cleanupGateway, () => model.stop()));
  const { gateway, request: rpc } = await createA2aGateway(
    model.baseUrl,
    { profile: "minimal", alsoAllow: ["message"] },
    { visibleReplies: "message_tool" },
  );
  cleanupGateway = () => gateway.cleanup();
  await gateway.startGateway();
  expect((await rpc("GetTask", { id: "unknown" }, "wrong-token")).status).toBe(401);

  const contextId = "shared-peer-context";
  const completeTask = async (peer: string) => {
    const token = `a2a-${peer}-test-token`;
    const text = `A2A-${peer.toUpperCase()}-COMPLETE`;
    const response = await rpc(
      "SendMessage",
      {
        message: {
          messageId: randomUUID(),
          contextId,
          role: "ROLE_USER",
          parts: [{ text: `Reply exactly \`${text}\`` }],
        },
        configuration: { returnImmediately: true },
      },
      token,
    );
    expect(response.status).toBe(200);
    const accepted = await response.json();
    expect(accepted.result.task.status.state).toBe("TASK_STATE_WORKING");
    const taskId = accepted.result.task.id;
    await expect
      .poll(async () => (await (await rpc("GetTask", { id: taskId }, token)).json()).result, {
        timeout: 30_000,
      })
      .toMatchObject({
        id: taskId,
        contextId,
        status: { state: "TASK_STATE_COMPLETED" },
        artifacts: [{ parts: [{ text }] }],
      });
    return taskId;
  };
  const [hermesTask, crewTask] = await Promise.all([completeTask("hermes"), completeTask("crew")]);
  expect(hermesTask).not.toBe(crewTask);
  const denied = await rpc("GetTask", { id: hermesTask }, "a2a-crew-test-token");
  expect(await denied.json()).toMatchObject({ error: { code: -32001 } });
}, 120_000);

test(
  "A2A settles the original task after direct and queued yields and requester reset",
  { timeout: 120_000 },
  async ({ signal, onTestFinished }) => {
    let mode: "direct" | "queued" | "reset" = "direct";
    let childRelease = createDeferred();
    let queueRelease = createDeferred();
    let queueStarted = createDeferred();
    const steps: string[] = [];
    let sequence = 0;
    const events: Array<{ event: string; payload?: unknown }> = [];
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
          reply("A2A_CONTROL_ANSWER");
        } else if (input.includes("A2A_CHILD_REQUEST") && !input.includes("A2A_ROOT_REQUEST")) {
          steps.push("child held");
          await childRelease.promise;
          steps.push("child answered");
          reply("A2A_CHILD_DONE");
        } else if (input.includes("A2A_CHILD_DONE")) {
          expect(body.tools.map((tool) => tool.name)).toContain("message");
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
    const { gateway, request } = await createA2aGateway(
      await provider.listen(),
      {
        profile: "full",
        allow: ["sessions_spawn", "sessions_yield", "message"],
        codeMode: false,
        toolSearch: false,
      },
      { queue: { mode: "followup" }, visibleReplies: "message_tool" },
      signal,
    );
    cleanupGateway = () => gateway.cleanup();
    await gateway.startGateway();
    const client = await connectRestartClient(
      gateway,
      { onEvent: (event) => events.push(event) },
      signal,
    );
    cleanupGateway = () =>
      runQaGatewayFixture(
        () => client.stopAndWait({ timeoutMs: 1000 }),
        () => gateway.cleanup(),
      );
    expect(await client.request("sessions.subscribe", {})).toMatchObject({ subscribed: true });
    const rpc = async (method: string, params: unknown) => {
      const response = await request(method, params);
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.error).toBeUndefined();
      return body.result;
    };
    const get = (id: string) => rpc("GetTask", { id });
    const send = async (text: string, contextId: string = mode) =>
      (
        await rpc("SendMessage", {
          message: {
            messageId: randomUUID(),
            contextId,
            role: "ROLE_USER",
            parts: [{ text }],
          },
        })
      ).task;
    const completed = (text: string) => ({
      status: { state: "TASK_STATE_COMPLETED" },
      artifacts: [{ parts: [{ text }] }],
    });
    for (mode of ["direct", "queued", "reset"] as const) {
      childRelease = createDeferred();
      queueRelease = createDeferred();
      queueStarted = createDeferred();
      steps.length = 0;
      events.length = 0;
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
      const controlTask = await get((await controlRequest).id);
      expect(controlTask).toMatchObject(completed("A2A_CONTROL_ANSWER"));
      const { sessions: rows } = await client.request<{
        sessions: Array<{ key: string; spawnedBy?: string }>;
      }>("sessions.list", { limit: 100, includeUnknown: true, excludeSubagents: false });
      const root = rows.find((row) => row.key.includes(":a2a:") && row.key.endsWith(`:${mode}`))!;
      expect(root).toBeDefined();
      await client.request("sessions.messages.subscribe", {
        key: root.key,
        subscriptionId: root.key,
      });
      const runFor = (key: string) => {
        const matched = events.findLast((event) => {
          const payload = event.payload as { sessionKey?: string; phase?: string } | undefined;
          return (
            event.event === "sessions.changed" &&
            payload?.sessionKey === key &&
            ["start", "model"].includes(payload.phase ?? "")
          );
        });
        const payload = matched?.payload as { runId: string } | undefined;
        expect(payload?.runId).toBeTruthy();
        return payload!.runId;
      };
      const rootRunId = runFor(root.key);
      const paused = await client.request("agent.wait", { runId: rootRunId, timeoutMs: 20_000 });
      expect(paused).toMatchObject({ status: "ok", yielded: true, livenessState: "paused" });
      expect(await get(yielded.id)).toMatchObject({
        id: yielded.id,
        status: { state: "TASK_STATE_WORKING" },
      });
      if (mode === "reset") {
        const children = rows.filter((row) => row.spawnedBy === root.key);
        expect(children).toHaveLength(1);
        const childRunId = runFor(children[0]!.key);
        const reset = await client.request<{
          ok: boolean;
          key: string;
          entry: { lifecycleRevision: string };
        }>("sessions.reset", { key: root.key, reason: "reset" });
        expect(reset).toMatchObject({ ok: true, key: root.key });
        expect(reset.entry.lifecycleRevision).toEqual(expect.any(String));
        const childEnd = await client.request("agent.wait", {
          runId: childRunId,
          timeoutMs: 10_000,
        });
        expect(childEnd).toMatchObject({ status: "error", error: "aborted" });
        const healthy = await send("A2A_CONTROL_REQUEST", "control-after-reset");
        expect(await get(healthy.id)).toMatchObject(completed("A2A_CONTROL_ANSWER"));
        let finalTask = await get(yielded.id);
        await expect
          .poll(
            async () => {
              finalTask = await get(yielded.id);
              return finalTask.status.state;
            },
            { timeout: 10_000 },
          )
          .not.toBe("TASK_STATE_WORKING");
        expect(finalTask).toMatchObject({ id: yielded.id, status: { state: "TASK_STATE_FAILED" } });
        expect(steps).not.toContain("child answered");
        expect(provider.errors).toEqual([]);
        expect(gateway.logs()).not.toContain("no url configured for outbound A2A");
        continue;
      }
      childRelease.resolve();
      await expect
        .poll(() => steps.includes("requester resumed and answered"), { timeout: 30_000 })
        .toBe(true);
      const outboundFailure = () => gateway.logs().includes("no url configured for outbound A2A");
      let finalTask = await get(yielded.id);
      await expect
        .poll(
          async () => {
            finalTask = await get(yielded.id);
            return finalTask.status.state;
          },
          { timeout: 20_000 },
        )
        .not.toBe("TASK_STATE_WORKING");
      const history = await client.request<{
        messages: Array<{ role: string; content?: unknown }>;
      }>("chat.history", { sessionKey: root.key, limit: 100 });
      const visibleFinals = history.messages.filter(
        (message) =>
          message.role === "assistant" &&
          JSON.stringify(message.content).includes("A2A_FINAL_AFTER_YIELD"),
      );
      const finalMessages = events.filter(
        (event) =>
          event.event === "session.message" &&
          JSON.stringify(event.payload).includes("A2A_FINAL_AFTER_YIELD"),
      );
      expect(provider.errors).toEqual([]);
      expect(finalTask).toMatchObject({ id: yielded.id, ...completed("A2A_FINAL_AFTER_YIELD") });
      expect(outboundFailure()).toBe(false);
      expect(visibleFinals).toHaveLength(1);
      expect(finalMessages).toHaveLength(1);
    }
  },
);

test("A2A answers the original task after each background command", async ({
  signal,
  onTestFinished,
}) => {
  const steps = ["exec", "sessions_yield", "exec", "sessions_yield", "answer"];
  let sequence = 0;
  const provider = createTrackedProvider(
    async (raw, response) => {
      const body = JSON.parse(raw) as { tools?: unknown[] };
      const step = body.tools?.length ? steps.shift() : "title";
      const ordinal = ++sequence;
      if (step === "exec" || step === "sessions_yield") {
        const args = step === "exec" ? { command: "sleep 3; echo done", yieldMs: 100 } : {};
        writeRestartToolCall(response, "a2a-command", step, args, ordinal);
        return;
      }
      writeOpenAiResponsesText(response, {
        text: step === "answer" ? "A2A_COMMAND_ANSWER" : "A2A_EXTRA_TURN",
        messageId: `msg_${ordinal}`,
        responseId: `resp_${ordinal}`,
      });
    },
    { signal },
  );
  let cleanupGateway = async () => {};
  onTestFinished(() => runQaGatewayFixture(cleanupGateway, () => provider.close()));
  const { gateway, request } = await createA2aGateway(
    await provider.listen(),
    {
      profile: "full",
      allow: ["exec", "process", "sessions_yield"],
      exec: { mode: "full" },
      codeMode: false,
      toolSearch: false,
    },
    undefined,
    signal,
  );
  cleanupGateway = () => gateway.cleanup();
  await gateway.startGateway();
  const message = {
    messageId: randomUUID(),
    contextId: "command",
    role: "ROLE_USER",
    parts: [{ text: "Run two commands, one after the other" }],
  };
  const { task } = (await (await request("SendMessage", { message })).json()).result;
  await expect
    .poll(async () => (await (await request("GetTask", { id: task.id })).json()).result, {
      timeout: 45_000,
    })
    .toMatchObject({
      status: { state: "TASK_STATE_COMPLETED" },
      artifacts: [{ parts: [{ text: "A2A_COMMAND_ANSWER" }] }],
    });
  expect(steps).toEqual([]);
  expect(provider.errors).toEqual([]);
  expect(gateway.logs()).not.toContain("no url configured for outbound A2A");
}, 120_000);

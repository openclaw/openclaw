import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { createTrackedProvider } from "../src/gateway/test-helpers.tracked-provider.js";
import { connectRestartClient, writeRestartToolCall } from "./gateway-restart.test-support.js";
import { createOpenAiResponsesModelConfig } from "./helpers/openai-responses-model-fixture.js";
import { writeOpenAiResponsesText } from "./helpers/openai-responses-sse.js";
import { createOpenClawTestInstance } from "./helpers/openclaw-test-instance.js";
import { createDeferred } from "./helpers/promise.js";
import { runQaGatewayFixture } from "./helpers/qa-gateway-cleanup.js";

test.for(["direct", "queued", "reset"] as const)(
  "A2A retains the task through subagent yield and resume (%s)",
  { timeout: 120_000 },
  async (mode, { signal, onTestFinished }) => {
    const childRelease = createDeferred();
    const queueRelease = createDeferred();
    const queueStarted = createDeferred();
    const steps: string[] = [];
    let sequence = 0;
    let childTransportClosed = false;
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
          steps.push("control answered");
          reply("A2A_CONTROL_ANSWER");
        } else if (input.includes("A2A_CHILD_REQUEST") && !input.includes("A2A_ROOT_REQUEST")) {
          response.on("close", () => {
            childTransportClosed = true;
          });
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
    const list = () =>
      client.request<{ sessions: Array<{ key: string; sessionId: string; spawnedBy?: string }> }>(
        "sessions.list",
        { limit: 100, includeUnknown: true, excludeSubagents: false },
      );
    const rows = (await list()).sessions;
    const root = rows.find((row) => row.key.includes(":a2a:") && row.key.endsWith(`:${mode}`))!;
    expect(root).toBeDefined();
    await client.request("sessions.messages.subscribe", {
      key: root.key,
      subscriptionId: root.key,
    });
    if (mode === "reset") {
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
      const children = rows.filter((row) => row.spawnedBy === root.key);
      expect(children).toHaveLength(1);
      const childRunId = runFor(children[0]!.key);
      const reset = await client.request<{
        ok: boolean;
        key: string;
        entry: { sessionId: string; lifecycleRevision: string };
      }>("sessions.reset", { key: root.key, reason: "reset" });
      expect(reset).toMatchObject({ ok: true, key: root.key });
      expect(reset.entry.lifecycleRevision).toEqual(expect.any(String));
      expect(reset.entry.sessionId).toBe(root.sessionId);
      expect((await list()).sessions.find((row) => row.key === root.key)?.sessionId).toBe(
        reset.entry.sessionId,
      );
      await expect.poll(() => childTransportClosed, { timeout: 10_000 }).toBe(true);
      const childEnd = await client.request("agent.wait", { runId: childRunId, timeoutMs: 10_000 });
      expect(childEnd).toMatchObject({ status: "error", error: "aborted" });
      const healthy = await send("A2A_CONTROL_REQUEST", "control-after-reset");
      expect(await get(healthy.id)).toMatchObject(completed("A2A_CONTROL_ANSWER"));
      let finalTask = await get(yielded.id);
      try {
        await expect
          .poll(
            async () => {
              finalTask = await get(yielded.id);
              return finalTask.status.state;
            },
            { timeout: 10_000 },
          )
          .not.toBe("TASK_STATE_WORKING");
      } finally {
        process.stdout.write(
          `A2A_RESET_PROOF ${JSON.stringify({ mode, control: controlTask, beforeChild, rootRunId, paused, reset, childEnd, childTransportClosed, healthy, finalTask, steps })}\n`,
        );
      }
      expect(finalTask).toMatchObject({ id: yielded.id, status: { state: "TASK_STATE_FAILED" } });
      expect(steps).not.toContain("child answered");
      expect(provider.errors).toEqual([]);
      expect(gateway.logs()).not.toContain("no url configured for outbound A2A");
      return;
    }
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
    const history = await client.request<{ messages: Array<{ role: string; content?: unknown }> }>(
      "chat.history",
      { sessionKey: root.key, limit: 100 },
    );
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
    const finalEvents = events.filter((event) => {
      const payload = event.payload as { sessionKey?: string; runId?: string } | undefined;
      return payload?.sessionKey === root.key && payload.runId?.startsWith("announce:");
    });
    process.stdout.write(
      `A2A_PROOF ${JSON.stringify({ mode, control: controlTask, beforeChild, finalTask, steps, outboundFailure: outboundFailure(), history, finalMessages, finalEvents })}\n`,
    );
    expect(provider.errors).toEqual([]);
    expect(controlTask).toMatchObject(completed("A2A_CONTROL_ANSWER"));
    expect(beforeChild).toMatchObject({ id: yielded.id, status: { state: "TASK_STATE_WORKING" } });
    expect(finalTask).toMatchObject({ id: yielded.id, ...completed("A2A_FINAL_AFTER_YIELD") });
    expect(outboundFailure()).toBe(false);
    expect(visibleFinals).toHaveLength(1);
    expect(finalMessages).toHaveLength(1);
    expect(finalEvents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          event: "agent",
          payload: expect.objectContaining({
            stream: "lifecycle",
            data: expect.objectContaining({ phase: "end" }),
          }),
        }),
        expect.objectContaining({
          event: "chat",
          payload: expect.objectContaining({ state: "final" }),
        }),
        expect.objectContaining({
          event: "sessions.changed",
          payload: expect.objectContaining({ phase: "end" }),
        }),
      ]),
    );
  },
);

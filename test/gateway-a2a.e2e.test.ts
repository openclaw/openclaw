import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { startQaMockOpenAiServer } from "../extensions/qa-lab/api.js";
import type { OpenClawConfig } from "../src/config/types.openclaw.js";
import { createTrackedProvider } from "../src/gateway/test-helpers.tracked-provider.js";
import { captureEnv } from "../src/test-utils/env.js";
import { connectRestartClient, writeRestartToolCall } from "./gateway-restart.test-support.js";
import { createOpenAiResponsesModelConfig } from "./helpers/openai-responses-model-fixture.js";
import { writeOpenAiResponsesText } from "./helpers/openai-responses-sse.js";
import { createOpenClawTestInstance } from "./helpers/openclaw-test-instance.js";
import { createDeferred, withinTest } from "./helpers/promise.js";
import { runQaGatewayFixture } from "./helpers/qa-gateway-cleanup.js";

async function createA2aGateway(
  baseUrl: string,
  tools: NonNullable<OpenClawConfig["tools"]>,
  messages?: OpenClawConfig["messages"],
  signal?: AbortSignal,
  streamingPeer = false,
) {
  const modelConfig = createOpenAiResponsesModelConfig({
    baseUrl: baseUrl.replace(/\/v1$/, ""),
    providerId: "a2a-proof",
    modelId: "a2a-proof",
    reasoning: false,
    toolProfile: tools.profile ?? "minimal",
  });
  const gateway = await createOpenClawTestInstance({
    name: "a2a-correlated-replies",
    signal,
    config: {
      ...modelConfig,
      agents: streamingPeer
        ? {
            ...modelConfig.agents,
            defaults: { ...modelConfig.agents?.defaults, blockStreamingDefault: "on" },
          }
        : modelConfig.agents,
      plugins: { allow: ["a2a", "openai"], slots: { memory: "none" } },
      tools,
      messages,
      channels: {
        a2a: {
          enabled: true,
          replyTimeoutMs: 5000,
          rateLimitPerMinute: 0,
          peers: {
            hermes: {
              token: "a2a-hermes-test-token",
              ...(streamingPeer ? { url: `${baseUrl}/peer` } : {}),
            },
            crew: { token: "a2a-crew-test-token" },
          },
        },
      },
    },
    env: {
      HTTP_PROXY: undefined,
      HTTPS_PROXY: undefined,
      ALL_PROXY: undefined,
      http_proxy: undefined,
      https_proxy: undefined,
      all_proxy: undefined,
      OPENCLAW_PROXY_URL: undefined,
      NO_PROXY: "127.0.0.1,localhost,::1",
      no_proxy: "127.0.0.1,localhost,::1",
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
  const proxyEnv = captureEnv(["HTTPS_PROXY"]);
  onTestFinished(() => proxyEnv.restore());
  process.env.HTTPS_PROXY = "socks5://proxy.example.test:1080";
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

test.for([
  "a2a",
  "command-exit",
  "command-exit-overlap",
  "command-exit-yield",
  "command-exit-stream",
] as const)(
  "A2A settles messages steered into A2A and command-exit turns (%s)",
  { timeout: 120_000 },
  async (mode, { signal, onTestFinished }) => {
    let phase: "start" | "yield" | "wake" | "answer" | "collect" | "yield-again" | "second-wake" =
      "start";
    const nextBackgroundRelease = createDeferred();
    const resumedAgain = createDeferred();
    const overlappingInputsConsumed = createDeferred();
    const consumedJoins = new Set<string>();
    const backgroundRelease = createDeferred();
    const foregroundRelease = createDeferred();
    const foregroundStarted = createDeferred();
    const yieldRequested = createDeferred();
    const steeringAccepted = createDeferred();
    let outboundReplies = 0;
    const answer =
      mode === "command-exit-stream"
        ? Array.from(
            { length: 18 },
            (_, index) =>
              `A2A_JOIN_ANSWER: Part ${index + 1} confirms that the background command finished and its result is available to the requesting agent.`,
          ).join("\n\n")
        : "A2A_JOIN_ANSWER";
    let activeKey = "";
    const events: Array<{ event: string; payload?: unknown }> = [];
    let sequence = 0;
    let baseUrl = "";
    const command = (gate: string) =>
      `node -e "fetch('${baseUrl}/${gate}').then(r => r.text()).then(console.log)"`;
    const provider = createTrackedProvider(
      async (raw, response, request) => {
        if (request.url === "/v1/peer") {
          const body = JSON.parse(raw) as { id: string; method: string };
          expect(body.method).toBe("SendMessage");
          outboundReplies++;
          response.setHeader("content-type", "application/json");
          response.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: { task: { id: `peer-receipt-${outboundReplies}` } },
            }),
          );
          return;
        }
        if (request.url === "/v1/second-background") {
          await nextBackgroundRelease.promise;
          response.end("A2A_SECOND_BACKGROUND_DONE");
          return;
        }
        if (request.url === "/v1/background") {
          await backgroundRelease.promise;
          response.end("A2A_BACKGROUND_DONE");
          return;
        }
        if (request.url === "/v1/foreground") {
          foregroundStarted.resolve();
          await foregroundRelease.promise;
          response.end("A2A_FOREGROUND_DONE");
          return;
        }
        const body = JSON.parse(raw) as { input?: unknown[]; tools?: Array<{ name?: string }> };
        const input = JSON.stringify(body.input ?? []);
        if (mode === "command-exit-overlap") {
          for (const marker of ["A2A_JOIN_REQUEST_FIRST", "A2A_JOIN_REQUEST_SECOND"]) {
            if (input.includes(marker)) {
              consumedJoins.add(marker);
            }
          }
          if (consumedJoins.size === 2) {
            overlappingInputsConsumed.resolve();
          }
        }
        const ordinal = ++sequence;
        const reply = (text: string) =>
          writeOpenAiResponsesText(response, {
            text,
            messageId: `msg_${ordinal}`,
            responseId: `resp_${ordinal}`,
          });
        const call = (name: string, args: object) => {
          expect(body.tools?.map((tool) => tool.name)).toContain(name);
          writeRestartToolCall(response, "a2a-steer", name, args, ordinal);
        };
        if (!body.tools?.length) {
          reply("A2A steering proof");
        } else if (phase === "start") {
          expect(input.includes("A2A_INITIAL_REQUEST")).toBe(true);
          phase = mode === "a2a" ? "answer" : "yield";
          call("exec", {
            command: command(mode === "a2a" ? "foreground" : "background"),
            yieldMs: mode === "a2a" ? 120_000 : 1000,
            replyOnExit: mode !== "a2a",
          });
        } else if (phase === "yield") {
          phase = "wake";
          yieldRequested.resolve();
          call("sessions_yield", { acknowledgment: "A2A_WAITING_FOR_COMMAND" });
        } else if (phase === "yield-again") {
          phase = "second-wake";
          call("sessions_yield", { acknowledgment: "A2A_WAITING_FOR_SECOND_COMMAND" });
        } else if (phase === "second-wake") {
          if (!input.includes("A2A_SECOND_BACKGROUND_DONE")) {
            expect(input.includes("Your last turn with this result failed.")).toBe(true);
            expect(input.includes("A2A_BACKGROUND_DONE")).toBe(true);
            expect(input.includes("A2A_JOIN_REQUEST")).toBe(true);
            reply("NO_REPLY");
            return;
          }
          expect(input.includes("A2A_SECOND_BACKGROUND_DONE")).toBe(true);
          expect(input.includes("A2A_JOIN_REQUEST")).toBe(true);
          resumedAgain.resolve();
          reply(answer);
        } else if (phase === "wake") {
          expect(input.includes("A2A_BACKGROUND_DONE")).toBe(true);
          phase = "answer";
          call("exec", { command: command("foreground"), yieldMs: 120_000 });
        } else {
          expect(input.includes("A2A_JOIN_REQUEST")).toBe(true);
          if (!input.includes("A2A_FOREGROUND_DONE")) {
            phase = "collect";
            const sessionId = Array.from(input.matchAll(/\(session ([^,)]+)/gu)).at(-1)?.[1];
            expect(sessionId).toBeTruthy();
            call("process", { action: "poll", sessionId, timeout: 30_000 });
          } else {
            expect(input.includes("A2A_FOREGROUND_DONE")).toBe(true);
            if (mode === "command-exit-overlap") {
              expect(input.includes("A2A_JOIN_REQUEST_FIRST")).toBe(true);
              expect(input.includes("A2A_JOIN_REQUEST_SECOND")).toBe(true);
            }
            if (mode === "command-exit-yield") {
              phase = "yield-again";
              call("exec", {
                command: command("second-background"),
                yieldMs: 1000,
                replyOnExit: true,
              });
            } else {
              reply(answer);
            }
          }
        }
      },
      { signal },
    );
    let cleanupGateway = async () => {};
    onTestFinished(() =>
      runQaGatewayFixture(
        async () => {
          backgroundRelease.resolve();
          foregroundRelease.resolve();
          nextBackgroundRelease.resolve();
        },
        cleanupGateway,
        () => provider.close(),
      ),
    );
    baseUrl = await provider.listen();
    const { gateway, request } = await createA2aGateway(
      baseUrl,
      {
        profile: "full",
        allow: ["exec", "process", "sessions_yield"],
        exec: { mode: "full" },
        codeMode: false,
        toolSearch: false,
      },
      undefined,
      signal,
      mode === "command-exit-stream",
    );
    cleanupGateway = () => gateway.cleanup();
    await gateway.startGateway();
    const client = await connectRestartClient(
      gateway,
      {
        onEvent: (event) => {
          events.push(event);
          const payload = event.payload as { sessionKey?: string; reason?: string } | undefined;
          if (
            event.event === "sessions.changed" &&
            payload?.sessionKey === activeKey &&
            payload.reason === "agent.input.steering"
          ) {
            steeringAccepted.resolve();
          }
        },
      },
      signal,
    );
    cleanupGateway = () =>
      runQaGatewayFixture(
        () => client.stopAndWait({ timeoutMs: 1000 }),
        () => gateway.cleanup(),
      );
    await client.request("sessions.subscribe", {});
    const rpc = async (method: string, params: unknown) => {
      const response = await request(method, params);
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
          configuration: { returnImmediately: true },
        })
      ).task;
    const completed = {
      status: { state: "TASK_STATE_COMPLETED" },
      artifacts: [{ parts: [{ text: answer }] }],
    };
    const failed = { status: { state: "TASK_STATE_FAILED" }, artifacts: [] };
    const first = await send("A2A_INITIAL_REQUEST");
    await withinTest(mode === "a2a" ? foregroundStarted.promise : yieldRequested.promise, signal);
    const { sessions } = await client.request<{ sessions: Array<{ key: string }> }>(
      "sessions.list",
      { limit: 100 },
    );
    const key = sessions.find(
      (row) => row.key.includes(":a2a:") && row.key.endsWith(`:${mode}`),
    )!.key;
    activeKey = key;
    const runFor = () => {
      const lifecycle = events.findLast((event) => {
        const payload = event.payload as { sessionKey?: string; phase?: string } | undefined;
        return (
          event.event === "sessions.changed" &&
          payload?.sessionKey === key &&
          ["start", "model"].includes(payload.phase ?? "")
        );
      });
      const payload = lifecycle?.payload as { runId: string } | undefined;
      expect(payload?.runId).toBeTruthy();
      return payload!.runId;
    };
    const firstRun = runFor();
    if (mode !== "a2a") {
      expect(
        await client.request("agent.wait", { runId: firstRun, timeoutMs: 20_000 }),
      ).toMatchObject({ status: "ok", yielded: true });
      backgroundRelease.resolve();
      await withinTest(foregroundStarted.promise, signal);
    }
    const consumingRun = runFor();
    if (mode !== "a2a") {
      expect(consumingRun).not.toBe(firstRun);
    }
    const joins =
      mode === "command-exit-overlap"
        ? await Promise.all([send("A2A_JOIN_REQUEST_FIRST"), send("A2A_JOIN_REQUEST_SECOND")])
        : [await send("A2A_JOIN_REQUEST")];
    const second = joins[0]!;
    if (mode !== "command-exit-overlap") {
      expect(second.status.state).toBe("TASK_STATE_WORKING");
    }
    await withinTest(steeringAccepted.promise, signal);
    if (mode === "command-exit-overlap") {
      await withinTest(overlappingInputsConsumed.promise, signal);
    }
    foregroundRelease.resolve();
    const terminal = await client.request<{ status: string }>("agent.wait", {
      runId: consumingRun,
      timeoutMs: 20_000,
    });
    expect(terminal.status).toBe("ok");
    if (mode === "command-exit-yield") {
      expect(terminal).toMatchObject({ yielded: true });
      await expect.poll(() => get(second.id)).toMatchObject(failed);
      nextBackgroundRelease.resolve();
      await withinTest(resumedAgain.promise, signal);
      const resumedRun = runFor();
      expect(resumedRun).not.toBe(consumingRun);
      expect(
        await client.request("agent.wait", { runId: resumedRun, timeoutMs: 20_000 }),
      ).toMatchObject({ status: "ok" });
    }
    const history = await client.request<{
      messages: Array<{ role: string; content?: unknown }>;
    }>("chat.history", { sessionKey: key, limit: 100 });
    const finals = history.messages.filter(
      (message) =>
        message.role === "assistant" && JSON.stringify(message.content).includes("A2A_JOIN_ANSWER"),
    );
    expect(finals).toHaveLength(1);
    expect(JSON.stringify(history.messages)).toContain("A2A_FOREGROUND_DONE");
    expect(provider.errors).toEqual([]);
    const tasks = mode === "a2a" ? [first, ...joins] : joins;
    await expect
      .poll(() => Promise.all(tasks.map((task) => get(task.id))), { timeout: 3000 })
      .toMatchObject(
        tasks.map((task) =>
          Object.assign({ id: task.id }, mode === "command-exit-yield" ? failed : completed),
        ),
      );
    if (mode === "command-exit-stream") {
      expect(outboundReplies).toBe(0);
    }
    if (mode !== "command-exit-yield") {
      expect(gateway.logs()).not.toContain("no url configured for outbound A2A");
    }
  },
);

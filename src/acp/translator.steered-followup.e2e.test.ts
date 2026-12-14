import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { addAbortListener } from "node:events";
import { createServer } from "node:http";
import { Readable, Writable } from "node:stream";
import {
  PROTOCOL_VERSION,
  client as createClientApp,
  methods,
  ndJsonStream,
} from "@agentclientprotocol/sdk";
import { expectDefined } from "@openclaw/normalization-core";
import { expect, it } from "vitest";
import {
  closeHttpServer,
  listenLoopback,
} from "../../test/helpers/gateway-integration-fixtures.js";
import { createOpenAiResponsesModelConfig } from "../../test/helpers/openai-responses-model-fixture.js";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import {
  createOpenClawTestInstance,
  type OpenClawTestInstance,
} from "../../test/helpers/openclaw-test-instance.js";
import { createDeferredCore } from "../shared/deferred.js";

const modelId = "gpt-acp-steered-followup";
const modelRef = `mock-openai/${modelId}`;
const FOLLOW_UP = "Follow-up question PELICAN";
const FIRST_ANSWER = "Initial answer.";
const STEERED_ANSWER = "Steered reply: PELICAN.";

it(
  "keeps a steered follow-up prompt active until the consuming run replies",
  { timeout: 180_000 },
  async ({ signal }) => {
    let instance: OpenClawTestInstance | undefined;
    let acpProcess: ChildProcessWithoutNullStreams | undefined;
    let acpClosed = Promise.resolve();
    const releaseFirst = createDeferredCore<void>();
    const requestBodies: string[] = [];
    const provider = createServer((request, response) => {
      if (request.method !== "POST" || request.url !== "/v1/responses") {
        request.resume();
        response.writeHead(404).end();
        return;
      }
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        requestBodies.push(body);
        const index = requestBodies.length;
        const reply = () =>
          writeOpenAiResponsesText(response, {
            text: body.includes(FOLLOW_UP) ? STEERED_ANSWER : FIRST_ANSWER,
            messageId: `msg_${index}`,
            responseId: `resp_${index}`,
          });
        if (index === 1) {
          void releaseFirst.promise.then(reply);
        } else {
          reply();
        }
      });
    });

    try {
      const providerUrl = await listenLoopback(provider);
      const config = createOpenAiResponsesModelConfig({
        baseUrl: providerUrl,
        providerId: "mock-openai",
        modelId,
        reasoning: false,
        toolProfile: "full",
      });
      const defaults = expectDefined(config.agents?.defaults, "provider fixture agent defaults");
      defaults.workspace = process.cwd();
      defaults.models = { [modelRef]: { params: { transport: "sse", openaiWsWarmup: false } } };
      config.tools = { ...config.tools, codeMode: { enabled: false }, toolSearch: false };
      config.messages = { queue: { mode: "steer", debounceMs: 0 } };
      instance = await createOpenClawTestInstance({
        name: "acp-steered-followup",
        config,
        env: {
          OPENCLAW_TEST_MINIMAL_GATEWAY: "0",
          OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
        },
      });
      await instance.startGateway();

      const sessionKey = `agent:main:acp-steered-followup-${process.pid}`;
      const consumingRunId = `consuming-${process.pid}`;
      const started = await instance.cli([
        "gateway",
        "call",
        "chat.send",
        "--json",
        "--params",
        JSON.stringify({
          sessionKey,
          message: "Start the first turn.",
          idempotencyKey: consumingRunId,
        }),
      ]);
      expect(started.code, started.stderr).toBe(0);
      await expect.poll(() => requestBodies.length, { timeout: 60_000, interval: 25 }).toBe(1);

      const child = spawn(process.execPath, [...(await instance.entrypoint()), "acp"], {
        cwd: process.cwd(),
        env: instance.env,
        stdio: ["pipe", "pipe", "pipe"],
      });
      acpProcess = child;
      acpClosed = new Promise<void>((resolve) => {
        child.once("close", () => resolve());
      });
      const timeline: string[] = [];
      // SAFETY: Node and DOM ReadableStream types describe the same runtime object here.
      const output = Readable.toWeb(child.stdout) as Parameters<typeof ndJsonStream>[1];
      const { agent } = createClientApp()
        .onNotification(methods.client.session.update, ({ params: { update } }) => {
          if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
            timeline.push(update.content.text);
          }
        })
        .onRequest(methods.client.session.requestPermission, () => ({
          outcome: { outcome: "cancelled" },
        }))
        .connect(ndJsonStream(Writable.toWeb(child.stdin), output));
      await agent.request(methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION });
      const session = await agent.request(methods.agent.session.new, {
        cwd: process.cwd(),
        mcpServers: [],
        _meta: { sessionKey },
      });
      const prompt = agent
        .request(methods.agent.session.prompt, {
          sessionId: session.sessionId,
          prompt: [{ type: "text", text: FOLLOW_UP }],
        })
        .then(({ stopReason }) => {
          timeline.push(`<${stopReason}>`);
        });

      const readHistory = async () => {
        const history = await expectDefined(instance, "test instance").cli([
          "gateway",
          "call",
          "chat.history",
          "--json",
          "--params",
          JSON.stringify({ sessionKey, limit: 20 }),
        ]);
        expect(history.code, history.stderr).toBe(0);
        return (JSON.parse(history.stdout) as { messages: Record<string, unknown>[] }).messages;
      };
      const hasFollowUp = (messages: Record<string, unknown>[]) =>
        messages.some(
          (message) =>
            message.role === "user" && JSON.stringify(message.content).includes(FOLLOW_UP),
        );
      await expect
        .poll(async () => hasFollowUp(await readHistory()), { timeout: 60_000, interval: 250 })
        .toBe(true);
      releaseFirst.resolve();
      await prompt;

      const messages = await readHistory();
      expect(
        messages.find(
          (message) =>
            message.role === "user" && JSON.stringify(message.content).includes(FOLLOW_UP),
        )?.["__openclaw"],
      ).toMatchObject({ steerTargetRunId: consumingRunId });
      expect(
        timeline.join(""),
        JSON.stringify(
          messages.map((message) => [message.role, message.content, message["__openclaw"]]),
        ),
      ).toBe(`${STEERED_ANSWER}<end_turn>`);
    } finally {
      releaseFirst.resolve();
      provider.closeAllConnections();
      if (acpProcess && acpProcess.exitCode === null && acpProcess.signalCode === null) {
        const child = acpProcess;
        using _ = addAbortListener(signal, () => child.kill("SIGKILL"));
        child.stdin.end();
        await acpClosed;
      }
      await instance?.cleanup();
      await closeHttpServer(provider);
    }
  },
);

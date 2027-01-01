import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { writeToolCall } from "../src/gateway/gateway-provider-fixture.test-support.js";
import { createSubagentModelConfig } from "../src/gateway/server.subagent-stop-settlement.product.test-support.js";
import { readSentTo, sentSessionMessages } from "../ui/src/lib/chat/sent-session-messages.js";
import {
  connectRestartClient,
  restartResumeEnv,
  restartToolNames,
} from "./gateway-restart.test-support.js";
import { connectGatewayStatusClient } from "./helpers/gateway-e2e-harness.js";
import { readRequestText } from "./helpers/gateway-integration-fixtures.js";
import { startOpenAiResponsesModelServer } from "./helpers/openai-responses-model-fixture.js";
import {
  isCompletionCheckRequest,
  writeOpenAiResponsesText,
} from "./helpers/openai-responses-sse.js";
import { createOpenClawTestInstance } from "./helpers/openclaw-test-instance.js";
import { createDeferred } from "./helpers/promise.js";

const TEXT = "MESSAGE-BEFORE-THE-STOP";

it.skipIf(process.platform === "win32").each(["direct", "wrapped", "unreadable"])(
  "settles a send whose Gateway was killed after the message arrived: %s call",
  { timeout: 300_000 },
  async (shape) => {
    const sender = shape === "unreadable" ? "agent:main:dashboard:sender" : "agent:main:sender";
    const receiverAgent = shape === "unreadable" ? "other" : "main";
    const receiver = `agent:${receiverAgent}:receiver`;
    const arrived = createDeferred();
    let stopped = false;
    let calls = 0;
    const resumed: string[] = [];
    let seen: string[] = [];
    const model = await startOpenAiResponsesModelServer({
      modelId: "hard-stop",
      bindError: "Expected isolated model",
      onRequest: async (request, response) => {
        const body = await readRequestText(request);
        seen.push(
          `${new Date().toISOString()} task=${body.includes("SENDER-TASK")} text=${body.includes(TEXT)} tools=${restartToolNames(JSON.parse(body)).length} check=${isCompletionCheckRequest(body)}`,
        );
        const reply = (text: string) => {
          if (!response.destroyed) {
            writeOpenAiResponsesText(response, {
              text,
              messageId: `msg_${randomUUID()}`,
              responseId: `resp_${randomUUID()}`,
            });
          }
        };
        if (isCompletionCheckRequest(body) || restartToolNames(JSON.parse(body)).length === 0) {
          reply("Title");
          return;
        }
        if (body.includes("SENDER-TASK")) {
          calls++;
          if (calls === 1) {
            const args = {
              sessionKey: receiver,
              message: TEXT,
              mode: "followup",
              timeoutSeconds: 120,
            };
            const dispatcher = restartToolNames(JSON.parse(body)).find((name) =>
              ["dispatch_action", "tool_call"].includes(name),
            );
            if (shape === "wrapped") {
              assert(dispatcher);
              writeToolCall(response, dispatcher, { id: "sessions_send", args });
            } else {
              writeToolCall(response, "sessions_send", args);
            }
            return;
          }
          resumed.push(body);
          reply("Sender done.");
          return;
        }
        if (body.includes(TEXT) && !stopped) {
          arrived.resolve();
          return;
        }
        reply("Receiver done.");
      },
    });
    const config = createSubagentModelConfig("", {
      baseUrl: `${model.baseUrl}/v1`,
      modelId: "hard-stop",
      runtime: true,
    });
    delete config.agents!.defaults!.workspace;
    if (shape === "unreadable") {
      config.agents!.entries = { main: {}, other: {} };
    }
    config.tools = {
      ...config.tools,
      sessions: { visibility: "all" },
      agentToAgent: { enabled: true, allow: ["*"] },
      toolSearch: shape === "wrapped" && { enabled: true, mode: "tools" },
    };
    const instance = await createOpenClawTestInstance({
      name: "session-send-hard-stop",
      config: config as Record<string, unknown>,
      env: shape === "unreadable" ? restartResumeEnv : { OPENCLAW_TEST_MINIMAL_GATEWAY: "0" },
      startTimeoutMs: 120_000,
      stopTimeoutMs: 60_000,
    });
    let client: Awaited<ReturnType<typeof connectGatewayStatusClient>> | undefined;
    const connect = () =>
      shape === "unreadable"
        ? connectRestartClient(instance, {}, undefined, 60_000)
        : connectGatewayStatusClient(instance, 60_000);
    const requests: string[] = [];
    seen = requests;
    const within = async <T>(what: string, work: Promise<T>): Promise<T> => {
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          const read = (key: string) =>
            Promise.race([
              history(key).then(
                (messages) =>
                  messages.map((message) => (message as { role?: string }).role).join(", "),
                (error: unknown) => String(error),
              ),
              new Promise<string>((resolve) => {
                setTimeout(() => resolve("no answer"), 10_000);
              }),
            ]);
          void Promise.all([read(sender), read(receiver)]).then((chats) =>
            reject(
              new Error(
                [
                  `${what} took over 90 s`,
                  `model requests: ${requests.join(" | ")}`,
                  `sender: ${chats[0]}`,
                  `receiver: ${chats[1]}`,
                  `exit: ${instance.child?.exitCode} ${instance.child?.signalCode}`,
                  instance.logs().slice(-12_000),
                ].join("\n"),
              ),
            ),
          );
        }, 90_000);
      });
      return await Promise.race([work, late]).finally(() => clearTimeout(timer));
    };
    const history = async (sessionKey: string) =>
      (await client!.request<{ messages?: unknown[] }>("chat.history", { sessionKey })).messages ??
      [];
    const outcome = async () => {
      const project = sentSessionMessages(
        (item) => (item.message as { role?: string }).role === "user",
      );
      const card = (await history(sender))
        .flatMap((message, index) => project({ kind: "message", key: String(index), message }))
        .map((item) =>
          Object.assign({}, readSentTo(item.message), {
            text: (item.message as { content: { text: string }[] }).content[0]?.text,
          }),
        )
        .at(-1);
      const copies = (await history(receiver)).filter((message) => {
        const { role } = message as { role?: string };
        return role !== "toolResult" && JSON.stringify(message).includes(TEXT);
      }).length;
      return {
        state: card?.state,
        text: card?.text,
        to: card?.recipient?.sessionKey,
        copies,
      };
    };
    const stop = async () => {
      await client?.stopAndWait({ timeoutMs: 5_000 }).catch(() => {});
      const child = instance.child;
      assert(child);
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await within("the killed Gateway to exit", exited);
      await within("the Gateway cleanup", instance.stopGateway());
    };
    try {
      await instance.startGateway();
      client = await connect();
      await client.request("sessions.create", { key: sender, agentId: "main" });
      await client.request("sessions.create", { key: receiver, agentId: receiverAgent });
      await client.request("chat.send", {
        sessionKey: sender,
        message: "SENDER-TASK: tell the other chat.",
        idempotencyKey: randomUUID(),
        deliver: false,
      });
      let hasArrived = false;
      void arrived.promise.then(() => {
        hasArrived = true;
      });
      await within(
        "the message to arrive",
        vi.waitUntil(
          async () => {
            if (hasArrived) {
              return true;
            }
            const started = JSON.stringify(await history(sender).catch(() => []));
            if (started.includes("run-failed-before-reply")) {
              throw new Error(`The sender's own turn failed, nothing was sent: ${started}`);
            }
            return false;
          },
          { timeout: 120_000, interval: 500 },
        ),
      );
      await stop();
      stopped = true;
      if (shape === "unreadable") {
        const database = path.join(instance.state.agentDir("other"), "openclaw-agent.sqlite");
        await Promise.all(["-wal", "-shm"].map((end) => rm(database + end, { force: true })));
        await writeFile(database, "not a database ".repeat(1000));
        await instance.startGateway();
        client = await connect();
        await within(
          "the sending chat to continue",
          vi.waitUntil(() => resumed.length > 0, { timeout: 120_000, interval: 500 }),
        );
        expect(JSON.stringify(await history(sender))).not.toContain("notSent");
        return;
      }
      for (const when of ["after the start", "after another start"]) {
        await instance.startGateway();
        client = await connect();
        await vi.waitFor(
          async () => {
            expect({ when, ...(await outcome()) }).toEqual({
              when,
              state: "sent",
              text: expect.stringContaining(TEXT),
              to: receiver,
              copies: 1,
            });
          },
          { timeout: 30_000, interval: 500 },
        );
        await stop();
      }
      await instance.startGateway();
      client = await connect();
      await client.request("chat.send", {
        sessionKey: sender,
        message: "What happened to that message?",
        idempotencyKey: randomUUID(),
        deliver: false,
      });
      await vi.waitUntil(() => resumed.length > 0, { timeout: 60_000 });
      expect(resumed[0], "the sending agent sees the settled result").toMatch(
        /\\"status\\":\s*\\"accepted\\"/u,
      );
      await vi.waitFor(async () => expect((await outcome()).copies).toBe(1), {
        timeout: 30_000,
        interval: 500,
      });
    } finally {
      await client?.stopAndWait({ timeoutMs: 5_000 }).catch(() => {});
      await instance.cleanup();
      await model.close();
    }
  },
);

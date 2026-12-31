import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { readTranscriptExportSnapshotReadOnlySync } from "../src/config/sessions/session-accessor.sqlite-export-read.js";
import { writeToolCall } from "../src/gateway/gateway-provider-fixture.test-support.js";
import { createSubagentModelConfig } from "../src/gateway/server.subagent-stop-settlement.product.test-support.js";
import { openNodeSqliteDatabase } from "../src/infra/node-sqlite.js";
import { readRestartSession, restartToolNames } from "./gateway-restart.test-support.js";
import { connectGatewayStatusClient } from "./helpers/gateway-e2e-harness.js";
import { readRequestText } from "./helpers/gateway-integration-fixtures.js";
import { startOpenAiResponsesModelServer } from "./helpers/openai-responses-model-fixture.js";
import {
  isCompletionCheckRequest,
  writeOpenAiResponsesText,
} from "./helpers/openai-responses-sse.js";
import { createOpenClawTestInstance } from "./helpers/openclaw-test-instance.js";
import { createDeferred } from "./helpers/promise.js";

const WAITING = "MESSAGE-THAT-WAITED";
const STARTED = "MESSAGE-WHOSE-TURN-STARTED";

it.skipIf(process.platform === "win32").for(["followup", "steer", "steer-global"] as const)(
  "delivers a waiting message once or tells its sender once that it was dropped at restart: %s",
  { timeout: 600_000 },
  async (variant) => {
    const global = variant === "steer-global";
    const recipientAgentId = global ? "reviewer" : "main";
    const mode = global ? "steer" : variant;
    const chat = (name: string) =>
      global && name === "busy" ? "agent:reviewer:main" : `agent:main:${name}`;
    const release = createDeferred();
    let holding = true;
    let step = 0;
    let resendNotices = 0;
    let resendFailure: string | undefined;
    const sendRunIds: string[] = [];
    const requests: Array<{ busy: boolean; waiting: number; started: number }> = [];
    const count = (body: string, text: string) => body.split(text).length - 1;
    const model = await startOpenAiResponsesModelServer({
      modelId: "session-message",
      bindError: "Expected isolated model",
      onRequest: async (request, response) => {
        const body = await readRequestText(request);
        const reply = (text: string) => {
          if (!response.destroyed) {
            writeOpenAiResponsesText(response, {
              text,
              messageId: `msg_${randomUUID()}`,
              responseId: `resp_${randomUUID()}`,
            });
          }
        };
        const offersTools =
          !isCompletionCheckRequest(body) && restartToolNames(JSON.parse(body)).length > 0;
        if (!offersTools) {
          reply("Title");
          return;
        }
        if (body.includes("SENDER-TASK")) {
          step++;
          if (step === 3) {
            // The runIds sessions_send returned to the sender, in call order (busy first).
            const items: Array<{ type?: string; output?: unknown }> = JSON.parse(body).input ?? [];
            for (const item of items) {
              const output =
                typeof item.output === "string" ? item.output : JSON.stringify(item.output ?? "");
              const runId = /"runId":\s*"([^"]+)"/u.exec(output)?.[1];
              if (item.type === "function_call_output" && runId) {
                sendRunIds.push(runId);
              }
            }
          }
          if (step === 5) {
            const items: Array<{ type?: string; output?: unknown }> = JSON.parse(body).input ?? [];
            const value = items.findLast((item) => item.type === "function_call_output")?.output;
            const output = typeof value === "string" ? value : JSON.stringify(value ?? "");
            const runId = /"runId":\s*"([^"]+)"/u.exec(output)?.[1];
            if (!runId || sendRunIds.includes(runId) || !/"status":\s*"accepted"/u.test(output)) {
              resendFailure = output.includes(
                "Session communication state changed before admission",
              )
                ? "communication state changed"
                : output.includes("Gateway admission is still pending")
                  ? "admission pending"
                  : output.includes("admission")
                    ? "admission rejected"
                    : "no fresh acceptance";
            }
          }
          if (step <= 2) {
            writeToolCall(response, "sessions_send", {
              sessionKey: chat(step === 1 ? "busy" : "idle"),
              message: step === 1 ? WAITING : STARTED,
              mode: step === 1 ? mode : "followup",
              timeoutSeconds: 0,
            });
            return;
          }
          if (body.includes("RESEND-CORRECTION")) {
            resendNotices = count(body, "did not deliver a message this chat sent");
            if (step === 4) {
              writeToolCall(response, "sessions_send", {
                sessionKey: chat("busy"),
                message: WAITING,
                mode: "followup",
                timeoutSeconds: 0,
              });
              return;
            }
          }
          reply("Sent.");
          return;
        }
        requests.push({
          busy: body.includes("BUSY-TASK"),
          waiting: count(body, WAITING),
          started: count(body, STARTED),
        });
        if (holding && !(body.includes("IDLE-TASK") && !body.includes(STARTED))) {
          await release.promise;
        }
        reply("Done.");
      },
    });
    const config = createSubagentModelConfig("", {
      baseUrl: `${model.baseUrl}/v1`,
      modelId: "session-message",
      runtime: true,
    });
    delete config.agents!.defaults!.workspace;
    if (global) {
      config.session = { scope: "global" };
      config.agents!.ownership = "explicit";
      config.agents!.entries = { main: {}, reviewer: {} };
    }
    config.messages = { queue: { mode: "followup", debounceMsByChannel: { webchat: 0 } } };
    config.tools = {
      ...config.tools,
      sessions: { visibility: "all" },
      ...(global ? { agentToAgent: { enabled: true, allow: ["*"] } } : {}),
    };
    const instance = await createOpenClawTestInstance({
      name: "session-message-restart",
      config: config as Record<string, unknown>,
      env: { OPENCLAW_TEST_MINIMAL_GATEWAY: "0" },
      startTimeoutMs: 120_000,
      stopTimeoutMs: 60_000,
      gracefulShutdownTimeoutMs: 60_000,
    });
    const inputs = () => {
      const database = openNodeSqliteDatabase(
        path.join(instance.stateDir, "agents", recipientAgentId, "agent", "openclaw-agent.sqlite"),
      );
      try {
        return database
          .prepare(
            `SELECT state, end_cause, consumed_event_id IS NOT NULL AS consumed,
               message_json FROM session_pending_inputs ORDER BY seq`,
          )
          .all()
          .map((row) => {
            const input = row as {
              state: string;
              end_cause: string | null;
              consumed: number;
              message_json: string;
            };
            const text = input.message_json;
            const provenance = JSON.parse(text).provenance;
            return {
              state: input.state,
              end_cause: input.end_cause,
              consumed: input.consumed,
              kind: text.includes(WAITING)
                ? "waited"
                : text.includes(STARTED)
                  ? "started"
                  : "other",
              provenance: provenance?.sourceTool,
            };
          });
      } finally {
        database.close();
      }
    };
    const connect = () => connectGatewayStatusClient(instance, 60_000);
    let client: Awaited<ReturnType<typeof connect>> | undefined;
    const stopForRestart = async () => {
      await client?.stopAndWait({ timeoutMs: 5_000 }).catch(() => {});
      const child = instance.child;
      assert(child);
      const exited = once(child, "exit");
      expect(child.kill("SIGTERM")).toBe(true);
      await expect(exited).resolves.toEqual([0, null]);
      await instance.stopGateway();
    };
    const isNotice = (text: string) => text.includes("did not deliver a message this chat sent");
    const undeliveredNotices = async () => {
      const history = await client!.request<{ messages?: unknown[] }>("chat.history", {
        sessionKey: chat("sender"),
      });
      expect((history.messages ?? []).map((message) => JSON.stringify(message))).toEqual(
        expect.arrayContaining([expect.stringContaining("SENDER-TASK")]),
      );
      expect(
        (history.messages ?? []).filter((message) => isNotice(JSON.stringify(message))),
      ).toEqual([]);
      const agentDir = instance.state.agentDir("main");
      const session = readRestartSession(agentDir, chat("sender"));
      const saved = readTranscriptExportSnapshotReadOnlySync({
        agentId: "main",
        sessionKey: chat("sender"),
        sessionId: session!.sessionId as string,
        storePath: path.join(agentDir, "openclaw-agent.sqlite"),
      });
      return (saved?.events ?? []).map((event) => JSON.stringify(event)).filter(isNotice);
    };
    const send = (name: string, message: string) =>
      client!.request("chat.send", {
        sessionKey: chat(name),
        message,
        idempotencyKey: randomUUID(),
        deliver: false,
      });
    try {
      await instance.startGateway();
      client = await connect();
      for (const name of ["idle", "busy", "sender"]) {
        await client.request("sessions.create", {
          key: chat(name),
          agentId: name === "busy" ? recipientAgentId : "main",
        });
      }
      await send("idle", "IDLE-TASK: a short first turn.");
      await vi.waitUntil(() => requests.length > 0, { timeout: 90_000 });
      await send("busy", "BUSY-TASK: a long turn.");
      await vi.waitUntil(() => requests.some((entry) => entry.busy), { timeout: 90_000 });
      await send("sender", "SENDER-TASK: tell the two other chats.");
      await vi.waitUntil(() => step >= 3, { timeout: 90_000 });
      await vi.waitUntil(() => requests.some((entry) => entry.started > 0), { timeout: 90_000 });
      const waited = inputs().filter((input) => input.kind === "waited");
      if (mode === "steer") {
        expect(waited).toEqual([]);
      } else {
        expect(waited).toMatchObject([
          { state: "queued", consumed: 0, provenance: "sessions_send" },
        ]);
      }

      await stopForRestart();
      const before = requests.length;
      holding = false;
      release.resolve();
      await instance.startGateway();
      client = await connect();
      if (mode === "followup") {
        const deliveries = (from: number) =>
          requests.slice(from).filter((entry) => entry.waiting > 0);
        const waitingInputs = () =>
          inputs().filter((input) => input.kind === "waited" && input.consumed === 0);
        await vi.waitUntil(() => deliveries(before).length > 0, { timeout: 60_000 });
        await stopForRestart();
        expect(deliveries(before)).toMatchObject([{ busy: true, waiting: 1 }]);
        expect(waitingInputs()).toEqual([]);

        const second = requests.length;
        await instance.startGateway();
        client = await connect();
        await send("busy", "LATER-TASK: a turn after the second restart.");
        await vi.waitUntil(() => deliveries(second).length > 0, { timeout: 60_000 });
        expect(deliveries(second)).toMatchObject([{ busy: true, waiting: 1 }]);
        expect(waitingInputs()).toEqual([]);
        expect(await undeliveredNotices()).toEqual([]);
        expect(step).toBe(3);
        return;
      }
      await vi.waitFor(
        async () => {
          expect(requests.slice(before).some((entry) => entry.busy)).toBe(true);
          expect(await undeliveredNotices()).toHaveLength(1);
          expect(inputs().filter((input) => input.kind === "waited")).toEqual([]);
        },
        { timeout: 60_000 },
      );
      const after = requests.slice(before);
      // The dropped message never reaches the target.
      expect(after.every((entry) => entry.waiting === 0)).toBe(true);
      // The started message is in the history once, so no request may show it twice.
      expect(Math.max(...after.map((entry) => entry.started), 0)).toBeLessThanOrEqual(1);
      // The sender learns once that its message did not arrive, without its text or a new turn.
      expect(await undeliveredNotices()).toEqual([expect.stringContaining(chat("busy"))]);
      // The notice names the runId the sender got back for the dropped message.
      expect(sendRunIds).toHaveLength(2);
      expect((await undeliveredNotices())[0]).toContain(`runId ${sendRunIds[0]}`);
      expect((await undeliveredNotices())[0]).not.toContain(`runId ${sendRunIds[1]}`);
      expect(step).toBe(3);
      expect((await undeliveredNotices()).join("")).not.toContain(WAITING);

      await stopForRestart();
      expect(inputs().filter((input) => input.kind === "waited")).toEqual([]);
      await instance.startGateway();
      client = await connect();
      expect(await undeliveredNotices()).toHaveLength(1);
      expect(step).toBe(3);
      const resendStart = requests.length;
      await send("sender", "RESEND-CORRECTION: it still matters; send it again.");
      await vi.waitUntil(
        () => {
          if (resendFailure) {
            throw new Error("sessions_send resend: " + resendFailure);
          }
          return step === 5 && requests.slice(resendStart).some((entry) => entry.waiting === 1);
        },
        { timeout: 60_000 },
      );
      expect(resendNotices).toBe(1);
      expect(Math.max(...requests.slice(resendStart).map((entry) => entry.waiting))).toBe(1);
      expect(await undeliveredNotices()).toHaveLength(1);
    } finally {
      holding = false;
      release.resolve();
      await client?.stopAndWait({ timeoutMs: 5_000 }).catch(() => {});
      await instance.cleanup();
      await model.close();
    }
  },
);

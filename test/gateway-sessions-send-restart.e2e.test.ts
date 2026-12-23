import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import { preparePendingInputRequest } from "../src/config/sessions/session-accessor.pending-input-request.js";
import { parseSessionPendingInputMessage } from "../src/config/sessions/session-pending-input-value.js";
import type { OpenClawConfig } from "../src/config/types.openclaw.js";
import { writeToolCall } from "../src/gateway/gateway-provider-fixture.test-support.js";
import { createSubagentModelConfig } from "../src/gateway/server.subagent-stop-settlement.product.test-support.js";
import { tryResolveSessionCompatibilityOwnerAgentId } from "../src/gateway/session-request-agent.js";
import { openNodeSqliteDatabase } from "../src/infra/node-sqlite.js";
import { connectRestartClient, restartToolNames } from "./gateway-restart.test-support.js";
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
const HUMAN = "Please answer my new question in this chat.";
const HUMAN_REPLY = "Here is the answer to your new question.";

it
  .skipIf(process.platform === "win32")
  .each([
    "recoverable",
    "legacy",
    "legacy-global",
    "legacy-global-ambiguous",
    "restricted",
  ] as const)(
  "recovers a queued message or reports its missing legacy source (%s)",
  { timeout: 600_000 },
  async (variant) => {
    const legacy = variant.startsWith("legacy");
    const globalSource = variant.includes("global");
    const ambiguous = variant === "legacy-global-ambiguous";
    const restricted = variant === "restricted";
    const agentId = ambiguous ? "sender" : "main";
    const chat = (name: string) => `agent:${agentId}:${name}`;
    const senderKey = globalSource ? `agent:${agentId}:main` : chat("sender");
    const expectedNotices = ambiguous ? 0 : 1;
    let writeProbePath = "";
    let writeAttempted = false;
    let writeCompleted = false;
    let writeResult: unknown;
    let controlAttempted = false;
    let controlCompleted = false;
    let controlPath = "";
    const release = createDeferred();
    const releaseRecoveredPeer = createDeferred();
    const humanRunId = randomUUID();
    const humanReplies: unknown[] = [];
    let humanReplyStreamed = false;
    let holding = true;
    let step = 0;
    const sendRunIds: string[] = [];
    const requests: Array<{ at: number; busy: boolean; waiting: number; started: number }> = [];
    const count = (body: string, text: string) => body.split(text).length - 1;
    const model = await startOpenAiResponsesModelServer({
      modelId: "session-message",
      bindError: "Expected isolated model",
      onRequest: async (request, response) => {
        const body = await readRequestText(request);
        const parsed: unknown = JSON.parse(body);
        if (!isRecord(parsed)) {
          throw new Error("Expected provider request");
        }
        const input = Array.isArray(parsed.input) ? parsed.input : [];
        const reply = (text: string) => {
          if (!response.destroyed) {
            writeOpenAiResponsesText(response, {
              text,
              messageId: `msg_${randomUUID()}`,
              responseId: `resp_${randomUUID()}`,
            });
          }
        };
        const offersTools = !isCompletionCheckRequest(body) && restartToolNames(parsed).length > 0;
        if (!offersTools) {
          reply("Title");
          return;
        }
        if (body.includes("SENDER-TASK")) {
          step++;
          if (step === 3) {
            // The runIds sessions_send returned to the sender, in call order (busy first).
            const items = input.filter(isRecord);
            for (const item of items) {
              const output =
                typeof item.output === "string" ? item.output : JSON.stringify(item.output ?? "");
              const runId = /"runId":\s*"([^"]+)"/u.exec(output)?.[1];
              if (item.type === "function_call_output" && runId) {
                sendRunIds.push(runId);
              }
            }
          }
          if (step <= 2) {
            writeToolCall(response, "sessions_send", {
              sessionKey: chat(step === 1 ? "busy" : "idle"),
              message: step === 1 ? WAITING : STARTED,
              mode: "followup",
              timeoutSeconds: 0,
            });
            return;
          }
          reply("Sent.");
          return;
        }
        requests.push({
          at: Date.now(),
          busy: body.includes("BUSY-TASK"),
          waiting: count(body, WAITING),
          started: count(body, STARTED),
        });
        if (restricted && body.includes("WRITE-CONTROL")) {
          if (!controlAttempted) {
            expect(restartToolNames(parsed)).toContain("write");
            controlAttempted = true;
            writeToolCall(response, "write", { path: controlPath, content: "control write" });
            return;
          }
          controlCompleted = input.some(
            (item) => isRecord(item) && item.type === "function_call_output",
          );
          reply("Done.");
          return;
        }
        if (restricted && !holding && body.includes(WAITING)) {
          if (!writeAttempted) {
            expect(restartToolNames(parsed)).toContain("write");
            writeAttempted = true;
            writeToolCall(response, "write", { path: writeProbePath, content: "unexpected write" });
            return;
          }
          const output = input.findLast(
            (item) => isRecord(item) && item.type === "function_call_output",
          );
          writeCompleted = output !== undefined;
          writeResult = isRecord(output) ? output.output : undefined;
        }
        if (holding && !(body.includes("IDLE-TASK") && !body.includes(STARTED))) {
          await release.promise;
        }
        if (
          variant === "recoverable" &&
          !holding &&
          body.includes(WAITING) &&
          !body.includes(HUMAN)
        ) {
          await releaseRecoveredPeer.promise;
        }
        reply(body.includes(HUMAN) ? HUMAN_REPLY : "Done.");
      },
    });
    const config = createSubagentModelConfig("", {
      baseUrl: `${model.baseUrl}/v1`,
      modelId: "session-message",
      runtime: true,
    });
    delete config.agents!.defaults!.workspace;
    if (restricted) {
      config.agents!.defaults!.workspace = "${OPENCLAW_WORKSPACE_DIR}";
    }
    if (globalSource) {
      config.session = { ...config.session, scope: "global" };
    }
    if (ambiguous) {
      config.agents = {
        ...config.agents,
        ownership: "explicit",
        entries: { sender: {}, other: {} },
      };
    }
    config.messages = { queue: { mode: "followup", debounceMsByChannel: { webchat: 0 } } };
    config.tools = {
      ...config.tools,
      sessions: { visibility: "all" },
      ...(restricted ? { codeMode: false, fs: { workspaceOnly: false } } : {}),
    };
    const instance = await createOpenClawTestInstance({
      name: "session-message-restart",
      config: config as Record<string, unknown>,
      env: { OPENCLAW_TEST_MINIMAL_GATEWAY: "0" },
      startTimeoutMs: 120_000,
      stopTimeoutMs: 60_000,
      gracefulShutdownTimeoutMs: 60_000,
    });
    writeProbePath = instance.state.path("permission-check.txt");
    controlPath = instance.state.path("permission-control.txt");
    if (restricted) {
      instance.env.OPENCLAW_WORKSPACE_DIR = instance.state.path("workspace");
    }
    const inputs = () => {
      const database = openNodeSqliteDatabase(
        path.join(instance.stateDir, "agents", agentId, "agent", "openclaw-agent.sqlite"),
      );
      try {
        return database
          .prepare(
            `SELECT session_key, state, end_cause, consumed_event_id IS NOT NULL AS consumed,
               origin_source_json IS NOT NULL AS has_source, message_json FROM session_pending_inputs ORDER BY seq`,
          )
          .all()
          .map((row) => {
            const input = row as {
              session_key: string;
              state: string;
              end_cause: string | null;
              consumed: number;
              has_source: number;
              message_json: string;
            };
            const text = input.message_json;
            const provenance = JSON.parse(text).provenance;
            return {
              session_key: input.session_key,
              state: input.state,
              end_cause: input.end_cause,
              consumed: input.consumed,
              has_source: input.has_source,
              kind: text.includes(WAITING)
                ? "waited"
                : text.includes(STARTED)
                  ? "started"
                  : "other",
              provenance: provenance?.sourceTool,
              sourceSessionKey: provenance?.sourceSessionKey,
            };
          });
      } finally {
        database.close();
      }
    };
    const connect = async () => {
      const connected = await (variant === "recoverable"
        ? connectRestartClient(
            instance,
            {
              onEvent: ({ event, payload }) => {
                if (
                  event === "chat" &&
                  isRecord(payload) &&
                  payload.runId === humanRunId &&
                  payload.state === "delta" &&
                  JSON.stringify(payload).includes(HUMAN_REPLY)
                ) {
                  humanReplyStreamed = true;
                }
                if (
                  event === "chat" &&
                  isRecord(payload) &&
                  payload.state === "final" &&
                  payload.runId === humanRunId
                ) {
                  humanReplies.push(payload);
                }
              },
            },
            undefined,
            60_000,
          )
        : connectGatewayStatusClient(instance, 60_000));
      if (ambiguous) {
        const { config: effective } = await connected.request<{ config: OpenClawConfig }>(
          "config.get",
          {},
        );
        expect(tryResolveSessionCompatibilityOwnerAgentId(effective, "global")).toBeUndefined();
      }
      return connected;
    };
    let client: Awaited<ReturnType<typeof connect>> | undefined;
    const undeliveredNotices = async (sessionKey = senderKey) => {
      const history = await client!.request<{ messages?: unknown[] }>("chat.history", {
        sessionKey,
      });
      return (history.messages ?? [])
        .map((message) => JSON.stringify(message))
        .filter((text) => text.includes("did not deliver a message this chat sent"));
    };
    const send = (name: string, message: string) =>
      client!.request("chat.send", {
        sessionKey: name === "sender" ? senderKey : chat(name),
        agentId,
        message,
        idempotencyKey: randomUUID(),
        deliver: false,
      });
    try {
      await instance.startGateway();
      client = await connect();
      for (const key of [chat("idle"), chat("busy"), senderKey]) {
        await client.request("sessions.create", { key, agentId });
        if (restricted) {
          await client.request("sessions.patch", { key, permissionMode: "guarded" });
        }
      }
      if (ambiguous) {
        await client.request("sessions.create", { key: "agent:other:main", agentId: "other" });
      }
      await send("idle", "IDLE-TASK: a short first turn.");
      await vi.waitUntil(() => requests.length > 0, { timeout: 90_000 });
      await send("busy", "BUSY-TASK: a long turn.");
      await vi.waitUntil(() => requests.some((entry) => entry.busy), { timeout: 90_000 });
      await send("sender", "SENDER-TASK: tell the two other chats.");
      await vi.waitUntil(() => step >= 3, { timeout: 90_000 });
      await vi.waitUntil(() => requests.some((entry) => entry.started > 0), { timeout: 90_000 });
      await delay(2_000);
      const waited = inputs().filter((input) => input.kind === "waited");
      expect(waited).toMatchObject([{ state: "queued", consumed: 0, provenance: "sessions_send" }]);
      if (globalSource) {
        expect(waited[0]?.sourceSessionKey).toBe("global");
      }
      if (restricted) {
        await client.request("sessions.patch", { key: chat("busy"), permissionMode: "full" });
        const { session } = await client.request<{ session: { permissionMode: string } }>(
          "sessions.describe",
          { key: chat("busy") },
        );
        expect(session.permissionMode).toBe("full");
      }

      await client.stopAndWait({ timeoutMs: 5_000 }).catch(() => {});
      await instance.stopGateway();
      if (legacy) {
        const database = openNodeSqliteDatabase(
          path.join(instance.stateDir, "agents", agentId, "agent", "openclaw-agent.sqlite"),
        );
        try {
          const rows = database
            .prepare(
              "SELECT input_id, run_id, message_json FROM session_pending_inputs WHERE instr(message_json, ?) > 0",
            )
            .all(WAITING);
          for (const row of rows) {
            if (
              typeof row.input_id !== "string" ||
              typeof row.run_id !== "string" ||
              typeof row.message_json !== "string"
            ) {
              throw new Error("Invalid legacy input fixture");
            }
            const message = structuredClone(parseSessionPendingInputMessage(row.message_json));
            const metadata = message["__openclaw"];
            if (metadata) {
              delete metadata.sessionsSendSourceAgentId;
              delete metadata.sessionsSendPeerDelivery;
              delete metadata.sourceReplyDeliveryMode;
              delete metadata.chatSendDelivery;
            }
            const { requestHash } = preparePendingInputRequest({ message, runId: row.run_id });
            database
              .prepare(
                "UPDATE session_pending_inputs SET origin_source_json = NULL, message_json = ?, request_hash = ? WHERE input_id = ?",
              )
              .run(JSON.stringify(message), requestHash, row.input_id);
          }
        } finally {
          database.close();
        }
      }
      const before = requests.length;
      holding = false;
      release.resolve();
      await instance.startGateway();
      client = await connect();
      if (!legacy) {
        await vi.waitUntil(
          () =>
            requests.slice(before).some((entry) => entry.waiting === 1) &&
            inputs().every((input) => input.kind !== "waited"),
          { timeout: 60_000 },
        );
        if (variant === "recoverable") {
          await client.request("sessions.subscribe", {});
          await client.request("sessions.messages.subscribe", {
            key: chat("busy"),
            subscriptionId: "human-reply",
          });
          await client.request("chat.send", {
            sessionKey: chat("busy"),
            agentId,
            message: HUMAN,
            idempotencyKey: humanRunId,
            queueMode: "steer",
            deliver: false,
          });
          await vi.waitFor(
            async () => {
              const history = await client!.request<{ inputReceipts: unknown[] }>("chat.history", {
                sessionKey: chat("busy"),
                inputRunIds: [humanRunId],
              });
              expect(history.inputReceipts).toContainEqual(
                expect.objectContaining({ runId: humanRunId, state: "pending", queued: true }),
              );
            },
            { timeout: 30_000 },
          );
          releaseRecoveredPeer.resolve();
          await vi.waitUntil(() => humanReplyStreamed && humanReplies.length > 0, {
            timeout: 60_000,
          });
          expect(humanReplies).toHaveLength(1);
          const history = await client.request<{ messages: unknown[] }>("chat.history", {
            sessionKey: chat("busy"),
            limit: 100,
          });
          expect(
            history.messages
              .filter(isRecord)
              .filter(
                (message) =>
                  message.role === "assistant" &&
                  isRecord(message["__openclaw"]) &&
                  message["__openclaw"].runId === humanRunId &&
                  JSON.stringify(message.content).includes(HUMAN_REPLY),
              ),
          ).toHaveLength(1);
        }
        if (restricted) {
          await vi.waitUntil(() => writeCompleted, { timeout: 60_000 });
          expect(writeAttempted).toBe(true);
          await client.request("sessions.create", { key: chat("write-control"), agentId });
          await client.request("sessions.patch", {
            key: chat("write-control"),
            permissionMode: "full",
          });
          await send("write-control", "WRITE-CONTROL");
          await vi.waitUntil(() => controlCompleted, { timeout: 60_000 });
          expect(await fs.readFile(controlPath, "utf8")).toBe("control write");
          await expect(fs.readFile(writeProbePath, "utf8")).rejects.toMatchObject({
            code: "ENOENT",
          });
          expect(JSON.stringify(writeResult)).toMatch(
            /sandbox|outside|permission|not allowed|denied/iu,
          );
        }
        expect(requests.slice(before).every((entry) => entry.waiting <= 1)).toBe(true);
        expect(inputs().filter((input) => input.kind === "waited")).toEqual([]);
        expect(await undeliveredNotices()).toEqual([]);
        expect(
          Math.max(...requests.slice(before).map((entry) => entry.started), 0),
        ).toBeLessThanOrEqual(1);
        return;
      }
      // Recovery has settled once the dropped row is cancelled and the busy chat has run again.
      await vi.waitUntil(
        () =>
          inputs().some((input) => input.kind === "waited" && input.state === "cancelled") &&
          requests.slice(before).some((entry) => entry.busy),
        { timeout: 60_000 },
      );
      await delay(5_000);
      const after = requests.slice(before);
      // The dropped message never reaches the target.
      expect(after.every((entry) => entry.waiting === 0)).toBe(true);
      // The started message is in the history once, so no request may show it twice.
      expect(Math.max(...after.map((entry) => entry.started), 0)).toBeLessThanOrEqual(1);
      expect(inputs().filter((input) => input.kind === "waited")).toMatchObject([
        { state: "cancelled", end_cause: "restart-unrecoverable" },
      ]);
      // The sender learns once that its message did not arrive, without its text or a new turn.
      expect(await undeliveredNotices()).toEqual(
        ambiguous ? [] : [expect.stringContaining(chat("busy"))],
      );
      if (ambiguous) {
        expect(await undeliveredNotices("agent:other:main")).toEqual([]);
      }
      // The notice names the runId the sender got back for the dropped message.
      expect(sendRunIds.length).toBeGreaterThan(0);
      if (!ambiguous) {
        expect((await undeliveredNotices())[0]).toContain(`runId ${sendRunIds[0]}`);
      }
      expect(step).toBe(3);
      expect((await undeliveredNotices()).join("")).not.toContain(WAITING);

      // A crash between the notice and the cancel leaves the notice written and the row queued.
      await client.stopAndWait({ timeoutMs: 5_000 }).catch(() => {});
      await instance.stopGateway();
      const database = openNodeSqliteDatabase(
        path.join(instance.stateDir, "agents", agentId, "agent", "openclaw-agent.sqlite"),
      );
      try {
        database
          .prepare(
            "UPDATE session_pending_inputs SET state = 'queued', end_cause = NULL WHERE instr(message_json, ?) > 0",
          )
          .run(WAITING);
      } finally {
        database.close();
      }
      expect(inputs().filter((input) => input.kind === "waited")).toMatchObject([
        { state: "queued" },
      ]);
      await instance.startGateway();
      client = await connect();
      await vi.waitUntil(
        () => inputs().some((input) => input.kind === "waited" && input.state === "cancelled"),
        { timeout: 60_000 },
      );
      expect(await undeliveredNotices()).toHaveLength(expectedNotices);
      if (ambiguous) {
        expect(await undeliveredNotices("agent:other:main")).toEqual([]);
      }
      expect(step).toBe(3);
    } finally {
      holding = false;
      release.resolve();
      releaseRecoveredPeer.resolve();
      await client?.stopAndWait({ timeoutMs: 5_000 }).catch(() => {});
      await instance.cleanup();
      await model.close();
    }
  },
);

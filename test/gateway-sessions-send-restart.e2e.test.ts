import { randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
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
  "tells the sender once when its unread %s is dropped at restart and allows resending",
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
    let tracing = false;
    let requestedAt = 0;
    const timeline: string[] = [];
    const mark = (event: string, detail = "", at = Date.now()) => {
      if (!tracing) {
        return;
      }
      const line = new Date(at).toISOString() + " " + event + " " + detail;
      timeline.push(line);
      process.stderr.write("[steer-global] " + line + "\n");
    };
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
        if (tracing) {
          const items: Array<{ type?: string; output?: unknown }> = JSON.parse(body).input ?? [];
          const output = items.findLast((item) => item.type === "function_call_output")?.output;
          const result = typeof output === "string" ? output : JSON.stringify(output ?? "");
          const status =
            /"status"\s*:\s*"(accepted|queued|timeout|denied|forbidden|error|ok)"/u.exec(
              result,
            )?.[1];
          const disposition = /"targetDisposition"\s*:\s*"(queued|steered)"/u.exec(result)?.[1];
          const failure = [
            "timeout",
            "timed out",
            "busy",
            "admission",
            "denied",
            "unavailable",
            "locked",
            "conflict",
            "permission",
            "session not found",
            "aborted",
            "cancelled",
            "self",
            "stale",
            "forbidden",
            "invalid",
            "restart",
            "queue",
            "not allowed",
            "unread",
            "interrupted",
          ].filter((term) => result.toLowerCase().includes(term));
          mark(
            "model",
            JSON.stringify({
              tools: offersTools,
              sender: body.includes("SENDER-TASK"),
              correction: body.includes("RESEND-CORRECTION"),
              busy: body.includes("BUSY-TASK"),
              copies: count(body, WAITING),
              step,
              status,
              disposition,
              failure: status === "accepted" ? [] : failure,
            }),
          );
        }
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
              requestedAt = Date.now();
              mark("resend-requested", "followup", requestedAt);
              writeToolCall(response, "sessions_send", {
                sessionKey: chat("busy"),
                message: WAITING,
                mode: "followup",
                timeoutSeconds: 0,
              });
              return;
            }
            if (step === 5) {
              mark("sender-tool-result");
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
        if (requestedAt && requests.at(-1)?.waiting === 1) {
          mark("recipient-receipt");
        }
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
            `SELECT state, accepted_at, end_cause, consumed_event_id IS NOT NULL AS consumed,
               message_json FROM session_pending_inputs ORDER BY seq`,
          )
          .all()
          .map((row) => {
            const input = row as {
              state: string;
              accepted_at: number;
              end_cause: string | null;
              consumed: number;
              message_json: string;
            };
            const text = input.message_json;
            const provenance = JSON.parse(text).provenance;
            return {
              state: input.state,
              acceptedAt: input.accepted_at,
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

      await client.stopAndWait({ timeoutMs: 5_000 }).catch(() => {});
      const stopped = instance.child;
      await instance.stopGateway();
      expect(stopped?.exitCode).toBe(0);
      expect(stopped?.signalCode).toBeNull();
      const before = requests.length;
      holding = false;
      release.resolve();
      await instance.startGateway();
      client = await connect();
      await vi.waitFor(
        async () => {
          expect(requests.slice(before).some((entry) => entry.busy)).toBe(true);
          expect(await undeliveredNotices()).toHaveLength(1);
          expect(inputs().filter((input) => input.kind === "waited")).toMatchObject(
            mode === "steer" ? [] : [{ state: "cancelled", end_cause: "restart-unrecoverable" }],
          );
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

      await client.stopAndWait({ timeoutMs: 5_000 }).catch(() => {});
      await instance.stopGateway();
      if (mode === "followup") {
        // A crash between the notice and the cancel leaves the notice written and the row queued.
        const database = openNodeSqliteDatabase(
          path.join(instance.stateDir, "agents", "main", "agent", "openclaw-agent.sqlite"),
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
      }
      expect(inputs().filter((input) => input.kind === "waited")).toMatchObject(
        mode === "steer" ? [] : [{ state: "queued" }],
      );
      await instance.startGateway();
      client = await connect();
      if (mode === "followup") {
        await vi.waitUntil(
          () => inputs().some((input) => input.kind === "waited" && input.state === "cancelled"),
          { timeout: 60_000 },
        );
      }
      tracing = global;
      const statements = channel("openclaw.database.statement");
      const observe = (message: unknown) => {
        if (
          message &&
          typeof message === "object" &&
          "sql" in message &&
          (message.sql === "COMMIT" || message.sql === "ROLLBACK")
        ) {
          mark("snapshot-close", message.sql);
        }
      };
      if (global) {
        statements.subscribe(observe);
      }
      try {
        expect(await undeliveredNotices()).toHaveLength(1);
      } finally {
        if (global) {
          statements.unsubscribe(observe);
        }
      }
      mark("snapshot-return");
      expect(step).toBe(3);
      const resendStart = requests.length;
      await send("sender", "RESEND-CORRECTION: it still matters; send it again.");
      mark("chat.send-return");
      const db = global
        ? openNodeSqliteDatabase(
            path.join(instance.state.agentDir(recipientAgentId), "openclaw-agent.sqlite"),
            { readOnly: true },
          )
        : undefined;
      const pending = db?.prepare(
        "SELECT accepted_at, state, consumed_event_id IS NOT NULL AS consumed FROM session_pending_inputs WHERE accepted_at >= ? AND instr(message_json, ?) > 0 ORDER BY seq DESC LIMIT 1",
      );
      let seen = "";
      try {
        await vi.waitUntil(
          () => {
            if (pending && requestedAt && !seen) {
              try {
                const row = pending.get(requestedAt, WAITING);
                if (row && typeof row.accepted_at === "number") {
                  seen = String(row.state);
                  mark("resend-enqueued", seen, row.accepted_at);
                }
              } catch {
                mark("queue-observer-unavailable");
                seen = "unknown";
              }
            }
            return step === 5 && requests.slice(resendStart).some((entry) => entry.waiting === 1);
          },
          { timeout: 60_000 },
        );
      } catch (error) {
        if (!global) {
          throw error;
        }
        mark(
          "timeout",
          JSON.stringify({ step, resendNotices, recipientRequests: requests.slice(resendStart) }),
        );
        throw new Error("steer-global resend: " + timeline.join(" | "), { cause: error });
      } finally {
        if (db) {
          try {
            const stored = db
              .prepare(
                "SELECT created_at FROM transcript_events WHERE message_role = 'user' AND created_at >= ? AND instr(event_json, ?) > 0 ORDER BY created_at LIMIT 1",
              )
              .get(requestedAt, WAITING);
            if (stored && typeof stored.created_at === "number") {
              mark("resend-delivered-to-transcript", "", stored.created_at);
            }
            mark(
              "settled",
              JSON.stringify({
                step,
                resendNotices,
                queued: inputs()
                  .filter((row) => row.acceptedAt >= requestedAt)
                  .map(({ acceptedAt, state, consumed, kind }) => ({
                    acceptedAt,
                    state,
                    consumed,
                    kind,
                  })),
              }),
            );
          } catch {
            mark("transcript-observer-unavailable");
          }
          db.close();
        }
        tracing = false;
      }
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

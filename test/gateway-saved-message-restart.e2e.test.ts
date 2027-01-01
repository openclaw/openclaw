import { randomUUID } from "node:crypto";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import type { GatewayClient } from "../src/gateway/client.js";
import { writeToolCall } from "../src/gateway/gateway-provider-fixture.test-support.js";
import { createSubagentModelConfig } from "../src/gateway/server.subagent-stop-settlement.product.test-support.js";
import { openNodeSqliteDatabase } from "../src/infra/node-sqlite.js";
import { connectRestartClient, restartToolNames } from "./gateway-restart.test-support.js";
import { readRequestText } from "./helpers/gateway-integration-fixtures.js";
import { startOpenAiResponsesModelServer } from "./helpers/openai-responses-model-fixture.js";
import {
  isCompletionCheckRequest,
  writeOpenAiResponsesText,
} from "./helpers/openai-responses-sse.js";
import { createOpenClawTestInstance } from "./helpers/openclaw-test-instance.js";
import { createDeferred } from "./helpers/promise.js";

const SAVED = "PERSON-MESSAGE-SAVED-BEFORE-RESTART";
const FRESH = "PERSON-MESSAGE-SENT-AFTER-RESTART";
// The command text never contains its own output, so a match proves the result arrived.
const RESULTS = ["one", "two", "three", "after-restart"].map((name) => ({
  name,
  output: `COMMAND-${name}-OUTPUT`,
}));

function savedMessageInstance(baseUrl: string, signal: AbortSignal, denySends = false) {
  const config = createSubagentModelConfig("", {
    baseUrl: `${baseUrl}/v1`,
    modelId: "saved-message",
    runtime: true,
  });
  delete config.agents!.defaults!.workspace;
  config.messages = { queue: { mode: "followup", debounceMsByChannel: { webchat: 0 } } };
  if (denySends) {
    config.session = { ...config.session, sendPolicy: { default: "deny" } };
  }
  return createOpenClawTestInstance({
    name: "saved-message-restart",
    signal,
    config: config as Record<string, unknown>,
    env: { OPENCLAW_TEST_MINIMAL_GATEWAY: "0" },
    startTimeoutMs: 120_000,
    stopTimeoutMs: 60_000,
    gracefulShutdownTimeoutMs: 60_000,
  });
}

it.skipIf(process.platform === "win32")(
  "runs a person's saved message without waiting for older command results after a restart",
  { timeout: 300_000 },
  async ({ signal }) => {
    const sessionKey = "agent:main:saved-message";
    let hold = createDeferred();
    let started = 0;
    let commands = 3;
    const requests: string[] = [];
    const count = (body: string, text: string) => body.split(text).length - 1;
    const model = await startOpenAiResponsesModelServer({
      modelId: "saved-message",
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
        if (isCompletionCheckRequest(body) || restartToolNames(JSON.parse(body)).length === 0) {
          reply("Title");
          return;
        }
        const command = RESULTS[started];
        if (command && started < commands) {
          started++;
          writeToolCall(response, "exec", {
            command: `sleep 2; printf 'COMMAND-%s-OUTPUT' ${command.name}`,
            background: true,
          });
          return;
        }
        requests.push(body);
        await hold.promise;
        reply("Done.");
      },
    });
    const instance = await savedMessageInstance(model.baseUrl, signal);
    const queuedRows = () => {
      const database = openNodeSqliteDatabase(
        path.join(instance.state.agentDir(), "openclaw-agent.sqlite"),
      );
      try {
        return database
          .prepare(
            "SELECT idempotency_key, message_json FROM session_pending_inputs WHERE state = 'queued' ORDER BY seq",
          )
          .all()
          .map((row) => ({ key: String(row.idempotency_key), message: String(row.message_json) }));
      } finally {
        database.close();
      }
    };
    const queued = () =>
      queuedRows().flatMap(({ key, message }) =>
        message.includes(SAVED)
          ? ["saved"]
          : (message.match(/COMMAND-[\w-]+/g) ?? [""]).map(
              (output) => `${key.split(":")[0]} ${output}`,
            ),
      );
    const finished = RESULTS.slice(0, commands)
      .map(({ output }) => `exec ${output}`)
      .toSorted();
    let client: GatewayClient | undefined;
    const send = (message: string) =>
      client!.request("chat.send", {
        sessionKey,
        message,
        idempotencyKey: randomUUID(),
        deliver: false,
      });
    try {
      await instance.startGateway();
      client = await connectRestartClient(instance, {}, signal);
      await client.request("sessions.create", {
        key: sessionKey,
        agentId: "main",
        permissionMode: "full",
      });
      await send("Start three background commands.");
      await vi.waitUntil(() => requests.length === 1, { timeout: 90_000 });
      await vi.waitFor(() => expect(queued().toSorted()).toEqual(finished), {
        timeout: 60_000,
      });
      await send(SAVED);
      await vi.waitFor(
        () => {
          const entries = queued();
          expect(entries.pop()).toBe("saved");
          expect(entries.toSorted()).toEqual(finished);
        },
        { timeout: 30_000 },
      );

      // One more command finishes while the saved ones are still waiting.
      commands = RESULTS.length;
      const restart = async () => {
        await client?.stopAndWait({ timeoutMs: 5_000 });
        client = undefined;
        const beforeRestart = hold;
        await instance.stopGateway();
        const before = requests.length;
        hold = createDeferred();
        beforeRestart.resolve();
        await instance.startGateway();
        client = await connectRestartClient(instance, {}, signal);
        // This turn stays open, so no later command result can start.
        await vi.waitUntil(() => requests.length > before, { timeout: 90_000 });
      };
      await restart();
      const before = requests.length - 1;
      const accepted = await Promise.race([
        send(FRESH).then(
          () => true,
          () => false,
        ),
        delay(20_000, false, { signal }),
      ]);
      expect(accepted, "a new message is saved while older results wait").toBe(true);
      const turn = (text: string) =>
        requests.findIndex((body, index) => index >= before && body.includes(text));
      // Finish one turn at a time until the saved message runs.
      while (turn(SAVED) < 0) {
        const seen = requests.length;
        const current = hold;
        hold = createDeferred();
        current.resolve();
        await vi.waitUntil(() => requests.length > seen, { timeout: 60_000 });
      }
      expect(
        RESULTS.slice(0, 3).filter(({ output }) => turn(output) < 0).length,
        "the saved message runs while older results still wait",
      ).toBeGreaterThan(0);
      const lastOutput = RESULTS.at(-1)!.output;
      await vi.waitUntil(
        () =>
          turn(lastOutput) >= 0 || queuedRows().some(({ message }) => message.includes(lastOutput)),
        { timeout: 60_000 },
      );
      await restart();
      hold.resolve();
      await vi.waitUntil(
        () =>
          [SAVED, FRESH, ...RESULTS.map(({ output }) => output)].every((text) => turn(text) >= 0),
        { timeout: 90_000 },
      );
      await vi.waitFor(() => expect(queued()).toEqual([]), { timeout: 30_000 });

      expect.soft(turn(SAVED), "people keep their order").toBeLessThan(turn(FRESH));
      const last = requests.at(-1)!;
      for (const text of [SAVED, FRESH, ...RESULTS.map(({ output }) => output)]) {
        expect.soft(count(last, text), text).toBe(1);
      }
    } finally {
      hold.resolve();
      await client?.stopAndWait({ timeoutMs: 5_000 }).catch(() => {});
      await instance.cleanup();
      await model.close();
    }
  },
);

it.skipIf(process.platform === "win32").for([false, true])(
  "runs a queued CLI agent message once across two Gateway restarts and returns its reply to a resend, sends denied: %s",
  { timeout: 300_000 },
  async (denySends, { signal }) => {
    const sessionKey = "agent:main:dashboard:queued-agent";
    const hold = createDeferred();
    const requests: string[] = [];
    const model = await startOpenAiResponsesModelServer({
      modelId: "saved-message",
      bindError: "Expected isolated model",
      onRequest: async (request, response) => {
        const body = await readRequestText(request);
        const turn =
          !isCompletionCheckRequest(body) && restartToolNames(JSON.parse(body)).length > 0;
        const reply = `Done ${requests.length + 1}.`;
        if (turn) {
          requests.push(body);
          await hold.promise;
        }
        if (!response.destroyed) {
          writeOpenAiResponsesText(response, {
            text: turn ? reply : "Title",
            messageId: `msg_${randomUUID()}`,
            responseId: `resp_${randomUUID()}`,
          });
        }
      },
    });
    const instance = await savedMessageInstance(model.baseUrl, signal, denySends);
    const runId = randomUUID();
    const row = () => {
      const db = openNodeSqliteDatabase(
        path.join(instance.state.agentDir(), "openclaw-agent.sqlite"),
        {
          readOnly: true,
        },
      );
      try {
        return db
          .prepare(
            "SELECT state, consumed_event_id, end_cause, request_hash FROM session_pending_inputs WHERE run_id = ?",
          )
          .get(runId);
      } finally {
        db.close();
      }
    };
    let client: GatewayClient | undefined;
    const start = async () => {
      await instance.startGateway();
      client = await connectRestartClient(instance, { clientName: "cli", mode: "cli" }, signal);
      return client;
    };
    const restart = async () => {
      await client!.stopAndWait({ timeoutMs: 5_000 });
      await instance.stopGateway();
      return start();
    };
    try {
      const cli = await start();
      await cli.request("sessions.create", {
        key: sessionKey,
        agentId: "main",
        permissionMode: "full",
      });
      await cli.request("agent", {
        sessionKey,
        message: "Hold this turn.",
        deliver: false,
        idempotencyKey: randomUUID(),
      });
      await vi.waitUntil(() => requests.length === 1, { timeout: 90_000 });
      const message = `/help ${SAVED}\nsecond line\n  indented third line`;
      expect(
        await cli.request("agent", {
          sessionKey,
          message,
          deliver: false,
          thinking: "off",
          idempotencyKey: runId,
        }),
      ).toMatchObject({ runId, status: "accepted" });
      await vi.waitFor(
        () =>
          expect(row()).toMatchObject({
            state: "queued",
            consumed_event_id: null,
            request_hash: expect.stringMatching(/^[a-f0-9]+$/u),
          }),
        { timeout: 30_000 },
      );
      const resumed = await restart();
      hold.resolve();
      await vi.waitUntil(() => row()?.end_cause || requests.some((body) => body.includes(SAVED)), {
        timeout: 90_000,
      });
      const outcome = await resumed.request("agent.wait", { runId, timeoutMs: 15_000 });
      expect({ pending: row(), outcome }).toMatchObject({
        pending: undefined,
        outcome: { runId, status: "ok" },
      });
      const listed = await resumed.request<{ sessions: { key: string; thinkingLevel?: string }[] }>(
        "sessions.list",
        {},
      );
      expect(listed.sessions.find((s) => s.key === sessionKey)?.thinkingLevel).toBe("off");
      const again = await restart();
      const history = await again.request<{ messages: { role: string }[] }>("chat.history", {
        sessionKey,
      });
      expect(
        history.messages.filter((m) => m.role === "user" && JSON.stringify(m).includes(SAVED)),
      ).toHaveLength(1);
      expect(row()).toBeUndefined();
      const encoded = JSON.stringify(message).slice(1, -1);
      await again.request("chat.inject", { sessionKey, message: "Maintenance tonight" });
      const resent = await again.request(
        "agent",
        { sessionKey, message, deliver: false, thinking: "off", idempotencyKey: runId },
        { expectFinal: true, timeoutMs: 60_000 },
      );
      expect(resent).toMatchObject({
        status: "ok",
        result: { payloads: [{ text: "Done 3." }] },
      });
      expect(requests.map((body) => body.split(encoded).length - 1)).toEqual([0, 0, 1]);
      expect(requests[1]).toContain("The Gateway restarted while you were working.");
    } finally {
      hold.resolve();
      await client?.stopAndWait({ timeoutMs: 5_000 }).catch(() => {});
      await instance.cleanup();
      await model.close();
    }
  },
);

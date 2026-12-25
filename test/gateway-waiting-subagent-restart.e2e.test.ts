import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import type { GatewayClient } from "../src/gateway/client.js";
import { findSubagentSpawnReceipt } from "../src/gateway/server.subagent-stop-settlement.product.test-support.js";
import { buildMockOpenAiResponsesProvider } from "../src/gateway/test-openai-responses-model.js";
import { openNodeSqliteDatabase } from "../src/infra/node-sqlite.js";
import { reserveTestPortListener } from "../src/test-utils/port-claims.js";
import { restartResumeConfig } from "./gateway-restart-resume.test-support.js";
import {
  connectRestartClient,
  restartEnv,
  restartProviderServer,
  restartToolNames,
  writeRestartJsonText,
  writeRestartToolCall,
} from "./gateway-restart.test-support.js";
import { writeOpenAiResponsesText } from "./helpers/openai-responses-sse.js";
import { createOpenClawTestInstance } from "./helpers/openclaw-test-instance.js";
import { createDeferred } from "./helpers/promise.js";
import { runQaGatewayFixture } from "./helpers/qa-gateway-cleanup.js";

const TASKS = ["TASK_RUNNING", "TASK_WAITING", "TASK_STOPPED"];

it.skipIf(process.platform === "win32")(
  "gives a waiting subagent its task after a restart and keeps a stopped one stopped",
  { timeout: 180_000 },
  async ({ signal, onTestFailed }) => {
    const rootKey = "agent:main:dashboard:waiting-helpers";
    const failed = createDeferred<never>();
    void failed.promise.catch(() => {});
    let sequence = 0;
    let restarted = false;
    let children: string[] = [];
    let parentInput = "";
    const requests: { restarted: boolean; task?: string }[] = [];
    const reservation = await reserveTestPortListener({
      offsets: [0],
      signal,
      createListener: () =>
        restartProviderServer(
          failed,
          async (_request, response, body) => {
            const input = Array.isArray(body.input) ? body.input : [];
            const text = JSON.stringify(input);
            const tools = restartToolNames(body);
            const ordinal = ++sequence;
            const reply = (value: string) =>
              body.stream === false
                ? writeRestartJsonText(response, value, String(ordinal))
                : writeOpenAiResponsesText(response, {
                    text: value,
                    messageId: `msg_wait_${ordinal}`,
                    responseId: `resp_wait_${ordinal}`,
                  });
            const call = (name: string, args: object) => {
              const wire = tools.includes(name) ? name : "dispatch_action";
              writeRestartToolCall(
                response,
                "waiting",
                wire,
                wire === name ? args : { id: name, args },
                ordinal,
              );
            };
            if (!tools.length) {
              reply("Title");
              return;
            }
            if (text.includes("WAITING_PARENT_TASK")) {
              parentInput = text;
              children = input.flatMap((item) => {
                const receipt =
                  isRecord(item) && item.type === "function_call_output"
                    ? findSubagentSpawnReceipt(item.output)
                    : undefined;
                return receipt ? [receipt.childSessionKey] : [];
              });
              if (children.length < TASKS.length) {
                call("sessions_spawn", { task: TASKS[children.length], context: "isolated" });
              } else if (restarted) {
                reply("PARENT_DONE");
              } else {
                call("sessions_yield", {});
              }
              return;
            }
            const task = TASKS.find((candidate) => text.includes(candidate));
            requests.push({ restarted, task });
            if (restarted) {
              reply(`RESULT_FOR_${task}`);
            }
          },
          { ignoreAborted: true },
        ),
    });
    const base = restartResumeConfig(
      buildMockOpenAiResponsesProvider(`http://127.0.0.1:${reservation.claim.port}/v1`),
    );
    const instance = await createOpenClawTestInstance({
      name: "waiting-helpers",
      signal,
      config: {
        ...base,
        agents: {
          ...base.agents,
          defaults: {
            ...base.agents?.defaults,
            subagents: { maxConcurrent: 1 },
          },
        },
      },
      env: { ...restartEnv, OPENCLAW_NO_RESPAWN: "1" },
    });
    const queuedTasks = () => {
      const db = openNodeSqliteDatabase(
        path.join(instance.stateDir, "agents", "main", "agent", "openclaw-agent.sqlite"),
        { readOnly: true },
      );
      try {
        const rows = db
          .prepare(
            "SELECT session_key FROM session_pending_inputs WHERE state = 'queued' AND consumed_event_id IS NULL",
          )
          .all();
        return children.filter((child) => rows.some((row) => row.session_key === child));
      } finally {
        db.close();
      }
    };
    let client: GatewayClient | undefined;
    onTestFailed(() => {
      process.stderr.write(instance.logs());
    });
    await runQaGatewayFixture(
      async () => {
        await instance.startGateway();
        client = await connectRestartClient(instance, {}, signal);
        await client.request("sessions.create", { key: rootKey, agentId: "main" });
        await client.request("chat.send", {
          sessionKey: rootKey,
          message: "WAITING_PARENT_TASK",
          idempotencyKey: randomUUID(),
          deliver: false,
        });
        await vi.waitFor(
          () => {
            expect(children).toHaveLength(TASKS.length);
            expect(requests).toEqual([{ restarted: false, task: "TASK_RUNNING" }]);
            expect(queuedTasks()).toEqual(children.slice(1));
          },
          { timeout: 30_000 },
        );
        const stopped = children[2];
        assert(stopped);
        await client.request("sessions.abort", { key: stopped });
        await vi.waitFor(() => expect(queuedTasks()).toEqual([children[1]]), { timeout: 10_000 });
        await instance.stopGateway();
        await client.stopAndWait();
        client = undefined;
        expect(queuedTasks()).toEqual([children[1]]);
        restarted = true;
        await instance.startGateway();
        client = await connectRestartClient(instance, {}, signal);
        await vi.waitFor(
          async () => {
            await Promise.race([failed.promise, Promise.resolve()]);
            expect(parentInput).toContain("RESULT_FOR_TASK_RUNNING");
            expect(parentInput).toContain("RESULT_FOR_TASK_WAITING");
          },
          { timeout: 30_000 },
        );
        const resumed = requests.filter((request) => request.restarted);
        expect(resumed).toHaveLength(2);
        expect(new Set(resumed.map((request) => request.task))).toEqual(
          new Set(["TASK_RUNNING", "TASK_WAITING"]),
        );
        expect(queuedTasks()).toEqual([]);
      },
      async () => {
        await client?.stopAndWait();
      },
      instance.cleanup,
      async () => reservation.listener.closeAllConnections(),
      reservation.releaseListener,
      reservation.claim.release,
    );
  },
);

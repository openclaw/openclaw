import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import { findSubagentSpawnReceipt } from "../src/gateway/server.subagent-stop-settlement.product.test-support.js";
import { buildMockOpenAiResponsesProvider } from "../src/gateway/test-openai-responses-model.js";
import { openNodeSqliteDatabase } from "../src/infra/node-sqlite.js";
import { reserveTestPortListener } from "../src/test-utils/port-claims.js";
import { restartResumeConfig } from "./gateway-restart-resume.test-support.js";
import {
  connectProxiedRestartOperator,
  restartEnv,
  restartProviderServer,
  restartToolNames,
  writeRestartJsonText,
  writeRestartPlugin,
  writeRestartToolCall,
} from "./gateway-restart.test-support.js";
import { writeOpenAiResponsesText } from "./helpers/openai-responses-sse.js";
import { createOpenClawTestInstance } from "./helpers/openclaw-test-instance.js";
import { createDeferred } from "./helpers/promise.js";
import { runQaGatewayFixture } from "./helpers/qa-gateway-cleanup.js";

const TASKS = [
  "HIDDEN_RUNNING",
  "HIDDEN_WAITING",
  "HIDDEN_STOPPED",
  "VISIBLE_RUNNING",
  "VISIBLE_WAITING",
];

it.skipIf(process.platform === "win32").for([
  { name: "without a run hook", hook: false },
  { name: "with a run hook", hook: true },
])(
  "gives waiting subagents their task after a restart and keeps a stopped one stopped $name",
  { timeout: 180_000 },
  async ({ hook }, { signal, onTestFailed }) => {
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
                const task = TASKS[children.length];
                call("sessions_spawn", {
                  task,
                  context: "isolated",
                  ...(task?.startsWith("VISIBLE") ? { visible: true } : {}),
                });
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
    const origin = "https://control.restart.example.test";
    const user = "person@restart.example.test";
    const scopes = ["operator.admin", "operator.read", "operator.write"] as const;
    const instance = await createOpenClawTestInstance({
      name: "waiting-helpers",
      signal,
      stopTimeoutMs: 10_000,
      config: {
        ...base,
        gateway: {
          ...base.gateway,
          trustedProxies: ["127.0.0.1", "::1"],
          auth: {
            mode: "trusted-proxy",
            token: undefined,
            trustedProxy: {
              userHeader: "x-forwarded-user",
              requiredHeaders: ["x-forwarded-proto"],
              allowLoopback: true,
              deviceAutoApprove: { enabled: true, scopes: [...scopes] },
            },
            identityScopes: { [user]: [...scopes] },
          },
          controlUi: { enabled: false, allowedOrigins: [origin] },
        },
        agents: {
          ...base.agents,
          defaults: {
            ...base.agents?.defaults,
            maxConcurrent: 1,
            subagents: { maxConcurrent: 1 },
          },
        },
      },
      env: { ...restartEnv, OPENCLAW_NO_RESPAWN: "1" },
    });
    if (hook) {
      const id = "run-hook";
      const pluginDir = instance.state.path(id);
      await writeRestartPlugin(
        pluginDir,
        {
          id,
          activation: { onStartup: true },
          configSchema: { type: "object", properties: {} },
        },
        `export default { id: "${id}", register(api) { api.on("before_agent_run", () => undefined); } };`,
      );
      const config: unknown = JSON.parse(await readFile(instance.configPath, "utf8"));
      assert(isRecord(config));
      await instance.state.writeConfig({
        ...config,
        plugins: {
          enabled: true,
          load: { paths: [pluginDir] },
          allow: [id, "openai"],
          slots: { memory: "none" },
          entries: { [id]: { enabled: true, hooks: { allowConversationAccess: true } } },
        },
      });
    }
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
    const connect = () =>
      connectProxiedRestartOperator(instance, { user, origin, scopes: [...scopes], signal });
    let client: Awaited<ReturnType<typeof connect>> | undefined;
    onTestFailed(() => {
      process.stderr.write(instance.logs());
    });
    await runQaGatewayFixture(
      async () => {
        const queuedVisible = () => (hook ? [children[4]] : []);
        await instance.startGateway();
        client = await connect();
        await client.call("sessions.create", { key: rootKey, agentId: "main" });
        await client.call("chat.send", {
          sessionKey: rootKey,
          message: "WAITING_PARENT_TASK",
          idempotencyKey: randomUUID(),
          deliver: false,
        });
        await vi.waitFor(
          () => {
            expect(children).toHaveLength(TASKS.length);
            expect(new Set(requests.map((request) => request.task))).toEqual(
              new Set(["HIDDEN_RUNNING", "VISIBLE_RUNNING"]),
            );
            expect(queuedTasks()).toEqual([children[1], children[2], ...queuedVisible()]);
          },
          { timeout: 30_000 },
        );
        const stopped = children[2];
        assert(stopped);
        await client.call("sessions.abort", { key: stopped });
        await vi.waitFor(() => expect(queuedTasks()).toEqual([children[1], ...queuedVisible()]), {
          timeout: 10_000,
        });
        const survivors = TASKS.filter((task) => task !== "HIDDEN_STOPPED");
        await instance.stopGateway();
        await client.close();
        client = undefined;
        expect(queuedTasks()).toEqual([children[1], ...queuedVisible()]);
        restarted = true;
        await instance.startGateway();
        client = await connect();
        await vi.waitFor(
          async () => {
            await Promise.race([failed.promise, Promise.resolve()]);
            for (const task of survivors) {
              expect(requests).toContainEqual({ restarted: true, task });
              if (task.startsWith("HIDDEN")) {
                expect(parentInput).toContain(`RESULT_FOR_${task}`);
              }
            }
          },
          { timeout: 30_000 },
        );
        const resumed = requests.filter((request) => request.restarted);
        expect(resumed).toHaveLength(survivors.length);
        expect(new Set(resumed.map((request) => request.task))).toEqual(new Set(survivors));
        expect(queuedTasks()).toEqual([]);
      },
      async () => {
        await client?.close();
      },
      instance.cleanup,
      async () => reservation.listener.closeAllConnections(),
      reservation.releaseListener,
      reservation.claim.release,
    );
  },
);

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { setImmediate as nextTurn, setTimeout as delay } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import type { GatewayClient } from "../src/gateway/client.js";
import { buildMockOpenAiResponsesProvider } from "../src/gateway/test-openai-responses-model.js";
import { resolveOpenClawAgentSqlitePath } from "../src/state/openclaw-agent-db.paths.js";
import { resolveOpenClawStateSqlitePath } from "../src/state/openclaw-state-db.paths.js";
import { restartResumeConfig } from "./gateway-restart-resume.test-support.js";
import {
  connectRestartClient,
  restartProviderServer,
  restartResumeEnv,
  restartToolNames,
  writeRestartToolCall,
} from "./gateway-restart.test-support.js";
import { closeHttpServer, listenLoopback } from "./helpers/gateway-integration-fixtures.js";
import { writeOpenAiResponsesText } from "./helpers/openai-responses-sse.js";
import { createOpenClawTestInstance } from "./helpers/openclaw-test-instance.js";
import { createDeferred, withinTest } from "./helpers/promise.js";
import { runQaGatewayFixture } from "./helpers/qa-gateway-cleanup.js";

const START = "START_BACKGROUND_SERVICE";
const NOTICE = /Exec (?:completed|failed) \(/g;
const RESULT = /Exec completed \([^)]*code 0[^)]*\)[^\n]*?(?:\\n|\n)answer 42/g;

// The test environment replaces the runtime directory, but the user manager lives in the real one.
const managerEnv = {
  XDG_RUNTIME_DIR: `/run/user/${process.getuid?.()}`,
  DBUS_SESSION_BUS_ADDRESS: undefined,
};
const systemctl = (...args: string[]) =>
  spawnSync("systemctl", ["--user", "--no-ask-password", ...args], {
    encoding: "utf8",
    env: { ...process.env, ...managerEnv },
    timeout: 15_000,
  });
it(
  "delivers a service result once when the Gateway is killed between saving and settling it",
  { timeout: 180_000 },
  async ({ signal, onTestFailed, skip }) => {
    const found = systemctl("show", "--property=Version");
    skip(
      process.platform !== "linux" || !(Number(/^Version=(\d+)/m.exec(found.stdout)?.[1]) >= 250),
      `needs a systemd 250 user manager in ${managerEnv.XDG_RUNTIME_DIR}: ${found.error?.message ?? (found.stderr.trim() || found.stdout.trim())}`,
    );
    const failed = createDeferred<never>();
    void failed.promise.catch(() => {});
    const launched = createDeferred();
    let calls = 0;
    let release = "";
    let unit = "";
    let toolItems: string[] = [];
    // The history a model request carries, so a repeated result shows up as a second notice.
    const noticeCounts: number[] = [];
    const resultCounts: number[] = [];
    const provider = restartProviderServer(
      failed,
      async (_request, response, body) => {
        const input = JSON.stringify(body.input);
        // Titles and other side requests carry no tools.
        const agentTurn = restartToolNames(body).includes("exec");
        if (agentTurn) {
          calls += 1;
          const items = Array.isArray(body.input) ? body.input : [];
          // Names only: a failure message must not print commands or their output.
          toolItems = items
            .filter((item) => String(item?.type).startsWith("function_call"))
            .map((item) => `${item.type} ${item.name ?? ""}`.trim());
          noticeCounts.push(input.match(NOTICE)?.length ?? 0);
          resultCounts.push(input.match(RESULT)?.length ?? 0);
        }
        if (agentTurn && calls === 1) {
          writeRestartToolCall(
            response,
            "service",
            "exec",
            {
              command: `while [ ! -e '${release}' ]; do sleep 0.1; done; echo answer 42`,
              background: true,
              timeoutSeconds: 600,
            },
            0,
          );
          return;
        }
        if (agentTurn && calls === 2) {
          launched.resolve();
        }
        writeOpenAiResponsesText(response, {
          text: "Acknowledged.",
          messageId: `message-${randomUUID()}`,
          responseId: `response-${randomUUID()}`,
        });
      },
      { ignoreAborted: true },
    );
    const baseUrl = `${await listenLoopback(provider)}/v1`;
    const env: Record<string, string | undefined> = {
      ...restartResumeEnv,
      OPENCLAW_GATEWAY_STARTUP_TRACE: "1",
      OPENCLAW_EXEC_SHELL_SNAPSHOT: "0",
      OPENCLAW_CHILD_OOM_SCORE_ADJ: "0",
      ...managerEnv,
    };
    const instance = await createOpenClawTestInstance({
      name: "gateway-exec-result-crash",
      signal,
      config: restartResumeConfig(buildMockOpenAiResponsesProvider(baseUrl)),
      env,
    });
    onTestFailed(() => {
      process.stderr.write(instance.logs());
    });
    release = instance.state.path("release");
    const sessionKey = "agent:main:service-result";
    const statePath = resolveOpenClawStateSqlitePath(instance.env);
    const read = (file: string, sql: string): unknown => {
      const db = new DatabaseSync(file, { readOnly: true });
      try {
        return db.prepare(sql).get();
      } finally {
        db.close();
      }
    };
    const processRecord = () =>
      read(statePath, "SELECT id, record_json FROM durable_background_processes") as
        | { id: string; record_json: string }
        | undefined;
    const savedResults = () =>
      (
        read(
          resolveOpenClawAgentSqlitePath({ agentId: "main", env: instance.env }),
          "SELECT count(*) AS count FROM session_pending_inputs WHERE idempotency_key LIKE 'exec:%'",
        ) as { count: number } | undefined
      )?.count ?? 0;
    let client: GatewayClient | undefined;
    const send = (message: string) =>
      client!.request("chat.send", { sessionKey, message, idempotencyKey: randomUUID() });
    const start = async () => {
      await instance.startGateway();
      client = await connectRestartClient(instance, {}, signal);
    };
    const disconnect = async () => {
      await client?.stopAndWait();
      client = undefined;
    };
    // The next turn shows the model the whole chat, including every delivered result.
    const deliveredCount = async (marker: string) => {
      const before = noticeCounts.length;
      await send(marker);
      await vi.waitFor(() => expect(noticeCounts.length).toBeGreaterThan(before), 30_000);
      await delay(3_000);
      return { notices: noticeCounts.at(-1), results: resultCounts.at(-1) };
    };
    await runQaGatewayFixture(
      async () => {
        await start();
        // Until this startup phase ends, the Gateway runs every command as an ordinary one.
        await vi.waitFor(
          () => expect(instance.logs()).toMatch(/post-attach\.durable-processes \d/),
          60_000,
        );
        await client!.request("sessions.create", { key: sessionKey, agentId: "main" });
        await send(START);
        await withinTest(Promise.race([launched.promise, failed.promise]), signal);
        const launchedRecord = processRecord();
        assert(
          launchedRecord,
          `the command must be a service, no record found; ${toolItems.join(", ")}`,
        );
        unit = JSON.parse(launchedRecord.record_json).unitName;
        expect(unit).toMatch(/^openclaw-proc-[a-f0-9]{64}\.service$/);
        expect(systemctl("show", "--property=ActiveState,SubState", "--", unit).stdout).toBe(
          "ActiveState=active\nSubState=running\n",
        );

        await writeFile(release, "");
        const deadline = performance.now() + 30_000;
        while (savedResults() === 0) {
          assert.ok(performance.now() < deadline, "the result was never saved");
          await nextTurn();
        }
        await instance.crashGateway();
        await disconnect();
        const atCrash = processRecord();
        assert(atCrash, "the process record must survive the crash");
        expect(JSON.parse(atCrash.record_json)).toMatchObject({ result: { reason: "exit" } });
        // Otherwise the kill came too late to test anything.
        expect(JSON.parse(atCrash.record_json).notificationSettled).not.toBe(true);
        expect(Math.max(...noticeCounts)).toBe(0);

        await start();
        await vi.waitFor(() => expect(Math.max(...noticeCounts)).toBeGreaterThan(0), 30_000);
        await vi.waitFor(() => {
          expect(JSON.parse(processRecord()!.record_json).notificationSettled).toBe(true);
        }, 30_000);
        await delay(3_000);
        expect(await deliveredCount("AFTER_THE_CRASH")).toEqual({ notices: 1, results: 1 });

        // As if the settled record never reached the disk either: the row was delivered by now.
        await disconnect();
        await instance.stopGateway();
        const db = new DatabaseSync(statePath);
        try {
          db.prepare("UPDATE durable_background_processes SET record_json = ? WHERE id = ?").run(
            atCrash.record_json,
            atCrash.id,
          );
        } finally {
          db.close();
        }
        await start();
        await vi.waitFor(() => {
          expect(JSON.parse(processRecord()!.record_json).notificationSettled).toBe(true);
        }, 30_000);
        await delay(3_000);
        expect(await deliveredCount("AFTER_A_SECOND_RESTART")).toEqual({ notices: 1, results: 1 });
      },
      disconnect,
      () => instance.cleanup(),
      () => {
        // Only the unit this test started.
        if (unit) {
          systemctl("stop", "--", unit);
          systemctl("reset-failed", "--", unit);
        }
      },
      () => closeHttpServer(provider),
    );
  },
);

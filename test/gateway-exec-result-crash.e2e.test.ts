import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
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

// Stands in for the systemd user manager, which must outlive the killed Gateway.
const managerSource = `#!${process.execPath}
const fs = require("node:fs");
const file = process.env.OPENCLAW_DURABLE_MANAGER_FIXTURE;
const args = process.argv.slice(2);
fs.appendFileSync(file + ".calls", args.join(" ").slice(0, 200) + "\\n");
const unit = args.find((arg) => arg.startsWith("--unit="));
if (args.includes("--version")) console.log("systemd 250");
else if (args.includes("--property=Version")) console.log("Version=250");
else if (args.includes("show-environment")) console.log("");
else if (unit) {
  const output = args.find((arg) => arg.startsWith("--property=StandardOutput=append:"));
  fs.writeFileSync(file, "running");
  if (output) fs.appendFileSync(output.slice(output.indexOf("append:") + 7), "answer 42\\n");
} else if (args.includes("stop") || args.includes("reset-failed")) fs.writeFileSync(file, "gone");
else if (args.includes("show")) {
  const state = fs.readFileSync(file, "utf8");
  if (state === "gone") {
    console.log("LoadState=not-found");
    process.exitCode = 4;
  } else {
    const running = state === "running";
    console.log("LoadState=loaded\\nActiveState=active\\nSubState=" + (running ? "running" : "exited") +
      "\\nMainPID=" + (running ? "4321" : "0") + "\\nExecMainCode=1\\nExecMainStatus=0\\nResult=success");
  }
} else process.exitCode = 1;
`;

it.skipIf(process.platform !== "linux")(
  "delivers a service result once when the Gateway is killed between saving and settling it",
  { timeout: 180_000 },
  async ({ signal, onTestFailed }) => {
    const failed = createDeferred<never>();
    void failed.promise.catch(() => {});
    const launched = createDeferred();
    let calls = 0;
    let lastInput = "";
    // The history a model request carries, so a repeated result shows up as a second notice.
    const noticeCounts: number[] = [];
    const provider = restartProviderServer(
      failed,
      async (_request, response, body) => {
        const input = JSON.stringify(body.input);
        // Titles and other side requests carry no tools.
        const agentTurn = restartToolNames(body).includes("exec");
        if (agentTurn) {
          calls += 1;
          const items = Array.isArray(body.input) ? body.input : [];
          lastInput = JSON.stringify(
            items.filter((item) => JSON.stringify(item).includes("function_call")),
          );
          noticeCounts.push(input.match(NOTICE)?.length ?? 0);
        }
        if (agentTurn && calls === 1) {
          writeRestartToolCall(
            response,
            "service",
            "exec",
            { command: "echo service", background: true, timeoutSeconds: 600 },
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
      DBUS_SESSION_BUS_ADDRESS: "unix:path=synthetic-user-manager",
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
    const bin = instance.state.path("systemd-bin");
    const manager = instance.state.path("systemd-manager");
    await mkdir(bin);
    await writeFile(manager, "gone");
    await writeFile(path.join(bin, "systemctl"), managerSource, { mode: 0o700 });
    await symlink("systemctl", path.join(bin, "systemd-run"));
    Object.assign(instance.env, {
      PATH: `${bin}${path.delimiter}${process.env.PATH ?? "/usr/bin:/bin"}`,
      OPENCLAW_DURABLE_MANAGER_FIXTURE: manager,
      XDG_RUNTIME_DIR: instance.state.path("runtime"),
    });
    const sessionKey = "agent:main:service-result";
    const statePath = resolveOpenClawStateSqlitePath(instance.env);
    const read = <T>(file: string, sql: string): T | undefined => {
      const db = new DatabaseSync(file, { readOnly: true });
      try {
        return db.prepare(sql).get() as T | undefined;
      } finally {
        db.close();
      }
    };
    const processRecord = () =>
      read<{ id: string; record_json: string }>(
        statePath,
        "SELECT id, record_json FROM durable_background_processes",
      );
    const savedResults = () =>
      read<{ count: number }>(
        resolveOpenClawAgentSqlitePath({ agentId: "main", env: instance.env }),
        "SELECT count(*) AS count FROM session_pending_inputs WHERE idempotency_key LIKE 'exec:%'",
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
      return noticeCounts.at(-1);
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
        await delay(1_000);
        assert.equal(
          await readFile(manager, "utf8"),
          "running",
          `the command must be a service: ${lastInput}\nmanager calls:\n${await readFile(`${manager}.calls`, "utf8").catch(() => "none")}`,
        );

        await writeFile(manager, "exited");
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
        expect(await deliveredCount("AFTER_THE_CRASH")).toBe(1);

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
        expect(await deliveredCount("AFTER_A_SECOND_RESTART")).toBe(1);
      },
      disconnect,
      () => instance.cleanup(),
      () => closeHttpServer(provider),
    );
  },
);

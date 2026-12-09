import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { asRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import { readTranscriptExportSnapshotReadOnlySync } from "../src/config/sessions/session-accessor.sqlite-export-read.js";
import type { GatewayClient } from "../src/gateway/client.js";
import { findSubagentSpawnReceipt } from "../src/gateway/server.subagent-stop-settlement.product.test-support.js";
import { buildMockOpenAiResponsesProvider } from "../src/gateway/test-openai-responses-model.js";
import { openNodeSqliteDatabase } from "../src/infra/node-sqlite.js";
import { reserveTestPortListener } from "../src/test-utils/port-claims.js";
import { restartResumeConfig } from "./gateway-restart-resume.test-support.js";
import {
  connectRestartClient,
  readRestartSession,
  restartProviderServer,
  restartResumeEnv,
  restartToolNames,
  writeRestartJsonText,
  writeRestartPlugin,
  writeRestartToolCall,
} from "./gateway-restart.test-support.js";
import { writeOpenAiResponsesText } from "./helpers/openai-responses-sse.js";
import { createOpenClawTestInstance } from "./helpers/openclaw-test-instance.js";
import { createDeferred } from "./helpers/promise.js";
import { runQaGatewayFixture } from "./helpers/qa-gateway-cleanup.js";

const INTERRUPTED_STATUS = "The Gateway restarted without confirming this subagent's result.";
const PARENT_REPLY = "PARENT_RECEIVED_INTERRUPTED_CHILD";
const KEY_LOG_LINES =
  /orphaned-run-interrupted|HANDOFF_PREPARATION_HELD|Subagent completion direct announce failed|Pending input ownership ended/u;

it.skipIf(process.platform === "win32")(
  "retries an interrupted child's completion after a failed handoff and reaches the parent once",
  { timeout: 180_000 },
  async ({ signal, onTestFailed }) => {
    const rootKey = "agent:main:dashboard:interrupted-completion";
    const failed = createDeferred<never>();
    void failed.promise.catch(() => {});
    let sequence = 0;
    let childKey: string | undefined;
    let childRequests = 0;
    const completionRequests: string[] = [];
    let holdPreparation = true;
    let heldPreparation: (() => void) | undefined;
    const proof = (line: string) =>
      process.stdout.write(`[interrupted-completion-proof] ${line}\n`);
    const reservation = await reserveTestPortListener({
      offsets: [0],
      signal,
      createListener: () =>
        restartProviderServer(
          failed,
          async (request, response, body) => {
            if (request.url === "/hold-completion-preparation") {
              if (holdPreparation) {
                heldPreparation = () => response.end("{}");
              } else {
                response.end("{}");
              }
              return;
            }
            const input = Array.isArray(body.input) ? body.input : [];
            const text = JSON.stringify(input);
            const tools = restartToolNames(body);
            const ordinal = ++sequence;
            const reply = (value: string) =>
              body.stream === false
                ? writeRestartJsonText(response, value, String(ordinal))
                : writeOpenAiResponsesText(response, {
                    text: value,
                    messageId: `msg_interrupted_${ordinal}`,
                    responseId: `resp_interrupted_${ordinal}`,
                  });
            if (!tools.length) {
              reply("Synthetic interrupted completion session");
              return;
            }
            if (
              text.includes("INTERRUPTED_CHILD_TASK") &&
              !text.includes("INTERRUPTED_ROOT_TASK")
            ) {
              // Hold every child attempt; only the restart-loop breaker ends this child.
              childRequests++;
              return;
            }
            assert(text.includes("INTERRUPTED_ROOT_TASK"), "Unexpected synthetic request");
            if (text.includes("[Internal task completion event]")) {
              completionRequests.push(text);
              reply(PARENT_REPLY);
              return;
            }
            const spawned = input.find(
              (item) => isRecord(item) && item.type === "function_call_output",
            );
            if (!spawned) {
              const args = {
                task: "INTERRUPTED_CHILD_TASK",
                context: "isolated",
                expectsCompletionMessage: true,
              };
              const wireName = tools.includes("sessions_spawn")
                ? "sessions_spawn"
                : "dispatch_action";
              writeRestartToolCall(
                response,
                "interrupted",
                wireName,
                wireName === "sessions_spawn" ? args : { id: "sessions_spawn", args },
                ordinal,
              );
              return;
            }
            const receipt = findSubagentSpawnReceipt(spawned.output);
            assert(receipt, `Spawn did not return an accepted child: ${String(spawned.output)}`);
            childKey ??= receipt.childSessionKey;
            reply("PARENT_WAITING_FOR_CHILD");
          },
          { ignoreAborted: true },
        ),
    });
    const model = buildMockOpenAiResponsesProvider(`http://127.0.0.1:${reservation.claim.port}/v1`);
    const base = restartResumeConfig(model);
    const instance = await createOpenClawTestInstance({
      name: "gateway-interrupted-completion",
      signal,
      config: { ...base, tools: { ...base.tools, allow: ["sessions_spawn"] } },
      env: restartResumeEnv,
    });
    const holdMarker = instance.state.path("hold-completion-preparation");
    const pluginDir = instance.state.path("held-completion-preparation");
    await writeRestartPlugin(
      pluginDir,
      {
        id: "held-completion-preparation",
        activation: { onStartup: true },
        configSchema: { type: "object", properties: {} },
      },
      `import { existsSync, unlinkSync } from "node:fs";
      export default { id: "held-completion-preparation", register(api) {
        api.on("before_model_resolve", async (_event, ctx) => {
          if (ctx.sessionKey !== ${JSON.stringify(rootKey)} || !existsSync(${JSON.stringify(holdMarker)})) return;
          unlinkSync(${JSON.stringify(holdMarker)});
          api.logger.info("HANDOFF_PREPARATION_HELD");
          await fetch(${JSON.stringify(`http://127.0.0.1:${reservation.claim.port}/hold-completion-preparation`)}, { method: "POST", body: "{}" });
        });
      } };`,
    );
    await instance.state.writeConfig({
      ...asRecord(JSON.parse(await readFile(instance.configPath, "utf8"))),
      plugins: {
        enabled: true,
        load: { paths: [pluginDir] },
        allow: ["held-completion-preparation", "openai"],
        slots: { memory: "none" },
        entries: {
          "held-completion-preparation": {
            enabled: true,
            hooks: { allowConversationAccess: true },
          },
        },
      },
    });
    // A resumed child takes over its record under a new run id.
    const readChildRun = () => {
      assert(childKey);
      const db = openNodeSqliteDatabase(path.join(instance.stateDir, "state", "openclaw.sqlite"), {
        readOnly: true,
      });
      try {
        const row = db
          .prepare(
            "SELECT payload_json FROM subagent_runs WHERE child_session_key = ? ORDER BY created_at DESC LIMIT 1",
          )
          .get(childKey);
        assert(typeof row?.payload_json === "string");
        const stored = asRecord(JSON.parse(row.payload_json));
        return isRecord(stored.parentCompletion) ? stored.parentCompletion : stored;
      } finally {
        db.close();
      }
    };
    const readCompletionInput = () => {
      const db = openNodeSqliteDatabase(
        path.join(instance.state.agentDir("main"), "openclaw-agent.sqlite"),
        { readOnly: true },
      );
      try {
        return db
          .prepare(
            "SELECT state, consumed_event_id IS NOT NULL AS consumed FROM session_pending_inputs WHERE session_key = ? AND idempotency_key LIKE ?",
          )
          .get(rootKey, `announce:v1:${childKey}:%`);
      } finally {
        db.close();
      }
    };
    const readParentEvents = () => {
      const agentDir = instance.state.agentDir("main");
      const session = readRestartSession(agentDir, rootKey);
      assert(typeof session?.sessionId === "string");
      return (
        readTranscriptExportSnapshotReadOnlySync({
          agentId: "main",
          sessionKey: rootKey,
          sessionId: session.sessionId,
          storePath: path.join(agentDir, "openclaw-agent.sqlite"),
        })?.events ?? []
      );
    };
    const keyLogLines = () =>
      instance
        .logs()
        .split("\n")
        .filter((line) => KEY_LOG_LINES.test(line))
        .map((line) => line.slice(0, 260));
    let client: GatewayClient | undefined;
    let phase = "startup";
    onTestFailed(() => {
      process.stderr.write(`interrupted completion phase=${phase}\n${instance.logs()}\n`);
    });
    const restart = async (crash: boolean) => {
      if (crash) {
        await instance.crashGateway();
      }
      await client?.stopAndWait();
      client = undefined;
      await instance.startGateway();
      client = await connectRestartClient(instance, {}, signal);
    };
    await runQaGatewayFixture(
      async () => {
        await instance.startGateway();
        client = await connectRestartClient(instance, {}, signal);
        await client.request("sessions.create", { key: rootKey, agentId: "main" });
        const root = await client.request<{ runId: string }>("chat.send", {
          sessionKey: rootKey,
          message: "INTERRUPTED_ROOT_TASK",
          idempotencyKey: randomUUID(),
          deliver: false,
        });
        expect(
          await client.request("agent.wait", { runId: root.runId, timeoutMs: 30_000 }),
        ).toMatchObject({ status: "ok" });
        await vi.waitFor(() => expect(childRequests).toBe(1), { timeout: 30_000 });
        assert(childKey);
        // Three unclean boots inside five minutes trip the restart-loop breaker: the first two
        // crashes resume the running child, and the third settles it as interrupted.
        phase = "restart loop";
        for (const resumed of [2, 3]) {
          await restart(true);
          await vi.waitFor(() => expect(childRequests).toBe(resumed), { timeout: 30_000 });
        }
        await writeFile(holdMarker, "hold the interrupted completion before the parent reads it");
        await restart(true);
        phase = "interrupted completion held before consumption";
        await vi.waitFor(() => expect(heldPreparation).toBeDefined(), { timeout: 30_000 });
        expect(readChildRun()).toMatchObject({
          endedReason: "gateway-restart",
          execution: { status: "terminal" },
          delivery: { status: "pending", requesterDelivery: { state: "waiting" } },
        });
        expect(readCompletionInput()).toEqual({ state: "queued", consumed: 0 });
        expect(completionRequests).toHaveLength(0);
        proof(
          `child ${childKey} ended ${String(readChildRun().endedReason)}; its completion turn is queued and unconsumed: ${JSON.stringify(readCompletionInput())}`,
        );
        phase = "handoff fails before the parent consumes it";
        proof("injecting a Gateway crash while the parent's completion turn is held");
        holdPreparation = false;
        await restart(true);
        heldPreparation?.();
        phase = "announcement owner retries the completion";
        await vi.waitFor(
          async () => {
            expect(asRecord(readChildRun().delivery).status).toBe("delivered");
            const history = await client!.request<{ sessionInfo: { hasActiveRun: boolean } }>(
              "chat.history",
              { sessionKey: rootKey },
            );
            expect(history.sessionInfo.hasActiveRun).toBe(false);
          },
          { timeout: 30_000 },
        );
        const events = readParentEvents();
        const history = await client.request<{ messages: unknown[] }>("chat.history", {
          sessionKey: rootKey,
        });
        const outcome = {
          delivery: readChildRun().delivery,
          completionRequests: completionRequests.map((text) =>
            text.includes(INTERRUPTED_STATUS) ? "interrupted" : "other",
          ),
          parentTurnsFromChild: events.filter(
            (event) =>
              isRecord(event) &&
              event.type === "message" &&
              isRecord(event.message) &&
              event.message.role === "user" &&
              isRecord(event.message.provenance) &&
              event.message.provenance.sourceSessionKey === childKey &&
              event.message.provenance.sourceTool === "subagent_announce",
          ).length,
          parentReplies: history.messages.filter(
            (message) =>
              isRecord(message) &&
              message.role === "assistant" &&
              JSON.stringify(message.content).includes(PARENT_REPLY),
          ).length,
          historyFallbacks: events.filter(
            (event) =>
              isRecord(event) &&
              event.type === "custom_message" &&
              event.customType === "subagent-completion",
          ).length,
          retryRefused: instance.logs().includes("Pending input ownership ended"),
        };
        proof(`after the retry: ${JSON.stringify(outcome)}`);
        for (const line of keyLogLines()) {
          proof(`gateway: ${line}`);
        }
        expect(outcome).toEqual({
          delivery: expect.objectContaining({
            status: "delivered",
            requesterDelivery: expect.objectContaining({ state: "consumed" }),
          }),
          completionRequests: ["interrupted"],
          parentTurnsFromChild: 1,
          parentReplies: 1,
          historyFallbacks: 0,
          retryRefused: false,
        });
      },
      async () => {
        heldPreparation?.();
        await client?.stopAndWait();
      },
      instance.cleanup,
      async () => reservation.listener.closeAllConnections(),
      reservation.releaseListener,
      reservation.claim.release,
    );
  },
);

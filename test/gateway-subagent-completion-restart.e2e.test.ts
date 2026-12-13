import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import path from "node:path";
import { asRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import { readTranscriptExportSnapshotReadOnlySync } from "../src/config/sessions/session-accessor.sqlite-export-read.js";
import type { GatewayClient } from "../src/gateway/client.js";
import {
  findSubagentRecords,
  findSubagentSpawnReceipt,
} from "../src/gateway/server.subagent-stop-settlement.product.test-support.js";
import { buildMockOpenAiResponsesProvider } from "../src/gateway/test-openai-responses-model.js";
import { openNodeSqliteDatabase } from "../src/infra/node-sqlite.js";
import { closeOpenClawStateDatabaseAsync } from "../src/state/openclaw-state-db.js";
import { setUserProfileRole } from "../src/state/user-profile-writes.worker.js";
import { reserveTestPortListener } from "../src/test-utils/port-claims.js";
import { restartResumeConfig } from "./gateway-restart-resume.test-support.js";
import {
  connectProxiedRestartOperator,
  connectRestartClient,
  readRestartSession,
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

const MISSING_REQUESTER_NOTICE =
  "I did not resume this run after the Gateway restarted. " +
  "The original requester's sign-in was not saved, so its permissions cannot be checked. " +
  "Send a new message to start the task with your current permissions.";

it
  .skipIf(process.platform === "win32")
  .for([
    "nested",
    "captured",
    "announcing",
    "preparing-announcing",
    "announcing-crash",
    "announcing-revoked",
    "announcing-revoked-crash",
    "private-announcing",
    "private-queued-announcing",
    "spawned-private-announcing",
    "private-announcing-crash",
    "busy-requester",
    "retrying-requester",
    "unmarked-requester",
    "stale-settle-requester",
  ] as const)(
  "recovers session completion custody through a real Gateway restart (%s)",
  { timeout: 180_000 },
  async (kind, { signal, onTestFailed, onTestFinished }) => {
    const interruptAnnounce = kind.includes("announcing");
    const crash = kind.endsWith("-crash");
    const revoked = kind.includes("-revoked");
    const refusesInterruptedAnnounce = revoked || kind === "private-announcing-crash";
    const checkSettleRecovery = kind.startsWith("announcing");
    const preparingAnnounce = kind === "preparing-announcing";
    const rewriteRequesterMarkers =
      kind === "unmarked-requester" || kind === "stale-settle-requester";
    const holdCompletionPreparation = preparingAnnounce || rewriteRequesterMarkers;
    const queuedPrivateAnnounce = kind === "private-queued-announcing";
    const unconsumedAnnounce = preparingAnnounce || queuedPrivateAnnounce;
    const privateContinuation = kind.includes("private-");
    const spawnedRequester = kind === "spawned-private-announcing";
    const busyRequester = kind === "busy-requester";
    const retryingRequester = kind === "retrying-requester";
    let rootKey = "agent:main:dashboard:restart-hub";
    let childKey: string | undefined;
    let siblingKey: string | undefined;
    let leaf: { runId: string; childSessionKey: string } | undefined;
    let spawnedRoot: { runId: string; childSessionKey: string } | undefined;
    let initialized: { runId: string; childSessionKey: string }[] = [];
    const failed = createDeferred<never>();
    void failed.promise.catch(() => {});
    let sequence = 0;
    let restarted = false;
    let leafStarted = false;
    let childStarted = false;
    let childRunId: string | undefined;
    let capturedRunId: string | undefined;
    let crashedRequesterRunId: string | undefined;
    let refusedRequesterRunId: string | undefined;
    let refusalNoticeCount = 0;
    let finishCaptured: (() => void) | undefined;
    let finishChild: (() => void) | undefined;
    let heldResponse: ServerResponse | undefined;
    let releasePreparation: (() => void) | undefined;
    let rootReceivedRecovery = false;
    let rootRecoveryRequests = 0;
    let rootReceivedChildError = false;
    let resumedChildRequests = 0;
    const reservation = await reserveTestPortListener({
      offsets: [0],
      signal,
      createListener: () =>
        restartProviderServer(
          failed,
          async (request, response, body) => {
            if (request.url === "/hold-completion-preparation") {
              if (restarted) {
                response.end("{}");
              } else {
                heldResponse = response;
                releasePreparation = () => response.end("{}");
              }
              return;
            }
            const input = Array.isArray(body.input) ? body.input : [];
            const text = JSON.stringify(input);
            const capturedCompletionInputs = input.filter((item) => {
              const content = JSON.stringify(item);
              return (
                content.includes("[Internal task completion event]") &&
                content.includes("CAPTURED_CUSTODY_RESULT")
              );
            });
            const tools = restartToolNames(body);
            const ordinal = ++sequence;
            const reply = (value: string) =>
              body.stream === false
                ? writeRestartJsonText(response, value, String(ordinal))
                : writeOpenAiResponsesText(response, {
                    text: value,
                    messageId: `msg_custody_${ordinal}`,
                    responseId: `resp_custody_${ordinal}`,
                  });
            const call = (name: string, args: object) => {
              const wireName = tools.includes(name) ? name : "dispatch_action";
              expect(tools).toContain(wireName);
              writeRestartToolCall(
                response,
                "custody",
                wireName,
                wireName === name ? args : { id: name, args },
                ordinal,
              );
            };
            if (!tools.length) {
              reply("Synthetic restart custody session");
              return;
            }
            if (text.includes("CUSTODY_ROOT_TASK")) {
              const hasRecovery = text.includes(
                "A running child resumes on its own only after a graceful restart.",
              );
              rootReceivedRecovery ||= hasRecovery;
              if (hasRecovery && restarted) {
                rootRecoveryRequests++;
              }
              rootReceivedChildError ||= text.includes("Gateway stopped");
              const latestUserInput = input.findLast(
                (item) =>
                  isRecord(item) &&
                  item.role === "user" &&
                  !JSON.stringify(item).includes("OpenClaw runtime context:"),
              );
              if (
                unconsumedAnnounce &&
                capturedCompletionInputs.length === 0 &&
                JSON.stringify(latestUserInput).includes(
                  "The Gateway restarted while you were working.",
                )
              ) {
                // Recovery can show pending-result context before the separate completion arrives.
                reply("HUB_RESUMED_WAITING_FOR_COMPLETION");
                return;
              }
              const receipts = input.flatMap((item) =>
                isRecord(item) && item.type === "function_call_output"
                  ? findSubagentRecords(
                      item.output,
                      (value) =>
                        value.status === "accepted" &&
                        typeof value.runId === "string" &&
                        typeof value.sessionKey === "string",
                    )
                  : [],
              );
              const childReceipt = receipts.find((value) => value.sessionKey === childKey);
              const siblingReceipt = receipts.find((value) => value.sessionKey === siblingKey);
              if (typeof childReceipt?.runId === "string") {
                childRunId ??= childReceipt.runId;
              }
              if (typeof siblingReceipt?.runId === "string") {
                capturedRunId ??= siblingReceipt.runId;
              }
              if (queuedPrivateAnnounce && !restarted && text.includes("NESTED_CHILD_RECONCILED")) {
                heldResponse = response;
                return;
              }
              if (
                text.includes("CAPTURED_CUSTODY_RESULT") &&
                (kind !== "nested" || text.includes("NESTED_CHILD_RECONCILED"))
              ) {
                if (retryingRequester && !restarted) {
                  response.writeHead(400, { "content-type": "application/json" });
                  response.end(
                    JSON.stringify({ error: { message: "Synthetic announce unavailable" } }),
                  );
                  return;
                }
                if (interruptAnnounce && !restarted) {
                  heldResponse = response;
                  return;
                }
                if (spawnedRequester) {
                  expect(capturedCompletionInputs).toHaveLength(1);
                }
                reply("HUB_RECEIVED_RESTART_COMPLETION");
              } else if (!childRunId) {
                call("sessions_send", {
                  sessionKey: childKey,
                  message: "CUSTODY_CHILD_TASK",
                  timeoutSeconds: 0,
                });
              } else if (!capturedRunId) {
                call("sessions_send", {
                  sessionKey: siblingKey,
                  message: "CUSTODY_SIBLING_TASK",
                  timeoutSeconds: 0,
                });
              } else if (busyRequester || retryingRequester) {
                if (restarted || retryingRequester) {
                  reply("HUB_WAITING_FOR_OWNED_RESULTS");
                }
              } else if (
                privateContinuation ||
                text.includes("already_pending") ||
                text.includes("nothing_pending")
              ) {
                reply("HUB_WAITING_FOR_OWNED_RESULTS");
              } else {
                call("sessions_yield", {});
              }
              return;
            }
            if (text.includes("CUSTODY_CREATE_REQUESTER")) {
              spawnedRoot ??= input.flatMap((item) => {
                const receipt =
                  isRecord(item) && item.type === "function_call_output"
                    ? findSubagentSpawnReceipt(item.output)
                    : undefined;
                return receipt ? [receipt] : [];
              })[0];
              if (spawnedRoot) {
                reply("REQUESTER_READY");
              } else {
                call("sessions_spawn", {
                  task: "INITIALIZE_CUSTODY_SESSION",
                  context: "isolated",
                  visible: true,
                  expectsCompletionMessage: false,
                });
              }
              return;
            }
            if (text.includes("CUSTODY_SETUP_TASK")) {
              initialized = input.flatMap((item) => {
                if (!isRecord(item) || item.type !== "function_call_output") {
                  return [];
                }
                const receipt = findSubagentSpawnReceipt(item.output);
                return receipt ? [receipt] : [];
              });
              childKey = initialized[0]?.childSessionKey;
              siblingKey = initialized[1]?.childSessionKey;
              if (initialized.length < 2) {
                call("sessions_spawn", {
                  task: "INITIALIZE_CUSTODY_SESSION",
                  context: "isolated",
                  visible: true,
                  expectsCompletionMessage: false,
                });
              } else {
                reply("CUSTODY_SETUP_COMPLETE");
              }
              return;
            }
            if (text.includes("CUSTODY_CHILD_TASK")) {
              childStarted = true;
              if (restarted) {
                resumedChildRequests++;
                reply("NESTED_CHILD_RECONCILED");
                return;
              }
              if (kind !== "nested") {
                finishChild = () => reply("NESTED_CHILD_RECONCILED");
                return;
              }
              leaf ??= input.flatMap((item) => {
                const receipt =
                  isRecord(item) && item.type === "function_call_output"
                    ? findSubagentSpawnReceipt(item.output)
                    : undefined;
                return receipt ? [receipt] : [];
              })[0];
              call(
                leaf ? "sessions_yield" : "sessions_spawn",
                leaf
                  ? {}
                  : {
                      task: "CUSTODY_LEAF_TASK",
                      context: "isolated",
                      expectsCompletionMessage: true,
                    },
              );
              return;
            }
            if (text.includes("CUSTODY_SIBLING_TASK")) {
              finishCaptured = () => reply("CAPTURED_CUSTODY_RESULT");
              return;
            }
            if (text.includes("INITIALIZE_CUSTODY_SESSION")) {
              reply("SESSION_READY");
              return;
            }
            assert(text.includes("CUSTODY_LEAF_TASK"), "Unexpected synthetic request");
            leafStarted = true;
            if (restarted) {
              // A leaf running at graceful shutdown resumes on its own after the restart.
              reply("LEAF_RECONCILED");
            }
          },
          { ignoreAborted: true },
        ),
    });
    const model = buildMockOpenAiResponsesProvider(`http://127.0.0.1:${reservation.claim.port}/v1`);
    const base = restartResumeConfig(model);
    const origin = "https://completion.restart.example.test";
    const requester = "requester@completion.restart.example.test";
    const observer = "observer@completion.restart.example.test";
    const scopes = ["operator.read", "operator.write"];
    const instance = await createOpenClawTestInstance({
      name: "gateway-completion-restart",
      signal,
      config: {
        ...base,
        ...(checkSettleRecovery && {
          gateway: {
            mode: "local",
            bind: "loopback",
            roles: {
              default: "operator",
              definitions: {
                operator: {
                  scopes: ["operator.admin"],
                  agents: "*",
                  sessions: { others: "write" },
                },
                reader: {
                  scopes: ["operator.read"],
                  agents: "*",
                  sessions: { others: "view" },
                },
              },
            },
            trustedProxies: ["127.0.0.1", "::1"],
            auth: {
              mode: "trusted-proxy",
              token: undefined,
              trustedProxy: {
                userHeader: "x-forwarded-user",
                requiredHeaders: ["x-forwarded-proto"],
                allowLoopback: true,
                deviceAutoApprove: { enabled: true, scopes },
              },
              identityScopes: { [observer]: ["operator.admin"] },
            },
            controlUi: { enabled: false, allowedOrigins: [origin] },
          },
        }),
        tools: { ...base.tools, allow: ["sessions_send", "sessions_spawn", "sessions_yield"] },
      },
      env: {
        ...restartEnv,
        // Recovery and SQLite readers must see the live Gateway as the state owner.
        VITEST: undefined,
        NODE_ENV: undefined,
        OPENCLAW_NO_RESPAWN: "1",
        OPENCLAW_GATEWAY_RESTART_TRACE: "1",
      },
    });
    if (holdCompletionPreparation) {
      const pluginDir = instance.state.path("held-completion-preparation");
      await writeRestartPlugin(
        pluginDir,
        {
          id: "held-completion-preparation",
          activation: { onStartup: true },
          configSchema: { type: "object", properties: {} },
        },
        `export default { id: "held-completion-preparation", register(api) {
        api.on("before_model_resolve", async (event, ctx) => {
          if (ctx.sessionKey === ${JSON.stringify(rootKey)} && event.prompt.includes("CAPTURED_CUSTODY_RESULT"))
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
    }
    vi.stubEnv("OPENCLAW_STATE_DIR", instance.stateDir);
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const connect = async (user = requester) => {
      if (!checkSettleRecovery) {
        return connectRestartClient(instance, {}, signal);
      }
      const client = await connectProxiedRestartOperator(instance, {
        user,
        origin,
        scopes: user === observer ? ["operator.admin"] : scopes,
        signal,
      });
      return { request: client.call, stopAndWait: client.close };
    };
    const readRun = (runId: string) => {
      const db = openNodeSqliteDatabase(path.join(instance.stateDir, "state", "openclaw.sqlite"), {
        readOnly: true,
      });
      try {
        const row = db
          .prepare("SELECT payload_json FROM subagent_runs WHERE run_id = ?")
          .get(runId);
        assert(typeof row?.payload_json === "string");
        const stored: unknown = JSON.parse(row.payload_json);
        assert(isRecord(stored));
        return isRecord(stored.parentCompletion) ? stored.parentCompletion : stored;
      } finally {
        db.close();
      }
    };
    // A resumed child's run takes over its record under the resumed run's id.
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
        const stored: unknown = JSON.parse(row.payload_json);
        assert(isRecord(stored));
        return isRecord(stored.parentCompletion) ? stored.parentCompletion : stored;
      } finally {
        db.close();
      }
    };
    const readRequesterEvents = () => {
      const agentDir = instance.state.agentDir("main");
      const session = readRestartSession(agentDir, rootKey);
      assert(typeof session?.sessionId === "string");
      return readTranscriptExportSnapshotReadOnlySync({
        agentId: "main",
        sessionKey: rootKey,
        sessionId: session.sessionId,
        storePath: path.join(agentDir, "openclaw-agent.sqlite"),
      })?.events;
    };
    const isCapturedStatus = (event: unknown) =>
      isRecord(event) &&
      event.type === "custom_message" &&
      event.customType === "subagent-completion" &&
      event.display === false &&
      isRecord(event.details) &&
      Array.isArray(event.details.childRunIds) &&
      event.details.childRunIds.includes(capturedRunId) &&
      typeof event.content === "string" &&
      event.content.includes(
        `(session ${siblingKey}, run ${capturedRunId}): completed\n\nCAPTURED_CUSTODY_RESULT`,
      );
    const readCapturedInputs = () =>
      readRequesterEvents()?.filter((event) => {
        if (!isRecord(event)) {
          return false;
        }
        if (isCapturedStatus(event)) {
          return true;
        }
        if (busyRequester || retryingRequester) {
          return (
            event.type === "message" &&
            isRecord(event.message) &&
            event.message.role === "user" &&
            isRecord(event.message.provenance) &&
            event.message.provenance.sourceSessionKey === siblingKey &&
            event.message.provenance.sourceTool === "subagent_announce"
          );
        }
        if (privateContinuation) {
          // Pending-result summaries repeat the text; only the completion event is delivery.
          return (
            event.type === "custom_message" &&
            isRecord(event.details) &&
            Array.isArray(event.details.fragments) &&
            event.details.fragments.some(
              (fragment) =>
                isRecord(fragment) &&
                fragment.kind === "conversation-data" &&
                typeof fragment.text === "string" &&
                fragment.text.startsWith("[Internal task completion event]\n") &&
                fragment.text.includes(`\nsession_key: ${siblingKey}\n`) &&
                fragment.text.includes("CAPTURED_CUSTODY_RESULT"),
            )
          );
        }
        const message =
          event.type === "message" && isRecord(event.message) && event.message.role === "user"
            ? event.message
            : undefined;
        // Restart context can repeat a result. Count only its actual completion input.
        const provenance = asRecord(message?.provenance);
        const completions = asRecord(message?.["__openclaw"]).subagentCompletions;
        return (
          message &&
          provenance.kind === "inter_session" &&
          (provenance.sourceTool === "subagent_settle" ||
            provenance.sourceTool === "subagent_announce") &&
          Array.isArray(completions) &&
          completions.some(
            (completion) =>
              isRecord(completion) &&
              completion.runId === capturedRunId &&
              completion.sessionKey === siblingKey,
          ) &&
          JSON.stringify(message.content).includes("CAPTURED_CUSTODY_RESULT")
        );
      });
    let client: Pick<GatewayClient, "request" | "stopAndWait"> | undefined;
    let phase = "startup";
    onTestFailed(() => {
      process.stderr.write(`completion restart phase=${phase}\n${instance.logs()}\n`);
    });
    await runQaGatewayFixture(
      async () => {
        await instance.startGateway();
        client = await connect();
        const requesterProfile = revoked
          ? (await client.request<{ profile: { id: string } }>("users.self", {})).profile.id
          : undefined;
        await client.request("sessions.create", { key: rootKey, agentId: "main" });
        if (spawnedRequester) {
          const create = await client.request<{ runId: string }>("chat.send", {
            sessionKey: rootKey,
            message: "CUSTODY_CREATE_REQUESTER",
            idempotencyKey: randomUUID(),
            deliver: false,
          });
          expect(
            await client.request("agent.wait", { runId: create.runId, timeoutMs: 15_000 }),
          ).toMatchObject({ status: "ok" });
          assert(spawnedRoot);
          expect(
            await client.request("agent.wait", { runId: spawnedRoot.runId, timeoutMs: 15_000 }),
          ).toMatchObject({ status: "ok" });
          rootKey = spawnedRoot.childSessionKey;
          expect(readRestartSession(instance.state.agentDir("main"), rootKey)).toMatchObject({
            createdVia: "spawn",
          });
        }
        const setup = await client.request<{ runId: string }>("chat.send", {
          sessionKey: rootKey,
          message: "CUSTODY_SETUP_TASK",
          idempotencyKey: randomUUID(),
          deliver: false,
        });
        expect(
          await client.request("agent.wait", { runId: setup.runId, timeoutMs: 15_000 }),
        ).toMatchObject({ status: "ok" });
        expect(initialized).toHaveLength(2);
        for (const child of initialized) {
          expect(
            await client.request("agent.wait", { runId: child.runId, timeoutMs: 15_000 }),
          ).toMatchObject({ status: "ok" });
        }
        const root = await client.request<{ runId: string }>("chat.send", {
          sessionKey: rootKey,
          message: "CUSTODY_ROOT_TASK",
          idempotencyKey: randomUUID(),
          deliver: false,
        });
        phase = "delegation accepted";
        await vi.waitFor(
          async () => {
            await Promise.race([failed.promise, Promise.resolve()]);
            assert(childRunId);
            assert(capturedRunId);
            assert(finishCaptured);
            expect(childStarted).toBe(true);
          },
          { timeout: 30_000 },
        );
        assert(childRunId);
        assert(capturedRunId);
        assert(finishCaptured);
        expect(readRun(childRunId)).toMatchObject({
          spawnMode: "session",
          completionTarget: "parent",
          completion: { required: true },
        });
        if (kind === "nested") {
          expect(
            await client.request("agent.wait", { runId: childRunId, timeoutMs: 15_000 }),
          ).toMatchObject({ status: "ok", yielded: true });
          await vi.waitFor(
            () => {
              expect(leafStarted).toBe(true);
              expect(readRun(childRunId!)).toMatchObject({ pauseReason: "sessions_yield" });
            },
            { timeout: 15_000 },
          );
        }
        if (!busyRequester) {
          expect(
            await client.request("agent.wait", { runId: root.runId, timeoutMs: 15_000 }),
          ).toMatchObject({
            status: "ok",
            ...(privateContinuation || retryingRequester ? {} : { yielded: true }),
          });
        }
        if (privateContinuation) {
          assert(finishChild);
          finishChild();
          await vi.waitFor(
            () =>
              expect(readRun(childRunId!)).toMatchObject({
                delivery: queuedPrivateAnnounce
                  ? { status: "pending", requesterDelivery: { state: "consumed" } }
                  : { status: "delivered" },
              }),
            { timeout: 15_000 },
          );
        }
        phase = "captured result awaiting requester cohort";
        finishCaptured();
        if (busyRequester || retryingRequester) {
          assert(finishChild);
          finishChild();
        }
        await vi.waitFor(
          () =>
            expect(readRun(capturedRunId!)).toMatchObject({
              spawnMode: "session",
              completionTarget: "parent",
              completion: { required: true, resultText: "CAPTURED_CUSTODY_RESULT" },
              delivery: {
                status: retryingRequester ? expect.stringMatching(/pending|delivered/) : "pending",
              },
            }),
          { timeout: 15_000 },
        );
        if (!privateContinuation && !retryingRequester) {
          const before = await client.request<{ messages: unknown[] }>("chat.history", {
            sessionKey: rootKey,
          });
          expect(JSON.stringify(before.messages)).not.toContain("CAPTURED_CUSTODY_RESULT");
        }
        if (retryingRequester) {
          phase = "retry pending after requester settled";
          await vi.waitFor(
            () => {
              expect(readRun(capturedRunId!).delivery).toMatchObject({
                status: "delivered",
                requesterDelivery: { state: "consumed" },
              });
              expect(
                readRestartSession(instance.state.agentDir("main"), rootKey)?.lifecycleRunId,
              ).toBeUndefined();
            },
            { timeout: 30_000 },
          );
        }
        if (interruptAnnounce) {
          assert(finishChild);
          if (!privateContinuation) {
            finishChild();
          }
        }
        if (interruptAnnounce || holdCompletionPreparation) {
          phase = "requester announce in flight";
          const waiting = unconsumedAnnounce || rewriteRequesterMarkers;
          await vi.waitFor(
            () => {
              expect(heldResponse?.destroyed).toBe(false);
              expect(heldResponse?.writableEnded).toBe(false);
              expect(readRun(capturedRunId!).delivery).toMatchObject({
                status: waiting ? "pending" : expect.stringMatching(/^(pending|delivered)$/),
                requesterDelivery: {
                  state: waiting ? "waiting" : "consumed",
                  ...(queuedPrivateAnnounce ? {} : { runId: expect.any(String) }),
                },
              });
              if (!waiting) {
                // Consumption can settle before the held model response finishes.
                expect(readCapturedInputs()).toMatchObject([
                  privateContinuation
                    ? { type: "custom_message", customType: "openclaw.runtime-context" }
                    : {
                        type: "message",
                        message: {
                          __openclaw: {
                            subagentCompletions: expect.arrayContaining([
                              expect.objectContaining({
                                runId: capturedRunId,
                                sessionKey: siblingKey,
                              }),
                            ]),
                          },
                        },
                      },
                ]);
              }
            },
            { timeout: 15_000 },
          );
        }
        phase = "restart";
        if (retryingRequester) {
          const current = readRestartSession(instance.state.agentDir("main"), rootKey);
          expect(current?.resumeAfterRestart).toBeUndefined();
          expect(current?.mainRestartRecovery).toBeUndefined();
          expect(current?.lifecycleRunId).toBeUndefined();
        }
        if (checkSettleRecovery || refusesInterruptedAnnounce) {
          const requesterRunId = readRestartSession(
            instance.state.agentDir("main"),
            rootKey,
          )?.lifecycleRunId;
          assert(typeof requesterRunId === "string");
          crashedRequesterRunId = requesterRunId;
          expect(crashedRequesterRunId).toMatch(
            checkSettleRecovery ? /^announce:requester-settle:/ : /^announce:/,
          );
        }
        if (crash || retryingRequester) {
          await instance.crashGateway();
        } else {
          const stopping = instance.stopGateway();
          if (holdCompletionPreparation) {
            await vi.waitFor(
              () => expect(instance.logs()).toContain("restart.close.session-abort "),
              {
                timeout: 15_000,
              },
            );
            assert(releasePreparation);
            releasePreparation();
          }
          await stopping;
        }
        await client.stopAndWait();
        client = undefined;
        if (requesterProfile) {
          setUserProfileRole(requesterProfile, "reader", { env: instance.env });
          await closeOpenClawStateDatabaseAsync();
        }
        if (refusesInterruptedAnnounce) {
          refusedRequesterRunId = crashedRequesterRunId;
        } else if (kind === "nested" || preparingAnnounce) {
          const stoppedRequester = readRestartSession(instance.state.agentDir("main"), rootKey);
          const stoppedSource = asRecord(
            asRecord(stoppedRequester?.resumeAfterRestart)?.operatorSource,
          );
          if (stoppedSource?.kind === "unavailable") {
            // The child owns its completion, not the yielded root's generic restart.
            // A completion that has not acquired the root lifecycle cannot donate its source.
            if (kind === "nested" && stoppedRequester?.lifecycleRunId === undefined) {
              expect(stoppedRequester).toMatchObject({ lastRunId: root.runId, status: "done" });
            } else {
              expect(stoppedRequester?.lifecycleRunId).toBe(root.runId);
            }
            expect(stoppedSource).toEqual({
              kind: "unavailable",
              reason: "no-source",
            });
            refusedRequesterRunId = root.runId;
          }
        }
        expect(readRun(capturedRunId)).toMatchObject({
          completion: { resultText: "CAPTURED_CUSTODY_RESULT" },
          // Ready child partitions can settle during graceful shutdown. A committed
          // result must already have its one captured input; pending custody stays owed.
          delivery: {
            status: retryingRequester
              ? "delivered"
              : expect.stringMatching(/^(pending|delivered)$/),
          },
        });
        if (asRecord(readRun(capturedRunId).delivery).status === "delivered") {
          const deliveries = readCapturedInputs();
          expect(deliveries).toHaveLength(1);
          if (unconsumedAnnounce) {
            // An unconsumed wake can settle only by appending the result to history.
            expect(isCapturedStatus(deliveries?.[0])).toBe(true);
          }
        } else if (unconsumedAnnounce) {
          expect(readCapturedInputs()).toHaveLength(0);
        }
        if (interruptAnnounce && !unconsumedAnnounce) {
          expect(readRun(capturedRunId)).toMatchObject({
            delivery: { requesterDelivery: { state: "consumed" } },
          });
        }
        if (spawnedRequester) {
          expect(readCapturedInputs()).toHaveLength(1);
          expect(
            readRestartSession(instance.state.agentDir("main"), rootKey)?.resumeAfterRestart,
          ).toBeUndefined();
        }
        if (kind === "captured") {
          // Graceful shutdown keeps the running child's record open for its resumed run.
          expect(readRun(childRunId)).toMatchObject({ execution: { status: "running" } });
        }
        if (rewriteRequesterMarkers) {
          // Recreate the persisted incident state: a settled, unmarked requester still owes
          // this real child result. The preparation barrier prevents graceful shutdown
          // from delivering it before we change the stopped fixture's requester markers.
          const db = openNodeSqliteDatabase(
            path.join(instance.state.agentDir("main"), "openclaw-agent.sqlite"),
          );
          try {
            db.prepare(
              "UPDATE session_nodes SET entry_json = json_remove(entry_json, '$.lifecycleRunId', '$.resumeAfterRestart', '$.mainRestartRecovery') WHERE session_key = ?",
            ).run(rootKey);
            if (kind === "stale-settle-requester") {
              db.prepare(
                "UPDATE session_nodes SET entry_json = json_set(entry_json, '$.lifecycleRunId', ?, '$.resumeAfterRestart', json(?)) WHERE session_key = ?",
              ).run(
                "announce:requester-settle:main:retired-cohort:yield-1",
                JSON.stringify({ queuedInputIds: [], operatorSource: { kind: "unavailable" } }),
                rootKey,
              );
            }
          } finally {
            db.close();
          }
          const current = readRestartSession(instance.state.agentDir("main"), rootKey);
          if (kind === "unmarked-requester") {
            expect(current?.lifecycleRunId).toBeUndefined();
            expect(current?.resumeAfterRestart).toBeUndefined();
          }
          expect(current?.mainRestartRecovery).toBeUndefined();
          expect(readCapturedInputs()).toHaveLength(0);
          expect(readRun(capturedRunId).delivery).toMatchObject({ status: "pending" });
        }
        restarted = true;
        await instance.startGateway();
        client = await connect(revoked ? observer : requester);
        phase = "completion delivery after restart";
        if (spawnedRequester) {
          // Spawned sessions resume through their root. A later turn must see the
          // consumed private input from its transcript, without another delivery.
          const followup = await client.request<{ runId: string }>("chat.send", {
            sessionKey: rootKey,
            message: "Continue from the child result you already received.",
            idempotencyKey: randomUUID(),
            deliver: false,
          });
          expect(
            await client.request("agent.wait", { runId: followup.runId, timeoutMs: 15_000 }),
          ).toMatchObject({ status: "ok" });
        }
        const expectCapturedDelivery = () => {
          expect(readRun(capturedRunId!)).toMatchObject({
            delivery: revoked
              ? { requesterDelivery: { state: "consumed" } }
              : { status: "delivered" },
          });
        };
        await vi.waitFor(
          async () => {
            expectCapturedDelivery();
            expect(readCapturedInputs()).toHaveLength(1);
            const history = await client!.request<{ messages: unknown[] }>("chat.history", {
              sessionKey: rootKey,
            });
            if (refusedRequesterRunId) {
              const notices = history.messages.filter(
                (message) => isRecord(message) && message.customType === "run-failed-before-reply",
              );
              // A still-yielded root can park until its separately authorized child
              // completion supersedes the generic restart marker. Otherwise that
              // marker must produce only the exact missing-requester refusal.
              expect(notices.length).toBeLessThanOrEqual(1);
              if (refusesInterruptedAnnounce) {
                expect(notices).toHaveLength(1);
              } else {
                expect(rootReceivedRecovery).toBe(false);
              }
              for (const notice of notices) {
                expect(notice).toMatchObject({
                  content: expect.stringContaining(
                    revoked
                      ? "Your role on this Gateway does not allow it."
                      : MISSING_REQUESTER_NOTICE,
                  ),
                  openclawRunError: {
                    // Startup can select the child-result continuation after the
                    // stopped root marker; both use the normal recovery refusal.
                    runId: refusesInterruptedAnnounce
                      ? `restart-resume:${refusedRequesterRunId}`
                      : expect.stringMatching(/^restart-resume:/),
                  },
                });
              }
              refusalNoticeCount = notices.length;
            }
            if (!refusesInterruptedAnnounce && !retryingRequester && !queuedPrivateAnnounce) {
              expect(JSON.stringify(history.messages)).toContain("HUB_RECEIVED_RESTART_COMPLETION");
              if (!refusedRequesterRunId) {
                expect(history.messages).not.toEqual(
                  expect.arrayContaining([
                    expect.objectContaining({ customType: "run-failed-before-reply" }),
                  ]),
                );
              }
            }
            if (busyRequester || retryingRequester) {
              expect(readRun(childRunId!)).toMatchObject({ delivery: { status: "delivered" } });
            }
            if (kind === "captured" || kind === "stale-settle-requester") {
              // The running child resumed instead of stopping; its parent gets its result once.
              expect(readChildRun()).toMatchObject({ delivery: { status: "delivered" } });
              expect(readChildRun().runId).not.toBe(childRunId);
              expect(rootReceivedChildError).toBe(false);
              expect(JSON.stringify(readRequesterEvents())).toContain("NESTED_CHILD_RECONCILED");
            }
            if (interruptAnnounce && !unconsumedAnnounce) {
              expect(rootReceivedRecovery).toBe(!spawnedRequester && !refusesInterruptedAnnounce);
            }
            // Later child partitions legitimately run with earlier results in history.
            // Join those turns before the second restart tests settled-receipt idempotence.
            const rootEntry = readRestartSession(instance.state.agentDir("main"), rootKey);
            expect(rootEntry).toBeDefined();
            expect(rootEntry?.lifecycleRunId).toBeUndefined();
            expect(rootEntry?.resumeAfterRestart).toBeUndefined();
          },
          { timeout: 30_000 },
        );
        if (checkSettleRecovery) {
          expect(rootRecoveryRequests).toBe(revoked ? 0 : 1);
        }
        if (refusesInterruptedAnnounce && !revoked) {
          // The saved completion stays in history; a new authenticated request can use it.
          const followup = await client.request<{ runId: string }>("chat.send", {
            sessionKey: rootKey,
            message: "Continue from the child result you already received.",
            idempotencyKey: randomUUID(),
            deliver: false,
          });
          await vi.waitFor(
            async () =>
              expect(
                await client!.request("agent.wait", { runId: followup.runId, timeoutMs: 1_000 }),
              ).toMatchObject({ status: "ok" }),
            { timeout: 30_000 },
          );
        }
        phase = "delivered receipt survives another restart";
        await instance.stopGateway();
        await client.stopAndWait();
        client = undefined;
        await instance.startGateway();
        client = await connect(revoked ? observer : requester);
        const after = await client.request<{ messages: unknown[] }>("chat.history", {
          sessionKey: rootKey,
        });
        if (!retryingRequester && !queuedPrivateAnnounce && !revoked) {
          expect(JSON.stringify(after.messages)).toContain("HUB_RECEIVED_RESTART_COMPLETION");
        }
        expectCapturedDelivery();
        if (refusedRequesterRunId) {
          expect(
            after.messages.filter(
              (message) => isRecord(message) && message.customType === "run-failed-before-reply",
            ),
          ).toHaveLength(refusalNoticeCount);
          if (!refusesInterruptedAnnounce) {
            expect(rootReceivedRecovery).toBe(false);
          }
        }
        expect(instance.logs()).not.toContain("idempotency key conflicts");
        if (kind === "stale-settle-requester") {
          expect(
            readRestartSession(instance.state.agentDir("main"), rootKey)?.resumeAfterRestart,
          ).toBeUndefined();
          expect(instance.logs()).not.toContain("Queued operator authority cannot be recovered");
          expect(instance.logs()).not.toContain("requester-source-unavailable");
          expect(rootReceivedRecovery).toBe(false);
        }
        expect(readCapturedInputs()).toHaveLength(1);
        if (checkSettleRecovery) {
          expect(rootRecoveryRequests).toBe(revoked ? 0 : 1);
        }
        if (kind === "captured" || kind === "stale-settle-requester") {
          expect(resumedChildRequests).toBe(1);
        }
      },
      async () => {
        releasePreparation?.();
        await client?.stopAndWait();
      },
      instance.cleanup,
      async () => reservation.listener.closeAllConnections(),
      reservation.releaseListener,
      reservation.claim.release,
    );
  },
);

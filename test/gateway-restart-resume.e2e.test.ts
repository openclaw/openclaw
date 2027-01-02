import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { asRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import { resolveAgentWorkspaceDir } from "../src/agents/agent-scope-config.js";
import { TRANSCRIPT_CONTINUATION_PROMPT } from "../src/agents/embedded-agent-runner/run/transcript-continuation-prompt.js";
import { CHECKPOINT_INSTRUCTION_MARKER } from "../src/agents/sessions/compaction/checkpoint.js";
import { checkpointText } from "../src/agents/sessions/compaction/checkpoint.test-support.js";
import { replaceSessionEntrySync } from "../src/config/sessions/session-accessor.sqlite-entry-replace.js";
import { readSessionEntrySummariesInWorker } from "../src/config/sessions/session-entry-read-runtime.js";
import { readSessionQueuedInputPage } from "../src/config/sessions/session-pending-input-history.js";
import type { GatewayClient } from "../src/gateway/client.js";
import { findSubagentSpawnReceipt } from "../src/gateway/server.subagent-stop-settlement.product.test-support.js";
import { buildMockOpenAiResponsesProvider } from "../src/gateway/test-openai-responses-model.js";
import { readActiveGatewayLockIdentity } from "../src/infra/gateway-lock.js";
import { writeGatewayRestartIntentSync } from "../src/infra/restart-intent.js";
import {
  closeOpenClawAgentDatabasesAsync,
  openOpenClawAgentDatabase,
} from "../src/state/openclaw-agent-db.js";
import { resolveOpenClawAgentSqlitePath } from "../src/state/openclaw-agent-db.paths.js";
import { closeOpenClawStateDatabaseAsync } from "../src/state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "../src/state/openclaw-state-db.paths.js";
import { setUserProfileRole } from "../src/state/user-profile-writes.worker.js";
import { reserveTestPortListener } from "../src/test-utils/port-claims.js";
import { cleanupSessionStateForTest } from "../src/test-utils/session-state-cleanup.js";
import { restartResumeConfig } from "./gateway-restart-resume.test-support.js";
import {
  connectProxiedRestartOperator,
  connectRestartClient,
  readRestartSession,
  restartProviderServer,
  restartResumeEnv,
  restartToolNames,
  writeRestartPlugin,
  writeRestartJsonText,
  writeRestartToolCall,
} from "./gateway-restart.test-support.js";
import { writeOpenAiResponsesText } from "./helpers/openai-responses-sse.js";
import { createOpenClawTestInstance } from "./helpers/openclaw-test-instance.js";
import { awaitGateBeforeSettlement, createDeferred, withinTest } from "./helpers/promise.js";
import { runQaGatewayFixture } from "./helpers/qa-gateway-cleanup.js";

const RESUME = "The Gateway restarted while you were working.";
const MISSING_REQUESTER_NOTICE =
  "OpenClaw did not resume this run after the Gateway restarted. " +
  "The original requester's sign-in was not saved, so its permissions cannot be checked. " +
  "Send a new message to start the task with your current permissions.";
const SHELL_CHECKPOINT = "no saved terminal result";
const shellCases = [
  { cycle: 30, effect: "committed", expected: "Verified the file; no repeat." },
  { cycle: 31, effect: "absent", expected: "The expected file is absent; no repeat." },
  {
    cycle: 32,
    effect: "unknown",
    expected: "The job outcome is unknown. Independent work checked.",
  },
  { cycle: 33, effect: "saved", expected: "Reused the saved shell result." },
] as const;
const shellEffectFile = (cycle: number) => `shell-effect-${cycle}.txt`;
const UNKNOWN_SHELL = "Its effect is unknown. I paused this turn without retrying the command.";
const RECONCILED_SHELL =
  "Checked the process list. The command outcome is still unknown; OpenClaw did not retry it.";
const INDEPENDENT_FILE = "independent.txt";
const INDEPENDENT_CONTENT = "INDEPENDENT_WORK_AVAILABLE";
const CASES = ["stream", "tool", "parent", "background", "idle", "compact"] as const;
type Case = (typeof CASES)[number];
const agent = (name: Case) => (name === "stream" || name === "tool" ? "other" : "main");
const key = (cycle: number, name: Case) =>
  `agent:${agent(name)}:main:thread:restart-resume-${cycle}-${name}`;
const marker = (cycle: number, name: Case) => `RESTART_CASE_${cycle}_${name}`;
const childMarker = (cycle: number) => `RESTART_CHILD_${cycle}`;
const queued = (cycle: number, ordinal: number) => `QUEUED_BEFORE_RESTART_${cycle}_${ordinal}`;
const LITERAL_QUEUED_COMMAND = "/stop";
const fresh = (cycle: number) => `FRESH_AFTER_RESTART_${cycle}`;
const CRASH_QUEUED = "QUEUED_BEFORE_RESTART_2_0";
const AFTER_CRASH = "FRESH_AFTER_CRASH_WORKS";
const WARMUP = "COMPACTION_HISTORY_TO_SUMMARIZE";
const MEMORY_IMPORT_NOTE = "The restart fixture project is called Copper Wren.";
const SETTLE_RESTART_ROOT = "SETTLE_RESTART_ROOT";
const SETTLE_RESTART_LEAF = "SETTLE_RESTART_LEAF";
const SETTLE_RESTART_SECOND_LEAF = "SETTLE_RESTART_SECOND_LEAF";
const SETTLE_RESTART_RESULT = "SETTLE_RESTART_RESULT";
const SETTLE_RESTART_REPLY = "SETTLE_RESTART_REPLY";

function expectCleanHistory(messages: unknown[]) {
  expect(
    messages
      .filter(isRecord)
      .some((message) => message.stopReason === "error" || message.openclawRunError !== undefined),
  ).toBe(false);
  expect(JSON.stringify(messages)).not.toMatch(
    /interrupted before the agent started|subagent failed|restart recovery blocked|use \/new or \/reset/i,
  );
}

function currentInput(body: Record<string, unknown>): string {
  const input = Array.isArray(body.input) ? body.input : [body.input];
  return JSON.stringify(
    input.slice(input.findLastIndex((item) => isRecord(item) && item.role === "assistant") + 1),
  );
}

function hasNewResumeInput(body: Record<string, unknown>, text = RESUME): boolean {
  const input = Array.isArray(body.input) ? body.input : [];
  const lastResponse = input.findLastIndex(
    (item) =>
      isRecord(item) &&
      (item.role === "assistant" ||
        item.type === "function_call" ||
        item.type === "function_call_output"),
  );
  return input
    .slice(lastResponse + 1)
    .some((item) => isRecord(item) && item.role === "user" && JSON.stringify(item).includes(text));
}

async function providerFixture(signal: AbortSignal, childTimer = false) {
  const failed = createDeferred<never>();
  void failed.promise.catch(() => {});
  const ready = new Map<string, ReturnType<typeof createDeferred<void>>>();
  const calls: Array<{
    cycle: number;
    name: Case | "child";
    input: string;
    current: string;
    tools: string[];
    resumeInput: boolean;
    ordinal: number;
  }> = [];
  const summaries: Array<{ cycle: number; name: Case; ordinal: number }> = [];
  const issued = new Set<string>();
  const heldResumes = new Map<number, { response: ServerResponse; ordinal: number }>();
  const releasedResumes = new Set<number>();
  const callbacks = new Map<string, number>();
  let finalizer: ServerResponse | undefined;
  let finalizerAdmission: unknown;
  let ordinal = 0;
  let restarting = false;
  let origin = "";
  let shellWorkspace: string | undefined;
  const gate = (name: string) => {
    let deferred = ready.get(name);
    if (!deferred) {
      deferred = createDeferred();
      ready.set(name, deferred);
    }
    return deferred;
  };
  const reservation = await reserveTestPortListener({
    offsets: [0],
    signal,
    createListener: () =>
      restartProviderServer(
        failed,
        async (request, response, body) => {
          if (request.url === "/finalize") {
            finalizerAdmission = body;
            finalizer = response;
            gate("finalize").resolve();
            return;
          }
          if (request.url?.startsWith("/tool/") || request.url === "/timer") {
            gate(request.url).resolve();
            callbacks.set(request.url, (callbacks.get(request.url) ?? 0) + 1);
            response.writeHead(204).end();
            return;
          }
          expect(request.url).toBe("/v1/responses");
          const input = JSON.stringify(body.input);
          const current = currentInput(body);
          const requestOrdinal = ++ordinal;
          const text = (value: string, largeHistory = false) => {
            if (body.stream === false) {
              writeRestartJsonText(response, value, String(requestOrdinal));
            } else {
              writeOpenAiResponsesText(response, {
                text: value,
                messageId: `msg_${requestOrdinal}`,
                responseId: `resp_${requestOrdinal}`,
                ...(largeHistory
                  ? { usage: { input_tokens: 30_000, output_tokens: 10, total_tokens: 30_010 } }
                  : {}),
              });
            }
          };
          const tools = restartToolNames(body);
          if (input.includes(CHECKPOINT_INSTRUCTION_MARKER)) {
            const match = /RESTART_CASE_(\d+)_(\w+)/.exec(input);
            const name = CASES.find((candidate) => candidate === match?.[2]);
            assert(name, `Unexpected synthetic summary input: ${input}`);
            const cycle = Number(match?.[1]);
            expect(Number.isFinite(cycle)).toBe(true);
            summaries.push({ cycle, name, ordinal: requestOrdinal });
            text(
              checkpointText({
                Goal: `Continue ${marker(cycle, name)}.`,
                Next: "- Read the current session inventory and finish.",
              }),
            );
            return;
          }
          if (!tools.length) {
            if (input.includes(MEMORY_IMPORT_NOTE)) {
              calls.push({
                tools,
                cycle: 0,
                name: "stream",
                input,
                current,
                resumeInput: restarting,
                ordinal: requestOrdinal,
              });
              gate(restarting ? "memory:resumed" : "memory:started").resolve();
              return;
            }
            text("Synthetic restart resume session");
            return;
          }
          const child = /RESTART_CHILD_(\d+)/.exec(input);
          const match = /RESTART_CASE_(\d+)_(stream|tool|parent|background|idle|compact)/.exec(
            input,
          );
          const name =
            child && input.includes("You are running as a subagent")
              ? "child"
              : CASES.find((candidate) => candidate === match?.[2]);
          assert(name, `Unexpected synthetic model input: ${current}`);
          const cycle = Number(name === "child" ? child?.[1] : match?.[1]);
          const resumeInput =
            hasNewResumeInput(body) ||
            (restarting &&
              name === "compact" &&
              summaries.some((summary) => summary.cycle === cycle && summary.name === name) &&
              hasNewResumeInput(body, TRANSCRIPT_CONTINUATION_PROMPT));
          calls.push({
            tools,
            cycle,
            name,
            input,
            current,
            resumeInput,
            ordinal: requestOrdinal,
          });
          if (name === "child") {
            gate(`child:${cycle}`).resolve();
            if (resumeInput) {
              text(`CHILD_RESUMED_${cycle}`);
              return;
            }
            if (childTimer && !issued.has(`child-timer:${cycle}`)) {
              issued.add(`child-timer:${cycle}`);
              const script = `fetch(${JSON.stringify(`${origin}/timer`)},{method:'POST',body:'{}'}).then(()=>setInterval(()=>{},1000))`;
              const args = {
                command: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(script)}`,
                yieldMs: 120_000,
                timeoutSeconds: 600,
              };
              const wireName = tools.includes("exec") ? "exec" : "dispatch_action";
              writeRestartToolCall(
                response,
                "child",
                wireName,
                wireName === "exec" ? args : { id: "exec", args },
                requestOrdinal,
              );
            }
            return;
          }
          const toolOutput = asRecord(
            Array.isArray(body.input)
              ? body.input.findLast(
                  (item) => isRecord(item) && item.type === "function_call_output",
                )
              : undefined,
          );
          const tool = (id: string, args: object) => {
            const wireName = tools.includes(id) ? id : "dispatch_action";
            expect(tools).toContain(wireName);
            writeRestartToolCall(
              response,
              name,
              wireName,
              wireName === id ? args : { id, args },
              requestOrdinal,
            );
          };
          const shellCase = shellCases.find((test) => test.cycle === cycle && name === "tool");
          if (shellCase && shellWorkspace) {
            const { effect, expected } = shellCase;
            const file = path.join(shellWorkspace, shellEffectFile(cycle));
            if (current.includes(queued(cycle, 1))) {
              text(`HANDLED_${queued(cycle, 1)}`);
            } else if (resumeInput) {
              if (effect === "saved") {
                expect(toolOutput.output).toContain("SAVED_SHELL_RESULT");
                expect(current).not.toContain(SHELL_CHECKPOINT);
                text(expected);
                return;
              }
              expect(current).toContain(SHELL_CHECKPOINT);
              expect(input).toContain(
                effect === "unknown" ? `/tool/${cycle}/tool` : shellEffectFile(cycle),
              );
              tool("read", {
                path: effect === "unknown" ? path.join(shellWorkspace, INDEPENDENT_FILE) : file,
              });
            } else if (restarting && typeof toolOutput.output === "string") {
              const result = toolOutput.output;
              expect(result).toContain(
                effect === "unknown"
                  ? INDEPENDENT_CONTENT
                  : effect === "committed"
                    ? "COMMITTED_SHELL_EFFECT"
                    : `File not found: ${file}`,
              );
              text(expected);
            } else if (!restarting && effect === "saved" && toolOutput.output !== undefined) {
              expect(toolOutput.output).toContain("SAVED_SHELL_RESULT");
              gate(`shell-saved:${cycle}`).resolve();
            } else if (current.includes(marker(cycle, "tool"))) {
              const callback = `${origin}/tool/${cycle}/tool`;
              const write = `require("node:fs").appendFileSync(${JSON.stringify(file)}, ${JSON.stringify("COMMITTED_SHELL_EFFECT\n")})`;
              const script =
                effect === "saved"
                  ? 'console.log("SAVED_SHELL_RESULT")'
                  : `${effect === "committed" ? `${write};` : ""}fetch(${JSON.stringify(callback)},{method:"POST",body:"{}"}).then(()=>{${effect === "absent" ? `setTimeout(()=>${write},600000)` : "setInterval(()=>{},1000)"}})`;
              tool("exec", {
                command: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(script)}`,
                yieldMs: 120_000,
                timeoutSeconds: 600,
              });
            } else {
              throw new Error(`Unexpected shell checkpoint model input: ${current}`);
            }
            return;
          }
          if (restarting) {
            if (resumeInput) {
              if (name === "stream") {
                if (!releasedResumes.has(cycle)) {
                  heldResumes.set(cycle, { response, ordinal: requestOrdinal });
                  gate(`resume:${cycle}:${name}`).resolve();
                  return;
                }
              } else {
                gate(`resume:${cycle}:${name}`).resolve();
                if (name === "tool") {
                  expect(current).toContain(SHELL_CHECKPOINT);
                  expect(input.includes(`/tool/${cycle}/tool`)).toBe(true);
                  issued.add(`shell-check:${cycle}`);
                  tool("process", { action: "list" });
                  return;
                }
                if (name === "compact") {
                  issued.add(`gateway:${cycle}:${name}`);
                  tool("sessions_list", { limit: 20, search: `restart-resume-${cycle}-${name}` });
                  return;
                }
              }
              text(`RESUMED_${cycle}_${name}`);
            } else if (name === "tool" && issued.delete(`shell-check:${cycle}`)) {
              expect(toolOutput.output).toMatch(/No running or recent sessions/);
              text(RECONCILED_SHELL);
            } else if (issued.delete(`gateway:${cycle}:${name}`)) {
              const result = asRecord(JSON.parse(String(toolOutput.output)));
              expect(result.error).toBeUndefined();
              expect(result.status).not.toBe("error");
              expect(current).toContain(key(cycle, name));
              expect(current).not.toMatch(
                /caller context.*(?:missing|unavailable)|forbidden|not authorized/i,
              );
              text(`RESUMED_${cycle}_${name}`);
            } else {
              text(
                `HANDLED_${current.includes(AFTER_CRASH) ? AFTER_CRASH : current.includes(fresh(cycle)) ? fresh(cycle) : current.includes(LITERAL_QUEUED_COMMAND) ? "LITERAL_STOP" : (/QUEUED_BEFORE_RESTART_\d+_\d+/.exec(current)?.[0] ?? "NEW_INPUT")}`,
              );
            }
            return;
          }
          if (
            name === "stream" &&
            input.includes("START_WAKE_COMMAND") &&
            !current.includes("WAKE_FINISHED")
          ) {
            if (!issued.has(`wake:${cycle}`)) {
              issued.add(`wake:${cycle}`);
              tool("exec", {
                command: "sleep 2 && echo WAKE_'FINISHED'",
                background: true,
                pty: true,
              });
            } else {
              text("Waiting for the command.");
            }
            return;
          }
          if (name === "compact" && current.includes(WARMUP)) {
            text(`WARMED_${cycle}_compact`, true);
            return;
          }
          const id = `${cycle}:${name}`;
          if (!issued.has(id) && (name === "tool" || name === "background")) {
            issued.add(id);
            const callback = `${origin}/tool/${cycle}/${name}`;
            const script = `fetch(${JSON.stringify(callback)},{method:'POST',body:'{}'}).then(()=>setInterval(()=>{},1000))`;
            tool("exec", {
              command: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(script)}`,
              ...(name === "background" ? { background: true, pty: true } : { yieldMs: 120_000 }),
              timeoutSeconds: 600,
            });
            return;
          }
          if (name === "background") {
            const processList = `process-list:${cycle}`;
            if (!issued.has(processList)) {
              issued.add(processList);
              tool("process", { action: "list" });
              return;
            }
            expect(String(toolOutput.output)).toMatch(/\brunning\s+\S+.* :: /);
          }
          if (name === "parent" && !issued.has(id)) {
            issued.add(id);
            tool("sessions_spawn", {
              taskName: `restart_child_${cycle}`,
              task: childMarker(cycle),
              context: "isolated",
              cleanup: "keep",
              expectsCompletionMessage: true,
            });
            return;
          }
          gate(`ready:${cycle}:${name}`).resolve();
          if (current.includes("GRACEFUL_AFTER_CRASH")) {
            gate("ready:graceful-after-crash").resolve();
          }
          if (name === "stream" || name === "compact") {
            response.writeHead(200, { "content-type": "text/event-stream" });
            response.write(
              `data: ${JSON.stringify({
                type: "response.output_item.added",
                output_index: 0,
                item: {
                  type: "message",
                  id: `msg_${requestOrdinal}`,
                  role: "assistant",
                  status: "in_progress",
                  content: [],
                },
              })}\n\n`,
            );
            response.write(
              `data: ${JSON.stringify({ type: "response.output_text.delta", item_id: `msg_${requestOrdinal}`, output_index: 0, content_index: 0, delta: "Working before restart" })}\n\n`,
            );
            return;
          }
          if (name === "parent") {
            tool("sessions_yield", {});
            return;
          }
          text(`FINISHED_${cycle}_${name}`);
        },
        { ignoreAborted: true },
      ),
  });
  origin = `http://127.0.0.1:${reservation.claim.port}`;
  return {
    baseUrl: `${origin}/v1`,
    finalizerUrl: `${origin}/finalize`,
    timerUrl: `${origin}/timer`,
    useShellWorkspace: (workspace: string) => {
      shellWorkspace = workspace;
    },
    finalizerAdmission: () => finalizerAdmission,
    releaseFinalizer: () => {
      finalizer?.writeHead(204).end();
      finalizer = undefined;
    },
    calls,
    summaries,
    callbacks: (url: string) => callbacks.get(url) ?? 0,
    failed: failed.promise,
    wait: (name: string) => withinTest(Promise.race([gate(name).promise, failed.promise]), signal),
    restart: () => {
      releasedResumes.clear();
      restarting = true;
    },
    prepare: () => {
      restarting = false;
    },
    release: (cycle: number) => {
      const held = heldResumes.get(cycle);
      assert(held && !held.response.destroyed, "The resumed provider request must still be open");
      releasedResumes.add(cycle);
      writeOpenAiResponsesText(held.response, {
        text: `RESUMED_${cycle}_stream`,
        messageId: `msg_${held.ordinal}`,
        responseId: `resp_${held.ordinal}`,
      });
      heldResumes.delete(cycle);
      ready.delete(`resume:${cycle}:stream`);
    },
    close: () =>
      runQaGatewayFixture(
        async () => reservation.listener.closeAllConnections(),
        reservation.releaseListener,
        reservation.claim.release,
      ),
  };
}

it
  .skipIf(process.platform === "win32")
  .for(["remaining helper", "ended requester access"] as const)(
  "recovers a chat woken by a helper across restart (%s)",
  { timeout: 120_000 },
  async (scenario, { signal, onTestFailed }) => {
    const rootKey = "agent:main:dashboard:settle-restart";
    const origin = "https://settle.restart.example.test";
    const admin = "admin@settle.restart.example.test";
    const scopes = ["operator.read", "operator.write"];
    const endedAccess = scenario === "ended requester access";
    const wakeStarted = createDeferred();
    const continueWake = createDeferred();
    const secondLeafStarted = createDeferred();
    const releaseLeaf = createDeferred();
    const leafStarted = createDeferred();
    const failed = createDeferred<never>();
    void failed.promise.catch(() => {});
    const within = <T>(work: Promise<T>) =>
      withinTest(Promise.race([work, failed.promise]), signal);
    let ordinal = 0;
    let resumed = 0;
    let restarting = false;
    let spawnedSecondLeaf = false;
    const provider = await reserveTestPortListener({
      offsets: [0],
      signal,
      createListener: () =>
        restartProviderServer(failed, async (_request, response, body) => {
          const input = JSON.stringify(body.input);
          const tools = restartToolNames(body);
          const id = ++ordinal;
          const writeText = (text: string) =>
            body.stream === false
              ? writeRestartJsonText(response, text, String(id))
              : writeOpenAiResponsesText(response, {
                  text,
                  messageId: `msg_${id}`,
                  responseId: `resp_${id}`,
                });
          const tool = (name: string, args: object) => {
            const wireName = tools.includes(name) ? name : "dispatch_action";
            expect(tools).toContain(wireName);
            writeRestartToolCall(
              response,
              "settle",
              wireName,
              wireName === name ? args : { id: name, args },
              id,
            );
          };
          const items = Array.isArray(body.input) ? body.input : [];
          const spawn = findSubagentSpawnReceipt(
            items.filter((item) => asRecord(item).type === "function_call_output"),
          );
          if (!tools.length) {
            writeText("Synthetic settle restart chat");
          } else if (input.includes(SETTLE_RESTART_ROOT)) {
            expect(hasNewResumeInput(body)).toBe(false);
            if (restarting && input.includes("SECOND_HELPER_DONE")) {
              resumed++;
              writeText(SETTLE_RESTART_REPLY);
            } else if (input.includes(SETTLE_RESTART_RESULT) && !restarting) {
              wakeStarted.resolve();
              if (!endedAccess) {
                await continueWake.promise;
                tool("sessions_yield", {});
              }
            } else if (spawn) {
              if (!endedAccess && !spawnedSecondLeaf) {
                spawnedSecondLeaf = true;
                tool("sessions_spawn", { task: SETTLE_RESTART_SECOND_LEAF, context: "isolated" });
              } else {
                tool("sessions_yield", {});
              }
            } else {
              tool("sessions_spawn", { task: SETTLE_RESTART_LEAF, context: "isolated" });
            }
          } else if (input.includes(SETTLE_RESTART_LEAF)) {
            leafStarted.resolve();
            await releaseLeaf.promise;
            writeText(SETTLE_RESTART_RESULT);
          } else if (input.includes(SETTLE_RESTART_SECOND_LEAF)) {
            secondLeafStarted.resolve();
            if (restarting) {
              writeText("SECOND_HELPER_DONE");
            }
          } else {
            throw new Error(`Unexpected synthetic model request: ${currentInput(body)}`);
          }
        }),
    });
    const base = restartResumeConfig(
      buildMockOpenAiResponsesProvider(`http://127.0.0.1:${provider.claim.port}/v1`),
    );
    let instance: Awaited<ReturnType<typeof createOpenClawTestInstance>> | undefined;
    let client: Awaited<ReturnType<typeof connectProxiedRestartOperator>> | undefined;
    onTestFailed(() => {
      process.stderr.write(instance?.logs() ?? "");
    });
    await runQaGatewayFixture(
      async () => {
        const gateway = (instance = await createOpenClawTestInstance({
          name: "requester-settle-restart",
          signal,
          gracefulShutdownTimeoutMs: 60_000,
          config: {
            ...base,
            gateway: {
              roles: {
                default: "operator",
                definitions: {
                  operator: {
                    scopes: ["operator.admin"],
                    agents: "*",
                    sessions: { others: "write" },
                  },
                  reader: { scopes: ["operator.read"], agents: "*", sessions: { others: "view" } },
                },
              },
              mode: "local",
              bind: "loopback",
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
                identityScopes: { [admin]: ["operator.admin"] },
              },
              controlUi: { enabled: false, allowedOrigins: [origin] },
            },
          },
          env: restartResumeEnv,
        }));
        await gateway.startGateway();
        client = await connectProxiedRestartOperator(gateway, {
          user: "requester@settle.restart.example.test",
          origin,
          scopes,
          signal,
        });
        const { profile } = await client.call<{ profile: { id: string } }>("users.self", {});
        await client.call("sessions.create", { key: rootKey, agentId: "main" });
        const root = await client.call<{ runId: string }>("chat.send", {
          sessionKey: rootKey,
          message: SETTLE_RESTART_ROOT,
          idempotencyKey: randomUUID(),
        });
        await within(leafStarted.promise);
        expect(
          await client.call("agent.wait", { runId: root.runId, timeoutMs: 30_000 }),
        ).toMatchObject({ status: "ok", yielded: true });
        releaseLeaf.resolve();
        await within(wakeStarted.promise);
        const sessionKey = rootKey;
        const running = readRestartSession(gateway.state.agentDir(), sessionKey);
        expect(running?.lifecycleRunId).toEqual(
          expect.stringMatching(/^announce:requester-settle:/),
        );
        if (!endedAccess) {
          continueWake.resolve();
          await within(secondLeafStarted.promise);
          expect(
            await client.call("agent.wait", {
              runId: running?.lifecycleRunId,
              timeoutMs: 30_000,
            }),
          ).toMatchObject({ status: "ok" });
          await vi.waitFor(() => {
            const settled = readRestartSession(gateway.state.agentDir(), sessionKey);
            expect(settled).toMatchObject({ status: "done", lastRunId: running?.lifecycleRunId });
            expect(settled?.lifecycleRunId).toBeUndefined();
            expect(settled?.resumeAfterRestart).toBeUndefined();
          });
        }
        if (endedAccess) {
          await gateway.crashGateway();
        } else {
          await gateway.stopGateway();
          expect(
            readRestartSession(gateway.state.agentDir(), sessionKey)?.resumeAfterRestart,
          ).toBeUndefined();
        }
        await client.close();
        client = undefined;
        restarting = true;
        if (endedAccess) {
          setUserProfileRole(profile.id, "reader", { env: gateway.env });
          await closeOpenClawStateDatabaseAsync();
        }
        const verify = async () => {
          await gateway.startGateway();
          const observer = await connectProxiedRestartOperator(gateway, {
            user: admin,
            origin,
            scopes: ["operator.admin"],
            signal,
          });
          client = observer;
          await within(
            vi.waitFor(
              async () => {
                const history = await observer.call<{
                  messages: unknown[];
                  sessionInfo: { hasActiveRun: boolean };
                }>("chat.history", { sessionKey });
                const text = JSON.stringify(history.messages);
                if (endedAccess) {
                  const notices = history.messages.filter(
                    (message) => asRecord(message).customType === "run-failed-before-reply",
                  );
                  expect(notices).toHaveLength(1);
                  expect(asRecord(notices[0]).content).toEqual(
                    expect.stringContaining("Your role on this Gateway does not allow it."),
                  );
                } else {
                  expect(text).toContain(SETTLE_RESTART_REPLY);
                  expect(
                    history.messages.some(
                      (message) => asRecord(message).customType === "run-failed-before-reply",
                    ),
                  ).toBe(false);
                }
                expect(history.sessionInfo.hasActiveRun).toBe(false);
                expect(
                  readRestartSession(gateway.state.agentDir(), sessionKey)?.resumeAfterRestart,
                ).toBeUndefined();
              },
              { timeout: 15_000 },
            ),
          );
          expect(resumed).toBe(endedAccess ? 0 : 1);
          return observer;
        };
        const observer = await verify();
        if (endedAccess) {
          await gateway.stopGateway();
          await observer.close();
          client = undefined;
          await verify();
        }
      },
      () => client?.close(),
      () => instance?.cleanup(),
      async () => {
        releaseLeaf.resolve();
        continueWake.resolve();
        provider.listener.closeAllConnections();
        await provider.releaseListener();
        await provider.claim.release();
      },
    );
  },
);

it.skipIf(process.platform === "win32").for(["SIGKILL", "SIGTERM"] as const)(
  "resumes a timer child and tells its yielded parent after %s",
  { timeout: 180_000 },
  async (killSignal, { signal, onTestFailed }) => {
    const provider = await providerFixture(signal, true);
    const instance = await createOpenClawTestInstance({
      name: "gateway-child-crash",
      signal,
      gracefulShutdownTimeoutMs: 60_000,
      config: restartResumeConfig(buildMockOpenAiResponsesProvider(provider.baseUrl)),
      env: restartResumeEnv,
    });
    onTestFailed(() => {
      process.stderr.write(instance.logs());
    });
    const sessionKey = key(0, "parent");
    let client: GatewayClient | undefined;
    const storedChild = () => {
      const db = new DatabaseSync(resolveOpenClawStateSqlitePath(instance.env), { readOnly: true });
      try {
        const row = db
          .prepare("SELECT run_id, payload_json FROM subagent_runs WHERE requester_session_key = ?")
          .get(sessionKey);
        assert(
          row && typeof row.run_id === "string" && typeof row.payload_json === "string",
          "Spawn must persist the child",
        );
        const payload = asRecord(JSON.parse(row.payload_json));
        return { runId: row.run_id, ...asRecord(payload.parentCompletion ?? payload) };
      } finally {
        db.close();
      }
    };
    await runQaGatewayFixture(
      async () => {
        await instance.startGateway();
        client = await connectRestartClient(instance, {}, signal);
        await client.request("sessions.create", {
          key: sessionKey,
          agentId: "main",
          permissionMode: "full",
        });
        await client.request("chat.send", {
          sessionKey,
          message: marker(0, "parent"),
          idempotencyKey: randomUUID(),
        });
        await provider.wait("/timer");
        await provider.wait("ready:0:parent");
        const parent = readRestartSession(instance.state.agentDir(), sessionKey);
        assert(parent?.lifecycleRunId, "Parent must retain its yielded lifecycle");
        expect(
          await client.request("agent.wait", { runId: parent.lifecycleRunId, timeoutMs: 30_000 }),
        ).toMatchObject({ status: "ok", yielded: true });
        const original = storedChild();
        expect(original).toMatchObject({
          execution: { status: "running" },
          delivery: { status: "pending" },
        });
        const child = instance.child;
        assert(child?.pid, "Owned Gateway process unavailable");
        const pid = child.pid;
        const closed = once(child, "close");
        expect(child.kill(killSignal)).toBe(true);
        await closed;
        await client.stopAndWait();
        client = undefined;
        await instance.stopGateway();
        expect(storedChild()).toMatchObject({
          runId: original.runId,
          execution: { status: "running" },
        });
        provider.restart();
        await instance.startGateway();
        expect(instance.child?.pid).not.toBe(pid);
        client = await connectRestartClient(instance, {}, signal);
        await vi.waitFor(
          async () => {
            const history = await client!.request<{
              messages: unknown[];
              sessionInfo: { hasActiveRun: boolean };
            }>("chat.history", { sessionKey });
            const stored = storedChild();
            expect(stored.runId).not.toBe(original.runId);
            expect(stored).toMatchObject({
              execution: { status: "terminal", outcome: { status: "ok" } },
              delivery: { status: "delivered" },
            });
            expect(JSON.stringify(history.messages)).toContain("HANDLED_NEW_INPUT");
            expect(history.sessionInfo.hasActiveRun).toBe(false);
          },
          { timeout: 15_000 },
        );
        const notices = provider.calls.filter(
          (call) => call.name === "parent" && call.current.includes("CHILD_RESUMED_0"),
        );
        expect(notices).toHaveLength(1);
        expect(
          provider.calls.filter(
            (call) => call.name === "parent" && call.current.includes("Remote work"),
          ),
        ).toHaveLength(0);
        expect(provider.calls.filter((call) => call.name === "child")).toHaveLength(2);
      },
      () => client?.stopAndWait(),
      () => instance.cleanup(),
      provider.close,
    );
  },
);

it.skipIf(process.platform === "win32")(
  "resumes recorded predecessor work and refuses source-less incomplete shutdown work",
  { timeout: 180_000 },
  async ({ signal, onTestFailed }) => {
    const proofStartedAt = performance.now();
    const elapsedMs: Record<string, number> = {};
    const provider = await providerFixture(signal);
    const model = buildMockOpenAiResponsesProvider(provider.baseUrl);
    const instance = await createOpenClawTestInstance({
      name: "gateway-kill-resume",
      signal,
      config: restartResumeConfig(model),
      env: restartResumeEnv,
    });
    let phase = "initial startup";
    onTestFailed(() => {
      process.stderr.write(
        `restart-resume failed during ${phase}; elapsedMs=${JSON.stringify(elapsedMs)}\n${instance.logs()}\n`,
      );
    });
    const partialKey = key(1, "stream");
    const pluginDir = instance.state.path("held-restart-finalizer");
    await writeRestartPlugin(
      pluginDir,
      {
        id: "held-restart-finalizer",
        activation: { onStartup: true },
        configSchema: { type: "object", properties: {} },
      },
      `export default { id: "held-restart-finalizer", register(api) {
        api.on("agent_end", async (event, ctx) => {
          if (!event.success && ctx.sessionKey === ${JSON.stringify(partialKey)})
            await fetch(${JSON.stringify(provider.finalizerUrl)}, { method: "POST", body: "{}" });
        });
      } };`,
    );
    await instance.state.writeConfig({
      ...asRecord(JSON.parse(await readFile(instance.configPath, "utf8"))),
      plugins: {
        enabled: true,
        load: { paths: [pluginDir] },
        allow: ["held-restart-finalizer", "openai"],
        slots: { memory: "none" },
        entries: {
          "held-restart-finalizer": { enabled: true, hooks: { allowConversationAccess: true } },
        },
      },
    });
    let client: GatewayClient | undefined;
    const sessionKey = key(0, "stream");
    const staleKey = key(9, "idle");
    const unmarkedKey = key(10, "idle");
    const staleStartedAt = Date.now() - 24 * 60 * 60_000;
    const history = (targetKey: string) =>
      client!.request<{
        messages: unknown[];
        sessionInfo: { hasActiveRun: boolean };
      }>("chat.history", { sessionKey: targetKey });
    const waitFinal = (targetKey: string, text: string) =>
      vi.waitFor(
        async () => {
          const result = await history(targetKey);
          expect(JSON.stringify(result.messages)).toContain(text);
          expect(result.sessionInfo.hasActiveRun).toBe(false);
        },
        { timeout: 15_000 },
      );
    const expectSettled = (targetKey: string, runId: string) => {
      const entry = readRestartSession(instance.state.agentDir(), targetKey);
      expect(entry).toMatchObject({ status: "killed", abortedLastRun: true, lastRunId: runId });
      expect(entry?.lifecycleRunId).toBeUndefined();
    };
    const seedUnfinished = async (targetKey: string, startedAt: number) => {
      const runId = randomUUID();
      const scope = {
        agentId: "main",
        env: instance.env,
        storePath: resolveOpenClawAgentSqlitePath({ agentId: "main", env: instance.env }),
      };
      const before = await readSessionEntrySummariesInWorker(scope);
      const entry = before.find((row) => row.sessionKey === targetKey)?.entry;
      assert(entry, "Synthetic session must already exist");
      replaceSessionEntrySync(
        { ...scope, sessionKey: targetKey },
        {
          ...entry,
          sessionId: entry.sessionId,
          lifecycleRunId: runId,
          activeWriterRunId: runId,
          lastRunId: undefined,
          startedAt,
          updatedAt: Date.now(),
          status: undefined,
          endedAt: undefined,
          abortedLastRun: undefined,
          resumeAfterRestart: undefined,
        },
      );
      const summaries = await readSessionEntrySummariesInWorker(scope);
      const seeded = summaries.find((row) => row.sessionKey === targetKey)?.entry;
      expect(seeded).toMatchObject({ lifecycleRunId: runId, startedAt });
      expect(seeded?.status).toBeUndefined();
      return runId;
    };
    await runQaGatewayFixture(
      async () => {
        await instance.startGateway();
        client = await connectRestartClient(instance, {}, signal);
        elapsedMs.firstBootReady = Math.round(performance.now() - proofStartedAt);
        await client.request("sessions.create", { key: staleKey, agentId: "main" });
        await client.request("chat.send", {
          sessionKey: staleKey,
          message: marker(9, "idle"),
          idempotencyKey: randomUUID(),
        });
        await waitFinal(staleKey, "FINISHED_9_idle");
        await client.request("sessions.create", { key: sessionKey, agentId: "other" });
        await client.request("chat.send", {
          sessionKey,
          message: marker(0, "stream"),
          idempotencyKey: randomUUID(),
        });
        await provider.wait("ready:0:stream");
        await instance.crashGateway();
        await client.stopAndWait();
        client = undefined;
        const interrupted = readRestartSession(instance.state.agentDir("other"), sessionKey);
        expect(interrupted?.lifecycleRunId).toEqual(expect.any(String));
        expect(interrupted?.resumeAfterRestart).toMatchObject({
          admittedSource: { kind: "gateway" },
        });
        const staleRun = await seedUnfinished(staleKey, staleStartedAt);
        provider.restart();
        await instance.startGateway();
        client = await connectRestartClient(instance, {}, signal);
        await provider.wait("resume:0:stream");
        provider.release(0);
        await waitFinal(sessionKey, "RESUMED_0_stream");
        expect(provider.calls.filter((call) => call.cycle === 0 && call.resumeInput)).toHaveLength(
          1,
        );
        expect(JSON.stringify((await history(sessionKey)).messages)).toContain(marker(0, "stream"));
        elapsedMs.crashResumeCompleted = Math.round(performance.now() - proofStartedAt);
        expect(JSON.stringify((await history(staleKey)).messages)).not.toContain(RESUME);
        await vi.waitFor(() => expectSettled(staleKey, staleRun), { timeout: 15_000 });
        expect(provider.calls.filter((call) => call.cycle === 9 && call.resumeInput)).toEqual([]);

        provider.prepare();
        await client.request("sessions.create", { key: unmarkedKey, agentId: "main" });
        await client.request("chat.send", {
          sessionKey: unmarkedKey,
          message: marker(10, "idle"),
          idempotencyKey: randomUUID(),
        });
        await waitFinal(unmarkedKey, "FINISHED_10_idle");
        await client.request("sessions.create", { key: partialKey, agentId: "other" });
        await client.request("chat.send", {
          sessionKey: partialKey,
          message: marker(1, "stream"),
          idempotencyKey: randomUUID(),
        });
        await provider.wait("ready:1:stream");
        const child = instance.child;
        assert(child?.pid, "Owned Gateway process unavailable");
        const closed = once(child, "close");
        process.kill(child.pid, "SIGTERM");
        await awaitGateBeforeSettlement(
          provider.wait("finalize"),
          closed,
          "Gateway exited before finalizer hold",
        );
        expect(
          readRestartSession(instance.state.agentDir("other"), partialKey)?.resumeAfterRestart,
        ).toBeDefined();
        await instance.crashGateway();
        await client.stopAndWait();
        client = undefined;
        {
          using database = new DatabaseSync(resolveOpenClawStateSqlitePath(instance.env), {
            readOnly: true,
          });
          const boot = database
            .prepare(
              "SELECT completed_at_ms, outcome FROM gateway_boot_lifecycle WHERE pid = ? ORDER BY started_at_ms DESC LIMIT 1",
            )
            .get(child.pid);
          expect(boot).toEqual({ completed_at_ms: null, outcome: null });
          process.stdout.write(`[restart-resume-proof] partial-shutdown ${JSON.stringify(boot)}\n`);
        }
        elapsedMs.partialKill = Math.round(performance.now() - proofStartedAt);
        provider.releaseFinalizer();
        phase = "seeding partial-shutdown recovery";
        const unmarkedStartedAt = readRestartSession(
          instance.state.agentDir(),
          unmarkedKey,
        )?.startedAt;
        assert(typeof unmarkedStartedAt === "number");
        const olderPartialRun = await seedUnfinished(staleKey, staleStartedAt);
        await seedUnfinished(unmarkedKey, unmarkedStartedAt);
        provider.restart();
        phase = "partial-shutdown startup";
        await instance.startGateway();
        phase = "partial-shutdown connect";
        client = await connectRestartClient(instance, {}, signal);
        expect(await readActiveGatewayLockIdentity({ env: instance.env })).toMatchObject({
          pid: instance.child?.pid,
          port: instance.port,
        });
        phase = "partial-shutdown resume provider admission";
        await provider.wait("resume:1:stream");
        provider.release(1);
        phase = "partial-shutdown final reply";
        await waitFinal(partialKey, "RESUMED_1_stream");
        await waitFinal(unmarkedKey, MISSING_REQUESTER_NOTICE);
        expect(provider.calls.filter((call) => call.cycle === 10 && call.resumeInput)).toEqual([]);
        elapsedMs.thirdResumeCompleted = Math.round(performance.now() - proofStartedAt);
        phase = "partial-shutdown history and settlement";
        expect(JSON.stringify((await history(staleKey)).messages)).not.toContain(RESUME);
        expect(
          provider.calls
            .filter((call) => call.resumeInput)
            .map(({ cycle, name }) => ({ cycle, name }))
            .toSorted((left, right) => left.cycle - right.cycle),
        ).toEqual([
          { cycle: 0, name: "stream" },
          { cycle: 1, name: "stream" },
        ]);
        await client.stopAndWait();
        client = undefined;
        await instance.stopGateway();
        expectSettled(staleKey, olderPartialRun);
        process.stdout.write(`[restart-resume-proof] elapsedMs=${JSON.stringify(elapsedMs)}\n`);
      },
      () => client?.stopAndWait(),
      provider.releaseFinalizer,
      () => instance.cleanup(),
      provider.close,
    );
  },
);

it.skipIf(process.platform === "win32")(
  "leaves interrupted dashboard automation with cron while resuming operator work",
  { timeout: 180_000 },
  async ({ signal, onTestFailed }) => {
    const provider = await providerFixture(signal);
    const model = buildMockOpenAiResponsesProvider(provider.baseUrl);
    const instance = await createOpenClawTestInstance({
      name: "restart-automation-owner",
      signal,
      config: { ...restartResumeConfig(model), cron: { enabled: true } },
      env: { ...restartResumeEnv, OPENCLAW_SKIP_CRON: "0" },
    });
    let client: Awaited<ReturnType<typeof connectRestartClient>> | undefined;
    onTestFailed(() => {
      process.stderr.write(`${instance.logs()}\n`);
    });
    await runQaGatewayFixture(
      async () => {
        await instance.startGateway();
        client = await connectRestartClient(instance, {}, signal);
        await client.request("sessions.create", { key: key(0, "stream"), agentId: "other" });
        await client.request("cron.add", {
          agentId: "other",
          name: "Restart automation owner",
          enabled: true,
          schedule: { kind: "every", everyMs: 2_000 },
          sessionTarget: `session:${key(0, "stream")}`,
          wakeMode: "now",
          idleOnly: false,
          payload: { kind: "agentTurn", message: marker(0, "stream") },
          delivery: { mode: "none" },
        });
        await provider.wait("ready:0:stream");
        await client.request("chat.send", {
          sessionKey: key(1, "stream"),
          message: marker(1, "stream"),
          idempotencyKey: randomUUID(),
        });
        await provider.wait("ready:1:stream");
        const beforeRestart = provider.calls.at(-1)!.ordinal;
        provider.restart();
        await client.stopAndWait();
        client = undefined;
        await instance.stopGateway();
        const scope = {
          agentId: "other",
          env: instance.env,
          storePath: resolveOpenClawAgentSqlitePath({ agentId: "other", env: instance.env }),
        };
        const rows = await readSessionEntrySummariesInWorker(scope);
        expect(
          rows.find((row) => row.sessionKey === key(0, "stream"))?.entry.resumeAfterRestart,
        ).toBeUndefined();
        expect(
          rows.find((row) => row.sessionKey === key(1, "stream"))?.entry.resumeAfterRestart,
        ).toBeDefined();
        await closeOpenClawAgentDatabasesAsync();
        await instance.startGateway();
        client = await connectRestartClient(instance, {}, signal);
        expect(await readActiveGatewayLockIdentity({ env: instance.env })).toMatchObject({
          pid: instance.child?.pid,
          port: instance.port,
        });
        await provider.wait("resume:1:stream");
        provider.release(1);
        await vi.waitFor(
          async () => {
            expect(
              provider.calls.some((call) => call.cycle === 0 && call.ordinal > beforeRestart),
            ).toBe(true);
            const history = await client!.request<{ messages: unknown[] }>("chat.history", {
              sessionKey: key(0, "stream"),
            });
            expect(JSON.stringify(history.messages)).toContain("HANDLED_NEW_INPUT");
            expect(JSON.stringify(history.messages)).not.toContain("this run could not resume");
          },
          { timeout: 30_000 },
        );
        expect(provider.calls.filter((call) => call.resumeInput).map((call) => call.cycle)).toEqual(
          [1],
        );
        expect(instance.logs()).not.toContain("Queued operator authority cannot be recovered");
        expect(instance.logs()).not.toContain("requester-source-unavailable");
      },
      () => client?.stopAndWait(),
      () => instance.cleanup(),
      provider.close,
    );
  },
);

it
  .skipIf(process.platform === "win32")
  .for([
    "marked run",
    "crashed task and dashboard runs",
    "Memory import interrupted twice",
  ] as const)(
  "rechecks requester access after restart (%s)",
  { timeout: 180_000 },
  async (scenario, { signal, onTestFailed }) => {
    const provider = await providerFixture(signal);
    const model = buildMockOpenAiResponsesProvider(provider.baseUrl);
    const importsMemory = scenario === "Memory import interrupted twice";
    const config = restartResumeConfig(model);
    const crash = scenario === "crashed task and dashboard runs";
    if (crash) {
      config.plugins = {
        enabled: true,
        allow: ["brave", "openai"],
        entries: { brave: { config: { webSearch: { apiKey: "test" } } } },
      };
      config.tools = {
        ...config.tools,
        web: { search: { provider: "brave" } },
        allow: [...(config.tools?.allow ?? []), "web_search"],
      };
    }
    if (importsMemory) {
      config.plugins = {
        enabled: true,
        allow: ["knowledge", "openai"],
        slots: { memory: "knowledge" },
        entries: { knowledge: { enabled: true } },
      };
      config.tools = { ...config.tools, allow: ["read", "knowledge_memory_import_progress"] };
    }
    const origin = "https://revocation.restart.example.test";
    const deniedUser = "denied@restart.example.test";
    const healthyUser = "healthy@restart.example.test";
    const admin = "admin@restart.example.test";
    const scopes = ["operator.read", "operator.write"];
    const instance = await createOpenClawTestInstance({
      name: "restart-admission-failure",
      signal,
      config: {
        ...config,
        gateway: {
          roles: {
            default: "operator",
            definitions: {
              operator: {
                scopes: ["operator.admin"],
                agents: "*",
                sessions: { others: "write" },
              },
              "session-writer": {
                scopes: ["operator.read", "operator.sessions.write"],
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
          mode: "local",
          bind: "loopback",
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
            identityScopes: { [admin]: ["operator.admin"] },
          },
          controlUi: { enabled: false, allowedOrigins: [origin] },
        },
      },
      env: restartResumeEnv,
    });
    const connectAs = (user: string, requested = scopes) =>
      connectProxiedRestartOperator(instance, { user, origin, scopes: requested, signal });
    let client: Awaited<ReturnType<typeof connectAs>> | undefined;
    const runIds = new Map<number, string>();
    let deniedProfileId: string | undefined;
    onTestFailed(() => {
      process.stderr.write(`${instance.logs()}\n`);
    });
    await runQaGatewayFixture(
      async () => {
        if (importsMemory) {
          const memoryDir = path.join(
            resolveAgentWorkspaceDir(config, "other", instance.env),
            "memory",
          );
          await mkdir(memoryDir, { recursive: true });
          await writeFile(path.join(memoryDir, "2026-12-23.md"), MEMORY_IMPORT_NOTE);
        }
        await instance.startGateway();
        if (scenario === "Memory import interrupted twice") {
          const sessionKey = key(0, "stream");
          const memoryImport = { kind: "memory", sources: ["daily-notes"] };
          client = await connectAs(admin, ["operator.admin"]);
          const {
            result: { grants },
          } = await client.call<{ result: { grants: { revision: string } } }>(
            "plugins.sessionAction",
            { pluginId: "knowledge", actionId: "stores_snapshot", payload: {} },
          );
          expect(
            await client.call("plugins.sessionAction", {
              pluginId: "knowledge",
              actionId: "stores_grant",
              payload: { expectedRevision: grants.revision, sessionKey, access: "read-write" },
            }),
          ).toMatchObject({ ok: true, result: { outcome: "applied" } });
          await client.close();
          client = await connectAs(deniedUser);
          const { profile } = await client.call<{ profile: { id: string } }>("users.self", {});
          const { runId } = await client.call<{ runId: string }>("chat.send", {
            sessionKey,
            message: marker(0, "stream"),
            idempotencyKey: randomUUID(),
            toolBindings: { knowledge_scribe: memoryImport },
          });
          await provider.wait("memory:started");
          await instance.crashGateway();
          await client.close();
          client = undefined;
          const saved = () => readRestartSession(instance.state.agentDir("other"), sessionKey);
          const original = asRecord(saved()?.resumeAfterRestart);
          expect(original).toMatchObject({
            sourceRunId: runId,
            memoryImport,
            admittedSource: { kind: "gateway", snapshot: { profileId: profile.id } },
          });
          provider.restart();
          await instance.startGateway();
          await provider.wait("memory:resumed");
          expect(
            provider.calls.find(
              (call) => call.resumeInput && call.input.includes(MEMORY_IMPORT_NOTE),
            )?.input,
          ).toContain(marker(0, "stream"));
          await instance.crashGateway();
          const successor = saved();
          expect(successor?.lifecycleRunId).toEqual(expect.any(String));
          expect(successor?.lifecycleRunId).not.toBe(runId);
          expect(successor?.resumeAfterRestart).toMatchObject({
            sourceRunId: successor?.lifecycleRunId,
            memoryImport,
            admittedSource: original.admittedSource,
          });
          setUserProfileRole(profile.id, "session-writer", { env: instance.env });
          await closeOpenClawStateDatabaseAsync();
          await instance.startGateway();
          client = await connectAs(admin, ["operator.admin"]);
          await vi.waitFor(
            async () => {
              const history = await client!.call<{ messages: unknown[] }>("chat.history", {
                sessionKey,
              });
              expect(JSON.stringify(history.messages)).toContain(
                "OpenClaw did not resume this run after the Gateway restarted.",
              );
            },
            { timeout: 15_000 },
          );
          expect(provider.calls.filter((call) => call.resumeInput)).toHaveLength(1);
          return;
        }
        const restrictedWake = 4;
        const sessionKeys = crash
          ? [
              "agent:other:task-fix-login-s1a2b3c4d",
              "agent:other:task-update-docs-s5e6f7a8b",
              "agent:other:dashboard:restart-2",
              "agent:other:task:restart-3",
              "agent:other:dashboard:command",
              "agent:other:task-command-s1a2b3c4d",
              "agent:other:task:revoked-command",
            ]
          : [key(0, "stream"), key(1, "stream"), "agent:other:dashboard:changed-mode"];
        const cycles = [...sessionKeys.keys()];
        const refusedWake = crash ? sessionKeys.length - 1 : cycles.length;
        const resumable = cycles.slice(1, refusedWake);
        const sessionKeyFor = (cycle: number) => sessionKeys[cycle]!;
        for (const cycle of cycles) {
          const revoked = cycle === 0 || (crash && cycle === refusedWake);
          client =
            cycle === restrictedWake
              ? await connectAs(admin, ["operator.admin"])
              : await connectAs(revoked ? deniedUser : healthyUser);
          if (cycle === 0) {
            const self = await client.call<{ profile: { id: string } }>("users.self", {});
            deniedProfileId = self.profile.id;
          }
          const sessionKey = sessionKeyFor(cycle);
          const commandWake = crash ? cycle >= restrictedWake : cycle === 2;
          if (commandWake) {
            const created = await client.call<{ key: string }>("sessions.create", {
              key: sessionKey,
              agentId: "other",
              ...(cycle === restrictedWake && { toolOverrides: { webSearch: false } }),
            });
            expect(created.key).toBe(sessionKey);
          }
          const queuedFollowup = crash && cycle === 0 ? "ADOPTED_TASK_FOLLOWUP" : undefined;
          const predecessor = queuedFollowup
            ? await client.call<{ runId: string }>("chat.send", {
                sessionKey,
                message: marker(cycle, "stream"),
                idempotencyKey: randomUUID(),
              })
            : undefined;
          if (predecessor) {
            await provider.wait(`ready:${cycle}:stream`);
          }
          const accepted =
            crash && cycle === 2
              ? await client.call<{ runId: string }>("sessions.create", {
                  key: sessionKey,
                  agentId: "other",
                  task: marker(cycle, "stream"),
                })
              : await client.call<{ runId: string }>("chat.send", {
                  sessionKey,
                  message:
                    queuedFollowup ??
                    (commandWake
                      ? `${marker(cycle, "stream")} START_WAKE_COMMAND`
                      : marker(cycle, "stream")),
                  idempotencyKey: randomUUID(),
                  ...(queuedFollowup ? { queueMode: "followup" } : {}),
                });
          runIds.set(cycle, accepted.runId);
          if (predecessor && queuedFollowup) {
            await vi.waitFor(
              async () => {
                const history = await client!.call<{
                  pendingInputs?: { items: Array<{ state: string; message: unknown }> };
                }>("chat.history", { sessionKey });
                expect(history.pendingInputs?.items).toEqual(
                  expect.arrayContaining([
                    expect.objectContaining({ state: "queued", runId: accepted.runId }),
                  ]),
                );
              },
              { timeout: 10_000 },
            );
            await client.call("chat.abort", { sessionKey, runId: predecessor.runId });
            await vi.waitFor(
              () =>
                expect(provider.calls.some((call) => call.current.includes(queuedFollowup))).toBe(
                  true,
                ),
              { timeout: 10_000 },
            );
          } else {
            await provider.wait(`ready:${cycle}:stream`);
          }
          if (commandWake) {
            const wake = readRestartSession(instance.state.agentDir("other"), sessionKey);
            const wakeId = wake?.lifecycleRunId;
            assert(typeof wakeId === "string" && wakeId !== accepted.runId);
            runIds.set(cycle, wakeId);
            if (cycle === restrictedWake) {
              await client.call("sessions.patch", { key: sessionKey, toolOverrides: null });
            }
          }
          await client.close();
          client = undefined;
        }
        const child = instance.child;
        assert(child?.pid, "Owned Gateway process unavailable");
        if (crash) {
          await instance.crashGateway();
        } else {
          const closed = once(child, "close");
          expect(process.kill(child.pid, "SIGTERM")).toBe(true);
          expect(await withinTest(closed, signal), instance.logs()).toEqual([0, null]);
          await instance.stopGateway();
        }
        const scope = {
          agentId: "other",
          env: instance.env,
          storePath: resolveOpenClawAgentSqlitePath({ agentId: "other", env: instance.env }),
        };
        const rows = await readSessionEntrySummariesInWorker(scope);
        const savedEntries = cycles.map((cycle) =>
          crash
            ? readRestartSession(instance.state.agentDir("other"), sessionKeyFor(cycle))
            : rows.find((row) => row.sessionKey === sessionKeyFor(cycle))?.entry,
        );
        if (!crash) {
          const sessionKey = sessionKeyFor(2);
          const entry = rows.find((row) => row.sessionKey === sessionKey)?.entry;
          assert(entry);
          expect(entry.permissionMode).toBeUndefined();
          expect(entry.resumeAfterRestart).toMatchObject({
            sourceRunId: runIds.get(2),
            sourcePolicy: { settings: expect.any(Object) },
          });
          replaceSessionEntrySync(
            { ...scope, sessionKey },
            { ...entry, permissionMode: "guarded" },
          );
        }
        assert(deniedProfileId);
        setUserProfileRole(deniedProfileId, "reader", { env: instance.env });
        await closeOpenClawAgentDatabasesAsync();
        await closeOpenClawStateDatabaseAsync();
        const started = performance.now();
        provider.restart();
        await instance.startGateway();
        client = await connectAs(admin, ["operator.admin"]);
        const resumedCycles = () =>
          provider.calls
            .filter((call) => call.resumeInput)
            .map((call) => call.cycle)
            .toSorted((a, b) => a - b);
        await vi.waitFor(() => expect(resumedCycles(), instance.logs()).toEqual(resumable), {
          timeout: 15_000,
        });
        expect(savedEntries[0]).toHaveProperty(
          `resumeAfterRestart.${crash ? "admittedSource" : "operatorSource"}.snapshot.profileId`,
          deniedProfileId,
        );
        for (const cycle of cycles) {
          if (crash) {
            const savedMarker = asRecord(savedEntries[cycle]?.resumeAfterRestart);
            expect(savedMarker).toMatchObject({
              sourceRunId: runIds.get(cycle),
              admittedSource: { kind: cycle >= restrictedWake ? "unavailable" : "gateway" },
            });
            expect(savedMarker?.operatorSource).toBeUndefined();
          } else {
            expect(savedEntries[cycle]?.resumeAfterRestart).toBeDefined();
          }
        }
        if (crash) {
          expect(savedEntries[restrictedWake]?.toolOverrides).toBeUndefined();
          expect(savedEntries[restrictedWake]?.resumeAfterRestart).toMatchObject({
            sourcePolicy: { settings: { toolOverrides: { webSearch: false } } },
          });
          expect(savedEntries[refusedWake]?.resumeAfterRestart).toMatchObject({
            wakeRequester: { snapshot: { profileId: deniedProfileId } },
          });
          expect(
            provider.calls.find((call) => call.cycle === 5 && call.resumeInput)?.tools,
          ).toContain("web_search");
        }
        for (const cycle of resumable) {
          if (cycle !== restrictedWake) {
            provider.release(cycle);
          }
        }
        await vi.waitFor(
          async () => {
            for (const cycle of cycles) {
              if (cycle === restrictedWake) {
                continue;
              }
              const history = await client!.call<{
                messages: unknown[];
                sessionInfo: { hasActiveRun: boolean };
              }>("chat.history", { sessionKey: sessionKeyFor(cycle) });
              expect(JSON.stringify(history.messages)).toContain(
                cycle === 0 || cycle === refusedWake
                  ? "OpenClaw did not resume this run after the Gateway restarted. Your role on this Gateway does not allow it."
                  : `RESUMED_${cycle}_stream`,
              );
              expect(history.sessionInfo.hasActiveRun).toBe(false);
            }
          },
          { timeout: 15_000 },
        );
        if (crash) {
          const replacements = () =>
            provider.calls.filter((call) => call.cycle === restrictedWake && call.resumeInput);
          await client.close();
          await instance.crashGateway();
          const replacement = readRestartSession(
            instance.state.agentDir("other"),
            sessionKeyFor(restrictedWake),
          );
          expect(replacement?.lifecycleRunId).toEqual(expect.any(String));
          expect(replacement?.lifecycleRunId).not.toBe(runIds.get(restrictedWake));
          expect(replacement?.resumeAfterRestart).toMatchObject({
            sourceRunId: replacement?.lifecycleRunId,
            admittedSource: { kind: "unavailable" },
            wakeRequester: { kind: "gateway" },
          });
          await instance.startGateway();
          client = await connectAs(admin, ["operator.admin"]);
          await vi.waitFor(() => expect(replacements()).toHaveLength(2), { timeout: 15_000 });
          for (const call of replacements()) {
            expect(call.tools).toContain("exec");
            expect(call.tools).not.toContain("web_search");
          }
          provider.release(restrictedWake);
          await vi.waitFor(
            async () => {
              const history = await client!.call<{ messages: unknown[] }>("chat.history", {
                sessionKey: sessionKeyFor(restrictedWake),
              });
              expect(JSON.stringify(history.messages)).toContain(
                `RESUMED_${restrictedWake}_stream`,
              );
            },
            { timeout: 15_000 },
          );
        }
        if (!crash) {
          expect(
            readRestartSession(instance.state.agentDir("other"), sessionKeyFor(2))?.permissionMode,
          ).toBe("guarded");
        }
        expect(resumedCycles()).toEqual(crash ? [1, 2, 3, 4, 4, 5] : [1, 2]);
        if (crash) {
          const refusal = instance
            .logs()
            .split("\n")
            .find((line) =>
              line.includes(`Skipped restart resume for ${sessionKeyFor(refusedWake)}:`),
            );
          expect(refusal).toContain('"admissionStage":"principal"');
          expect(refusal).not.toContain("operatorRecoveryUnavailableReason");
        }
        expect(instance.logs()).toContain(sessionKeyFor(0));
        expect(instance.logs()).toContain(
          "OpenClaw did not run your queued request. Your role on this Gateway does not allow it. Ask a Gateway admin to do it, or to add the permission to your role.",
        );
        const deniedRunId = runIds.get(0);
        assert(deniedRunId);
        expect(instance.logs()).toContain(deniedRunId);
        expect(instance.logs()).toContain('"admissionStage":"principal"');
        process.stdout.write(
          `[restart-admission-proof] interrupted=${cycles.length} resumed=${resumable.length} visibleFailure=${cycles.length - resumable.length} recoveryMs=${performance.now() - started}\n`,
        );
      },
      () => client?.close(),
      () => instance.cleanup(),
      provider.close,
    );
  },
);

it.skipIf(process.platform === "win32")(
  "resumes a signed-in person's session and queued input on a Gateway without roles",
  { timeout: 180_000 },
  async ({ signal, onTestFailed }) => {
    const provider = await providerFixture(signal);
    const model = buildMockOpenAiResponsesProvider(provider.baseUrl);
    const origin = "https://control.restart.example.test";
    const email = "person@restart.example.test";
    const admin = "admin@restart.example.test";
    const scopes = ["operator.read", "operator.write"];
    const instance = await createOpenClawTestInstance({
      name: "restart-untiered-person",
      signal,
      gracefulShutdownTimeoutMs: 60_000,
      config: {
        ...restartResumeConfig(model),
        gateway: {
          mode: "local",
          bind: "loopback",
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
            identityScopes: { [admin]: ["operator.admin"] },
          },
          controlUi: { enabled: false, allowedOrigins: [origin] },
        },
      },
      env: restartResumeEnv,
    });
    const connectAs = (user: string, requested: string[]) =>
      connectProxiedRestartOperator(instance, { user, origin, scopes: requested, signal });
    const sessionKey = key(2, "stream");
    let client: Awaited<ReturnType<typeof connectAs>> | undefined;
    const started = performance.now();
    const stages: { stage: string; elapsedMs: number; childPid?: number }[] = [];
    const mark = (stage: string) => {
      stages.push({
        stage,
        elapsedMs: Math.round(performance.now() - started),
        childPid: instance.child?.pid,
      });
    };
    let observedLock: { pid: number; port?: number } | undefined;
    onTestFailed(() => {
      process.stderr.write(
        `[signed-in-restart] ${JSON.stringify({ elapsedMs: Math.round(performance.now() - started), port: instance.port, observedLock, stages })}\n${instance.logs()}\n`,
      );
    });
    await runQaGatewayFixture(
      async () => {
        openOpenClawAgentDatabase({ agentId: "other", env: instance.env });
        await cleanupSessionStateForTest({
          stateDir: instance.stateDir,
          rootPath: instance.state.root,
        });
        mark("launch");
        await instance.startGateway();
        mark("connect");
        client = await connectAs(email, scopes);
        mark("start-turn");
        const self = await client.call<{ profile: { id: string } }>("users.self", {});
        expect(self.profile.id).not.toBe("gateway-owner");
        await client.call("chat.send", {
          sessionKey,
          message: marker(2, "stream"),
          idempotencyKey: randomUUID(),
        });
        await provider.wait("ready:2:stream");
        mark("queue-input");
        const sender = await connectAs(admin, ["operator.admin"]);
        try {
          await sender.call("chat.send", {
            sessionKey,
            message: queued(2, 1),
            idempotencyKey: randomUUID(),
          });
        } finally {
          await sender.close();
        }
        mark("stop");
        const child = instance.child;
        assert(child?.pid, "Owned Gateway process unavailable");
        const closed = once(child, "close");
        provider.restart();
        expect(child.kill("SIGTERM")).toBe(true);
        expect(await withinTest(closed, signal), instance.logs()).toEqual([0, null]);
        await client.close();
        client = undefined;
        await instance.stopGateway();
        mark("verify-persisted-queue");
        const marked = (
          await readSessionEntrySummariesInWorker({
            agentId: "other",
            env: instance.env,
            storePath: resolveOpenClawAgentSqlitePath({ agentId: "other", env: instance.env }),
          })
        ).find((row) => row.sessionKey === sessionKey)?.entry;
        expect(marked?.resumeAfterRestart).toBeDefined();
        assert(marked, "Interrupted session must retain its restart marker");
        const pending = await readSessionQueuedInputPage({
          agentId: "other",
          env: instance.env,
          storePath: resolveOpenClawAgentSqlitePath({ agentId: "other", env: instance.env }),
          sessionKey,
          sessionId: marked.sessionId,
        });
        expect(pending.rows.map((row) => row.message_json)).toEqual([
          expect.stringContaining(queued(2, 1)),
        ]);
        expect(marked?.operatorSources?.[self.profile.id]?.scopes).toEqual(scopes);
        await closeOpenClawAgentDatabasesAsync();
        await closeOpenClawStateDatabaseAsync();
        mark("relaunch");
        await instance.startGateway();
        mark("reconnect");
        client = await connectAs(email, scopes);
        mark("check-custody");
        const lock = await readActiveGatewayLockIdentity({ env: instance.env });
        observedLock = lock && { pid: lock.pid, port: lock.port };
        expect(lock).toMatchObject({
          pid: instance.child?.pid,
          port: instance.port,
        });
        mark("resume");
        await provider.wait("resume:2:stream");
        mark("replay-queue");
        provider.release(2);
        await vi.waitFor(
          async () => {
            const history = await client!.call<{
              messages: unknown[];
              sessionInfo: { hasActiveRun: boolean };
            }>("chat.history", { sessionKey });
            const text = JSON.stringify(history.messages);
            expect(text).toContain("RESUMED_2_stream");
            expect(text).toContain(`HANDLED_${queued(2, 1)}`);
            expect(history.sessionInfo.hasActiveRun).toBe(false);
          },
          { timeout: 15_000 },
        );
        mark("system-turn");
        const operator = await connectAs(admin, ["operator.admin"]);
        try {
          await operator.call("system-event", {
            text: "SYSTEM_TURN_AFTER_RESTART",
            sessionKey,
            wake: true,
          });
        } finally {
          await operator.close();
        }
        await vi.waitFor(
          async () => {
            const history = await client!.call<{ messages: unknown[] }>("chat.history", {
              sessionKey,
            });
            expect(JSON.stringify(history.messages)).toContain("HANDLED_NEW_INPUT");
          },
          { timeout: 15_000 },
        );
        mark("verify-logs");
        expect(instance.logs()).not.toContain("no current run authority");
      },
      () => client?.close(),
      () => instance.cleanup(),
      provider.close,
    );
  },
);

it.skipIf(process.platform === "win32").for([
  { state: "queued behind a running turn", delayMs: 60, predecessorEnded: false },
  { state: "admitted as its own turn", delayMs: 0, predecessorEnded: true },
])(
  "keeps an acknowledged follow-up $state across a graceful restart",
  { timeout: 180_000 },
  async ({ delayMs, predecessorEnded }, { signal, onTestFailed }) => {
    const provider = await providerFixture(signal);
    const model = buildMockOpenAiResponsesProvider(provider.baseUrl);
    const instance = await createOpenClawTestInstance({
      name: "gateway-acked-followup-restart",
      signal,
      gracefulShutdownTimeoutMs: 60_000,
      config: restartResumeConfig(model),
      env: restartResumeEnv,
    });
    onTestFailed(() => {
      process.stderr.write(`${instance.logs()}\n`);
    });
    const sessionKey = key(3, "stream");
    const followupKey = randomUUID();
    let client: GatewayClient | undefined;
    const history = () =>
      client!.request<{ messages: unknown[]; sessionInfo: { hasActiveRun: boolean } }>(
        "chat.history",
        { sessionKey, limit: 100 },
      );
    await runQaGatewayFixture(
      async () => {
        await instance.startGateway();
        client = await connectRestartClient(instance, {}, signal);
        const first = await client.request<{ runId: string }>(
          "chat.send",
          { sessionKey, message: marker(3, "stream"), idempotencyKey: randomUUID() },
          { expectFinal: false },
        );
        await provider.wait("ready:3:stream");
        if (predecessorEnded) {
          await client.request("chat.abort", { sessionKey, runId: first.runId });
          await vi.waitFor(
            async () => expect((await history()).sessionInfo.hasActiveRun).toBe(false),
            { timeout: 15_000 },
          );
        }
        const followup = queued(3, 1);
        const { runId: followupRunId } = await client.request<{ runId: string }>(
          "chat.send",
          {
            sessionKey,
            message: followup,
            idempotencyKey: followupKey,
            ...(predecessorEnded ? {} : { queueMode: "followup" }),
          },
          { expectFinal: false },
        );
        await delay(delayMs);
        const child = instance.child;
        assert(child?.pid, "Owned Gateway process unavailable");
        const closed = once(child, "close");
        provider.restart();
        expect(child.kill("SIGTERM")).toBe(true);
        expect(await withinTest(closed, signal), instance.logs()).toEqual([0, null]);
        await client.stopAndWait();
        client = undefined;
        await instance.stopGateway();
        await closeOpenClawAgentDatabasesAsync();
        await closeOpenClawStateDatabaseAsync();
        const cancelled = () => {
          using database = new DatabaseSync(
            resolveOpenClawAgentSqlitePath({ agentId: "other", env: instance.env }),
            { readOnly: true },
          );
          return database
            .prepare(
              "SELECT idempotency_key, consumed_event_id FROM session_pending_inputs WHERE idempotency_key LIKE ? AND state = 'cancelled' AND end_cause = 'restart-unrecoverable'",
            )
            .all(`${followupKey}%`);
        };
        await instance.startGateway();
        client = await connectRestartClient(instance, {}, signal);
        void provider
          .wait("resume:3:stream")
          .then(() => provider.release(3))
          .catch(() => {});
        await vi.waitFor(
          async () => {
            const { messages, sessionInfo } = await history();
            const resumedFollowup = provider.calls.some(
              (call) => call.resumeInput && call.current.includes(followupRunId),
            );
            let inputs = 0;
            let replies = 0;
            for (const message of messages.filter(isRecord)) {
              const content = JSON.stringify(message.content ?? "");
              if (message.role === "user" && content.includes(followup)) {
                inputs++;
              } else if (
                inputs > 0 &&
                message.role === "assistant" &&
                (content.includes(`HANDLED_${followup}`) ||
                  (resumedFollowup && content.includes("RESUMED_3_stream")))
              ) {
                replies++;
              }
            }
            expect({ inputs, replies, active: sessionInfo.hasActiveRun }).toEqual({
              inputs: 1,
              replies: 1,
              active: false,
            });
          },
          { timeout: 30_000 },
        );
        expect(cancelled()).toEqual([]);
      },
      () => client?.stopAndWait(),
      () => instance.cleanup(),
      provider.close,
    );
  },
);

it.skipIf(process.platform === "win32")(
  "resumes from a shell checkpoint without rerunning the interrupted command",
  { timeout: 180_000 },
  async ({ signal, onTestFailed }) => {
    const provider = await providerFixture(signal);
    const config = restartResumeConfig(buildMockOpenAiResponsesProvider(provider.baseUrl));
    config.tools?.allow?.push("read");
    const instance = await createOpenClawTestInstance({
      name: "gateway-shell-checkpoint",
      signal,
      gracefulShutdownTimeoutMs: 60_000,
      config,
      env: restartResumeEnv,
    });
    onTestFailed(() => {
      process.stderr.write(instance.logs());
    });
    const workspace = instance.state.workspaceDir;
    provider.useShellWorkspace(workspace);
    const queuedCycle = 30;
    const independent = queued(queuedCycle, 1);
    let client: GatewayClient | undefined;
    const history = (cycle: number) =>
      client!.request<{
        messages: unknown[];
        pendingInputs?: { items: Array<{ state: string; message: unknown }> };
        sessionId: string;
        sessionInfo: { hasActiveRun: boolean };
      }>("chat.history", { sessionKey: key(cycle, "tool"), limit: 100 });
    await runQaGatewayFixture(
      async () => {
        await writeFile(path.join(workspace, INDEPENDENT_FILE), INDEPENDENT_CONTENT);
        await instance.startGateway();
        client = await connectRestartClient(instance, {}, signal);
        const sessionIds = new Map<number, string>();
        for (const { cycle, effect } of shellCases) {
          await client.request(
            effect === "committed" ? "agent" : "chat.send",
            {
              sessionKey: key(cycle, "tool"),
              message: marker(cycle, "tool"),
              idempotencyKey: randomUUID(),
              ...(effect === "committed" ? { createSessionIfMissing: true, deliver: false } : {}),
            },
            { expectFinal: false },
          );
          await provider.wait(effect === "saved" ? `shell-saved:${cycle}` : `/tool/${cycle}/tool`);
          const { sessionId } = await history(cycle);
          expect(sessionId).toBeTruthy();
          sessionIds.set(cycle, sessionId);
        }
        const committed = path.join(workspace, shellEffectFile(30));
        const absent = path.join(workspace, shellEffectFile(31));
        expect(await readFile(committed, "utf8")).toBe("COMMITTED_SHELL_EFFECT\n");
        await expect(stat(absent)).rejects.toMatchObject({ code: "ENOENT" });
        await client.request(
          "chat.send",
          {
            sessionKey: key(queuedCycle, "tool"),
            message: independent,
            queueMode: "followup",
            idempotencyKey: randomUUID(),
          },
          { expectFinal: false },
        );
        await vi.waitFor(
          async () => {
            expect(
              (await history(queuedCycle)).pendingInputs?.items.some(
                ({ state, message }) =>
                  state === "queued" && JSON.stringify(message).includes(independent),
              ),
            ).toBe(true);
          },
          { timeout: 5_000 },
        );
        const child = instance.child;
        assert(child?.pid, "Owned Gateway process unavailable");
        const closed = once(child, "close");
        provider.restart();
        expect(child.kill("SIGTERM")).toBe(true);
        expect(await withinTest(closed, signal), instance.logs()).toEqual([0, null]);
        await client.stopAndWait();
        client = undefined;
        await instance.stopGateway();
        await instance.startGateway();
        client = await connectRestartClient(instance, {}, signal);
        await Promise.race([
          provider.failed,
          vi.waitFor(
            async () => {
              for (const { cycle, expected } of shellCases) {
                const { messages, sessionId, sessionInfo } = await history(cycle);
                expect(JSON.stringify(messages)).not.toContain(UNKNOWN_SHELL);
                expect(
                  messages.filter(
                    (message) =>
                      isRecord(message) &&
                      message.role === "assistant" &&
                      JSON.stringify(message.content).includes(expected),
                  ),
                ).toHaveLength(1);
                expect(sessionId).toBe(sessionIds.get(cycle));
                expect(sessionInfo.hasActiveRun).toBe(false);
                expect(
                  messages.filter(
                    (message) =>
                      isRecord(message) &&
                      message.role === "user" &&
                      JSON.stringify(message).includes(marker(cycle, "tool")),
                  ),
                ).toHaveLength(1);
                if (cycle === queuedCycle) {
                  const replies = messages.filter(
                    (message) =>
                      isRecord(message) &&
                      message.role === "assistant" &&
                      JSON.stringify(message.content).includes(`HANDLED_${independent}`),
                  );
                  expect(replies.length).toBe(1);
                }
              }
            },
            { timeout: 30_000 },
          ),
        ]);
        for (const { cycle, effect } of shellCases) {
          const calls = provider.calls.filter(
            (call) => call.cycle === cycle && call.name === "tool",
          );
          expect(calls.filter((call) => call.resumeInput)).toHaveLength(1);
          expect(provider.callbacks(`/tool/${cycle}/tool`)).toBe(effect === "saved" ? 0 : 1);
        }
        const queuedCalls = provider.calls.filter(
          (call) => call.cycle === queuedCycle && call.name === "tool",
        );
        const followups = queuedCalls.filter((call) => call.current.includes(independent));
        expect(followups.length).toBe(1);
        expect(followups[0]?.ordinal).toBeGreaterThan(
          queuedCalls.find((call) => call.resumeInput)!.ordinal,
        );
        expect(await readFile(committed, "utf8")).toBe("COMMITTED_SHELL_EFFECT\n");
        await expect(stat(absent)).rejects.toMatchObject({ code: "ENOENT" });
      },
      () => client?.stopAndWait(),
      () => instance.cleanup(),
      provider.close,
    );
  },
);

it.skipIf(process.platform === "win32").for(["suspend-reopened", "SIGTERM", "managed"] as const)(
  "restart markers survive graceful shutdown (%s)",
  { timeout: 180_000 },
  async (mode, { signal }) => {
    const suspended = mode === "suspend-reopened";
    const provider = await providerFixture(signal);
    const model = buildMockOpenAiResponsesProvider(provider.baseUrl);
    model.config.models[0].params = { responsesCompactEndpoint: false };
    const instance = await createOpenClawTestInstance({
      name: "gateway-restart-resume",
      signal,
      startTimeoutMs: 120_000,
      stopTimeoutMs: 10_000,
      gracefulShutdownTimeoutMs: 60_000,
      config: restartResumeConfig(model),
      env: {
        ...restartResumeEnv,
        OPENCLAW_GATEWAY_STARTUP_TRACE: "1",
        OPENCLAW_GATEWAY_RESTART_TRACE: "1",
      },
    });
    const sharedStore = suspended ? undefined : path.join(instance.stateDir, "shared.sqlite");
    const sessionStore =
      sharedStore ?? resolveOpenClawAgentSqlitePath({ agentId: "other", env: instance.env });
    const config = asRecord(JSON.parse(await readFile(instance.configPath, "utf8")));
    const pluginDir = instance.state.path("slow-finalizer");
    await writeRestartPlugin(
      pluginDir,
      {
        id: "slow-finalizer",
        activation: { onStartup: true },
        configSchema: { type: "object", properties: {} },
      },
      `import { channel } from "node:diagnostics_channel";
      import { retryAsync } from "openclaw/plugin-sdk/retry-runtime";
      export default { id: "slow-finalizer", register(api) {
      channel("openclaw.agent-database.reservation").subscribe((event) => {
        if (event.workerOperations?.includes("session.rowTranscript.backfill"))
          api.logger.info("[close-backfill-proof] " + JSON.stringify(event));
      });
      const state = api.runtime.state.openKeyedStoreV2({ namespace: "close-proof", maxEntries: 1 }, { assertCurrent() {} });
      api.registerService({ id: "shared-state-timer", start(ctx) {
        ctx.scheduler.schedule({ id: "cron-read", delayMs: 0, everyMs: 1000, async run() {
          await state.register("ready", true);
          await ctx.getCron().list();
          await fetch(${JSON.stringify(provider.timerUrl)}, { method: "POST", body: "{}" });
        } });
      }, stop() {} });
      api.on("agent_end", async (event, ctx) => {
        if (!event.success && ctx.sessionKey === ${JSON.stringify(key(0, "stream"))}) {
          let admission = "accepted", attempts = 0;
          try { await retryAsync(() => { attempts++; return state.lookup("ready"); }, { attempts: 3, minDelayMs: 0, maxDelayMs: 0 }); }
          catch (error) { admission = String(error.cause?.code ?? error.code); }
          await fetch(${JSON.stringify(provider.finalizerUrl)}, { method: "POST", body: JSON.stringify({ admission, attempts }) });
        }
      });
    } };`,
    );
    config.plugins = {
      enabled: !suspended,
      load: { paths: [pluginDir] },
      allow: ["slow-finalizer", "openai"],
      slots: { memory: "none" },
      entries: {
        "slow-finalizer": { enabled: true, hooks: { allowConversationAccess: true } },
      },
    };
    const logPath = instance.state.path("gateway.log");
    config.logging = { level: "info", file: logPath };
    await instance.state.writeConfig({
      ...config,
      ...restartResumeConfig(model, sharedStore),
      plugins: config.plugins,
    });
    let client: GatewayClient | undefined;
    const waitProvider = (name: string) =>
      provider.wait(name).catch((error: unknown) => {
        process.stderr.write(`restart-resume provider gate failed: ${name}\n${instance.logs()}\n`);
        throw error;
      });
    const race = <T>(promise: Promise<T>) =>
      withinTest(Promise.race([promise, provider.failed]), signal);
    const runLeases = () => {
      using database = new DatabaseSync(resolveOpenClawStateSqlitePath(instance.env), {
        readOnly: true,
      });
      return database
        .prepare("SELECT owner FROM state_leases WHERE scope LIKE 'worktree-run:%'")
        .all();
    };
    const history = (sessionKey: string) =>
      client!.request<{
        messages: unknown[];
        pendingInputs?: { items: Array<{ state: string; message: unknown }> };
        sessionId: string;
        sessionInfo: { hasActiveRun: boolean };
      }>("chat.history", { sessionKey, limit: 100 });
    const waitHistory = (
      sessionKey: string,
      check: (result: Awaited<ReturnType<typeof history>>) => void,
      timeout = 30_000,
    ) => race(vi.waitFor(async () => check(await history(sessionKey)), { timeout }));
    const waitFinal = (sessionKey: string, text: string) =>
      waitHistory(sessionKey, (result) => {
        expect(JSON.stringify(result.messages), instance.logs()).toContain(text);
        expect(result.sessionInfo.hasActiveRun).toBe(false);
      });
    const waitQueued = (sessionKey: string, messages: string[]) =>
      waitHistory(
        sessionKey,
        (result) => {
          const pending = result.pendingInputs?.items ?? [];
          expect(
            pending.filter(
              (item) =>
                item.state === "queued" &&
                messages.some((text) => JSON.stringify(item.message).includes(text)),
            ),
          ).toHaveLength(messages.length);
        },
        5_000,
      );
    const send = (
      sessionKey: string,
      message: string,
      queueMode?: "followup" | "steer",
      options?: { suppressCommandInterpretation?: boolean },
    ) =>
      client!.request<{ runId: string }>(
        "chat.send",
        {
          sessionKey,
          message,
          idempotencyKey: randomUUID(),
          suppressCommandInterpretation: options?.suppressCommandInterpretation,
          ...(queueMode ? { queueMode } : {}),
        },
        { expectFinal: false },
      );
    await runQaGatewayFixture(
      async () => {
        await instance.startGateway();
        if (!suspended) {
          await waitProvider("/timer");
        }
        client = await connectRestartClient(instance, {}, signal);
        const { profile } = await client.request<{ profile: { id: string } }>("users.self", {});
        {
          const cycle = mode === "managed" ? 1 : 0;
          const cases: readonly Case[] = suspended
            ? ["stream"]
            : CASES.filter((name) => name !== "compact" || cycle === 1);
          provider.prepare();
          await Promise.all(
            cases.map(async (name) => {
              const withWorktree = cycle === 0 && name === "stream" && !suspended;
              const created = await client!.request<{
                entry: { createdActor: { type: string; source: string; id: string } };
              }>("sessions.create", {
                key: key(cycle, name),
                agentId: agent(name),
                permissionMode: "full",
                ...(withWorktree ? { worktree: true, worktreeSource: "empty" } : {}),
              });
              expect(created.entry.createdActor).toMatchObject({
                type: "human",
                source: "profile",
                id: profile.id,
              });
              if (withWorktree) {
                expect(asRecord(created.entry).worktree, instance.logs()).toBeDefined();
              }
              if (name === "compact") {
                await send(
                  key(cycle, name),
                  `${marker(cycle, name)} ${WARMUP}\n${"Retain this completed history detail for the next turn. ".repeat(2_000)}`,
                );
                await waitFinal(key(cycle, name), `WARMED_${cycle}_compact`);
              }
              if (withWorktree) {
                await client!.request(
                  "agent",
                  {
                    sessionKey: key(cycle, name),
                    message: marker(cycle, name),
                    idempotencyKey: randomUUID(),
                  },
                  { expectFinal: false },
                );
              } else {
                await send(key(cycle, name), marker(cycle, name));
              }
            }),
          );
          await race(
            Promise.all(
              cases.map(async (name) => {
                if (name === "tool" || name === "background") {
                  await waitProvider(`/tool/${cycle}/${name}`);
                }
                if (name === "stream" || name === "compact") {
                  await waitProvider(`ready:${cycle}:${name}`);
                } else if (name !== "tool") {
                  if (name === "parent") {
                    await waitProvider(`child:${cycle}`);
                    await waitProvider(`ready:${cycle}:${name}`);
                    const parked = readRestartSession(
                      instance.state.agentDir("main"),
                      key(cycle, name),
                      sharedStore,
                    );
                    assert(parked?.lifecycleRunId, "Parent must retain its yielded lifecycle");
                    expect(
                      await client!.request("agent.wait", {
                        runId: parked.lifecycleRunId,
                        timeoutMs: 30_000,
                      }),
                    ).toMatchObject({ status: "ok", yielded: true });
                    return;
                  }
                  await waitFinal(key(cycle, name), `FINISHED_${cycle}_${name}`);
                }
              }),
            ),
          );
          await send(key(cycle, "stream"), LITERAL_QUEUED_COMMAND, "followup", {
            suppressCommandInterpretation: true,
          });
          await send(key(cycle, "stream"), queued(cycle, 2), "followup");
          await waitQueued(key(cycle, "stream"), [LITERAL_QUEUED_COMMAND, queued(cycle, 2)]);
          const shellSessionId = cases.includes("tool")
            ? (await history(key(cycle, "tool"))).sessionId
            : undefined;
          if (cases.includes("tool")) {
            expect(shellSessionId).toBeTruthy();
          }
          const child = instance.child;
          assert(child?.pid, "Owned Gateway process unavailable");
          const closed = once(child, "close");
          const shutdownLogStart = (await readFile(logPath, "utf8")).length;
          const beforeShutdown = readRestartSession(
            instance.state.agentDir("other"),
            key(cycle, "stream"),
            sharedStore,
          );
          if (cycle === 0 && !suspended) {
            expect(beforeShutdown).not.toHaveProperty("resumeAfterRestart");
          } else {
            expect(beforeShutdown?.resumeAfterRestart).toMatchObject({
              admittedSource: { kind: "gateway" },
            });
            expect(beforeShutdown?.resumeAfterRestart).not.toHaveProperty("operatorSource");
          }
          provider.restart();
          const started = Date.now();
          if (mode === "managed") {
            const target = await client.request<{ pid: number; processInstanceId: string }>(
              "system.info",
              {},
            );
            expect(target.pid).toBe(child.pid);
            const { suspensionId } = await race(
              vi.waitFor(
                async () => {
                  const prepared = await client!.request<{
                    status: string;
                    suspensionId: string;
                  }>("gateway.suspend.prepare", {
                    requestId: "restart-resume-managed",
                    drain: true,
                    terminalPolicy: "terminate",
                  });
                  expect(prepared.status).toBe("ready");
                  return prepared;
                },
                { timeout: 2_000 },
              ),
            );
            expect(
              writeGatewayRestartIntentSync({
                env: instance.env,
                targetPid: child.pid,
                intent: { reason: "gateway.restart", force: true, waitMs: 100 },
              }),
            ).toBe(true);
            expect(
              await client.request("gateway.suspend.handoff", {
                suspensionId,
                target: { pid: target.pid, processInstanceId: target.processInstanceId },
                commit: true,
              }),
            ).toMatchObject({ status: "committed", suspensionId });
          }
          if (mode === "suspend-reopened") {
            const held = await client.request<{ suspensionId: string }>("gateway.suspend.prepare", {
              requestId: "restart-resume-reopened",
              drain: true,
              terminalPolicy: "terminate",
            });
            expect(
              await client.request("gateway.suspend.resume", {
                suspensionId: held.suspensionId,
              }),
            ).toMatchObject({ ok: true, resumed: true });
          }
          await closeOpenClawStateDatabaseAsync();
          if (mode === "SIGTERM") {
            expect(runLeases(), instance.logs()).toHaveLength(1);
          }
          const blockedStore =
            mode === "managed"
              ? undefined
              : new DatabaseSync(
                  mode === "suspend-reopened"
                    ? resolveOpenClawStateSqlitePath(instance.env)
                    : sharedStore!,
                );
          try {
            blockedStore?.exec("PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE");
            expect(child.kill("SIGTERM")).toBe(true);
            if (mode === "SIGTERM") {
              await delay(1_400);
            } else if (blockedStore) {
              await vi.waitFor(
                () =>
                  expect(instance.logs()).toContain("restart signal settlement exceeded 1000ms"),
                { timeout: 2_500 },
              );
            }
          } finally {
            blockedStore?.close();
          }
          if (mode === "SIGTERM") {
            await awaitGateBeforeSettlement(
              waitProvider("finalize"),
              closed,
              "Gateway exited before the finalizer entered",
            ).catch((error: unknown) => {
              throw new Error(`${String(error)}\n${instance.logs()}`, { cause: error });
            });
            await vi.waitFor(
              () =>
                expect(instance.logs()).toContain(
                  "received connection work cleanup exceeded 5000ms",
                ),
              { timeout: 10_000 },
            );
            provider.releaseFinalizer();
            expect.soft(provider.finalizerAdmission()).toEqual({
              admission: "accepted",
              attempts: 1,
            });
          }
          await vi.waitFor(() => expect(child.exitCode, instance.logs()).toBe(0), {
            timeout: 10_000,
          });
          const exit = await race(closed);
          if (mode === "SIGTERM") {
            expect(runLeases()).toEqual([]);
          }
          const shutdownMs = Date.now() - started;
          const shutdownLogs = (await readFile(logPath, "utf8")).slice(shutdownLogStart);
          expect(shutdownLogs).not.toMatch(
            /terminal session persistence failed|input completion persistence failed|failed to settle pending agent input|failed to release worktree run lease|Shared-state worker is retiring|PLUGIN_STATE_OPEN_FAILED/,
          );
          const markerSummary = shutdownLogs.indexOf("shutdown restart resume:");
          const closingDatabases = shutdownLogs.indexOf(
            "restart trace: restart.close.agent-databases.begin ",
          );
          const allDatabasesClosed = shutdownLogs.indexOf(
            "restart trace: restart.close.agent-databases ",
          );
          expect(markerSummary, shutdownLogs).toBeGreaterThan(-1);
          expect(closingDatabases, shutdownLogs).toBeGreaterThan(markerSummary);
          expect(allDatabasesClosed, shutdownLogs).toBeGreaterThan(closingDatabases);
          const walBytes = await stat(`${sessionStore}-wal`).then(
            (wal) => wal.size,
            () => 0,
          );
          expect(
            walBytes,
            `Expected an empty WAL after close for ${sessionStore}; mode=${mode}; cycle=${cycle}\n${shutdownLogs}`,
          ).toBe(0);
          expect(shutdownLogs).not.toMatch(
            /shutdown failed in|agent-databases resources remain after grace/,
          );
          expect(shutdownLogs.slice(allDatabasesClosed).includes("[close-backfill-proof]")).toBe(
            false,
          );
          const markerAndAbortMs = shutdownLogs.match(
            /restart trace: restart.close.session-abort ([\d.]+)ms/,
          )?.[1];
          process.stdout.write(
            `[restart-resume-proof] ${mode} markerAndAbortMs=${markerAndAbortMs ?? "unavailable"} shutdownMs=${shutdownMs} cleanCloses=${shutdownLogs.match(/^.*agent database clean-close receipt:.*$/gm)?.length ?? 0}\n`,
          );
          expect.soft(exit, instance.logs()).toEqual([0, null]);
          expect
            .soft(shutdownMs, `busy shutdown must finish within ten seconds\n${instance.logs()}`)
            .toBeLessThan(10_000);
          expect(
            readRestartSession(instance.state.agentDir("other"), key(cycle, "stream"), sharedStore)
              ?.resumeAfterRestart,
          ).toHaveProperty("operatorSource");
          await client.stopAndWait();
          client = undefined;
          if (suspended) {
            return;
          }
          if (cycle === 1) {
            model.config.models[0].contextWindow = 16_000;
            await instance.state.writeConfig({
              ...config,
              ...restartResumeConfig(model, sharedStore),
            });
          }
          await instance.startGateway();
          client = await connectRestartClient(instance, {}, signal);
          await waitProvider(`resume:${cycle}:stream`);
          const resumeRequest = provider.calls.findLast(
            (call) => call.cycle === cycle && call.name === "stream",
          );
          expect
            .soft(
              resumeRequest?.current,
              "the newly admitted turn must carry the standard resume input",
            )
            .toContain(RESUME);
          await expect(
            race(send(key(cycle, "stream"), fresh(cycle), "steer")),
            "a fresh message must not wait behind restart recovery admission",
          ).resolves.toMatchObject({ runId: expect.any(String) });
          provider.release(cycle);
          const expectedReplies: Array<{ name: Case; text: string }> = [
            ...cases
              .filter(
                (name) =>
                  name !== "stream" &&
                  name !== "idle" &&
                  name !== "background" &&
                  name !== "parent",
              )
              .map((name) => ({
                name,
                text: name === "tool" ? RECONCILED_SHELL : `RESUMED_${cycle}_${name}`,
              })),
            ...(cases.includes("background")
              ? [{ name: "background" as const, text: "HANDLED_NEW_INPUT" }]
              : []),
            ...(cases.includes("parent")
              ? [{ name: "parent" as const, text: "HANDLED_NEW_INPUT" }]
              : []),
            { name: "stream", text: "HANDLED_LITERAL_STOP" },
            { name: "stream", text: `HANDLED_${queued(cycle, 2)}` },
            { name: "stream", text: `HANDLED_${fresh(cycle)}` },
          ];
          const completedReplies = await race(
            Promise.allSettled(
              expectedReplies.map(({ name, text }) => waitFinal(key(cycle, name), text)),
            ),
          );
          for (const [index, completion] of completedReplies.entries()) {
            const expected = expectedReplies[index];
            const diagnostic =
              completion.status === "rejected"
                ? `${mode} cycle=${cycle}: ${expected?.name} did not produce its expected final reply`
                : expected?.text;
            expect.soft(completion.status, diagnostic).toBe("fulfilled");
          }
          const streamInputs = provider.calls
            .filter((call) => call.cycle === cycle && call.name === "stream")
            .map((call) => call.current);
          const firstQueued = streamInputs.findIndex((input) =>
            input.includes(LITERAL_QUEUED_COMMAND),
          );
          const secondQueued = streamInputs.findIndex((input) => input.includes(queued(cycle, 2)));
          expect
            .soft(firstQueued, "the first pre-restart queued input must follow resume")
            .toBeGreaterThan(streamInputs.findIndex((input) => input.includes(RESUME)));
          expect
            .soft(secondQueued, "the second pre-restart queued input must follow the first")
            .toBeGreaterThan(firstQueued);
          for (const name of cases) {
            const calls = provider.calls.filter(
              (call) => call.cycle === cycle && call.name === name,
            );
            const resumes = calls.filter((call) => call.resumeInput);
            if (name === "background") {
              expect(
                calls.some((call) =>
                  call.current.includes("was stopped when the Gateway shut down"),
                ),
              ).toBe(true);
            }
            if (name === "parent") {
              const completions = calls.filter((call) =>
                call.current.includes(`CHILD_RESUMED_${cycle}`),
              );
              expect(completions).toHaveLength(1);
              expect(completions[0]?.current).toContain(`restart_child_${cycle}`);
            }
            expect(resumes.length, `${mode} cycle=${cycle} ${name} resume count`).toBe(
              name === "idle" || name === "background" || name === "parent" ? 0 : 1,
            );
            const result = await history(key(cycle, name));
            expectCleanHistory(result.messages);
            if (name === "tool") {
              expect(provider.callbacks(`/tool/${cycle}/tool`)).toBe(1);
              expect(result.sessionId).toBe(shellSessionId);
              expect(
                result.messages.filter(
                  (message) =>
                    isRecord(message) &&
                    message.role === "user" &&
                    JSON.stringify(message.content).includes(marker(cycle, name)),
                ),
              ).toHaveLength(1);
              expect(
                result.messages.filter(
                  (message) =>
                    isRecord(message) &&
                    message.role === "assistant" &&
                    JSON.stringify(message.content).includes(RECONCILED_SHELL),
                ),
              ).toHaveLength(1);
              expect(JSON.stringify(result.messages).includes(UNKNOWN_SHELL)).toBe(false);
            }
            expect(
              result.pendingInputs?.items.some((item) => item.state === "interrupted"),
            ).not.toBe(true);
          }
          expect(
            provider.calls.filter((call) => call.cycle === cycle && call.name === "child"),
          ).toHaveLength(2);
          const children = await client.request<{
            sessions: Array<{ key: string; status: string; hasActiveRun: boolean }>;
          }>("sessions.list", { spawnedBy: key(cycle, "parent") });
          expect(children.sessions).toHaveLength(1);
          expect(children.sessions[0]?.hasActiveRun).toBe(false);
          expect(["queued", "running", "interrupted"]).not.toContain(children.sessions[0]?.status);
          if (mode === "managed") {
            const logs = instance.logs();
            const outcomes = [
              ...logs.matchAll(/startup restart resume outcome: (\{[^\n]*\})/gu),
            ].map((match) => JSON.parse(match[1]!));
            expect(outcomes).toEqual(
              expect.arrayContaining([
                {
                  agentId: "other",
                  sessionKey: key(cycle, "tool"),
                  outcome: "resumed",
                  pendingShellCalls: 1,
                },
                {
                  agentId: "main",
                  sessionKey: key(cycle, "parent"),
                  outcome: "parked",
                  reason: "yield-waiting",
                },
              ]),
            );
            const summaries = [...logs.matchAll(/startup restart resume: (\[[^\n]*\])/gu)].flatMap(
              (match) => JSON.parse(match[1]!),
            );
            expect(summaries).toEqual(
              expect.arrayContaining([
                expect.objectContaining({ agentId: "main", parked: 1 }),
                expect.objectContaining({ agentId: "other", pendingShellCalls: 1 }),
              ]),
            );
          }
          if (cycle === 1) {
            const summary = provider.summaries.find(
              (request) => request.cycle === cycle && request.name === "compact",
            );
            const resume = provider.calls.find(
              (request) =>
                request.cycle === cycle && request.name === "compact" && request.resumeInput,
            );
            expect(summary?.ordinal).toBeLessThan(resume?.ordinal ?? 0);
          }
        }
        if (mode !== "managed") {
          return;
        }
        provider.prepare();
        const crashKey = key(2, "stream");
        await client.request("sessions.create", { key: crashKey, agentId: "other" });
        await send(crashKey, marker(2, "stream"));
        await waitProvider("ready:2:stream");
        await send(crashKey, CRASH_QUEUED, "followup");
        await waitQueued(crashKey, [CRASH_QUEUED]);
        await instance.crashGateway();
        await client.stopAndWait();
        client = undefined;
        provider.restart();
        model.config.models[0].contextWindow = 128_000;
        await instance.state.writeConfig({
          ...config,
          ...restartResumeConfig(model, sharedStore),
        });
        await instance.startGateway();
        client = await connectRestartClient(instance, {}, signal);
        await waitProvider("resume:2:stream");
        provider.release(2);
        await waitFinal(crashKey, "RESUMED_2_stream");
        await send(crashKey, AFTER_CRASH);
        await waitFinal(crashKey, `HANDLED_${CRASH_QUEUED}`);
        await waitFinal(crashKey, `HANDLED_${AFTER_CRASH}`);
        const crashInputs = provider.calls
          .filter((call) => call.cycle === 2 && call.name === "stream")
          .map((call) => call.current);
        const crashQueuedIndex = crashInputs.findIndex((input) => input.includes(CRASH_QUEUED));
        expect(crashQueuedIndex).toBeGreaterThanOrEqual(0);
        expect(crashInputs.findIndex((input) => input.includes(AFTER_CRASH))).toBeGreaterThan(
          crashQueuedIndex,
        );
        expect(provider.calls.filter((call) => call.cycle === 2 && call.resumeInput)).toHaveLength(
          1,
        );
        const crashHistory = await history(crashKey);
        expect(
          crashHistory.messages.filter(
            (message) =>
              isRecord(message) &&
              message.role === "user" &&
              JSON.stringify(message.content).includes(marker(2, "stream")),
          ),
        ).toHaveLength(1);
        expect(JSON.stringify(crashHistory.messages)).not.toContain("run-failed-before-reply");
        expectCleanHistory(crashHistory.messages);
        provider.prepare();
        await send(crashKey, `${marker(2, "stream")} GRACEFUL_AFTER_CRASH`);
        await waitProvider("ready:graceful-after-crash");
        await send(crashKey, queued(2, 1), "followup");
        provider.restart();
        const child = instance.child;
        assert(child?.pid, "Owned Gateway process unavailable after crash");
        const closed = once(child, "close");
        const started = Date.now();
        expect(child.kill("SIGTERM")).toBe(true);
        expect(await race(closed), instance.logs()).toEqual([0, null]);
        expect(Date.now() - started).toBeLessThan(10_000);
        expect(
          readRestartSession(instance.state.agentDir(), key(1, "compact"), sharedStore)
            ?.compactionCount,
        ).toBeGreaterThan(0);
        await client.stopAndWait();
        client = undefined;
        await instance.startGateway();
        client = await connectRestartClient(instance, {}, signal);
        await waitProvider("resume:2:stream");
        provider.release(2);
        await waitFinal(crashKey, `HANDLED_${queued(2, 1)}`);
        expect(provider.calls.filter((call) => call.cycle === 2 && call.resumeInput)).toHaveLength(
          2,
        );
        expect(
          provider.calls.filter(
            (call) => call.cycle === 2 && !call.resumeInput && call.current.includes(CRASH_QUEUED),
          ),
        ).toHaveLength(1);
      },
      () => client?.stopAndWait(),
      provider.releaseFinalizer,
      () => instance.cleanup(),
      provider.close,
    );
  },
);

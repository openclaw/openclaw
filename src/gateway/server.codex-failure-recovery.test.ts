import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import { createRequire, syncBuiltinESMExports } from "node:module";
import path from "node:path";
import nodeProcess from "node:process";
import { Worker } from "node:worker_threads";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { assert, expect, it, onTestFinished, vi } from "vitest";
import * as gatewayFixture from "../../test/helpers/gateway-integration-fixtures.js";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { createDeferred, withinTest, withTestTimeout } from "../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { model as createModel } from "../agents/model-catalog-fixtures.test-support.js";
import { loadBundledPluginFacade } from "../test-utils/bundled-plugin-public-surface.js";
import { captureEnv } from "../test-utils/env.js";

const requireHost = createRequire(import.meta.url);
requireHost("../agents/prepared-model-runtime.ts");
requireHost("./server-start.ts");
// Load the native host's lazy RPC and reply modules before the first timed recovery run.
requireHost("./server-methods/chat-send-external-entry.ts");
requireHost("./server-methods/agent.ts");
const { prewarmConfigDrivenReplyRuntime } = requireHost(
  "../auto-reply/reply/get-reply-from-config.runtime.ts",
) as typeof import("../auto-reply/reply/get-reply-from-config.runtime.js");
await prewarmConfigDrivenReplyRuntime();
const { createPluginStateKeyedStore } = requireHost(
  "../plugin-state/plugin-state-store.ts",
) as typeof import("../plugin-state/plugin-state-store.js");
const { buildCodexHarnessAppServerArgs } = requireHost(
  "./gateway-codex-harness.live-helpers.ts",
) as typeof import("./gateway-codex-harness.live-helpers.js");
const { connectGatewayClient, disconnectGatewayClient } = requireHost(
  "./test-helpers.e2e.ts",
) as typeof import("./test-helpers.e2e.js");

const { startGatewayServer } = requireHost("./server.ts") as typeof import("./server.js");
const { startClaimedGateway } = requireHost(
  "./test-helpers.listener.ts",
) as typeof import("./test-helpers.listener.js");
const { acquireTestPortBlock } = requireHost(
  "../test-utils/port-claims.ts",
) as typeof import("../test-utils/port-claims.js");
const { clearRuntimeConfigSnapshot } = requireHost(
  "../config/config.ts",
) as typeof import("../config/config.js");
const { clearSessionStoreCacheForTest } = requireHost(
  "../config/sessions/store-writer-state.ts",
) as typeof import("../config/sessions/store-writer-state.js");
const { GATEWAY_STARTUP_MUTATED_ENV_KEYS } = requireHost(
  "./test-helpers.env.ts",
) as typeof import("./test-helpers.env.js");
const { getRpcSource } = requireHost(
  "../sessions/session-controller.rpc-sources.ts",
) as typeof import("../sessions/session-controller.rpc-sources.js");
const { captureSessionControllerSourceSettlement, sessionControllerMailboxes } = requireHost(
  "../sessions/session-controller.mailbox.ts",
) as typeof import("../sessions/session-controller.mailbox.js");
const { onGatewayWorkMetricsChanged } = requireHost(
  "../infra/gateway-work-metrics-events.ts",
) as typeof import("../infra/gateway-work-metrics-events.js");

async function startNativeGatewayWithClient(
  params: Pick<
    Parameters<typeof import("./test-helpers.e2e.js").startGatewayWithClient>[0],
    "cfg" | "configPath" | "token" | "onEvent"
  >,
) {
  const startupEnv = captureEnv([...GATEWAY_STARTUP_MUTATED_ENV_KEYS, "OPENCLAW_CONFIG_PATH"]);
  let server: Awaited<ReturnType<typeof startGatewayServer>> | undefined;
  const close = async () => {
    await server?.close();
    startupEnv.restore();
  };
  try {
    await fs.writeFile(params.configPath, `${JSON.stringify(params.cfg, null, 2)}\n`);
    process.env.OPENCLAW_CONFIG_PATH = params.configPath;
    clearRuntimeConfigSnapshot();
    clearSessionStoreCacheForTest();
    const claim = await acquireTestPortBlock({ offsets: [0, 1, 2, 3, 4] });
    server = await startClaimedGateway(claim, () =>
      startGatewayServer(claim.port, {
        bind: "loopback",
        auth: { mode: "token", token: params.token },
        controlUiEnabled: false,
      }),
    );
    const client = await connectGatewayClient({
      url: `ws://127.0.0.1:${claim.port}`,
      token: params.token,
      onEvent: params.onEvent,
    });
    return { client, server: { close } };
  } catch (error) {
    await close();
    throw error;
  }
}

type ProviderRequest = { body: string; threadId: string | string[] | undefined };
type ReadyThread = { threadId: string; clientId: string; action: string };
type NativeProcess = EventEmitter &
  Pick<ChildProcess, "stdin" | "stdout" | "pid" | "exitCode" | "signalCode" | "kill">;

function originalMethod<T, K extends keyof T>(owner: T, key: K): T[K] {
  const prop: TypedPropertyDescriptor<T[K]> = Object.getOwnPropertyDescriptor(owner, key) ?? {};
  assert(typeof prop.value === "function");
  return prop.value;
}

const CODEX_UNLOAD_CONFIRMATION_MS = 10_000;
const SHUTDOWN_FAILURE_DETAIL =
  "The previous conversation process did not confirm shutdown; the conversation was preserved. Wait a moment, then try again in this conversation.";

const cases: Array<{
  name: string;
  healthy?: boolean;
  activeSibling?: boolean;
  idleSibling?: "incognito" | "persistent";
  shutdown?: "delayed" | "cancelled" | "unconfirmed" | "reset";
}> = [
  {
    name: "recovers on the same client while an active sibling continues",
    activeSibling: true,
  },
  { name: "reloads a healthy thread", healthy: true },
  { name: "preserves an idle Incognito sibling", idleSibling: "incognito" },
  { name: "preserves an idle persistent sibling", idleSibling: "persistent" },
  { name: "waits for physical exit before recovery", shutdown: "delayed" },
  { name: "cancels during physical exit without reacquisition", shutdown: "cancelled" },
  { name: "isolates native reset cleanup from other sessions", shutdown: "reset" },
  {
    name: "recovers after an unconfirmed native shutdown",
    shutdown: "unconfirmed",
  },
];

it.for(cases)(
  "chat.send $name",
  { timeout: 180_000 },
  async ({ healthy, activeSibling, idleSibling, shutdown }, { signal }) => {
    const failFirst = !healthy;
    const dirs = useAutoCleanupTempDirTracker(onTestFinished);
    const root = await fs.realpath(dirs.make("gateway-native-recovery-"));
    const workspace = path.join(root, "workspace");
    const state = path.join(root, "state");
    const plugin = path.join(root, "instruction-plugin");
    await Promise.all([workspace, state, plugin].map((dir) => fs.mkdir(dir, { recursive: true })));
    const instruction = path.join(root, "instructions.txt");
    await fs.writeFile(instruction, "INITIAL_POLICY");
    await fs.writeFile(
      path.join(plugin, "openclaw.plugin.json"),
      JSON.stringify({
        id: "recovery-instructions",
        activation: { onStartup: true },
        configSchema: { type: "object", properties: {}, additionalProperties: false },
      }),
    );
    await fs.writeFile(
      path.join(plugin, "index.js"),
      `const fs = require("node:fs");
module.exports = {
  id: "recovery-instructions",
  register(api) {
    api.on("before_prompt_build", () => ({
      systemPrompt: fs.readFileSync(${JSON.stringify(instruction)}, "utf8"),
    }));
  },
};`,
    );

    const nativeProcesses = new Map<NativeProcess, { output: string }>();
    if (shutdown) {
      const workerInputs = new Set<Worker["stdin"]>();
      const onWorker = (worker: Worker) => workerInputs.add(worker.stdin);
      nodeProcess.on("worker", onWorker);
      const emit = originalMethod(EventEmitter.prototype, "emit");
      const observe = vi.spyOn(EventEmitter.prototype, "emit").mockImplementation(function (
        this: EventEmitter,
        event,
        ...args
      ) {
        const child = this as NativeProcess;
        if (event === "spawn" && child.stdin && workerInputs.has(child.stdin)) {
          const captured = { output: "" };
          nativeProcesses.set(child, captured);
          child.stdout?.on("data", (chunk: Buffer) => {
            captured.output += chunk.toString();
          });
        }
        return emit.call(this, event, ...args);
      });
      const postMessage = originalMethod(Worker.prototype, "postMessage");
      const launch = vi.spyOn(Worker.prototype, "postMessage").mockImplementation(function (
        this: Worker,
        message,
        transferList,
      ) {
        if (isRecord(message) && message.type === "launch" && Array.isArray(message.args)) {
          message.args = message.args.map((arg: unknown) =>
            arg === "thread_unload_delay_secs=0" ? "thread_unload_delay_secs=1800" : arg,
          );
        }
        postMessage.call(this, message, transferList);
      });
      onTestFinished(() => {
        nodeProcess.off("worker", onWorker);
        observe.mockRestore();
        launch.mockRestore();
      });
    }
    const requests: ProviderRequest[] = [];
    const idleSiblingRequests: ProviderRequest[] = [];
    const primaryRequests: ProviderRequest[] = [];
    const recoveryControls: string[] = [];
    const wakeCompleted = createDeferred<string>();
    let mainWakeArmed = false;
    const finalRuns = new Set<string>();
    const firstPrimaryReceived = createDeferred();
    const siblingReceived = createDeferred<ProviderRequest>();
    const releaseSibling = createDeferred();
    const server = http.createServer((req, res) => {
      if (req.method !== "POST" || req.url !== "/v1/responses") {
        res.writeHead(req.method === "GET" && req.url === "/v1/responses" ? 426 : 404).end();
        return;
      }
      void gatewayFixture.readRequestText(req).then((body) => {
        const request = { body, threadId: req.headers["thread-id"] };
        const reply = (text: string, id: string) =>
          writeOpenAiResponsesText(res, { text, messageId: id, responseId: `${id}-response` });
        requests.push(request);
        for (const marker of [
          "RECOVERY_RESET_SUCCESSOR",
          "RECOVERY_WAKE_CONTROL",
          "RECOVERY_MAIN_SEED",
          "RECOVERY_SIBLING_CONTROL",
        ]) {
          if (body.includes(marker)) {
            recoveryControls.push(marker);
            reply(`${marker}_OK`, `recovery-control-${recoveryControls.length}`);
            return;
          }
        }
        if (body.includes("IDLE_SIBLING_CONTEXT")) {
          idleSiblingRequests.push(request);
          reply("IDLE_SIBLING_REPLY", `idle-${idleSiblingRequests.length}`);
          return;
        }
        if (body.includes("SIBLING_HELD")) {
          siblingReceived.resolve(request);
          void releaseSibling.promise.then(() => reply("SIBLING_COMPLETE", "sibling-message"));
          return;
        }
        primaryRequests.push(request);
        firstPrimaryReceived.resolve();
        if (failFirst && primaryRequests.length === 1) {
          res.writeHead(400, { "content-type": "application/json" }).end(
            JSON.stringify({
              error: {
                message: "controlled settled failure",
                type: "invalid_request_error",
                code: "invalid_request",
              },
            }),
          );
          return;
        }
        reply(
          primaryRequests.length === 1 ? "INITIAL_REPLY" : "HISTORY_ALPHA NEW_POLICY_BETA",
          `primary-message-${primaryRequests.length}`,
        );
      });
    });
    onTestFinished(async () => {
      releaseSibling.resolve();
      await gatewayFixture.closeHttpServer(server);
    });
    const baseUrl = `${await gatewayFixture.listenLoopback(server)}/v1`;
    const values = {
      HOME: root,
      USERPROFILE: root,
      CODEX_HOME: path.join(root, ".codex"),
      OPENCLAW_STATE_DIR: state,
      OPENCLAW_CONFIG_PATH: path.join(state, "openclaw.json"),
      OPENCLAW_GATEWAY_TOKEN: "synthetic-recovery-token",
      OPENCLAW_TEST_MINIMAL_GATEWAY: "0",
      OPENCLAW_AGENT_RUNTIME: "codex",
      // The exit gate intercepts the stdio Worker, not the Linux detached spawn broker.
      // Use the hosted Gateway transport only for cases that hold physical exit.
      ...(shutdown ? { OPENCLAW_GATEWAY_HOST_LIFELINE: "stdin" } : {}),
      OPENCLAW_SKIP_CHANNELS: "1",
      OPENCLAW_SKIP_GMAIL_WATCHER: "1",
      OPENCLAW_SKIP_CRON: "1",
      OPENCLAW_SKIP_CANVAS_HOST: "1",
      OPENCLAW_SKIP_BROWSER_CONTROL_SERVER: "1",
      OPENCLAW_SKIP_PROVIDERS: "0",
      OPENCLAW_DISABLE_BUNDLED_PLUGINS: "0",
      OPENCLAW_BUNDLED_PLUGINS_DIR: path.join(process.cwd(), "dist/extensions"),
      OPENCLAW_DEV_SOURCE_ROOT: process.cwd(),
      OPENCLAW_TEST_TRUST_BUNDLED_PLUGINS_DIR: "1",
      HTTP_PROXY: "http://127.0.0.1:9",
      HTTPS_PROXY: "http://127.0.0.1:9",
      ALL_PROXY: "http://127.0.0.1:9",
      NO_PROXY: "127.0.0.1,localhost,::1",
    };
    const env = captureEnv(Object.keys(values));
    Object.assign(process.env, values);
    onTestFinished(() => env.restore());
    const model = "gpt-5.5";
    const cfg = {
      gateway: {
        mode: "local",
        auth: { mode: "token", token: values.OPENCLAW_GATEWAY_TOKEN },
        controlUi: { enabled: false },
      },
      agents: {
        defaults: {
          workspace,
          skipBootstrap: true,
          utilityModel: "",
          model: { primary: `openai/${model}` },
          models: { [`openai/${model}`]: { agentRuntime: { id: "codex" } } },
          maxConcurrent: 2,
          timeoutSeconds: 60,
        },
      },
      models: {
        mode: "replace",
        providers: {
          openai: {
            baseUrl: "https://api.openai.com/v1",
            apiKey: "synthetic-local-only",
            api: "openai-responses",
            models: [createModel(model, "Synthetic model", { contextWindow: 128000 })],
          },
        },
      },
      plugins: {
        slots: { memory: "none" },
        allow: ["codex", "openai", "recovery-instructions"],
        load: { paths: [plugin] },
        entries: {
          codex: {
            enabled: true,
            config: {
              sessionCatalog: { enabled: false },
              appServer: {
                args: buildCodexHarnessAppServerArgs([
                  `openai_base_url="${baseUrl}"`,
                  "analytics.enabled=false",
                  "feedback.enabled=false",
                  "features.shell_snapshot=false",
                ]),
              },
            },
          },
          openai: { enabled: true },
          "recovery-instructions": {
            enabled: true,
            hooks: { allowPromptModification: true, allowConversationAccess: true },
          },
        },
      },
    };
    const readyThreads = new Map<string, ReadyThread>();
    const lifecycleErrors = new Map<string, string[]>();
    const chatFailures = new Map<string, string>();
    const abortedRuns = new Set<string>();
    const gateway = await startNativeGatewayWithClient({
      cfg,
      configPath: values.OPENCLAW_CONFIG_PATH,
      token: values.OPENCLAW_GATEWAY_TOKEN,
      onEvent: ({ event, payload }) => {
        if (!isRecord(payload) || typeof payload.runId !== "string") {
          return;
        }
        const { runId, stream, data } = payload;
        if (event === "chat" && payload.state === "final") {
          finalRuns.add(runId);
          if (mainWakeArmed && payload.sessionKey === "agent:main:main") {
            wakeCompleted.resolve(runId);
          }
        }
        if (event === "chat" && payload.state === "aborted") {
          abortedRuns.add(runId);
        }
        if (
          event === "chat" &&
          payload.state === "error" &&
          typeof payload.errorMessage === "string"
        ) {
          chatFailures.set(runId, payload.errorMessage);
        }
        if (event !== "agent" || !isRecord(data)) {
          return;
        }
        if (stream === "lifecycle" && data.phase === "error" && typeof data.error === "string") {
          lifecycleErrors.set(runId, [...(lifecycleErrors.get(runId) ?? []), data.error]);
        }
        if (stream !== "codex_app_server.lifecycle" || data.phase !== "thread_ready") {
          return;
        }
        const { threadId, clientId, action } = data;
        if (
          typeof threadId === "string" &&
          typeof clientId === "string" &&
          typeof action === "string"
        ) {
          readyThreads.set(runId, { threadId, clientId, action });
        }
      },
    });
    onTestFinished(async () => {
      releaseSibling.resolve();
      await disconnectGatewayClient(gateway.client);
      await gateway.server.close();
    });
    const runPrefix = randomUUID();
    const sessionKey = `agent:main:recovery-proof-${runPrefix}`;
    let siblingSessionKey = `agent:main:recovery-sibling-${runPrefix}`;
    const start = (
      message: string,
      idempotencyKey: string,
      targetSession = sessionKey,
      queueMode?: "followup",
    ) =>
      gateway.client.request<{ runId: string }>("chat.send", {
        sessionKey: targetSession,
        message,
        idempotencyKey: `${runPrefix}-${idempotencyKey}`,
        deliver: false,
        queueMode,
      });
    const wait = (runId: string) =>
      gateway.client.request<{ status: string; error?: string }>(
        "agent.wait",
        { runId, timeoutMs: 65_000 },
        { timeoutMs: 70_000 },
      );
    const ready = (runId: string) =>
      vi.waitFor(() => {
        const thread = readyThreads.get(runId);
        assert(thread, "chat.send must publish its ready native thread and client");
        return thread;
      });
    const assertHistoryAnswer = async (key: string, answer: string) => {
      const history = await gateway.client.request<{ messages: unknown[] }>("chat.history", {
        sessionKey: key,
        limit: 100,
      });
      const matches = history.messages.filter(
        (message) =>
          isRecord(message) &&
          message.role === "assistant" &&
          Array.isArray(message.content) &&
          message.content.some(
            (block) => isRecord(block) && block.type === "text" && block.text === answer,
          ),
      );
      expect(matches).toHaveLength(1);
    };
    let idleThread: ReadyThread | undefined;
    if (idleSibling) {
      if (idleSibling === "incognito") {
        const created = await gateway.client.request<{ key: string }>("sessions.create", {
          agentId: "main",
          incognito: true,
        });
        siblingSessionKey = created.key;
      }
      const idle = await start("Remember IDLE_SIBLING_CONTEXT.", "idle-first", siblingSessionKey);
      expect(await wait(idle.runId)).toMatchObject({ status: "ok" });
      idleThread = await ready(idle.runId);
    }
    const first = await start("Remember HISTORY_ALPHA.", "first");
    // Start the settlement budget after cold native startup reaches the controlled provider.
    await withinTest(firstPrimaryReceived.promise, signal);
    const settled = await wait(first.runId);
    expect(settled).toMatchObject({ status: failFirst ? "error" : "ok" });
    if (failFirst) {
      expect(settled.error).toBe("LLM request rejected: controlled settled failure");
    }
    const previous = await ready(first.runId);
    expect(previous.action).toBe("started");
    if (idleThread) {
      expect(previous.clientId).toBe(idleThread.clientId);
    }
    expect(primaryRequests).toHaveLength(1);
    expect(primaryRequests[0]).toMatchObject({
      body: expect.stringContaining("INITIAL_POLICY"),
      threadId: previous.threadId,
    });

    const assertOriginalBinding = async () => {
      const history = await gateway.client.request<{ sessionId: string }>("chat.history", {
        sessionKey,
        limit: 20,
      });
      const bindings = createPluginStateKeyedStore<unknown>("codex", {
        namespace: "app-server-thread-bindings",
        maxEntries: 50_000,
        overflowPolicy: "reject-new",
      });
      expect(await bindings.entries()).toContainEqual(
        expect.objectContaining({
          value: expect.objectContaining({
            sessionId: history.sessionId,
            state: "active",
            binding: expect.objectContaining({ threadId: previous.threadId }),
          }),
        }),
      );
    };
    const continueIdleSibling = async (expectedClientId: string) => {
      assert(idleThread);
      await fs.writeFile(instruction, "INITIAL_POLICY");
      const continued = await start("Continue the saved context.", "idle-next", siblingSessionKey);
      expect(await wait(continued.runId)).toMatchObject({ status: "ok" });
      expect(await ready(continued.runId)).toMatchObject({
        threadId: idleThread.threadId,
        clientId: expectedClientId,
      });
      expect(idleSiblingRequests).toHaveLength(2);
      expect(idleSiblingRequests[1]).toMatchObject({
        threadId: idleThread.threadId,
        body: expect.stringContaining("IDLE_SIBLING_CONTEXT"),
      });
      expect(idleSiblingRequests[1]?.body).toContain("INITIAL_POLICY");
      expect(idleSiblingRequests[1]?.body).not.toContain("NEW_POLICY_BETA");
    };
    let siblingRunId: string | undefined;
    if (activeSibling) {
      const sibling = await start("SIBLING_HELD", "sibling", siblingSessionKey);
      siblingRunId = sibling.runId;
      const received = await withTestTimeout(
        siblingReceived.promise,
        30_000,
        "active sibling did not reach the controlled provider",
      );
      const siblingThread = await ready(sibling.runId);
      expect(siblingThread.clientId).toBe(previous.clientId);
      expect(siblingThread.threadId).not.toBe(previous.threadId);
      expect(received.threadId).toBe(siblingThread.threadId);
    }

    await fs.writeFile(instruction, "NEW_POLICY_BETA");
    const exitGate = shutdown
      ? holdNativeExit(
          nativeProcesses,
          previous.threadId,
          shutdown === "unconfirmed",
          shutdown !== "reset",
        )
      : undefined;
    if (exitGate) {
      onTestFinished(exitGate.release);
    }
    if (shutdown === "reset") {
      assert(exitGate);
      const firstSource = getRpcSource(first.runId);
      if (firstSource) {
        await withinTest(captureSessionControllerSourceSettlement(firstSource.input), signal);
      }
      const api = await loadBundledPluginFacade<{
        loadCodexResetIsolationTestFixture: () => Promise<{
          retireRecordedCodexClientForResetTest: (clientId: string) => void;
        }>;
      }>({
        pluginId: "codex",
        artifactBasename: "test-api.js",
      });
      const native = await api.loadCodexResetIsolationTestFixture();
      const priorHistory = await gateway.client.request<{ sessionId: string }>("chat.history", {
        sessionKey,
        limit: 1,
      });
      const bindings = createPluginStateKeyedStore<unknown>("codex", {
        namespace: "app-server-thread-bindings",
        maxEntries: 50_000,
        overflowPolicy: "reject-new",
      });
      let resetSourceSettled = false;
      try {
        native.retireRecordedCodexClientForResetTest(previous.clientId);
        expect(exitGate.child).toMatchObject({ exitCode: null, signalCode: null });
        const resetting = await start("/new", "native-reset");
        const resetSource = getRpcSource(resetting.runId);
        assert(resetSource, "reset must retain its source until native cleanup settles");
        const resetSettlement = captureSessionControllerSourceSettlement(resetSource.input).then(
          () => {
            resetSourceSettled = true;
          },
        );
        void resetSettlement.catch(() => {});
        await vi.waitFor(
          async () => {
            const rows = await bindings.entries();
            expect(
              rows.some(
                ({ value }) =>
                  isRecord(value) &&
                  value.sessionId === priorHistory.sessionId &&
                  value.state === "cleared",
              ),
            ).toBe(true);
          },
          { timeout: 10_000 },
        );
        const queuedDuringReset = start(
          "RECOVERY_RESET_SUCCESSOR",
          "reset-successor",
          sessionKey,
          "followup",
        );
        void queuedDuringReset.catch(() => {});
        const independent = await start(
          "RECOVERY_SIBLING_CONTROL",
          "during-reset-sibling",
          siblingSessionKey,
        );
        expect(await wait(independent.runId)).toMatchObject({ status: "ok" });
        expect((await ready(independent.runId)).clientId).not.toBe(previous.clientId);
        await vi.waitFor(() => expect(finalRuns.has(independent.runId)).toBe(true));
        await assertHistoryAnswer(siblingSessionKey, "RECOVERY_SIBLING_CONTROL_OK");
        const mainSeed = await start("RECOVERY_MAIN_SEED", "during-reset-main", "agent:main:main");
        expect(await wait(mainSeed.runId)).toMatchObject({ status: "ok" });
        expect((await ready(mainSeed.runId)).clientId).not.toBe(previous.clientId);
        await vi.waitFor(() => expect(finalRuns.has(mainSeed.runId)).toBe(true));
        mainWakeArmed = true;
        expect(
          await gateway.client.request("wake", {
            mode: "now",
            agentId: "main",
            sessionKey: "agent:main:main",
            text: "RECOVERY_WAKE_CONTROL",
          }),
        ).toMatchObject({ ok: true });
        const wakeRunId = await withinTest(wakeCompleted.promise, signal);
        expect((await ready(wakeRunId)).clientId).not.toBe(previous.clientId);
        await assertHistoryAnswer("agent:main:main", "RECOVERY_WAKE_CONTROL_OK");
        expect(resetSourceSettled).toBe(false);
        expect(nodeProcess.kill(exitGate.pid, 0)).toBe(true);
        expect(recoveryControls).not.toContain("RECOVERY_RESET_SUCCESSOR");
        console.info(
          "[native-reset gateway before exit]",
          JSON.stringify({ resetSourceSettled, controls: recoveryControls }),
        );
        exitGate.release();
        await withinTest(exitGate.exited, signal);
        expect(await wait(resetting.runId)).toMatchObject({ status: "ok" });
        await withinTest(resetSettlement, signal);
        expect(resetSource.input.phase).toBe("consumed");
        expect(resetSource.input.mailbox.entries).not.toContain(resetSource.input);
        const cancelled = await queuedDuringReset;
        expect(await wait(cancelled.runId)).toMatchObject({ status: "error", error: "aborted" });
        const admitted = await start("RECOVERY_RESET_SUCCESSOR", "after-reset-current");
        expect(await wait(admitted.runId)).toMatchObject({ status: "ok" });
        expect((await ready(admitted.runId)).clientId).not.toBe(previous.clientId);
        await vi.waitFor(() => expect(finalRuns.has(admitted.runId)).toBe(true));
        await assertHistoryAnswer(sessionKey, "RECOVERY_RESET_SUCCESSOR_OK");
        expect(resetSourceSettled).toBe(true);
        expect(recoveryControls).toEqual([
          "RECOVERY_SIBLING_CONTROL",
          "RECOVERY_MAIN_SEED",
          "RECOVERY_WAKE_CONTROL",
          "RECOVERY_RESET_SUCCESSOR",
        ]);
        return;
      } finally {
        exitGate.release();
      }
    }
    const beforeRecoveryProcesses = nativeProcesses.size;
    const failedReplyStartedAt = performance.now();
    const outcomeTimings: Array<{ stage: string; elapsedMs: number }> = [];
    const continued = await start("Continue with changed instructions.", "second");
    const source =
      shutdown === "cancelled" || shutdown === "unconfirmed"
        ? getRpcSource(continued.runId)
        : undefined;
    let sourceSettled = false;
    const sourceSettlement = source
      ? captureSessionControllerSourceSettlement(source.input).then(() => {
          sourceSettled = true;
        })
      : undefined;
    void sourceSettlement?.catch(() => {});
    const assertHealthyProgress = async (
      expectedClientId: string,
      targetSession = siblingSessionKey,
    ) => {
      const siblingStartedAt = performance.now();
      const sibling = await start("RECOVERY_SIBLING_CONTROL", "healthy-control", targetSession);
      expect(await wait(sibling.runId)).toMatchObject({ status: "ok" });
      expect((await ready(sibling.runId)).clientId).toBe(expectedClientId);
      await vi.waitFor(() => expect(finalRuns.has(sibling.runId)).toBe(true));
      await assertHistoryAnswer(targetSession, "RECOVERY_SIBLING_CONTROL_OK");
      outcomeTimings.push({
        stage: "sibling-delivered-and-stored",
        elapsedMs: performance.now() - siblingStartedAt,
      });
      const mainSeed = await start("RECOVERY_MAIN_SEED", "main-seed", "agent:main:main");
      expect(await wait(mainSeed.runId)).toMatchObject({ status: "ok" });
      expect((await ready(mainSeed.runId)).clientId).toBe(expectedClientId);
      await vi.waitFor(() => expect(finalRuns.has(mainSeed.runId)).toBe(true));
      mainWakeArmed = true;
      const wakeStartedAt = performance.now();
      const wake = await gateway.client.request("wake", {
        mode: "now",
        agentId: "main",
        sessionKey: "agent:main:main",
        text: "RECOVERY_WAKE_CONTROL",
      });
      expect(wake, JSON.stringify(wake)).toMatchObject({ ok: true });
      const wakeRunId = await withinTest(wakeCompleted.promise, signal);
      expect((await ready(wakeRunId)).clientId).toBe(expectedClientId);
      await assertHistoryAnswer("agent:main:main", "RECOVERY_WAKE_CONTROL_OK");
      outcomeTimings.push({
        stage: "main-wake-delivered-and-stored",
        elapsedMs: performance.now() - wakeStartedAt,
      });
      expect(recoveryControls).toEqual([
        "RECOVERY_SIBLING_CONTROL",
        "RECOVERY_MAIN_SEED",
        "RECOVERY_WAKE_CONTROL",
      ]);
    };
    let heldPeer: { runId: string; thread: ReadyThread; startedAt: number } | undefined;
    let expectedProcessesBeforeRelease = beforeRecoveryProcesses;
    let abortRequest: ReturnType<typeof gateway.client.request> | undefined;
    if (exitGate) {
      await withTestTimeout(
        exitGate.waiting,
        CODEX_UNLOAD_CONFIRMATION_MS + 10_000,
        "startup did not wait for physical exit",
      );
      expect(exitGate.child).toMatchObject({ exitCode: null, signalCode: null });
      expect(nativeProcesses.size).toBe(beforeRecoveryProcesses);
      expect(primaryRequests).toHaveLength(1);
      await assertOriginalBinding();
      if (shutdown === "unconfirmed") {
        const peerStartedAt = performance.now();
        const peer = await start("SIBLING_HELD", "during-unconfirmed", siblingSessionKey);
        await withinTest(siblingReceived.promise, signal);
        const thread = await ready(peer.runId);
        expect(thread.clientId).not.toBe(previous.clientId);
        expect(chatFailures.has(continued.runId)).toBe(false);
        exitGate.allowExitTimeout();
        heldPeer = { runId: peer.runId, thread, startedAt: peerStartedAt };
        expectedProcessesBeforeRelease = nativeProcesses.size;
        expect(expectedProcessesBeforeRelease).toBe(beforeRecoveryProcesses + 1);
      }
      if (shutdown === "cancelled") {
        abortRequest = gateway.client.request("chat.abort", { sessionKey, runId: continued.runId });
        void abortRequest.catch(() => {});
        await vi.waitFor(() => expect(abortedRuns.has(continued.runId)).toBe(true));
        expect(exitGate.child).toMatchObject({ exitCode: null, signalCode: null });
        expect(nodeProcess.kill(exitGate.pid, 0)).toBe(true);
        assert(source && sourceSettlement, "canceled startup must retain its RPC source");
        expect(sourceSettled).toBe(false);
      } else if (shutdown === "unconfirmed") {
        expect(await wait(continued.runId)).toMatchObject({
          status: "error",
          error: SHUTDOWN_FAILURE_DETAIL,
        });
        outcomeTimings.push({
          stage: "failed-reply",
          elapsedMs: performance.now() - failedReplyStartedAt,
        });
        await vi.waitFor(() =>
          expect(chatFailures.get(continued.runId)).toBe(SHUTDOWN_FAILURE_DETAIL),
        );
        expect(lifecycleErrors.get(continued.runId)).toEqual(
          expect.arrayContaining([expect.stringContaining(SHUTDOWN_FAILURE_DETAIL)]),
        );
        const failedHistory = await gateway.client.request<{ messages: unknown[] }>(
          "chat.history",
          {
            sessionKey,
            limit: 100,
          },
        );
        const failureNotices = failedHistory.messages.filter(
          (message) =>
            isRecord(message) &&
            isRecord(message.openclawRunError) &&
            message.openclawRunError.runId === continued.runId,
        );
        expect(failureNotices).toMatchObject([
          {
            openclawRunError: {
              runId: continued.runId,
              summary: SHUTDOWN_FAILURE_DETAIL,
              summaryAsTitle: true,
              presentation: { title: SHUTDOWN_FAILURE_DETAIL },
            },
          },
        ]);
        assert(heldPeer, "healthy peer must be active before the failed handoff settles");
        expect(finalRuns.has(heldPeer.runId)).toBe(false);
        expect(nodeProcess.kill(exitGate.pid, 0)).toBe(true);
        await assertHealthyProgress(
          heldPeer.thread.clientId,
          `agent:main:recovery-independent-${runPrefix}`,
        );
        expect(finalRuns.has(heldPeer.runId)).toBe(false);
        const peerRunId = heldPeer.runId;
        releaseSibling.resolve();
        expect(await wait(peerRunId)).toMatchObject({ status: "ok" });
        await vi.waitFor(() => expect(finalRuns.has(peerRunId)).toBe(true));
        await assertHistoryAnswer(siblingSessionKey, "SIBLING_COMPLETE");
        outcomeTimings.push({
          stage: "active-peer-delivered-and-stored-before-old-exit",
          elapsedMs: performance.now() - heldPeer.startedAt,
        });
        expect(nodeProcess.kill(exitGate.pid, 0)).toBe(true);
        expect(primaryRequests).toHaveLength(1);
        expect(readyThreads.has(continued.runId)).toBe(false);
      }
      exitGate.release();
      await withTestTimeout(exitGate.exited, 10_000, "old native process did not exit");
      if (abortRequest) {
        expect(await abortRequest).toEqual({
          ok: true,
          aborted: true,
          runIds: [continued.runId],
        });
      }
      if (shutdown !== "delayed") {
        await wait(continued.runId);
        expect(nativeProcesses.size).toBe(expectedProcessesBeforeRelease);
        expect(readyThreads.has(continued.runId)).toBe(false);
        expect(primaryRequests).toHaveLength(1);
        await assertOriginalBinding();
        if (shutdown === "cancelled" || shutdown === "unconfirmed") {
          assert(source && sourceSettlement, "failed startup source must be observable");
          await withinTest(sourceSettlement, signal);
          expect(source.input.phase).toBe("consumed");
          expect(source.input.mailbox.entries).not.toContain(source.input);
          const sourceReservations = new Map<string, string | undefined>();
          const stopObservingReservations = onGatewayWorkMetricsChanged(() => {
            for (const mailbox of sessionControllerMailboxes()) {
              if (mailbox.key !== sessionKey) {
                continue;
              }
              for (const input of mailbox.entries) {
                sourceReservations.set(input.instance.id, input.protocolRunId);
              }
            }
          });
          onTestFinished(stopObservingReservations);
          const successorStartedAt = performance.now();
          const successor = await start("Continue after the failed startup.", "after-shutdown");
          const successorSource = getRpcSource(successor.runId);
          assert(successorSource, "successor source must be observable");
          const successorSettlement = captureSessionControllerSourceSettlement(
            successorSource.input,
          );
          void successorSettlement.catch(() => {});
          expect(await wait(successor.runId)).toMatchObject({ status: "ok" });
          await vi.waitFor(() => expect(finalRuns.has(successor.runId)).toBe(true));
          const resumed = await ready(successor.runId);
          expect(resumed).toMatchObject({ threadId: previous.threadId, action: "resumed" });
          expect(resumed.clientId).not.toBe(previous.clientId);
          if (heldPeer) {
            expect(resumed.clientId).toBe(heldPeer.thread.clientId);
          }
          expect(primaryRequests).toHaveLength(2);
          expect(primaryRequests[1]?.body).toContain("HISTORY_ALPHA");
          expect(primaryRequests[1]?.body).toContain("NEW_POLICY_BETA");
          await assertHistoryAnswer(sessionKey, "HISTORY_ALPHA NEW_POLICY_BETA");
          outcomeTimings.push({
            stage: "successor-delivered-and-stored",
            elapsedMs: performance.now() - successorStartedAt,
          });
          if (shutdown === "cancelled") {
            await assertHealthyProgress(resumed.clientId);
          }
          expect(finalRuns.has(continued.runId)).toBe(false);
          expect(exitGate.child.exitCode !== null || exitGate.child.signalCode !== null).toBe(true);
          if (shutdown === "unconfirmed") {
            await withinTest(successorSettlement, signal);
            const successorMailbox = successorSource.input.mailbox;
            expect(successorSource.input.phase).toBe("consumed");
            expect(successorMailbox.entries).not.toContain(successorSource.input);
            const currentMailboxes = () =>
              [...sessionControllerMailboxes()].filter((mailbox) => mailbox.key === sessionKey);
            expect(currentMailboxes()).toHaveLength(0);
            const reservationsForSuccessor = () =>
              [...sourceReservations.values()].filter((runId) => runId === successor.runId);
            expect(reservationsForSuccessor()).toHaveLength(1);
            const reservedInputIdsAfterRecovery = [...sourceReservations.keys()];
            expect(successorMailbox.items).toHaveLength(0);
            const providerRequestsAfterRecovery = requests.length;
            const nativeProcessesAfterRecovery = nativeProcesses.size;
            for (let replay = 0; replay < 2; replay += 1) {
              const repeated = await start("Continue after the failed startup.", "after-shutdown");
              expect(repeated.runId).toBe(successor.runId);
              expect(await wait(repeated.runId)).toMatchObject({ status: "ok" });
              await assertHistoryAnswer(sessionKey, "HISTORY_ALPHA NEW_POLICY_BETA");
              expect(requests).toHaveLength(providerRequestsAfterRecovery);
              expect(nativeProcesses.size).toBe(nativeProcessesAfterRecovery);
              expect(currentMailboxes()).toHaveLength(0);
              expect(reservationsForSuccessor()).toHaveLength(1);
              expect([...sourceReservations.keys()]).toEqual(reservedInputIdsAfterRecovery);
              expect(successorMailbox.items).toHaveLength(0);
            }
          }
          console.info(
            "[native-handoff gateway recovery]",
            JSON.stringify({ shutdown, outcomeTimings }),
          );
        }
        return;
      }
    }
    expect(await wait(continued.runId)).toMatchObject({ status: "ok" });
    const recovered = await ready(continued.runId);
    expect(recovered).toMatchObject({ threadId: previous.threadId, action: "resumed" });
    expect(recovered.clientId === previous.clientId).toBe(!shutdown);
    expect(primaryRequests).toHaveLength(2);
    expect(primaryRequests[1]).toMatchObject({
      threadId: previous.threadId,
      body: expect.stringContaining("HISTORY_ALPHA"),
    });
    expect(primaryRequests[1]).toMatchObject({ body: expect.stringContaining("NEW_POLICY_BETA") });
    const history = await gateway.client.request("chat.history", { sessionKey, limit: 20 });
    expect(JSON.stringify(history)).toContain("HISTORY_ALPHA NEW_POLICY_BETA");

    if (exitGate) {
      expect(nativeProcesses.size).toBe(beforeRecoveryProcesses + 1);
    }
    if (siblingRunId) {
      releaseSibling.resolve();
      expect(await wait(siblingRunId)).toMatchObject({ status: "ok" });
      expect((await ready(siblingRunId)).clientId).toBe(previous.clientId);
    }
    if (idleSibling) {
      await continueIdleSibling(previous.clientId);
    }
    expect(requests).toHaveLength(idleSibling ? 4 : activeSibling ? 3 : 2);
  },
);

function holdNativeExit(
  processes: Map<NativeProcess, { output: string }>,
  threadId: string,
  withholdExitConfirmation: boolean,
  freezeTimers = true,
) {
  const matches = [...processes].filter(([, captured]) => captured.output.includes(threadId));
  expect(matches).toHaveLength(1);
  const child = matches[0]?.[0];
  assert(child?.stdin && child.pid, "the native thread must belong to a captured process");
  const { stdin, pid } = child;
  const waiting = createDeferred();
  const exited = createDeferred();
  const exitTimeoutAllowed = createDeferred();
  let restoreTimer = () => {};
  let closing = false;
  child.once("exit", () => exited.resolve());
  const onListener = (event: string) => {
    if (event === "exit" && closing) {
      waiting.resolve();
    }
  };
  child.on("newListener", onListener);
  const end = vi.spyOn(stdin, "end").mockImplementation(() => {
    if (!closing && withholdExitConfirmation) {
      // Gate the grace timer installed synchronously between stdin.end() and the exit listener.
      const schedule = globalThis.setTimeout;
      const timer = vi
        .spyOn(globalThis, "setTimeout")
        .mockImplementationOnce((callback, delay, ...args) =>
          schedule(() => {
            void exitTimeoutAllowed.promise.then(() => callback(...args));
          }, delay),
        );
      restoreTimer = () => timer.mockRestore();
    } else if (!closing && freezeTimers) {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    }
    closing = true;
    return stdin;
  });
  const destroy = vi.spyOn(stdin, "destroy").mockImplementation(() => stdin);
  let restoreExitConfirmation = () => {};
  if (withholdExitConfirmation) {
    const restoreStatus = (["exitCode", "signalCode"] as const).map((key) => {
      let value = child[key];
      const descriptor = Object.getOwnPropertyDescriptor(child, key);
      assert(descriptor);
      Object.defineProperty(child, key, {
        configurable: true,
        get: () => null,
        set: (next: typeof value) => {
          value = next;
        },
      });
      return () => Object.defineProperty(child, key, { ...descriptor, value });
    });
    const once = child.once.bind(child);
    const receipt = vi.spyOn(child, "once").mockImplementation((event, listener) => {
      if (event === "exit" && closing) {
        restoreTimer();
        restoreTimer = () => {};
        waiting.resolve();
        return child;
      }
      return once(event, listener);
    });
    restoreExitConfirmation = () => {
      receipt.mockRestore();
      restoreStatus.forEach((restore) => restore());
    };
  }
  const kill = nodeProcess.kill.bind(nodeProcess);
  const signal = vi.spyOn(nodeProcess, "kill").mockImplementation((targetPid, value) => {
    if (
      (targetPid === pid || targetPid === -pid) &&
      (value === "SIGKILL" || value === "SIGTERM" || (closing && value === "SIGCONT"))
    ) {
      return true;
    }
    return kill(targetPid, value);
  });
  syncBuiltinESMExports();
  const killChild = child.kill.bind(child);
  const childKill = vi
    .spyOn(child, "kill")
    .mockImplementation((value) =>
      value === "SIGSTOP" || (value === "SIGCONT" && !closing) ? killChild(value) : true,
    );
  let released = false;
  return {
    child,
    pid,
    waiting: waiting.promise,
    exited: exited.promise,
    allowExitTimeout: exitTimeoutAllowed.resolve,
    release: () => {
      if (released) {
        return;
      }
      released = true;
      restoreTimer();
      exitTimeoutAllowed.resolve();
      vi.useRealTimers();
      child.off("newListener", onListener);
      restoreExitConfirmation();
      [end, destroy, signal, childKill].forEach((mock) => mock.mockRestore());
      syncBuiltinESMExports();
      stdin.end();
      killChild("SIGCONT");
    },
  };
}

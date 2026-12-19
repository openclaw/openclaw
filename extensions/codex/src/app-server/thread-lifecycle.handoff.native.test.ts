import fs from "node:fs/promises";
import path from "node:path";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { closeOpenClawStateDatabaseAsync } from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { racePromiseWithAbortSignal } from "openclaw/plugin-sdk/time-runtime";
import { afterEach, expect, it, vi } from "vitest";
import { ensureCodexAppServerClientRuntime } from "./client-runtime.js";
import { wasCodexAppServerThreadClosed } from "./client-thread-closure.js";
import { CodexAppServerClient } from "./client.js";
import { createCodexNativeTestState } from "./native-app-server.test-support.js";
import { isJsonObject, type JsonObject } from "./protocol.js";
import { createCodexAppServerBindingStore } from "./session-binding.js";
import { createCodexTestBindingStateStore } from "./session-binding.test-helpers.js";
import {
  getOrCreateSharedClientEntry,
  getSharedCodexAppServerClientState,
  retainSharedClientEntry,
  retireSharedCodexAppServerClientIfCurrent,
} from "./shared-client-lifecycle.js";
import { createIsolatedCodexAppServerClient } from "./shared-client.js";
import { startOrResumeThread } from "./thread-lifecycle-run.js";
import {
  createParams,
  resetThreadLifecycleTestFixtures,
} from "./thread-lifecycle.test-fixtures.js";
import {
  listenForNativeResponses,
  nativeAppServerOptions,
  nativeProviderConfig,
  runNativeTurn,
  sendNativeResponse,
} from "./thread-native.test-support.js";
import { retainCodexAppServerBindingSubscription } from "./thread-ownership.js";
import { CODEX_APP_SERVER_VERSION } from "./version.js";

vi.unmock("node:child_process");
afterEach(() => {
  resetThreadLifecycleTestFixtures();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it.for(["stop", "timeout"] as const)(
  "native %s handoff preserves its sibling and writer fence",
  { timeout: 30_000 },
  async (mode, context) => {
    const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
      context.onTestFinished(async () => {
        await closeOpenClawStateDatabaseAsync();
        cleanup();
      }),
    );
    const root = await fs.realpath(tempDirs.make("codex-handoff-native-"));
    const native = await createCodexNativeTestState(root);
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
    vi.stubEnv("HOME", native.env.HOME);
    vi.stubEnv("CODEX_HOME", native.codexHome);
    let providerRequests = 0;
    const captures: JsonObject[] = [];
    const port = await listenForNativeResponses(context, (request, response) => {
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk: string) => {
        body += chunk;
      });
      request.on("end", () => {
        if (request.method !== "POST" || request.url !== "/v1/responses") {
          response.writeHead(404).end();
          return;
        }
        providerRequests += 1;
        captures.push(JSON.parse(body));
        sendNativeResponse(response, "handoff-response-" + providerRequests, {
          type: "message",
          role: "assistant",
          id: "handoff-answer-" + providerRequests,
          content: [{ type: "output_text", text: "NATIVE_HANDOFF_OK" }],
        });
      });
    });
    await fs.writeFile(
      path.join(native.codexHome, "config.toml"),
      nativeProviderConfig(
        "handoff-proof",
        port,
        ['sandbox_mode="read-only"', "allow_login_shell=false", "thread_unload_delay_secs=0"],
        ["shell_snapshot=false"],
      ),
    );
    const appServer = { ...nativeAppServerOptions(native), sandbox: "read-only" as const };
    // The raw old client models a process created before this build installed closure tracking.
    const old = await CodexAppServerClient.start(appServer.start);
    context.onTestFinished(async () => {
      await old.closeAndWait();
    });
    // Two processes initializing a fresh CODEX_HOME race Codex's SQLite state setup.
    await old.initialize();
    expect(old.getServerVersion()).toBe(CODEX_APP_SERVER_VERSION);
    const successor = await createIsolatedCodexAppServerClient({
      startOptions: appServer.start,
      agentDir: path.join(root, "agent"),
      authProfileId: null,
      config: {},
      timeoutMs: 10_000,
    });
    const shared = getSharedCodexAppServerClientState();
    let releaseSibling: (() => void) | undefined;
    try {
      const params = {
        ...createParams(path.join(root, "session.jsonl"), native.cwd),
        agentId: "main",
        agentDir: path.join(root, "agent"),
        modelId: "gpt-5.6-luna",
        disableTools: false,
      };
      const bindingStore = createCodexAppServerBindingStore(createCodexTestBindingStateStore());
      const common = {
        bindingStore,
        params,
        cwd: native.cwd,
        dynamicTools: [],
        appServer,
        userMcpServersEnabled: false,
        signal: AbortSignal.timeout(20_000),
      };
      // The specialized cron path retains native rendering, reproducing a legacy
      // Plan-bearing thread before the ordinary managed continuation takes over.
      const target = await startOrResumeThread({
        ...common,
        params: { ...params, trigger: "cron" },
        client: old,
      });
      const modeSettings = {
        model: params.modelId,
        reasoning_effort: null,
        developer_instructions: null,
      };
      await expect(
        runNativeTurn(old, target.threadId, "Start this conversation.", {
          collaborationMode: { mode: "plan", settings: modeSettings },
        }),
      ).resolves.toMatchObject({ status: "completed" });
      const planHeading = "# Plan Mode (Conversational)";
      expect(JSON.stringify(captures[0]?.input)).toContain(planHeading);
      const siblingInstructions = "Native supervision proof";
      const siblingCommon = {
        ...common,
        params: {
          ...params,
          sessionId: "native-sibling",
          sessionKey: "agent:main:native-sibling",
          sessionFile: path.join(root, "sibling.jsonl"),
          runId: "native-sibling-run",
        },
        developerInstructions: siblingInstructions,
      };
      const sibling = await startOrResumeThread({ ...siblingCommon, client: old });
      const closed = createDeferred<void>();
      const stopWatching = old.addNotificationHandler((notification) => {
        if (
          notification.method === "thread/closed" &&
          isJsonObject(notification.params) &&
          notification.params.threadId === target.threadId
        ) {
          closed.resolve();
        }
      });
      try {
        await old.request("thread/unsubscribe", { threadId: target.threadId });
        await racePromiseWithAbortSignal(closed.promise, common.signal);
      } finally {
        stopWatching();
      }
      expect(wasCodexAppServerThreadClosed(old, target.threadId)).toBe(false);
      ensureCodexAppServerClientRuntime(old, { agentDir: params.agentDir });
      const entry = getOrCreateSharedClientEntry(shared, "native-missed-closure");
      entry.client = old;
      shared.liveClients.add(old);
      shared.entriesByClient.set(old, entry);
      releaseSibling = retainSharedClientEntry(entry);
      expect(retireSharedCodexAppServerClientIfCurrent(old)).toMatchObject({
        activeLeases: 1,
        closed: false,
      });
      const resumed = await startOrResumeThread({ ...common, client: successor });
      expect(resumed).toMatchObject({
        threadId: target.threadId,
        lifecycle: { action: "resumed" },
      });
      await expect(
        runNativeTurn(successor, resumed.threadId, "Continue after reload.", {
          collaborationMode: { mode: "default", settings: modeSettings },
        }),
      ).resolves.toMatchObject({ status: "completed" });
      expect(old.getCloseError()).toBeUndefined();

      const resumedInput = JSON.stringify(captures[1]?.input);
      expect(resumedInput).toContain(planHeading);
      const handoff = "All earlier collaboration-mode instructions are withdrawn";
      expect(resumedInput.lastIndexOf(handoff)).toBeGreaterThan(
        resumedInput.lastIndexOf(planHeading),
      );
      expect(resumedInput.slice(resumedInput.lastIndexOf(handoff))).not.toContain(
        "request_user_input",
      );
      expect(resumedInput).not.toContain("# Collaboration Mode: Default");

      // A real loaded sibling must not become eligible merely because the process retired.
      const readCompleted = createDeferred<void>();
      const request = old.request.bind(old);
      vi.spyOn(old, "request").mockImplementation(async (method, input, options) => {
        const result = await request(method, input, options);
        if (method === "thread/read") {
          readCompleted.resolve();
        }
        return result;
      });
      const stop = new AbortController();
      const successorRequests = vi.spyOn(successor, "request");
      const siblingResumeRequests = () =>
        successorRequests.mock.calls.filter(
          ([method, input]) =>
            method === "thread/resume" &&
            isJsonObject(input) &&
            input.threadId === sibling.threadId,
        );
      const handoffStartedAt = performance.now();
      let abandonedBeforeWrite = false;
      let settled = false;
      const fenced = startOrResumeThread({
        ...siblingCommon,
        client: successor,
        signal: AbortSignal.any([stop.signal, common.signal]),
        onPrewriteHandoffCancelled: () => {
          abandonedBeforeWrite = true;
        },
      }).finally(() => {
        settled = true;
      });
      void fenced.catch(() => {});
      try {
        await racePromiseWithAbortSignal(readCompleted.promise, common.signal);
        await expect(
          runNativeTurn(old, sibling.threadId, "Keep the sibling usable while handoff waits.", {
            collaborationMode: { mode: "default", settings: modeSettings },
          }),
        ).resolves.toMatchObject({ status: "completed" });
        expect(settled).toBe(false);
        if (mode === "stop") {
          const cancelled = new Error("Stop only the waiting handoff");
          stop.abort(cancelled);
          await expect(fenced).rejects.toBe(cancelled);
        } else {
          await expect(fenced).rejects.toMatchObject({ reason: "timed_out" });
          expect(stop.signal.aborted).toBe(false);
        }
        expect(abandonedBeforeWrite).toBe(true);
        expect(siblingResumeRequests()).toHaveLength(0);
        expect(old.getCloseError()).toBeUndefined();
        expect(providerRequests).toBe(3);
        console.info(
          "[native retired-owner boundary]",
          JSON.stringify({ mode, elapsedMs: performance.now() - handoffStartedAt }),
        );
        if (mode === "timeout") {
          await expect(
            runNativeTurn(successor, resumed.threadId, "Reply after the handoff timed out.", {
              timeoutMs: 5_000,
              completionTimeoutMs: 5_000,
            }),
          ).resolves.toMatchObject({ status: "completed" });
          const siblingClosed = createDeferred<void>();
          const stopWatchingSibling = old.addNotificationHandler((notification) => {
            if (
              notification.method === "thread/closed" &&
              isJsonObject(notification.params) &&
              notification.params.threadId === sibling.threadId
            ) {
              siblingClosed.resolve();
            }
          });
          try {
            await old.request("thread/unsubscribe", { threadId: sibling.threadId });
            await racePromiseWithAbortSignal(siblingClosed.promise, common.signal);
          } finally {
            stopWatchingSibling();
          }
          expect(siblingResumeRequests()).toHaveLength(0);
          const recoveredSibling = await startOrResumeThread({
            ...siblingCommon,
            client: successor,
          });
          expect(recoveredSibling).toMatchObject({
            threadId: sibling.threadId,
            lifecycle: { action: "resumed" },
          });
          expect(siblingResumeRequests()).toHaveLength(1);
          await expect(
            runNativeTurn(successor, recoveredSibling.threadId, "Continue the recovered sibling.", {
              timeoutMs: 5_000,
              completionTimeoutMs: 5_000,
            }),
          ).resolves.toMatchObject({ status: "completed" });
          expect(providerRequests).toBe(5);
          expect(JSON.stringify(captures[4]?.input)).toContain(siblingInstructions);
          expect(old.getCloseError()).toBeUndefined();
        }
        const siblingInput = JSON.stringify(captures[2]?.input);
        expect(siblingInput).toContain(siblingInstructions);
        expect(siblingInput).not.toContain(planHeading);
        expect(siblingInput).not.toContain(handoff);
        // Codex 0.174.0 emits bundled Default instructions on the return from Plan.
        expect(siblingInput).not.toContain("# Collaboration Mode: Default");
      } finally {
        stop.abort();
        await Promise.allSettled([fenced]);
      }
    } finally {
      releaseSibling?.();
      expect(await old.closeAndWait()).toMatchObject({ exited: true });
      expect(await successor.closeAndWait()).toMatchObject({ exited: true });
      shared.liveClients.delete(old);
      shared.entriesByClient.delete(old);
    }
  },
);

it(
  "takes the writer from a live previous owner before resuming on another client",
  { timeout: 30_000 },
  async (context) => {
    const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
      context.onTestFinished(async () => {
        await closeOpenClawStateDatabaseAsync();
        cleanup();
      }),
    );
    const root = await fs.realpath(tempDirs.make("codex-handoff-live-owner-"));
    const native = await createCodexNativeTestState(root);
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
    vi.stubEnv("HOME", native.env.HOME);
    vi.stubEnv("CODEX_HOME", native.codexHome);
    let providerRequests = 0;
    const port = await listenForNativeResponses(context, (request, response) => {
      request.resume();
      request.on("end", () => {
        if (request.method !== "POST" || request.url !== "/v1/responses") {
          response.writeHead(404).end();
          return;
        }
        providerRequests += 1;
        sendNativeResponse(response, "live-owner-response-" + providerRequests, {
          type: "message",
          role: "assistant",
          id: "live-owner-answer-" + providerRequests,
          content: [{ type: "output_text", text: "NATIVE_HANDOFF_OK" }],
        });
      });
    });
    await fs.writeFile(
      path.join(native.codexHome, "config.toml"),
      nativeProviderConfig(
        "handoff-proof",
        port,
        ['sandbox_mode="read-only"', "allow_login_shell=false", "thread_unload_delay_secs=0"],
        ["shell_snapshot=false"],
      ),
    );
    const appServer = { ...nativeAppServerOptions(native), sandbox: "read-only" as const };
    const owner = await CodexAppServerClient.start(appServer.start);
    await owner.initialize();
    ensureCodexAppServerClientRuntime(owner, { agentDir: path.join(root, "agent") });
    // A command connection that attached the thread stays live and keeps its subscription.
    const shared = getSharedCodexAppServerClientState();
    const entry = getOrCreateSharedClientEntry(shared, "native-live-owner");
    entry.client = owner;
    shared.liveClients.add(owner);
    shared.entriesByClient.set(owner, entry);
    const releaseOwner = retainSharedClientEntry(entry);
    const successor = await createIsolatedCodexAppServerClient({
      startOptions: appServer.start,
      agentDir: path.join(root, "agent"),
      authProfileId: null,
      config: {},
      timeoutMs: 10_000,
    });
    try {
      const params = {
        ...createParams(path.join(root, "session.jsonl"), native.cwd),
        agentId: "main",
        agentDir: path.join(root, "agent"),
        modelId: "gpt-5.6-luna",
        disableTools: false,
      };
      const common = {
        bindingStore: createCodexAppServerBindingStore(createCodexTestBindingStateStore()),
        params,
        cwd: native.cwd,
        dynamicTools: [],
        appServer,
        userMcpServersEnabled: false,
        signal: AbortSignal.timeout(20_000),
      };
      const target = await startOrResumeThread({ ...common, client: owner });
      await expect(
        runNativeTurn(owner, target.threadId, "Start this conversation."),
      ).resolves.toMatchObject({ status: "completed" });
      // The finished turn hands its claim to the owner's warm retention, as `/codex resume` does.
      await expect(
        retainCodexAppServerBindingSubscription(owner, target.threadId, target.liveThreadOwnership),
      ).resolves.toBe(true);
      const resumed = await startOrResumeThread({ ...common, client: successor });
      expect(resumed).toMatchObject({
        threadId: target.threadId,
        lifecycle: { action: "resumed" },
      });
      await expect(
        runNativeTurn(successor, resumed.threadId, "Continue on the turn connection."),
      ).resolves.toMatchObject({ status: "completed" });
      expect(owner.getCloseError()).toBeUndefined();
    } finally {
      releaseOwner();
      shared.liveClients.delete(owner);
      shared.entriesByClient.delete(owner);
      await owner.closeAndWait();
      await successor.closeAndWait();
    }
  },
);

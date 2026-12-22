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
import { assertCodexThreadStartResponse } from "./protocol-validators.js";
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
import { createCodexThreadLifecycleTimingTracker } from "./thread-lifecycle-timing.js";
import { releaseCodexBoundLiveThread } from "./thread-lifecycle-warm.js";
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
import { buildCodexThreadConfiguration } from "./thread-requests.js";
import { CODEX_APP_SERVER_VERSION } from "./version.js";

vi.unmock("node:child_process");
afterEach(() => {
  resetThreadLifecycleTestFixtures();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it(
  "resumes after an untracked native closure while its sibling stays usable and fenced",
  { timeout: 30_000 },
  async (context) => {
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
      const sibling = assertCodexThreadStartResponse(
        await old.request(
          "thread/start",
          buildCodexThreadConfiguration(params, {
            appServer,
            developerInstructions: siblingInstructions,
            preserveNativeCollaboration: true,
          }),
        ),
      );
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
      let settled = false;
      const fenced = releaseCodexBoundLiveThread({
        client: successor,
        clientId: successor.getInstanceId(),
        ownerClientId: old.getInstanceId(),
        threadId: sibling.thread.id,
        lifecycleTiming: createCodexThreadLifecycleTimingTracker(false),
        signal: stop.signal,
      }).finally(() => {
        settled = true;
      });
      void fenced.catch(() => {});
      try {
        await racePromiseWithAbortSignal(readCompleted.promise, common.signal);
        await expect(
          runNativeTurn(old, sibling.thread.id, "Keep the sibling usable while handoff waits.", {
            collaborationMode: { mode: "default", settings: modeSettings },
          }),
        ).resolves.toMatchObject({ status: "completed" });
        expect(settled).toBe(false);
        const cancelled = new Error("Stop only the waiting handoff");
        stop.abort(cancelled);
        await expect(fenced).rejects.toBe(cancelled);
        expect(old.getCloseError()).toBeUndefined();
        expect(providerRequests).toBe(3);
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

it.for(["retained", "missed close", "missed both", "cancelled"] as const)(
  "takes the writer from a live previous owner before resuming on another client: %s",
  { timeout: 30_000 },
  async (mode, context) => {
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
    let targetId: string | undefined;
    const closed = createDeferred<void>();
    const observe = owner.addNotificationHandler.bind(owner);
    observe(({ method, params }) => {
      if (method === "thread/closed" && isJsonObject(params) && params.threadId === targetId) {
        closed.resolve();
      }
    });
    if (mode !== "retained") {
      vi.spyOn(owner, "addNotificationHandler").mockImplementation((handler) =>
        observe((notification) => {
          if (
            isJsonObject(notification.params) &&
            notification.params.threadId === targetId &&
            (notification.method === "thread/closed" ||
              (mode === "missed both" &&
                notification.method === "thread/status/changed" &&
                isJsonObject(notification.params.status) &&
                notification.params.status.type === "notLoaded"))
          ) {
            return;
          }
          return handler(notification);
        }),
      );
    }
    await owner.initialize();
    expect(owner.getServerVersion()).toBe(CODEX_APP_SERVER_VERSION);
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
      targetId = target.threadId;
      let resumed;
      if (mode === "retained") {
        await expect(
          retainCodexAppServerBindingSubscription(
            owner,
            target.threadId,
            target.liveThreadOwnership,
          ),
        ).resolves.toBe(true);
        resumed = await startOrResumeThread({ ...common, client: successor });
      } else {
        const sibling = await startOrResumeThread({
          ...common,
          client: owner,
          params: {
            ...createParams(path.join(root, "sibling.jsonl"), native.cwd),
            agentId: params.agentId,
            agentDir: params.agentDir,
            modelId: params.modelId,
            disableTools: false,
            sessionId: "handoff-sibling",
            sessionKey: "agent:main:handoff-sibling",
            runId: "handoff-sibling-run",
          },
        });
        expect(retireSharedCodexAppServerClientIfCurrent(owner)).toMatchObject({
          activeLeases: 1,
          closed: false,
        });
        const read = owner.request.bind(owner);
        const firstRead = createDeferred<unknown>();
        vi.spyOn(owner, "request").mockImplementation(async (method, input, options) => {
          const result = await read(method, input, options);
          if (
            method === "thread/read" &&
            isJsonObject(input) &&
            input.threadId === target.threadId
          ) {
            firstRead.resolve(result);
          }
          return result;
        });
        const successorRequests = vi.spyOn(successor, "request");
        const resumeCount = () =>
          successorRequests.mock.calls.filter(
            ([method, input]) =>
              method === "thread/resume" &&
              isJsonObject(input) &&
              input.threadId === target.threadId,
          ).length;
        const stop = new AbortController();
        const start = performance.now();
        const first = startOrResumeThread({
          ...common,
          client: successor,
          signal: AbortSignal.any([stop.signal, common.signal]),
        });
        void first.catch(() => {});
        try {
          await expect(
            racePromiseWithAbortSignal(firstRead.promise, common.signal),
          ).resolves.toMatchObject({
            thread: { id: target.threadId, status: { type: "idle" } },
          });
          expect(resumeCount()).toBe(0);
          if (mode === "cancelled") {
            const reason = new Error("Stop before unload");
            stop.abort(reason);
            await expect(first).rejects.toBe(reason);
          }
          await owner.request("thread/unsubscribe", { threadId: target.threadId });
          await racePromiseWithAbortSignal(closed.promise, common.signal);
          await expect(
            read("thread/read", { threadId: target.threadId, includeTurns: false }),
          ).resolves.toMatchObject({
            thread: { id: target.threadId, status: { type: "notLoaded" } },
          });
          await expect(
            runNativeTurn(owner, sibling.threadId, "Continue the sibling."),
          ).resolves.toMatchObject({ status: "completed" });
          if (mode === "cancelled") {
            expect(resumeCount()).toBe(0);
            expect(providerRequests).toBe(2);
            expect(owner.getCloseError()).toBeUndefined();
            return;
          }
          try {
            resumed = await first;
          } finally {
            console.info(
              "[native missed closure]",
              JSON.stringify({
                version: owner.getServerVersion(),
                mode,
                elapsedMs: Math.round(performance.now() - start),
                initial: "idle",
                afterUnsubscribe: "notLoaded",
                resumes: resumeCount(),
                providerRequests,
              }),
            );
          }
          expect(resumeCount()).toBe(1);
        } finally {
          stop.abort();
          await Promise.allSettled([first]);
        }
      }
      expect(resumed).toMatchObject({
        threadId: target.threadId,
        lifecycle: { action: "resumed" },
      });
      await expect(
        runNativeTurn(successor, resumed.threadId, "Continue on the turn connection."),
      ).resolves.toMatchObject({ status: "completed" });
      expect(providerRequests).toBe(mode === "retained" ? 2 : 3);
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

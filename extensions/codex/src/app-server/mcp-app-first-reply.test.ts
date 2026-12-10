import fs from "node:fs/promises";
import path from "node:path";
import type { AgentHarnessSessionPreparationV1 } from "openclaw/plugin-sdk/codex-mcp-projection";
import { expect, it, vi } from "vitest";
import * as bindingConnection from "./binding-connection.js";
import {
  isCodexAppServerLiveThreadClaimed,
  isCodexAppServerLiveThreadProtected,
  releaseCodexAppServerLiveThread,
} from "./client-runtime.js";
import { acquireCodexMcpAppRuntime } from "./effective-mcp-catalog.js";
import { seedRunSessionOwnerForTest } from "./run-attempt-session-owners.test-support.js";
import {
  createTestParams,
  runCodexAppServerAttempt,
  setupRunAttemptTestHooks,
} from "./run-attempt-test-harness.js";
import { sessionBindingIdentity } from "./session-binding.js";
import {
  registerCodexTestSessionIdentity,
  testCodexAppServerBindingStore,
} from "./session-binding.test-helpers.js";
import { retireCodexAppServerSessionGeneration } from "./session-retirement.js";
import * as sharedClient from "./shared-client.js";
import {
  createAppServerOptions,
  createLifecycleRequest,
  createLeasedCodexLifecycleHarness,
  threadStartResult,
} from "./thread-lifecycle.test-fixtures.js";

setupRunAttemptTestHooks({ isolateNativeSkillHome: true });

async function appFixture(threadIds: string[]) {
  const params = createTestParams();
  params.agentId = "main";
  params.permissionMode = "full";
  params.agentDir = path.join(params.workspaceDir, "agent");
  registerCodexTestSessionIdentity(params.sessionFile, params.sessionId, params.sessionKey);
  const wire = await createLeasedCodexLifecycleHarness({
    agentDir: params.agentDir,
    codexHome: path.join(params.agentDir, "codex-home"),
    respond: createLifecycleRequest(async (method, requestParams) => {
      if (method === "thread/start") {
        return threadStartResult(threadIds.shift() ?? "unexpected-thread");
      }
      if (method === "thread/resume") {
        return threadStartResult((requestParams as { threadId: string }).threadId);
      }
      if (method === "skills/list") {
        return { data: [] };
      }
      if (method === "thread/read") {
        // After a Gateway restart the new app-server has not loaded the saved thread.
        const { thread } = threadStartResult((requestParams as { threadId: string }).threadId);
        return { thread: { ...(thread as object), status: { type: "notLoaded" } } };
      }
      if (method === "mcpServerStatus/list") {
        return { data: [], nextCursor: null };
      }
      if (method === "turn/start") {
        queueMicrotask(() =>
          wire.notify({
            method: "turn/completed",
            params: {
              threadId: (requestParams as { threadId: string }).threadId,
              turn: { id: "turn-1", status: "completed", items: [] },
            },
          }),
        );
        return { turn: { id: "turn-1", status: "inProgress", items: [] } };
      }
      return {};
    }),
  });
  const acquire = sharedClient.getLeasedSharedCodexAppServerClient;
  vi.spyOn(sharedClient, "getLeasedSharedCodexAppServerClient").mockImplementation((options) =>
    acquire({
      ...wire.acquireOptions,
      abandonSignal: options?.abandonSignal,
      assertCurrent: options?.assertCurrent,
    }),
  );
  vi.spyOn(bindingConnection, "resolveCodexBindingAppServerConnection").mockResolvedValue({
    appServer: { ...createAppServerOptions(), start: wire.acquireOptions.startOptions! },
    usesSupervisionConnection: false,
    clientAuthProfileId: null,
  });
  const pluginConfig = { codexPlugins: { enabled: false } };
  const preparation: AgentHarnessSessionPreparationV1 = {
    version: 1,
    purpose: "mcp-app",
    params: { ...params, permissionMode: "full" },
    run: async (operation) => operation(),
  };
  const identity = sessionBindingIdentity(params);
  return {
    params,
    wire,
    identity,
    methods: () => wire.request.mock.calls.map(([method]) => method),
    binding: () => testCodexAppServerBindingStore.read(identity),
    openApp: () =>
      acquireCodexMcpAppRuntime(
        {
          agentId: "main",
          sessionId: params.sessionId,
          sessionKey: params.sessionKey!,
          workspaceDir: params.workspaceDir,
          config: params.config!,
          mcpServerNames: ["demo"],
          assertCurrent: () => params.hostCapabilities.assertActive(),
          prepareSession: async () => ({
            ...preparation,
            params: { ...params, permissionMode: "full" },
          }),
        },
        { bindingStore: testCodexAppServerBindingStore, pluginConfig },
      ),
    runTurn: () =>
      runCodexAppServerAttempt(params, {
        pluginConfig,
        clientFactory: async () => acquire(wire.acquireOptions),
      }),
  };
}

it.each([true, false])(
  "admits the first reply on its own thread (App lease retained=%s)",
  async (retainLease) => {
    const app = await appFixture(["app-thread", "reply-thread"]);
    const lease = await app.openApp();
    expect(lease).toBeDefined();
    expect(app.binding()).toBeUndefined();
    expect(isCodexAppServerLiveThreadClaimed(app.wire.client, "app-thread")).toBe(false);
    expect(isCodexAppServerLiveThreadProtected(app.wire.client, "app-thread")).toBe(true);
    if (!retainLease) {
      lease!.releaseLease();
      await lease!.runtime.joinCleanup?.();
    }
    try {
      await expect(app.runTurn()).resolves.toBeDefined();
      expect(app.methods()).toContain("turn/start");
      expect(app.binding()).toMatchObject({ threadId: "reply-thread" });
    } finally {
      if (retainLease) {
        lease!.releaseLease();
        await lease!.runtime.joinCleanup?.();
      }
    }
  },
);

it.each(["recreate", "reset"] as const)(
  "starts a new App thread after a session %s",
  async (end) => {
    const app = await appFixture(["app-thread", "reset-app-thread"]);
    const first = await app.openApp();
    first!.releaseLease();
    await first!.runtime.joinCleanup?.();
    if (end === "reset") {
      // sessions.reset keeps the sessionId; the harness reset retires the generation.
      await retireCodexAppServerSessionGeneration({
        bindingStore: testCodexAppServerBindingStore,
        identity: sessionBindingIdentity({
          agentId: app.params.agentId,
          sessionId: app.params.sessionId,
          sessionKey: app.params.sessionKey,
        }),
        mode: "reset",
      });
    } else {
      // Delete and create keeps the sessionKey with a new sessionId.
      app.params.sessionId = "session-after-reset";
      await seedRunSessionOwnerForTest(app.params.sessionId, app.params.sessionKey!);
      registerCodexTestSessionIdentity(
        app.params.sessionFile,
        app.params.sessionId,
        app.params.sessionKey,
      );
    }
    app.wire.request.mockClear();
    const second = await app.openApp();
    try {
      expect(app.methods().filter((method) => method === "thread/start")).toHaveLength(1);
      expect(isCodexAppServerLiveThreadProtected(app.wire.client, "reset-app-thread")).toBe(true);
      expect(isCodexAppServerLiveThreadProtected(app.wire.client, "app-thread")).toBe(false);
    } finally {
      second!.releaseLease();
      await second!.runtime.joinCleanup?.();
    }
  },
);

it.each([false, true])(
  "keeps the chat's native thread when an App opens after a restart (pending /codex resume=%s)",
  async (pendingResume) => {
    const app = await appFixture(["chat-thread", "app-thread"]);
    await expect(app.runTurn()).resolves.toBeDefined();
    const chatStart = app.wire.request.mock.calls.find(([method]) => method === "thread/start");
    // The chat thread runs with native code mode, so no restricted-thread path applies.
    expect(chatStart?.[1]).toMatchObject({ config: { "features.code_mode": true } });
    const chat = app.binding();
    expect(chat).toMatchObject({ threadId: "chat-thread" });
    expect(chat?.restrictedThreadConfigFingerprint).toBeUndefined();
    // `/codex resume` attaches a native thread whose configuration the next chat turn adopts.
    const rolloutPath = path.join(app.params.agentDir!, "codex-home", "sessions", "chat.jsonl");
    if (pendingResume) {
      const { dynamicTools } = chatStart![1] as { dynamicTools?: unknown };
      await fs.mkdir(path.dirname(rolloutPath), { recursive: true });
      await fs.writeFile(
        rolloutPath,
        `${JSON.stringify({ type: "session_meta", payload: { id: "chat-thread", dynamic_tools: dynamicTools ?? [] } })}\n`,
      );
    }
    // After a Gateway restart the stored client instance no longer exists and the
    // new app-server has not loaded the saved thread.
    await releaseCodexAppServerLiveThread(app.wire.client, "chat-thread");
    const restartBinding = {
      threadId: "chat-thread",
      clientId: "client-before-restart",
      ...(pendingResume ? { pendingResumeConfiguration: true as const, rolloutPath } : {}),
    };
    await testCodexAppServerBindingStore.mutate(app.identity, {
      kind: "set",
      binding: { ...chat!, ...restartBinding },
    });

    const lease = await app.openApp();
    expect(lease).toBeDefined();
    // The App neither replaces the chat's thread nor completes its pending adoption.
    expect(app.binding()).toMatchObject(restartBinding);
    // The App's own thread leaves no rollout behind.
    expect(
      app.wire.request.mock.calls.findLast(([method]) => method === "thread/start")?.[1],
    ).toMatchObject({ ephemeral: true });
    lease!.releaseLease();
    await lease!.runtime.joinCleanup?.();

    app.wire.request.mockClear();
    await expect(app.runTurn()).resolves.toBeDefined();
    const lifecycle = app.wire.request.mock.calls.filter(
      ([method]) => method === "thread/start" || method === "thread/resume",
    );
    // The chat turn resumes its own thread with the chat's own configuration.
    expect(lifecycle).toEqual([
      [
        "thread/resume",
        expect.objectContaining({
          threadId: "chat-thread",
          config: expect.objectContaining({ "features.code_mode": true }),
        }),
        expect.anything(),
      ],
    ]);
    expect(app.binding()).toMatchObject({ threadId: "chat-thread" });
    expect(app.binding()?.pendingResumeConfiguration).toBeUndefined();
  },
);

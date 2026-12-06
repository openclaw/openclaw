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
          agentId: params.agentId,
          sessionId: params.sessionId,
          sessionKey: params.sessionKey!,
          workspaceDir: params.workspaceDir,
          config: params.config!,
          mcpServerNames: ["demo"],
          assertCurrent: () => params.hostCapabilities.assertActive(),
          prepareSession: async () => preparation,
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

it("keeps the chat's native thread when an App opens after a restart", async () => {
  const app = await appFixture(["chat-thread", "app-thread"]);
  await expect(app.runTurn()).resolves.toBeDefined();
  // The chat thread runs with native code mode, so no restricted-thread path applies.
  expect(
    app.wire.request.mock.calls.find(([method]) => method === "thread/start")?.[1],
  ).toMatchObject({ config: { "features.code_mode": true } });
  const chat = app.binding();
  expect(chat).toMatchObject({ threadId: "chat-thread" });
  expect(chat?.restrictedThreadConfigFingerprint).toBeUndefined();
  // After a Gateway restart the stored client instance no longer exists and the
  // new app-server has not loaded the saved thread.
  await releaseCodexAppServerLiveThread(app.wire.client, "chat-thread");
  await testCodexAppServerBindingStore.mutate(app.identity, {
    kind: "set",
    binding: { ...chat!, clientId: "client-before-restart" },
  });

  const lease = await app.openApp();
  expect(lease).toBeDefined();
  expect(app.binding()).toMatchObject({
    threadId: "chat-thread",
    clientId: "client-before-restart",
  });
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
  expect(lifecycle).toEqual([
    ["thread/resume", expect.objectContaining({ threadId: "chat-thread" }), expect.anything()],
  ]);
  expect(app.binding()).toMatchObject({ threadId: "chat-thread" });
});

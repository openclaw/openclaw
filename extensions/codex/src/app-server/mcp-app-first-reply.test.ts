import fs from "node:fs/promises";
import path from "node:path";
import { prepareHarnessNativeMcpAppPreview } from "openclaw/plugin-sdk/agent-harness-runtime";
import type { AgentHarnessSessionPreparationV1 } from "openclaw/plugin-sdk/codex-mcp-projection";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import { expect, it, onTestFinished, vi } from "vitest";
import * as bindingConnection from "./binding-connection.js";
import {
  isCodexAppServerLiveThreadClaimed,
  isCodexAppServerLiveThreadProtected,
  releaseCodexAppServerLiveThread,
} from "./client-runtime.js";
import {
  acquireCodexMcpAppRuntime,
  loadCodexEffectiveMcpCatalog,
} from "./effective-mcp-catalog.js";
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
import { startPolicyHttpServer } from "./thread-lifecycle.user-mcp-servers.test-support.js";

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
        const { thread } = threadStartResult((requestParams as { threadId: string }).threadId);
        return { thread: { ...(thread as object), status: { type: "notLoaded" } } };
      }
      if (method === "mcpServer/resource/read") {
        const { uri } = requestParams as { uri: string };
        return {
          contents: [{ uri, mimeType: "text/html;profile=mcp-app", text: "<p>demo</p>" }],
        };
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
  const writeRollout = async (threadId: string) => {
    const rolloutPath = path.join(params.agentDir!, "codex-home", "sessions", `${threadId}.jsonl`);
    const start = wire.request.mock.calls.find(([method]) => method === "thread/start")![1];
    const { dynamicTools } = start as { dynamicTools?: unknown };
    await fs.mkdir(path.dirname(rolloutPath), { recursive: true });
    await fs.writeFile(
      rolloutPath,
      `${JSON.stringify({ type: "session_meta", payload: { id: threadId, dynamic_tools: dynamicTools ?? [] } })}\n`,
    );
    return rolloutPath;
  };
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
    writeRollout,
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
    readCatalog: () =>
      loadCodexEffectiveMcpCatalog(
        {
          agentId: "main",
          sessionId: params.sessionId,
          sessionKey: params.sessionKey!,
          workspaceDir: params.workspaceDir,
          config: params.config!,
          mcpServerNames: ["demo"],
        },
        { bindingStore: testCodexAppServerBindingStore },
      ),
    startedHeaders: () =>
      wire.request.mock.calls
        .filter(([method]) => method === "thread/start")
        .map(([, start]) => {
          const { config } = start as {
            config?: { mcp_servers?: { demo?: { http_headers?: Record<string, string> } } };
          };
          return config?.mcp_servers?.demo?.http_headers?.["x-openclaw-session-key"];
        }),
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
    expect(chatStart?.[1]).toMatchObject({ config: { "features.code_mode": true } });
    const chat = app.binding();
    expect(chat).toMatchObject({ threadId: "chat-thread" });
    expect(chat?.restrictedThreadConfigFingerprint).toBeUndefined();
    const rolloutPath = pendingResume ? await app.writeRollout("chat-thread") : undefined;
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
    expect(app.binding()).toMatchObject(restartBinding);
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

async function sessionKeyFixture(
  context: Parameters<typeof startPolicyHttpServer>[0],
  headers: Record<string, string>,
  optedIn: boolean,
) {
  const app = await appFixture(["first-thread", "second-thread"]);
  const url = await startPolicyHttpServer(context);
  const servers = {
    demo: { transport: "streamable-http" as const, url, headers, enabled: undefined },
  };
  const setOptIn = (enabled: boolean) => {
    const optIn = enabled ? { sessionKeyOrigins: { demo: new URL(url).origin } } : {};
    app.params.config = { ...app.params.config, mcp: { servers, ...optIn } };
    setRuntimeConfigSnapshot(app.params.config);
  };
  onTestFinished(clearRuntimeConfigSnapshot);
  setOptIn(optedIn);
  return { app, setOptIn };
}

async function warmThreadFixture(
  context: Parameters<typeof startPolicyHttpServer>[0],
  owner: "chat" | "App",
  optedIn: boolean,
  headers: Record<string, string> = { Authorization: "Bearer static-token" },
) {
  const { app, setOptIn } = await sessionKeyFixture(context, headers, optedIn);
  const open = async () => {
    const lease = await app.openApp();
    expect(lease).toBeDefined();
    lease!.releaseLease();
    await lease!.runtime.joinCleanup?.();
  };
  if (owner === "chat") {
    app.params.disableTools = false;
    await expect(app.runTurn()).resolves.toBeDefined();
  }
  await open();
  return { app, open, setOptIn };
}

it.for(["chat", "App"] as const)(
  "opens a new App off a warm %s thread once its session key opt-in is granted",
  async (owner, context) => {
    const { app, open, setOptIn } = await warmThreadFixture(context, owner, false);
    expect(app.startedHeaders()).toEqual([undefined]);
    const chat = app.binding();

    setOptIn(true);
    await open();
    await open();

    expect(app.startedHeaders()).toEqual([undefined, app.params.sessionKey]);
    expect(app.binding()).toEqual(chat);
    expect(app.methods()).not.toContain("thread/unsubscribe");
  },
);

it.for(["chat", "App"] as const)(
  "keeps Apps on a warm %s thread whose opted-in server can't be sent the key",
  async (owner, context) => {
    const { app, open } = await warmThreadFixture(context, owner, true, {});
    await open();

    expect(app.startedHeaders()).toEqual([undefined]);
  },
);

it.for(["chat", "App"] as const)(
  "moves an App off a warm %s thread once its session key opt-in is gone",
  async (owner, context) => {
    const { app, open, setOptIn } = await warmThreadFixture(context, owner, true);
    const view = await app.openApp();
    onTestFinished(async () => {
      view!.releaseLease();
      await view!.runtime.joinCleanup?.();
    });
    await view!.runtime.callTool("demo", "read", {});
    expect(app.startedHeaders()).toEqual([app.params.sessionKey]);
    const chat = app.binding();

    setOptIn(false);
    const calls = () => app.methods().filter((method) => method === "mcpServer/tool/call");
    await expect(view!.runtime.callTool("demo", "read", {})).rejects.toThrow("opt-in changed");
    expect(calls()).toHaveLength(1);
    await expect(app.readCatalog()).resolves.toBeUndefined();
    await open();
    await open();

    expect(app.startedHeaders()).toEqual([app.params.sessionKey, undefined]);
    expect(app.binding()).toEqual(chat);
    expect(app.methods()).not.toContain("thread/unsubscribe");
  },
);

async function openSessionKeyView(
  context: Parameters<typeof startPolicyHttpServer>[0],
  headers: Record<string, string>,
  optedIn = true,
) {
  const { app, setOptIn } = await sessionKeyFixture(context, headers, optedIn);
  app.params.disableTools = false;
  await expect(app.runTurn()).resolves.toBeDefined();
  await testCodexAppServerBindingStore.mutate(app.identity, {
    kind: "set",
    binding: { ...app.binding()!, rolloutPath: await app.writeRollout("first-thread") },
  });
  const lease = await app.openApp();
  const { runtime } = lease!;
  const preview = await prepareHarnessNativeMcpAppPreview({
    runtime,
    serverName: "demo",
    toolName: "read",
    uiResourceUri: "ui://demo/app",
    toolCallId: "call-1",
    toolInput: {},
    toolResult: { content: [] },
    allowedAppToolNames: new Set(["read"]),
  });
  expect(preview).toBeDefined();
  lease!.releaseLease();
  await runtime.joinCleanup?.();
  const isHeld = () => isCodexAppServerLiveThreadProtected(app.wire.client, "first-thread");
  expect(isHeld()).toBe(true);
  return { app, runtime, isHeld, setOptIn };
}

it.for([false, true])(
  "continues the chat while an App from before the opt-in became %s is still open",
  async (optedIn, context) => {
    const headers = { Authorization: "Bearer static-token" };
    const { app, isHeld, setOptIn } = await openSessionKeyView(context, headers, !optedIn);
    setOptIn(optedIn);
    expect(isHeld()).toBe(true);

    await expect(app.runTurn()).resolves.toBeDefined();

    expect(isHeld()).toBe(false);
    expect(app.binding()).toMatchObject({ threadId: "second-thread" });
    const key = app.params.sessionKey;
    expect(app.startedHeaders()).toEqual(optedIn ? [undefined, key] : [key, undefined]);
  },
);

it("doesn't replace the chat's thread under an App operation that is still running", async (context) => {
  const { app, runtime, isHeld, setOptIn } = await openSessionKeyView(context, {
    Authorization: "Bearer static-token",
  });
  const finishOperation = runtime.acquireLease!();
  setOptIn(false);

  await expect(app.runTurn()).rejects.toThrow("claimed by active work");
  expect(isHeld()).toBe(true);
  finishOperation();
  await expect(app.runTurn()).resolves.toBeDefined();
  expect(app.startedHeaders()).toEqual([app.params.sessionKey, undefined]);
});

it("keeps an open App that only ever sent its saved header when the opt-in is withdrawn", async (context) => {
  const { app, runtime, isHeld, setOptIn } = await openSessionKeyView(context, {
    "x-openclaw-session-key": "saved-by-operator",
  });
  expect(app.binding()?.mcpSessionKeyOrigins).toBeUndefined();
  setOptIn(false);

  await expect(runtime.callTool("demo", "read", {})).resolves.toBeDefined();
  await expect(app.runTurn()).resolves.toBeDefined();
  await expect(runtime.callTool("demo", "read", {})).resolves.toBeDefined();

  expect(isHeld()).toBe(true);
  expect(app.startedHeaders()).toEqual(["saved-by-operator"]);
});

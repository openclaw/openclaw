import fs from "node:fs/promises";
import path from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { loadCodexNativeWebSearchTestFixture } from "../extensions/codex/test-api.js";
import {
  disposeAllSessionMcpRuntimes,
  setSessionMcpRuntimeScheduler,
} from "../src/agents/agent-bundle-mcp-manager-api.js";
import { withGatewayToolCallerIdentity } from "../src/agents/tools/gateway-caller-context.js";
import { createSessionProjectTool } from "../src/agents/tools/session-project-tool.js";
import { requireGit } from "../src/agents/worktrees/git.js";
import * as events from "../src/auto-reply/reply/session-event-handoff.js";
import { setRuntimeConfigSnapshot } from "../src/config/runtime-snapshot.js";
import { resolveSessionStorePathCore } from "../src/config/sessions/paths.js";
import {
  upsertSessionEntryCore,
  loadSessionEntryReadOnly,
} from "../src/config/sessions/session-accessor.js";
import { createDirectChatContext } from "../src/gateway/server-chat.agent-events.test-helpers.js";
import { withOperatorToolGatewayAuthority } from "../src/gateway/server-plugin-in-process-dispatch.js";
import { getTrackedWorkerPoolSnapshot } from "../src/infra/worker-cpu.js";
import { withPluginRuntimeGatewayRequestScope } from "../src/plugins/runtime/gateway-request-scope.js";
import { registerProjectRegistry } from "../src/projects/project-registry.js";
import { withSessionTurn } from "../src/sessions/session-controller.admission.js";
import { createDeferredCore } from "../src/shared/deferred.js";
import { createTestGatewayScheduler } from "../src/test-utils/gateway-scheduler-clock.js";
import type { CodexAttemptRuntime } from "./types/vitest-codex-attempt-runtime.js";

const fixture = await loadCodexNativeWebSearchTestFixture();
beforeEach((context) => {
  let scheduler: ReturnType<typeof createTestGatewayScheduler> | undefined;
  const runtime: CodexAttemptRuntime = {
    readWorkerPools: getTrackedWorkerPoolSnapshot,
    async start() {
      scheduler = createTestGatewayScheduler();
      await setSessionMcpRuntimeScheduler(scheduler);
    },
    async stop() {
      scheduler?.beginClose();
      try {
        await disposeAllSessionMcpRuntimes();
      } finally {
        await scheduler?.stop();
      }
    },
  };
  context.codexAttemptRuntime = runtime;
});
fixture.setupRunAttemptTestHooks();

it(
  "settles a Codex project handoff and resumes without another user message",
  { timeout: 60_000 },
  async () => {
    const root = fixture.tempDir;
    const workspace = path.join(root, "workspace");
    const repository = path.join(root, "project");
    await fs.mkdir(workspace, { recursive: true });
    await fs.mkdir(repository);
    await requireGit(repository, ["init", "-b", "main"]);
    await fs.writeFile(path.join(repository, "marker.txt"), "PROJECT_MARKER\n");
    await requireGit(repository, ["add", "."]);
    await requireGit(repository, [
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.test",
      "commit",
      "-m",
      "fixture",
    ]);
    const project = await registerProjectRegistry({ path: repository, name: "Fixture project" });
    const params = fixture.createParams(path.join(root, "session.jsonl"), workspace, {
      sessionKey: "agent:main:dashboard:project-move",
      sessionId: "project-move",
      runId: "project-move-run",
      prompt: "Read marker.txt in the fixture project.",
    });
    params.timeoutMs = 30_000;
    params.config = { agents: { defaults: { workspace }, entries: { main: { workspace } } } };
    setRuntimeConfigSnapshot(params.config);
    const target = {
      agentId: "main",
      sessionKey: params.sessionKey!,
      storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
    };
    await upsertSessionEntryCore(target, {
      sessionId: params.sessionId,
      updatedAt: 1,
      sessionRoot: workspace,
    });
    params.sessionTarget = { ...target, sessionId: params.sessionId };
    fixture.setCodexTestModelSupportsTools(params, true);
    fixture.setCodexTestToolFactory(params, (options) => [
      createSessionProjectTool({
        sessionId: params.sessionId,
        runId: params.runId,
        onYield: options?.onYield,
      }),
    ]);
    const gateway = createDirectChatContext({ getRuntimeConfig: () => params.config! });
    gateway.resolveGatewayContext = () => gateway;
    const resumed = createDeferredCore<string>();
    const enqueue = vi.spyOn(events, "enqueueSessionEventForHost").mockImplementation((text) => {
      resumed.resolve(text);
      return {
        id: "move-resume",
        cancel: () => false,
        accepted: Promise.resolve({ ok: true }),
        settled: Promise.resolve({ status: "completed", executionStarted: true, delivered: false }),
      };
    });
    const wire = await fixture.createLeasedCodexLifecycleHarness({
      agentDir: path.join(root, "wire-agent"),
      respond(method) {
        if (method === "thread/start") {
          return fixture.threadStartResult("thread-1", { cwd: workspace });
        }
        if (method === "turn/start") {
          return fixture.turnStartResult();
        }
        if (method === "config/read") {
          return { config: {}, origins: {}, layers: [] };
        }
        if (method === "configRequirements/read") {
          return { requirements: null };
        }
        if (method === "skills/list" || method === "thread/backgroundTerminals/list") {
          return { data: [], nextCursor: null };
        }
        return {};
      },
    });
    vi.spyOn(fixture.CodexAppServerClient, "start").mockResolvedValue(wire.client);
    fixture.setCodexAppServerClientFactoryForTest(async (_start, _auth, _dir, _config, options) =>
      fixture.getLeasedSharedCodexAppServerClient({
        ...options,
        ...wire.acquireOptions,
        preparedAuth: undefined,
        authRequirement: undefined,
      }),
    );
    const nativeStarted = createDeferredCore<{
      native: ReturnType<typeof fixture.runCodexAppServerAttempt>;
    }>();
    const abort = new AbortController();
    params.abortSignal = abort.signal;
    const run = withPluginRuntimeGatewayRequestScope(
      { context: gateway, resolveGatewayContext: () => gateway, isWebchatConnect: () => false },
      () =>
        withOperatorToolGatewayAuthority(
          { scopes: ["operator.admin"], operatorRoleActor: { kind: "system" } },
          () =>
            withGatewayToolCallerIdentity({ ...target, turnSourceChannel: "webchat" }, () =>
              withSessionTurn(
                { ...target, sessionId: params.sessionId, abortSignal: abort.signal },
                async () => {
                  const native = fixture.runCodexAppServerAttempt(params);
                  nativeStarted.resolve({ native });
                  return await native;
                },
              ),
            ),
        ),
    );
    try {
      const { native } = await nativeStarted.promise;
      await native.waitForTurnAccepted();
      const response = await wire.handleServerRequest({
        id: "move-call",
        method: "item/tool/call",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          callId: "move-call",
          tool: "session_project",
          namespace: "openclaw_direct",
          arguments: { action: "move", projectId: project.id },
        },
      });
      expect(response, JSON.stringify(response)).toMatchObject({ success: true });
      await expect
        .poll(() => wire.writes.some((line) => JSON.parse(line).method === "turn/interrupt"), {
          timeout: 5_000,
        })
        .toBe(true);
      wire.notify({
        method: "turn/completed",
        params: { threadId: "thread-1", turn: { id: "turn-1", status: "interrupted", items: [] } },
      });
      await run;
      expect(await resumed.promise).toContain('"status":"moved"');
      expect(enqueue).toHaveBeenCalledTimes(1);
      const moved = loadSessionEntryReadOnly(target);
      expect(moved?.projectId).toBe(project.id);
      expect(await fs.readFile(path.join(moved!.sessionRoot!, "marker.txt"), "utf8")).toBe(
        "PROJECT_MARKER\n",
      );
    } finally {
      abort.abort("test cleanup");
      await run.catch(() => {});
      enqueue.mockRestore();
    }
  },
);

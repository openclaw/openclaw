import { afterEach, expect, test, vi } from "vitest";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../test/helpers/promise.js";
import * as replyRun from "../auto-reply/reply/get-reply-run.js";
import { getRuntimeConfig } from "../config/io.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { loadSessionEntry } from "../config/sessions/session-accessor.js";
import type { SessionEntry } from "../config/sessions/types.js";
import * as workerStore from "../infra/sqlite-worker-store.js";
import { captureSessionControllerSettlement } from "../sessions/session-controller.lifecycle.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import { createDirectChatContext } from "./server-chat.agent-events.test-helpers.js";
import { handleGatewayRequest } from "./server-methods.js";
import { workerService } from "./server-methods/environments.test-support.js";
import { setupSessionCreateHandlerTestHarness } from "./server.sessions.create.test-support.js";
import { gatewayConnect } from "./server/client-fixtures.test-support.js";
import { dispatchInboundMessageMock } from "./test-helpers.js";
import { createHarness } from "./worker-environments/placement-dispatch-test-harness.js";
import { createWorkerSessionPlacementStore } from "./worker-environments/placement-store.js";
import { writePlacementEnvironmentFixture } from "./worker-environments/placement-test-fixtures.js";

const { createSessionStoreDir } = setupSessionCreateHandlerTestHarness();
afterEach(() => vi.restoreAllMocks());

test("dispatch keeps a fresh session while its queued first turn and read marker commit", async ({
  signal,
}) => {
  const { storePath } = await createSessionStoreDir();
  const cfg = {
    ...getRuntimeConfig(),
    cloudWorkers: { profiles: { development: { provider: "fixture" } } },
  };
  setRuntimeConfigSnapshot(cfg);
  const workspaceEntered = createDeferred();
  const workspaceRelease = createDeferred();
  const initializationCommitted = createDeferred();
  const initializationRelease = createDeferred();
  const turnRelease = createDeferred();
  const placements = createWorkerSessionPlacementStore({ database: openOpenClawStateDatabase() });
  const harness = await createHarness(openOpenClawStateDatabase(), placements, {
    resolveWorkspace: async () => {
      workspaceEntered.resolve();
      await workspaceRelease.promise;
      return { kind: "local", path: "/gateway/workspace" };
    },
  });
  const attach = harness.environments.attachSession;
  harness.environments.attachSession = async (params) => {
    const credential = await attach(params);
    const environment = harness.environments.get(params.environmentId)!;
    environment.attachedSessionIds = [params.sessionId];
    writePlacementEnvironmentFixture(openOpenClawStateDatabase(), environment);
    return credential;
  };
  const context = createDirectChatContext({
    getRuntimeConfig: () => cfg,
    workerSessionPlacementService: placements,
    workerPlacementDispatchService: {
      ...harness.service,
      dispatch: (request, transition, authorize, ...rest) => {
        // Match the synthetic provider's environment identity without replacing the created session.
        return harness.service.dispatch(
          { ...request, idempotencyKey: "session-dispatch:session-1:1" },
          transition,
          authorize,
          ...rest,
        );
      },
    },
    workerEnvironmentService: {
      ...workerService(),
      ...harness.environments,
      supportsExecutionMode: () => true,
    },
  });
  const client = {
    connId: "new-session-browser",
    connect: gatewayConnect(["operator.read", "operator.write", "operator.admin"]),
  };
  const request = async (method: string, params: Record<string, unknown>) => {
    const respond = vi.fn();
    await handleGatewayRequest({
      req: { type: "req", id: method, method, params },
      client,
      context,
      respond,
      isWebchatConnect: () => true,
    });
    const [ok, payload, error] = respond.mock.calls[0] ?? [];
    return { ok, payload, error };
  };
  const key = "agent:main:dashboard:dispatch-first-turn";
  const created = await request("sessions.create", {
    agentId: "main",
    key,
    repository: { url: "https://github.com/example/repository", ref: "main" },
  });
  expect(created.ok, JSON.stringify(created.error)).toBe(true);
  const entry: SessionEntry = created.payload.entry;
  vi.spyOn(replyRun, "runPreparedReply").mockImplementation(async () => {
    await turnRelease.promise;
    return undefined;
  });
  const { dispatchInboundMessage } = await vi.importActual<
    typeof import("../auto-reply/dispatch.js")
  >("../auto-reply/dispatch.js");
  const { getReplyFromConfig } = await vi.importActual<
    typeof import("../auto-reply/reply/get-reply-from-config.runtime.js")
  >("../auto-reply/reply/get-reply-from-config.runtime.js");
  dispatchInboundMessageMock.mockImplementation((params) =>
    dispatchInboundMessage({ ...params, replyResolver: getReplyFromConfig }),
  );
  let holdInitialization = true;
  const runOperation = workerStore.runSqliteWorkerStoreOperation;
  vi.spyOn(workerStore, "runSqliteWorkerStoreOperation").mockImplementation(
    (store, operation, ...rest) =>
      runOperation(
        store,
        (worker) =>
          operation({
            execute: async (command, options) => {
              const result = await worker.execute(command, options);
              if (holdInitialization && command.type === "session.lifecycle.project") {
                // Keep the real first-turn postimage pending while dispatch reaches its claim guard.
                holdInitialization = false;
                initializationCommitted.resolve();
                await initializationRelease.promise;
              }
              return result;
            },
          }),
        ...rest,
      ),
  );
  const dispatch = request("sessions.dispatch", { key, profileId: "development" });
  let patch: ReturnType<typeof request> | undefined;
  let sending: ReturnType<typeof request> | undefined;
  try {
    await awaitGateBeforeSettlement(
      workspaceEntered.promise,
      dispatch,
      "dispatch skipped workspace",
    );
    sending = request("chat.send", {
      sessionKey: key,
      message: "Start the task",
      idempotencyKey: "queued-first-turn",
    });
    const sent = await sending;
    expect(sent.ok, JSON.stringify(sent.error)).toBe(true);
    await withinTest(initializationCommitted.promise, signal);
    patch = request("sessions.patch", {
      key,
      agentId: "main",
      unread: false,
      expectedMarkedUnreadAt: null,
    });
    workspaceRelease.resolve();
    const result = await dispatch;
    expect(result.ok, JSON.stringify(result.error)).toBe(true);
    expect(result.payload.placement.state).toBe("active");
  } finally {
    workspaceRelease.resolve();
    initializationRelease.resolve();
    turnRelease.resolve();
    await Promise.allSettled([dispatch, patch, sending]);
    await captureSessionControllerSettlement({
      scope: storePath,
      identities: [key, entry.sessionId],
    });
  }
  expect((await patch)?.ok).toBe(true);
  expect(loadSessionEntry({ agentId: "main", sessionKey: key, storePath })).toMatchObject({
    sessionId: entry.sessionId,
    lifecycleRevision: entry.lifecycleRevision,
  });
});

import type { EmbeddedRunAttemptParamsV2 as EmbeddedRunAttemptParams } from "openclaw/plugin-sdk/agent-harness-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { vi } from "vitest";
import type { CodexAppServerClient } from "./client.js";
import type { CodexServerNotification, JsonValue, RpcRequest } from "./protocol.js";
import { CODEX_APP_SERVER_VERSION } from "./version.js";

type ServerRequestHandler = (
  request: RpcRequest,
  signal: AbortSignal,
  setExecutionTimeoutMs?: (timeoutMs: number | null) => void,
) => Promise<JsonValue | undefined> | JsonValue | undefined;
type NotificationHandler = (notification: CodexServerNotification) => Promise<void> | void;

export function userMessage(text: string, timestamp: number) {
  return {
    role: "user" as const,
    content: [{ type: "text" as const, text }],
    timestamp,
  };
}

export function mockCall(mock: unknown, label: string, index = 0): unknown[] {
  const call = (mock as { mock?: { calls?: unknown[][] } }).mock?.calls?.at(index);
  if (!call) {
    throw new Error(`Expected ${label} call ${index + 1}`);
  }
  return call;
}

export function getMockRuntimeIdentity() {
  return { serverVersion: CODEX_APP_SERVER_VERSION };
}

export function createCodexRequestRecorder() {
  const requests: Array<{ method: string; params: unknown }> = [];
  const waiters = new Map<string, ReturnType<typeof createDeferred<void>>>();
  return {
    requests,
    record(this: void, method: string, params: unknown) {
      requests.push({ method, params });
      waiters.get(method)?.resolve();
      waiters.delete(method);
    },
    waitForMethod(this: void, method: string): Promise<void> {
      if (requests.some((entry) => entry.method === method)) {
        return Promise.resolve();
      }
      let pending = waiters.get(method);
      if (!pending) {
        pending = createDeferred<void>();
        waiters.set(method, pending);
      }
      return pending.promise;
    },
  };
}

export function createCronAuthorityCapabilityFixture(
  runId: string,
): NonNullable<EmbeddedRunAttemptParams["cronCreatorAuthorityCapability"]> {
  const abortController = new AbortController();
  return {
    active: true,
    abort: () => abortController.abort(),
    callerOrigin: { kind: "local" },
    grantTokens: new Set<string>(),
    runId,
    signal: abortController.signal,
  };
}

export function codexTestTurnIds(threadId = "thread-1", turnId = "turn-1") {
  return { threadId, turnId };
}

export function buildConnectorPluginApprovalElicitation(overrides: Record<string, unknown> = {}) {
  return {
    ...codexTestTurnIds(),
    serverName: "codex_apps",
    mode: "form",
    message: "Allow Google Calendar to create an event?",
    _meta: {
      codex_approval_kind: "mcp_tool_call",
      source: "connector",
      connector_id: "connector_google_calendar",
      connector_name: "Google Calendar",
      tool_title: "create_event",
    },
    requestedSchema: {
      type: "object",
      properties: {},
    },
    ...overrides,
  };
}

export function mockClientRuntimeMethods(disconnect = new AbortController()) {
  const getServerVersion = () => CODEX_APP_SERVER_VERSION;
  const waitForCloseWork: CodexAppServerClient["waitForCloseWork"] = async () => {};
  const closeAndWait: CodexAppServerClient["closeAndWait"] = async () => {
    disconnect.abort();
    return { exited: true, cleanup: "closed" };
  };
  const protectPrivateTransportSecret =
    vi.fn<CodexAppServerClient["protectPrivateTransportSecret"]>();
  return {
    disconnectSignal: disconnect.signal,
    closeAndWait,
    waitForCloseWork,
    protectPrivateTransportSecret,
    getInstanceId: () => "test-client-1",
    getTransportPid: (): number | undefined => undefined,
    getRuntimeIdentity: () => ({ serverVersion: getServerVersion() }),
    getServerVersion,
  };
}

export function threadStartResult(threadId = "thread-1", cwd = "/tmp/openclaw-codex-test") {
  return {
    thread: {
      id: threadId,
      sessionId: "session-1",
      forkedFromId: null,
      preview: "",
      ephemeral: false,
      modelProvider: "openai",
      createdAt: 1,
      updatedAt: 1,
      status: { type: "idle" },
      path: null,
      cwd,
      projectId: null,
      cliVersion: CODEX_APP_SERVER_VERSION,
      source: "unknown",
      agentNickname: null,
      agentRole: null,
      gitInfo: null,
      name: null,
      turns: [],
    },
    model: "gpt-5.4-codex",
    modelProvider: "openai",
    serviceTier: null,
    cwd,
    instructionSources: [],
    approvalPolicy: "never",
    approvalsReviewer: "user",
    sandbox: { type: "dangerFullAccess" },
    permissionProfile: null,
    reasoningEffort: null,
  };
}

export function turnStartResult(turnId = "turn-1", status = "inProgress") {
  return {
    turn: {
      id: turnId,
      status,
      items: [],
      error: null,
      startedAt: null,
      completedAt: null,
      durationMs: null,
    },
  };
}

export function createFakeCodexAppServerClient(
  requestImpl: (
    method: string,
    params?: unknown,
    options?: NonNullable<Parameters<CodexAppServerClient["request"]>[2]>,
  ) => unknown = async () => undefined,
) {
  const disconnect = new AbortController();
  const notificationHandlers = new Set<NotificationHandler>();
  const requestHandlers = new Set<ServerRequestHandler>();
  const closeHandlers = new Set<(client: CodexAppServerClient) => void>();
  const exitHandlers = new Set<(client: CodexAppServerClient) => void>();
  const notificationHandlerReady = createDeferred<void>();
  const requestHandlerReady = createDeferred<void>();
  let closeError: Error | undefined;
  let exited = false;
  let modelCatalogRevision = 0;
  const request = vi.fn(requestImpl);
  const client = {
    ...mockClientRuntimeMethods(disconnect),
    request,
    addNotificationHandler(handler: NotificationHandler) {
      notificationHandlers.add(handler);
      notificationHandlerReady.resolve();
      return () => notificationHandlers.delete(handler);
    },
    addRequestHandler(handler: ServerRequestHandler) {
      requestHandlers.add(handler);
      requestHandlerReady.resolve();
      return () => requestHandlers.delete(handler);
    },
    addCloseHandler(handler: (client: CodexAppServerClient) => void) {
      closeHandlers.add(handler);
      return () => closeHandlers.delete(handler);
    },
    addTransportExitHandler(handler: (client: CodexAppServerClient) => void) {
      if (exited) {
        handler(client);
        return () => {};
      }
      exitHandlers.add(handler);
      return () => exitHandlers.delete(handler);
    },
    getCloseError: () => closeError,
    getModelCatalogRevision: () => modelCatalogRevision,
  } as unknown as CodexAppServerClient;

  return {
    client,
    notifications: notificationHandlers,
    notificationHandlerReady: notificationHandlerReady.promise,
    requestHandlerReady: requestHandlerReady.promise,
    request,
    requests: requestHandlers,
    async notify(notification: CodexServerNotification) {
      if (notification.method === "account/updated") {
        modelCatalogRevision += 1;
      }
      await Promise.all(
        [...notificationHandlers].map((handler) => Promise.resolve(handler(notification))),
      );
    },
    async handleServerRequest(
      this: void,
      serverRequest: RpcRequest,
      signal = new AbortController().signal,
      setExecutionTimeoutMs?: (timeoutMs: number | null) => void,
    ) {
      for (const handler of requestHandlers) {
        const result = await handler(serverRequest, signal, setExecutionTimeoutMs);
        if (result !== undefined) {
          return result;
        }
      }
      return undefined;
    },
    close(this: void, error?: Error) {
      closeError = error;
      disconnect.abort();
      for (const handler of closeHandlers) {
        handler(client);
      }
      exited = true;
      for (const handler of exitHandlers) {
        handler(client);
      }
    },
  };
}

export function rateLimitsUpdated(resetsAt: number): CodexServerNotification {
  return {
    method: "account/rateLimits/updated",
    params: {
      rateLimits: {
        limitId: "codex",
        limitName: "Codex",
        primary: { usedPercent: 100, windowDurationMins: 300, resetsAt },
        secondary: null,
        credits: null,
        planType: "plus",
        rateLimitReachedType: "rate_limit_reached",
      },
    },
  };
}

export function nativeCommandItem(
  id: string,
  status: "inProgress" | "completed",
  durationMs: number | null,
) {
  return {
    type: "commandExecution",
    id,
    command: "git status --short",
    cwd: "/tmp/workspace",
    processId: null,
    source: "agent",
    status,
    commandActions: [],
    aggregatedOutput: status === "completed" ? "" : null,
    exitCode: status === "completed" ? 0 : null,
    durationMs,
  };
}

export function disabledMcpServerStatus(name: string) {
  return {
    name,
    serverInfo: null,
    tools: {},
    resources: [],
    resourceTemplates: [],
    authStatus: "unsupported",
  };
}

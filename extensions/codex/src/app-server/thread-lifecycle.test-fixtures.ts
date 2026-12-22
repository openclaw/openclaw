import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { EmbeddedRunAttemptParamsV2 as EmbeddedRunAttemptParams } from "openclaw/plugin-sdk/agent-harness-runtime";
import { AuthStorage, ModelRegistry } from "openclaw/plugin-sdk/agent-sessions";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { onTestFinished, vi } from "vitest";
import { CodexAppServerClient, CodexAppServerRpcError } from "./client.js";
import {
  createCodexRequestRecorder,
  threadStartResult as nativeThreadStartResult,
} from "./codex-app-server.test-fixtures.js";
import type { CodexAppServerRuntimeOptions } from "./config.js";
import { createCodexTestHostCapabilities } from "./host-capability.test-support.js";
import { buildCodexProjectDocThreadConfig } from "./project-doc-thread-config.js";
import {
  isJsonObject,
  isRpcResponse,
  type RpcRequest,
  type RpcResponse,
  type CodexServerNotification,
  type CodexConfigReadResponse,
  type JsonObject,
} from "./protocol.js";
import {
  registerCodexTestSessionIdentity,
  testCodexAppServerBindingStore,
} from "./session-binding.test-helpers.js";
import {
  getLeasedSharedCodexAppServerClient,
  releaseLeasedSharedCodexAppServerClient,
  type CodexAppServerClientOptions,
} from "./shared-client.js";
import { createClientHarness, createCodexTestModel } from "./test-support.js";
import { startOrResumeThread as startOrResumeThreadImpl } from "./thread-lifecycle-run.js";

export { createCodexRuntimePlanFixture } from "./test-support.js";

export function createLifecycleRequest(
  respond: (method: string, requestParams?: unknown) => Promise<unknown>,
) {
  return vi.fn((method: string, requestParams?: unknown) => {
    if (method === "config/read") {
      return Promise.resolve({ config: {}, origins: {}, layers: [] });
    }
    if (method === "configRequirements/read") {
      return Promise.resolve({ requirements: null });
    }
    return respond(method, requestParams);
  });
}

export const DEFAULT_CODEX_RUNTIME_THREAD_CONFIG = {
  "features.reasoning_effort_override": true,
  project_doc_max_bytes: 131_072,
  "features.tool_suggest": false,
  "features.recommended_plugins": false,
  "features.goals": false,
  "tools.update_plan.enabled": false,
  "features.code_mode": true,
  "features.code_mode_only": false,
  "features.shell_tool": true,
  "features.apply_patch_streaming_events": true,
  suppress_unstable_features_warning: true,
  "features.standalone_web_search": false,
  web_search: "cached",
} as const;

export function nativeQuestionConfigFixture(enabled: boolean | undefined): CodexConfigReadResponse {
  const metadata = {
    name: { type: "user" as const, file: "/synthetic/codex/config.toml", profile: null },
    version: "question-config",
  };
  const config: JsonObject =
    enabled === undefined ? {} : { tools: { experimental_request_user_input: { enabled } } };
  return {
    // The typed tools projection omits this key; the winning raw layer retains it.
    config: { tools: { web_search: null } },
    origins:
      enabled === undefined ? {} : { "tools.experimental_request_user_input.enabled": metadata },
    layers: [
      { ...metadata, config },
      {
        name: { type: "project", dotCodexFolder: "/synthetic/untrusted/.codex" },
        version: "disabled-question-config",
        config: { tools: { experimental_request_user_input: { enabled: true } } },
        disabledReason: "Project is not trusted",
      },
    ],
  };
}

type NativeFixtureThread = {
  response: Record<string, unknown>;
  thread: Record<string, unknown>;
  loaded: boolean;
  subscribed: boolean;
};

export function readEmptyNativeConfig(method: string) {
  if (method === "config/read") {
    return { config: {}, origins: {}, layers: [] };
  }
  if (method === "configRequirements/read") {
    return { requirements: null };
  }
  throw new Error(`unexpected method: ${method}`);
}

/** A synthetic native server, not a client mock: requests still cross the real wire and guards. */
export function createCodexLifecycleHarness(options: {
  respond: (method: string, params?: unknown) => unknown;
  codexHome?: string;
  persistedThreads?: Array<string | ReturnType<typeof nativeThreadStartResult>>;
  unsubscribe?: (threadId: string) => unknown;
}) {
  const threads = new Map<string, NativeFixtureThread>();
  const writtenRequests = createCodexRequestRecorder();
  const serverResponses = new Map<
    string | number,
    ReturnType<typeof createDeferred<RpcResponse>>
  >();
  const remember = (response: unknown, loaded: boolean, subscribed: boolean) => {
    if (
      !isJsonObject(response) ||
      !isJsonObject(response.thread) ||
      typeof response.thread.id !== "string"
    ) {
      throw new Error("Native lifecycle fixture requires an explicit thread response");
    }
    const entry: NativeFixtureThread = {
      response,
      thread: response.thread,
      loaded,
      subscribed,
    };
    threads.set(response.thread.id, entry);
  };
  for (const thread of options.persistedThreads ?? []) {
    remember(typeof thread === "string" ? nativeThreadStartResult(thread) : thread, false, false);
  }
  const dispatch = async (request: RpcRequest) => {
    const params = isJsonObject(request.params) ? request.params : {};
    const threadId = typeof params.threadId === "string" ? params.threadId : "";
    const current = threads.get(threadId);
    if (request.method === "initialize") {
      return {
        userAgent: "codex-cli/0.151.0",
        ...(options.codexHome ? { codexHome: options.codexHome } : {}),
      };
    }
    if (request.method === "thread/start") {
      const response = await options.respond(request.method, request.params);
      remember(response, true, true);
      return response;
    }
    if (request.method === "thread/read") {
      if (!current) {
        throw new CodexAppServerRpcError(
          { code: -32_600, message: `thread not loaded: ${threadId}` },
          request.method,
        );
      }
      return {
        thread: {
          ...current.thread,
          status: current.loaded ? current.thread.status : { type: "notLoaded" },
        },
      };
    }
    if (request.method === "thread/unsubscribe") {
      const response = options.unsubscribe
        ? await options.unsubscribe(threadId)
        : {
            status: !current?.loaded
              ? "notLoaded"
              : current.subscribed
                ? "unsubscribed"
                : "notSubscribed",
          };
      if (current && isJsonObject(response) && response.status === "notLoaded") {
        current.loaded = false;
        current.subscribed = false;
      } else if (
        current &&
        isJsonObject(response) &&
        (response.status === "unsubscribed" || response.status === "notSubscribed")
      ) {
        current.subscribed = false;
        current.loaded = false;
        harness.send({
          method: "thread/status/changed",
          params: { threadId, status: { type: "notLoaded" } },
        });
        harness.send({ method: "thread/closed", params: { threadId } });
      }
      return response;
    }
    if (request.method === "thread/resume") {
      if (!current) {
        throw new Error(`Unseeded synthetic native resume: ${threadId}`);
      }
      // External native servers may retain unsubscribed idle threads until resume.
      if (
        current.loaded &&
        !current.subscribed &&
        isJsonObject(current.thread.status) &&
        current.thread.status.type === "idle" &&
        current.thread.canAcceptDirectInput !== false &&
        (params.config !== undefined ||
          params.developerInstructions !== undefined ||
          params.baseInstructions !== undefined)
      ) {
        current.loaded = false;
        harness.send({
          method: "thread/status/changed",
          params: { threadId, status: { type: "notLoaded" } },
        });
      }
      const response = await options.respond(request.method, request.params);
      if (current.loaded) {
        current.subscribed = true;
        return current.response;
      }
      remember(response, true, true);
      return response;
    }
    if (request.method === "thread/inject_items") {
      if (!current?.loaded || !current.subscribed) {
        throw new Error(`Synthetic injection requires a loaded subscription: ${threadId}`);
      }
      return {};
    }
    return await options.respond(request.method, request.params);
  };
  const harness = createClientHarness({
    onWrite: (line, send) => {
      const request = JSON.parse(line) as RpcRequest | RpcResponse;
      if (isRpcResponse(request)) {
        serverResponses.get(request.id)?.resolve(request);
        return;
      }
      if (request.id === undefined || typeof request.method !== "string") {
        return;
      }
      writtenRequests.record(request.method, request.params);
      void dispatch(request).then(
        (result) => send({ id: request.id, result }),
        (error: unknown) =>
          send({
            id: request.id,
            error: {
              code: error instanceof CodexAppServerRpcError ? error.code : -32603,
              message: error instanceof Error ? error.message : String(error),
              ...(error instanceof CodexAppServerRpcError ? { data: error.data } : {}),
            },
          }),
      );
    },
  });
  return Object.assign(harness, {
    request: vi.spyOn(harness.client, "request"),
    waitForMethod: writtenRequests.waitForMethod,
    handleServerRequest: async (incoming: {
      id: string | number;
      method: string;
      params?: unknown;
    }) => {
      const pending = createDeferred<RpcResponse>();
      serverResponses.set(incoming.id, pending);
      try {
        harness.send(incoming);
        const response = await pending.promise;
        if (response.error) {
          throw new Error("Synthetic server request rejected", { cause: response.error });
        }
        return response.result;
      } finally {
        serverResponses.delete(incoming.id);
      }
    },
    seed: (
      response: unknown,
      state: { loaded: boolean; subscribed: boolean } = { loaded: false, subscribed: false },
    ) => remember(response, state.loaded, state.subscribed),
    notify: (notification: CodexServerNotification) => {
      const params = isJsonObject(notification.params) ? notification.params : {};
      const current =
        typeof params.threadId === "string" ? threads.get(params.threadId) : undefined;
      if (current && notification.method === "turn/completed") {
        current.thread.status = { type: "idle" };
      }
      if (current && notification.method === "thread/closed") {
        current.loaded = false;
        current.subscribed = false;
      }
      harness.send(notification);
    },
    endTurn: (threadId: string) => harness.client.request("thread/unsubscribe", { threadId }),
  });
}

/** Turn notifications and server requests use the same real client as lifecycle handoffs. */
export function createCodexLifecycleTurnHarness(
  params: Parameters<typeof createCodexLifecycleHarness>[0] & {
    agentDir: string;
  },
) {
  const wire = createCodexLifecycleHarness(params);
  const { client, request } = wire;
  const { requests, record } = createCodexRequestRecorder();
  const nativeRequest = CodexAppServerClient.prototype.request.bind(client);
  request.mockImplementation((method, requestParams, options) => {
    if (method !== "initialize") {
      record(method, requestParams);
    }
    return nativeRequest(method, requestParams, options);
  });
  vi.spyOn(CodexAppServerClient, "start").mockResolvedValue(client);
  // Authentication is outside this lifecycle fixture; the caller still observes
  // its requested selection before acquiring this credential-free physical owner.
  const acquire = async (options?: CodexAppServerClientOptions) =>
    await getLeasedSharedCodexAppServerClient({
      ...options,
      startOptions: {
        transport: "stdio",
        command: process.execPath,
        args: ["app-server"],
        headers: {},
      },
      agentDir: params.agentDir,
      authProfileId: null,
      preparedAuth: undefined,
      authRequirement: undefined,
      config: {},
    });
  onTestFinished(async () => {
    await client.closeAndWait();
  });
  const pendingNotifications = new Set<Promise<unknown>>();
  const registerNotification = client.addNotificationHandler.bind(client);
  vi.spyOn(client, "addNotificationHandler").mockImplementation((handler) =>
    registerNotification((notification) => {
      const pending = Promise.resolve(handler(notification));
      pendingNotifications.add(pending);
      void pending.then(
        () => pendingNotifications.delete(pending),
        () => pendingNotifications.delete(pending),
      );
      return pending;
    }),
  );
  const notify = async (notification: CodexServerNotification) => {
    wire.notify(notification);
    await Promise.all(pendingNotifications);
  };
  return {
    acquire,
    client,
    request,
    requests,
    writes: wire.writes,
    waitForMethod: wire.waitForMethod,
    notify,
    handleServerRequest: wire.handleServerRequest,
    completeTurn: async ({ threadId, turnId }: { threadId: string; turnId: string }) => {
      await notify({
        method: "turn/completed",
        params: { threadId, turn: { id: turnId, status: "completed", items: [] } },
      });
    },
    close: () => client.close(),
  };
}

export async function createLeasedCodexLifecycleHarness(
  options: Parameters<typeof createCodexLifecycleHarness>[0] & { agentDir: string },
) {
  const harness = createCodexLifecycleHarness(options);
  const start = vi.spyOn(CodexAppServerClient, "start").mockResolvedValueOnce(harness.client);
  const acquireOptions: CodexAppServerClientOptions = {
    startOptions: {
      transport: "stdio",
      command: process.execPath,
      args: ["app-server"],
      headers: {},
    },
    agentDir: options.agentDir,
    authProfileId: null,
    config: {},
  };
  try {
    await getLeasedSharedCodexAppServerClient(acquireOptions);
  } finally {
    start.mockRestore();
  }
  harness.request.mockClear();
  onTestFinished(async () => {
    releaseLeasedSharedCodexAppServerClient(harness.client);
    await harness.client.closeAndWait();
  });
  return Object.assign(harness, { acquireOptions });
}

type ThreadLifecycleTestHostCapability = {
  capabilities: EmbeddedRunAttemptParams["hostCapabilities"];
  close: () => void;
};

const activeHostCapabilities = new Set<ThreadLifecycleTestHostCapability>();

function createTrackedThreadLifecycleHostCapability(): ThreadLifecycleTestHostCapability {
  let active = true;
  const assertActive = () => {
    if (!active) {
      throw new Error("thread lifecycle test host capability is no longer active");
    }
  };
  const capabilities: EmbeddedRunAttemptParams["hostCapabilities"] = Object.freeze({
    kind: "agent-harness-host-capability",
    version: 1,
    assertActive,
    retainSourceAuthority: () => {
      assertActive();
      return undefined;
    },
    bindToolSurface: (tools) => {
      assertActive();
      return tools.map((tool) => {
        const execute = tool.execute;
        return {
          ...tool,
          execute: async (...args) => {
            assertActive();
            return await execute(...args);
          },
        };
      });
    },
    runBeforeToolCall: async (request) => {
      assertActive();
      return { blocked: false, params: request.params };
    },
    requestApproval: async () => {
      assertActive();
      return undefined;
    },
    waitForApproval: async () => {
      assertActive();
      return undefined;
    },
  });
  return {
    capabilities,
    close: () => {
      active = false;
    },
  };
}

export function twoStartsThenResumeMethods(preflightMethods: readonly string[]): string[] {
  return [
    ...preflightMethods,
    "thread/start",
    "thread/unsubscribe",
    ...preflightMethods,
    "thread/start",
    "thread/unsubscribe",
    ...preflightMethods,
    "thread/read",
    "thread/resume",
  ];
}

export type CodexAttemptThreadInput = Omit<
  Parameters<typeof startOrResumeThreadImpl>[0],
  "bindingStore" | "params"
> & { params: EmbeddedRunAttemptParams };

const clientsWithEmptySkillCatalog = new WeakSet<CodexAppServerClient>();

/** Keeps lifecycle-only tests independent from native skill catalog contents. */
function stubEmptyCodexSkillCatalog(client: CodexAppServerClient): void {
  if (clientsWithEmptySkillCatalog.has(client)) {
    return;
  }
  const request = client.request.bind(client);
  client.request = ((
    method: string,
    params?: unknown,
    options?: Parameters<CodexAppServerClient["request"]>[2],
  ) =>
    method === "skills/list"
      ? Promise.resolve({ data: [] })
      : request(method, params, options)) as CodexAppServerClient["request"];
  if (typeof client.addNotificationHandler !== "function") {
    client.addNotificationHandler = () => () => undefined;
  }
  if (typeof client.getInstanceId !== "function") {
    const instanceId = randomUUID();
    client.getInstanceId = () => instanceId;
  }
  clientsWithEmptySkillCatalog.add(client);
}

/** Full-attempt fixtures register their transcript identity; cold session preparation has no transcript. */
function startOrResumeAttemptThread(params: CodexAttemptThreadInput) {
  registerCodexTestSessionIdentity(
    params.params.sessionFile,
    params.params.sessionId,
    params.params.sessionKey,
  );
  return startOrResumeThreadImpl({ ...params, bindingStore: testCodexAppServerBindingStore });
}

export function startOrResumeAttemptThreadWithoutSkills(params: CodexAttemptThreadInput) {
  stubEmptyCodexSkillCatalog(params.client);
  return startOrResumeAttemptThread(params);
}

export function startOrResumeThreadWithEmptySkillCatalog(
  params: Parameters<typeof startOrResumeThreadImpl>[0],
) {
  stubEmptyCodexSkillCatalog(params.client);
  return startOrResumeThreadImpl(params);
}

export function startOrResumeThreadWithoutSkills(
  params: Omit<Parameters<typeof startOrResumeThreadImpl>[0], "bindingStore">,
) {
  return startOrResumeThreadWithEmptySkillCatalog({
    signal: new AbortController().signal,
    ...params,
    bindingStore: testCodexAppServerBindingStore,
  });
}

export function startOrResumeThread(
  params: Omit<Parameters<typeof startOrResumeThreadImpl>[0], "bindingStore">,
) {
  return startOrResumeThreadImpl({
    signal: new AbortController().signal,
    ...params,
    bindingStore: testCodexAppServerBindingStore,
  });
}

export function threadStartResult(threadId = "thread-1"): Record<string, unknown> {
  const result = nativeThreadStartResult(threadId, "/tmp");
  return { ...result, thread: { ...result.thread, cliVersion: "0.149.0" } };
}

export function threadResumeResult(threadId = "thread-existing"): Record<string, unknown> {
  return threadStartResult(threadId);
}

export async function writeNativeCatalogFixture(
  rolloutPath: string,
  threadId: string,
  dynamicTools: unknown,
) {
  await fs.mkdir(path.dirname(rolloutPath), { recursive: true });
  await fs.writeFile(
    rolloutPath,
    `${JSON.stringify({ type: "session_meta", payload: { id: threadId, dynamic_tools: dynamicTools } })}\n`,
  );
}

export function createAppServerOptions(): CodexAppServerRuntimeOptions {
  return {
    start: {
      transport: "stdio",
      command: "codex",
      args: ["app-server"],
      headers: {},
    },
    codeModeOnly: false,
    requestTimeoutMs: 60_000,
    approvalPolicy: "never",
    approvalsReviewer: "user",
    sandbox: "workspace-write",
  } as unknown as CodexAppServerRuntimeOptions;
}

export function createThreadRequestAppServerOptions(): CodexAppServerRuntimeOptions {
  return {
    start: createAppServerOptions().start,
    approvalPolicy: "on-request",
    approvalsReviewer: "user",
    sandbox: "workspace-write",
  } as unknown as CodexAppServerRuntimeOptions;
}

export function createParams(
  sessionFile: string,
  workspaceDir: string,
  configOverrides?: EmbeddedRunAttemptParams["config"],
): EmbeddedRunAttemptParams {
  const host = createTrackedThreadLifecycleHostCapability();
  activeHostCapabilities.add(host);
  const authStorage = AuthStorage.inMemory();
  return {
    hostCapabilities: host.capabilities,
    prompt: "hello",
    sessionId: "session-1",
    sessionKey: "agent:main:session-1",
    sessionFile,
    workspaceDir,
    runId: "run-1",
    provider: "codex",
    modelId: "gpt-5.4-codex",
    model: createCodexTestModel("codex"),
    thinkLevel: "medium",
    disableTools: true,
    timeoutMs: 5_000,
    authStorage,
    authProfileStore: { version: 1, profiles: {} },
    modelRegistry: ModelRegistry.inMemory(authStorage),
    config: configOverrides,
  };
}

export function resetThreadLifecycleTestFixtures(): void {
  for (const host of activeHostCapabilities) {
    host.close();
  }
  activeHostCapabilities.clear();
}

export function setCodexTestModelSupportsTools(
  params: EmbeddedRunAttemptParams,
  supportsTools: boolean,
): void {
  params.model = {
    ...params.model,
    compat: { ...params.model.compat, supportsTools },
  } as EmbeddedRunAttemptParams["model"] & { compat: { supportsTools: boolean } };
}

export function createThreadRequestAttemptParams(params: {
  provider: string;
  authProfileId?: string;
  authProfileType?: "oauth" | "api_key";
  authProfileProvider?: string;
  authProfileProviders?: Record<string, string>;
  runtimeExternalProfileIds?: string[];
  bootstrapContextMode?: "full" | "lightweight";
  bootstrapContextRunKind?: "default" | "heartbeat" | "cron";
  images?: EmbeddedRunAttemptParams["images"];
  modelId?: string;
}): EmbeddedRunAttemptParams {
  const authProfileProviders =
    params.authProfileProviders ??
    (params.authProfileId
      ? { [params.authProfileId]: params.authProfileProvider ?? "openai" }
      : {});
  const authProfileType = params.authProfileType ?? "oauth";
  return {
    hostCapabilities: createCodexTestHostCapabilities(),
    provider: params.provider,
    modelId: params.modelId ?? "gpt-5.4",
    prompt: "test prompt",
    authProfileId: params.authProfileId,
    ...(params.bootstrapContextMode ? { bootstrapContextMode: params.bootstrapContextMode } : {}),
    ...(params.bootstrapContextRunKind
      ? { bootstrapContextRunKind: params.bootstrapContextRunKind }
      : {}),
    ...(params.images ? { images: params.images } : {}),
    authProfileStore: {
      version: 1,
      profiles: Object.fromEntries(
        Object.entries(authProfileProviders).map(([profileId, provider]) => [
          profileId,
          authProfileType === "api_key"
            ? {
                type: "api_key" as const,
                provider,
                key: "sk-test",
              }
            : {
                type: "oauth" as const,
                provider,
                access: "access-token",
                refresh: "refresh-token",
                expires: Date.now() + 60_000,
              },
        ]),
      ),
      ...(params.runtimeExternalProfileIds
        ? { runtimeExternalProfileIds: params.runtimeExternalProfileIds }
        : {}),
    },
  } as EmbeddedRunAttemptParams;
}

export function authoredProjectDocConfig(projectDocMaxBytes: number) {
  return buildCodexProjectDocThreadConfig(undefined, {
    config: { project_doc_max_bytes: projectDocMaxBytes },
    origins: {
      project_doc_max_bytes: {
        name: { type: "user", file: "/codex/config.toml", profile: null },
        version: "sha256:authored-budget",
      },
    },
    layers: [],
  });
}

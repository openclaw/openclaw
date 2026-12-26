import fs from "node:fs/promises";
import path from "node:path";
import type { AuthProfileStore } from "openclaw/plugin-sdk/agent-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";
import { resolveTimerTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import { resolvePreferredOpenClawTmpDir, withTempWorkspace } from "openclaw/plugin-sdk/temp-path";
import { parse as parseToml } from "smol-toml";
import {
  CODEX_APP_SERVER_INTERRUPT_TIMEOUT_MS,
  closeCodexStartupClientBestEffort,
  interruptCodexTurnAndWaitBestEffort,
  unsubscribeCodexThreadBestEffort,
} from "./attempt-client-cleanup.js";
import type { CodexAppServerAuthRequirement, CodexAppServerPreparedAuth } from "./auth-types.js";
import { assertCodexPrivateHookIsolation } from "./bounded-hook-policy.js";
import { isCodexOutputSchemaUnsupported } from "./bounded-turn-output-schema.js";
import type { CodexAppServerClient } from "./client.js";
import {
  resolveCodexAppServerRuntimeOptions,
  type CodexAppServerStartOptions,
  type CodexPluginConfig,
} from "./config.js";
import { createCodexElicitationResponse } from "./elicitation-response.js";
import { CodexEphemeralTurn } from "./ephemeral-turn.js";
import type { CodexUsageProjection } from "./event-projector-usage.js";
import type { CodexInferenceStreamParams } from "./inference-context.js";
import { CODEX_INFERENCE_GENERATION_KEY } from "./inference-metadata.js";
import { readCodexAppServerConfigOptions, resolveCodexPrivateLauncher } from "./launch-args.js";
import { readModelListResult, type CodexAppServerModel } from "./models.js";
import { mergeCodexThreadConfigs } from "./plugin-thread-config.js";
import {
  assertCodexThreadStartResponse,
  assertCodexTurnStartResponse,
  readCodexErrorNotification,
} from "./protocol-validators.js";
import type {
  CodexThreadItem,
  CodexThreadStartParams,
  CodexTurnStartParams,
  CodexUserInput,
  JsonObject,
  JsonValue,
} from "./protocol.js";
import { resolveCodexAppServerReasoningEffort } from "./reasoning-effort.js";
import { CodexAppServerRpcError, codexPrewriteRejectionCause } from "./rpc-error.js";
import {
  assertCodexManagedRequirementsDoNotOverrideToolPolicy,
  attestCodexRestrictedToolSurfaceMcpServersDisabled,
  buildCodexRuntimeThreadConfig,
  buildCodexRingZeroThreadConfigPatch,
  readCodexInheritedMcpServerNames,
} from "./thread-requests.js";
import { buildCodexPromptErrorRuntime, resolveCodexPromptError } from "./usage-limit-error.js";

const loadInferenceRouting = createLazyRuntimeModule(() => import("./inference-routing.js"));

const loadSharedClient = createLazyRuntimeModule(() => import("./shared-client.js"));

const CODEX_APP_SERVER_ARGS_ENV_KEY = "OPENCLAW_CODEX_APP_SERVER_ARGS";
const CODEX_BOUNDED_THREAD_CONFIG: JsonObject = {
  "agents.enabled": false,
  "features.multi_agent": false,
  "features.multi_agent_v2": false,
  "features.apps": false,
  "features.plugins": false,
  "features.image_generation": false,
  "features.standalone_web_search": false,
  web_search: "disabled",
};
const CODEX_PRIVATE_BOUNDED_THREAD_CONFIG: JsonObject = {
  "features.hooks": false,
  project_root_markers: [],
  notify: [],
};
const CODEX_SETTLED_FINALIZER_THREAD_CONFIG: JsonObject = {
  "skills.include_instructions": false,
  include_environment_context: false,
};

export type CodexBoundedTurnOptions = {
  pluginConfig?: CodexPluginConfig;
};

type CodexBoundedTurnResult = {
  text: string;
  items: CodexThreadItem[];
  submittedInput: CodexUserInput[];
  model: string;
  nativeSelection: { model: string; modelProvider?: string | null };
  managedHooksEnabled: boolean;
  usage?: CodexUsageProjection["usage"];
};

type CodexBoundedTurnModelSelection = { mode: "required"; id: string } | { mode: "live-default" };

class CodexBoundedTurnNeedsDedicatedClient extends Error {}

class CodexBoundedTurnTimeoutError extends Error {
  override name = "TimeoutError";

  constructor(
    taskLabel: string,
    readonly timeoutMs: number,
  ) {
    const bound = timeoutMs % 1_000 === 0 ? `${timeoutMs / 1_000}s` : `${timeoutMs}ms`;
    super(`codex app-server ${taskLabel} turn timed out after ${bound}`);
  }
}

type CodexBoundedTurnParams = {
  config?: OpenClawConfig;
  model: CodexBoundedTurnModelSelection;
  modelProvider?: string;
  profile?: string;
  preparedAuth?: CodexAppServerPreparedAuth;
  authRequirement?: CodexAppServerAuthRequirement;
  timeoutMs: number;
  thinkLevel?: Parameters<typeof resolveCodexAppServerReasoningEffort>[0]["thinkLevel"];
  supportedReasoningEfforts?: readonly string[];
  streamParams?: CodexInferenceStreamParams;
  signal?: AbortSignal;
  assertCurrent?: () => void;
  agentDir?: string;
  authProfileStore?: AuthProfileStore;
  options: CodexBoundedTurnOptions;
  taskLabel: string;
  launchReason?: string;
  launchAdmission?: CodexAppServerStartOptions["boundedTurnAdmission"];
  privateClientScope?: readonly (string | undefined)[];
  developerInstructions: string;
  input: CodexUserInput[];
  outputSchema?: JsonObject;
  requiredModalities: string[];
  isolation: "configured-transport" | "private-stdio";
  threadConfig?: JsonObject;
  historyItems?: JsonValue[];
  requireNoExternalCapabilities?: boolean;
  requireInferenceRoute?: boolean;
  allowEmptyText?: boolean;
};

export async function runBoundedCodexAppServerTurn(
  params: CodexBoundedTurnParams,
  originalTiming?: { deadline: number; timeoutMs: number },
): Promise<CodexBoundedTurnResult> {
  params.assertCurrent?.();
  const appServer = resolveCodexAppServerRuntimeOptions({
    pluginConfig: params.options.pluginConfig,
    managedCommandOrder: params.isolation === "private-stdio" ? "package-first" : undefined,
  });
  if (params.isolation === "configured-transport") {
    return await runBoundedCodexAppServerTurnInWorkspace(params, appServer, {
      cwd: params.agentDir?.trim() || process.cwd(),
    });
  }
  if (appServer.start.transport !== "stdio") {
    throw new Error("Bounded Codex turns require stdio transport so native tools can be isolated.");
  }
  const timeoutMs = resolveTimerTimeoutMs(params.timeoutMs, 100, 100);
  const timing = originalTiming ?? { deadline: performance.now() + timeoutMs, timeoutMs };
  return await withTempWorkspace(
    {
      rootDir: resolvePreferredOpenClawTmpDir(),
      prefix: "codex-bounded-turn-",
    },
    async (workspace) => {
      const cwd = path.join(workspace.dir, "workspace");
      await fs.mkdir(cwd);
      if (params.privateClientScope) {
        try {
          return await runBoundedCodexAppServerTurnInWorkspace(
            params,
            appServer,
            { cwd },
            timing,
            params.privateClientScope,
          );
        } catch (error) {
          if (!(error instanceof CodexBoundedTurnNeedsDedicatedClient)) {
            throw error;
          }
        }
      }
      const codexHome = path.join(workspace.dir, "codex-home");
      await fs.mkdir(codexHome);
      return await runBoundedCodexAppServerTurnInWorkspace(
        params,
        appServer,
        { codexHome, cwd },
        timing,
      );
    },
  );
}

async function runBoundedCodexAppServerTurnInWorkspace(
  params: CodexBoundedTurnParams,
  appServer: ReturnType<typeof resolveCodexAppServerRuntimeOptions>,
  workspace: { codexHome?: string; cwd: string },
  timing?: { deadline: number; timeoutMs: number },
  privateWorkspaceScope?: readonly (string | undefined)[],
): Promise<CodexBoundedTurnResult> {
  const totalTimeoutMs = timing?.timeoutMs ?? resolveTimerTimeoutMs(params.timeoutMs, 100, 100);
  const timeoutError = new CodexBoundedTurnTimeoutError(params.taskLabel, totalTimeoutMs);
  const deadline = timing?.deadline ?? performance.now() + totalTimeoutMs;
  const timeoutMs = deadline - performance.now();
  if (timeoutMs <= 0) {
    throw timeoutError;
  }
  params.assertCurrent?.();
  const agentDir = params.agentDir?.trim() || undefined;
  const startOptions =
    workspace.codexHome || privateWorkspaceScope
      ? buildPrivateCodexAppServerStartOptions(
          appServer.start,
          workspace.codexHome ? workspace : {},
          params.requireNoExternalCapabilities === true,
        )
      : appServer.start;
  let scopeWithCatalog = privateWorkspaceScope;
  if (privateWorkspaceScope) {
    const catalog = readCodexAppServerConfigOptions(startOptions.args).findLast(
      ({ value }) => value && /^\s*model_catalog_json\s*=/u.test(value),
    )?.value;
    if (catalog) {
      const catalogPath: unknown = parseToml(catalog).model_catalog_json;
      if (typeof catalogPath === "string") {
        const stat = await fs.stat(catalogPath).catch(() => undefined);
        scopeWithCatalog = [
          ...privateWorkspaceScope,
          stat
            ? JSON.stringify([stat.dev, stat.ino, stat.ctimeMs, stat.mtimeMs, stat.size])
            : "missing",
        ];
      }
    }
  }
  const authSelection = params.preparedAuth
    ? { preparedAuth: params.preparedAuth }
    : { authProfileId: params.profile };
  const clientOptions = {
    startOptions: {
      ...startOptions,
      launchReason: params.launchReason ?? params.taskLabel.replaceAll(" ", "-"),
      boundedTurnAdmission: params.launchAdmission ?? "unspecified",
    },
    ...authSelection,
    authRequirement: params.authRequirement,
    agentDir,
    config: params.config,
    timeoutMs,
    assertCurrent: params.assertCurrent,
    ...(params.signal ? { abandonSignal: params.signal } : {}),
  };
  const shared = await loadSharedClient();
  const client = await (privateWorkspaceScope
    ? shared.getLeasedSharedCodexAppServerClient({
        ...clientOptions,
        privateWorkspaceScope: scopeWithCatalog,
        authProfileStore: params.authProfileStore,
      })
    : shared.createIsolatedCodexAppServerClient({
        ...clientOptions,
        authProfileStore: params.authProfileStore,
      }));
  const abortController = new AbortController();
  let releaseInferenceContext: (() => void) | undefined;
  let activeThreadId: string | undefined;
  let activeTurnId = "";
  let interruptPromise: Promise<boolean> | undefined;
  let retireClient = false;
  const requestInterrupt = () => {
    if (
      !activeThreadId ||
      interruptPromise ||
      (privateWorkspaceScope && !activeTurnId && !retireClient)
    ) {
      return;
    }
    interruptPromise = interruptCodexTurnAndWaitBestEffort(client, {
      threadId: activeThreadId,
      turnId: activeTurnId,
      timeoutMs: CODEX_APP_SERVER_INTERRUPT_TIMEOUT_MS,
    });
  };
  const abortRun = (reason: unknown) => {
    abortController.abort(reason);
    requestInterrupt();
  };
  const abortFromCaller = () => abortRun(params.signal?.reason ?? "aborted");
  if (params.signal?.aborted) {
    abortFromCaller();
  } else {
    params.signal?.addEventListener("abort", abortFromCaller, { once: true });
  }
  const remainingRunMs = deadline - performance.now();
  if (remainingRunMs <= 0) {
    abortRun(timeoutError);
  }
  const timeout = setTimeout(() => abortRun(timeoutError), Math.max(1, remainingRunMs));
  timeout.unref?.();
  let fallbackInput: CodexUserInput[];
  const requestOptions = {
    timeoutMs,
    signal: abortController.signal,
    assertCurrent: params.assertCurrent,
  };
  const requestStart = async <T>(
    method: "thread/start" | "turn/start",
    payload: CodexThreadStartParams | CodexTurnStartParams,
    validate: (response: unknown) => T,
  ): Promise<T> => {
    if (!privateWorkspaceScope) {
      return validate(await client.request<unknown>(method, payload, requestOptions));
    }
    abortController.signal.throwIfAborted();
    const startupWait = new AbortController();
    let abortTimer: NodeJS.Timeout | undefined;
    const stopWaitingAfterGrace = () => {
      abortTimer = setTimeout(
        () => startupWait.abort(abortController.signal.reason),
        CODEX_APP_SERVER_INTERRUPT_TIMEOUT_MS,
      );
      abortTimer.unref?.();
    };
    abortController.signal.addEventListener("abort", stopWaitingAfterGrace, { once: true });
    try {
      const response = await client.request<unknown>(method, payload, {
        timeoutMs:
          Math.max(1, deadline - performance.now()) + CODEX_APP_SERVER_INTERRUPT_TIMEOUT_MS,
        signal: startupWait.signal,
        assertCurrent: () => {
          abortController.signal.throwIfAborted();
          params.assertCurrent?.();
        },
      });
      return validate(response);
    } catch (error) {
      const cause = codexPrewriteRejectionCause(error);
      if (
        cause === error &&
        !(cause instanceof CodexAppServerRpcError) &&
        !(error instanceof Error && "mayHaveWritten" in error && error.mayHaveWritten === false)
      ) {
        retireClient = true;
      }
      throw error;
    } finally {
      clearTimeout(abortTimer);
      abortController.signal.removeEventListener("abort", stopWaitingAfterGrace);
    }
  };
  try {
    params.assertCurrent?.();
    const codexHome = privateWorkspaceScope
      ? shared.readCodexAppServerClientHome(client)
      : workspace.codexHome;
    if (privateWorkspaceScope && !codexHome) {
      retireClient = true;
      throw new Error("Codex bounded client has no private home.");
    }
    const modelSelection = await resolveCodexBoundedTurnModel({
      client,
      selection: params.model,
      requiredModalities: params.requiredModalities,
      ...requestOptions,
    });
    const inheritedMcpServerNames = params.requireNoExternalCapabilities
      ? await readCodexInheritedMcpServerNames(client, workspace.cwd, abortController.signal)
      : [];
    let enableManagedHooks = false;
    if (params.requireNoExternalCapabilities) {
      let privateManagedHooksPresent = false;
      if (codexHome) {
        const hookPolicy = await assertCodexPrivateHookIsolation(
          client,
          {
            codexHome,
            cwd: workspace.cwd,
          },
          abortController.signal,
        );
        privateManagedHooksPresent = hookPolicy.activeManagedHooks;
      }
      ({ enableManagedHooks } = await assertCodexManagedRequirementsDoNotOverrideToolPolicy(
        client,
        {
          restrictedToolSurface: true,
          allowConfiguredManagedHooks: codexHome !== undefined,
          privateManagedHooksPresent,
        },
        abortController.signal,
      ));
      if (privateWorkspaceScope && enableManagedHooks) {
        throw new CodexBoundedTurnNeedsDedicatedClient();
      }
    }
    let threadConfig = buildCodexRuntimeThreadConfig(
      resolveBoundedThreadConfig(
        params,
        { codexHome },
        inheritedMcpServerNames,
        enableManagedHooks,
      ),
      { nativeCodeModeEnabled: false },
    );
    const inference = params.requireInferenceRoute
      ? await (
          await loadInferenceRouting()
        ).prepareCodexInferenceThreadConfig({
          client,
          clientId: client.getInstanceId(),
          binding: undefined,
          cwd: workspace.cwd,
          config: threadConfig,
          modelProvider: params.modelProvider,
          boundedModel: modelSelection.model,
          signal: abortController.signal,
          assertCurrent: () => {
            abortController.signal.throwIfAborted();
            params.assertCurrent?.();
          },
        })
      : undefined;
    if (params.requireInferenceRoute && !inference) {
      throw new Error(
        "Prepared Codex request requires an owned inference relay; no direct fallback was attempted.",
      );
    }
    threadConfig = inference?.config ?? threadConfig;
    const modelProvider =
      typeof threadConfig.model_provider === "string"
        ? threadConfig.model_provider
        : params.modelProvider;
    params.assertCurrent?.();
    const thread = await requestStart(
      "thread/start",
      {
        model: modelSelection.model,
        ...(modelProvider ? { modelProvider } : {}),
        cwd: workspace.cwd,
        approvalPolicy: "on-request",
        sandbox: "read-only",
        serviceName: "OpenClaw",
        ...(params.requireNoExternalCapabilities ? { baseInstructions: "" } : {}),
        developerInstructions: params.developerInstructions,
        config: threadConfig,
        environments: [],
        dynamicTools: [],
        experimentalRawEvents: true,
        ephemeral: true,
      } satisfies CodexThreadStartParams,
      assertCodexThreadStartResponse,
    );
    activeThreadId = thread.thread.id;
    if (abortController.signal.aborted) {
      requestInterrupt();
    }
    abortController.signal.throwIfAborted();
    if (params.requireNoExternalCapabilities) {
      await attestCodexRestrictedToolSurfaceMcpServersDisabled(
        client,
        thread.thread.id,
        threadConfig,
        abortController.signal,
      );
    }
    if (params.historyItems?.length) {
      await client.request(
        "thread/inject_items",
        { threadId: thread.thread.id, items: params.historyItems },
        requestOptions,
      );
    }
    const registration = await inference?.route.context.register({
      threadId: thread.thread.id,
      text: "",
      signal: abortController.signal,
      assertCurrent: () => {
        abortController.signal.throwIfAborted();
        params.assertCurrent?.();
      },
      retainPrefix: false,
      denyToolCalls: params.requireNoExternalCapabilities,
      streamParams: params.streamParams,
    });
    releaseInferenceContext = registration?.release;
    params.assertCurrent?.();
    const collector = new CodexEphemeralTurn(client, thread.thread.id, {
      textMode: "all",
      onRequest: createCodexBoundedApprovalHandler(params.taskLabel),
    });
    try {
      const turn = await requestStart(
        "turn/start",
        {
          threadId: thread.thread.id,
          input: params.input,
          ...(registration
            ? {
                responsesapiClientMetadata: {
                  [CODEX_INFERENCE_GENERATION_KEY]: registration.generation,
                },
              }
            : {}),
          approvalPolicy: "on-request",
          effort:
            params.thinkLevel === undefined
              ? "low"
              : resolveCodexAppServerReasoningEffort({
                  thinkLevel: params.thinkLevel,
                  modelId: modelSelection.model,
                  supportedReasoningEfforts:
                    params.supportedReasoningEfforts ?? modelSelection.supportedReasoningEfforts,
                }),
          ...(params.outputSchema ? { outputSchema: params.outputSchema } : {}),
        } satisfies CodexTurnStartParams,
        assertCodexTurnStartResponse,
      );
      activeTurnId = turn.turn.id;
      if (abortController.signal.aborted) {
        requestInterrupt();
      }
      const result = await collector.wait(turn.turn, {
        signal: abortController.signal,
        abortError: () =>
          resolveCodexBoundedTurnAbortError(abortController.signal, params.taskLabel, timeoutError),
      });
      if (result.error || result.turn?.status === "failed") {
        const notification = result.error
          ? readCodexErrorNotification(result.error)?.error
          : undefined;
        const runtime = buildCodexPromptErrorRuntime(client, {
          model: thread.model,
          threadId: thread.thread.id,
          turnId: activeTurnId,
        });
        const priorFailure = notification
          ? resolveCodexPromptError(notification, runtime)
          : undefined;
        const completed = result.turn?.error;
        const retainPrior =
          priorFailure !== undefined &&
          completed?.codexErrorInfo == null &&
          (!completed?.message || completed.message === notification?.message);
        const failure =
          completed && !retainPrior ? resolveCodexPromptError(completed, runtime) : priorFailure;
        throw failure instanceof Error
          ? failure
          : new Error(failure ?? `codex app-server ${params.taskLabel} turn failed`);
      }
      if (result.turn?.status !== "completed") {
        throw new Error(
          `codex app-server ${params.taskLabel} turn ended with status ${result.turn?.status ?? "unknown"}`,
        );
      }
      const lastHookPrompt = enableManagedHooks
        ? result.items.findLastIndex((item) => item.type === "hookPrompt")
        : -1;
      const text =
        lastHookPrompt < 0
          ? result.text
          : result.items
              .slice(lastHookPrompt + 1)
              .filter((item) => item.type === "agentMessage")
              .map((item) => item.text?.trim())
              .filter(Boolean)
              .join("\n\n");
      if (!text && !params.allowEmptyText) {
        throw new Error(`Codex app-server ${params.taskLabel} turn returned no text.`);
      }
      params.assertCurrent?.();
      return {
        text,
        items: result.items,
        submittedInput: params.input,
        usage: result.usage,
        model: modelSelection.id,
        nativeSelection: { model: thread.model, modelProvider: thread.modelProvider },
        managedHooksEnabled: enableManagedHooks,
      };
    } finally {
      if (privateWorkspaceScope && !collector.completed) {
        requestInterrupt();
      }
      await interruptPromise;
      collector.route.release();
    }
  } catch (error) {
    if (abortController.signal.aborted) {
      throw resolveCodexBoundedTurnAbortError(
        abortController.signal,
        params.taskLabel,
        timeoutError,
      );
    }
    if (!params.outputSchema || !isCodexOutputSchemaUnsupported(error)) {
      throw codexPrewriteRejectionCause(error);
    }
    fallbackInput = [
      ...params.input,
      {
        type: "text",
        text:
          "Return one valid JSON value matching this JSON Schema. Do not include markdown or commentary.\n\n" +
          JSON.stringify(params.outputSchema),
        text_elements: [],
      },
    ];
  } finally {
    releaseInferenceContext?.();
    clearTimeout(timeout);
    params.signal?.removeEventListener("abort", abortFromCaller);
    if (privateWorkspaceScope) {
      try {
        const interrupted = await interruptPromise;
        const unsubscribed = activeThreadId
          ? await unsubscribeCodexThreadBestEffort(client, {
              threadId: activeThreadId,
              timeoutMs: CODEX_APP_SERVER_INTERRUPT_TIMEOUT_MS,
            })
          : true;
        if (retireClient || interrupted === false || !unsubscribed) {
          shared.retireSharedCodexAppServerClientIfCurrent(client);
        }
      } finally {
        shared.releaseLeasedSharedCodexAppServerClient(client);
      }
    } else {
      await interruptPromise;
      await closeCodexStartupClientBestEffort(client);
    }
  }
  if (privateWorkspaceScope) {
    return await runBoundedCodexAppServerTurn(
      { ...params, input: fallbackInput, outputSchema: undefined },
      { deadline, timeoutMs: totalTimeoutMs },
    );
  }
  return await runBoundedCodexAppServerTurnInWorkspace(
    { ...params, input: fallbackInput, outputSchema: undefined },
    appServer,
    workspace,
    { deadline, timeoutMs: totalTimeoutMs },
  );
}

function resolveBoundedThreadConfig(
  params: CodexBoundedTurnParams,
  workspace: { codexHome?: string },
  inheritedMcpServerNames: readonly string[],
  enableManagedHooks: boolean,
): JsonObject {
  const configs = [
    CODEX_BOUNDED_THREAD_CONFIG,
    params.threadConfig,
    workspace.codexHome ? CODEX_PRIVATE_BOUNDED_THREAD_CONFIG : undefined,
  ];
  if (params.requireNoExternalCapabilities) {
    configs.push(
      CODEX_SETTLED_FINALIZER_THREAD_CONFIG,
      buildCodexRingZeroThreadConfigPatch(
        { toolsAllow: ["openclaw"] },
        true,
        inheritedMcpServerNames,
      ),
      enableManagedHooks ? { "features.hooks": true } : undefined,
    );
  }
  return mergeCodexThreadConfigs(...configs) ?? CODEX_BOUNDED_THREAD_CONFIG;
}

function buildPrivateCodexAppServerStartOptions(
  start: ReturnType<typeof resolveCodexAppServerRuntimeOptions>["start"],
  workspace: { codexHome?: string; cwd?: string },
  inspectManagedHooks: boolean,
): ReturnType<typeof resolveCodexAppServerRuntimeOptions>["start"] {
  const launchCwd = start.cwd ?? process.cwd();
  const { launcherArgs, nativeArgs } = resolveCodexPrivateLauncher({
    command: start.command,
    args: start.args,
    cwd: launchCwd,
  });
  const providerArgs = readCodexAppServerConfigOptions(nativeArgs).flatMap(({ name, value }) =>
    (name === "-c" || name === "--config") &&
    value &&
    /^\s*(?:openai_base_url|model_catalog_json)\s*=/u.test(value)
      ? ["-c", resolvePrivateProviderOverride(value, launchCwd)]
      : [],
  );
  const privateEnv = Object.fromEntries(
    Object.entries(start.env ?? {}).filter(
      ([name]) =>
        !["CODEX_HOME", CODEX_APP_SERVER_ARGS_ENV_KEY].includes(name.trim().toUpperCase()),
    ),
  );
  const clearEnv = (start.clearEnv ?? []).filter((name) => {
    const normalized = name.trim().toUpperCase();
    return normalized !== "CODEX_HOME" && normalized !== CODEX_APP_SERVER_ARGS_ENV_KEY;
  });
  return {
    ...start,
    codexHome: workspace.codexHome,
    command:
      !path.isAbsolute(start.command) && /[\\/]/u.test(start.command)
        ? path.resolve(launchCwd, start.command)
        : start.command,
    homeScope: "agent",
    cwd: workspace.cwd,
    args: [
      ...launcherArgs,
      "app-server",
      ...providerArgs,
      "-c",
      "project_root_markers=[]",
      ...(inspectManagedHooks ? ["-c", "features.hooks=true", "-c", "features.plugins=false"] : []),
      "--listen",
      "stdio://",
    ],
    env: {
      ...privateEnv,
      ...(workspace.codexHome ? { CODEX_HOME: workspace.codexHome } : {}),
    },
    clearEnv: [...clearEnv, CODEX_APP_SERVER_ARGS_ENV_KEY],
  };
}

function resolvePrivateProviderOverride(override: string, launchCwd: string): string {
  const separator = override.indexOf("=");
  if (override.slice(0, separator).trim() !== "model_catalog_json") {
    return override;
  }
  const rawPath = override.slice(separator + 1).trim();
  let catalogPath: unknown;
  try {
    catalogPath = parseToml(`path = ${rawPath}`).path;
  } catch {
    catalogPath = rawPath;
  }
  return typeof catalogPath === "string" && catalogPath
    ? `model_catalog_json=${JSON.stringify(path.resolve(launchCwd, catalogPath))}`
    : override;
}

function createCodexBoundedApprovalHandler(taskLabel: string) {
  return (request: { method: string }): JsonValue | undefined => {
    if (
      request.method === "item/commandExecution/requestApproval" ||
      request.method === "item/fileChange/requestApproval"
    ) {
      return {
        decision: "decline",
        reason: `OpenClaw Codex ${taskLabel} does not grant tool or file approvals.`,
      };
    }
    if (request.method === "item/permissions/requestApproval") {
      return { permissions: {}, scope: "turn" };
    }
    if (request.method.includes("requestApproval")) {
      return {
        decision: "decline",
        reason: `OpenClaw Codex ${taskLabel} does not grant native approvals.`,
      };
    }
    if (request.method === "mcpServer/elicitation/request") {
      return createCodexElicitationResponse("decline", null, {
        message: `OpenClaw Codex ${taskLabel} does not support interactive input.`,
      });
    }
    return undefined;
  };
}

async function resolveCodexBoundedTurnModel(params: {
  client: CodexAppServerClient;
  selection: CodexBoundedTurnModelSelection;
  requiredModalities: string[];
  timeoutMs: number;
  signal: AbortSignal;
  assertCurrent?: () => void;
}): Promise<CodexAppServerModel> {
  const result = await params.client.request<unknown>(
    "model/list",
    { limit: null, cursor: null, includeHidden: params.selection.mode === "required" },
    {
      timeoutMs: params.timeoutMs,
      signal: params.signal,
      assertCurrent: params.assertCurrent,
    },
  );
  const listed = readModelListResult(result).models;
  if (params.selection.mode === "live-default") {
    const supported = listed.filter((entry) =>
      params.requiredModalities.every((modality) => entry.inputModalities.includes(modality)),
    );
    const selected = supported.find((entry) => entry.isDefault) ?? supported[0];
    if (!selected) {
      throw new Error(
        `Codex app-server has no model supporting ${params.requiredModalities.join(" and ")} input.`,
      );
    }
    return selected;
  }

  const model = params.selection.id;
  const match = listed.find((entry) => entry.model === model || entry.id === model);
  if (!match) {
    throw Object.assign(
      new Error(
        `Codex app-server model not found: ${model}. Choose a model advertised by this account/runtime in model/list.`,
      ),
      { code: "model_not_found", model },
    );
  }
  if (params.requiredModalities.includes("image") && !match.inputModalities.includes("image")) {
    throw new Error(`Codex app-server model does not support images: ${model}`);
  }
  if (params.requiredModalities.includes("text") && !match.inputModalities.includes("text")) {
    throw new Error(`Codex app-server model does not support text: ${model}`);
  }
  return match;
}

function resolveCodexBoundedTurnAbortError(
  signal: AbortSignal,
  taskLabel: string,
  timeoutError: CodexBoundedTurnTimeoutError,
): Error {
  return signal.reason === timeoutError
    ? timeoutError
    : new Error(`codex app-server ${taskLabel} turn aborted`);
}

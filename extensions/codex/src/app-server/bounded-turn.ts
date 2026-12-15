import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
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
} from "./attempt-client-cleanup.js";
import {
  resolveCodexAppServerUserHomeDir,
  resolveCodexAppServerVerifiedLocalHomeDir,
} from "./auth-start-options.js";
import type { CodexAppServerAuthRequirement, CodexAppServerPreparedAuth } from "./auth-types.js";
import { assertCodexPrivateHookIsolation } from "./bounded-hook-policy.js";
import { isCodexOutputSchemaUnsupported } from "./bounded-turn-output-schema.js";
import { hasCodexAppServerAccountHandoff } from "./client-runtime.js";
import type { CodexAppServerClient } from "./client.js";
import { readCodexEffectiveConfig } from "./config-layer-policy.js";
import { resolveCodexAppServerRuntimeOptions, type CodexPluginConfig } from "./config.js";
import { createCodexElicitationResponse } from "./elicitation-response.js";
import { CodexEphemeralTurn } from "./ephemeral-turn.js";
import type { CodexUsageProjection } from "./event-projector-usage.js";
import type { CodexInferenceStreamParams } from "./inference-context.js";
import { CODEX_INFERENCE_GENERATION_KEY } from "./inference-metadata.js";
import { readCodexAppServerConfigOptions, resolveCodexPrivateLauncher } from "./launch-args.js";
import { readModelListResult, type CodexAppServerModel } from "./models.js";
import type { CodexNativeSubscriptionReceipt } from "./native-auth-validation.js";
import { mergeCodexThreadConfigs } from "./plugin-thread-config.js";
import {
  assertCodexThreadStartResponse,
  assertCodexTurnStartResponse,
  readCodexErrorNotification,
} from "./protocol-validators.js";
import { isJsonObject } from "./protocol.js";
import type {
  CodexGetAccountResponse,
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
import { resolveCodexAppServerUnixSocketPath } from "./transport-websocket.js";
import { readCodexRuntimeUpdateFacts, resolveCodexPromptError } from "./usage-limit-error.js";

const loadInferenceRouting = createLazyRuntimeModule(() => import("./inference-routing.js"));

const loadSharedClient = createLazyRuntimeModule(() => import("./shared-client.js"));

const NATIVE_CHATGPT_BASE_URL = "https://chatgpt.com/backend-api";
const NATIVE_SUBSCRIPTION_ENDPOINT = `${NATIVE_CHATGPT_BASE_URL}/codex`;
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

export type CodexBoundedSubscriptionRoute = {
  subscriptionBaseUrl: string;
  preparedNoLimits?: true;
  forwardedProfileId?: string;
  assertNativeInferenceAllowedWithoutRelay?: () => void;
};

type CodexBoundedTurnModelSelection = { mode: "required"; id: string } | { mode: "live-default" };

type CodexBoundedRetrySelection = {
  id: string;
  model: string;
  provider: string;
  relay?: string;
  nativeHome?: string;
  retained?: { client: CodexAppServerClient; assertCurrent: () => void };
  account?: CodexGetAccountResponse;
};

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
  developerInstructions: string;
  input: CodexUserInput[];
  outputSchema?: JsonObject;
  requiredModalities: string[];
  isolation: "configured-transport" | "private-stdio";
  threadConfig?: JsonObject;
  historyItems?: JsonValue[];
  requireNoExternalCapabilities?: boolean;
  inferenceRoute?: "required" | CodexBoundedSubscriptionRoute;
  allowEmptyText?: boolean;
};

export async function runBoundedCodexAppServerTurn(
  params: CodexBoundedTurnParams,
): Promise<CodexBoundedTurnResult> {
  params.assertCurrent?.();
  const appServer = resolveCodexAppServerRuntimeOptions({
    pluginConfig: params.options.pluginConfig,
    managedCommandOrder: params.isolation === "private-stdio" ? "package-first" : undefined,
  });
  let verifiedSocket: string | undefined;
  if (typeof params.inferenceRoute === "object" && appServer.start.transport === "unix") {
    const start = appServer.start;
    const home = resolveCodexAppServerUserHomeDir(start.env ?? process.env);
    const socket = resolveCodexAppServerUnixSocketPath(start);
    const verifiedNoLimits =
      params.inferenceRoute.preparedNoLimits &&
      params.inferenceRoute.assertNativeInferenceAllowedWithoutRelay;
    if (verifiedNoLimits) {
      verifiedNoLimits();
    }
    const endpoint =
      start.homeScope === "user" &&
      !appServer.remoteWorkspaceRoot &&
      socket &&
      path.isAbsolute(socket)
        ? await resolveUserOwnedCodexControlSocket(home, socket, Boolean(verifiedNoLimits))
        : undefined;
    if (!endpoint) {
      throw new Error("Codex did not confirm the local user-home control socket.");
    }
    appServer.start = { ...start, codexHome: home, url: `unix://${endpoint}` };
    verifiedSocket = appServer.start.url;
  }
  if (params.isolation === "configured-transport") {
    return await runBoundedCodexAppServerTurnInWorkspace(params, appServer, {
      cwd: params.agentDir?.trim() || process.cwd(),
      verifiedSocket,
    });
  }
  if (appServer.start.transport !== "stdio") {
    throw new Error("Bounded Codex turns require stdio transport so native tools can be isolated.");
  }
  return await withTempWorkspace(
    {
      rootDir: resolvePreferredOpenClawTmpDir(),
      prefix: "codex-bounded-turn-",
    },
    async (workspace) => {
      const codexHome = path.join(workspace.dir, "codex-home");
      const cwd = path.join(workspace.dir, "workspace");
      await Promise.all([
        fs.mkdir(codexHome, { recursive: true }),
        fs.mkdir(cwd, { recursive: true }),
      ]);
      return await runBoundedCodexAppServerTurnInWorkspace(params, appServer, { codexHome, cwd });
    },
  );
}

async function resolveUserOwnedCodexControlSocket(
  home: string,
  socket: string,
  allowLegacySocket: boolean,
): Promise<string | undefined> {
  const uid = process.getuid?.();
  if (uid === undefined) {
    return undefined;
  }
  try {
    const namedParent = path.dirname(socket);
    const parent = await fs.realpath(namedParent);
    const advertised = path.join(parent, path.basename(socket));
    const [root, directory, entry] = await Promise.all([
      fs.lstat(home),
      fs.lstat(parent),
      fs.lstat(advertised),
    ]);
    if (
      !root.isDirectory() ||
      root.uid !== uid ||
      (root.mode & 0o022) !== 0 ||
      !directory.isDirectory() ||
      (directory.uid !== uid && directory.uid !== 0) ||
      ((directory.mode & 0o022) !== 0 && (directory.mode & 0o1000) === 0) ||
      entry.uid !== uid
    ) {
      return undefined;
    }
    if (entry.isSocket()) {
      if (
        !allowLegacySocket ||
        directory.uid !== uid ||
        (directory.mode & 0o077) !== 0 ||
        (entry.mode & 0o077) !== 0
      ) {
        return undefined;
      }
      for (const start of new Set([namedParent, parent])) {
        for (let dir = start; ; dir = path.dirname(dir)) {
          const component = await fs.lstat(dir);
          if (
            (component.uid !== uid && component.uid !== 0) ||
            (!component.isSymbolicLink() &&
              (!component.isDirectory() ||
                ((component.mode & 0o022) !== 0 && (component.mode & 0o1000) === 0)))
          ) {
            return undefined;
          }
          if (dir === path.dirname(dir)) {
            break;
          }
        }
      }
      return advertised;
    }
    if (!entry.isSymbolicLink() || process.geteuid?.() !== uid) {
      return undefined;
    }
    // Codex's protected_socket_path hashes the physical parent and the advertised basename.
    const [tmp, canonicalParent, target] = await Promise.all([
      fs.realpath("/tmp"),
      fs.realpath(parent, { encoding: "buffer" }),
      fs.readlink(advertised),
    ]);
    const daemonDir = path.join(tmp, `codex-daemon-${uid}`);
    const digest = createHash("sha256")
      .update(canonicalParent)
      .update(canonicalParent.at(-1) === 0x2f ? "" : "/")
      .update(path.basename(socket))
      .digest("hex");
    const endpoint = path.join(daemonDir, digest);
    if (target !== endpoint) {
      return undefined;
    }
    const daemon = await fs.lstat(daemonDir);
    if (!daemon.isDirectory() || daemon.uid !== uid || (daemon.mode & 0o777) !== 0o700) {
      return undefined;
    }
    const physical = await fs.lstat(endpoint);
    return physical.isSocket() && physical.uid === uid && (physical.mode & 0o777) === 0o600
      ? endpoint
      : undefined;
  } catch {
    return undefined;
  }
}

async function runBoundedCodexAppServerTurnInWorkspace(
  params: CodexBoundedTurnParams,
  appServer: ReturnType<typeof resolveCodexAppServerRuntimeOptions>,
  workspace: { codexHome?: string; cwd: string; verifiedSocket?: string },
  timing?: { deadline: number; timeoutMs: number; retry?: CodexBoundedRetrySelection },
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
  const startOptions = workspace.codexHome
    ? buildPrivateCodexAppServerStartOptions(
        appServer.start,
        workspace.codexHome,
        workspace.cwd,
        params.requireNoExternalCapabilities === true,
      )
    : appServer.start;
  const subscription =
    typeof params.inferenceRoute === "object" ? params.inferenceRoute : undefined;
  const prepared = params.inferenceRoute ? params.preparedAuth : undefined;
  const snapshot = prepared?.kind === "profile" ? prepared.snapshot : undefined;
  const login = snapshot?.loginParams;
  const forwarded = subscription?.forwardedProfileId;
  if (
    (forwarded || login?.type === "chatgptAuthTokens") &&
    (prepared?.kind !== "profile" ||
      prepared.profileId !== forwarded ||
      login?.type !== "chatgptAuthTokens" ||
      (!workspace.codexHome && !snapshot?.chatgptUserId))
  ) {
    throw new Error("Codex did not apply the forwarded profile to the current native client.");
  }
  const forwardedChatgptIdentity =
    !workspace.codexHome && login?.type === "chatgptAuthTokens" && snapshot?.chatgptUserId
      ? { accountId: login.chatgptAccountId, userId: snapshot.chatgptUserId }
      : undefined;
  const authSelection = params.preparedAuth
    ? { preparedAuth: params.preparedAuth }
    : { authProfileId: params.profile };
  const nativeSubscription: CodexNativeSubscriptionReceipt | undefined =
    !prepared &&
    !forwarded &&
    params.authRequirement === "subscription" &&
    params.requireNoExternalCapabilities &&
    subscription?.subscriptionBaseUrl === NATIVE_SUBSCRIPTION_ENDPOINT &&
    startOptions.homeScope === "user" &&
    ((startOptions.transport === "stdio" &&
      (startOptions.commandSource === "managed" || startOptions.commandSource === "config") &&
      isDeepStrictEqual(startOptions.args, ["app-server", "--listen", "stdio://"])) ||
      (startOptions.transport === "unix" &&
        workspace.verifiedSocket &&
        startOptions.url === workspace.verifiedSocket)) &&
    !appServer.remoteWorkspaceRoot
      ? { revision: -1, verifiedSocket: workspace.verifiedSocket }
      : undefined;
  let ready: { client: CodexAppServerClient; revision: number; plan: string } | undefined;
  const clientOptions = {
    startOptions,
    ...authSelection,
    authRequirement: params.authRequirement,
    agentDir,
    config: params.config,
    timeoutMs,
    assertCurrent: params.assertCurrent,
    ...(params.signal ? { abandonSignal: params.signal } : {}),
  };
  const retained = timing?.retry?.retained;
  retained?.assertCurrent();
  const client = retained
    ? retained.client
    : await (
        await loadSharedClient()
      ).createIsolatedCodexAppServerClient({
        ...clientOptions,
        nativeSubscription,
        onStartedClient: nativeSubscription
          ? (started) => {
              ready = undefined;
              started.addNotificationHandler(({ method, params: update }) => {
                if (
                  !ready &&
                  method === "account/updated" &&
                  isJsonObject(update) &&
                  update.reason === "workspaceRoutingReady" &&
                  update.authMode === "chatgpt" &&
                  typeof update.planType === "string" &&
                  update.planType.trim() &&
                  Object.keys(update).length === 3
                ) {
                  ready = {
                    client: started,
                    revision: started.getModelCatalogRevision(),
                    plan: update.planType,
                  };
                }
              });
            }
          : undefined,
        forwardedChatgptIdentity,
        authProfileStore: params.authProfileStore,
      });
  const abortController = new AbortController();
  let releaseInferenceContext: (() => void) | undefined;
  let activeThreadId: string | undefined;
  let activeTurnId = "";
  let interruptPromise: Promise<boolean> | undefined;
  const requestInterrupt = () => {
    if (!activeThreadId || interruptPromise) {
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
  let revision = params.inferenceRoute && !prepared ? client.getModelCatalogRevision() : undefined;
  const admitted = nativeSubscription?.client === client ? nativeSubscription.account : undefined;
  const workspaceRoute = admitted?.workspaceRouting;
  const canConfirmReady =
    admitted?.account?.type === "chatgpt" &&
    Object.is(admitted.requiresOpenaiAuth, true) &&
    typeof admitted.userId === "string" &&
    admitted.userId.trim() !== "" &&
    typeof workspaceRoute?.chatgptAccountId === "string" &&
    workspaceRoute.chatgptAccountId.trim() !== "" &&
    workspaceRoute.backendOrigin === "https://chatgpt.com" &&
    ["NO_CONSTRAINT", "us", "us_cr"].includes(workspaceRoute.accountRoutingOverride) &&
    resolveCodexAppServerVerifiedLocalHomeDir(
      appServer,
      agentDir,
      client.getRuntimeIdentity()?.codexHome,
    );
  if (admitted && nativeSubscription) {
    revision = nativeSubscription.revision;
  }
  let account: CodexGetAccountResponse | undefined;
  let assertRelayCurrent: (() => void) | undefined;
  let retry: CodexBoundedRetrySelection | undefined;
  let responseActivity = false;
  let retainedTurnFailed = false;
  let relayExposed = false;
  const assertRouteCurrent = (allowPendingReadiness = false) => {
    abortController.signal.throwIfAborted();
    retained?.assertCurrent();
    params.assertCurrent?.();
    if (params.inferenceRoute) {
      const closed = client.getCloseError();
      if (closed) {
        throw closed;
      }
      const current = client.getModelCatalogRevision();
      if (
        revision !== undefined &&
        current !== revision &&
        !(
          allowPendingReadiness &&
          canConfirmReady &&
          current === revision + 1 &&
          ready?.client === client &&
          ready.revision === current &&
          admitted?.account?.type === "chatgpt" &&
          ready.plan === admitted.account.planType
        )
      ) {
        throw new Error("Codex account or configuration changed during isolated inference.");
      }
    }
    assertRelayCurrent?.();
  };
  const requestOptions = {
    timeoutMs,
    signal: abortController.signal,
    assertCurrent: () => assertRouteCurrent(true),
  };
  let effectiveConfig: Awaited<ReturnType<typeof readCodexEffectiveConfig>> | undefined;
  let selected: CodexAppServerModel | undefined;
  const confirmRoute = async (signal = abortController.signal) => {
    signal.throwIfAborted();
    assertRouteCurrent(true);
    if (revision !== undefined && client.getModelCatalogRevision() !== revision) {
      const current = client.getModelCatalogRevision();
      const options = { ...requestOptions, signal };
      const observed = await client.request("account/read", { refreshToken: false }, options);
      const config = await readCodexEffectiveConfig(client, workspace.cwd, options);
      const model = await resolveCodexBoundedTurnModel({
        client,
        selection: params.model,
        requiredModalities: params.requiredModalities,
        ...options,
      });
      if (
        (account !== undefined && !isDeepStrictEqual(account, admitted)) ||
        !isDeepStrictEqual(observed, admitted) ||
        !isDeepStrictEqual(model, selected) ||
        !isDeepStrictEqual(config, effectiveConfig) ||
        (config.config.model_provider ?? "openai") !== "openai" ||
        (config.config.openai_base_url ?? NATIVE_SUBSCRIPTION_ENDPOINT) !==
          NATIVE_SUBSCRIPTION_ENDPOINT ||
        (config.config.chatgpt_base_url != null &&
          config.config.chatgpt_base_url !== NATIVE_CHATGPT_BASE_URL &&
          config.config.chatgpt_base_url !== `${NATIVE_CHATGPT_BASE_URL}/`)
      ) {
        throw new Error("Codex account or configuration changed during isolated inference.");
      }
      await assertCodexManagedRequirementsDoNotOverrideToolPolicy(
        client,
        { restrictedToolSurface: true },
        signal,
      );
      signal.throwIfAborted();
      assertRouteCurrent(true);
      revision = current;
    }
    assertRouteCurrent();
  };
  try {
    assertRouteCurrent(true);
    if (prepared) {
      // Codex serializes account/read behind login and its post-response account/updated.
      // Pin the read's wire revision, not a later revision observed after the await.
      const receipt = { revision: client.getModelCatalogRevision() };
      account = await client.request(
        "account/read",
        { refreshToken: false },
        { ...requestOptions, catalogRevisionAtSettlement: receipt },
      );
      revision = receipt.revision;
      assertRouteCurrent();
      if (login?.type === "chatgptAuthTokens") {
        if (
          prepared.kind !== "profile" ||
          prepared.profileId !== forwarded ||
          !hasCodexAppServerAccountHandoff(client, login.chatgptAccountId) ||
          account?.account?.type !== "chatgpt" ||
          !Object.is(account.requiresOpenaiAuth, true) ||
          (forwardedChatgptIdentity && account.userId !== forwardedChatgptIdentity.userId) ||
          (account.workspaceRouting
            ? account.workspaceRouting.chatgptAccountId !== login.chatgptAccountId
            : !workspace.codexHome)
        ) {
          throw new Error(
            "Codex did not apply the forwarded profile to the current native client.",
          );
        }
      } else if (
        !workspace.codexHome ||
        (prepared.kind !== "api-key" && login?.type !== "apiKey") ||
        account?.account?.type !== "apiKey" ||
        !Object.is(account.requiresOpenaiAuth, true)
      ) {
        throw new Error(
          "Codex did not confirm the prepared API-key account on its private client.",
        );
      }
    }
    const modelSelection = await resolveCodexBoundedTurnModel({
      client,
      selection: params.model,
      requiredModalities: params.requiredModalities,
      ...requestOptions,
    });
    selected = modelSelection;
    const previous = timing?.retry;
    if (
      previous &&
      (modelSelection.model !== previous.model || modelSelection.id !== previous.id)
    ) {
      throw new Error("Codex model selection changed during the isolated retry.");
    }
    effectiveConfig =
      params.inferenceRoute && params.requireNoExternalCapabilities
        ? await readCodexEffectiveConfig(client, workspace.cwd, requestOptions)
        : undefined;
    const inheritedMcpServerNames = params.requireNoExternalCapabilities
      ? await readCodexInheritedMcpServerNames(
          client,
          workspace.cwd,
          abortController.signal,
          effectiveConfig,
        )
      : [];
    let enableManagedHooks = false;
    if (params.requireNoExternalCapabilities) {
      let privateManagedHooksPresent = false;
      if (workspace.codexHome) {
        const hookPolicy = await assertCodexPrivateHookIsolation(
          client,
          {
            codexHome: workspace.codexHome,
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
          allowConfiguredManagedHooks: workspace.codexHome !== undefined,
          privateManagedHooksPresent,
        },
        abortController.signal,
      ));
    }
    let threadConfig = buildCodexRuntimeThreadConfig(
      resolveBoundedThreadConfig(params, workspace, inheritedMcpServerNames, enableManagedHooks),
      { nativeCodeModeEnabled: false },
    );
    const inference = params.inferenceRoute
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
          effectiveConfig,
          signal: abortController.signal,
          assertCurrent: () => assertRouteCurrent(!relayExposed),
        })
      : undefined;
    if (previous && previous.relay !== inference?.route.configurationIdentity) {
      throw new Error("Codex inference route changed during the isolated retry.");
    }
    const assertUnrelayed =
      !inference &&
      effectiveConfig &&
      subscription?.subscriptionBaseUrl === NATIVE_SUBSCRIPTION_ENDPOINT
        ? subscription.assertNativeInferenceAllowedWithoutRelay
        : undefined;
    if (params.inferenceRoute && !inference && !assertUnrelayed) {
      throw new Error(
        "Prepared Codex request requires an owned inference relay; no direct fallback was attempted.",
      );
    }
    const checkNativeRetry =
      startOptions.homeScope === "user" &&
      subscription?.subscriptionBaseUrl === NATIVE_SUBSCRIPTION_ENDPOINT &&
      (params.outputSchema || previous?.nativeHome);
    const accountRead = { revision: -1 };
    if (assertUnrelayed || checkNativeRetry) {
      assertRouteCurrent(true);
      assertUnrelayed?.();
      account ??= await client.request(
        "account/read",
        { refreshToken: false },
        { ...requestOptions, catalogRevisionAtSettlement: accountRead },
      );
    }
    if (previous?.account && !isDeepStrictEqual(account, previous.account)) {
      throw new Error("Codex account changed during the isolated retry.");
    }
    const routing = account?.workspaceRouting;
    const sameClientWithoutWorkspace =
      routing === null &&
      subscription?.preparedNoLimits &&
      (retained ||
        (startOptions.transport === "stdio" && admitted && isDeepStrictEqual(account, admitted)) ||
        (assertUnrelayed &&
          workspace.verifiedSocket &&
          startOptions.url === workspace.verifiedSocket &&
          revision === accountRead.revision &&
          revision === client.getModelCatalogRevision()));
    const nativeHome =
      checkNativeRetry &&
      account?.account?.type === "chatgpt" &&
      Object.is(account.requiresOpenaiAuth, true) &&
      typeof account.userId === "string" &&
      account.userId.trim() &&
      (sameClientWithoutWorkspace ||
        (routing?.backendOrigin === "https://chatgpt.com" &&
          typeof routing.chatgptAccountId === "string" &&
          routing.chatgptAccountId.trim()))
        ? resolveCodexAppServerVerifiedLocalHomeDir(
            appServer,
            agentDir,
            client.getRuntimeIdentity()?.codexHome,
          )
        : undefined;
    if (previous?.nativeHome && nativeHome !== previous.nativeHome) {
      throw new Error("Codex native home changed during the isolated retry.");
    }
    if (assertUnrelayed && subscription && effectiveConfig) {
      const endpoint =
        params.threadConfig?.openai_base_url ??
        effectiveConfig.config.openai_base_url ??
        NATIVE_SUBSCRIPTION_ENDPOINT;
      const chatgptBase = effectiveConfig.config.chatgpt_base_url;
      if (
        (startOptions.transport !== "stdio" &&
          !(
            startOptions.transport === "unix" &&
            resolveCodexAppServerVerifiedLocalHomeDir(
              appServer,
              agentDir,
              client.getRuntimeIdentity()?.codexHome,
            )
          )) ||
        (effectiveConfig.config.model_provider ?? "openai") !== "openai" ||
        endpoint !== NATIVE_SUBSCRIPTION_ENDPOINT ||
        (routing
          ? routing.backendOrigin !== "https://chatgpt.com"
          : chatgptBase != null &&
            chatgptBase !== NATIVE_CHATGPT_BASE_URL &&
            chatgptBase !== `${NATIVE_CHATGPT_BASE_URL}/`) ||
        !Object.is(account?.requiresOpenaiAuth, true) ||
        account?.account?.type !== "chatgpt"
      ) {
        throw new Error("Codex did not confirm the prepared subscription account and endpoint.");
      }
      assertRouteCurrent(true);
    }
    if (inference) {
      if (
        subscription &&
        inference.route.upstream !== new URL(subscription.subscriptionBaseUrl).href
      ) {
        throw new Error(
          "Codex inference relay does not target the prepared subscription endpoint.",
        );
      }
      assertRelayCurrent = inference.route.assertCurrent;
    }
    const dispatchOptions = {
      ...requestOptions,
      assertCurrent: () => {
        assertRouteCurrent();
        assertUnrelayed?.();
      },
      ...(canConfirmReady
        ? {
            withCurrent: async (write: () => void) => {
              if (revision !== client.getModelCatalogRevision()) {
                await confirmRoute();
              }
              relayExposed ||= Boolean(inference);
              write();
            },
          }
        : {}),
    };
    threadConfig = inference?.config ?? threadConfig;
    const modelProvider =
      typeof threadConfig.model_provider === "string"
        ? threadConfig.model_provider
        : params.modelProvider;
    if (
      previous &&
      (modelProvider ?? effectiveConfig?.config.model_provider ?? "openai") !== previous.provider
    ) {
      throw new Error("Codex provider selection changed during the isolated retry.");
    }
    params.assertCurrent?.();
    const thread = assertCodexThreadStartResponse(
      await client.request<unknown>(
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
        dispatchOptions,
      ),
    );
    activeThreadId = thread.thread.id;
    if (
      assertUnrelayed &&
      ((thread.model !== modelSelection.model && thread.model !== modelSelection.id) ||
        thread.modelProvider !== "openai")
    ) {
      throw new Error("Codex started a different model or provider than the prepared route.");
    }
    if (
      previous &&
      (thread.model !== previous.model || thread.modelProvider !== previous.provider)
    ) {
      throw new Error("Codex started a different model or provider during the isolated retry.");
    }
    if (
      params.inferenceRoute &&
      params.outputSchema &&
      (forwarded ||
        nativeHome ||
        (prepared && params.authRequirement === "api-key" && inference)) &&
      thread.model === modelSelection.model &&
      thread.modelProvider === (modelProvider ?? "openai")
    ) {
      retry = {
        id: modelSelection.id,
        model: thread.model,
        provider: thread.modelProvider,
        relay: inference?.route.configurationIdentity,
        nativeHome,
        ...(sameClientWithoutWorkspace
          ? { retained: { client, assertCurrent: assertRouteCurrent } }
          : {}),
        account,
      };
    }
    if (abortController.signal.aborted) {
      requestInterrupt();
    }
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
        canConfirmReady ? dispatchOptions : requestOptions,
      );
    }
    if (inference && canConfirmReady && revision !== client.getModelCatalogRevision()) {
      await confirmRoute();
    }
    const registration = await inference?.route.context.register({
      threadId: thread.thread.id,
      text: "",
      signal: abortController.signal,
      assertCurrent: assertRouteCurrent,
      confirmModel: canConfirmReady
        ? {
            model: modelSelection.model,
            pending: () => revision !== client.getModelCatalogRevision(),
            confirm: confirmRoute,
          }
        : undefined,
      retainPrefix: false,
      denyToolCalls: params.requireNoExternalCapabilities,
      streamParams: params.streamParams,
    });
    releaseInferenceContext = registration?.release;
    params.assertCurrent?.();
    const collector = new CodexEphemeralTurn(client, thread.thread.id, {
      textMode: "all",
      waitForTerminalOnError: retry?.retained
        ? (notification) =>
            isCodexOutputSchemaUnsupported(
              new Error(readCodexErrorNotification(notification)?.error.message),
            )
        : undefined,
      onRequest: createCodexBoundedApprovalHandler(params.taskLabel),
    });
    try {
      const turn = assertCodexTurnStartResponse(
        await client.request<unknown>(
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
          dispatchOptions,
        ),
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
      responseActivity = result.responseActivity;
      if (result.error || result.turn?.status === "failed") {
        retainedTurnFailed = result.turn?.status === "failed";
        const notification = result.error
          ? readCodexErrorNotification(result.error)?.error
          : undefined;
        const runtime = { model: thread.model, ...readCodexRuntimeUpdateFacts(client) };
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
      if (canConfirmReady && revision !== client.getModelCatalogRevision()) {
        await confirmRoute();
      }
      assertRouteCurrent();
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
    if (
      !params.outputSchema ||
      (params.inferenceRoute && !retry) ||
      responseActivity ||
      (retry?.retained && activeTurnId && !retainedTurnFailed) ||
      (params.inferenceRoute &&
        !activeTurnId &&
        !(error instanceof CodexAppServerRpcError && error.method === "turn/start")) ||
      !isCodexOutputSchemaUnsupported(error)
    ) {
      throw codexPrewriteRejectionCause(error);
    }
    if (canConfirmReady && revision !== client.getModelCatalogRevision()) {
      await confirmRoute();
    }
    assertRouteCurrent();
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
    if (retry?.retained) {
      activeThreadId = undefined;
      releaseInferenceContext?.();
      releaseInferenceContext = undefined;
      return await runBoundedCodexAppServerTurnInWorkspace(
        { ...params, input: fallbackInput, outputSchema: undefined },
        appServer,
        workspace,
        { deadline, timeoutMs: totalTimeoutMs, retry },
      );
    }
  } finally {
    releaseInferenceContext?.();
    clearTimeout(timeout);
    params.signal?.removeEventListener("abort", abortFromCaller);
    await interruptPromise;
    if (!retained) {
      await closeCodexStartupClientBestEffort(client);
    }
  }
  return await runBoundedCodexAppServerTurnInWorkspace(
    {
      ...params,
      input: fallbackInput,
      outputSchema: undefined,
    },
    appServer,
    workspace,
    { deadline, timeoutMs: totalTimeoutMs, retry },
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
  codexHome: string,
  cwd: string,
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
      ([name]) => name.trim().toUpperCase() !== CODEX_APP_SERVER_ARGS_ENV_KEY,
    ),
  );
  const clearEnv = (start.clearEnv ?? []).filter((name) => {
    const normalized = name.trim().toUpperCase();
    return normalized !== "CODEX_HOME" && normalized !== CODEX_APP_SERVER_ARGS_ENV_KEY;
  });
  return {
    ...start,
    command:
      !path.isAbsolute(start.command) && /[\\/]/u.test(start.command)
        ? path.resolve(launchCwd, start.command)
        : start.command,
    homeScope: "agent",
    cwd,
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
      CODEX_HOME: codexHome,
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
  return typeof catalogPath === "string" && catalogPath && !path.isAbsolute(catalogPath)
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

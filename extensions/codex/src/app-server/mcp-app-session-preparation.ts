import {
  embeddedAgentLog,
  formatErrorMessage,
  loadCodexBundleMcpThreadConfig,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import {
  type AgentHarnessSessionPreparationV1,
  buildCodexUserMcpServersThreadConfigPatchForRuntime,
} from "openclaw/plugin-sdk/codex-mcp-projection";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { loadExecApprovalsReadOnlyAsync } from "openclaw/plugin-sdk/exec-approvals-runtime";
import { resolveCodexAppServerAuthProfileId } from "./auth-profile.js";
import { resolveCodexBindingAppServerConnection } from "./binding-connection.js";
import { ensureCodexAppServerClientRuntime } from "./client-runtime.js";
import { resolveOpenClawExecPolicyForCodexAppServer } from "./config-exec-approvals.js";
import { readCodexPluginConfig } from "./config-parsing.js";
import { readCodexRequirementsToml } from "./config-requirements.js";
import { jsonObjectSchema } from "./json-schema.js";
import { isCodexAppServerProxyLaunch } from "./launch-args.js";
import {
  canReuseThreadForMcpApp,
  fingerprintMcpSessionKeyOptIns,
  type McpSessionKeyOrigins,
  type McpSessionKeyThreadConsent,
} from "./mcp-session-key-consent.js";
import { readCodexNotificationThreadId } from "./notification-correlation.js";
import {
  buildCodexPluginAppCacheKey,
  buildCodexAppServerRuntimeFingerprint,
} from "./plugin-app-cache-key.js";
import {
  prepareCodexPluginThreadConfigStartupProvider,
  resolveCodexPluginThreadConfigStartupPolicy,
} from "./plugin-thread-config-deadline.js";
import { mergeCodexThreadConfigs } from "./plugin-thread-config.js";
import { isJsonObject } from "./protocol.js";
import {
  bindingStoreKey,
  type CodexAppServerBindingIdentity,
  type CodexAppServerBindingStore,
  resolveCodexSessionBinding,
  sessionBindingIdentity,
} from "./session-binding.js";
import { applyCodexSessionPermissionPolicy } from "./session-permission-policy.js";
import {
  getLeasedSharedCodexAppServerClient,
  releaseLeasedSharedCodexAppServerClient,
} from "./shared-client.js";
import { startOrResumeThread } from "./thread-lifecycle-run.js";
import {
  retainCodexAppServerBindingSubscription,
  rollbackCodexAppServerBindingSubscription,
} from "./thread-ownership.js";

type CodexMcpAppThread = { threadId: string; clientId?: string } & McpSessionKeyThreadConsent;
type CodexMcpAppThreadEntry = { started: Promise<CodexMcpAppThread>; thread?: CodexMcpAppThread };

const appThreads = new Map<string, CodexMcpAppThreadEntry>();
const appThreadKey = (identity: CodexAppServerBindingIdentity) =>
  identity.kind === "session"
    ? `${bindingStoreKey(identity)}:${identity.sessionId}`
    : bindingStoreKey(identity);

export function peekCodexMcpAppThread(
  identity: CodexAppServerBindingIdentity,
  config: OpenClawConfig,
) {
  const thread = appThreads.get(appThreadKey(identity))?.thread;
  return canReuseThreadForMcpApp(thread, config) ? thread : undefined;
}

export function forgetCodexMcpAppThread(
  identity: CodexAppServerBindingIdentity,
  thread?: CodexMcpAppThread,
) {
  const key = appThreadKey(identity);
  if (!thread || appThreads.get(key)?.thread === thread) {
    appThreads.delete(key);
  }
}

export async function prepareCodexMcpAppSession(params: {
  preparation: AgentHarnessSessionPreparationV1;
  bindingStore: CodexAppServerBindingStore;
  pluginConfig?: unknown;
  assertCurrent: () => void;
}): Promise<CodexMcpAppThread> {
  const { preparation } = params;
  if (preparation.version !== 1 || preparation.purpose !== "mcp-app") {
    throw new Error("Unsupported native session preparation capability");
  }
  return preparation.run(async () => {
    const input = preparation.params;
    const assertSourceCurrent = () => {
      params.assertCurrent();
      input.hostCapabilities.assertActive();
      input.abortSignal?.throwIfAborted();
    };
    assertSourceCurrent();
    const pluginConfig = readCodexPluginConfig(params.pluginConfig);
    const admitted = await resolveCodexSessionBinding({
      bindingStore: params.bindingStore,
      identity: sessionBindingIdentity(input),
      config: input.config,
      storePath: input.sessionTarget?.storePath,
      reclaimStale: true,
      signal: input.abortSignal,
      assertCurrent: assertSourceCurrent,
    });
    using _ = { [Symbol.dispose]: admitted.release };
    const assertCurrent = () => {
      assertSourceCurrent();
      admitted.authority.assertLegacyCurrent();
    };
    assertCurrent();
    const prepareThread = async () => {
      const execPolicy = resolveOpenClawExecPolicyForCodexAppServer({
        permissionMode: input.permissionMode,
        execOverrides: input.execOverrides,
        approvals:
          input.permissionMode === "full" ? undefined : await loadExecApprovalsReadOnlyAsync(),
        config: input.config,
        agentId: input.agentId,
      });
      const { appServer: runtimeOptions } = await resolveCodexBindingAppServerConnection({
        binding: admitted.binding,
        pluginConfig,
        execPolicy,
        modelProvider: input.provider,
        model: input.modelId,
        config: input.config,
        agentDir: input.agentDir,
        requirementsToml: readCodexRequirementsToml({}),
        openClawSandboxActive: false,
        sessionPermissionMode: input.permissionMode,
        assertCurrent,
      });
      assertCurrent();
      const appServer = applyCodexSessionPermissionPolicy({
        appServer: runtimeOptions,
        pluginConfig,
        permissionMode: input.permissionMode,
        sessionRoot: input.sessionRoot,
        defaultRoot: input.workspaceDir,
        canUseAutoReview: false,
      });
      const environment = input.hostCapabilities.preparedEnvironment?.();
      const ownedLocalProcess =
        appServer.start.transport === "stdio" &&
        !isCodexAppServerProxyLaunch(appServer.start.args) &&
        !appServer.remoteWorkspaceRoot;
      const startOptions =
        appServer.start.transport === "stdio" && !isCodexAppServerProxyLaunch(appServer.start.args)
          ? {
              ...appServer.start,
              env: {
                ...appServer.start.env,
                ...environment?.credentialScrubEnv,
                ...environment?.localIdentityEnv,
                ...environment?.localProcessEnv,
              },
            }
          : appServer.start;
      const shellGitConfigParameters = ownedLocalProcess
        ? environment?.localGitConfigParameters
        : undefined;
      const authProfileId = resolveCodexAppServerAuthProfileId({
        authProfileId: input.authProfileId ?? admitted.binding?.authProfileId,
        store: input.authProfileStore,
        config: input.config,
      });
      const client = await getLeasedSharedCodexAppServerClient({
        startOptions,
        pluginConfig,
        agentId: input.agentId,
        agentDir: input.agentDir,
        config: input.config,
        authProfileStore: input.authProfileStore,
        authProfileId:
          admitted.binding?.connectionScope === "supervision" ||
          appServer.start.homeScope === "user"
            ? null
            : authProfileId,
        abandonSignal: input.abortSignal,
        assertCurrent,
        timeoutMs: appServer.requestTimeoutMs,
      });
      try {
        assertCurrent();
        ensureCodexAppServerClientRuntime(client, {
          agentDir: input.agentDir,
          authProfileId,
          authProfileStore: input.authProfileStore,
          config: input.config,
        });
        const pluginPolicy = resolveCodexPluginThreadConfigStartupPolicy({
          pluginConfig,
          nativeToolSurfaceEnabled: true,
        });
        const appCacheKey = buildCodexPluginAppCacheKey({
          appServer,
          agentDir: input.agentDir,
          authProfileId,
          appServerVersion: client.getServerVersion(),
          runtimeIdentity: client.getRuntimeIdentity(),
        });
        const pluginThreadConfig = prepareCodexPluginThreadConfigStartupProvider({
          startupPolicy: pluginPolicy,
          appCacheKey,
        })?.({
          requestTimeoutMs: appServer.requestTimeoutMs,
          signal: input.abortSignal ?? new AbortController().signal,
          client,
          configCwd: input.workspaceDir,
        });
        const oauthProjection = {
          agentDir: input.agentDir,
          allowLiteralOAuthProjection: appServer.connectionClass !== "remote",
          signal: input.abortSignal,
          onServerUnavailable: (serverName: string, error: unknown) =>
            embeddedAgentLog.warn("skipping unavailable MCP OAuth server", {
              serverName,
              error: formatErrorMessage(error),
            }),
        };
        const bundle = await loadCodexBundleMcpThreadConfig({
          workspaceDir: input.workspaceDir,
          agentId: input.agentId,
          oauthProjection,
          cfg: input.config,
          toolOverrides: input.toolOverrides,
        });
        assertCurrent();
        let mcpSessionKeyOrigins: McpSessionKeyOrigins | undefined;
        const user = await buildCodexUserMcpServersThreadConfigPatchForRuntime(input.config, {
          ...oauthProjection,
          agentId: input.agentId,
          sessionKey: appServer.connectionClass === "remote" ? undefined : input.sessionKey,
          onSessionKeyAttributed: (name, origin) => {
            mcpSessionKeyOrigins = { ...mcpSessionKeyOrigins, [name]: origin };
          },
          toolOverrides: input.toolOverrides,
        });
        assertCurrent();
        const modelSource = input.hostCapabilities.retainSourceAuthority?.();
        let nativeModelAdmission: "required" | "optional" | "disabled" | undefined;
        try {
          modelSource?.assertCurrent();
          nativeModelAdmission = modelSource
            ? modelSource.modelPolicyRequired !== false
              ? "required"
              : "optional"
            : undefined;
        } finally {
          modelSource?.release();
        }
        const bundleConfig = bundle.configPatch
          ? jsonObjectSchema.parse(bundle.configPatch)
          : undefined;
        const thread = await startOrResumeThread({
          client,
          bindingStore: params.bindingStore,
          params: { ...input, authProfileId },
          ephemeral: true,
          assertCurrent,
          authority: admitted.authority,
          agentId: input.agentId,
          agentDir: input.agentDir,
          cwd: input.workspaceDir,
          appServer,
          shellGitConfigParameters,
          dynamicTools: [],
          nativeCodeModeEnabled: false,
          webSearchAllowed: false,
          persistentWebSearchAllowed: false,
          userMcpServersEnabled: false,
          nativeModelAdmission,
          pluginThreadConfig,
          appServerRuntimeFingerprint: buildCodexAppServerRuntimeFingerprint({
            appServer,
            appServerVersion: client.getServerVersion(),
            runtimeIdentity: client.getRuntimeIdentity(),
          }),
          config: mergeCodexThreadConfigs(bundleConfig, user),
          signal: input.abortSignal,
        });
        let retained = false;
        try {
          assertCurrent();
          thread.liveThreadOwnership?.assertCurrent();
          retained = await retainCodexAppServerBindingSubscription(client, thread.threadId, {
            release: thread.liveThreadOwnership?.release,
            serviceTier: thread.liveThreadOwnership?.serviceTier,
          });
          if (!retained) {
            throw new Error("Native MCP App thread could not be retained");
          }
          const appThread = {
            threadId: thread.threadId,
            clientId: thread.clientId,
            mcpSessionKeyOrigins,
            mcpSessionKeyOptInsFingerprint: fingerprintMcpSessionKeyOptIns(input.config),
          };
          const disposers: Array<() => void> = [];
          const drop = () => {
            disposers.forEach((dispose) => dispose());
            forgetCodexMcpAppThread(sessionBindingIdentity(input), appThread);
          };
          disposers.push(
            client.addCloseHandler(drop),
            client.addNotificationHandler((notification) => {
              if (
                notification.method === "thread/closed" &&
                isJsonObject(notification.params) &&
                readCodexNotificationThreadId(notification.params) === appThread.threadId
              ) {
                drop();
              }
            }),
          );
          return appThread;
        } finally {
          if (!retained) {
            if (thread.liveThreadOwnership) {
              await thread.liveThreadOwnership.release(thread.threadId);
            } else {
              await rollbackCodexAppServerBindingSubscription(client, thread.threadId, false);
            }
          }
        }
      } finally {
        releaseLeasedSharedCodexAppServerClient(client);
      }
    };
    const key = appThreadKey(sessionBindingIdentity(input));
    const pending = appThreads.get(key);
    if (pending) {
      const thread = await pending.started.catch(() => undefined);
      assertCurrent();
      if (thread && canReuseThreadForMcpApp(thread, input.config)) {
        return thread;
      }
    }
    const entry: CodexMcpAppThreadEntry = { started: prepareThread() };
    appThreads.set(key, entry);
    try {
      entry.thread = await entry.started;
    } catch (error) {
      if (appThreads.get(key) === entry) {
        appThreads.delete(key);
      }
      throw error;
    }
    assertCurrent();
    return entry.thread;
  });
}

import { resolveAgentWorkspaceDir } from "openclaw/plugin-sdk/agent-runtime";
import { listAgentIds, resolveAgentDir } from "openclaw/plugin-sdk/agent-scope-runtime";
import { resolveEffectiveAgentRuntime } from "openclaw/plugin-sdk/command-auth-native";
import { loadExecApprovalsReadOnlyAsync } from "openclaw/plugin-sdk/exec-approvals-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/health";
import { resolveSessionModelRef } from "openclaw/plugin-sdk/model-session-runtime";
import type { SessionEntry } from "openclaw/plugin-sdk/session-store-runtime";
import { codexNetworkProxyFileSystemMode } from "./app-server/config-security.js";
import {
  canUseCodexModelBackedApprovalsReviewerForModel,
  readCodexPluginConfig,
  readCodexRequirementsToml,
  resolveCodexAppServerRuntimeOptions,
  resolveCodexAppServerStartOptionsForAgent,
  resolveOpenClawExecPolicyForCodexAppServer,
  type CodexAppServerStartOptions,
} from "./app-server/config.js";
import { isCodexAppServerProxyLaunch } from "./app-server/launch-args.js";
import {
  isManagedCodexDesktopCommand,
  resolveManagedCodexAppServerStartOptions,
} from "./app-server/managed-binary.js";
import { resolveCodexNativeExecutionPolicy } from "./app-server/native-execution-policy.js";
import {
  applyCodexSessionPermissionPolicy,
  CODEX_SESSION_PERMISSION_EXEC_MODES,
} from "./app-server/session-permission-policy.js";

export type HasLocalCodexDoctorSession = (
  agentId: string,
  matches: (row: { sessionKey: string; entry: SessionEntry }) => boolean,
) => boolean | Promise<boolean>;

/** Version checks verify the shipped package; sandbox checks exercise the turn launcher. */
export async function resolveCodexDoctorStartOptions(params: {
  cfg: OpenClawConfig;
  env: NodeJS.ProcessEnv;
  pluginRoot: string;
  managedOnly?: boolean;
  localAgentIds?: readonly string[];
  sessionAgentIds?: readonly string[];
  hasLocalSession?: HasLocalCodexDoctorSession;
}): Promise<
  { status: "selected"; start: CodexAppServerStartOptions } | { status: "skipped"; reason: string }
> {
  const { cfg, env } = params;
  const pluginConfig = readCodexPluginConfig(cfg.plugins?.entries?.codex?.config);
  const { start, remoteWorkspaceRoot } = resolveCodexAppServerRuntimeOptions({ pluginConfig, env });
  if (params.localAgentIds && remoteWorkspaceRoot) {
    return { status: "skipped", reason: "Codex tools use a remote workspace." };
  }
  if (start.transport !== "stdio") {
    return { status: "skipped", reason: "Codex uses a remote app-server transport." };
  }
  if (params.managedOnly && start.commandSource !== "managed") {
    return { status: "skipped", reason: "Codex uses a custom app-server command." };
  }
  if (params.localAgentIds && isCodexAppServerProxyLaunch(start.args)) {
    return {
      status: "skipped",
      reason: "Codex app-server proxy uses an externally owned runtime.",
    };
  }
  const approvals = params.localAgentIds
    ? await loadExecApprovalsReadOnlyAsync({ env })
    : undefined;
  const requirementsToml = params.localAgentIds ? readCodexRequirementsToml({ env }) : undefined;
  let hadCandidate = false;
  async function select(candidate: CodexAppServerStartOptions) {
    hadCandidate = true;
    const resolved = await resolveManagedCodexAppServerStartOptions(candidate, {
      pluginRoot: params.pluginRoot,
      ...(params.managedOnly && { preferInstalled: false }),
    });
    return isManagedCodexDesktopCommand(resolved.command) ? undefined : resolved;
  }
  for (const agentId of params.sessionAgentIds ?? params.localAgentIds ?? listAgentIds(cfg)) {
    const agentDir = resolveAgentDir(cfg, agentId, env);
    function eligible(entry?: SessionEntry, sessionKey?: string) {
      if (entry?.archivedAt !== undefined || entry?.deviceFolder) {
        return false;
      }
      const model = resolveSessionModelRef(cfg, entry, agentId);
      if (
        !model ||
        resolveEffectiveAgentRuntime({
          cfg,
          provider: model.provider,
          modelId: model.model,
          agentId,
          sessionKey,
          sessionEntry: entry,
        }) !== "codex"
      ) {
        return false;
      }
      if (!params.localAgentIds) {
        return true;
      }
      const placement = resolveCodexNativeExecutionPolicy({
        config: cfg,
        agentId,
        sessionKey,
        sessionEntry: entry ?? null,
      });
      if (placement.sandboxed || placement.effectiveExecHost !== "gateway") {
        return false;
      }
      const permissionMode = entry?.permissionMode;
      const execPolicy = resolveOpenClawExecPolicyForCodexAppServer({
        config: cfg,
        agentId,
        permissionMode,
        approvals,
        execOverrides: permissionMode
          ? { mode: CODEX_SESSION_PERMISSION_EXEC_MODES[permissionMode] }
          : undefined,
      });
      if (!permissionMode && (execPolicy.mode === "deny" || execPolicy.mode === "allowlist")) {
        return false;
      }
      const context = {
        config: cfg,
        modelProvider: model.provider,
        model: model.model,
        env,
        agentDir,
      };
      const runtime = resolveCodexAppServerRuntimeOptions({
        ...context,
        pluginConfig,
        execPolicy,
        sessionPermissionMode: permissionMode,
        requirementsToml,
      });
      const effective = permissionMode
        ? applyCodexSessionPermissionPolicy({
            appServer: runtime,
            permissionMode,
            sessionRoot: entry?.sessionRoot,
            defaultRoot: resolveAgentWorkspaceDir(cfg, agentId, env),
            pluginConfig,
            requirementsToml,
            execMode: execPolicy.mode,
            canUseAutoReview: canUseCodexModelBackedApprovalsReviewerForModel({
              ...context,
              homeScope: runtime.start.homeScope,
              codexArgs: runtime.start.args,
            }),
          })
        : runtime;
      return effective.networkProxy
        ? codexNetworkProxyFileSystemMode(
            pluginConfig.appServer?.networkProxy?.baseProfile,
            effective.sandbox,
          ) === "write"
        : effective.sandbox === "workspace-write";
    }
    const needed =
      ((!params.localAgentIds || params.localAgentIds.includes(agentId)) && eligible()) ||
      (params.localAgentIds &&
        (await params.hasLocalSession?.(agentId, ({ entry, sessionKey }) =>
          eligible(entry, sessionKey),
        )));
    if (needed) {
      const resolved = await select(
        resolveCodexAppServerStartOptionsForAgent({ startOptions: start, agentDir, env }),
      );
      if (resolved) {
        // Linux has one configured stdio launcher; desktop precedence applies only on macOS.
        return { status: "selected", start: resolved };
      }
    }
  }
  if (
    !params.localAgentIds &&
    cfg.plugins?.entries?.codex?.enabled === true &&
    pluginConfig.sessionCatalog?.enabled !== false
  ) {
    const resolved = await select({ ...start, managedCommandOrder: "package-only" });
    if (resolved) {
      return { status: "selected", start: resolved };
    }
  }
  return {
    status: "skipped",
    reason: hadCandidate
      ? "Only desktop-owned Codex commands are configured."
      : params.localAgentIds
        ? "No local Codex agent or session uses workspace-write."
        : "No local Codex runtime is configured.",
  };
}

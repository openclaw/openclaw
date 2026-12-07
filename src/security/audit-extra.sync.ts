import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
  normalizeStringifiedOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import {
  listAgentEntries,
  listAgentIds,
  resolveAgentConfig,
} from "../agents/agent-scope-config.js";
import { resolveConfiguredToolPolicies } from "../agents/agent-tools.policy.js";
import { resolveConversationCapabilityProfile } from "../agents/conversation-capability-profile.js";
import { isConversationToolAllowed } from "../agents/conversation-tool-policy-pipeline.js";
import { resolveRunEntryCliRuntime } from "../agents/embedded-agent-runner/run-entry-runtime.js";
import { resolveExecDefaults } from "../agents/exec-defaults.js";
import { isGatewayToolAllowedWithoutAction } from "../agents/gateway-tool-policy.js";
import { resolveAgentHarnessSelectionDecision } from "../agents/harness/selection-decision.js";
import { resolveModelExecCeilings } from "../agents/lazy-exec-tool.js";
import { splitTrailingAuthProfile } from "../agents/model-ref-profile.js";
import { resolveDefaultModelForAgent } from "../agents/model-selection-config.js";
import { resolveSandboxConfigForAgent } from "../agents/sandbox/config.js";
import { isDangerousNetworkMode, normalizeNetworkMode } from "../agents/sandbox/network-mode.js";
import { getBlockedBindReason } from "../agents/sandbox/validate-sandbox-security.js";
import { projectEffectiveExecPolicy } from "../agents/session-permission-exec-mode.js";
import { resolveEffectiveToolFsWorkspaceOnly } from "../agents/tool-fs-policy.js";
import { isToolAllowedByPolicies } from "../agents/tool-policy-match.js";
import { resolveConfiguredPrimaryModelForAgent } from "../agents/utility-model.js";
import { formatCliCommand } from "../cli/command-format.js";
import { describeBinding } from "../commands/agents.binding-format.js";
import { mergeAccountConfig } from "../config/channel-account-config.js";
import type { GatewayAuthConfig } from "../config/types.gateway.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { AgentToolsConfig } from "../config/types.tools.js";
import { resolveGatewayAuthForConfig, type ResolvedGatewayAuth } from "../gateway/auth-resolve.js";
import { resolveAllowedAgentIds } from "../gateway/hooks-policy.js";
import {
  DEFAULT_DANGEROUS_NODE_COMMANDS,
  listDangerousPluginNodeCommands,
  resolveNodePairingCommandAllowlist,
} from "../gateway/node-command-policy.js";
import { loadExecApprovals } from "../infra/exec-approvals.js";
import type { PluginPackageChannel } from "../plugins/manifest.js";
import { listEffectiveGroupRouteBindings } from "../routing/resolve-route.js";
import { appendConfigPathSegment } from "../shared/dot-path.js";
import { levenshteinDistance } from "../shared/levenshtein-distance.js";
import { SYSTEM_AGENT_ID } from "../system-agent/agent-id.js";
import {
  assertDelegatedChangesAutoApproved,
  DelegatedChangeApprovalRequiredError,
} from "../system-agent/delegated-change-policy.js";
import {
  listConfiguredOpenInboundAgentRoutes,
  listConfiguredOpenInboundPolicyPaths,
} from "./audit-open-inbound.js";
import type { SecurityAuditFinding } from "./audit.types.js";
import { GATEWAY_CONTROL_PLANE_TOOLS } from "./dangerous-tools.js";

type GatewayAuthAuditOptions = {
  gatewayAuthOverride?: Pick<GatewayAuthConfig, "mode" | "token" | "password">;
};

type GatewayAuthSharedSecretLabel = "gateway auth token" | "gateway auth password";
type GatewayAuthSharedSecretReuse = {
  label: GatewayAuthSharedSecretLabel;
  source: "config" | "override";
};

function isProbablySyncedPath(p: string): boolean {
  const s = p.toLowerCase();
  return (
    s.includes("icloud") ||
    s.includes("dropbox") ||
    s.includes("google drive") ||
    s.includes("googledrive") ||
    s.includes("onedrive")
  );
}

function isGatewayRemotelyExposed(cfg: OpenClawConfig): boolean {
  const bind = typeof cfg.gateway?.bind === "string" ? cfg.gateway.bind : "loopback";
  if (bind !== "loopback") {
    return true;
  }
  const tailscaleMode = cfg.gateway?.tailscale?.mode ?? "off";
  return tailscaleMode === "serve" || tailscaleMode === "funnel";
}

function findHooksTokenGatewayAuthReuse(params: {
  hooksToken: string;
  configGatewayAuth: ResolvedGatewayAuth;
  overrideGatewayAuth?: ResolvedGatewayAuth;
}): GatewayAuthSharedSecretReuse | undefined {
  for (const [source, auth] of [
    ["config", params.configGatewayAuth],
    ["override", params.overrideGatewayAuth],
  ] as const) {
    if (!auth) {
      continue;
    }
    if (auth.mode === "token" && normalizeOptionalString(auth.token) === params.hooksToken) {
      return { label: "gateway auth token", source };
    }
    if (
      (auth.mode === "password" || auth.mode === "trusted-proxy") &&
      normalizeOptionalString(auth.password) === params.hooksToken
    ) {
      return { label: "gateway auth password", source };
    }
  }
  return undefined;
}

function hasResolvedGatewayHttpAuth(auth: ResolvedGatewayAuth): boolean {
  if (auth.mode === "token") {
    return Boolean(normalizeOptionalString(auth.token));
  }
  if (auth.mode === "password") {
    return Boolean(normalizeOptionalString(auth.password));
  }
  if (auth.mode === "trusted-proxy") {
    return true;
  }
  return false;
}

function hasConfiguredDockerConfig(
  docker: Record<string, unknown> | undefined | null,
): docker is Record<string, unknown> {
  if (!docker || typeof docker !== "object") {
    return false;
  }
  return Object.values(docker).some((value) => value !== undefined);
}

function normalizeNodeCommand(value: unknown): string {
  return normalizeOptionalString(value) ?? "";
}

function isWildcardEntry(value: unknown): boolean {
  return normalizeStringifiedOptionalString(value) === "*";
}

function listKnownNodeCommands(cfg: OpenClawConfig): Set<string> {
  const baseCfg: OpenClawConfig = {
    ...cfg,
    gateway: {
      ...cfg.gateway,
      nodes: {
        ...cfg.gateway?.nodes,
        commands: { ...cfg.gateway?.nodes?.commands, deny: [] },
      },
    },
  };
  const out = new Set<string>();
  const platformNodes = [
    { platform: "ios", deviceFamily: "iPhone" },
    { platform: "android", deviceFamily: "Android" },
    { platform: "macos", deviceFamily: "Mac" },
    { platform: "linux", deviceFamily: "Linux" },
    { platform: "windows", deviceFamily: "Windows" },
    { platform: "unknown" },
  ];
  for (const commands of [
    ...platformNodes.map((node) => resolveNodePairingCommandAllowlist(baseCfg, node)),
    resolveNodePairingCommandAllowlist(baseCfg, { caps: ["talk"] }),
    DEFAULT_DANGEROUS_NODE_COMMANDS,
  ]) {
    for (const cmd of commands) {
      const normalized = normalizeNodeCommand(cmd);
      if (normalized) {
        out.add(normalized);
      }
    }
  }
  return out;
}

function looksLikeNodeCommandPattern(value: string): boolean {
  if (/[?*[\]{}(),|]/.test(value)) {
    return true;
  }
  if (
    value.startsWith("/") ||
    value.endsWith("/") ||
    value.startsWith("^") ||
    value.endsWith("$")
  ) {
    return true;
  }
  return /\s/.test(value) || value.includes("group:");
}

function suggestKnownNodeCommands(needle: string, known: Set<string>): string[] {
  // Fast path: prefix-ish suggestions.
  const prefix = needle.includes(".") ? needle.split(".").slice(0, 2).join(".") : needle;
  const prefixHits = Array.from(known)
    .filter((cmd) => cmd.startsWith(prefix))
    .slice(0, 3);
  if (prefixHits.length > 0) {
    return prefixHits;
  }

  // Fuzzy: Levenshtein over a small-ish known set.
  const ranked = Array.from(known)
    .map((cmd) => ({ cmd, d: levenshteinDistance(needle, cmd) }))
    .toSorted((a, b) => a.d - b.d || a.cmd.localeCompare(b.cmd));

  const best = ranked[0]?.d ?? Infinity;
  const threshold = Math.max(2, Math.min(4, best));
  return ranked
    .filter((r) => r.d <= threshold)
    .slice(0, 3)
    .map((r) => r.cmd);
}

function hasConfiguredGroupTargets(section: Record<string, unknown>): boolean {
  const groupKeys = ["groups", "guilds", "channels", "rooms"];
  return groupKeys.some((key) => {
    const value = section[key];
    return Boolean(value && typeof value === "object" && Object.keys(value).length > 0);
  });
}

export function listPotentialMultiUserSignals(
  cfg: OpenClawConfig,
  openInboundPolicies = listConfiguredOpenInboundPolicyPaths(cfg),
): string[] {
  const out = new Set(openInboundPolicies.map((policy) => `${policy}="open"`));
  const channels = cfg.channels as Record<string, unknown> | undefined;
  if (!channels || typeof channels !== "object") {
    return [];
  }

  const inspectSection = (section: Record<string, unknown>, basePath: string) => {
    const groupPolicy = typeof section.groupPolicy === "string" ? section.groupPolicy : null;
    if (groupPolicy === "allowlist" && hasConfiguredGroupTargets(section)) {
      out.add(`${basePath}.groupPolicy="allowlist" with configured group targets`);
    }

    const allowFrom = Array.isArray(section.allowFrom) ? section.allowFrom : [];
    if (allowFrom.some((entry) => isWildcardEntry(entry))) {
      out.add(`${basePath}.allowFrom includes "*"`);
    }

    const groupAllowFrom = Array.isArray(section.groupAllowFrom) ? section.groupAllowFrom : [];
    if (groupAllowFrom.some((entry) => isWildcardEntry(entry))) {
      out.add(`${basePath}.groupAllowFrom includes "*"`);
    }

    const dm = section.dm;
    if (dm && typeof dm === "object") {
      const dmSection = dm as Record<string, unknown>;
      const dmAllowFrom = Array.isArray(dmSection.allowFrom) ? dmSection.allowFrom : [];
      if (dmAllowFrom.some((entry) => isWildcardEntry(entry))) {
        out.add(`${basePath}.dm.allowFrom includes "*"`);
      }
    }
  };

  for (const [channelId, value] of Object.entries(channels)) {
    if (!value || typeof value !== "object") {
      continue;
    }
    const section = value as Record<string, unknown>;
    inspectSection(section, `channels.${channelId}`);
    const accounts = section.accounts;
    if (!accounts || typeof accounts !== "object") {
      continue;
    }
    for (const [accountId, accountValue] of Object.entries(accounts)) {
      if (!accountValue || typeof accountValue !== "object") {
        continue;
      }
      inspectSection(
        mergeAccountConfig({
          channelConfig: section,
          accountConfig: accountValue as Record<string, unknown>,
        }),
        `channels.${channelId}.accounts.${accountId}`,
      );
    }
  }

  return Array.from(out);
}

type AuditAgentToolContext = {
  label: string;
  agentId?: string;
  tools?: AgentToolsConfig;
};

function listAuditAgentToolContexts(cfg: OpenClawConfig): AuditAgentToolContext[] {
  const contexts: AuditAgentToolContext[] = [{ label: "agents.defaults" }];
  for (const agent of listAgentEntries(cfg)) {
    if (!agent || typeof agent !== "object" || typeof agent.id !== "string") {
      continue;
    }
    contexts.push({
      label: `agents.entries.${agent.id}`,
      agentId: agent.id,
      tools: agent.tools,
    });
  }
  return contexts;
}

function collectToolExposureContexts(cfg: OpenClawConfig): {
  riskyContexts: string[];
  hasRuntimeRisk: boolean;
  controlPlaneContexts: string[];
} {
  const riskyContexts: string[] = [];
  const controlPlaneContexts: string[] = [];
  let hasRuntimeRisk = false;
  for (const context of listAuditAgentToolContexts(cfg)) {
    const sandboxMode = resolveSandboxConfigForAgent(cfg, context.agentId).mode;
    const policies = resolveConfiguredToolPolicies({
      cfg,
      agentTools: context.tools,
      sandboxMode,
      agentId: context.agentId ?? null,
    });
    const controlPlaneTools = GATEWAY_CONTROL_PLANE_TOOLS.filter((tool) =>
      isToolAllowedByPolicies(tool, policies),
    );
    if (controlPlaneTools.length > 0) {
      const profile = context.tools?.profile ?? cfg.tools?.profile ?? "none";
      controlPlaneContexts.push(
        `${context.label} (profile=${profile}; controlPlane=[${controlPlaneTools.join(", ")}])`,
      );
    }
    const runtimeTools = ["exec", "process"].filter((tool) =>
      isToolAllowedByPolicies(tool, policies),
    );
    const fsTools = ["read", "write", "edit", "apply_patch"].filter((tool) =>
      isToolAllowedByPolicies(tool, policies),
    );
    const fsWorkspaceOnly = context.tools?.fs?.workspaceOnly ?? cfg.tools?.fs?.workspaceOnly;
    const runtimeUnguarded = runtimeTools.length > 0 && sandboxMode !== "all";
    const fsUnguarded = fsTools.length > 0 && sandboxMode !== "all" && fsWorkspaceOnly !== true;
    if (!runtimeUnguarded && !fsUnguarded) {
      continue;
    }
    if (runtimeUnguarded) {
      hasRuntimeRisk = true;
    }
    riskyContexts.push(
      `${context.label} (sandbox=${sandboxMode}; runtime=[${runtimeTools.join(", ") || "off"}]; fs=[${fsTools.join(", ") || "off"}]; fs.workspaceOnly=${
        fsWorkspaceOnly === true ? "true" : "false"
      })`,
    );
  }

  return { riskyContexts, hasRuntimeRisk, controlPlaneContexts };
}

export function collectSyncedFolderFindings(params: {
  stateDir: string;
  configPath: string;
}): SecurityAuditFinding[] {
  const findings: SecurityAuditFinding[] = [];
  if (isProbablySyncedPath(params.stateDir) || isProbablySyncedPath(params.configPath)) {
    findings.push({
      checkId: "fs.synced_dir",
      severity: "warn",
      title: "State/config path looks like a synced folder",
      detail: `stateDir=${params.stateDir}, configPath=${params.configPath}. Synced folders (iCloud/Dropbox/OneDrive/Google Drive) can leak tokens and chat history onto other devices.`,
      remediation: `Keep OPENCLAW_STATE_DIR on a local-only volume and re-run "${formatCliCommand("openclaw security audit --fix")}".`,
    });
  }
  return findings;
}

export function collectHooksHardeningFindings(
  cfg: OpenClawConfig,
  env: NodeJS.ProcessEnv = process.env,
  options: GatewayAuthAuditOptions = {},
): SecurityAuditFinding[] {
  const findings: SecurityAuditFinding[] = [];
  if (cfg.hooks?.enabled !== true) {
    return findings;
  }

  const token = normalizeOptionalString(cfg.hooks?.token) ?? "";
  if (token && token.length < 24) {
    findings.push({
      checkId: "hooks.token_too_short",
      severity: "warn",
      title: "Hooks token looks short",
      detail: `hooks.token is ${token.length} chars; prefer a long random token.`,
    });
  }

  const configGatewayAuth = resolveGatewayAuthForConfig({
    config: cfg,
    tailscaleMode: cfg.gateway?.tailscale?.mode ?? "off",
    env,
  });
  const overrideGatewayAuth = options.gatewayAuthOverride
    ? resolveGatewayAuthForConfig({
        config: cfg,
        authOverride: options.gatewayAuthOverride,
        tailscaleMode: cfg.gateway?.tailscale?.mode ?? "off",
        env,
      })
    : undefined;
  const reusedGatewayAuth = findHooksTokenGatewayAuthReuse({
    hooksToken: token,
    configGatewayAuth,
    overrideGatewayAuth,
  });
  if (reusedGatewayAuth) {
    const password = reusedGatewayAuth.label === "gateway auth password";
    findings.push({
      checkId: "hooks.token_reuse_gateway_token",
      severity: "critical",
      title: `Hooks token reuses the Gateway ${password ? "password" : "token"}`,
      detail: password
        ? "hooks.token matches gateway.auth password; a stolen hooks token also grants Gateway password access."
        : "hooks.token matches gateway.auth token; a stolen hooks token also grants Gateway API access.",
      remediation:
        reusedGatewayAuth.source === "override"
          ? "Rotate hooks.token or the runtime Gateway shared-secret auth value used for this audit; doctor can only repair reuse that is present in persisted config or process env."
          : `Run ${formatCliCommand("openclaw doctor --fix")} to rotate a persisted hooks.token, then update external hook senders to use the new hook token.`,
    });
  }

  const rawPath = normalizeOptionalString(cfg.hooks?.path) ?? "";
  if (rawPath === "/") {
    findings.push({
      checkId: "hooks.path_root",
      severity: "critical",
      title: "Hooks base path is '/'",
      detail: "hooks.path='/' would shadow other HTTP endpoints and is unsafe.",
      remediation: "Use a dedicated path like '/hooks'.",
    });
  }

  const allowRequestSessionKey = cfg.hooks?.allowRequestSessionKey === true;
  const defaultSessionKey = normalizeOptionalString(cfg.hooks?.defaultSessionKey) ?? "";
  const allowedAgentIds = resolveAllowedAgentIds(cfg.hooks?.allowedAgentIds);
  const allowedPrefixes = Array.isArray(cfg.hooks?.allowedSessionKeyPrefixes)
    ? cfg.hooks.allowedSessionKeyPrefixes
        .map((prefix) => prefix.trim())
        .filter((prefix) => prefix.length > 0)
    : [];
  const remoteExposure = isGatewayRemotelyExposed(cfg);

  if (!defaultSessionKey) {
    findings.push({
      checkId: "hooks.default_session_key_unset",
      severity: "warn",
      title: "hooks.defaultSessionKey is not configured",
      detail:
        "Hook agent runs without explicit sessionKey use generated per-request keys. Set hooks.defaultSessionKey to keep hook ingress scoped to a known session.",
      remediation: 'Set hooks.defaultSessionKey (for example, "hook:ingress").',
    });
  }

  if (allowedAgentIds === undefined) {
    findings.push({
      checkId: "hooks.allowed_agent_ids_unrestricted",
      severity: remoteExposure ? "critical" : "warn",
      title: "Hook agent routing allows any configured agent",
      detail:
        "hooks.allowedAgentIds is unset or includes '*', so authenticated hook callers may route to any configured agent id, including the default agent when agentId is omitted.",
      remediation:
        'Set hooks.allowedAgentIds to an explicit allowlist (for example, ["hooks", "main"]) or [] to deny hook agent routing.',
    });
  }

  if (allowRequestSessionKey) {
    findings.push({
      checkId: "hooks.request_session_key_enabled",
      severity: remoteExposure ? "critical" : "warn",
      title: "External hook payloads may override sessionKey",
      detail:
        "hooks.allowRequestSessionKey=true allows `/hooks/agent` callers to choose the session key. Treat hook token holders as full-trust unless you also restrict prefixes.",
      remediation:
        "Set hooks.allowRequestSessionKey=false (recommended) or constrain hooks.allowedSessionKeyPrefixes.",
    });
  }

  if (allowRequestSessionKey && allowedPrefixes.length === 0) {
    findings.push({
      checkId: "hooks.request_session_key_prefixes_missing",
      severity: remoteExposure ? "critical" : "warn",
      title: "Request sessionKey override is enabled without prefix restrictions",
      detail:
        "hooks.allowRequestSessionKey=true and hooks.allowedSessionKeyPrefixes is unset/empty, so request payloads can target arbitrary session key shapes.",
      remediation:
        'Set hooks.allowedSessionKeyPrefixes (for example, ["hook:"]) or disable request overrides.',
    });
  }

  return findings;
}

export function collectGatewayHttpSessionKeyOverrideFindings(
  cfg: OpenClawConfig,
): SecurityAuditFinding[] {
  const findings: SecurityAuditFinding[] = [];
  const chatCompletionsEnabled = cfg.gateway?.http?.endpoints?.chatCompletions?.enabled === true;
  const responsesEnabled = cfg.gateway?.http?.endpoints?.responses?.enabled === true;
  if (!chatCompletionsEnabled && !responsesEnabled) {
    return findings;
  }

  const enabledEndpoints = [
    chatCompletionsEnabled ? "/v1/chat/completions" : null,
    responsesEnabled ? "/v1/responses" : null,
  ].filter((entry): entry is string => Boolean(entry));

  findings.push({
    checkId: "gateway.http.session_key_override_enabled",
    severity: "info",
    title: "HTTP API session-key override is enabled",
    detail:
      `${enabledEndpoints.join(", ")} accept x-openclaw-session-key for per-request session routing. ` +
      "Treat API credential holders as trusted principals.",
  });

  return findings;
}

export function collectGatewayHttpNoAuthFindings(
  cfg: OpenClawConfig,
  env: NodeJS.ProcessEnv,
  options: GatewayAuthAuditOptions = {},
): SecurityAuditFinding[] {
  const findings: SecurityAuditFinding[] = [];
  const tailscaleMode = cfg.gateway?.tailscale?.mode ?? "off";
  const auth = resolveGatewayAuthForConfig({
    config: cfg,
    authOverride: options.gatewayAuthOverride,
    tailscaleMode,
    env,
  });
  if (hasResolvedGatewayHttpAuth(auth)) {
    return findings;
  }

  const chatCompletionsEnabled = cfg.gateway?.http?.endpoints?.chatCompletions?.enabled === true;
  const responsesEnabled = cfg.gateway?.http?.endpoints?.responses?.enabled === true;
  const adminHttpRpcEnabled = cfg.plugins?.entries?.["admin-http-rpc"]?.enabled === true;
  const enabledEndpoints = [
    "/tools/invoke",
    chatCompletionsEnabled ? "/v1/chat/completions" : null,
    responsesEnabled ? "/v1/responses" : null,
    adminHttpRpcEnabled ? "/api/v1/admin/rpc" : null,
  ].filter((entry): entry is string => Boolean(entry));

  const remoteExposure = isGatewayRemotelyExposed(cfg);
  findings.push({
    checkId: "gateway.http.no_auth",
    severity: remoteExposure ? "critical" : "warn",
    title: "Gateway HTTP APIs are reachable without auth",
    detail:
      `gateway.auth.mode="none" leaves ${enabledEndpoints.join(", ")} callable without a shared secret. ` +
      "Treat this as trusted-local only and avoid exposing the gateway beyond loopback.",
    remediation:
      "Set gateway.auth.mode to token/password (recommended). If you intentionally keep mode=none, keep gateway.bind=loopback and disable optional HTTP endpoints/plugins.",
  });

  return findings;
}

export function collectSandboxDockerNoopFindings(cfg: OpenClawConfig): SecurityAuditFinding[] {
  const findings: SecurityAuditFinding[] = [];
  const configuredPaths: string[] = [];
  const agents = listAgentEntries(cfg);

  const defaultsSandbox = cfg.agents?.defaults?.sandbox;
  const hasDefaultDocker = hasConfiguredDockerConfig(
    defaultsSandbox?.docker as Record<string, unknown> | undefined,
  );
  const defaultMode = defaultsSandbox?.mode ?? "off";
  const hasAnySandboxEnabledAgent = agents.some((entry) => {
    if (!entry || typeof entry !== "object" || typeof entry.id !== "string") {
      return false;
    }
    return resolveSandboxConfigForAgent(cfg, entry.id).mode !== "off";
  });
  if (hasDefaultDocker && defaultMode === "off" && !hasAnySandboxEnabledAgent) {
    configuredPaths.push("agents.defaults.sandbox.docker");
  }

  for (const entry of agents) {
    if (!entry || typeof entry !== "object" || typeof entry.id !== "string") {
      continue;
    }
    if (!hasConfiguredDockerConfig(entry.sandbox?.docker as Record<string, unknown> | undefined)) {
      continue;
    }
    if (resolveSandboxConfigForAgent(cfg, entry.id).mode === "off") {
      configuredPaths.push(`agents.entries.${entry.id}.sandbox.docker`);
    }
  }

  if (configuredPaths.length === 0) {
    return findings;
  }

  findings.push({
    checkId: "sandbox.docker_config_mode_off",
    severity: "warn",
    title: "Sandbox docker settings configured while sandbox mode is off",
    detail:
      "These docker settings will not take effect until sandbox mode is enabled:\n" +
      configuredPaths.map((entry) => `- ${entry}`).join("\n"),
    remediation:
      'Enable sandbox mode (`agents.defaults.sandbox.mode="non-main"` or `"all"`) where needed, or remove unused docker settings.',
  });

  return findings;
}

export function collectSandboxDangerousConfigFindings(cfg: OpenClawConfig): SecurityAuditFinding[] {
  const findings: SecurityAuditFinding[] = [];
  const agents = listAgentEntries(cfg);

  const configs: Array<{ source: string; docker: Record<string, unknown> }> = [];
  const defaultDocker = cfg.agents?.defaults?.sandbox?.docker;
  if (defaultDocker && typeof defaultDocker === "object") {
    configs.push({
      source: "agents.defaults.sandbox.docker",
      docker: defaultDocker as Record<string, unknown>,
    });
  }
  for (const entry of agents) {
    if (!entry || typeof entry !== "object" || typeof entry.id !== "string") {
      continue;
    }
    const agentDocker = entry.sandbox?.docker;
    if (agentDocker && typeof agentDocker === "object") {
      configs.push({
        source: `agents.entries.${entry.id}.sandbox.docker`,
        docker: agentDocker as Record<string, unknown>,
      });
    }
  }

  for (const { source, docker } of configs) {
    const binds = Array.isArray(docker.binds) ? docker.binds : [];
    for (const bind of binds) {
      if (typeof bind !== "string") {
        continue;
      }
      const blocked = getBlockedBindReason(bind);
      if (!blocked) {
        continue;
      }
      if (blocked.kind === "non_absolute") {
        findings.push({
          checkId: "sandbox.bind_mount_non_absolute",
          severity: "warn",
          title: "Sandbox bind mount uses a non-absolute source path",
          detail:
            `${source}.binds contains "${bind}" which uses source path "${blocked.sourcePath}". ` +
            "Non-absolute bind sources are hard to validate safely and may resolve unexpectedly.",
          remediation: `Rewrite "${bind}" to use an absolute host path (for example: /home/user/project:/project:ro).`,
        });
        continue;
      }
      if (blocked.kind !== "covers" && blocked.kind !== "targets") {
        continue;
      }
      const verb = blocked.kind === "covers" ? "covers" : "targets";
      findings.push({
        checkId: "sandbox.dangerous_bind_mount",
        severity: "critical",
        title: "Dangerous bind mount in sandbox config",
        detail:
          `${source}.binds contains "${bind}" which ${verb} blocked path "${blocked.blockedPath}". ` +
          "This can expose host system directories or the Docker socket to sandbox containers.",
        remediation: `Remove "${bind}" from ${source}.binds. Use project-specific paths instead.`,
      });
    }

    const network = typeof docker.network === "string" ? docker.network : undefined;
    const normalizedNetwork = normalizeNetworkMode(network);
    if (isDangerousNetworkMode(network)) {
      const modeLabel = normalizedNetwork === "host" ? '"host"' : `"${network}"`;
      const detail =
        normalizedNetwork === "host"
          ? `${source}.network is "host" which bypasses container network isolation entirely.`
          : `${source}.network is ${modeLabel} which joins another container namespace and can bypass sandbox network isolation.`;
      findings.push({
        checkId: "sandbox.dangerous_network_mode",
        severity: "critical",
        title: "Dangerous network mode in sandbox config",
        detail,
        remediation:
          `Set ${source}.network to "bridge", "none", or a custom bridge network name.` +
          ` Use ${source}.dangerouslyAllowContainerNamespaceJoin=true only as a break-glass override when you fully trust this runtime.`,
      });
    }

    const seccompProfile =
      typeof docker.seccompProfile === "string" ? docker.seccompProfile : undefined;
    if (normalizeOptionalLowercaseString(seccompProfile) === "unconfined") {
      findings.push({
        checkId: "sandbox.dangerous_seccomp_profile",
        severity: "critical",
        title: "Seccomp unconfined in sandbox config",
        detail: `${source}.seccompProfile is "unconfined" which disables syscall filtering.`,
        remediation: `Remove ${source}.seccompProfile or use a custom seccomp profile file.`,
      });
    }

    const apparmorProfile =
      typeof docker.apparmorProfile === "string" ? docker.apparmorProfile : undefined;
    if (normalizeOptionalLowercaseString(apparmorProfile) === "unconfined") {
      findings.push({
        checkId: "sandbox.dangerous_apparmor_profile",
        severity: "critical",
        title: "AppArmor unconfined in sandbox config",
        detail: `${source}.apparmorProfile is "unconfined" which disables AppArmor enforcement.`,
        remediation: `Remove ${source}.apparmorProfile or use a named AppArmor profile.`,
      });
    }
  }

  return findings;
}

export function collectNodeDenyCommandPatternFindings(cfg: OpenClawConfig): SecurityAuditFinding[] {
  const findings: SecurityAuditFinding[] = [];
  const denyListRaw = cfg.gateway?.nodes?.commands?.deny;
  if (!Array.isArray(denyListRaw) || denyListRaw.length === 0) {
    return findings;
  }

  const denyList = denyListRaw.map(normalizeNodeCommand).filter(Boolean);
  if (denyList.length === 0) {
    return findings;
  }

  const knownCommands = listKnownNodeCommands(cfg);
  const patternLike = denyList.filter((entry) => looksLikeNodeCommandPattern(entry));
  const unknownExact = denyList.filter(
    (entry) => !looksLikeNodeCommandPattern(entry) && !knownCommands.has(entry),
  );
  if (patternLike.length === 0 && unknownExact.length === 0) {
    return findings;
  }

  const detailParts: string[] = [];
  if (patternLike.length > 0) {
    detailParts.push(
      `Pattern-like entries (not supported by exact matching): ${patternLike.join(", ")}`,
    );
  }
  if (unknownExact.length > 0) {
    const unknownDetails = unknownExact
      .map((entry) => {
        const suggestions = suggestKnownNodeCommands(entry, knownCommands);
        if (suggestions.length === 0) {
          return entry;
        }
        return `${entry} (did you mean: ${suggestions.join(", ")})`;
      })
      .join(", ");

    detailParts.push(
      `Unknown command names (not in defaults/gateway.nodes.commands.allow): ${unknownDetails}`,
    );
  }
  const examples = Array.from(knownCommands).slice(0, 8);

  findings.push({
    checkId: "gateway.nodes.deny_commands_ineffective",
    severity: "warn",
    title: "Some gateway.nodes.commands.deny entries are ineffective",
    detail:
      "gateway.nodes.commands.deny uses exact node command-name matching only (for example `system.run`), not shell-text filtering inside a command payload.\n" +
      detailParts.map((entry) => `- ${entry}`).join("\n"),
    remediation:
      `Use exact command names (for example: ${examples.join(", ")}). ` +
      "If you need broader restrictions, remove risky command IDs from gateway.nodes.commands.allow/default workflows and tighten tools.exec policy.",
  });

  return findings;
}

export function collectNodeDangerousAllowCommandFindings(
  cfg: OpenClawConfig,
): SecurityAuditFinding[] {
  const findings: SecurityAuditFinding[] = [];
  const allowRaw = cfg.gateway?.nodes?.commands?.allow;
  if (!Array.isArray(allowRaw) || allowRaw.length === 0) {
    return findings;
  }

  const allow = new Set(allowRaw.map(normalizeNodeCommand).filter(Boolean));
  if (allow.size === 0) {
    return findings;
  }

  const deny = new Set((cfg.gateway?.nodes?.commands?.deny ?? []).map(normalizeNodeCommand));
  const dangerousAllowed = [
    ...DEFAULT_DANGEROUS_NODE_COMMANDS,
    ...listDangerousPluginNodeCommands(),
  ].filter((cmd) => allow.has(cmd) && !deny.has(cmd));
  if (dangerousAllowed.length === 0) {
    return findings;
  }

  findings.push({
    checkId: "gateway.nodes.allow_commands_dangerous",
    severity: isGatewayRemotelyExposed(cfg) ? "critical" : "warn",
    title: "Dangerous node commands explicitly enabled",
    detail:
      `gateway.nodes.commands.allow includes: ${dangerousAllowed.join(", ")}. ` +
      "These commands can trigger high-impact device actions or read sensitive data (desktop input/camera/screen/contacts/calendar/reminders/health/SMS/file).",
    remediation:
      "Remove these entries from gateway.nodes.commands.allow (recommended). " +
      "If you keep them, treat gateway auth as full operator access and keep gateway exposure local/tailnet-only.",
  });

  return findings;
}

export function collectMinimalProfileOverrideFindings(cfg: OpenClawConfig): SecurityAuditFinding[] {
  const findings: SecurityAuditFinding[] = [];
  if (cfg.tools?.profile !== "minimal") {
    return findings;
  }

  const overrides = listAgentEntries(cfg)
    .filter((entry): entry is { id: string; tools?: AgentToolsConfig } => {
      return Boolean(
        entry &&
        typeof entry === "object" &&
        typeof entry.id === "string" &&
        entry.tools?.profile &&
        entry.tools.profile !== "minimal",
      );
    })
    .map((entry) => `${entry.id}=${entry.tools?.profile}`);

  if (overrides.length === 0) {
    return findings;
  }

  findings.push({
    checkId: "tools.profile_minimal_overridden",
    severity: "warn",
    title: "Global tools.profile=minimal is overridden by agent profiles",
    detail:
      "Global minimal profile is set, but these agent profiles take precedence:\n" +
      overrides.map((entry) => `- agents.entries.${entry}`).join("\n"),
    remediation:
      'Set those agents to `tools.profile="minimal"` (or remove the agent override) if you want minimal tools enforced globally.',
  });

  return findings;
}

export function collectDelegatedAdministrationFindings(
  cfg: OpenClawConfig,
  channelMetadata: readonly PluginPackageChannel[] = [],
): SecurityAuditFinding[] {
  const findings: SecurityAuditFinding[] = [];
  const agentIds = listAgentIds(cfg);
  if (agentIds.length === 0) {
    return findings;
  }
  const approvals = loadExecApprovals();
  const openRoutes = listConfiguredOpenInboundAgentRoutes(cfg, channelMetadata);
  for (const agentId of agentIds) {
    const agent = resolveAgentConfig(cfg, agentId);
    const sandboxMode = resolveSandboxConfigForAgent(cfg, agentId).mode;
    const workspaceOnly = resolveEffectiveToolFsWorkspaceOnly({ cfg, agentId });
    const model = resolveDefaultModelForAgent({ cfg, agentId });
    const capabilityProfile = resolveConversationCapabilityProfile({
      config: cfg,
      agentId,
      modelProvider: model?.provider,
      modelId: model?.model,
    });
    // Non-main sandboxing still leaves the agent's main session on the host.
    if (
      agentId === SYSTEM_AGENT_ID ||
      sandboxMode === "all" ||
      workspaceOnly ||
      !isConversationToolAllowed(capabilityProfile, "openclaw") ||
      !isGatewayToolAllowedWithoutAction("openclaw", cfg)
    ) {
      continue;
    }
    const defaults = resolveExecDefaults({ cfg, agentId, execApprovals: approvals });
    const projected = projectEffectiveExecPolicy({
      base: defaults,
      modelExecCeilings: resolveModelExecCeilings({
        cfg,
        agentId,
        modelProvider: model?.provider,
        modelId: model?.model,
      }),
    });
    const execPolicy = {
      ...defaults,
      security: projected.security ?? defaults.security,
      ask: projected.ask ?? defaults.ask,
    };
    try {
      assertDelegatedChangesAutoApproved({
        config: cfg,
        agentId,
        execPolicy,
        readExecPolicy: () => execPolicy,
        execAuthority: () => {
          if (
            !isConversationToolAllowed(capabilityProfile, "exec") ||
            !isGatewayToolAllowedWithoutAction("exec", cfg) ||
            agent?.runtime?.type === "acp"
          ) {
            return undefined;
          }
          if (model) {
            // A native/CLI executor cannot be certified by Gateway config alone.
            try {
              const primary = resolveConfiguredPrimaryModelForAgent({ cfg, agentId });
              if (
                resolveRunEntryCliRuntime({
                  config: cfg,
                  agentId,
                  provider: model.provider,
                  model: model.model,
                  authProfileId: primary ? splitTrailingAuthProfile(primary).profile : undefined,
                }).useCliExecution
              ) {
                return undefined;
              }
              const runtime = resolveAgentHarnessSelectionDecision({
                config: cfg,
                agentId,
                provider: model.provider,
                modelId: model.model,
              });
              if (
                !runtime.builtIn ||
                runtime.selectedReason === "cli_runtime_passthrough_openclaw"
              ) {
                return undefined;
              }
            } catch {
              return undefined;
            }
          }
          return "gateway-host";
        },
        workspaceOnly,
      });
    } catch (error) {
      if (error instanceof DelegatedChangeApprovalRequiredError) {
        continue;
      }
      throw error;
    }
    const openPaths = [...(openRoutes.get(agentId) ?? [])].toSorted();
    const agentPath = appendConfigPathSegment("agents.entries", agentId);
    findings.push({
      checkId: "tools.openclaw.auto_approve_changes",
      severity: openPaths.length > 0 ? "critical" : "warn",
      title: "Delegated administration can auto-approve changes",
      detail:
        `Agent ${JSON.stringify(agentId)} has standing authorization for permitted system-agent changes. ` +
        "These changes can enable Gateway-host code execution even when direct execution or editing tools are denied. " +
        "Containment and operation restrictions still apply." +
        (openPaths.length > 0
          ? ` Open DM/group access was detected on this agent's channels:\n${openPaths.map((entry) => `- ${entry}`).join("\n")}`
          : ""),
      remediation: `Set tools.openclaw.autoApproveChanges: false globally or ${agentPath}.tools.openclaw.autoApproveChanges: false for this agent to require human approval. Per-agent overrides take precedence.`,
    });
  }
  return findings;
}

export function collectExposureMatrixFindings(
  cfg: OpenClawConfig,
  openInboundPolicies = listConfiguredOpenInboundPolicyPaths(cfg),
): SecurityAuditFinding[] {
  const findings: SecurityAuditFinding[] = [];
  if (openInboundPolicies.length === 0) {
    return findings;
  }

  const elevatedEnabled = cfg.tools?.elevated?.enabled !== false;
  if (elevatedEnabled) {
    findings.push({
      checkId: "security.exposure.open_groups_with_elevated",
      severity: "critical",
      title: "Open group/DM policy with elevated tools enabled",
      detail:
        `Found inbound policy="open" at:\n${openInboundPolicies.map((p) => `- ${p}`).join("\n")}\n` +
        "With tools.elevated enabled, a prompt injection in those conversations can become a high-impact incident.",
      remediation:
        'Set each listed group/DM policy to "allowlist" and keep elevated allowlists extremely tight.',
    });
  }

  const { riskyContexts, hasRuntimeRisk, controlPlaneContexts } = collectToolExposureContexts(cfg);

  if (riskyContexts.length > 0) {
    findings.push({
      checkId: "security.exposure.open_groups_with_runtime_or_fs",
      severity: hasRuntimeRisk ? "critical" : "warn",
      title: "Open group/DM policy with runtime/filesystem tools exposed",
      detail:
        `Found inbound policy="open" at:\n${openInboundPolicies.map((p) => `- ${p}`).join("\n")}\n` +
        `Risky tool exposure contexts:\n${riskyContexts.map((line) => `- ${line}`).join("\n")}\n` +
        "Prompt injection in open conversations can trigger command/file actions in these contexts.",
      remediation:
        'For open groups or DMs, prefer tools.profile="messaging" (or deny group:runtime/group:fs), set tools.fs.workspaceOnly=true, and use agents.defaults.sandbox.mode="all" for exposed agents.',
    });
  }

  if (controlPlaneContexts.length > 0) {
    findings.push({
      checkId: "security.exposure.open_groups_with_control_plane_tools",
      severity: "critical",
      title: "Open group/DM policy with control-plane tools exposed",
      detail:
        `Found inbound policy="open" at:\n${openInboundPolicies.map((p) => `- ${p}`).join("\n")}\n` +
        `Control-plane tool exposure contexts:\n${controlPlaneContexts.map((line) => `- ${line}`).join("\n")}\n` +
        "Prompt injection in open conversations can trigger OpenClaw updates, plugin changes, or scheduled automation.",
      remediation: `For open groups or DMs, deny control-plane tools (${GATEWAY_CONTROL_PLANE_TOOLS.map((tool) => `\`${tool}\``).join(", ")}) and prefer tools.profile="messaging". Tighten dmPolicy/groupPolicy to pairing or allowlist when possible.`,
    });
  }

  return findings;
}

export function collectLikelyMultiUserSetupFindings(
  cfg: OpenClawConfig,
  openInboundPolicies = listConfiguredOpenInboundPolicyPaths(cfg),
): SecurityAuditFinding[] {
  const findings: SecurityAuditFinding[] = [];
  const mainGroupScopes = listEffectiveGroupRouteBindings(cfg)
    .filter((binding) => binding.session?.groupScope === "main")
    .map(
      (binding) =>
        `- bindings[].session.groupScope="main": ${describeBinding(binding)} (agent=${binding.agentId})`,
    );
  if (cfg.session?.groupScope === "main") {
    mainGroupScopes.unshift(
      '- session.groupScope="main" (global: all group/channel rooms unless a binding overrides it)',
    );
  }
  if (mainGroupScopes.length > 0) {
    findings.push({
      checkId: "security.trust_model.group_scope_main",
      severity: "warn",
      title: "Group rooms share the main session",
      detail:
        "The following group routing scopes merge room conversations into the agent main session:\n" +
        mainGroupScopes.join("\n") +
        "\nEvery member of each affected room shares the main-session context. Use this only for mutually trusted rooms.",
      remediation:
        'Use session.groupScope="per-group" globally and remove binding overrides, or reserve "main" for rooms whose members you trust: https://docs.openclaw.ai/channels/groups#session-keys',
    });
  }

  const signals = listPotentialMultiUserSignals(cfg, openInboundPolicies);
  if (signals.length === 0) {
    return findings;
  }

  const { riskyContexts, hasRuntimeRisk } = collectToolExposureContexts(cfg);
  const impactLine = hasRuntimeRisk
    ? "Runtime/process tools are exposed without full sandboxing in at least one context."
    : "No unguarded runtime/process tools were detected by this heuristic.";
  const riskyContextsDetail =
    riskyContexts.length > 0
      ? `Potential high-impact tool exposure contexts:\n${riskyContexts.map((line) => `- ${line}`).join("\n")}`
      : "No unguarded runtime/filesystem contexts detected.";

  findings.push({
    checkId: "security.trust_model.multi_user_heuristic",
    severity: "warn",
    title: "Potential multi-user setup detected (personal-assistant model warning)",
    detail:
      "Heuristic signals indicate this gateway may be reachable by multiple users:\n" +
      signals.map((signal) => `- ${signal}`).join("\n") +
      `\n${impactLine}\n${riskyContextsDetail}\n` +
      "OpenClaw's default security model is personal-assistant (one trusted operator boundary), not hostile multi-tenant isolation on one shared gateway. For mutually untrusted users or organizations, run separate Gateways with separate credentials, ideally under separate OS users or hosts: https://docs.openclaw.ai/gateway/security/trust-model",
    remediation:
      'If users may be mutually untrusted, split trust boundaries (separate gateways + credentials, ideally separate OS users/hosts). If you intentionally run shared-user access, set agents.defaults.sandbox.mode="all", keep tools.fs.workspaceOnly=true, deny runtime/fs/web tools unless required, and keep personal/private identities + credentials off that runtime.',
  });

  return findings;
}

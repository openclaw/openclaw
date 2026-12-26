import path from "node:path";
import { isCanonicalDottedDecimalIPv4, isLoopbackIpAddress } from "@openclaw/net-policy/ip";
import { parseAgentSessionKeyParts } from "@openclaw/session-url-contract";
import { sanitizeForLog } from "../../packages/terminal-core/src/ansi-strip.js";
import { withAgentRosterFactsBatch } from "../agents/agent-roster.js";
import {
  listAgentEntries,
  listAgentEntriesWithSource,
  listAgentIds,
  resolveAgentWorkspaceDir,
  resolveConfiguredAgentId,
  resolveAmbientOwnerAgentId,
} from "../agents/agent-scope.js";
import {
  resolveSandboxBackendId,
  resolveSandboxDockerEnv,
  resolveSandboxScope,
} from "../agents/sandbox/config-contract.js";
import { createToolPolicyMatcher } from "../agents/tool-policy-match.js";
import { LEGACY_AGENT_ROSTER_RULES } from "../commands/doctor/shared/legacy-config-migrations.runtime.entries.js";
import {
  isToolPolicyPath,
  TOOL_POLICY_ROOTS,
} from "../commands/doctor/shared/legacy-tool-policy-scopes.js";
import { collectLegacyToolsBySenderIssues } from "../commands/doctor/shared/legacy-tools-by-sender.js";
import { resolveSessionStoreIdentity } from "../gateway/session-store-key.js";
import { getContainerEnvFileEntryIssue } from "../infra/container-env-file.js";
import { formatErrorMessage } from "../infra/errors.js";
import { isPathInside } from "../infra/path-guards.js";
import { LINEAR_MATCHER_SOURCES } from "../logging/redact-linear-matchers.js";
import { parseRedactPatternSource } from "../logging/redact-pattern-runtime.js";
import { PEM_REDACT_PATTERN_SOURCE } from "../logging/redact-pem.js";
import { normalizeAgentIdSelectorStrict } from "../routing/session-key.js";
import { compileConfigRegex } from "../security/config-regex.js";
import {
  isAvatarDataUrl,
  isAvatarHttpUrl,
  isAvatarWorkspacePath,
} from "../shared/avatar-policy.js";
import {
  formatUnsafeGatewayTailscaleNoAuthMessage,
  isUnsafeGatewayTailscaleNoAuth,
} from "../shared/gateway-tailscale-auth-policy.js";
import { isRecord } from "../utils.js";
import { findDuplicateAgentDirs, formatDuplicateAgentDirError } from "./agent-dirs.js";
import { attachAgentListProjection } from "./agent-list-projection.js";
import { applySessionDefaults } from "./defaults.js";
import { applyImplicitAgentRosterDefaults } from "./implicit-agent-roster.js";
import { findLegacyConfigRuleIssues } from "./legacy.shared.js";
import { materializeRuntimeConfig } from "./materialize.js";
import { createModelPolicyRefValidator } from "./model-policy-ref.js";
import { isBuiltInModelProviderOverlayId } from "./model-provider-overlay-ids.js";
import type { ConfigValidationIssue, OpenClawConfig } from "./types.js";
import { collectRawBundledChannelConfigIssues } from "./validation-channel-rules.js";
import {
  collectUnsupportedSecretRefPolicyIssues,
  mapZodIssueToConfigIssue,
  mergeUnsupportedMutableSecretRefIssues,
  withConfigIssuePath,
} from "./validation-issues.js";
import { OpenClawSchema } from "./zod-schema.js";
import { McpServerNameSchema, NodeHostMcpServerNameSchema } from "./zod-schema.root-support.js";

export function collectRedactPatternWarnings(config: OpenClawConfig): ConfigValidationIssue[] {
  const patterns = config.logging?.redactPatterns;
  if (!Array.isArray(patterns)) {
    return [];
  }
  const warnings: ConfigValidationIssue[] = [];
  patterns.forEach((raw, index) => {
    if (raw === PEM_REDACT_PATTERN_SOURCE || LINEAR_MATCHER_SOURCES.has(raw)) {
      return;
    }
    const compiled = compileConfigRegex(...parseRedactPatternSource(raw));
    if (compiled?.reason) {
      const repair =
        compiled.reason === "invalid-regex"
          ? "Fix the regex syntax"
          : "Rewrite the nested repetition, for example (a+)+ as a+";
      warnings.push({
        path: `logging.redactPatterns.${index}`,
        message: `Redaction pattern is ignored (${compiled.reason}); values it should mask stay visible in logs and diagnostics. ${repair}, then run openclaw config validate again.`,
      });
    }
  });
  return warnings;
}

export function collectDeniedWritePatchWarnings(config: OpenClawConfig): ConfigValidationIssue[] {
  const warnings: ConfigValidationIssue[] = [];
  const visit = (value: unknown, segments: string[]): void => {
    if (Array.isArray(value)) {
      value.forEach((entry, index) => visit(entry, [...segments, String(index)]));
      return;
    }
    if (!isRecord(value)) {
      return;
    }
    const { allow, deny } = value;
    if (
      isToolPolicyPath(segments) &&
      Array.isArray(allow) &&
      allow.length > 0 &&
      allow.every((entry): entry is string => typeof entry === "string") &&
      Array.isArray(deny) &&
      deny.length > 0 &&
      deny.every((entry): entry is string => typeof entry === "string")
    ) {
      const explicitlyAllows = createToolPolicyMatcher({ allow }, false);
      if (
        explicitlyAllows("write") &&
        !createToolPolicyMatcher({ deny })("write") &&
        !explicitlyAllows("apply_patch") &&
        !createToolPolicyMatcher({ allow, deny })("apply_patch")
      ) {
        warnings.push(
          withConfigIssuePath(
            {
              path: segments.join("."),
              errorCode: "tool-policy-denied-write-patch",
              message:
                "write matches both allow and deny. Deny wins, so this policy does not grant apply_patch through write. If patching is intended, explicitly allow apply_patch; other restrictions still apply.",
            },
            segments,
          ),
        );
      }
    }
    for (const [key, entry] of Object.entries(value)) {
      visit(entry, [...segments, key]);
    }
  };
  for (const root of TOOL_POLICY_ROOTS) {
    if (root !== "gateway") {
      visit(config[root], [root]);
    }
  }
  return warnings;
}

function materializeBundledModelProviderOverlays(config: OpenClawConfig): OpenClawConfig {
  const providers = config.models?.providers;
  if (!providers) {
    return config;
  }
  let nextProviders: typeof providers | undefined;
  for (const [providerId, providerConfig] of Object.entries(providers)) {
    if (
      !isBuiltInModelProviderOverlayId(providerId) ||
      (providerConfig.baseUrl && Array.isArray(providerConfig.models))
    ) {
      continue;
    }
    nextProviders ??= { ...providers };
    nextProviders[providerId] = {
      ...providerConfig,
      baseUrl: providerConfig.baseUrl ?? "",
      models: providerConfig.models ?? [],
    };
  }
  return nextProviders
    ? { ...config, models: { ...config.models, providers: nextProviders } }
    : config;
}

function stripPreservedLegacyRootKeysForValidation(
  raw: unknown,
  keys?: readonly string[],
): unknown {
  if (!keys || keys.length === 0 || !isRecord(raw)) {
    return raw;
  }
  const next = { ...raw };
  for (const key of keys) {
    delete next[key];
  }
  return next;
}

function collectMcpServerNameIssues(raw: unknown): ConfigValidationIssue[] {
  if (!isRecord(raw)) {
    return [];
  }
  const mcp = isRecord(raw.mcp) ? raw.mcp : undefined;
  const nodeHost = isRecord(raw.nodeHost) ? raw.nodeHost : undefined;
  const nodeHostMcp = isRecord(nodeHost?.mcp) ? nodeHost.mcp : undefined;
  const locations = [
    {
      path: ["mcp", "servers"] as const,
      servers: isRecord(mcp?.servers) ? mcp.servers : undefined,
      schema: McpServerNameSchema,
    },
    {
      path: ["nodeHost", "mcp", "servers"] as const,
      servers: isRecord(nodeHostMcp?.servers) ? nodeHostMcp.servers : undefined,
      schema: NodeHostMcpServerNameSchema,
    },
  ];
  const issues: ConfigValidationIssue[] = [];
  for (const location of locations) {
    for (const serverName of Object.keys(location.servers ?? {})) {
      const result = location.schema.safeParse(serverName);
      if (result.success) {
        continue;
      }
      const pathSegments = [...location.path, serverName];
      for (const issue of result.error.issues) {
        issues.push(
          withConfigIssuePath(
            { path: pathSegments.join("."), message: issue.message },
            pathSegments,
          ),
        );
      }
    }
  }
  return issues;
}

function isWorkspaceAvatarPath(value: string, workspaceDir: string): boolean {
  const workspaceRoot = path.resolve(workspaceDir);
  const resolved = path.resolve(workspaceRoot, value);
  return isPathInside(workspaceRoot, resolved);
}

function createIdentityAvatarIssue(
  source: ReturnType<typeof listAgentEntriesWithSource>[number]["source"],
  message: string,
): ConfigValidationIssue {
  const pathSegments =
    source.kind === "entries"
      ? (["agents", "entries", source.key, "identity", "avatar"] as const)
      : (["agents", "list", source.index, "identity", "avatar"] as const);
  return withConfigIssuePath({ path: pathSegments.join("."), message }, pathSegments);
}

function validateIdentityAvatar(
  config: OpenClawConfig,
  env?: NodeJS.ProcessEnv,
): ConfigValidationIssue[] {
  const agents = listAgentEntriesWithSource(config);
  const issues: ConfigValidationIssue[] = [];
  for (const { entry, source } of agents) {
    const avatarRaw = entry.identity?.avatar;
    if (typeof avatarRaw !== "string") {
      continue;
    }
    const avatar = avatarRaw.trim();
    if (!avatar || isAvatarDataUrl(avatar) || isAvatarHttpUrl(avatar)) {
      continue;
    }
    if (!isAvatarWorkspacePath(avatar)) {
      issues.push(
        createIdentityAvatarIssue(
          source,
          "identity.avatar must be a workspace-relative path, http(s) URL, or data URI.",
        ),
      );
      continue;
    }
    const workspaceDir = resolveAgentWorkspaceDir(
      config,
      entry.id ?? resolveAmbientOwnerAgentId(config),
      env,
    );
    if (!isWorkspaceAvatarPath(avatar, workspaceDir)) {
      issues.push(
        createIdentityAvatarIssue(source, "identity.avatar must stay within the agent workspace."),
      );
    }
  }
  return issues;
}

function validateGatewayTailscaleBind(config: OpenClawConfig): ConfigValidationIssue[] {
  const tailscaleMode = config.gateway?.tailscale?.mode ?? "off";
  if (tailscaleMode !== "serve" && tailscaleMode !== "funnel") {
    return [];
  }
  const bindMode = config.gateway?.bind ?? "loopback";
  if (bindMode === "loopback") {
    return [];
  }
  const customBindHost = config.gateway?.customBindHost;
  if (
    bindMode === "custom" &&
    isCanonicalDottedDecimalIPv4(customBindHost) &&
    isLoopbackIpAddress(customBindHost)
  ) {
    return [];
  }
  return [
    {
      path: "gateway.bind",
      message:
        `gateway.bind must resolve to loopback when gateway.tailscale.mode=${tailscaleMode} ` +
        '(use gateway.bind="loopback" or gateway.bind="custom" with gateway.customBindHost="127.0.0.1")',
    },
  ];
}

function validateGatewayTailscaleAuth(config: OpenClawConfig): ConfigValidationIssue[] {
  const tailscaleMode = config.gateway?.tailscale?.mode ?? "off";
  if (!isUnsafeGatewayTailscaleNoAuth({ authMode: config.gateway?.auth?.mode, tailscaleMode })) {
    return [];
  }
  return [
    {
      path: "gateway.auth.mode",
      message: formatUnsafeGatewayTailscaleNoAuthMessage(tailscaleMode),
    },
  ];
}

function validateNotificationSessionKey(config: OpenClawConfig): ConfigValidationIssue[] {
  const sessionKey = config.gateway?.nodes?.notifications?.sessionKey;
  if (sessionKey === undefined) {
    return [];
  }
  const issue = (message: string) => [{ path: "gateway.nodes.notifications.sessionKey", message }];
  const parsed = parseAgentSessionKeyParts(sessionKey);
  if (!parsed) {
    return issue(`"${sessionKey}" is not an agent session key (agent:<id>:<session>).`);
  }
  const agent = normalizeAgentIdSelectorStrict(parsed.agentId);
  const rawAgentId = sessionKey.split(":", 2)[1];
  if (!agent.ok || rawAgentId !== parsed.agentId || !listAgentIds(config).includes(agent.value)) {
    return issue(`Unknown agent id "${rawAgentId}" (not in agents.entries).`);
  }
  try {
    resolveSessionStoreIdentity({ cfg: applySessionDefaults(config), sessionKey });
    return [];
  } catch (error) {
    return issue(`The Gateway cannot route to "${sessionKey}": ${formatErrorMessage(error)}`);
  }
}

function collectModelPolicyAllowIssues(config: OpenClawConfig): ConfigValidationIssue[] {
  const issues: ConfigValidationIssue[] = [];
  const defaultModels = config.agents?.defaults?.models;
  const validateRefs = (
    refs: readonly string[] | undefined,
    configPath: string,
    agentModels?: typeof defaultModels,
  ) => {
    if (!refs?.length) {
      return;
    }
    const isValidRef = createModelPolicyRefValidator(defaultModels, agentModels);
    for (const [index, raw] of refs.entries()) {
      if (isValidRef(raw)) {
        continue;
      }
      issues.push({
        path: `${configPath}.${index}`,
        message:
          `invalid model policy ref: ${sanitizeForLog(JSON.stringify(raw))}. ` +
          'Use a configured alias, an exact "provider/model" ref, or a trailing prefix wildcard such as "provider/*", "provider/namespace/*" or "provider/family-*".',
      });
    }
  };

  validateRefs(config.agents?.defaults?.modelPolicy?.allow, "agents.defaults.modelPolicy.allow");
  for (const { entry: agent, source } of listAgentEntriesWithSource(config)) {
    const pathPrefix =
      source.kind === "entries" ? `agents.entries.${source.key}` : `agents.list.${source.index}`;
    validateRefs(agent.modelPolicy?.allow, `${pathPrefix}.modelPolicy.allow`, agent.models);
  }
  for (const [role, definition] of Object.entries(config.gateway?.roles?.definitions ?? {})) {
    const policy = definition.modelPolicy;
    if (!policy) {
      continue;
    }
    const pathPrefix = `gateway.roles.definitions.${role}.modelPolicy`;
    let sourceAgent: string;
    try {
      sourceAgent = resolveConfiguredAgentId(
        config,
        resolveAmbientOwnerAgentId(config, policy.sourceAgent),
      );
    } catch {
      issues.push({
        path: `${pathPrefix}.sourceAgent`,
        message: "Choose a configured source agent for this role's model policy.",
      });
      continue;
    }
    const models = listAgentEntries(config).find((agent) => agent.id === sourceAgent)?.models;
    validateRefs(policy.allow, `${pathPrefix}.allow`, models);
    validateRefs(policy.deny, `${pathPrefix}.deny`, models);
  }
  return issues;
}

function collectSandboxContainerEnvIssues(
  config: OpenClawConfig,
  sourceRaw?: unknown,
): ConfigValidationIssue[] {
  const agents = listAgentEntriesWithSource(config);
  if (
    !config.agents?.defaults?.sandbox?.docker?.env &&
    !agents.some(({ entry }) => entry.sandbox?.docker?.env)
  ) {
    return [];
  }
  const issues: ConfigValidationIssue[] = [];
  const seen = new Set<string>();
  const authoredAgents = isRecord(sourceRaw) ? listAgentEntriesWithSource(sourceRaw) : agents;
  const authoredById = new Map(authoredAgents.map((agent) => [agent.entry.id, agent]));

  const defaultSandbox = config.agents?.defaults?.sandbox;
  const effectiveAgents = agents.length > 0 ? agents : [undefined];
  for (const agent of effectiveAgents) {
    const agentSandbox = agent?.entry.sandbox;
    const scope = resolveSandboxScope({ scope: agentSandbox?.scope ?? defaultSandbox?.scope });
    const backend = resolveSandboxBackendId({
      agentBackend: agentSandbox?.backend,
      globalBackend: defaultSandbox?.backend,
    });
    if (backend !== "docker" && backend !== "podman") {
      continue;
    }
    const env = resolveSandboxDockerEnv({
      scope,
      globalEnv: defaultSandbox?.docker?.env,
      agentEnv: agentSandbox?.docker?.env,
    });
    const authoredAgent = agent ? (authoredById.get(agent.entry.id) ?? agent) : undefined;
    for (const [key, value] of Object.entries(env)) {
      const reason = getContainerEnvFileEntryIssue(key, value);
      if (!reason) {
        continue;
      }
      const agentOwnsValue =
        scope !== "shared" &&
        authoredAgent !== undefined &&
        Object.hasOwn(authoredAgent.entry.sandbox?.docker?.env ?? {}, key);
      const pathSegments =
        agentOwnsValue && authoredAgent
          ? authoredAgent.source.kind === "entries"
            ? ["agents", "entries", authoredAgent.source.key, "sandbox", "docker", "env", key]
            : ["agents", "list", authoredAgent.source.index, "sandbox", "docker", "env", key]
          : ["agents", "defaults", "sandbox", "docker", "env", key];
      const issuePath = pathSegments.join(".");
      const issueIdentity = JSON.stringify([issuePath, reason]);
      if (seen.has(issueIdentity)) {
        continue;
      }
      seen.add(issueIdentity);
      const backendName = backend === "podman" ? "Podman" : "Docker";
      const remediation =
        reason === "invalid-name"
          ? `Rename key ${JSON.stringify(key)} to use letters, digits, and underscores without a leading digit.`
          : `Use a single-line, non-NUL value for key ${JSON.stringify(key)}, or deliver multiline material through a mounted file or custom image.`;
      issues.push(
        withConfigIssuePath(
          {
            path: issuePath,
            message:
              `${backendName} sandbox backend requires portable environment names and single-line, non-NUL values because the secure env-file transport is line-delimited. ` +
              `${remediation} SSH/OpenShell backends may keep multiline values. Run openclaw doctor to report the invalid path; manual remediation is required.`,
          },
          pathSegments,
        ),
      );
    }
  }
  return issues;
}

export function validateConfigObjectRaw(
  raw: unknown,
  opts?: {
    sourceRaw?: unknown;
    touchedPaths?: ReadonlyArray<ReadonlyArray<string>>;
    validateBundledChannels?: boolean;
    preservedLegacyRootKeys?: readonly string[];
    env?: NodeJS.ProcessEnv;
    homedir?: () => string;
  },
): { ok: true; config: OpenClawConfig } | { ok: false; issues: ConfigValidationIssue[] } {
  const normalizedRaw = stripPreservedLegacyRootKeysForValidation(
    applyImplicitAgentRosterDefaults(raw),
    opts?.preservedLegacyRootKeys,
  );
  const rosterIssues = findLegacyConfigRuleIssues(normalizedRaw, LEGACY_AGENT_ROSTER_RULES);
  if (rosterIssues.length > 0) {
    return { ok: false, issues: rosterIssues };
  }
  const normalizedMcpServerNameIssueKeys = new Set(
    collectMcpServerNameIssues(normalizedRaw).map((issue) =>
      JSON.stringify([issue.path, issue.message]),
    ),
  );
  const mcpServerNameIssues = collectMcpServerNameIssues(opts?.sourceRaw).filter(
    (issue) => !normalizedMcpServerNameIssueKeys.has(JSON.stringify([issue.path, issue.message])),
  );
  const senderPolicyIssues = collectLegacyToolsBySenderIssues(normalizedRaw);
  if (senderPolicyIssues.length > 0) {
    return { ok: false, issues: senderPolicyIssues };
  }
  const policyIssues = collectUnsupportedSecretRefPolicyIssues(normalizedRaw);
  const validated = OpenClawSchema.safeParse(normalizedRaw);
  if (!validated.success || mcpServerNameIssues.length > 0) {
    const schemaIssues = validated.success
      ? mcpServerNameIssues
      : [...mcpServerNameIssues, ...validated.error.issues.map(mapZodIssueToConfigIssue)];
    return {
      ok: false,
      issues: mergeUnsupportedMutableSecretRefIssues(policyIssues, schemaIssues),
    };
  }
  const parsedConfig = validated.data as OpenClawConfig;
  const validatedConfig = attachAgentListProjection(
    materializeBundledModelProviderOverlays(parsedConfig),
  );
  const channelIssues =
    policyIssues.length > 0 || opts?.validateBundledChannels
      ? collectRawBundledChannelConfigIssues(validatedConfig)
      : [];
  if (channelIssues.length > 0) {
    return {
      ok: false,
      issues: mergeUnsupportedMutableSecretRefIssues(policyIssues, channelIssues),
    };
  }
  if (policyIssues.length > 0) {
    return { ok: false, issues: policyIssues };
  }
  const sandboxContainerEnvIssues = collectSandboxContainerEnvIssues(
    validatedConfig,
    opts?.sourceRaw,
  );
  if (sandboxContainerEnvIssues.length > 0) {
    return { ok: false, issues: sandboxContainerEnvIssues };
  }
  const duplicates = withAgentRosterFactsBatch(validatedConfig, () =>
    findDuplicateAgentDirs(validatedConfig, opts),
  );
  if (duplicates.length > 0) {
    return {
      ok: false,
      issues: [{ path: "agents.entries", message: formatDuplicateAgentDirError(duplicates) }],
    };
  }
  for (const validate of [
    () => validateIdentityAvatar(validatedConfig, opts?.env),
    () => validateGatewayTailscaleBind(validatedConfig),
    () => validateGatewayTailscaleAuth(validatedConfig),
    () => validateNotificationSessionKey(validatedConfig),
    () => collectModelPolicyAllowIssues(validatedConfig),
  ]) {
    const issues = validate();
    if (issues.length > 0) {
      return { ok: false, issues };
    }
  }
  return { ok: true, config: validatedConfig };
}

export function validateConfigObject(
  raw: unknown,
  opts?: {
    sourceRaw?: unknown;
  },
): { ok: true; config: OpenClawConfig } | { ok: false; issues: ConfigValidationIssue[] } {
  const result = validateConfigObjectRaw(raw, opts);
  if (!result.ok) {
    return result;
  }
  return {
    ok: true,
    config: attachAgentListProjection(materializeRuntimeConfig(result.config)),
  };
}

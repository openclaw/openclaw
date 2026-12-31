import path from "node:path";
import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import { shouldHandleTextCommands } from "../auto-reply/commands-text-routing.js";
import { isRestartEnabled } from "../config/commands.flags.js";
import { resolveNativeCommandsEnabled } from "../config/commands.js";
import { resolveControlUiSessionLinkBase } from "../config/control-ui-link-base.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { normalizeExecTarget } from "../infra/exec-approvals-core.js";
import { applyExecPolicyLayer } from "../infra/exec-policy.js";
import { resolveIdentityPathViaExistingAncestor } from "../infra/path-existence.js";
import { isPathInside } from "../infra/path-guards.js";
import { classifyAgentToolSource } from "../plugins/tool-metadata.js";
import { describeSystemAgentConfigConflict } from "../system-agent/setup-config-snapshot.js";
import type { PreparedTtsPreferences } from "../tts/tts-preferences.js";
import { buildTtsSystemPromptHintAsync } from "../tts/tts-settings.js";
import { resolveAgentConfig } from "./agent-scope.js";
import { isAgentToolExecutionAvailable } from "./agent-tool-availability.js";
import { resolveMainSessionDelegationMode } from "./delegation-guidance.js";
import type { ParticipationCeiling } from "./participation-ceiling.js";
import type { PreparedModelRuntimeSnapshot } from "./prepared-model-runtime.types.js";
import { assertSandboxPath } from "./sandbox-paths.js";
import { projectEffectiveExecPolicy } from "./session-permission-exec-mode.js";
import { buildAgentSystemPrompt, buildAgentSystemPromptParts } from "./system-prompt.js";
import { resolveOpenClawToolsFsPolicy } from "./tool-fs-policy.js";
import type { PreparedSessionPermissionPolicy } from "./tool-fs-policy.types.js";
import { resolveHostRootAsync } from "./workspace-write-scope.js";

type ConfiguredAgentSystemPromptParams = Parameters<typeof buildAgentSystemPrompt>[0] & {
  config?: OpenClawConfig;
  agentId?: string;
  sessionPermissionPolicy?: PreparedSessionPermissionPolicy;
  participationCeiling?: ParticipationCeiling;
  requireWorkspaceOnly?: boolean;
  /** Existing docs directories in preference order; the first reachable one wins. */
  docsPathCandidates?: readonly string[];
  prepareSessionProjectGuidance?: (canCreateSessions: boolean) => Promise<string | undefined>;
  preparedTtsPreferences?: PreparedTtsPreferences;
  tools?: { name: string; parameters: unknown }[];
  preparedModelRuntime?: Pick<PreparedModelRuntimeSnapshot, "configuredModelAliases">;
};

function buildModelAliasLines(owner: ConfiguredAgentSystemPromptParams["preparedModelRuntime"]) {
  if (!owner) {
    return [];
  }
  return (owner.configuredModelAliases ?? [])
    .toSorted((a, b) => a.alias.localeCompare(b.alias))
    .map(({ alias, provider, model }) => `- ${alias}: ${provider}/${model}`);
}

/**
 * Spelling of a reference path that the host read guard admits, or undefined
 * when this turn's file tools cannot reach it. Canonical containment alone is
 * not enough: the guard rewrites only its known cwd/root prefixes, so an
 * alias spelling must be respelled under the selected root and re-checked
 * through the guard itself.
 */
async function admittedReferencePath(params: {
  candidate: string;
  probeFile?: string;
  cwd: string;
  root: string;
  strictWorkspaceRoot: boolean;
}): Promise<string | undefined> {
  const candidate = params.candidate.trim();
  if (!candidate) {
    return undefined;
  }
  if (!path.isAbsolute(candidate)) {
    return candidate;
  }
  try {
    const selectedRoot = await resolveHostRootAsync(
      params.root,
      candidate,
      params.strictWorkspaceRoot,
    );
    const [canonicalConfiguredRoot, canonicalSelectedRoot, canonicalCandidate] = await Promise.all([
      resolveIdentityPathViaExistingAncestor(params.root),
      resolveIdentityPathViaExistingAncestor(selectedRoot),
      resolveIdentityPathViaExistingAncestor(candidate),
    ]);
    // Prefer the configured root's spelling: a selected root can itself be an
    // alias the guard admits as a bare directory while refusing child reads.
    const [spellingRoot, canonicalRoot] = isPathInside(canonicalConfiguredRoot, canonicalCandidate)
      ? [params.root, canonicalConfiguredRoot]
      : [selectedRoot, canonicalSelectedRoot];
    if (!isPathInside(canonicalRoot, canonicalCandidate)) {
      return undefined;
    }
    const admitted = path.join(spellingRoot, path.relative(canonicalRoot, canonicalCandidate));
    await assertSandboxPath({
      filePath: params.probeFile ? path.join(admitted, params.probeFile) : admitted,
      cwd: params.cwd,
      root: params.root,
      allowLinkedWorktrees: !params.strictWorkspaceRoot,
    });
    return admitted;
  } catch {
    return undefined;
  }
}

/**
 * A listed shell only keeps an out-of-root local reference when execution is
 * actually admitted on the Gateway host. Deny mode still exposes the tool and
 * refuses at call time, and a node/sandbox shell cannot read Gateway paths.
 */
function shellCanReachGatewayPath(params: {
  config?: OpenClawConfig;
  agentId?: string;
  sessionPermissionPolicy?: PreparedSessionPermissionPolicy;
  participationCeiling?: ParticipationCeiling;
  toolNames?: readonly string[];
  capabilityToolNames?: readonly string[];
  codeModeActive?: boolean;
}): boolean {
  const listed = params.codeModeActive
    ? params.toolNames?.includes("exec") === true &&
      params.capabilityToolNames?.includes("exec") === true
    : params.toolNames?.includes("exec") === true ||
      params.capabilityToolNames?.includes("exec") === true;
  if (!listed) {
    return false;
  }
  const globalExec = params.config?.tools?.exec;
  const agentExec =
    params.config && params.agentId
      ? resolveAgentConfig(params.config, params.agentId)?.tools?.exec
      : undefined;
  const layered = applyExecPolicyLayer(applyExecPolicyLayer({}, globalExec), agentExec);
  const policy = projectEffectiveExecPolicy({
    base: {
      ...layered,
      host: normalizeExecTarget(agentExec?.host ?? globalExec?.host) ?? undefined,
    },
    permissionPolicy: params.sessionPermissionPolicy,
    participationCeiling: params.participationCeiling,
  });
  return policy.security !== "deny" && policy.host !== "node" && policy.host !== "sandbox";
}

export function callableAgentToolNames(tools: readonly { name: string }[]): string[] {
  return tools.filter(isAgentToolExecutionAvailable).map((tool) => tool.name);
}

async function resolveConfiguredRenderParams(
  params: ConfiguredAgentSystemPromptParams,
): Promise<Parameters<typeof buildAgentSystemPrompt>[0]> {
  const {
    config,
    tools,
    sessionPermissionPolicy,
    participationCeiling,
    requireWorkspaceOnly,
    docsPathCandidates,
    agentId: explicitAgentId,
    preparedModelRuntime,
    preparedTtsPreferences,
    prepareSessionProjectGuidance,
    ...renderParams
  } = params;
  const agentId = explicitAgentId ?? (tools ? params.runtimeInfo?.agentId : undefined);
  if (tools) {
    const callableTools = tools.filter(isAgentToolExecutionAvailable);
    renderParams.toolNames = callableTools.map((tool) => tool.name);
    renderParams.messageTool = callableTools.find(
      (tool) => tool.name.trim().toLowerCase() === "message",
    );
    const byServer = new Map<string, string>();
    for (const tool of callableTools) {
      const mcp = classifyAgentToolSource(tool).mcp;
      const server = mcp?.serverName?.trim();
      const instructions = mcp?.instructions?.trim();
      if (!server || !instructions || byServer.has(server)) {
        continue;
      }
      byServer.set(server, instructions);
    }
    renderParams.mcpServerInstructions = [...byServer].map(([server, instructions]) => ({
      server,
      instructions,
    }));
  }
  // The shared workspace banner follows the session's base policy. A prepared
  // policy may already carry a participant ceiling (sourceMode is the base);
  // the ceiling limits this turn's reads without changing the stable prefix
  // when the speaker changes.
  const baseSessionPolicy =
    sessionPermissionPolicy?.sourceMode !== undefined
      ? { ...sessionPermissionPolicy, mode: sessionPermissionPolicy.sourceMode }
      : sessionPermissionPolicy?.execPolicy !== undefined
        ? undefined
        : sessionPermissionPolicy;
  const runtimeCwd = renderParams.runtimeCwd ?? renderParams.workspaceDir;
  if (config || sessionPermissionPolicy || requireWorkspaceOnly || participationCeiling) {
    renderParams.fsWorkspaceOnly =
      requireWorkspaceOnly ||
      Boolean(
        resolveOpenClawToolsFsPolicy({
          cfg: config,
          agentId,
          sessionPermissionPolicy: baseSessionPolicy,
        }),
      );
    const baseRoot = sessionPermissionPolicy?.root;
    if (renderParams.fsWorkspaceOnly && baseRoot && !renderParams.sandboxInfo?.enabled) {
      try {
        const [canonicalRoot, canonicalCwd] = await Promise.all([
          resolveIdentityPathViaExistingAncestor(baseRoot),
          resolveIdentityPathViaExistingAncestor(runtimeCwd),
        ]);
        if (!isPathInside(canonicalRoot, canonicalCwd)) {
          renderParams.fsScratchRoot = baseRoot;
        }
      } catch {
        renderParams.fsScratchRoot = baseRoot;
      }
    }
  }
  const turnConfined =
    requireWorkspaceOnly ||
    participationCeiling !== undefined ||
    renderParams.fsWorkspaceOnly === true ||
    Boolean(
      resolveOpenClawToolsFsPolicy({
        cfg: config,
        agentId,
        sessionPermissionPolicy,
        participationCeiling,
      }),
    );
  const docsCandidates = (
    docsPathCandidates?.length
      ? docsPathCandidates
      : renderParams.docsPath
        ? [renderParams.docsPath]
        : []
  ).filter((candidate) => candidate.trim().length > 0);
  if (
    turnConfined &&
    !renderParams.sandboxInfo?.enabled &&
    renderParams.promptMode !== "minimal" &&
    renderParams.promptMode !== "none" &&
    (docsCandidates.length > 0 || renderParams.sourcePath)
  ) {
    // Reachability is resolved here, during async prompt preparation, so
    // rendering itself does no filesystem work.
    const root = participationCeiling?.source?.root ?? sessionPermissionPolicy?.root ?? runtimeCwd;
    const strictWorkspaceRoot = participationCeiling !== undefined;
    let admittedDocs: string | undefined;
    for (const candidate of docsCandidates) {
      admittedDocs = await admittedReferencePath({
        candidate,
        probeFile: "docs.json",
        cwd: runtimeCwd,
        root,
        strictWorkspaceRoot,
      });
      if (admittedDocs) {
        break;
      }
    }
    const admittedSource = renderParams.sourcePath
      ? await admittedReferencePath({
          candidate: renderParams.sourcePath,
          cwd: runtimeCwd,
          root,
          strictWorkspaceRoot,
        })
      : undefined;
    const shellRoute =
      (!admittedDocs && docsCandidates.length > 0) || (!admittedSource && renderParams.sourcePath)
        ? shellCanReachGatewayPath({
            config,
            agentId,
            sessionPermissionPolicy,
            participationCeiling,
            toolNames: renderParams.toolNames,
            capabilityToolNames: renderParams.capabilityToolNames,
            codeModeActive: renderParams.codeModeActive,
          })
        : false;
    renderParams.docsPath = admittedDocs ?? (shellRoute ? docsCandidates[0] : undefined);
    renderParams.sourcePath = admittedSource ?? (shellRoute ? renderParams.sourcePath : undefined);
    renderParams.localDocsUnavailable = docsCandidates.length > 0 && !renderParams.docsPath;
  }
  if (!config) {
    return renderParams;
  }
  if (renderParams.webSearchUnconfigured) {
    const base = resolveControlUiSessionLinkBase(config);
    renderParams.controlUiLinkBase =
      config.gateway?.controlUi?.enabled === false
        ? null
        : base?.startsWith("https://")
          ? base
          : undefined;
  }
  const channel = normalizeOptionalLowercaseString(renderParams.runtimeInfo?.channel) ?? "";
  const includeFullSections =
    renderParams.promptMode !== "minimal" && renderParams.promptMode !== "none";
  const offers = (name: string) =>
    renderParams.toolNames?.includes(name) || renderParams.capabilityToolNames?.includes(name);
  if (offers("session_project")) {
    renderParams.sessionProjectGuidance = await prepareSessionProjectGuidance?.(
      offers("sessions_create") === true,
    );
  }
  return {
    ...renderParams,
    openClawSetupIssue: describeSystemAgentConfigConflict(config),
    restartCommandsEnabled: isRestartEnabled(config),
    reasoningCommandsEnabled:
      shouldHandleTextCommands({ cfg: config, surface: channel }) ||
      resolveNativeCommandsEnabled({
        providerId: channel,
        providerSetting: config.channels?.[channel]?.commands?.native,
        globalSetting: config.commands?.native,
        config,
      }),
    ownerDisplay: "raw",
    ownerDisplaySecret: undefined,
    subagentDelegationMode: resolveMainSessionDelegationMode({
      config,
      agentId,
      sessionKey: renderParams.runtimeInfo?.sessionKey,
    }),
    ttsHint: includeFullSections
      ? await buildTtsSystemPromptHintAsync(config, agentId, {
          preparedTtsPreferences,
          messageToolOnly: renderParams.sourceReplyDeliveryMode === "message_tool_only",
        })
      : undefined,
    modelAliasLines: includeFullSections ? buildModelAliasLines(preparedModelRuntime) : [],
    memoryCitationsMode: config.memory?.citations,
  };
}

export async function buildConfiguredAgentSystemPrompt(params: ConfiguredAgentSystemPromptParams) {
  return buildAgentSystemPrompt(await resolveConfiguredRenderParams(params));
}

export async function buildConfiguredAgentSystemPromptParts(
  params: ConfiguredAgentSystemPromptParams,
) {
  return buildAgentSystemPromptParts(await resolveConfiguredRenderParams(params));
}

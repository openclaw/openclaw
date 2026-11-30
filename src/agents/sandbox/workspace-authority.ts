// Resolves whether one sandboxed session is confined to its writable workspace.
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { normalizeExecTarget } from "../../infra/exec-approvals.js";
import { resolveEffectiveSessionToolsVisibility } from "../../plugin-sdk/session-visibility.js";
import { resolveAgentConfig } from "../agent-scope.js";
import {
  resolveEffectiveToolPolicy,
  resolveInheritedToolPolicyForSession,
  resolveSubagentToolPolicyForSession,
} from "../agent-tools.policy.js";
import { CORE_TOOL_DEFINITIONS } from "../core-tool-facts.js";
import { DEFAULT_PROVIDER } from "../defaults.js";
import { compileGlobPatterns, matchesAnyGlobPattern } from "../glob-pattern.js";
import { buildModelAliasIndex, resolveModelRefFromString } from "../model-selection.js";
import { resolveSessionModelRef } from "../session-model-ref.js";
import { isToolAllowedByPolicies } from "../tool-policy-match.js";
import {
  expandToolGroups,
  mergeAlsoAllowPolicy,
  normalizeToolPolicyName,
  resolveToolProfilePolicy,
} from "../tool-policy.js";
import { resolveSandboxConfigForAgent } from "./config.js";
import type { resolveSandboxRuntimeStatus } from "./runtime-status.js";
import type { SandboxToolPolicy } from "./types.js";

const WORKSPACE_CONFINED_SANDBOX_TOOLS = new Set([
  "apply_patch",
  "edit",
  "exec",
  "view_image",
  "process",
  "read",
  // The runtime matcher treats skills_read as the ordinary read grant.
  "skills_read",
  "session_status",
  "sessions_history",
  "sessions_list",
  "sessions_search",
  "sessions_yield",
  "progress_card",
  "web_fetch",
  "web_search",
  "write",
]);

function policyToolNames(policies: Array<SandboxToolPolicy | undefined>): string[] {
  const names = new Set<string>();
  const globs: string[] = [];
  for (const policy of policies) {
    for (const entry of policy?.allow ?? []) {
      for (const expanded of expandToolGroups([entry])) {
        const normalized = normalizeToolPolicyName(expanded);
        if (!normalized) {
          continue;
        }
        if (normalized.includes("*")) {
          globs.push(normalized);
        } else {
          names.add(normalized);
        }
      }
    }
  }
  for (const glob of globs) {
    const patterns = compileGlobPatterns({
      raw: [glob],
      normalize: normalizeToolPolicyName,
    });
    let matchedCoreTool = false;
    for (const tool of CORE_TOOL_DEFINITIONS) {
      const id = normalizeToolPolicyName(tool.id);
      if (!matchesAnyGlobPattern(id, patterns)) {
        continue;
      }
      names.add(id);
      matchedCoreTool = true;
    }
    // A glob that matches no core id can still admit a plugin tool. Keep the
    // pattern so admission rejects it. A glob that matches a core id is judged
    // as that id, so sessions_* still reports sessions_spawn.
    if (!matchedCoreTool) {
      names.add(glob);
    }
  }
  return [...names];
}

function findUnconfinedAllowedTool(
  policies: Array<SandboxToolPolicy | undefined>,
  confinedToolNames: ReadonlySet<string>,
) {
  if (!policies.some((policy) => policy?.allow?.length)) {
    return "unbounded allow policy";
  }
  // Judge the tools the runtime would allow. A glob such as sessions_* is not
  // itself a tool name, and a shorter allow list must not hide it.
  for (const name of policyToolNames(policies)) {
    if (WORKSPACE_CONFINED_SANDBOX_TOOLS.has(name) || confinedToolNames.has(name)) {
      continue;
    }
    if (!isToolAllowedByPolicies(name, policies)) {
      continue;
    }
    return name;
  }
  return undefined;
}

type SandboxWorkspaceAuthority = {
  sandboxed: boolean;
  workspaceAccess: "none" | "ro" | "rw";
  confinementError?: string;
};

export function resolveSandboxWorkspaceAuthority(params: {
  config: OpenClawConfig;
  agentId?: string;
  sessionKey: string;
  sessionEntry?: Pick<
    SessionEntry,
    "execHost" | "execNode" | "model" | "modelProvider" | "modelOverride" | "providerOverride"
  >;
  confinedToolNames?: readonly string[];
  requiredToolNames?: readonly string[];
  modelProvider?: string;
  modelId?: string;
  preparedRuntimeStatus: ReturnType<typeof resolveSandboxRuntimeStatus>;
}): SandboxWorkspaceAuthority {
  const runtime = params.preparedRuntimeStatus;
  const sandbox = resolveSandboxConfigForAgent(params.config, runtime.agentId);
  if (!runtime.sandboxed) {
    return { sandboxed: false, workspaceAccess: sandbox.workspaceAccess };
  }
  const backend = sandbox.backend.trim().toLowerCase();
  let confinementError: string | undefined;
  if (backend !== "docker" && backend !== "podman") {
    confinementError = "target sandbox backend does not provide local workspace confinement.";
  } else if (runtime.sandboxRequired || sandbox.scope !== "session") {
    confinementError = "target sandbox is not exclusive to this worker session.";
  } else if (
    sandbox.docker.dangerouslyAllowExternalBindSources === true ||
    sandbox.docker.dangerouslyAllowReservedContainerTargets === true ||
    sandbox.docker.dangerouslyAllowContainerNamespaceJoin === true
  ) {
    confinementError = "target sandbox enables dangerous Docker isolation overrides.";
  } else {
    const agentConfig = resolveAgentConfig(params.config, runtime.agentId);
    const elevated = agentConfig?.tools?.elevated;
    if (params.config.tools?.elevated?.enabled === true && elevated?.enabled !== false) {
      confinementError = "target agent can request host-level elevated execution.";
    }
    const rawSessionExecHost = params.sessionEntry?.execHost?.trim();
    const sessionExecHost = normalizeExecTarget(rawSessionExecHost);
    const execHost =
      sessionExecHost ??
      agentConfig?.tools?.exec?.host ??
      params.config.tools?.exec?.host ??
      "auto";
    if (!confinementError && rawSessionExecHost && !sessionExecHost) {
      confinementError = "target session has an invalid shell execution override.";
    } else if (
      !confinementError &&
      (Boolean(params.sessionEntry?.execNode?.trim()) ||
        (execHost !== "auto" && execHost !== "sandbox"))
    ) {
      confinementError = "target sandbox routes shell execution outside the sandbox.";
    } else if (!confinementError && sandbox.browser.allowHostControl) {
      confinementError = "target sandbox allows host browser control.";
    } else if (
      !confinementError &&
      ["agent", "all"].includes(
        resolveEffectiveSessionToolsVisibility({ cfg: params.config, sandboxed: true }),
      )
    ) {
      confinementError = "target sandbox allows access to host-wide sessions.";
    } else if (!confinementError) {
      const selected = resolveSessionModelRef(params.config, params.sessionEntry, runtime.agentId);
      const explicitProvider = params.modelProvider?.trim();
      const explicitModel = params.modelId?.trim();
      let model = selected && {
        provider: explicitProvider ?? selected.provider,
        model: selected.model,
      };
      if (explicitModel) {
        const defaultProvider = explicitProvider ?? selected?.provider ?? DEFAULT_PROVIDER;
        const raw =
          explicitProvider && !explicitModel.includes("/")
            ? `${explicitProvider}/${explicitModel}`
            : explicitModel;
        model = resolveModelRefFromString({
          cfg: params.config,
          raw,
          defaultProvider,
          aliasIndex: buildModelAliasIndex({ cfg: params.config, defaultProvider }),
        })?.ref ?? { provider: defaultProvider, model: explicitModel };
      }
      const effective = resolveEffectiveToolPolicy({
        config: params.config,
        agentId: runtime.agentId,
        sessionKey: params.sessionKey,
        modelProvider: model?.provider,
        modelId: model?.model,
      });
      const policies = [
        mergeAlsoAllowPolicy(
          resolveToolProfilePolicy(effective.profile),
          effective.profileAlsoAllow,
        ),
        mergeAlsoAllowPolicy(
          resolveToolProfilePolicy(effective.providerProfile),
          effective.providerProfileAlsoAllow,
        ),
        effective.globalPolicy,
        effective.globalProviderPolicy,
        effective.agentPolicy,
        effective.agentProviderPolicy,
        sandbox.tools,
        resolveSubagentToolPolicyForSession(params.config, params.sessionKey),
        resolveInheritedToolPolicyForSession(params.config, params.sessionKey),
      ];
      const unavailableTool = (params.requiredToolNames ?? [])
        .map(normalizeToolPolicyName)
        .find((name) => !isToolAllowedByPolicies(name, policies));
      if (unavailableTool) {
        confinementError = `target tool policy blocks required tool ${unavailableTool}.`;
      } else {
        const unsafeTool = findUnconfinedAllowedTool(
          policies,
          new Set((params.confinedToolNames ?? []).map(normalizeToolPolicyName)),
        );
        if (unsafeTool) {
          confinementError = `target sandbox allows unclassified tool surface ${unsafeTool}.`;
        }
      }
    }
  }
  return {
    sandboxed: true,
    workspaceAccess: runtime.sandboxRequired ? runtime.workspaceAccess : sandbox.workspaceAccess,
    ...(confinementError ? { confinementError } : {}),
  };
}

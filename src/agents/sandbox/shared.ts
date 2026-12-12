import path from "node:path";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { STATE_DIR, TEMPORARY_EXEC_SANDBOX } from "../../config/paths.js";
import { resolveUserPath } from "../../infra/home-dir.js";
import { isPathInside } from "../../infra/path-guards.js";
import { normalizeAgentId, resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { MATERIALIZED_SANDBOX_SKILLS_WORKSPACE } from "../../shared/sandbox-workspace-paths.js";
import { DEFAULT_AGENT_WORKSPACE_DIR } from "../workspace-default.js";
import { splitSandboxBindSpec } from "./bind-spec.js";
import type { InspectedSandboxMount } from "./docker-mount-source.js";
import { hashTextSha256 } from "./hash.js";
import {
  getSandboxHostPathPolicyKey,
  resolveSandboxHostPathViaExistingAncestor,
} from "./host-paths.js";
import type { SandboxMountPlan } from "./mount-plan.js";
import type { SandboxMountPlanInput } from "./mount-plan.prepare.js";
import type { SandboxConfig, SandboxIsolationSubject } from "./types.js";
import {
  resolveMaterializedSandboxSkillsWorkspaceDir,
  resolveReadOnlyWorkspaceSkillMountCandidates,
  resolveSandboxMountSelection,
  sandboxMountOptionsReadOnly,
} from "./workspace-mounts.js";

const WORKSPACE_SCOPE_SUFFIX_RE = /:workspace:[a-f0-9]{32}$/i;
const WORKSPACE_RUNTIME_SLUG_RE = /^workspace-[a-f0-9]{32}$/i;

/** Converts an arbitrary session key into a bounded filesystem/container-safe slug. */
export function slugifySessionKey(value: string) {
  const trimmed = value.trim() || "session";
  if (WORKSPACE_SCOPE_SUFFIX_RE.test(trimmed)) {
    return `workspace-${hashTextSha256(trimmed).slice(0, 32)}`;
  }
  const hash = hashTextSha256(trimmed).slice(0, 8);
  const safe = normalizeLowercaseStringOrEmpty(trimmed)
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const base = safe.slice(0, 32) || "session";
  return `${base}-${hash}`;
}

/** Builds a bounded Docker name without truncating the scope-identity slug. */
export function buildSandboxContainerName(prefix: string, slug: string): string {
  const maxLength = 63;
  const fullName = `${prefix}${slug}`;
  if (fullName.length <= maxLength) {
    return fullName;
  }
  if (WORKSPACE_RUNTIME_SLUG_RE.test(slug)) {
    // Preserve all 128 scope bits. Only the prefix is shortened, while the
    // trailing hash keeps custom prefixes distinct when Docker's limit applies.
    const identitySuffix = `-${slug}-${hashTextSha256(fullName).slice(0, 12)}`;
    const prefixBudget = maxLength - identitySuffix.length;
    const boundedPrefix = prefix.slice(0, prefixBudget);
    return `${boundedPrefix}${identitySuffix}`;
  }
  const identitySuffix = `-${hashTextSha256(fullName).slice(0, 12)}`;
  return `${fullName.slice(0, maxLength - identitySuffix.length)}${identitySuffix}`;
}

/** Resolves the per-session sandbox workspace directory under the configured sandbox root. */
function resolveSandboxWorkspaceDir(root: string, sessionKey: string) {
  const resolvedRoot = resolveUserPath(root);
  const slug = slugifySessionKey(sessionKey);
  return path.join(resolvedRoot, slug);
}

/** Resolves workspace-qualified registry identity for non-shared sandbox lifetimes. */
function resolveSandboxScopeKey(
  scope: "session" | "agent" | "shared",
  sessionKey: string,
  workspaceDir: string,
  agentId?: string,
  isolationSubject?: SandboxIsolationSubject,
) {
  const trimmed = sessionKey.trim() || "main";
  if (scope === "shared" && !isolationSubject) {
    return "shared";
  }
  // Co-hosted workspaces may reuse agent and session keys, but must never
  // converge on one runtime, registry entry, or materialized skills workspace.
  const workspaceSuffix = `:workspace:${hashTextSha256(resolveUserPath(workspaceDir)).slice(0, 32)}`;
  if (isolationSubject) {
    const resolvedAgentId = agentId
      ? normalizeAgentId(agentId)
      : resolveAgentIdFromSessionKey(trimmed);
    // Preserve existing profile paths. Other creators cannot adopt a profile's resources,
    // even when their raw IDs collide; their canonical session owns a separate namespace.
    const subject =
      isolationSubject.kind === "profile"
        ? `principal:${hashTextSha256(isolationSubject.profileId).slice(0, 32)}`
        : `required-session:${hashTextSha256(isolationSubject.sessionKey).slice(0, 32)}`;
    return `agent:${resolvedAgentId}:${subject}${workspaceSuffix}`;
  }
  if (scope === "session") {
    return `${trimmed}${workspaceSuffix}`;
  }
  const resolvedAgentId = agentId
    ? normalizeAgentId(agentId)
    : resolveAgentIdFromSessionKey(trimmed);
  return `agent:${resolvedAgentId}${workspaceSuffix}`;
}

/** Extracts the agent id represented by a sandbox scope key, when one exists. */
export function resolveSandboxAgentId(scopeKey: string): string | undefined {
  const trimmed = scopeKey.trim();
  if (!trimmed || trimmed === "shared") {
    return undefined;
  }
  const parts = trimmed.split(":").filter(Boolean);
  if (parts[0] === "agent" && parts[1]) {
    return normalizeAgentId(parts[1]);
  }
  return resolveAgentIdFromSessionKey(trimmed);
}

function writableDockerSource(directory: string, namespace: readonly InspectedSandboxMount[]) {
  const source = resolveSandboxHostPathViaExistingAncestor(directory);
  const covering = namespace
    .filter((entry) => isPathInside(entry.destination, source))
    .toSorted((left, right) => right.destination.length - left.destination.length)[0];
  return covering?.type === "bind" && covering.writable
    ? path.posix.join(covering.source, path.posix.relative(covering.destination, source))
    : undefined;
}

function hasWritableSkillsAlias(
  root: string,
  binds: readonly string[],
  resolve: (source: string) => string,
  workspaceDir?: string,
) {
  const skills = resolve(root);
  const overlaps = (source: string) => {
    const host = resolve(source);
    return isPathInside(host, skills) || isPathInside(skills, host);
  };
  if (workspaceDir && overlaps(workspaceDir)) {
    return true;
  }
  return binds.some((bind) => {
    const parsed = splitSandboxBindSpec(bind);
    return parsed && !sandboxMountOptionsReadOnly(parsed.options) && overlaps(parsed.host);
  });
}

export function protectsTemporarySkills(
  plan: SandboxMountPlan,
  workdir: string,
  translated: boolean,
) {
  const destination = path.posix.join(workdir, MATERIALIZED_SANDBOX_SKILLS_WORKSPACE, "skills");
  const skills = plan.binds
    .map((bind) => splitSandboxBindSpec(bind))
    .find((bind) => bind?.container === destination);
  return Boolean(
    skills &&
    plan.protectedTargets.includes(destination) &&
    sandboxMountOptionsReadOnly(skills.options) &&
    !hasWritableSkillsAlias(
      path.posix.dirname(skills.host),
      plan.binds,
      translated ? getSandboxHostPathPolicyKey : resolveSandboxHostPathViaExistingAncestor,
    ),
  );
}

/** Resolves the host-side workspace paths shared by diagnostics and runtime setup. */
export function resolveSandboxWorkspaceLayoutPaths(params: {
  cfg: Pick<SandboxConfig, "scope" | "workspaceAccess" | "workspaceRoot"> & {
    backend?: SandboxConfig["backend"];
    docker?: Pick<SandboxConfig["docker"], "containerPrefix" | "workdir" | "binds" | "tmpfs">;
  };
  dockerDaemonId?: string;
  dockerNamespace?: readonly InspectedSandboxMount[];
  readOnlyResourceMounts?: SandboxMountPlanInput["readOnlyResourceMounts"];
  rawSessionKey: string;
  agentId?: string;
  isolationSubject?: SandboxIsolationSubject;
  workspaceDir?: string;
}) {
  const agentWorkspaceDir = resolveUserPath(
    params.workspaceDir?.trim() || DEFAULT_AGENT_WORKSPACE_DIR,
  );
  const workspaceRoot = resolveUserPath(params.cfg.workspaceRoot);
  const scopeKey = resolveSandboxScopeKey(
    params.cfg.scope,
    params.rawSessionKey,
    agentWorkspaceDir,
    params.agentId,
    params.isolationSubject,
  );
  const sandboxWorkspaceDir =
    params.cfg.scope === "shared" && !params.isolationSubject
      ? workspaceRoot
      : resolveSandboxWorkspaceDir(workspaceRoot, scopeKey);
  const workspaceDir =
    params.cfg.workspaceAccess === "rw" ? agentWorkspaceDir : sandboxWorkspaceDir;
  const { backend, docker, scope, workspaceAccess } = params.cfg;
  const reusableRoot =
    params.dockerDaemonId &&
    normalizeLowercaseStringOrEmpty(backend) === "docker" &&
    workspaceAccess === "rw" &&
    scope !== "session" &&
    params.isolationSubject?.kind !== "session"
      ? TEMPORARY_EXEC_SANDBOX
      : undefined;
  const privateSkillsWorkspaceDir =
    workspaceAccess === "rw"
      ? resolveMaterializedSandboxSkillsWorkspaceDir(
          resolveSandboxWorkspaceDir(
            path.join(STATE_DIR, "sandbox", "skills-workspaces"),
            scopeKey,
          ),
        )
      : sandboxWorkspaceDir;
  let skillsWorkspaceDir = privateSkillsWorkspaceDir;
  let reusableSkills;
  if (reusableRoot && docker) {
    const slug = scope === "shared" ? "shared" : slugifySessionKey(scopeKey);
    const name = buildSandboxContainerName(docker.containerPrefix, slug);
    const owner = hashTextSha256(JSON.stringify([params.dockerDaemonId, name])).slice(0, 32);
    const state = resolveSandboxHostPathViaExistingAncestor(reusableRoot.stateDir);
    const root = path.join(state, "sandbox", "skills-workspaces", "agent-exec", owner);
    const candidate = resolveMaterializedSandboxSkillsWorkspaceDir(root);
    const directory = path.join(candidate, "skills");
    const mounts = {
      workspaceDir,
      agentWorkspaceDir,
      skillsWorkspaceDir: candidate,
      workspaceAccess,
      workdir: docker.workdir,
    };
    const selection = resolveSandboxMountSelection({
      ...mounts,
      binds: docker.binds,
      readOnlyResourceMounts: params.readOnlyResourceMounts,
      readOnlyWorkspaceSkillMounts: resolveReadOnlyWorkspaceSkillMountCandidates(mounts),
    });
    const workspaceMounted = selection.mounts.some(
      (mount) => mount.source === "workspace" && !mount.readOnly,
    );
    const namespace = params.dockerNamespace;
    const workspace =
      workspaceMounted && namespace ? writableDockerSource(workspaceDir, namespace) : workspaceDir;
    const resolve = namespace
      ? getSandboxHostPathPolicyKey
      : resolveSandboxHostPathViaExistingAncestor;
    const canProtect = (source: string, localRoot: string) => {
      const host = namespace ? writableDockerSource(source, namespace) : source;
      if (!host || (workspaceMounted && !workspace)) {
        return false;
      }
      return !hasWritableSkillsAlias(
        namespace ? path.posix.dirname(host) : localRoot,
        selection.custom,
        resolve,
        workspaceMounted ? workspace : undefined,
      );
    };
    if (
      resolveSandboxHostPathViaExistingAncestor(directory) === directory &&
      canProtect(directory, root)
    ) {
      skillsWorkspaceDir = candidate;
      reusableSkills = reusableRoot.lifetime;
    } else if (!canProtect(path.join(privateSkillsWorkspaceDir, "skills"), STATE_DIR)) {
      throw new Error(
        "Sandbox skills would be exposed by a writable mount or lack a writable host source. Use a separate --cwd or --state-dir.",
      );
    }
  }

  return {
    agentWorkspaceDir,
    scopeKey,
    sandboxWorkspaceDir,
    skillsWorkspaceDir,
    temporarySkillsDir: reusableRoot ? privateSkillsWorkspaceDir : undefined,
    reusableSkills,
    workspaceDir,
    workspaceSource: params.cfg.workspaceAccess === "rw" ? "agent" : "sandbox",
  } as const;
}

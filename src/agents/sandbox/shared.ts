import fs from "node:fs/promises";
import path from "node:path";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { hasErrnoCode } from "../../infra/errno.js";
import { resolveUserPath } from "../../infra/home-dir.js";
import { sameFsObject } from "../../infra/path-case.js";
import { lstatIfExists } from "../../infra/path-existence.js";
import { normalizeAgentId, resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { DEFAULT_AGENT_WORKSPACE_DIR } from "../workspace-default.js";
import { SANDBOX_STATE_DIR } from "./constants.js";
import { hashTextSha256 } from "./hash.js";
import type { SandboxConfig, SandboxIsolationSubject } from "./types.js";
import { resolveMaterializedSandboxSkillsWorkspaceDir } from "./workspace-mounts.js";

const WORKSPACE_SCOPE_SUFFIX_RE = /:workspace:[a-f0-9]{32}$/i;
const MULTI_CHAT_SCOPE_RE = /^agent:[^:]+(?::principal:[a-f0-9]{32})?$/;
const WORKSPACE_RUNTIME_SLUG_RE = /^workspace-[a-f0-9]{32}$/i;

export function isSandboxRuntimeWorkspaceSlug(name: string): boolean {
  return WORKSPACE_RUNTIME_SLUG_RE.test(name);
}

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

export function sandboxContainerSlug(
  cfg: Pick<SandboxConfig, "scope" | "workspaceAccess">,
  scopeKey: string,
) {
  return cfg.scope === "shared" && cfg.workspaceAccess === "rw"
    ? "shared"
    : slugifySessionKey(scopeKey);
}

export function buildSandboxContainerName(prefix: string, slug: string): string {
  const maxLength = 63;
  const fullName = `${prefix}${slug}`;
  if (fullName.length <= maxLength) {
    return fullName;
  }
  if (WORKSPACE_RUNTIME_SLUG_RE.test(slug)) {
    const identitySuffix = `-${slug}-${hashTextSha256(fullName).slice(0, 12)}`;
    const prefixBudget = maxLength - identitySuffix.length;
    const boundedPrefix = prefix.slice(0, prefixBudget);
    return `${boundedPrefix}${identitySuffix}`;
  }
  const identitySuffix = `-${hashTextSha256(fullName).slice(0, 12)}`;
  return `${fullName.slice(0, maxLength - identitySuffix.length)}${identitySuffix}`;
}

export function resolveSandboxWorkspaceDir(root: string, sessionKey: string) {
  const resolvedRoot = resolveUserPath(root);
  const slug = slugifySessionKey(sessionKey);
  return path.join(resolvedRoot, slug);
}

export function sharedSandboxRecovery(browser = false): string {
  return `Save any container-only or remote files first. Stop the Gateway and run openclaw sandbox recreate${browser ? " --browser" : ""} --session shared --runtime "<name>" with the exact runtime name. Confirm only if that runtime is the only one listed.`;
}

export async function matchesSandboxWorkspaceRoot(workspaceDir: string, roots: Iterable<string>) {
  for (const root of roots) {
    if (workspaceDir === root) {
      return true;
    }
    try {
      const [recorded, current] = await Promise.all([
        fs.stat(workspaceDir, { bigint: true }),
        fs.stat(root, { bigint: true }),
      ]);
      if (sameFsObject(recorded, current)) {
        return true;
      }
    } catch (error) {
      if (!hasErrnoCode(error, "ENOENT")) {
        throw error;
      }
    }
  }
  return false;
}

type SharedWorkspaceRegistration = {
  sessionKey: string;
  workspaceDir?: string;
  sharedWorkspaceAccess?: string;
};

export function legacySharedWorkspaceSource(entry: SharedWorkspaceRegistration | null | undefined) {
  return entry?.sessionKey === "shared" && !entry.sharedWorkspaceAccess
    ? entry.workspaceDir
    : undefined;
}

export async function assertSharedWorkspaceReplacement(
  entry: SharedWorkspaceRegistration | null | undefined,
  workspaceDir: string,
  browser = false,
) {
  const legacy = legacySharedWorkspaceSource(entry);
  if (legacy && (await matchesSandboxWorkspaceRoot(legacy, [workspaceDir]))) {
    throw new Error(
      `The older shared ${browser ? "browser" : "sandbox"} has different settings. Restore the original settings and open a chat before switching. ${sharedSandboxRecovery(browser)}`,
    );
  }
}

export async function isSandboxWorkspaceLink(dir: string): Promise<boolean> {
  return (await lstatIfExists(dir, "ENOENT"))?.isSymbolicLink() ?? false;
}

const requiredSessionSubject = (sessionKey: string) =>
  `required-session:${hashTextSha256(sessionKey).slice(0, 32)}`;

export function isSandboxScopeOfSession(scopeKey: string, sessionKey: string): boolean {
  const key = scopeKey.replace(WORKSPACE_SCOPE_SUFFIX_RE, "");
  return (
    (key === sessionKey && !MULTI_CHAT_SCOPE_RE.test(key)) ||
    key.endsWith(`:${requiredSessionSubject(sessionKey)}`)
  );
}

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
  const workspaceSuffix = `:workspace:${hashTextSha256(resolveUserPath(workspaceDir)).slice(0, 32)}`;
  if (isolationSubject) {
    const resolvedAgentId = agentId
      ? normalizeAgentId(agentId)
      : resolveAgentIdFromSessionKey(trimmed);
    const subject =
      isolationSubject.kind === "profile"
        ? `principal:${hashTextSha256(isolationSubject.profileId).slice(0, 32)}`
        : requiredSessionSubject(isolationSubject.sessionKey);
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

export function legacySharedWorkspaceRoot(
  cfg: Pick<SandboxConfig, "scope" | "workspaceAccess" | "workspaceRoot">,
  scopeKey: string,
) {
  return scopeKey === "shared" && cfg.scope === "shared" && cfg.workspaceAccess !== "rw"
    ? resolveUserPath(cfg.workspaceRoot)
    : undefined;
}

export function resolveSandboxWorkspaceLayoutPaths(params: {
  cfg: Pick<SandboxConfig, "scope" | "workspaceAccess" | "workspaceRoot">;
  rawSessionKey: string;
  agentId?: string;
  isolationSubject?: SandboxIsolationSubject;
  workspaceDir?: string;
}) {
  const agentWorkspaceDir = resolveUserPath(
    params.workspaceDir?.trim() || DEFAULT_AGENT_WORKSPACE_DIR,
  );
  const scopeKey = resolveSandboxScopeKey(
    params.cfg.scope,
    params.rawSessionKey,
    agentWorkspaceDir,
    params.agentId,
    params.isolationSubject,
  );
  const sandboxWorkspaceDir = resolveSandboxWorkspaceDir(params.cfg.workspaceRoot, scopeKey);
  const workspaceDir =
    params.cfg.workspaceAccess === "rw" ? agentWorkspaceDir : sandboxWorkspaceDir;
  const materializedSkillsRoot = resolveSandboxWorkspaceDir(
    path.join(SANDBOX_STATE_DIR, "skills-workspaces"),
    scopeKey,
  );
  const skillsWorkspaceDir =
    params.cfg.workspaceAccess === "rw"
      ? resolveMaterializedSandboxSkillsWorkspaceDir(materializedSkillsRoot)
      : sandboxWorkspaceDir;

  return {
    agentWorkspaceDir,
    scopeKey,
    sandboxWorkspaceDir,
    skillsWorkspaceDir,
    workspaceDir,
    workspaceSource: params.cfg.workspaceAccess === "rw" ? "agent" : "sandbox",
  } as const;
}

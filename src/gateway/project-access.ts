import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  resolveConfiguredGitHubApiBaseUrl,
  resolveConfiguredGitHubHost,
} from "../agents/github-host.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { parseProjectGitUrl } from "../projects/project-git-url.js";
import {
  findProjectsByCanonicalGitUrl,
  resolveProjectRegistry,
} from "../projects/project-registry.js";
import type {
  ProjectRegistryIdentity,
  ProjectRegistryRecord,
} from "../projects/project-registry.types.js";
import { gitHubPublicApi, githubApiToken } from "./github-public-api.js";
import { WRITE_SCOPE, authorizeOperatorScopesForRequiredScope } from "./method-scopes.js";
import type { OpenClawIdTunnelPrincipal } from "./openclaw-id/tunnel-principal.js";
import {
  resolveCurrentProjectGrant,
  resolveOperatorRolePolicyForProfile,
  type CurrentProjectGrant,
} from "./operator-role-policy.js";
import type { GatewayClient } from "./server-methods/shared-types.js";

/**
 * Who asks for a registry project's source. Gateway-internal callers (owner runs,
 * cron, migrations, maintenance) keep full access; identified operators are bound
 * by their connection or role scopes and their current role's project grant.
 */
export type ProjectRequester =
  | { readonly kind: "internal" }
  | {
      readonly kind: "operator";
      readonly scopes: readonly string[];
      /** A named role's registry grant: every project, or the listed project IDs. */
      readonly projects?: CurrentProjectGrant["projects"];
      /** Verified github.com account IDs; a private granted repository must admit one. */
      readonly githubAccountIds?: readonly number[];
    };

const INTERNAL_PROJECT_REQUESTER: ProjectRequester = Object.freeze({ kind: "internal" });

/** operator.write callers may use every registry project; restricted roles see a subset. */
export function hasFullProjectAccess(requester: ProjectRequester): boolean {
  return (
    requester.kind === "internal" ||
    authorizeOperatorScopesForRequiredScope(WRITE_SCOPE, requester.scopes).allowed
  );
}

/** Only restricted operators resolve a grant; full-access callers never consult their role. */
function operatorProjectRequester(
  scopes: readonly string[] | undefined,
  resolveGrant: () => CurrentProjectGrant | undefined,
): ProjectRequester {
  const requester = { kind: "operator" as const, scopes: scopes ?? [] };
  if (hasFullProjectAccess(requester)) {
    return requester;
  }
  const grant = resolveGrant();
  return grant ? { ...requester, ...grant } : requester;
}

/** Client-less dispatch is Gateway-internal; connected operators are bound by their scopes and role. */
export function projectRequesterForClient(
  client: GatewayClient | null | undefined,
  cfg: OpenClawConfig,
): ProjectRequester {
  return client
    ? operatorProjectRequester(client.connect?.scopes, () =>
        resolveCurrentProjectGrant(cfg, { client }),
      )
    : INTERNAL_PROJECT_REQUESTER;
}

/** A profile-attributed operator outside a live connection carries its current role's grant. */
export function projectRequesterForProfile(
  cfg: OpenClawConfig,
  scopes: readonly string[],
  profileId: string | undefined,
  openclawIdPrincipal?: OpenClawIdTunnelPrincipal,
): ProjectRequester {
  return operatorProjectRequester(scopes, () =>
    profileId ? resolveCurrentProjectGrant(cfg, { profileId, openclawIdPrincipal }) : undefined,
  );
}

/**
 * Background runs act for the operator that drove them (effective scopes, including
 * membership caps, plus that person's live project grant). Without one they fall back
 * to the creator's live role; runs with neither (owner, cron, unlinked channels) stay internal.
 */
export function resolveRunProjectRequester(
  cfg: OpenClawConfig,
  spawnedBy: {
    profileId?: string;
    operatorAuthority?: {
      readonly profileId: string;
      readonly scopes: readonly string[];
      readonly openclawIdPrincipal?: OpenClawIdTunnelPrincipal;
    };
  },
): ProjectRequester {
  const authority = spawnedBy.operatorAuthority;
  if (authority) {
    return projectRequesterForProfile(
      cfg,
      authority.scopes,
      authority.profileId,
      authority.openclawIdPrincipal,
    );
  }
  const policy = spawnedBy.profileId
    ? resolveOperatorRolePolicyForProfile(spawnedBy.profileId, cfg)
    : undefined;
  return policy
    ? projectRequesterForProfile(cfg, policy.scopes, spawnedBy.profileId)
    : INTERNAL_PROJECT_REQUESTER;
}

function isProjectGranted(requester: ProjectRequester, projectId: string): boolean {
  const grant = requester.kind === "operator" ? requester.projects : undefined;
  return grant === "*" || grant?.includes(projectId) === true;
}

// Visibility changes are rare; the picker may lag by this TTL while every source
// handoff (session creation, spawns, inherited children) asks GitHub again.
const VISIBILITY_TTL_MS = 10 * 60_000;
const VISIBILITY_CACHE_LIMIT = 1_000;
const visibilityCache = new Map<string, { isPublic: boolean; expiresAt: number }>();

export type ProjectAccessOptions = {
  /** Skip the cached answer; use where source is handed out. */
  fresh?: boolean;
};

function cacheVisibility(key: string, isPublic: boolean): void {
  visibilityCache.delete(key);
  if (visibilityCache.size >= VISIBILITY_CACHE_LIMIT) {
    visibilityCache.delete(visibilityCache.keys().next().value!);
  }
  visibilityCache.set(key, { isPublic, expiresAt: Date.now() + VISIBILITY_TTL_MS });
}

async function loadRepositoryIsPublic(params: {
  cfg: OpenClawConfig;
  apiBaseUrl: string;
  fullName: string;
  key: string;
}): Promise<boolean> {
  let token: string | undefined;
  try {
    token = githubApiToken(process.env, params.cfg);
  } catch {
    // An unavailable service credential falls back to anonymous public reads.
    token = undefined;
  }
  try {
    const value = await gitHubPublicApi.fetchGitHubJson(
      new URL(`repos/${params.fullName}`, `${params.apiBaseUrl}/`).href,
      fetch,
      token,
      undefined,
      params.apiBaseUrl,
    );
    // GitHub Enterprise "internal" and "private" both stay hidden.
    const isPublic = isRecord(value) && value.visibility === "public";
    cacheVisibility(params.key, isPublic);
    return isPublic;
  } catch (error) {
    if (isRecord(error) && error.statusCode === 404) {
      cacheVisibility(params.key, false);
    }
    // Rate limits, outages and other unknown answers deny without caching.
    return false;
  }
}

/** The configured GitHub API and `owner/repo` behind an origin; another endpoint has none. */
function resolveGitHubRepository(cfg: OpenClawConfig, originUrl: string | undefined) {
  // The canonical clone parser drops HTTPS ports; a different endpoint cannot
  // borrow the configured service's answers. Default :443 normalizes away.
  const origin = originUrl ? URL.parse(originUrl) : null;
  if (origin?.protocol === "https:" && origin.port) {
    return undefined;
  }
  const repository = originUrl
    ? parseProjectGitUrl(originUrl, resolveConfiguredGitHubHost(cfg))
    : null;
  if (!repository) {
    return undefined;
  }
  return {
    apiBaseUrl: resolveConfiguredGitHubApiBaseUrl(cfg),
    fullName: new URL(repository.url).pathname.slice(1, -4),
  };
}

/** Public-only GitHub visibility for an origin on the configured host; unknown denies. */
async function isPublicGitHubOrigin(
  cfg: OpenClawConfig,
  originUrl: string | undefined,
  options: ProjectAccessOptions,
): Promise<boolean> {
  const repository = resolveGitHubRepository(cfg, originUrl);
  if (!repository) {
    return false;
  }
  const { apiBaseUrl, fullName } = repository;
  // A rename or transfer changes the key, so it is always a fresh lookup.
  const key = `${apiBaseUrl}\0${fullName.toLowerCase()}`;
  const cached = visibilityCache.get(key);
  if (!options.fresh && cached && cached.expiresAt > Date.now()) {
    return cached.isPublic;
  }
  return await loadRepositoryIsPublic({ cfg, apiBaseUrl, fullName, key });
}

// Collaborator changes are rare; listings may lag by this TTL while every source
// handoff asks GitHub again, like repository visibility.
const collaboratorCache = new Map<string, { canRead: boolean; expiresAt: number }>();

function cacheCollaborator(key: string, canRead: boolean): void {
  collaboratorCache.delete(key);
  if (collaboratorCache.size >= VISIBILITY_CACHE_LIMIT) {
    collaboratorCache.delete(collaboratorCache.keys().next().value!);
  }
  collaboratorCache.set(key, { canRead, expiresAt: Date.now() + VISIBILITY_TTL_MS });
}

/**
 * Whether a verified GitHub account can read the origin's repository, asked with the
 * Gateway's GitHub service credential. The account ID, not a stored login, is checked:
 * a renamed login may now belong to someone else. No answer denies.
 */
async function canGitHubAccountReadRepository(
  repository: { apiBaseUrl: string; fullName: string },
  accountId: number,
  token: string,
  options: ProjectAccessOptions,
): Promise<boolean> {
  const { apiBaseUrl, fullName } = repository;
  const key = `${apiBaseUrl}\0${fullName.toLowerCase()}\0${accountId}`;
  const cached = collaboratorCache.get(key);
  if (!options.fresh && cached && cached.expiresAt > Date.now()) {
    return cached.canRead;
  }
  const read = (path: string) =>
    gitHubPublicApi.fetchGitHubJson(
      new URL(path, `${apiBaseUrl}/`).href,
      fetch,
      token,
      undefined,
      apiBaseUrl,
    );
  try {
    const user = await read(`user/${accountId}`);
    const login = isRecord(user) && user.id === accountId ? user.login : undefined;
    if (typeof login !== "string" || !login) {
      return false;
    }
    const permission = await read(
      `repos/${fullName}/collaborators/${encodeURIComponent(login)}/permission`,
    );
    const canRead =
      isRecord(permission) &&
      isRecord(permission.user) &&
      permission.user.id === accountId &&
      ["read", "triage", "write", "maintain", "admin"].includes(String(permission.permission));
    cacheCollaborator(key, canRead);
    return canRead;
  } catch (error) {
    if (isRecord(error) && error.statusCode === 404) {
      cacheCollaborator(key, false);
    }
    // Rate limits, outages and other unknown answers deny without caching.
    return false;
  }
}

/** Any of the person's verified github.com accounts may read the origin; otherwise deny. */
async function canGitHubAccountsReadOrigin(
  cfg: OpenClawConfig,
  originUrl: string | undefined,
  accountIds: readonly number[] | undefined,
  options: ProjectAccessOptions,
): Promise<boolean> {
  // Verified accounts are github.com accounts; an Enterprise host has other people.
  const repository =
    accountIds?.length && resolveConfiguredGitHubHost(cfg) === "github.com"
      ? resolveGitHubRepository(cfg, originUrl)
      : undefined;
  if (!accountIds || !repository) {
    return false;
  }
  let token: string | undefined;
  try {
    token = githubApiToken(process.env, cfg);
  } catch {
    return false;
  }
  if (!token) {
    return false;
  }
  for (const accountId of accountIds) {
    if (await canGitHubAccountReadRepository(repository, accountId, token, options)) {
      return true;
    }
  }
  return false;
}

/** The host an origin points at, for HTTPS, ssh:// and scp-style (`user@host:path`) remotes. */
function originHost(originUrl: string): string | undefined {
  const trimmed = originUrl.trim();
  // scp-style remotes may omit the user: `github.com:owner/repo`.
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/\/)/u.exec(trimmed);
  const host = (scp?.[1] ?? URL.parse(trimmed)?.hostname)?.toLowerCase();
  // `github.com.` and `www.github.com` reach github.com; other hosts keep their names.
  const name = host?.replace(/\.$/u, "");
  return name === "www.github.com" ? "github.com" : name || undefined;
}

/** Whether an origin is on github.com or the configured GitHub host. */
function isGitHubOrigin(cfg: OpenClawConfig, originUrl: string | undefined): boolean {
  const host = originUrl ? originHost(originUrl) : undefined;
  return host === "github.com" || host === resolveConfiguredGitHubHost(cfg);
}

/**
 * A role grant admits local and non-GitHub projects as granted. A private GitHub
 * repository also needs the person's own verified GitHub access.
 */
async function isGrantedWithGitHubAccess(
  cfg: OpenClawConfig,
  project: ProjectAccessTarget,
  requester: ProjectRequester,
  options: ProjectAccessOptions,
): Promise<boolean> {
  if (requester.kind !== "operator" || !isProjectGranted(requester, project.id)) {
    return false;
  }
  return (
    !isGitHubOrigin(cfg, project.originUrl) ||
    (await canGitHubAccountsReadOrigin(cfg, project.originUrl, requester.githubAccountIds, options))
  );
}

type ProjectAccessTarget = Pick<ProjectRegistryIdentity, "id" | "source" | "originUrl">;

/**
 * Restricted requesters may use agent-workspace pseudo-projects (governed by
 * roles.agents), public GitHub repositories on the configured host, and
 * registry projects their role grants: local and non-GitHub projects as granted,
 * GitHub repositories only when their verified GitHub account can read them.
 */
export async function canRequesterUseProject(
  cfg: OpenClawConfig,
  project: ProjectAccessTarget,
  requester: ProjectRequester,
  options: ProjectAccessOptions = {},
): Promise<boolean> {
  if (hasFullProjectAccess(requester) || project.source === "workspace") {
    return true;
  }
  return (
    (await isPublicGitHubOrigin(cfg, project.originUrl, options)) ||
    (await isGrantedWithGitHubAccess(cfg, project, requester, options))
  );
}

/**
 * Why a requester may use a project. `"granted"` means a role grant alone admits it,
 * so its source is handed out only as an isolated managed worktree.
 */
export async function resolveProjectAccess(
  cfg: OpenClawConfig,
  project: ProjectAccessTarget,
  requester: ProjectRequester,
  options: ProjectAccessOptions = {},
): Promise<"full" | "public" | "granted" | undefined> {
  if (hasFullProjectAccess(requester) || project.source === "workspace") {
    return "full";
  }
  if (await isPublicGitHubOrigin(cfg, project.originUrl, options)) {
    return "public";
  }
  return (await isGrantedWithGitHubAccess(cfg, project, requester, options))
    ? "granted"
    : undefined;
}

/** Repository URLs follow the same public-only rule as registered projects. */
export async function canRequesterUseRepositoryUrl(
  cfg: OpenClawConfig,
  url: string,
  requester: ProjectRequester,
  options: ProjectAccessOptions = {},
): Promise<boolean> {
  return hasFullProjectAccess(requester) || (await isPublicGitHubOrigin(cfg, url, options));
}

/** Hidden projects are indistinguishable from unknown ids. */
export async function resolveRequesterProject(
  cfg: OpenClawConfig,
  projectId: string,
  requester: ProjectRequester,
  options: ProjectAccessOptions = {},
): Promise<ProjectRegistryRecord | undefined> {
  const project = await resolveProjectRegistry(cfg, projectId);
  return project && (await canRequesterUseProject(cfg, project, requester, options))
    ? project
    : undefined;
}

/**
 * The registered project a GitHub clone URL names, for callers who may not clone by URL.
 * Accepted edge: for a private registered repository the access check asks GitHub, so
 * reply timing can show that the URL is registered. A known projectId shows the same.
 */
export async function resolveRequesterProjectByGitUrl(
  cfg: OpenClawConfig,
  gitUrl: string,
  requester: ProjectRequester,
): Promise<ProjectRegistryRecord | undefined> {
  // The canonical clone parser drops HTTPS ports; another port is another endpoint.
  const url = URL.parse(gitUrl.trim());
  if (url?.protocol === "https:" && url.port) {
    return undefined;
  }
  const parsed = parseProjectGitUrl(gitUrl, resolveConfiguredGitHubHost(cfg));
  // Separate checkouts may register the same origin under different grants.
  const projects = parsed ? await findProjectsByCanonicalGitUrl(cfg, parsed.url) : [];
  return (await filterProjectsForRequester(cfg, projects, requester, { fresh: true }))[0];
}

export async function filterProjectsForRequester<T extends ProjectAccessTarget>(
  cfg: OpenClawConfig,
  projects: readonly T[],
  requester: ProjectRequester,
  options: ProjectAccessOptions = {},
): Promise<T[]> {
  if (hasFullProjectAccess(requester)) {
    return [...projects];
  }
  const allowed = await Promise.all(
    projects.map((project) => canRequesterUseProject(cfg, project, requester, options)),
  );
  return projects.filter((_, index) => allowed[index]);
}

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
import { ProjectAccessUnavailableError } from "./session-mutation-authorization-error.js";

export type ProjectRequester =
  | { readonly kind: "internal" }
  | {
      readonly kind: "operator";
      readonly scopes: readonly string[];
      readonly projects?: CurrentProjectGrant["projects"];
      readonly githubAccountIds?: readonly number[];
    };

const INTERNAL_PROJECT_REQUESTER: ProjectRequester = Object.freeze({ kind: "internal" });

export function hasFullProjectAccess(requester: ProjectRequester): boolean {
  return (
    requester.kind === "internal" ||
    authorizeOperatorScopesForRequiredScope(WRITE_SCOPE, requester.scopes).allowed
  );
}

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

const VISIBILITY_TTL_MS = 10 * 60_000;
const VISIBILITY_CACHE_LIMIT = 1_000;
const visibilityCache = new Map<string, { isPublic: boolean; expiresAt: number }>();

export type ProjectAccessOptions = {
  fresh?: boolean | "handoff";
};

class ProjectVerification {
  private confirmedUntil = 0;

  constructor(readonly fresh: ProjectAccessOptions["fresh"]) {}

  failed(error: unknown, confirmedUntil: number | undefined, cacheDenial: () => void): false {
    if (isRecord(error)) {
      if (
        error.retryable === true ||
        error.name === "TimeoutError" ||
        error.name === "AbortError"
      ) {
        this.confirmedUntil = Math.max(this.confirmedUntil, confirmedUntil ?? 0);
      } else if (error.statusCode === 401 || error.statusCode === 403 || error.statusCode === 404) {
        cacheDenial();
      }
    }
    return false;
  }

  result<T>(access: T): T {
    if (!access && this.fresh === "handoff" && this.confirmedUntil > Date.now()) {
      throw new ProjectAccessUnavailableError();
    }
    return access;
  }
}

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
  verification: ProjectVerification;
  confirmedUntil?: number;
}): Promise<boolean> {
  let token: string | undefined;
  try {
    token = githubApiToken(process.env, params.cfg);
  } catch {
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
    const isPublic = isRecord(value) && value.visibility === "public";
    cacheVisibility(params.key, isPublic);
    return isPublic;
  } catch (error) {
    return params.verification.failed(error, params.confirmedUntil, () =>
      cacheVisibility(params.key, false),
    );
  }
}

function resolveGitHubRepository(cfg: OpenClawConfig, originUrl: string | undefined) {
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

async function isPublicGitHubOrigin(
  cfg: OpenClawConfig,
  originUrl: string | undefined,
  options: ProjectVerification,
): Promise<boolean> {
  const repository = resolveGitHubRepository(cfg, originUrl);
  if (!repository) {
    return false;
  }
  const { apiBaseUrl, fullName } = repository;
  const key = `${apiBaseUrl}\0${fullName.toLowerCase()}`;
  const cached = visibilityCache.get(key);
  if (!options.fresh && cached && cached.expiresAt > Date.now()) {
    return cached.isPublic;
  }
  return await loadRepositoryIsPublic({
    cfg,
    apiBaseUrl,
    fullName,
    key,
    verification: options,
    confirmedUntil: cached?.isPublic ? cached.expiresAt : undefined,
  });
}

const collaboratorCache = new Map<string, { canRead: boolean; expiresAt: number }>();

function cacheCollaborator(key: string, canRead: boolean): void {
  collaboratorCache.delete(key);
  if (collaboratorCache.size >= VISIBILITY_CACHE_LIMIT) {
    collaboratorCache.delete(collaboratorCache.keys().next().value!);
  }
  collaboratorCache.set(key, { canRead, expiresAt: Date.now() + VISIBILITY_TTL_MS });
}

async function canGitHubAccountReadRepository(
  repository: { apiBaseUrl: string; fullName: string },
  accountId: number,
  token: string,
  options: ProjectVerification,
): Promise<boolean> {
  const { apiBaseUrl, fullName } = repository;
  const key = `${apiBaseUrl}\0${fullName.toLowerCase()}\0${accountId}`;
  const cached = collaboratorCache.get(key);
  if (!options.fresh && cached && cached.expiresAt > Date.now()) {
    return cached.canRead;
  }
  const read = async (path: string) => {
    const url = new URL(path, `${apiBaseUrl}/`).href;
    return (await gitHubPublicApi.fetchGitHubJsonPage(url, fetch, token, { apiBaseUrl })).value;
  };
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
    return options.failed(error, cached?.canRead ? cached.expiresAt : undefined, () =>
      cacheCollaborator(key, false),
    );
  }
}

async function canGitHubAccountsReadOrigin(
  cfg: OpenClawConfig,
  originUrl: string | undefined,
  accountIds: readonly number[] | undefined,
  options: ProjectVerification,
): Promise<boolean> {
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

function originHost(originUrl: string): string | undefined {
  const trimmed = originUrl.trim();
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/\/)/u.exec(trimmed);
  const host = (scp?.[1] ?? URL.parse(trimmed)?.hostname)?.toLowerCase();
  const name = host?.replace(/\.$/u, "");
  return name === "www.github.com" ? "github.com" : name || undefined;
}

function isGitHubOrigin(cfg: OpenClawConfig, originUrl: string | undefined): boolean {
  const host = originUrl ? originHost(originUrl) : undefined;
  return host === "github.com" || host === resolveConfiguredGitHubHost(cfg);
}

async function isGrantedWithGitHubAccess(
  cfg: OpenClawConfig,
  project: ProjectAccessTarget,
  requester: ProjectRequester,
  options: ProjectVerification,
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

export async function canRequesterUseProject(
  cfg: OpenClawConfig,
  project: ProjectAccessTarget,
  requester: ProjectRequester,
  options: ProjectAccessOptions = {},
): Promise<boolean> {
  return (await resolveProjectAccess(cfg, project, requester, options)) !== undefined;
}

export async function resolveProjectAccess(
  cfg: OpenClawConfig,
  project: ProjectAccessTarget,
  requester: ProjectRequester,
  options: ProjectAccessOptions = {},
): Promise<"full" | "public" | "granted" | undefined> {
  const check = new ProjectVerification(options.fresh);
  return check.result(await lookupProjectAccess(cfg, project, requester, check));
}

async function lookupProjectAccess(
  cfg: OpenClawConfig,
  project: ProjectAccessTarget,
  requester: ProjectRequester,
  options: ProjectVerification,
) {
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

export async function canRequesterUseRepositoryUrl(
  cfg: OpenClawConfig,
  url: string,
  requester: ProjectRequester,
  options: ProjectAccessOptions = {},
): Promise<boolean> {
  const check = new ProjectVerification(options.fresh);
  return (
    hasFullProjectAccess(requester) || check.result(await isPublicGitHubOrigin(cfg, url, check))
  );
}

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

export async function resolveRequesterProjectByGitUrl(
  cfg: OpenClawConfig,
  gitUrl: string,
  requester: ProjectRequester,
): Promise<ProjectRegistryRecord | undefined> {
  const url = URL.parse(gitUrl.trim());
  if (url?.protocol === "https:" && url.port) {
    return undefined;
  }
  const parsed = parseProjectGitUrl(gitUrl, resolveConfiguredGitHubHost(cfg));
  const projects = parsed ? await findProjectsByCanonicalGitUrl(cfg, parsed.url) : [];
  return (await filterProjectsForRequester(cfg, projects, requester, { fresh: "handoff" }))[0];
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
  const check = new ProjectVerification(options.fresh);
  const allowed = await Promise.all(
    projects.map((project) => lookupProjectAccess(cfg, project, requester, check)),
  );
  const matches = projects.filter((_, index) => allowed[index]);
  check.result(matches.length);
  return matches;
}

import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { containsAsciiControlCharacter } from "@openclaw/normalization-core/string-normalization";
import {
  GITHUB_PULL_REQUEST_LOGIN_PATTERN,
  type GitHubPublicationPublisher,
  type SessionGitHubActionParams,
  type SessionGitHubPullRequestInspectResult,
} from "../../packages/gateway-protocol/src/schema/session-github-publication.js";
import {
  resolveConfiguredGitHubHost,
  resolveConfiguredGitHubApiBaseUrl,
} from "../agents/github-host.js";
import type { PreparedGitHubPublicationIdentity } from "../agents/github-tool-identity.js";
import { getGatewayToolCallerIdentity } from "../agents/tools/gateway-caller-context.js";
import type { SessionGitHubPullRequestBinding } from "../config/sessions/types.js";
import { normalizeAgentId } from "../routing/session-key.js";
import type { GitHubPublicationRow } from "../state/github-publication-read.types.js";
import { decodeGitHubPublicationRequester } from "../state/github-publication-requester.js";
import { readGitHubPublicationSessionLifecycleInWorker } from "../state/github-publication-session-lifecycles.js";
import { readResidentUserProfileAliases } from "../state/user-profile-list.js";
import { writeBinding } from "./github-pr-workspace-integration.js";
import {
  currentGitHubPublicationConfig,
  assertExpectedSharedGitHubPublisher,
  readGitHubPublicationWorktreeOwner,
  prepareGitHubPublicationRepositoryIdentity,
  matchesCurrentGitHubPublicationIdentity,
  prepareCurrentGitHubPublicationIdentity,
  prepareGitHubPublicationSession,
} from "./github-publication-availability.js";
import {
  findGitHubPullRequestContributor,
  type GitHubPullRequestContributorMatches,
} from "./github-publication-contributors.js";
import { captureOwnGitHubPullRequestReader } from "./github-publication-inspect-reader.js";
import {
  createGitHubPublicationJsonReader,
  GitHubPublicationReadUnavailableError,
} from "./github-publication-json-read.js";
import { assertExistingPullRequestWriteAccess } from "./github-publication-pr-preflight.js";
import {
  requestGitHubBranchRebase,
  type GitHubToolRebaseParams,
} from "./github-publication-rebase.js";
import { matchesGitHubPublicationIdentityRow } from "./github-publication-receipt.js";
import {
  captureGitHubPublicationActionAuthority,
  admitGitHubPublicationRequester,
  type GitHubPublicationRequesterV2,
} from "./github-publication-requester.js";
import type { PublicationSessionIdentity } from "./github-publication-session.types.js";
import { readSharedGitHubPublication } from "./github-publication-shared-read.js";
import {
  readGitHubPublicationRequestAsync,
  readRepositoryGitHubPublicationAsync,
} from "./github-publication-store-async.js";
import { parseGitHubRemoteUrl } from "./github-remote.js";
import { OperatorRefusalError } from "./operator-refusal.js";
import type { GatewayRequestHandlerOptions } from "./server-methods/types.js";

type Inspection = SessionGitHubPullRequestInspectResult;
const unavailable = () =>
  new Error(
    "The PR could not be verified as yours with current repository access. Check its URL and your linked GitHub account.",
  );
const readUnavailable = () =>
  new Error(
    "The PR could not be verified as yours right now because GitHub did not answer the access check. Retry once GitHub is available.",
  );
const commitPattern = /^[a-f0-9]{40}$/u;
const loginPattern = new RegExp(GITHUB_PULL_REQUEST_LOGIN_PATTERN, "u");
const isRetryableReadUnavailable = (
  error: unknown,
): error is GitHubPublicationReadUnavailableError =>
  error instanceof GitHubPublicationReadUnavailableError && !error.malformed;

function isGitHubLogin(value: string): boolean {
  return loginPattern.test(value);
}

function isRepositoryName(value: string): boolean {
  const [owner, name, extra] = value.split("/");
  return (
    owner !== undefined &&
    isGitHubLogin(owner) &&
    name !== undefined &&
    /^[A-Za-z0-9._-]{1,100}$/u.test(name) &&
    name !== "." &&
    name !== ".." &&
    !/\.(?:git|atom)$/iu.test(name) &&
    extra === undefined
  );
}

export function parsePullRequestUrl(value: string, host: string) {
  const url = URL.parse(value);
  const match =
    url &&
    /^\/([^/]+\/[^/]+)\/pull\/([1-9][0-9]*)(?:\/(?:changes|files|checks|commits(?:\/[a-f0-9]{40})?))?\/?$/u.exec(
      url.pathname,
    );
  let repository: string | undefined;
  try {
    repository = match ? decodeURIComponent(match[1]!) : undefined;
  } catch {
    repository = undefined;
  }
  const number = Number(match?.[2]);
  if (
    !url ||
    url.protocol !== "https:" ||
    url.host !== host ||
    url.username ||
    url.password ||
    !repository ||
    !isRepositoryName(repository) ||
    !Number.isSafeInteger(number) ||
    number < 1
  ) {
    throw new Error(`Supply a pull request URL on the configured GitHub host (${host}).`);
  }
  return { repository, number };
}

function repositoryFacts(value: unknown) {
  if (
    !isRecord(value) ||
    typeof value.id !== "number" ||
    !Number.isSafeInteger(value.id) ||
    value.id < 1 ||
    typeof value.full_name !== "string" ||
    !isRepositoryName(value.full_name) ||
    typeof value.private !== "boolean"
  ) {
    throw unavailable();
  }
  return {
    id: value.id,
    name: value.full_name,
    private: value.private,
  };
}

function refFacts(
  value: unknown,
  repository: ReturnType<typeof repositoryFacts>,
): Inspection["base"] {
  if (
    !isRecord(value) ||
    typeof value.ref !== "string" ||
    !value.ref ||
    value.ref.length > 256 ||
    containsAsciiControlCharacter(value.ref) ||
    value.ref.includes(" ") ||
    typeof value.sha !== "string" ||
    !commitPattern.test(value.sha) ||
    !isRecord(value.repo) ||
    value.repo.id !== repository.id ||
    value.repo.full_name !== repository.name
  ) {
    throw unavailable();
  }
  return {
    repository: repository.name,
    repositoryId: repository.id,
    branch: value.ref,
    commit: value.sha,
  };
}

export async function inspectOwnGitHubPullRequest(params: {
  pullRequestUrl: string;
  session: PublicationSessionIdentity;
  requester: GitHubPublicationRequesterV2;
  assertCurrent: () => void;
  published?: GitHubPublicationRow;
  namedUpdate?: "workspace" | "checkout";
}): Promise<{
  result: Inspection;
  details: Awaited<ReturnType<typeof readOwnGitHubPullRequest>>["details"];
  assertCurrent: () => void;
  ownPublication: boolean;
  identity: Awaited<ReturnType<typeof prepareCurrentGitHubPublicationIdentity>>;
  publishedHeadCommit?: string;
  requirePublicRepositories: boolean;
}> {
  const authority = captureGitHubPublicationActionAuthority(params.requester);
  const assertRequester = () => {
    params.assertCurrent();
    authority.assertCurrent();
  };
  assertRequester();
  const actor = params.requester.snapshot.actor;
  if (!authority.operatorWrite && actor.kind !== "operator") {
    throw new OperatorRefusalError("channel-unverified", { action: "inspect this PR" });
  }
  const published =
    params.namedUpdate === "checkout"
      ? undefined
      : (params.published ??
        (await readSharedGitHubPublication(params.session, {
          status: "published",
          authorEligibilityOnly: true,
        })));
  assertRequester();
  const inspected = await readOwnGitHubPullRequest({
    pullRequestUrl: params.pullRequestUrl,
    agentId: params.session.agentId,
    reader: captureOwnGitHubPullRequestReader(
      actor.kind === "operator" && (!authority.operatorWrite || params.namedUpdate)
        ? actor.profileId
        : undefined,
      () => resolveConfiguredGitHubHost(currentGitHubPublicationConfig()),
      published?.pull_request_url && published.identity_account_id !== null
        ? {
            url: published.pull_request_url,
            publisher: {
              agent_id: published.agent_id,
              identity_source: published.identity_source,
              identity_profile_id: published.identity_profile_id,
              identity_account_id: published.identity_account_id,
              identity_login: published.identity_login,
            },
          }
        : undefined,
      authority.operatorWrite ? authority.assertOperatorWrite : undefined,
    ),
    assertCurrent: assertRequester,
    requireAuthorship: Boolean(params.requester.snapshot.participation),
    namedUpdate: params.namedUpdate === "workspace" ? params.requester : params.namedUpdate,
    verifyPublication: params.requester.snapshot.participation
      ? async (body, url) => {
          for (const match of body.matchAll(/<!-- openclaw-publication:([a-f0-9-]{36}) -->/gu)) {
            const created = await readSharedGitHubPublication(params.session, {
              requestId: match[1]!,
            });
            assertRequester();
            if (created?.status !== "published" || created.pull_request_url !== url) {
              continue;
            }
            const original = decodeGitHubPublicationRequester(
              "requester_authority_json" in created
                ? created.requester_authority_json
                : (
                    await readGitHubPublicationSessionLifecycleInWorker({
                      publicationKind: "shared",
                      requestId: created.request_id,
                    })
                  )?.requester_authority_json,
            );
            assertRequester();
            return (
              original?.actor.kind === "operator" &&
              actor.kind === "operator" &&
              original.actor.profileId === actor.profileId
            );
          }
          return false;
        }
      : undefined,
  });
  return {
    result: inspected.result,
    identity: inspected.identity,
    details: inspected.details,
    assertCurrent: inspected.assertCurrent,
    ownPublication: inspected.ownPublication,
    requirePublicRepositories: inspected.requirePublicRepositories,
    ...(inspected.ownPublication && published?.head_commit
      ? { publishedHeadCommit: published.head_commit }
      : {}),
  };
}

export async function bindNamedGitHubPublication(params: {
  pullRequestUrl: string;
  session: PublicationSessionIdentity;
  requester: GitHubPublicationRequesterV2;
  identity: PreparedGitHubPublicationIdentity;
  assertCurrent: () => void;
}) {
  using owner = await readGitHubPublicationWorktreeOwner({
    ...params.session,
    allowExistingPullRequest: true,
  });
  if (owner.loaded.entry.worktree?.githubPullRequest) {
    return;
  }
  const assertCurrent = () => {
    params.assertCurrent();
    params.requester.assertCurrent();
    owner.assertCurrent();
  };
  const repository = await prepareGitHubPublicationRepositoryIdentity({
    worktree: owner.worktree,
    assertCurrent,
  });
  const binding = await prepareNamedGitHubPublication({
    ...params,
    assertCurrent,
    originUrl: repository.originUrl,
    expectedPublisher: { source: params.identity.source, ...params.identity.account },
    namedUpdate: "workspace",
  });
  await writeBinding({ owner: params.session, storePath: owner.loaded.storePath }, binding);
}

export async function prepareNamedGitHubPublication(params: {
  pullRequestUrl: string;
  session: PublicationSessionIdentity;
  requester: GitHubPublicationRequesterV2;
  expectedPublisher?: GitHubPublicationPublisher;
  originUrl: string;
  assertCurrent: () => void;
  namedUpdate: "workspace" | "checkout";
}): Promise<SessionGitHubPullRequestBinding> {
  const { assertCurrent } = params;
  const inspected = await inspectOwnGitHubPullRequest(params);
  const { result: pr, identity } = inspected;
  assertExpectedSharedGitHubPublisher(params.expectedPublisher, {
    source: identity.source,
    ...identity.account,
  });
  await assertExistingPullRequestWriteAccess({
    pullRequest: pr,
    identity,
    assertCurrent,
    requirePublicRepositories: inspected.requirePublicRepositories,
  });
  const head = pr.head!;
  const origin = parseGitHubRemoteUrl(params.originUrl, pr.host);
  if (
    !origin ||
    ![pr.base.repository, head.repository].some(
      (name) => name.toLowerCase() === `${origin.owner}/${origin.repo}`.toLowerCase(),
    )
  ) {
    throw new Error("This workspace belongs to another repository; no PR was bound.");
  }
  assertCurrent();
  inspected.assertCurrent();
  return {
    url: pr.url,
    host: pr.host,
    number: pr.number,
    base: pr.base,
    head,
    origin: inspected.ownPublication ? "session-publication" : "external-pr",
    preparedHeadCommit: head.commit,
  };
}

async function hasOriginalPublication(
  requester: GitHubPublicationRequesterV2,
  body: string,
  url: string,
  authorId: number,
  assertCurrent: () => void,
) {
  const actor = requester.snapshot.actor;
  for (const match of body.matchAll(/<!-- openclaw-publication:([a-f0-9-]{36}) -->/gu)) {
    const created =
      (await readGitHubPublicationRequestAsync({ requestId: match[1]! })) ??
      (await readRepositoryGitHubPublicationAsync(match[1]!));
    assertCurrent();
    if (
      created?.status !== "published" ||
      created.pull_request_url !== url ||
      created.identity_account_id !== authorId
    ) {
      continue;
    }
    const original = decodeGitHubPublicationRequester(
      "requester_authority_json" in created
        ? created.requester_authority_json
        : (
            await readGitHubPublicationSessionLifecycleInWorker({
              publicationKind: "shared",
              requestId: created.request_id,
            })
          )?.requester_authority_json,
    );
    assertCurrent();
    if (
      actor.kind === "operator" &&
      original?.actor.kind === "operator" &&
      readResidentUserProfileAliases(actor.profileId).has(original.actor.profileId)
    ) {
      return true;
    }
  }
  return false;
}

export async function assertParticipantPullRequestReuse(
  requester: GitHubPublicationRequesterV2 | undefined,
  pullRequestUrl: string,
  assertCurrent: () => void,
) {
  if (requester?.snapshot.participation) {
    await inspectOwnGitHubPullRequest({
      pullRequestUrl,
      session: requester.snapshot.participation.target,
      requester,
      assertCurrent,
    });
  }
}

export async function readOwnGitHubPullRequest(params: {
  pullRequestUrl: string;
  agentId: string;
  reader: ReturnType<typeof captureOwnGitHubPullRequestReader>;
  assertCurrent: () => void;
  requireAuthorship?: boolean;
  namedUpdate?: GitHubPublicationRequesterV2 | "checkout";
  verifyPublication?: (body: string, url: string) => Promise<boolean>;
}) {
  const { host, accountIds: admittedIds, publication, operatorWrite } = params.reader;
  const target = parsePullRequestUrl(params.pullRequestUrl, host);
  const publicContinuation = !operatorWrite && admittedIds.length === 0;
  if (
    publicContinuation &&
    publication?.url !== `https://${host}/${target.repository}/pull/${target.number}`
  ) {
    throw unavailable();
  }
  const assertRequester = () => {
    params.assertCurrent();
    params.reader.assertCurrent();
  };
  const identity = await prepareCurrentGitHubPublicationIdentity(params.agentId, assertRequester);
  const config = currentGitHubPublicationConfig();
  const apiBaseUrl = resolveConfiguredGitHubApiBaseUrl(config);
  const hasReadEndpoint =
    host === "github.com" || Boolean(config.gateway?.github?.apiBaseUrl?.trim());
  let checkedConfig = config;
  const assertIdentityCurrent = () => {
    params.reader.assertCurrent();
    const currentConfig = currentGitHubPublicationConfig();
    if (
      (identity.host ?? "github.com") !== host ||
      (currentConfig !== checkedConfig &&
        resolveConfiguredGitHubApiBaseUrl(currentConfig) !== apiBaseUrl) ||
      !matchesCurrentGitHubPublicationIdentity({ agentId: params.agentId, identity }) ||
      (publicContinuation &&
        (!publication || !matchesGitHubPublicationIdentityRow(publication.publisher, identity)))
    ) {
      throw new Error("The GitHub publisher changed; retry inspection.");
    }
    checkedConfig = currentConfig;
  };
  const assertCurrent = () => {
    params.assertCurrent();
    assertIdentityCurrent();
  };
  assertCurrent();
  const read = createGitHubPublicationJsonReader({
    host,
    env: identity.env,
    assertCurrent,
    unavailable: readUnavailable,
    requireSuccess: false,
  });
  const readRequired = (endpoint: string) => read(endpoint, { requireResponse: true });
  const userLoginCache = new Map<number, string | null | GitHubPublicationReadUnavailableError>();
  const resolveAccountLogin = async (accountId: number): Promise<string | null> => {
    if (userLoginCache.has(accountId)) {
      const cached = userLoginCache.get(accountId)!;
      if (cached instanceof GitHubPublicationReadUnavailableError) {
        throw cached;
      }
      return cached;
    }
    try {
      const user = await readRequired(`user/${accountId}`);
      const login =
        isRecord(user) &&
        user.id === accountId &&
        typeof user.login === "string" &&
        isGitHubLogin(user.login)
          ? user.login
          : null;
      userLoginCache.set(accountId, login);
      return login;
    } catch (error) {
      if (isRetryableReadUnavailable(error)) {
        userLoginCache.set(accountId, error);
      }
      throw error;
    }
  };
  const repoPermissionCache = new Map<
    string,
    string | null | GitHubPublicationReadUnavailableError
  >();
  const readAccountPermission = async (
    repository: string,
    accountId: number,
    login: string,
  ): Promise<string | null> => {
    const key = `${repository.toLowerCase()}\0${accountId}`;
    if (repoPermissionCache.has(key)) {
      const cached = repoPermissionCache.get(key)!;
      if (cached instanceof GitHubPublicationReadUnavailableError) {
        throw cached;
      }
      return cached;
    }
    try {
      const permission = await readRequired(
        `repos/${repository}/collaborators/${encodeURIComponent(login)}/permission`,
      );
      const value =
        isRecord(permission) &&
        isRecord(permission.user) &&
        permission.user.id === accountId &&
        typeof permission.permission === "string"
          ? permission.permission
          : null;
      repoPermissionCache.set(key, value);
      return value;
    } catch (error) {
      if (isRetryableReadUnavailable(error)) {
        repoPermissionCache.set(key, error);
      }
      throw error;
    }
  };
  const hasAccess = async (repository: string, accountId: number, login: string, write = false) => {
    const permission = await readAccountPermission(repository, accountId, login);
    return (
      permission !== null &&
      (write
        ? ["write", "maintain", "admin"]
        : ["read", "triage", "write", "maintain", "admin"]
      ).includes(permission)
    );
  };
  const hasAccountAccess = async (repository: string, accountId: number, write = false) => {
    const login = await resolveAccountLogin(accountId);
    return login !== null && (await hasAccess(repository, accountId, login, write));
  };
  const baseRepository = repositoryFacts(await readRequired(`repos/${target.repository}`));
  let linkedIds = admittedIds;
  const unverifiedBaseErrors = new Map<number, GitHubPublicationReadUnavailableError>();
  if (baseRepository.private && !operatorWrite) {
    linkedIds = [];
    for (const accountId of admittedIds) {
      try {
        if (await hasAccountAccess(baseRepository.name, accountId)) {
          linkedIds.push(accountId);
        }
      } catch (error) {
        if (!isRetryableReadUnavailable(error)) {
          throw error;
        }
        unverifiedBaseErrors.set(accountId, error);
      }
    }
    if (!linkedIds.length) {
      const [firstError] = unverifiedBaseErrors.values();
      throw firstError ?? unavailable();
    }
  }
  const pr = await readRequired(`repos/${baseRepository.name}/pulls/${target.number}`);
  const ownPublication =
    publication !== undefined &&
    isRecord(pr) &&
    isRecord(pr.user) &&
    publication.url === pr.html_url &&
    publication.publisher.identity_account_id === pr.user.id &&
    (!params.verifyPublication ||
      (typeof pr.body === "string" && (await params.verifyPublication(pr.body, publication.url))));
  if (
    !isRecord(pr) ||
    !isRecord(pr.user) ||
    typeof pr.user.id !== "number" ||
    typeof pr.user.login !== "string" ||
    !isGitHubLogin(pr.user.login) ||
    pr.number !== target.number ||
    pr.html_url !== `https://${host}/${baseRepository.name}/pull/${target.number}` ||
    (pr.state !== "open" && pr.state !== "closed") ||
    typeof pr.draft !== "boolean" ||
    typeof pr.merged !== "boolean" ||
    !isRecord(pr.head)
  ) {
    throw unavailable();
  }
  const author = { id: pr.user.id, login: pr.user.login };
  if (typeof userLoginCache.get(author.id) !== "string") {
    userLoginCache.set(author.id, author.login);
  }
  const base = refFacts(pr.base, baseRepository);
  let headRepository: ReturnType<typeof repositoryFacts> | undefined;
  if (pr.head.repo !== null) {
    const candidate = repositoryFacts(pr.head.repo);
    headRepository =
      candidate.id === baseRepository.id
        ? baseRepository
        : repositoryFacts(await readRequired(`repos/${candidate.name}`));
    if (
      headRepository.id !== candidate.id ||
      headRepository.name !== candidate.name ||
      (publicContinuation && headRepository.private)
    ) {
      throw unavailable();
    }
  }
  const head = headRepository ? refFacts(pr.head, headRepository) : null;
  const owner =
    isRecord(pr.head.repo) && isRecord(pr.head.repo.owner) ? pr.head.repo.owner : undefined;
  const maintainerCanModify = pr.maintainer_can_modify === true;
  const checkWriteBranch = async (): Promise<
    { allowed: true } | { allowed: false; unavailableError?: GitHubPublicationReadUnavailableError }
  > => {
    if (!head) {
      return { allowed: false };
    }
    let unavailableError: GitHubPublicationReadUnavailableError | undefined;
    const checkAccess = async (repository: string, accountId: number, write = false) => {
      try {
        return await hasAccountAccess(repository, accountId, write);
      } catch (error) {
        if (isRetryableReadUnavailable(error)) {
          unavailableError ??= error;
          return false;
        }
        throw error;
      }
    };
    for (const accountId of linkedIds) {
      if (
        (owner?.type === "User" && owner.id === accountId) ||
        (await checkAccess(head.repository, accountId, true)) ||
        (maintainerCanModify &&
          owner?.type === "User" &&
          head.repositoryId !== base.repositoryId &&
          (!headRepository?.private || (await checkAccess(head.repository, accountId))) &&
          (await checkAccess(base.repository, accountId, true)))
      ) {
        return { allowed: true };
      }
    }
    for (const [accountId, baseError] of unverifiedBaseErrors) {
      try {
        if (
          (owner?.type === "User" && owner.id === accountId) ||
          head.repositoryId === base.repositoryId ||
          (await hasAccountAccess(head.repository, accountId, true)) ||
          (maintainerCanModify &&
            owner?.type === "User" &&
            (!headRepository?.private || (await hasAccountAccess(head.repository, accountId))))
        ) {
          unavailableError ??= baseError;
        }
      } catch (error) {
        if (!isRetryableReadUnavailable(error)) {
          throw error;
        }
        unavailableError ??= error;
      }
    }
    return { allowed: false, ...(unavailableError ? { unavailableError } : {}) };
  };
  const isPrivateFork = Boolean(headRepository?.private && headRepository.id !== baseRepository.id);
  const checkPrivateForkAccess = async (accountId: number): Promise<boolean> => {
    if (!isPrivateFork || !headRepository) {
      return true;
    }
    return hasAccountAccess(headRepository.name, accountId);
  };
  const resolveUnverifiedContributorError = async (unverifiedAccountIds: readonly number[]) => {
    if (!unverifiedAccountIds.length) {
      return { kind: "none" } as const;
    }
    if (!isPrivateFork) {
      return {
        kind: "retryable",
        error: unverifiedBaseErrors.get(unverifiedAccountIds[0]!)!,
      } as const;
    }
    let retryableError: GitHubPublicationReadUnavailableError | undefined;
    for (const accountId of unverifiedAccountIds) {
      try {
        if (await checkPrivateForkAccess(accountId)) {
          retryableError ??= unverifiedBaseErrors.get(accountId);
        }
      } catch (error) {
        if (!isRetryableReadUnavailable(error)) {
          throw error;
        }
        retryableError ??= error;
      }
    }
    return retryableError
      ? ({ kind: "retryable", error: retryableError } as const)
      : ({ kind: "denied" } as const);
  };
  const resolveContributorPrivateForkAccess = async (
    matches: GitHubPullRequestContributorMatches,
  ): Promise<
    | { kind: "allowed" }
    | { kind: "retryable"; error: GitHubPublicationReadUnavailableError }
    | { kind: "denied" }
  > => {
    if (!isPrivateFork) {
      if (matches.verifiedAccountIds.length > 0) {
        return { kind: "allowed" };
      }
      if (matches.unverifiedAccountIds.length > 0) {
        return {
          kind: "retryable",
          error: unverifiedBaseErrors.get(matches.unverifiedAccountIds[0]!)!,
        };
      }
      return { kind: "denied" };
    }
    let retryableError: GitHubPublicationReadUnavailableError | undefined;
    for (const accountId of matches.verifiedAccountIds) {
      try {
        if (await checkPrivateForkAccess(accountId)) {
          return { kind: "allowed" };
        }
      } catch (error) {
        if (!isRetryableReadUnavailable(error)) {
          throw error;
        }
        retryableError ??= error;
      }
    }
    for (const accountId of matches.unverifiedAccountIds) {
      try {
        if (await checkPrivateForkAccess(accountId)) {
          retryableError ??= unverifiedBaseErrors.get(accountId);
        }
      } catch (error) {
        if (!isRetryableReadUnavailable(error)) {
          throw error;
        }
        retryableError ??= error;
      }
    }
    return retryableError ? { kind: "retryable", error: retryableError } : { kind: "denied" };
  };
  const canContributorChangeOutcome = async (): Promise<
    | { kind: "possible" }
    | { kind: "retryable"; error: GitHubPublicationReadUnavailableError }
    | { kind: "denied" }
  > => {
    if (!isPrivateFork) {
      return { kind: "possible" };
    }
    let retryableError: GitHubPublicationReadUnavailableError | undefined;
    const candidates = [...linkedIds, ...unverifiedBaseErrors.keys()];
    for (const accountId of candidates) {
      try {
        if (await checkPrivateForkAccess(accountId)) {
          return { kind: "possible" };
        }
      } catch (error) {
        if (!isRetryableReadUnavailable(error)) {
          throw error;
        }
        retryableError ??= error;
      }
    }
    return retryableError ? { kind: "retryable", error: retryableError } : { kind: "denied" };
  };
  let readsPrivateHead: ((repository: string) => Promise<boolean>) | undefined = operatorWrite
    ? undefined
    : (repository) => hasAccess(repository, author.id, author.login);
  const needsContribution =
    params.namedUpdate === "checkout" ||
    (params.namedUpdate &&
      author.id === identity.account.accountId &&
      !(await hasOriginalPublication(
        params.namedUpdate,
        typeof pr.body === "string" ? pr.body : "",
        pr.html_url,
        author.id,
        assertCurrent,
      )));
  if (needsContribution || (!operatorWrite && !ownPublication && !linkedIds.includes(author.id))) {
    if (params.requireAuthorship) {
      if (unverifiedBaseErrors.has(author.id)) {
        const outcome = await resolveUnverifiedContributorError([author.id]);
        if (outcome.kind === "retryable") {
          throw outcome.error;
        }
        throw unavailable();
      }
      throw new Error(
        "This PR is not authored by a GitHub account linked to you or your original shared publication.",
      );
    }
    let contributor: GitHubPullRequestContributorMatches | undefined;
    let contributorUnavailable: GitHubPublicationReadUnavailableError | undefined;
    if (
      author.id === identity.account.accountId &&
      (linkedIds.length > 0 || unverifiedBaseErrors.size > 0) &&
      typeof pr.head.sha === "string" &&
      commitPattern.test(pr.head.sha)
    ) {
      try {
        contributor = await findGitHubPullRequestContributor({
          read,
          repository: baseRepository.name,
          number: target.number,
          headCommit: pr.head.sha,
          accountIds: linkedIds,
          unverifiedAccountIds: [...unverifiedBaseErrors.keys()],
          ...(isPrivateFork
            ? {
                acceptVerified: async (accountId: number) => {
                  try {
                    return await checkPrivateForkAccess(accountId);
                  } catch (error) {
                    if (isRetryableReadUnavailable(error)) {
                      return false;
                    }
                    throw error;
                  }
                },
              }
            : {}),
          unavailable: readUnavailable,
        });
      } catch (error) {
        if (!isRetryableReadUnavailable(error)) {
          throw error;
        }
        contributorUnavailable = error;
      }
    }
    const contributorAccess =
      contributor &&
      (contributor.verifiedAccountIds.length > 0 || contributor.unverifiedAccountIds.length > 0)
        ? await resolveContributorPrivateForkAccess(contributor)
        : ({ kind: "none" } as const);
    if (contributorAccess.kind === "allowed") {
      readsPrivateHead = undefined;
    } else if (needsContribution) {
      if (contributorAccess.kind === "retryable") {
        throw contributorAccess.error;
      }
      if (contributorAccess.kind === "denied") {
        throw unavailable();
      }
      if (contributorUnavailable) {
        const outcome = await canContributorChangeOutcome();
        if (outcome.kind === "possible") {
          throw contributorUnavailable;
        }
        if (outcome.kind === "retryable") {
          throw outcome.error;
        }
        throw unavailable();
      }
      throw new Error("This publisher's PR has no verified publication by your profile.");
    } else {
      const branchWrite = await checkWriteBranch();
      if (branchWrite.allowed) {
        readsPrivateHead = undefined;
      } else {
        const unverifiedAuthorOutcome = unverifiedBaseErrors.has(author.id)
          ? await resolveUnverifiedContributorError([author.id])
          : ({ kind: "none" } as const);
        let contributorUnavailableError: GitHubPublicationReadUnavailableError | undefined;
        if (contributorUnavailable) {
          const outcome = await canContributorChangeOutcome();
          if (outcome.kind === "possible") {
            contributorUnavailableError = contributorUnavailable;
          } else if (outcome.kind === "retryable") {
            contributorUnavailableError = outcome.error;
          }
        }
        const retryableError =
          (unverifiedAuthorOutcome.kind === "retryable"
            ? unverifiedAuthorOutcome.error
            : undefined) ??
          (contributorAccess.kind === "retryable" ? contributorAccess.error : undefined) ??
          contributorUnavailableError ??
          branchWrite.unavailableError;
        if (retryableError) {
          throw retryableError;
        }
        if (contributorAccess.kind === "denied") {
          throw unavailable();
        }
        throw new Error(
          "This PR is not authored by a GitHub account linked to you, no linked account was verified as a contributor to this publisher's PR, and no linked account has write access to its branch. Continue in the original publication conversation or ask a full-write maintainer to assist.",
        );
      }
    }
  }
  if (
    headRepository?.private &&
    headRepository.id !== baseRepository.id &&
    readsPrivateHead &&
    !(await readsPrivateHead(headRepository.name))
  ) {
    throw unavailable();
  }
  const result: Inspection = {
    url: pr.html_url,
    host,
    number: target.number,
    author: { accountId: pr.user.id, login: pr.user.login },
    state: pr.merged ? "merged" : pr.state === "closed" ? "closed" : pr.draft ? "draft" : "open",
    base,
    head,
  };
  assertCurrent();
  return {
    result,
    identity,
    ownPublication,
    requirePublicRepositories: publicContinuation,
    assertCurrent,
    assertIdentityCurrent,
    details: pr,
    credential:
      identity.env.GH_TOKEN && hasReadEndpoint
        ? { token: identity.env.GH_TOKEN, apiBaseUrl, assertCurrent: assertIdentityCurrent }
        : undefined,
  };
}

export async function performSelectedGitHubPullRequestAction(
  options: Omit<GatewayRequestHandlerOptions, "params"> & {
    params: Extract<SessionGitHubActionParams, { action: "inspect_pr" }> | GitHubToolRebaseParams;
  },
): Promise<void> {
  const { params } = options;
  const caller = getGatewayToolCallerIdentity();
  if (
    caller &&
    (params.sessionKey !== caller.sessionKey ||
      (params.agentId && normalizeAgentId(params.agentId) !== normalizeAgentId(caller.agentId)))
  ) {
    throw new Error("GitHub inspection must use the current conversation.");
  }
  using selected = await prepareGitHubPublicationSession(params.sessionKey, {
    agentId: caller?.agentId ?? params.agentId,
    assertCurrent: () => options.sessionMutationAuthorization?.assertCurrent(),
  });
  const loaded = selected.readCurrent();
  if (!loaded.entry?.sessionId) {
    throw new Error("The GitHub inspection session is unavailable.");
  }
  const session = { agentId: loaded.agentId, sessionKey: loaded.canonicalKey };
  const admitted = await admitGitHubPublicationRequester(session, { request: options });
  using _ = { [Symbol.dispose]: admitted.release };
  const inspected = await inspectOwnGitHubPullRequest({
    pullRequestUrl: params.pullRequestUrl,
    session: { ...session, sessionId: loaded.entry.sessionId },
    requester: admitted.requester,
    assertCurrent: () => {
      selected.readCurrent();
    },
  });
  inspected.assertCurrent();
  if (params.action === "rebase") {
    options.respond(true, await requestGitHubBranchRebase(inspected, params.expectedHeadCommit));
    return;
  }
  options.respond(true, inspected.result);
}

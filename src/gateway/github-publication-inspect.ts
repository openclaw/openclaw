import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { containsAsciiControlCharacter } from "@openclaw/normalization-core/string-normalization";
import {
  GITHUB_PULL_REQUEST_LOGIN_PATTERN,
  type SessionGitHubActionParams,
  type SessionGitHubPullRequestInspectResult,
} from "../../packages/gateway-protocol/src/schema/session-github-publication.js";
import { GATEWAY_OWNER_PROFILE_ID } from "../../packages/gateway-protocol/src/schema/users.js";
import {
  resolveConfiguredGitHubHost,
  resolveConfiguredGitHubApiBaseUrl,
} from "../agents/github-host.js";
import { getGatewayToolCallerIdentity } from "../agents/tools/gateway-caller-context.js";
import {
  captureWorktreeRegistryReadGuard,
  readRegistryWorktree,
} from "../agents/worktrees/registry-read.js";
import { normalizeAgentId } from "../routing/session-key.js";
import type {
  GitHubContinuationCandidateCursor,
  GitHubPublicationRow,
} from "../state/github-publication-read.types.js";
import { decodeGitHubPublicationRequester } from "../state/github-publication-requester.js";
import { readGitHubPublicationSessionLifecycleInWorker } from "../state/github-publication-session-lifecycles.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import { readResidentUserProfileAliases } from "../state/user-profile-list.js";
import {
  currentGitHubPublicationConfig,
  matchesCurrentGitHubPublicationIdentity,
  prepareCurrentGitHubPublicationIdentity,
  prepareGitHubPublicationSession,
} from "./github-publication-availability.js";
import { findGitHubPullRequestContributor } from "./github-publication-contributors.js";
import { captureOwnGitHubPullRequestReader } from "./github-publication-inspect-reader.js";
import {
  createGitHubPublicationJsonReader,
  GitHubPublicationReadUnavailableError,
} from "./github-publication-json-read.js";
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
import { readGitHubContinuationCandidatesAsync } from "./github-publication-store-async.js";
import { OperatorRefusalError } from "./operator-refusal.js";
import type { GatewayRequestHandlerOptions } from "./server-methods/types.js";
import { prepareSessionCreatorProfile } from "./session-creator.js";

type Inspection = SessionGitHubPullRequestInspectResult;
const unavailable = () =>
  new Error(
    "The PR could not be verified as yours with current repository access. Check its URL and your linked GitHub account.",
  );
const commitPattern = /^[a-f0-9]{40}$/u;
const loginPattern = new RegExp(GITHUB_PULL_REQUEST_LOGIN_PATTERN, "u");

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

export async function withOwnGitHubContinuation<T>(
  params: {
    pullRequestUrl: string;
    session: PublicationSessionIdentity;
    requester: GitHubPublicationRequesterV2;
    assertCurrent: () => void;
    sourceSessionOnly?: boolean;
  },
  consume: (
    inspection: Awaited<ReturnType<typeof readOwnGitHubPullRequest>>,
    sameSource: boolean,
  ) => Promise<T>,
): Promise<T> {
  const actor = params.requester.snapshot.actor;
  if (actor.kind !== "operator" || actor.profileId === GATEWAY_OWNER_PROFILE_ID) {
    throw new OperatorRefusalError("channel-unverified", { action: "continue your PR" });
  }
  const authority = captureGitHubPublicationActionAuthority(params.requester);
  const assertRequester = () => {
    params.assertCurrent();
    authority.assertCurrent();
  };
  assertRequester();
  const aliases = readResidentUserProfileAliases(actor.profileId);
  const isCreator = prepareSessionCreatorProfile(actor.profileId, aliases);
  using destination = await prepareGitHubPublicationSession(params.session.sessionKey, {
    agentId: params.session.agentId,
    fields: ["sessionId", "lifecycleRevision"],
    assertCurrent: assertRequester,
  });
  const assertDestination = () => {
    const entry = destination.readCurrent().entry;
    if (entry?.sessionId !== params.session.sessionId) {
      throw new Error("The conversation changed; retry in its current workspace.");
    }
  };
  assertDestination();
  const identity = await prepareCurrentGitHubPublicationIdentity(
    params.session.agentId,
    assertRequester,
  );
  const host = identity.host ?? "github.com";
  const target = parsePullRequestUrl(params.pullRequestUrl, host);
  const url = `https://${host}/${target.repository}/pull/${target.number}`;
  let after: GitHubContinuationCandidateCursor | undefined;
  do {
    const page = await readGitHubContinuationCandidatesAsync({
      agentId: params.session.agentId,
      repository: target.repository,
      pullRequestUrl: url,
      publisher: identity,
      verifiedProfileIds: [...aliases],
      ...(after ? { after } : {}),
    });
    assertRequester();
    assertDestination();
    for (const candidate of page.candidates) {
      const receipt = candidate.receipt;
      if (
        !receipt.pull_request_url ||
        (params.sourceSessionOnly &&
          (receipt.session_key !== params.session.sessionKey ||
            receipt.session_id !== params.session.sessionId))
      ) {
        continue;
      }
      using source = await prepareGitHubPublicationSession(receipt.session_key, {
        agentId: receipt.agent_id,
        fields: [
          "sessionId",
          "lifecycleRevision",
          "createdActor",
          "worktree",
          "repositoryWorkspaceId",
        ],
        assertCurrent: assertRequester,
      });
      const matchesSource = () => {
        const loaded = source.readCurrent();
        const entry = loaded.entry;
        const binding = entry?.worktree?.githubPullRequest;
        return Boolean(
          entry &&
          loaded.agentId === receipt.agent_id &&
          loaded.canonicalKey === receipt.session_key &&
          entry.sessionId === receipt.session_id &&
          (entry.lifecycleRevision ?? null) === candidate.lifecycleRevision &&
          isCreator(entry.createdActor) &&
          (!binding ||
            (binding.origin === "session-publication" &&
              binding.url.toLowerCase() === url.toLowerCase() &&
              binding.head.branch === receipt.branch)) &&
          (candidate.kind === "worktree"
            ? !entry.repositoryWorkspaceId && entry.worktree?.id === candidate.receipt.worktree_id
            : entry.repositoryWorkspaceId === candidate.receipt.workspace_id),
        );
      };
      if (!matchesSource()) {
        continue;
      }
      let assertRegistryCurrent: (() => void) | undefined;
      if (candidate.kind === "worktree") {
        const context = captureOpenClawStateWorkerContext();
        const accept = captureWorktreeRegistryReadGuard(context, "lifecycle", {
          id: candidate.receipt.worktree_id,
          ownerKind: "session",
        });
        const worktree = await readRegistryWorktree(context, candidate.receipt.worktree_id);
        const entry = source.readCurrent().entry;
        if (
          !worktree ||
          !entry?.worktree ||
          worktree.ownerKind !== "session" ||
          worktree.ownerId !== receipt.session_key ||
          worktree.repoFingerprint !== candidate.receipt.repository_fingerprint ||
          worktree.repoRoot !== entry.worktree.repoRoot ||
          worktree.branch !== entry.worktree.branch ||
          (entry.worktree.githubPullRequest?.head.branch ?? worktree.branch) !== receipt.branch
        ) {
          continue;
        }
        assertRegistryCurrent = accept(worktree);
      }
      const assertCurrent = () => {
        assertRequester();
        assertDestination();
        assertRegistryCurrent?.();
        if (!matchesSource()) {
          throw unavailable();
        }
      };
      const inspected = await readOwnGitHubPullRequest({
        pullRequestUrl: receipt.pull_request_url,
        agentId: params.session.agentId,
        reader: captureOwnGitHubPullRequestReader(
          actor.profileId,
          () => resolveConfiguredGitHubHost(currentGitHubPublicationConfig()),
          { url: receipt.pull_request_url, publisher: receipt },
          authority.operatorWrite ? authority.assertOperatorWrite : undefined,
        ),
        requireAuthorship: true,
        assertCurrent,
      });
      if (
        !inspected.ownPublication ||
        !matchesGitHubPublicationIdentityRow(receipt, inspected.identity) ||
        inspected.result.base.repository.toLowerCase() !== receipt.repository?.toLowerCase() ||
        (inspected.result.head && inspected.result.head.branch !== receipt.branch) ||
        (candidate.kind === "repository" &&
          inspected.result.head &&
          inspected.result.head.repository.toLowerCase() !==
            candidate.receipt.push_repository?.toLowerCase())
      ) {
        throw unavailable();
      }
      assertCurrent();
      return await consume(
        inspected,
        receipt.session_key === params.session.sessionKey &&
          receipt.session_id === params.session.sessionId,
      );
    }
    after = page.next;
  } while (after);
  throw new Error(
    "No earlier publication by you from a conversation you started could be verified for this PR. Imported PR updates and owner assignments do not establish this.",
  );
}

export async function inspectOwnGitHubPullRequest(params: {
  pullRequestUrl: string;
  session: PublicationSessionIdentity;
  requester: GitHubPublicationRequesterV2;
  assertCurrent: () => void;
  published?: GitHubPublicationRow;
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
    params.published ??
    (await readSharedGitHubPublication(params.session, {
      status: "published",
      authorEligibilityOnly: true,
    }));
  assertRequester();
  if (!published && actor.kind === "operator" && actor.profileId !== GATEWAY_OWNER_PROFILE_ID) {
    using current = await prepareGitHubPublicationSession(params.session.sessionKey, {
      agentId: params.session.agentId,
      assertCurrent: assertRequester,
    });
    const binding = current.readCurrent().entry?.worktree?.githubPullRequest;
    const host = resolveConfiguredGitHubHost(currentGitHubPublicationConfig());
    const target = parsePullRequestUrl(params.pullRequestUrl, host);
    const url = `https://${host}/${target.repository}/pull/${target.number}`;
    if (binding?.origin === "external-pr" && binding.url.toLowerCase() === url.toLowerCase()) {
      try {
        return await withOwnGitHubContinuation(params, async (inspected) => ({
          ...inspected,
          ownPublication: false,
          assertCurrent: () => {
            assertRequester();
            inspected.assertIdentityCurrent();
          },
        }));
      } catch (error) {
        assertRequester();
        if (error instanceof GitHubPublicationReadUnavailableError) {
          throw error;
        }
      }
    }
  }
  const inspected = await readOwnGitHubPullRequest({
    pullRequestUrl: params.pullRequestUrl,
    agentId: params.session.agentId,
    reader: captureOwnGitHubPullRequestReader(
      actor.kind === "operator" ? actor.profileId : undefined,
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
    unavailable,
    requireSuccess: false,
  });
  const hasAccess = async (repository: string, accountId: number, login: string, write = false) => {
    const permission = await read(
      `repos/${repository}/collaborators/${encodeURIComponent(login)}/permission`,
    );
    return (
      isRecord(permission) &&
      isRecord(permission.user) &&
      permission.user.id === accountId &&
      (write
        ? ["write", "maintain", "admin"]
        : ["read", "triage", "write", "maintain", "admin"]
      ).includes(String(permission.permission))
    );
  };
  const hasAccountAccess = async (repository: string, accountId: number, write = false) => {
    const user = await read(`user/${accountId}`);
    return (
      isRecord(user) &&
      user.id === accountId &&
      typeof user.login === "string" &&
      isGitHubLogin(user.login) &&
      (await hasAccess(repository, accountId, user.login, write))
    );
  };
  const readRequired = (endpoint: string) => read(endpoint, { requireResponse: true });
  const baseRepository = repositoryFacts(await readRequired(`repos/${target.repository}`));
  let linkedIds = admittedIds;
  if (baseRepository.private && !operatorWrite) {
    linkedIds = [];
    for (const accountId of admittedIds) {
      if (await hasAccountAccess(baseRepository.name, accountId)) {
        linkedIds.push(accountId);
      }
    }
    if (!linkedIds.length) {
      throw unavailable();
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
  const canWriteBranch = async () => {
    for (const accountId of linkedIds) {
      if (
        head &&
        ((owner?.type === "User" && owner.id === accountId) ||
          (await hasAccountAccess(head.repository, accountId, true)) ||
          (maintainerCanModify &&
            owner?.type === "User" &&
            head.repositoryId !== base.repositoryId &&
            (!headRepository?.private || (await hasAccountAccess(head.repository, accountId))) &&
            (await hasAccountAccess(base.repository, accountId, true))))
      ) {
        return true;
      }
    }
    return false;
  };
  let readsPrivateHead: ((repository: string) => Promise<boolean>) | undefined = operatorWrite
    ? undefined
    : (repository) => hasAccess(repository, author.id, author.login);
  if (!operatorWrite && !ownPublication && !linkedIds.includes(author.id)) {
    if (params.requireAuthorship) {
      throw new Error(
        "This PR is not authored by a GitHub account linked to you or your original shared publication.",
      );
    }
    const contributorAccountId =
      author.id === identity.account.accountId &&
      typeof pr.head.sha === "string" &&
      commitPattern.test(pr.head.sha)
        ? await findGitHubPullRequestContributor({
            read,
            repository: baseRepository.name,
            number: target.number,
            headCommit: pr.head.sha,
            accountIds: linkedIds,
          })
        : undefined;
    if (contributorAccountId !== undefined) {
      readsPrivateHead = (repository) => hasAccountAccess(repository, contributorAccountId);
    } else if (await canWriteBranch()) {
      readsPrivateHead = undefined;
    } else {
      throw new Error(
        "This PR is not authored by a GitHub account linked to you, no linked account was verified as a contributor to this publisher's PR, and no linked account has write access to its branch. Continue in the original publication conversation or ask a full-write maintainer to assist.",
      );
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

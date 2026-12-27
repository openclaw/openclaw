import path from "node:path";
import { racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import { runGitReadOperation } from "../infra/git-read-cache.js";
import type {
  GitCheckoutContext,
  GitMergedPullHead as MergedPullHead,
} from "../infra/git-read-operations.js";
import { createRetainedCache } from "../infra/retained-cache.js";
import { monotonicDeadlineAfter, monotonicNow } from "../shared/monotonic-time.js";
import type {
  ControlUiSessionBranch,
  ControlUiSessionPullRequest,
  ControlUiSessionPullRequests,
} from "./control-ui-contract.js";
import { recordSessionPrDiagnostic } from "./control-ui-session-pr-diagnostics.js";
import {
  finishPullRequest,
  loadBoundSessionPullRequest,
  parsePullListItem,
  readSessionPullRequestDisplay,
  stateOnlyPullRequestChip,
  readSessionPullRequestMetadata,
  withCachedPullRequestStates,
} from "./control-ui-session-pr-metadata.js";
import type { ControlUiSessionPrReadContext } from "./control-ui-session-pr-read.js";
import {
  createGitHubReadGroup,
  prepareSessionPullRequestGitHubRead,
} from "./control-ui-session-pr-request.js";
import { sessionPullRequestRepositoryApiUrl } from "./control-ui-session-prs-checks.js";
import { readTaskPullRequestReceipts } from "./control-ui-session-task-prs.js";
import { gitHubPublicApi } from "./github-public-api.js";
import { captureOwnGitHubPullRequestReader } from "./github-publication-inspect-reader.js";
import { resolveGitHubForkParent } from "./github-repository-target.js";

const SUCCESS_CACHE_MS = 90_000;
const RATE_LIMIT_CACHE_MS = 5 * 60_000;
const FAILURE_CACHE_MS = 30_000;
const MAX_PULL_REQUESTS = 3;

export type ControlUiSessionPullRequestsParams = {
  sessionKey: string;
  agentId?: string;
  refresh?: boolean;
};

type PullListItem = NonNullable<ReturnType<typeof parsePullListItem>>;

type BranchPullRequestsSnapshot = Pick<
  ControlUiSessionPullRequests,
  "pullRequests" | "repository" | "rateLimited" | "status"
> & {
  publicationCandidates: ControlUiSessionPullRequest[];
  mergedHeads: MergedPullHead[];
  workingBranchHasLivePullRequest: boolean;
  enrichment?: {
    load: () => Promise<BranchPullRequestsSnapshot>;
    pending?: Promise<BranchPullRequestsSnapshot>;
  };
};

type CacheEntry = {
  access: ReturnType<typeof createGitHubReadGroup>;
  expiresAt: number;
  promise: Promise<BranchPullRequestsSnapshot>;
  refreshMode: "normal" | "forced" | null;
  lastGood?: Omit<BranchPullRequestsSnapshot, "rateLimited" | "status" | "enrichment">;
};

const branchCache = createRetainedCache<CacheEntry>();

function branchCacheKey(
  context: GitCheckoutContext,
  read: Pick<
    ReturnType<typeof prepareSessionPullRequestGitHubRead>,
    "host" | "apiBaseUrl" | "cacheScope"
  >,
  sessionIdentity: string,
): string {
  return JSON.stringify([
    read.host,
    read.apiBaseUrl,
    context.owner.toLowerCase(),
    context.repo.toLowerCase(),
    context.branch,
    context.forkHeadCandidates?.map(({ owner, repo }) => [
      owner.toLowerCase(),
      repo.toLowerCase(),
    ]) ?? [],
    sessionIdentity,
    read.cacheScope,
  ]);
}

export function readKnownSessionBranchMergedHeads(
  context: GitCheckoutContext,
  read: ControlUiSessionPrReadContext,
): readonly MergedPullHead[] {
  read.assertCurrent();
  const access = prepareSessionPullRequestGitHubRead(
    context.host ?? "github.com",
    read.assertCurrent,
  );
  const entry = branchCache.get(
    branchCacheKey(
      context,
      access,
      JSON.stringify([read.target.branchIdentity ?? read.target.identity, read.sourceIdentity]),
    ),
  );
  access.assertCurrent();
  return structuredClone(entry?.lastGood?.mergedHeads ?? []);
}

type LoadSessionPullRequestDeps = {
  read: ControlUiSessionPrReadContext;
  cacheSignal?: AbortSignal;
};

function branchCreateUrl(context: GitCheckoutContext, branchName: string): string {
  const owner = encodeURIComponent(context.owner);
  const repo = encodeURIComponent(context.repo);
  const branch = branchName.split("/").map(encodeURIComponent).join("/");
  return `https://${context.host ?? "github.com"}/${owner}/${repo}/pull/new/${branch}`;
}

async function resolveSessionBranch(
  context: GitCheckoutContext,
  mergedHeads: readonly MergedPullHead[],
  refresh: boolean,
  refreshIndex: boolean,
  sourceCwd?: string,
): Promise<ControlUiSessionBranch | undefined> {
  if (!context.branch || context.branch === context.defaultBranch) {
    return undefined;
  }
  const root = context.root;
  if (!root) {
    return {
      owner: context.owner,
      repo: context.repo,
      branch: context.branch,
      createUrl: branchCreateUrl(context, context.branch),
    };
  }
  const relativeBinding =
    sourceCwd &&
    sourceCwd !== root &&
    [process.env.GIT_DIR, process.env.GIT_WORK_TREE].some(
      (value) => value && !path.isAbsolute(value),
    );
  const facts = await runGitReadOperation(
    {
      type: "pull-request.branch-facts",
      input: {
        root,
        ...(relativeBinding ? { sourceCwd } : {}),
        branch: context.branch,
        defaultBranch: context.defaultBranch,
        mergedHeads,
        refreshIndex,
      },
    },
    { refresh },
  );
  if (!facts) {
    return undefined;
  }
  return {
    owner: context.owner,
    repo: context.repo,
    branch: context.branch,
    ...(facts.creatable ? { createUrl: branchCreateUrl(context, context.branch) } : {}),
    ...(facts.stats
      ? {
          additions: facts.stats.additions,
          deletions: facts.stats.deletions,
          changedFiles: facts.stats.changedFiles,
        }
      : {}),
  };
}

function parsePullList(value: unknown, host: string, branchStartedAt?: number): PullListItem[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.map(parsePullListItem).filter((item): item is PullListItem => {
    if (!item) {
      return false;
    }
    const createdAt = item.createdAt ? Date.parse(item.createdAt) : Number.NaN;
    if (branchStartedAt !== undefined && createdAt < branchStartedAt) {
      return false;
    }
    const url = URL.parse(item.url);
    if (url?.protocol !== "https:" || url.username || url.password || url.hostname !== host) {
      throw new gitHubPublicApi.ControlUiGitHubError(
        502,
        "GitHub returned a pull request for another host",
      );
    }
    return true;
  });
}

function pullsByHeadUrl(owner: string, repo: string, head: string, apiBaseUrl: string): string {
  const encHead = encodeURIComponent(head);
  return `${sessionPullRequestRepositoryApiUrl({ owner, repo, apiBaseUrl })}/pulls?head=${encHead}&state=all&sort=updated&direction=desc&per_page=5`;
}

function mergedHeadsOf(items: readonly PullListItem[]): MergedPullHead[] {
  const heads: MergedPullHead[] = [];
  for (const item of items) {
    if (item.state === "merged" && item.headSha) {
      heads.push({
        sha: item.headSha.toLowerCase(),
        ...(item.baseRef ? { baseRef: item.baseRef } : {}),
        ...(item.mergeCommitSha ? { mergeCommitSha: item.mergeCommitSha.toLowerCase() } : {}),
      });
    }
  }
  return heads;
}

async function fetchBranchPullRequests(
  context: GitCheckoutContext,
  read: ReturnType<typeof prepareSessionPullRequestGitHubRead>,
): Promise<BranchPullRequestsSnapshot> {
  const head = `${context.owner}:${context.branch}`;
  const lists = new Map<string, PullListItem[]>();
  const readHead = async (queryHead: string) => {
    let items = lists.get(queryHead);
    if (!items) {
      items = parsePullList(
        await read.request(pullsByHeadUrl(context.owner, context.repo, queryHead, read.apiBaseUrl)),
        read.host,
        context.branchStartedAt,
      );
      lists.set(queryHead, items);
    }
    return items;
  };
  let items = (await readHead(head)).filter(
    (item) =>
      !item.headRepository ||
      item.headRepository.toLowerCase() === `${item.owner}/${item.repo}`.toLowerCase(),
  );
  for (const candidate of context.forkHeadCandidates ?? []) {
    if (items.length > 0) {
      break;
    }
    const repository = `${candidate.owner}/${candidate.repo}`.toLowerCase();
    items = (await readHead(`${candidate.owner}:${context.branch}`)).filter(
      (item) => item.headRepository?.toLowerCase() === repository,
    );
  }
  if (items.length === 0) {
    const parent = resolveGitHubForkParent(
      await read.request(
        sessionPullRequestRepositoryApiUrl({ ...context, apiBaseUrl: read.apiBaseUrl }),
      ),
    );
    if (parent) {
      items = parsePullList(
        await read.request(pullsByHeadUrl(parent.owner, parent.repo, head, read.apiBaseUrl)),
        read.host,
        context.branchStartedAt,
      );
    }
  }
  const isLive = ({ state }: Pick<PullListItem, "state">) => state === "open" || state === "draft";
  const publicationCandidates = items.map((item) =>
    stateOnlyPullRequestChip(item, item.branch ?? context.branch ?? ""),
  );
  return {
    pullRequests: publicationCandidates
      .toSorted((left, right) => Number(isLive(right)) - Number(isLive(left)))
      .slice(0, MAX_PULL_REQUESTS),
    rateLimited: false,
    publicationCandidates,
    mergedHeads: mergedHeadsOf(items),
    workingBranchHasLivePullRequest: items.some(isLive),
  };
}

async function refreshBranchPullRequests(
  context: GitCheckoutContext,
  read: ReturnType<typeof prepareSessionPullRequestGitHubRead>,
  entry: CacheEntry,
): Promise<BranchPullRequestsSnapshot> {
  const repository = { owner: context.owner, repo: context.repo };
  const previous = entry.lastGood;
  const refresh = entry.refreshMode === "forced";
  try {
    const result: BranchPullRequestsSnapshot = {
      ...(await fetchBranchPullRequests(context, read)),
      repository,
    };
    const { rateLimited: _rateLimited, enrichment: _enrichment, ...lastGood } = result;
    entry.lastGood = lastGood;
    result.enrichment = {
      load: async () => {
        try {
          Object.assign(
            result,
            await readSessionPullRequestDisplay(result.pullRequests, read, {
              refresh,
              previous: previous?.pullRequests,
              limit: MAX_PULL_REQUESTS,
            }),
          );
        } catch (error) {
          read.assertCurrent();
          if (entry.lastGood === lastGood) {
            entry.expiresAt = monotonicDeadlineAfter(FAILURE_CACHE_MS);
            entry.lastGood = previous;
          }
          if (previous) {
            return { ...previous, rateLimited: false, status: "unavailable" };
          }
          throw error;
        }
        if (entry.lastGood === lastGood) {
          if (result.rateLimited) {
            entry.expiresAt = monotonicDeadlineAfter(RATE_LIMIT_CACHE_MS);
          }
          entry.lastGood = { ...lastGood, pullRequests: result.pullRequests };
        }
        return result;
      },
    };
    return result;
  } catch (error) {
    read.assertCurrent();
    const rateLimited =
      error instanceof gitHubPublicApi.ControlUiGitHubError && error.statusCode === 429;
    entry.expiresAt = monotonicDeadlineAfter(rateLimited ? RATE_LIMIT_CACHE_MS : FAILURE_CACHE_MS);
    if (rateLimited) {
      return {
        pullRequests: [],
        publicationCandidates: [],
        mergedHeads: [],
        workingBranchHasLivePullRequest: false,
        ...entry.lastGood,
        repository,
        rateLimited: true,
      };
    }
    if (entry.lastGood) {
      return { ...entry.lastGood, rateLimited: false, status: "unavailable" };
    }
    throw error;
  }
}

export async function loadControlUiSessionPullRequests(
  params: ControlUiSessionPullRequestsParams,
  deps: LoadSessionPullRequestDeps,
): Promise<ControlUiSessionPullRequests> {
  recordSessionPrDiagnostic("load-entered", deps.read.target);
  if (deps.read.target.ownGitHubProfileId && deps.read.target.taskReceiptsOnly) {
    return {
      ...(deps.read.branchSnapshot ?? { pullRequests: [], rateLimited: false }),
      branchRead: false,
    };
  }
  if (
    deps.read.projection === "publication" ||
    !deps.read.target.taskReceipts ||
    deps.read.target.ownGitHubProfileId
  ) {
    return loadControlUiSessionBranchPullRequests(params, deps);
  }
  recordSessionPrDiagnostic("branch-started", deps.read.target);
  const branch: ControlUiSessionPullRequests = deps.read.target.taskReceiptsOnly
    ? (deps.read.branchSnapshot ?? { pullRequests: [], rateLimited: false })
    : await loadControlUiSessionBranchPullRequests(params, deps).catch(() => ({
        pullRequests: [],
        rateLimited: false,
        status: "unavailable" as const,
      }));
  recordSessionPrDiagnostic("branch-returned", deps.read.target);
  if (!deps.read.target.taskReceiptsOnly) {
    deps.read.onBranchRead?.(branch);
  }
  recordSessionPrDiagnostic("receipts-started", deps.read.target);
  const task = await readTaskPullRequestReceipts(
    {
      ...deps.read.target.taskReceipts,
      ...(branch.pullRequests.length
        ? { branchUrls: [...new Set(branch.pullRequests.map((pr) => pr.url))] }
        : {}),
    },
    deps.read.assertCurrent,
    deps.cacheSignal,
  );
  recordSessionPrDiagnostic("receipts-returned", deps.read.target, {
    count: task.taskPullRequests.length,
  });
  if (deps.read.target.taskReceiptsOnly) {
    recordSessionPrDiagnostic("load-returned", deps.read.target);
    return {
      ...branch,
      taskPullRequests: withCachedPullRequestStates(task.taskPullRequests, deps.read),
      taskPullRequestCount: task.taskPullRequestCount,
      ...(deps.read.branchSnapshot ? { pullRequestCount: task.pullRequestCount } : {}),
      branchRead: false,
    };
  }
  const taskPullRequests = [];
  let taskMetadataUnavailable = false;
  for (const known of task.taskPullRequests) {
    const url = new URL(known.url);
    if (url.hostname !== "github.com" && url.hostname !== deps.read.target.githubHost) {
      taskPullRequests.push(known);
      continue;
    }
    let pullRequest: ControlUiSessionPullRequest | undefined;
    try {
      const read = prepareSessionPullRequestGitHubRead(url.hostname, deps.read.assertCurrent, {
        signal: deps.cacheSignal,
      });
      recordSessionPrDiagnostic("metadata-started", deps.read.target, {
        count: taskPullRequests.length,
      });
      pullRequest = await readSessionPullRequestMetadata(
        known,
        read,
        async (transport) => {
          const details = await transport.request(
            sessionPullRequestRepositoryApiUrl({ ...known, apiBaseUrl: transport.apiBaseUrl }) +
              "/pulls/" +
              known.number,
          );
          const item = parsePullListItem(details);
          if (
            !item ||
            item.number !== known.number ||
            item.owner.toLowerCase() !== known.owner.toLowerCase() ||
            item.repo.toLowerCase() !== known.repo.toLowerCase() ||
            new URL(item.url).hostname !== url.hostname
          ) {
            throw new Error("GitHub returned another task pull request");
          }
          return finishPullRequest(item, item.branch ?? known.branch, transport, details);
        },
        {
          refresh: params.refresh,
          signal: deps.cacheSignal,
          retainFailure: () => true,
          onRetainedFailure: () => {
            taskMetadataUnavailable = true;
          },
        },
      );
    } catch {
      taskMetadataUnavailable = true;
      deps.read.assertCurrent();
    }
    recordSessionPrDiagnostic("metadata-returned", deps.read.target, {
      count: taskPullRequests.length,
      current: Boolean(pullRequest),
    });
    taskPullRequests.push({ ...known, ...(pullRequest ? { pullRequest } : {}) });
  }
  deps.read.assertCurrent();
  recordSessionPrDiagnostic("load-returned", deps.read.target);
  return {
    ...branch,
    taskPullRequests,
    taskPullRequestCount: task.taskPullRequestCount,
    pullRequestCount: task.pullRequestCount,
    ...(taskMetadataUnavailable && !branch.rateLimited ? { status: "unavailable" as const } : {}),
  };
}

async function loadControlUiSessionBranchPullRequests(
  params: ControlUiSessionPullRequestsParams,
  deps: LoadSessionPullRequestDeps,
): Promise<ControlUiSessionPullRequests> {
  const { target, assertCurrent, projection } = deps.read;
  try {
    assertCurrent();
    const request = { ...params, ...target.params };
    const ownProfileId = target.ownGitHubProfileId;
    const binding = target.githubPullRequest;
    if (binding && projection !== "publication") {
      try {
        if (!binding.preparedHeadCommit || binding.host !== target.githubHost) {
          throw new Error("The session pull request is not prepared on the current host");
        }
        let credential:
          | import("./control-ui-session-pr-request.js").SessionPullRequestReadCredential
          | undefined;
        let preparedDetails: unknown;
        if (ownProfileId) {
          const { readOwnGitHubPullRequest } = await import("./github-publication-inspect.js");
          const inspected = await readOwnGitHubPullRequest({
            pullRequestUrl: binding.url,
            agentId: target.params.agentId,
            reader: captureOwnGitHubPullRequestReader(ownProfileId, () => binding.host),
            assertCurrent,
          });
          inspected.assertCurrent();
          const selected = inspected.result;
          if (
            !inspected.credential ||
            selected.url !== binding.url ||
            selected.host !== binding.host ||
            selected.number !== binding.number ||
            selected.base.repositoryId !== binding.base.repositoryId ||
            (selected.head &&
              (selected.head.repositoryId !== binding.head.repositoryId ||
                selected.head.branch !== binding.head.branch))
          ) {
            throw new Error("The session pull request association changed");
          }
          credential = inspected.credential;
          preparedDetails = inspected.details;
          deps.read.retainReadAuthority?.(inspected.assertIdentityCurrent, credential);
        }
        const read = prepareSessionPullRequestGitHubRead(binding.host, assertCurrent, {
          signal: deps.cacheSignal,
          credential,
        });
        let unavailable = false;
        let rateLimited = false;
        const pullRequest = await loadBoundSessionPullRequest(binding, read, {
          bindingIdentity: JSON.stringify([target.identity, deps.read.sourceIdentity]),
          refresh: request.refresh,
          signal: deps.cacheSignal,
          preparedDetails,
          onRetainedFailure: (error) => {
            unavailable = true;
            rateLimited =
              error instanceof gitHubPublicApi.ControlUiGitHubError && error.statusCode === 429;
          },
        });
        assertCurrent();
        return {
          pullRequests: [pullRequest],
          repository: { owner: pullRequest.owner, repo: pullRequest.repo },
          rateLimited,
          ...(unavailable && !rateLimited ? { status: "unavailable" as const } : {}),
        };
      } catch (error) {
        assertCurrent();
        const rateLimited =
          error instanceof gitHubPublicApi.ControlUiGitHubError && error.statusCode === 429;
        return rateLimited
          ? { pullRequests: [], rateLimited: true, status: "rate-limited" }
          : { pullRequests: [], discardPrevious: true, rateLimited: false, status: "unavailable" };
      }
    }
    const source = target.source;
    const managed = target.readManaged
      ? await target.readManaged(assertCurrent, deps.read.retainReadAuthority)
      : undefined;
    const assertCheckout = managed?.assertCurrent ?? assertCurrent;
    recordSessionPrDiagnostic("context-started", target);
    const context =
      typeof source === "string"
        ? await runGitReadOperation(
            {
              type: "checkout.context",
              input: {
                root: source,
                workspaceRoot: managed?.workspaceRoot ?? target.workspaceRoot,
                githubHost: target.githubHost,
              },
            },
            { refresh: request.refresh },
          )
        : source;
    recordSessionPrDiagnostic("context-returned", target);
    assertCheckout();
    if (!context) {
      branchCache.release(deps.cacheSignal);
      return { pullRequests: [], rateLimited: false };
    }
    if (!context.branch || context.branch === context.defaultBranch) {
      branchCache.release(deps.cacheSignal);
      return {
        pullRequests: [],
        repository: { owner: context.owner, repo: context.repo },
        rateLimited: false,
      };
    }
    recordSessionPrDiagnostic("branch-cache-started", target);
    const result = await cachedBranchPullRequests(
      context,
      deps,
      request.refresh === true,
      JSON.stringify([target.branchIdentity ?? target.identity, deps.read.sourceIdentity]),
    ).catch(() => null);
    recordSessionPrDiagnostic("branch-cache-returned", target);
    assertCheckout();
    if (!result) {
      return {
        pullRequests: [],
        repository: { owner: context.owner, repo: context.repo },
        rateLimited: false,
        status: "unavailable",
      };
    }
    const {
      publicationCandidates,
      mergedHeads,
      workingBranchHasLivePullRequest,
      enrichment: _enrichment,
      ...snapshot
    } = result;
    recordSessionPrDiagnostic("branch-facts-started", target);
    const branch =
      projection === "publication" || workingBranchHasLivePullRequest
        ? undefined
        : await resolveSessionBranch(
            context,
            mergedHeads,
            request.refresh === true,
            target.refreshIndex === true,
            typeof source === "string" ? source : undefined,
          );
    recordSessionPrDiagnostic("branch-facts-returned", target);
    assertCheckout();
    return {
      ...snapshot,
      pullRequests: projection === "publication" ? publicationCandidates : snapshot.pullRequests,
      ...(branch ? { branch } : {}),
    };
  } catch (error) {
    branchCache.release(deps.cacheSignal);
    throw error;
  }
}

function trackBranchRefresh(
  entry: CacheEntry,
  mode: "normal" | "forced",
  load: () => Promise<BranchPullRequestsSnapshot>,
): Promise<BranchPullRequestsSnapshot> {
  entry.expiresAt = monotonicDeadlineAfter(SUCCESS_CACHE_MS);
  entry.refreshMode = mode;
  const trackedPromise = load().finally(() => {
    if (entry.promise === trackedPromise) {
      entry.refreshMode = null;
    }
  });
  entry.promise = trackedPromise;
  return trackedPromise;
}

async function cachedBranchPullRequests(
  context: GitCheckoutContext,
  deps: LoadSessionPullRequestDeps,
  refresh: boolean,
  sessionIdentity: string,
): Promise<BranchPullRequestsSnapshot> {
  let read: ReturnType<typeof prepareSessionPullRequestGitHubRead>;
  try {
    read = prepareSessionPullRequestGitHubRead(
      context.host ?? "github.com",
      deps.read.assertCurrent,
    );
  } catch (error) {
    branchCache.release(deps.cacheSignal);
    throw error;
  }
  const key = branchCacheKey(context, read, sessionIdentity);
  const entry: CacheEntry = branchCache.get(key, deps.cacheSignal) ?? {
    access: createGitHubReadGroup(),
    expiresAt: 0,
    promise: Promise.resolve({
      pullRequests: [],
      publicationCandidates: [],
      rateLimited: false,
      mergedHeads: [],
      workingBranchHasLivePullRequest: false,
    }),
    refreshMode: null,
  };
  const reusable = entry.expiresAt > monotonicNow() && !entry.access.signal.aborted;
  if (entry.access.signal.aborted) {
    entry.access = createGitHubReadGroup();
  }
  const release = entry.access.add(read.assertCurrent, deps.cacheSignal);
  const transportRead = prepareSessionPullRequestGitHubRead(read.host, entry.access.assertCurrent, {
    signal: entry.access.signal,
  });
  try {
    let promise = entry.promise;
    if (reusable && refresh && entry.refreshMode !== "forced") {
      const pendingSnapshot = entry.promise;
      const pendingRefreshMode = entry.refreshMode;
      const pendingExpiresAt = entry.expiresAt;
      promise = trackBranchRefresh(entry, "forced", async () => {
        const snapshot = await pendingSnapshot;
        transportRead.assertCurrent();
        if (snapshot.rateLimited) {
          if (pendingRefreshMode === null) {
            entry.expiresAt = pendingExpiresAt;
          }
          return snapshot;
        }
        return refreshBranchPullRequests(context, transportRead, entry);
      });
    } else if (!reusable) {
      promise = trackBranchRefresh(entry, refresh ? "forced" : "normal", () =>
        refreshBranchPullRequests(context, transportRead, entry),
      );
    }
    branchCache.set(key, entry, deps.cacheSignal);
    return await racePromiseWithAbortSignal(
      promise.then(async (snapshot) => {
        deps.cacheSignal?.throwIfAborted();
        read.assertCurrent();
        const enrichment = snapshot.enrichment;
        if (deps.read.projection !== "publication" && enrichment) {
          return await (enrichment.pending ??= enrichment.load());
        }
        return snapshot;
      }),
      deps.cacheSignal,
    );
  } finally {
    release();
    read.assertCurrent();
  }
}

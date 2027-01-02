import { pruneMapToMaxSize } from "openclaw/plugin-sdk/collection-runtime";
import type {
  ControlUiLinkReaderDocument,
  ControlUiLinkReaderDetailParams,
} from "openclaw/plugin-sdk/control-ui-link-reader";
import { truncateUtf16Safe } from "openclaw/plugin-sdk/string-coerce-runtime";
import { fetchPullChecks } from "./detail-checks.js";
import {
  ControlUiGitHubError,
  fetchGitHubJsonPage,
  GITHUB_API_ORIGIN,
  githubRestApiPath,
  githubApiCredentialCacheScope,
  isRecord,
  optionalNumber,
  readOptionalGitHubString,
  requiredString,
  withOptionalGitHubAuth,
} from "./github-api.js";
import type { ControlUiGitHubPreviewIdentity } from "./preview-contract.js";
import {
  assertPublicGitHubRepository,
  fetchAvatarDataUrl,
  isPublicGitHubRepository,
  parseControlUiGitHubPreviewResponse,
} from "./preview.js";
import {
  SessionGitHubAccessError,
  assertSessionGitHubTarget,
  readSessionGitHubRepository,
  rejectSessionGitHubRedirect,
  type SessionGitHubReadIdentity,
} from "./session-reader.js";
import {
  githubTargetUrl,
  parseGitHubTarget,
  type GitHubTarget,
  type GitHubReadTarget,
  type GitHubJobTarget,
} from "./targets.js";
import { githubPreviewView, githubChangeMetadata } from "./view-model.js";
type GitHubComment = NonNullable<ControlUiLinkReaderDocument["comments"]>[number];
type GitHubFile = NonNullable<ControlUiLinkReaderDocument["files"]>[number];
type GitHubDocument = ControlUiLinkReaderDocument & {
  comments: GitHubComment[];
  files: GitHubFile[];
};
type CommentKind = "discussion" | "review" | "commit";
type GitHubDetailSection = NonNullable<ControlUiLinkReaderDetailParams["section"]>;

const DETAIL_JSON_MAX_BYTES = 1024 * 1024;
const BODY_MAX_CHARS = 32 * 1024;
const COMMENT_LIMIT = 20;
const COMMENT_MAX_CHARS = 4 * 1024;
const FILE_LIMIT = 30;
const PATCH_MAX_CHARS = 16 * 1024;
const PATCH_TOTAL_MAX_CHARS = 96 * 1024;
const AVATAR_BUDGET_MS = 500;
const SUCCESS_CACHE_MS = 5 * 60_000;
const PARTIAL_CACHE_MS = 30_000;
const CACHE_LIMIT = 32;
type OverviewSource = {
  itemPage: Awaited<ReturnType<ReadDetailPage>>;
  repositoryId?: number;
  repositoryUrls: string[];
};
type CachedDocument = {
  document: ControlUiLinkReaderDocument;
  itemPage?: Awaited<ReturnType<ReadDetailPage>>;
  repositoryId?: number;
  repositoryUrls: string[];
};
const detailCache = new Map<
  string,
  {
    expiresAt: number;
    settled: boolean;
    fetchImpl: typeof fetch;
    itemReady?: Promise<OverviewSource>;
    promise: Promise<CachedDocument>;
  }
>();

type ReadDetailPage = Parameters<typeof fetchPullChecks>[3];

class GitHubDetailAccessError extends ControlUiGitHubError {
  constructor() {
    super(404, "GitHub repository is not public or has changed");
  }
}

function redirectedRepositoryUrl(url: URL, suffix: string): string {
  const match = /^(\/repos\/[^/]+\/[^/]+|\/repositories\/\d+)(\/.*)?$/u.exec(
    githubRestApiPath(url, GITHUB_API_ORIGIN),
  );
  if (!match || (match[2] ?? "") !== suffix) {
    throw new GitHubDetailAccessError();
  }
  return GITHUB_API_ORIGIN + match[1];
}

async function readPublicRepository(
  url: string,
  fetchImpl: typeof fetch,
  identity: ControlUiGitHubPreviewIdentity | undefined,
  expectedId?: number,
): Promise<number> {
  const { value: repository } = await fetchGitHubJsonPage(url, fetchImpl, identity?.token, {
    beforeRedirect: async (redirect) => {
      redirectedRepositoryUrl(redirect, "");
    },
    identity,
    apiBaseUrl: GITHUB_API_ORIGIN,
  });
  const id = isRecord(repository) ? optionalNumber(repository, "id") : undefined;
  if (
    !isPublicGitHubRepository(repository) ||
    id === undefined ||
    !Number.isSafeInteger(id) ||
    id <= 0 ||
    (expectedId !== undefined && id !== expectedId)
  ) {
    throw new GitHubDetailAccessError();
  }
  return id;
}

function markdownBody(value: unknown, maxChars: number): { body: string; bodyTruncated: boolean } {
  const body = typeof value === "string" ? value : "";
  return { body: truncateUtf16Safe(body, maxChars), bodyTruncated: body.length > maxChars };
}

function requiredCount(value: Record<string, unknown>, key: string): number {
  const count = optionalNumber(value, key);
  if (count === undefined || !Number.isSafeInteger(count) || count < 0) {
    throw new ControlUiGitHubError(502, `GitHub response omitted ${key}`);
  }
  return count;
}

function commentPosition(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function commentUrl(comment: Record<string, unknown>, host: string): string {
  const url = new URL(requiredString(comment, "html_url"));
  if (url.origin !== `https://${host}` || url.username || url.password) {
    throw new ControlUiGitHubError(502, "GitHub comment returned an unsafe permalink");
  }
  return url.href;
}

function parseComments(value: unknown, kind: CommentKind, host: string): GitHubComment[] {
  if (!Array.isArray(value)) {
    throw new ControlUiGitHubError(502, "GitHub comments were not an array");
  }
  return value.slice(0, COMMENT_LIMIT).map((comment: unknown) => {
    if (!isRecord(comment)) {
      throw new ControlUiGitHubError(502, "GitHub comment was not an object");
    }
    const user = isRecord(comment.user) ? comment.user : {};
    const { body, bodyTruncated } = markdownBody(comment.body, COMMENT_MAX_CHARS);
    const diffHunk =
      kind === "review" ? markdownBody(comment.diff_hunk, COMMENT_MAX_CHARS) : undefined;
    const id = requiredCount(comment, "id");
    const url = commentUrl(comment, host);
    const path = kind !== "discussion" ? readOptionalGitHubString(comment, "path") : undefined;
    const line = commentPosition(comment.line) ?? commentPosition(comment.original_line);
    const start =
      commentPosition(comment.start_line) ?? commentPosition(comment.original_start_line);
    const lineLabel =
      line === undefined
        ? undefined
        : (start !== undefined && start !== line ? start + "–" : "") + line;
    const replyId = kind === "review" ? commentPosition(comment.in_reply_to_id) : undefined;
    const locationLabels = [
      comment.side === "LEFT"
        ? "Before change"
        : comment.side === "RIGHT"
          ? "After change"
          : undefined,
      comment.line == null && commentPosition(comment.original_line) ? "Outdated" : undefined,
    ].filter(Boolean);
    const parsed: GitHubComment = {
      id:
        new URL(url).hash.slice(1) ||
        (kind === "review"
          ? "discussion_r"
          : kind === "commit"
            ? "commitcomment-"
            : "issuecomment-") + id,
      url,
      author: readOptionalGitHubString(user, "login") ?? "ghost",
      createdAt: requiredString(comment, "created_at"),
      body,
      bodyTruncated,
      label: kind === "review" ? "Review comment" : undefined,
      context:
        kind !== "discussion"
          ? {
              path,
              lineLabel,
              label: locationLabels.join(" · ") || undefined,
              diff: diffHunk?.body,
              diffTruncated:
                kind === "review"
                  ? typeof comment.diff_hunk !== "string" || diffHunk?.bodyTruncated
                  : undefined,
              replyUrl:
                replyId === undefined ? undefined : new URL("#discussion_r" + replyId, url).href,
              replyLabel: replyId === undefined ? undefined : "In reply to #" + replyId,
            }
          : undefined,
    };
    return parsed;
  });
}

async function fetchComments(
  url: string,
  kind: CommentKind,
  total: number,
  readPage: ReadDetailPage,
  host: string,
): Promise<{
  comments: GitHubComment[];
  commentsTotal: number;
  commentsTruncated: boolean;
}> {
  if (total === 0) {
    return { comments: [], commentsTotal: 0, commentsTruncated: false };
  }
  try {
    const sort = kind === "review" ? "&sort=created&direction=asc" : "";
    const page = await readPage(url + "?per_page=" + COMMENT_LIMIT + sort);
    const comments = parseComments(page.value, kind, host);
    return {
      comments,
      commentsTotal: total,
      commentsTruncated:
        page.hasNextPage ||
        total > comments.length ||
        (Array.isArray(page.value) && page.value.length > COMMENT_LIMIT),
    };
  } catch (error) {
    if (error instanceof GitHubDetailAccessError || error instanceof SessionGitHubAccessError) {
      throw error;
    }
    return { comments: [], commentsTotal: total, commentsTruncated: true };
  }
}

function parseFiles(value: unknown): GitHubFile[] {
  if (!Array.isArray(value)) {
    throw new ControlUiGitHubError(502, "GitHub files were not an array");
  }
  let remainingPatchChars = PATCH_TOTAL_MAX_CHARS;
  return value.slice(0, FILE_LIMIT).map((file: unknown) => {
    if (!isRecord(file)) {
      throw new ControlUiGitHubError(502, "GitHub file was not an object");
    }
    const rawPatch = typeof file.patch === "string" ? file.patch : undefined;
    const patch =
      rawPatch === undefined
        ? undefined
        : truncateUtf16Safe(rawPatch, Math.min(PATCH_MAX_CHARS, remainingPatchChars));
    remainingPatchChars -= patch?.length ?? 0;
    return {
      path: requiredString(file, "filename"),
      previousPath: readOptionalGitHubString(file, "previous_filename"),
      status: requiredString(file, "status"),
      additions: requiredCount(file, "additions"),
      deletions: requiredCount(file, "deletions"),
      patch,
      patchTruncated: rawPatch === undefined || patch?.length !== rawPatch.length,
    };
  });
}

function isAttestedPublicPullBaseRepo(
  value: Record<string, unknown>,
  repositoryUrl: string,
  repositoryId: number,
): boolean | undefined {
  const base = isRecord(value.base) ? value.base : undefined;
  const repo = base && isRecord(base.repo) ? base.repo : undefined;
  if (!repo) {
    return undefined;
  }
  const id = optionalNumber(repo, "id");
  const url = readOptionalGitHubString(repo, "url");
  return (
    isPublicGitHubRepository(repo) &&
    id === repositoryId &&
    url !== undefined &&
    url.toLowerCase() === repositoryUrl.toLowerCase()
  );
}

async function awaitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) {
    return promise;
  }
  signal.throwIfAborted();
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        onAbort = () =>
          reject(
            signal.reason instanceof Error
              ? signal.reason
              : new DOMException("Aborted", "AbortError"),
          );
        signal.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
  } finally {
    if (onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
  }
}

async function loadGitHubDetailWithIdentity(
  target: GitHubTarget,
  identity?: ControlUiGitHubPreviewIdentity,
  fetchImpl: typeof fetch = fetch,
  refresh = false,
  session?: SessionGitHubReadIdentity,
  section?: GitHubDetailSection,
): Promise<ControlUiLinkReaderDocument> {
  const apiBaseUrl = session?.apiBaseUrl ?? GITHUB_API_ORIGIN;
  const parsed = parseGitHubTarget(target);
  if (!parsed) {
    throw new ControlUiGitHubError(400, "Invalid GitHub detail target");
  }
  identity?.assertSelected();
  const id = parsed.kind === "commit" ? parsed.sha : parsed.number;
  const sourceKey = `${apiBaseUrl}\0${parsed.kind}:${parsed.owner.toLowerCase()}/${parsed.repo.toLowerCase()}#${id}\0${identity?.cacheScope ?? "anonymous"}\0${githubApiCredentialCacheScope(identity?.token)}\0`;
  const key = sourceKey + (section ?? "complete");
  const assertDelivery = async (result: CachedDocument, skipRepositoryRecheck = false) => {
    if (identity?.token && !session && !skipRepositoryRecheck) {
      for (const url of result.repositoryUrls) {
        await readPublicRepository(url, fetchImpl, identity, result.repositoryId);
      }
    }
    await identity?.revalidate();
    identity?.assertSelected();
  };
  const cached = detailCache.get(key);
  if (!refresh && cached && cached.expiresAt > performance.now()) {
    if (cached.settled || !identity) {
      detailCache.delete(key);
      detailCache.set(key, cached);
      const result = await cached.promise;
      await assertDelivery(result);
      return result.document;
    }
    if (cached.fetchImpl === fetchImpl) {
      await identity.revalidate();
      identity.assertSelected();
      try {
        const result = await awaitWithSignal(cached.promise, identity.signal);
        await assertDelivery(result, true);
        return result.document;
      } catch (error) {
        if (error instanceof ControlUiGitHubError) {
          throw error;
        }
        identity.signal?.throwIfAborted();
        identity.assertSelected();
      }
    }
  }
  if (refresh || section === "overview") {
    for (const cachedKey of detailCache.keys()) {
      if (cachedKey.startsWith(sourceKey)) {
        detailCache.delete(cachedKey);
      }
    }
  }
  detailCache.delete(key);
  const overview =
    parsed.kind !== "issue" && section && section !== "overview" && section !== "files" && !refresh
      ? detailCache.get(sourceKey + "overview")
      : undefined;
  let resolveItemReady: ((source: OverviewSource) => void) | undefined;
  let rejectItemReady: ((error: unknown) => void) | undefined;
  let itemReadySettled = false;
  const itemReady =
    section === "overview" && parsed.kind !== "issue"
      ? new Promise<OverviewSource>((resolve, reject) => {
          resolveItemReady = (ready) => {
            if (!itemReadySettled) {
              itemReadySettled = true;
              resolve(ready);
            }
          };
          rejectItemReady = (error) => {
            if (!itemReadySettled) {
              itemReadySettled = true;
              reject(error instanceof Error ? error : new Error(String(error)));
            }
          };
        })
      : undefined;
  itemReady?.catch(() => {});
  const load = async (): Promise<CachedDocument> => {
    let source: OverviewSource | undefined;
    let joinedInFlightOverview = false;
    if (overview && overview.expiresAt > performance.now()) {
      if (overview.settled) {
        const cachedOverview = await overview.promise;
        if (cachedOverview.itemPage) {
          source = {
            itemPage: cachedOverview.itemPage,
            repositoryId: cachedOverview.repositoryId,
            repositoryUrls: cachedOverview.repositoryUrls,
          };
        }
      } else if (!session && overview.itemReady && overview.fetchImpl === fetchImpl) {
        await identity?.revalidate();
        identity?.assertSelected();
        try {
          source = await awaitWithSignal(overview.itemReady, identity?.signal);
          joinedInFlightOverview = true;
        } catch (error) {
          if (error instanceof ControlUiGitHubError) {
            throw error;
          }
          identity?.signal?.throwIfAborted();
          identity?.assertSelected();
        }
      }
    }
    const repositoryUrl = `${apiBaseUrl}/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}`;
    const repositoryUrls = new Set([repositoryUrl, ...(source?.repositoryUrls ?? [])]);
    const repositoryId = joinedInFlightOverview
      ? source?.repositoryId
      : session
        ? await readSessionGitHubRepository(session, fetchImpl)
        : identity?.token
          ? await readPublicRepository(repositoryUrl, fetchImpl, identity, source?.repositoryId)
          : undefined;
    if (!joinedInFlightOverview && !identity?.token) {
      await assertPublicGitHubRepository(repositoryUrl, fetchImpl, undefined, identity);
    }
    const readPage: ReadDetailPage = async (url) => {
      const suffix = new URL(url).pathname.slice(new URL(repositoryUrl).pathname.length);
      const page = await fetchGitHubJsonPage(url, fetchImpl, identity?.token, {
        beforeRedirect: session
          ? rejectSessionGitHubRedirect
          : identity?.token
            ? async (redirect) => {
                const redirected = redirectedRepositoryUrl(redirect, suffix);
                await readPublicRepository(redirected, fetchImpl, identity, repositoryId);
                repositoryUrls.add(redirected);
              }
            : undefined,
        identity,
        apiBaseUrl,
        maxBytes: DETAIL_JSON_MAX_BYTES,
      });
      return {
        hasNextPage: /;\s*rel="next"/u.test(page.link ?? ""),
        value: page.value,
      };
    };
    const collection =
      parsed.kind === "commit" ? "commits" : parsed.kind === "pull" ? "pulls" : "issues";
    const itemUrl = repositoryUrl + "/" + collection + "/" + id;
    const itemPage =
      source?.itemPage ??
      (await readPage(parsed.kind === "commit" ? itemUrl + "?per_page=" + FILE_LIMIT : itemUrl));
    const host = session?.host ?? "github.com";
    const baseRepoAttested =
      parsed.kind === "pull" &&
      section === "overview" &&
      !session &&
      identity?.token &&
      repositoryId !== undefined &&
      repositoryUrls.size === 1 &&
      isRecord(itemPage.value)
        ? isAttestedPublicPullBaseRepo(itemPage.value, repositoryUrl, repositoryId)
        : undefined;
    if (baseRepoAttested === false) {
      throw new GitHubDetailAccessError();
    }
    resolveItemReady?.({
      itemPage,
      repositoryId,
      repositoryUrls: [...repositoryUrls],
    });
    let pendingAvatar: Promise<string | undefined> | undefined;
    const fetchDetail = async (): Promise<ControlUiLinkReaderDocument> => {
      if (!isRecord(itemPage.value)) {
        throw new ControlUiGitHubError(502, "GitHub response was not an object");
      }
      const value = itemPage.value;
      const url = githubTargetUrl(parsed, host);
      const includeBody = section === undefined || section === "overview";
      const includeDiscussion = section === undefined || section === "discussion";
      const includeFiles = section === undefined || section === "files";
      const includeChecks = section === undefined || section === "checks";
      const deferredSections: ControlUiLinkReaderDocument["deferredSections"] =
        parsed.kind === "pull"
          ? ["checks", "files", "discussion"]
          : parsed.kind === "commit"
            ? ["files", "discussion"]
            : ["discussion"];
      if (parsed.kind === "commit") {
        const commit = isRecord(value.commit) ? value.commit : {};
        const author = isRecord(value.author) ? value.author : {};
        const commitAuthor = isRecord(commit.author) ? commit.author : {};
        const stats = isRecord(value.stats) ? value.stats : {};
        const content = includeBody
          ? markdownBody(commit.message, BODY_MAX_CHARS)
          : { body: "", bodyTruncated: false };
        const title = markdownBody(commit.message, BODY_MAX_CHARS).body.split("\n", 1)[0] ?? "";
        const discussion = includeDiscussion
          ? await fetchComments(
              itemUrl + "/comments",
              "commit",
              requiredCount(commit, "comment_count"),
              readPage,
              host,
            )
          : undefined;
        const files = !includeFiles || value.files === undefined ? [] : parseFiles(value.files);
        const filesTruncated =
          value.files === undefined ||
          itemPage.hasNextPage ||
          (Array.isArray(value.files) && value.files.length > FILE_LIMIT);
        return {
          url,
          revision: requiredString(value, "sha"),
          ...(section === "overview" ? { deferredSections } : {}),
          subtitle:
            parsed.owner + "/" + parsed.repo + " · " + requiredString(value, "sha").slice(0, 12),
          badge: { label: "Commit", tone: "neutral" },
          title,
          author:
            readOptionalGitHubString(author, "login") ??
            readOptionalGitHubString(commitAuthor, "name") ??
            "ghost",
          createdAt: readOptionalGitHubString(commitAuthor, "date"),
          metadata: githubChangeMetadata(
            optionalNumber(stats, "additions"),
            optionalNumber(stats, "deletions"),
          ),
          ...content,
          ...discussion,
          ...(includeFiles ? { files, filesTruncated } : {}),
          partial:
            content.bodyTruncated ||
            discussion?.commentsTruncated === true ||
            (includeFiles && filesTruncated) ||
            discussion?.comments.some((comment) => comment.bodyTruncated) === true ||
            files.some((file) => file.patchTruncated),
        };
      }

      const { preview, avatarUrl } = parseControlUiGitHubPreviewResponse(parsed, value);
      const avatar =
        section === undefined || section === "overview"
          ? fetchAvatarDataUrl(avatarUrl, fetchImpl, AbortSignal.timeout(AVATAR_BUDGET_MS))
          : undefined;
      if (section === "overview") {
        pendingAvatar = avatar;
      }
      const content = includeBody
        ? markdownBody(value.body, BODY_MAX_CHARS)
        : { body: "", bodyTruncated: false };
      const discussionCount = includeDiscussion ? requiredCount(value, "comments") : 0;
      const reviewCount =
        includeDiscussion && parsed.kind === "pull" ? requiredCount(value, "review_comments") : 0;
      const filesTotal = parsed.kind === "pull" ? requiredCount(value, "changed_files") : 0;
      const head = isRecord(value.head) ? value.head : {};
      const base = isRecord(value.base) ? value.base : {};
      const readFiles = async () => {
        try {
          const page = await readPage(`${itemUrl}/files?per_page=${FILE_LIMIT}`);
          const files = parseFiles(page.value);
          return { files, filesTruncated: page.hasNextPage || filesTotal > files.length };
        } catch (error) {
          if (
            error instanceof GitHubDetailAccessError ||
            error instanceof SessionGitHubAccessError
          ) {
            throw error;
          }
          return { files: [], filesTruncated: true };
        }
      };
      const [[discussion, review], { files, filesTruncated }, checks] = await Promise.all([
        includeDiscussion
          ? Promise.all([
              fetchComments(
                repositoryUrl + "/issues/" + parsed.number + "/comments",
                "discussion",
                discussionCount,
                readPage,
                host,
              ),
              parsed.kind === "pull"
                ? fetchComments(itemUrl + "/comments", "review", reviewCount, readPage, host)
                : undefined,
            ])
          : [],
        includeFiles && filesTotal > 0 ? readFiles() : { files: [], filesTruncated: false },
        parsed.kind === "pull" && includeChecks
          ? fetchPullChecks(repositoryUrl, head.sha, url + "/checks", readPage)
          : undefined,
      ]);
      const comments = (discussion?.comments ?? [])
        .concat(review?.comments ?? [])
        .toSorted(
          (left, right) =>
            (left.createdAt ?? "").localeCompare(right.createdAt ?? "") ||
            left.id.localeCompare(right.id, "en", { numeric: true }),
        );
      const commentsTotal = (discussion?.commentsTotal ?? 0) + (review?.commentsTotal ?? 0);
      const commentsTruncated =
        discussion?.commentsTruncated === true || review?.commentsTruncated === true;
      const avatarDataUrl = section === "overview" ? undefined : await avatar;
      const view = githubPreviewView(avatarDataUrl ? { ...preview, avatarDataUrl } : preview, host);
      const metadata = githubChangeMetadata(preview.additions, preview.deletions);
      const headRef = readOptionalGitHubString(head, "ref")?.slice(0, 256);
      const baseRef = readOptionalGitHubString(base, "ref")?.slice(0, 256);
      return {
        ...view,
        metadata:
          parsed.kind === "pull" && headRef && baseRef
            ? [...metadata, { label: "Branch", value: headRef + " → " + baseRef }]
            : metadata,
        url,
        revision:
          parsed.kind === "pull" ? readOptionalGitHubString(head, "sha") : preview.updatedAt,
        ...(section === "overview" ? { deferredSections } : {}),
        ...content,
        ...(checks ? { checks } : {}),
        ...(includeDiscussion
          ? { comments, commentsTotal, commentsTruncated }
          : {
              commentsTotal:
                requiredCount(value, "comments") +
                (parsed.kind === "pull" ? requiredCount(value, "review_comments") : 0),
            }),
        ...(includeFiles
          ? { files, filesTotal, filesTruncated }
          : parsed.kind === "pull"
            ? { filesTotal }
            : {}),
        partial:
          content.bodyTruncated ||
          commentsTruncated ||
          filesTruncated ||
          checks?.truncated === true ||
          checks?.state === "unavailable" ||
          comments.some((comment) => comment.bodyTruncated || comment.context?.diffTruncated) ||
          files.some((file) => file.patchTruncated),
      };
    };
    const document = await fetchDetail();
    if (section === "files" && parsed.kind === "pull") {
      const current = (await readPage(itemUrl)).value;
      if (
        !isRecord(current) ||
        !isRecord(current.head) ||
        !document.revision ||
        current.head.sha !== document.revision
      ) {
        throw new ControlUiGitHubError(409, "GitHub pull request changed; refresh the reader");
      }
    }
    const result: CachedDocument = {
      document,
      repositoryId,
      repositoryUrls: [...repositoryUrls],
      ...(section === "overview" && parsed.kind !== "issue" ? { itemPage } : {}),
    };
    const skipRepositoryRecheck = baseRepoAttested === true;
    if (pendingAvatar) {
      const [avatarDataUrl] = await Promise.all([
        pendingAvatar,
        assertDelivery(result, skipRepositoryRecheck),
      ]);
      if (avatarDataUrl) {
        result.document = { ...result.document, imageUrl: avatarDataUrl };
      }
    } else {
      await assertDelivery(result, skipRepositoryRecheck);
    }
    return result;
  };
  const entry = {
    expiresAt: performance.now() + SUCCESS_CACHE_MS,
    settled: false,
    fetchImpl,
    itemReady,
    promise: load()
      .then((result) => {
        entry.settled = true;
        if (parsed.kind === "pull" || result.document.partial) {
          entry.expiresAt = performance.now() + PARTIAL_CACHE_MS;
        }
        return result;
      })
      .catch((error: unknown) => {
        rejectItemReady?.(error);
        if (error instanceof ControlUiGitHubError && error.statusCode !== 409) {
          entry.settled = true;
          entry.expiresAt = performance.now() + PARTIAL_CACHE_MS;
        } else if (detailCache.get(key) === entry) {
          detailCache.delete(key);
        }
        throw error;
      }),
  };
  detailCache.set(key, entry);
  pruneMapToMaxSize(detailCache, CACHE_LIMIT);
  const result = await entry.promise;
  identity?.assertSelected();
  return result.document;
}

export function loadGitHubDetail(
  target: GitHubTarget,
  identity?: ControlUiGitHubPreviewIdentity,
  fetchImpl?: typeof fetch,
  refresh?: boolean,
): Promise<GitHubDocument>;
export function loadGitHubDetail(
  target: GitHubJobTarget,
  identity?: ControlUiGitHubPreviewIdentity,
  fetchImpl?: typeof fetch,
  refresh?: boolean,
): Promise<ControlUiLinkReaderDocument>;
export function loadGitHubDetail(
  target: GitHubReadTarget,
  identity: ControlUiGitHubPreviewIdentity | undefined,
  fetchImpl: typeof fetch | undefined,
  refresh: boolean | undefined,
  section: GitHubDetailSection | undefined,
): Promise<ControlUiLinkReaderDocument>;
export function loadGitHubDetail(
  target: GitHubReadTarget,
  identity?: ControlUiGitHubPreviewIdentity,
  fetchImpl: typeof fetch = fetch,
  refresh = false,
  section?: GitHubDetailSection,
): Promise<ControlUiLinkReaderDocument> {
  if (target.kind === "job") {
    const load = async (selected: ControlUiGitHubPreviewIdentity | undefined) => {
      const { loadGitHubJobLog } = await import("./job-logs.js");
      return loadGitHubJobLog(target, selected, fetchImpl, async (expectedId) =>
        readPublicRepository(
          `${GITHUB_API_ORIGIN}/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repo)}`,
          fetchImpl,
          selected,
          expectedId,
        ),
      );
    };
    return identity?.optionalAuth
      ? withOptionalGitHubAuth(identity.token, (token) => load({ ...identity, token }))
      : load(identity);
  }
  return identity?.optionalAuth
    ? withOptionalGitHubAuth(identity.token, (token) =>
        loadGitHubDetailWithIdentity(
          target,
          { ...identity, token },
          fetchImpl,
          refresh,
          undefined,
          section,
        ),
      )
    : loadGitHubDetailWithIdentity(target, identity, fetchImpl, refresh, undefined, section);
}

export function loadSessionGitHubDetail(
  target: GitHubTarget,
  identity: SessionGitHubReadIdentity,
  fetchImpl?: typeof fetch,
  refresh?: boolean,
): Promise<GitHubDocument>;
export function loadSessionGitHubDetail(
  target: GitHubTarget,
  identity: SessionGitHubReadIdentity,
  fetchImpl: typeof fetch | undefined,
  refresh: boolean | undefined,
  section: GitHubDetailSection | undefined,
): Promise<ControlUiLinkReaderDocument>;
export function loadSessionGitHubDetail(
  target: GitHubTarget,
  identity: SessionGitHubReadIdentity,
  fetchImpl: typeof fetch = fetch,
  refresh = false,
  section?: GitHubDetailSection,
): Promise<ControlUiLinkReaderDocument> {
  assertSessionGitHubTarget(target, identity);
  return loadGitHubDetailWithIdentity(target, identity, fetchImpl, refresh, identity, section);
}

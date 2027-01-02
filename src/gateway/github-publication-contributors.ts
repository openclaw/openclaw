import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { z } from "zod";
import {
  GitHubPublicationReadUnavailableError,
  type createGitHubPublicationJsonReader,
} from "./github-publication-json-read.js";

const pageInfo = z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() });
const contributor = z.object({
  user: z.object({ databaseId: z.number().int().positive().nullable() }).nullable(),
});
const authors = z.object({ nodes: z.array(contributor), pageInfo });
const commitSchema = z.object({ id: z.string(), authors, committer: contributor.nullable() });
const pullRequestResponse = z.object({
  errors: z.never().optional(),
  data: z.object({
    repository: z.object({
      pullRequest: z.object({
        headRefOid: z.string(),
        commits: z.object({ nodes: z.array(z.object({ commit: commitSchema })), pageInfo }),
      }),
    }),
  }),
});
const authorsResponse = z.object({
  errors: z.never().optional(),
  data: z.object({ node: z.object({ authors }) }),
});
const authorsSelection = `authors(first: 100, after: $authorCursor) {
  nodes { user { databaseId } }
  pageInfo { hasNextPage endCursor }
}`;

export type GitHubPullRequestContributorMatches = {
  verifiedAccountIds: number[];
  unverifiedAccountIds: number[];
};

export async function findGitHubPullRequestContributor(params: {
  read: ReturnType<typeof createGitHubPublicationJsonReader>;
  repository: string;
  number: number;
  headCommit: string;
  accountIds: readonly number[];
  unverifiedAccountIds?: readonly number[];
  acceptVerified?: (accountId: number) => Promise<boolean> | boolean;
  unavailable?: () => Error;
}): Promise<GitHubPullRequestContributorMatches | undefined> {
  const [owner, name] = params.repository.split("/");
  const unverifiedIds = params.unverifiedAccountIds ?? [];
  const unavailableError = () => {
    const cause =
      params.unavailable?.() ?? new Error("GitHub pull request contributors are unavailable.");
    return new GitHubPublicationReadUnavailableError(cause.message, {
      cause,
      malformed: false,
    });
  };
  const readGraphql = async (query: string, variables: Record<string, unknown>) => {
    const response = await params.read("graphql", { query, variables, requireResponse: true });
    if (response === undefined) {
      return undefined;
    }
    if (isRecord(response) && "errors" in response && response.errors !== undefined) {
      throw unavailableError();
    }
    return response;
  };
  const verifiedTargets = new Set(params.accountIds);
  const unverifiedTargets = new Set(unverifiedIds.filter((id) => !verifiedTargets.has(id)));
  const verifiedAccountIds: number[] = [];
  const matchedUnverifiedIds: number[] = [];
  const allTargetsMatched = () =>
    (verifiedTargets.size > 0 || unverifiedTargets.size > 0) &&
    verifiedAccountIds.length >= verifiedTargets.size &&
    matchedUnverifiedIds.length >= unverifiedTargets.size;
  const matchContributor = async (value: z.infer<typeof contributor> | null): Promise<boolean> => {
    const id = value?.user?.databaseId;
    if (typeof id !== "number") {
      return false;
    }
    if (verifiedTargets.has(id)) {
      if (!verifiedAccountIds.includes(id)) {
        verifiedAccountIds.push(id);
        if ((await params.acceptVerified?.(id)) ?? true) {
          return true;
        }
      }
    } else if (unverifiedTargets.has(id) && !matchedUnverifiedIds.includes(id)) {
      matchedUnverifiedIds.push(id);
    }
    return false;
  };
  let after: string | null = null;
  let incompleteError: GitHubPublicationReadUnavailableError | undefined;
  do {
    const response = await readGraphql(
      `query($owner: String!, $name: String!, $number: Int!, $after: String, $authorCursor: String) {
        repository(owner: $owner, name: $name) {
          pullRequest(number: $number) {
            headRefOid
            commits(first: 100, after: $after) {
              nodes { commit { id ${authorsSelection} committer { user { databaseId } } } }
              pageInfo { hasNextPage endCursor }
            }
          }
        }
      }`,
      { owner, name, number: params.number, after, authorCursor: null },
    );
    if (
      response === undefined ||
      (isRecord(response) &&
        isRecord(response.data) &&
        (response.data.repository === null ||
          (isRecord(response.data.repository) && response.data.repository.pullRequest === null)))
    ) {
      if (after !== null) {
        incompleteError ??= unavailableError();
        break;
      }
      return undefined;
    }
    const parsed = pullRequestResponse.safeParse(response);
    if (!parsed.success) {
      throw unavailableError();
    }
    const pr = parsed.data.data.repository.pullRequest;
    if (pr.headRefOid !== params.headCommit) {
      return undefined;
    }
    for (const { commit } of pr.commits.nodes) {
      if (await matchContributor(commit.committer)) {
        return { verifiedAccountIds, unverifiedAccountIds: matchedUnverifiedIds };
      }
      if (allTargetsMatched()) {
        return { verifiedAccountIds, unverifiedAccountIds: matchedUnverifiedIds };
      }
      let page = commit.authors;
      let authorCursor: string | null = null;
      for (;;) {
        for (const author of page.nodes) {
          if (await matchContributor(author)) {
            return { verifiedAccountIds, unverifiedAccountIds: matchedUnverifiedIds };
          }
          if (allTargetsMatched()) {
            return { verifiedAccountIds, unverifiedAccountIds: matchedUnverifiedIds };
          }
        }
        const next = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
        if (!next || next === authorCursor) {
          break;
        }
        authorCursor = next;
        let moreResponse: unknown;
        try {
          moreResponse = await readGraphql(
            `query($id: ID!, $authorCursor: String) {
              node(id: $id) { ... on Commit { ${authorsSelection} } }
            }`,
            { id: commit.id, authorCursor },
          );
        } catch (error) {
          if (error instanceof GitHubPublicationReadUnavailableError && !error.malformed) {
            incompleteError ??= error;
            break;
          }
          throw error;
        }
        if (
          moreResponse === undefined ||
          (isRecord(moreResponse) && isRecord(moreResponse.data) && moreResponse.data.node === null)
        ) {
          incompleteError ??= unavailableError();
          break;
        }
        const more = authorsResponse.safeParse(moreResponse);
        if (!more.success) {
          incompleteError ??= unavailableError();
          break;
        }
        page = more.data.data.node.authors;
      }
    }
    const next = pr.commits.pageInfo.hasNextPage ? pr.commits.pageInfo.endCursor : null;
    if (!next || next === after) {
      break;
    }
    after = next;
  } while (after);
  if (incompleteError) {
    throw incompleteError;
  }
  return verifiedAccountIds.length > 0 || matchedUnverifiedIds.length > 0
    ? { verifiedAccountIds, unverifiedAccountIds: matchedUnverifiedIds }
    : undefined;
}

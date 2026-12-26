import { z } from "zod";
import type { createGitHubPublicationJsonReader } from "./github-publication-json-read.js";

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

export async function findGitHubPullRequestContributor(params: {
  read: ReturnType<typeof createGitHubPublicationJsonReader>;
  repository: string;
  number: number;
  headCommit: string;
  accountIds: readonly number[];
  unansweredAccountIds?: ReadonlySet<number>;
  onUnavailable?: () => void;
}): Promise<{ accountId: number; selectionCouldChange: boolean } | undefined> {
  const [owner, name] = params.repository.split("/");
  const noteUnavailable = params.onUnavailable;
  const linked = (value: z.infer<typeof contributor> | null) => {
    const id = value?.user?.databaseId;
    return typeof id === "number" && params.accountIds.includes(id) ? id : undefined;
  };
  // The scan picks the first linked credit, so only credits examined before the match could
  // change the selection if their unanswered account turns out to be linked after a retry.
  let selectionCouldChange = false;
  const noteSelectionRisk = (value: z.infer<typeof contributor> | null) => {
    const id = value?.user?.databaseId;
    if (typeof id === "number" && params.unansweredAccountIds?.has(id)) {
      selectionCouldChange = true;
    }
  };
  let after: string | null = null;
  do {
    const answer = await params.read("graphql", {
      query: `query($owner: String!, $name: String!, $number: Int!, $after: String, $authorCursor: String) {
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
      variables: { owner, name, number: params.number, after, authorCursor: null },
      ...(noteUnavailable ? { noteUnavailable } : {}),
    });
    // The reader reports an unanswered transport itself and returns undefined for an answered
    // rejection, so only a defined body that fails schema validation (for example a GraphQL error
    // payload) is this helper's own "no answer" to report.
    if (answer === undefined) {
      return undefined;
    }
    const parsed = pullRequestResponse.safeParse(answer);
    if (!parsed.success) {
      noteUnavailable?.();
      return undefined;
    }
    const pr = parsed.data.data.repository.pullRequest;
    if (pr.headRefOid !== params.headCommit) {
      return undefined;
    }
    for (const { commit } of pr.commits.nodes) {
      noteSelectionRisk(commit.committer);
      const committer = linked(commit.committer);
      if (committer !== undefined) {
        return { accountId: committer, selectionCouldChange };
      }
      let page = commit.authors;
      let authorCursor: string | null = null;
      for (;;) {
        for (const author of page.nodes) {
          noteSelectionRisk(author);
          const id = linked(author);
          if (id !== undefined) {
            return { accountId: id, selectionCouldChange };
          }
        }
        const next = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
        if (!next || next === authorCursor) {
          break;
        }
        authorCursor = next;
        const moreAnswer = await params.read("graphql", {
          query: `query($id: ID!, $authorCursor: String) {
            node(id: $id) { ... on Commit { ${authorsSelection} } }
          }`,
          variables: { id: commit.id, authorCursor },
          ...(noteUnavailable ? { noteUnavailable } : {}),
        });
        if (moreAnswer === undefined) {
          return undefined;
        }
        const more = authorsResponse.safeParse(moreAnswer);
        if (!more.success) {
          noteUnavailable?.();
          return undefined;
        }
        page = more.data.data.node.authors;
      }
    }
    const next = pr.commits.pageInfo.hasNextPage ? pr.commits.pageInfo.endCursor : null;
    if (!next || next === after) {
      return undefined;
    }
    after = next;
  } while (after);
  return undefined;
}

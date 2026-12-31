import {
  readPersonalGitHubPublicationInDatabase,
  listUnreportedPersonalGitHubPublicationsInDatabase,
} from "../gateway/github-personal-publication-store.worker.js";
import {
  readSharedGitHubPublicationRequestInDatabase,
  readSharedRepositoryGitHubPublicationInDatabase,
} from "../gateway/github-publication-shared-read.kernel.js";
import {
  listSharedGitHubPublicationsInDatabase,
  readGitHubPublicationRequest,
} from "../gateway/github-publication-store.worker.js";
import {
  listRepositoryGitHubPublicationsInDatabase,
  readPendingRepositoryGitHubPublicationInDatabase,
  readRepositoryGitHubPublicationInputInDatabase,
} from "../gateway/github-repository-publication-read.worker.js";
import {
  readRepositoryGitHubPublicationBranchInDatabase,
  readRepositoryGitHubPublicationInDatabase,
} from "../gateway/github-repository-publication-store.worker.js";
import { getNodeSqliteKysely, iterateSqliteQuerySync } from "../infra/kysely-sync.js";
import type { EngineConnection } from "../infra/sql-connection.js";
import type { SharedGitHubPublicationReadInput } from "./github-publication-read.types.js";
import { decodeGitHubPublicationRequester } from "./github-publication-requester.js";
import {
  readTaskPublicationReceipts,
  type TaskPublicationRead,
} from "./github-publication-task-reads.worker.js";
import { tableExists } from "./openclaw-state-db-schema-helpers.js";
import type { DB } from "./openclaw-state-db.generated.js";
import type { WorkerOperationHandlers } from "./worker-operation-registry.js";

function unfinishedPublicationSessionKeys(db: EngineConnection): string[] {
  const keys = new Set<string>();
  const query = getNodeSqliteKysely<DB>(db);
  const lifecycles = tableExists(db, "github_publication_session_lifecycles");
  for (const table of [
    "github_publication_requests",
    "github_personal_publication_requests",
    "github_repository_publication_requests",
  ] as const) {
    if (!tableExists(db, table)) {
      continue;
    }
    const pending = ["requested", "publishing", "needs_confirmation"];
    const rows =
      table === "github_repository_publication_requests"
        ? query
            .selectFrom(table)
            .select(["session_key", "requester_authority_json"])
            .where("status", "in", pending)
        : query
            .selectFrom(table)
            .select("session_key")
            .where("status", "in", pending)
            .select((eb) =>
              (lifecycles
                ? eb
                    .selectFrom("github_publication_session_lifecycles as l")
                    .select("l.requester_authority_json")
                    .whereRef("l.request_id", "=", `${table}.request_id`)
                    .where(
                      "l.publication_kind",
                      "=",
                      table === "github_publication_requests" ? "shared" : "personal",
                    )
                    .$asScalar()
                : eb.val<string | null>(null)
              ).as("requester_authority_json"),
            );
    for (const row of iterateSqliteQuerySync(db, rows)) {
      keys.add(row.session_key);
      const origin = decodeGitHubPublicationRequester(row.requester_authority_json)?.origin;
      if (origin) {
        keys.add(origin.sessionKey);
      }
    }
  }
  return [...keys];
}

export const publicationReadOperations = {
  "githubPublications.maintenanceKeys": (_input: undefined, db) => ({
    type: "githubPublications.maintenanceKeys" as const,
    sessionKeys: unfinishedPublicationSessionKeys(db),
  }),
  "githubPublications.sharedObservation": (
    { session, selector, entry, originSources }: SharedGitHubPublicationReadInput,
    db,
  ) => {
    const type = "githubPublications.sharedObservation" as const;
    const candidates = new Set<string>();
    const directOnly =
      "requestId" in selector ||
      (entry.worktree?.githubPullRequest && selector.idempotencyKey === undefined);
    for (const kind of ["repository", "worktree"] as const) {
      const read =
        kind === "repository"
          ? readSharedRepositoryGitHubPublicationInDatabase
          : readSharedGitHubPublicationRequestInDatabase;
      const row = read(
        db,
        session,
        selector,
        entry,
        directOnly ? [] : originSources?.[kind],
        candidates,
      );
      if (row) {
        return { type, row };
      }
      if (candidates.size) {
        return { type, row: undefined, kind, candidateKeys: [...candidates] };
      }
    }
    return { type, row: undefined };
  },
  "githubPublications.taskReceipts": (input: TaskPublicationRead, db) => ({
    type: "githubPublications.taskReceipts" as const,
    result: readTaskPublicationReceipts(db, input),
  }),
  "githubPublications.sharedRead": (
    input: Parameters<typeof readGitHubPublicationRequest>[1],
    db,
  ) => {
    return {
      type: "githubPublications.sharedRead" as const,
      row: tableExists(db, "github_publication_requests")
        ? readGitHubPublicationRequest(db, input)
        : undefined,
    };
  },
  "githubPublications.sharedList": (
    input: Parameters<typeof listSharedGitHubPublicationsInDatabase>[1],
    db,
  ) => ({
    type: "githubPublications.sharedList" as const,
    rows: listSharedGitHubPublicationsInDatabase(db, input),
  }),
  "githubPublications.personalRead": (
    input: {
      owner: string;
      request: Parameters<typeof readPersonalGitHubPublicationInDatabase>[2];
    },
    db,
  ) => ({
    type: "githubPublications.personalRead" as const,
    row: readPersonalGitHubPublicationInDatabase(db, input.owner, input.request),
  }),
  "githubPublications.unreported": (_input: undefined, db) => ({
    type: "githubPublications.unreported" as const,
    rows: listUnreportedPersonalGitHubPublicationsInDatabase(db),
  }),
  "githubPublications.repositoryList": (
    input: Parameters<typeof listRepositoryGitHubPublicationsInDatabase>[1],
    db,
  ) => ({
    type: "githubPublications.repositoryList" as const,
    rows: listRepositoryGitHubPublicationsInDatabase(db, input),
  }),
  "githubPublications.repositoryInput": (
    input: Parameters<typeof readRepositoryGitHubPublicationInputInDatabase>[1],
    db,
  ) => ({
    type: "githubPublications.repositoryInput" as const,
    row: readRepositoryGitHubPublicationInputInDatabase(db, input),
  }),
  "githubPublications.repositoryRead": ({ requestId }: { requestId: string }, db) => ({
    type: "githubPublications.repositoryRead" as const,
    row: readRepositoryGitHubPublicationInDatabase(db, requestId),
  }),
  "githubPublications.branch": (
    input: Parameters<typeof readRepositoryGitHubPublicationBranchInDatabase>[1],
    db,
  ) => ({
    type: "githubPublications.branch" as const,
    branch: readRepositoryGitHubPublicationBranchInDatabase(db, input),
  }),
  "githubPublications.personalPending": (
    input: Parameters<typeof readPendingRepositoryGitHubPublicationInDatabase>[1],
    db,
  ) => ({
    type: "githubPublications.personalPending" as const,
    row: readPendingRepositoryGitHubPublicationInDatabase(db, input),
  }),
} satisfies WorkerOperationHandlers<EngineConnection>;

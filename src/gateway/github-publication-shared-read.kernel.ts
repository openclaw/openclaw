import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
  iterateSqliteQuerySync,
} from "../infra/kysely-sync.js";
import type { EngineConnection } from "../infra/sql-connection.js";
import { runSqliteReadSnapshotSync } from "../infra/sqlite-transaction.js";
import type {
  GitHubContinuationCandidate,
  GitHubContinuationCandidatesInput,
  GitHubContinuationCandidatesResult,
  GitHubPublicationRow,
  RepositoryGitHubPublicationRow,
  SharedGitHubPublicationReadInput,
} from "../state/github-publication-read.types.js";
import {
  decodeGitHubPublicationRequester,
  deriveGitHubPublicationTaskId,
} from "../state/github-publication-requester.js";
import { readGitHubPublicationSessionLifecycle } from "../state/github-publication-session-lifecycles.worker.js";
import { tableExists } from "../state/openclaw-state-db-schema-helpers.js";
import type { DB } from "../state/openclaw-state-db.generated.js";
import {
  assertReadableSharedGitHubPublication,
  checkSharedWorktreeReceipt,
  matchesGitHubPublicationIdentityRow,
} from "./github-publication-receipt.js";
import { githubPublicationDatabase } from "./github-publication-store.worker.js";
import { checkRepositoryGitHubPublication as checked } from "./github-repository-publication.kernel.js";

const table = "github_repository_publication_requests";
const repositoryQuery = (db: EngineConnection) => getNodeSqliteKysely<Pick<DB, typeof table>>(db);

const CONTINUATION_PAGE_SIZE = 64;

export function readGitHubContinuationCandidatesInDatabase(
  db: EngineConnection,
  input: GitHubContinuationCandidatesInput,
): GitHubContinuationCandidatesResult {
  return runSqliteReadSnapshotSync(db, () => {
    const query = getNodeSqliteKysely<DB>(db);
    const rows: Array<{
      receipt: GitHubPublicationRow | RepositoryGitHubPublicationRow;
      lifecycleRevision: string | null;
      requesterJson: string | null;
    }> = [];
    const profileId = input.publisher.profileId ?? null;
    const after = input.after;
    if (tableExists(db, "github_publication_requests")) {
      let selection = query
        .selectFrom("github_publication_requests as p")
        .selectAll("p")
        .where("p.agent_id", "=", input.agentId)
        .where("p.status", "=", "published")
        .where(
          (eb) => eb.fn<string>("lower", ["p.repository"]),
          "=",
          input.repository.toLowerCase(),
        )
        .where(
          (eb) => eb.fn<string>("lower", ["p.pull_request_url"]),
          "=",
          input.pullRequestUrl.toLowerCase(),
        )
        .where("p.identity_source", "=", input.publisher.source)
        .where("p.identity_profile_id", profileId === null ? "is" : "=", profileId)
        .where("p.identity_account_id", "=", input.publisher.account.accountId)
        .where(
          (eb) => eb.fn<string>("lower", ["p.identity_login"]),
          "=",
          input.publisher.account.login.toLowerCase(),
        )
        .orderBy("p.created_at_ms")
        .orderBy("p.request_id")
        .limit(CONTINUATION_PAGE_SIZE);
      if (after) {
        selection = selection.where((eb) =>
          eb.or([
            eb("p.created_at_ms", ">", after.createdAtMs),
            eb.and([
              eb("p.created_at_ms", "=", after.createdAtMs),
              eb("p.request_id", ">", after.requestId),
            ]),
          ]),
        );
      }
      const selected = tableExists(db, "github_publication_session_lifecycles")
        ? executeSqliteQuerySync(
            db,
            selection
              .leftJoin("github_publication_session_lifecycles as l", (join) =>
                join
                  .onRef("l.request_id", "=", "p.request_id")
                  .on("l.publication_kind", "=", "shared"),
              )
              .select(["l.lifecycle_revision", "l.requester_authority_json"]),
          ).rows
        : executeSqliteQuerySync(
            db,
            selection.select((eb) => [
              eb.val<string | null>(null).as("lifecycle_revision"),
              eb.val<string | null>(null).as("requester_authority_json"),
            ]),
          ).rows;
      for (const row of selected) {
        rows.push({
          receipt: row,
          lifecycleRevision: row.lifecycle_revision,
          requesterJson: row.requester_authority_json,
        });
      }
    }
    if (tableExists(db, table)) {
      let selection = repositoryQuery(db)
        .selectFrom(table)
        .selectAll()
        .where("owner_profile_id", "is", null)
        .where("agent_id", "=", input.agentId)
        .where("status", "=", "published")
        .where((eb) => eb.fn<string>("lower", ["repository"]), "=", input.repository.toLowerCase())
        .where(
          (eb) => eb.fn<string>("lower", ["pull_request_url"]),
          "=",
          input.pullRequestUrl.toLowerCase(),
        )
        .where("identity_source", "=", input.publisher.source)
        .where("identity_profile_id", profileId === null ? "is" : "=", profileId)
        .where("identity_account_id", "=", input.publisher.account.accountId)
        .where(
          (eb) => eb.fn<string>("lower", ["identity_login"]),
          "=",
          input.publisher.account.login.toLowerCase(),
        )
        .orderBy("created_at_ms")
        .orderBy("request_id")
        .limit(CONTINUATION_PAGE_SIZE);
      if (after) {
        selection = selection.where((eb) =>
          eb.or([
            eb("created_at_ms", ">", after.createdAtMs),
            eb.and([
              eb("created_at_ms", "=", after.createdAtMs),
              eb("request_id", ">", after.requestId),
            ]),
          ]),
        );
      }
      for (const row of executeSqliteQuerySync(db, selection).rows) {
        rows.push({
          receipt: row,
          lifecycleRevision: row.session_lifecycle_revision,
          requesterJson: row.requester_authority_json,
        });
      }
    }
    rows.sort(
      (a, b) =>
        a.receipt.created_at_ms - b.receipt.created_at_ms ||
        (a.receipt.request_id < b.receipt.request_id
          ? -1
          : a.receipt.request_id > b.receipt.request_id
            ? 1
            : 0),
    );
    const boundary = rows[CONTINUATION_PAGE_SIZE - 1]?.receipt;
    const scanned = boundary
      ? rows.filter(
          (row, index) =>
            index < CONTINUATION_PAGE_SIZE ||
            (row.receipt.created_at_ms === boundary.created_at_ms &&
              row.receipt.request_id === boundary.request_id),
        )
      : rows;
    const result: GitHubContinuationCandidatesResult = { candidates: [] };
    const publisher = {
      ...input.publisher,
      account: { ...input.publisher.account, avatarUrl: null },
    };
    for (const { receipt: row, lifecycleRevision, requesterJson } of scanned) {
      if ("workspace_id" in row) {
        checked(row);
        assertReadableSharedGitHubPublication(row);
      } else {
        checkSharedWorktreeReceipt(row);
      }
      if (!matchesGitHubPublicationIdentityRow(row, publisher)) {
        continue;
      }
      const actor = decodeGitHubPublicationRequester(requesterJson)?.actor;
      if (actor?.kind !== "operator" || !input.verifiedProfileIds.includes(actor.profileId)) {
        continue;
      }
      const receipt = {
        request_id: row.request_id,
        agent_id: row.agent_id,
        session_key: row.session_key,
        session_id: row.session_id,
        repository: row.repository,
        branch: row.branch,
        base_branch: row.base_branch,
        pull_request_url: row.pull_request_url,
        head_commit: row.head_commit,
        identity_source: row.identity_source,
        identity_profile_id: row.identity_profile_id,
        identity_account_id: row.identity_account_id,
        identity_login: row.identity_login,
        created_at_ms: row.created_at_ms,
      };
      const candidate: GitHubContinuationCandidate =
        "workspace_id" in row
          ? {
              kind: "repository",
              receipt: {
                ...receipt,
                workspace_id: row.workspace_id,
                push_repository: row.push_repository,
              },
              lifecycleRevision,
              requesterProfileId: actor.profileId,
            }
          : {
              kind: "worktree",
              receipt: {
                ...receipt,
                worktree_id: row.worktree_id,
                repository_fingerprint: row.repository_fingerprint,
              },
              lifecycleRevision,
              requesterProfileId: actor.profileId,
            };
      result.candidates.push(candidate);
    }
    const last = scanned.at(-1)?.receipt;
    if (boundary && last) {
      result.next = { createdAtMs: last.created_at_ms, requestId: last.request_id };
    }
    return result;
  });
}

function matchesPublicationOrigin(
  json: string | null | undefined,
  session: SharedGitHubPublicationReadInput["session"],
) {
  const origin = decodeGitHubPublicationRequester(json)?.origin;
  return (
    origin?.agentId === session.agentId &&
    origin.sessionKey === session.sessionKey &&
    origin.sessionId === session.sessionId &&
    origin.lifecycleRevision === (session.lifecycleRevision ?? null)
  );
}

function matchesOriginSource(
  row: Pick<GitHubPublicationRow, "session_id" | "session_key">,
  lifecycle: string | null,
  sources: NonNullable<SharedGitHubPublicationReadInput["originSources"]>,
) {
  return sources.some(
    (source) =>
      source.sessionId === row.session_id &&
      source.sessionKey === row.session_key &&
      source.lifecycleRevision === lifecycle,
  );
}

function readSharedGitHubPublicationWorkspace(
  db: EngineConnection,
  session: SharedGitHubPublicationReadInput["session"],
  entry: SharedGitHubPublicationReadInput["entry"],
) {
  if (entry.archivedAt !== undefined) {
    return undefined;
  }
  const query = getNodeSqliteKysely<Pick<DB, "worktrees" | "session_repository_workspaces">>(db);
  if (entry.repositoryWorkspaceId) {
    const workspace = tableExists(db, "session_repository_workspaces")
      ? executeSqliteQueryTakeFirstSync(
          db,
          query
            .selectFrom("session_repository_workspaces")
            .selectAll()
            .where("workspace_id", "=", entry.repositoryWorkspaceId),
        )
      : undefined;
    if (!workspace) {
      return undefined;
    }
    if (workspace.agent_id !== session.agentId || workspace.session_key !== session.sessionKey) {
      throw new Error("GitHub publication session repository owner is unavailable.");
    }
    return {
      kind: "repository" as const,
      workspaceId: workspace.workspace_id,
      branch: workspace.branch,
    };
  }
  if (!entry.worktree?.id || !tableExists(db, "worktrees")) {
    return undefined;
  }
  const worktree = executeSqliteQueryTakeFirstSync(
    db,
    query
      .selectFrom("worktrees")
      .select(["id", "branch", "repo_root", "repo_fingerprint"])
      .where("owner_kind", "=", "session")
      .where("owner_id", "=", session.sessionKey)
      .where("removed_at", "is", null)
      .orderBy("created_at", "desc")
      .limit(1),
  );
  if (worktree?.id !== entry.worktree.id) {
    const recorded = executeSqliteQueryTakeFirstSync(
      db,
      query
        .selectFrom("worktrees")
        .select(["owner_kind", "owner_id", "removed_at"])
        .where("id", "=", entry.worktree.id),
    );
    if (
      recorded?.removed_at === null &&
      (recorded.owner_kind !== "session" || recorded.owner_id !== session.sessionKey)
    ) {
      throw new Error("GitHub publication session worktree owner is unavailable.");
    }
  }
  if (
    !worktree ||
    worktree.id !== entry.worktree.id ||
    worktree.branch !== entry.worktree.branch ||
    worktree.repo_root !== entry.worktree.repoRoot
  ) {
    return undefined;
  }
  return {
    kind: "worktree" as const,
    worktreeId: worktree.id,
    branch: entry.worktree.githubPullRequest?.head.branch ?? worktree.branch,
    repositoryFingerprint: worktree.repo_fingerprint,
  };
}

export function readSharedGitHubPublicationRequestInDatabase(
  db: EngineConnection,
  session: SharedGitHubPublicationReadInput["session"],
  selector: SharedGitHubPublicationReadInput["selector"],
  entry: SharedGitHubPublicationReadInput["entry"],
  originSources: SharedGitHubPublicationReadInput["originSources"] = [],
): GitHubPublicationRow | undefined {
  return runSqliteReadSnapshotSync(db, () => {
    if (!tableExists(db, "github_publication_requests")) {
      return undefined;
    }
    if (
      "authorEligibilityOnly" in selector &&
      selector.authorEligibilityOnly &&
      entry.worktree?.githubPullRequest?.origin === "external-pr"
    ) {
      return undefined;
    }
    let selection = githubPublicationDatabase(db)
      .selectFrom("github_publication_requests")
      .selectAll("github_publication_requests")
      .where("agent_id", "=", session.agentId);
    if (!("requestId" in selector) && selector.idempotencyKey !== undefined) {
      const task = executeSqliteQueryTakeFirstSync(
        db,
        selection.where(
          "github_publication_requests.request_id",
          "=",
          deriveGitHubPublicationTaskId(
            { ...session, lifecycleRevision: session.lifecycleRevision ?? null },
            selector.idempotencyKey,
          ),
        ),
      );
      if (
        task &&
        task.idempotency_key === selector.idempotencyKey &&
        (selector.status === undefined || task.status === "published")
      ) {
        checkSharedWorktreeReceipt(task);
        const binding = readGitHubPublicationSessionLifecycle(
          { publicationKind: "shared", requestId: task.request_id },
          db,
        );
        if (matchesPublicationOrigin(binding?.requester_authority_json, session)) {
          return task;
        }
      }
    }
    if ("requestId" in selector) {
      selection = selection.where(
        "github_publication_requests.request_id",
        "=",
        selector.requestId,
      );
      const row = executeSqliteQueryTakeFirstSync(db, selection);
      if (!row) {
        return undefined;
      }
      checkSharedWorktreeReceipt(row);
      if (row.session_key !== session.sessionKey) {
        const binding = readGitHubPublicationSessionLifecycle(
          { publicationKind: "shared", requestId: row.request_id },
          db,
        );
        return matchesPublicationOrigin(binding?.requester_authority_json, session)
          ? row
          : undefined;
      }
      if (row.status === "published" || row.status === "failed") {
        return row;
      }
    } else if (selector.idempotencyKey !== undefined) {
      selection = selection.where("idempotency_key", "=", selector.idempotencyKey);
    }
    selection = selection.where("session_id", "in", [
      session.sessionId,
      ...originSources.map((source) => source.sessionId),
    ]);
    if ("status" in selector && selector.status === "published") {
      selection = selection.where("github_publication_requests.status", "=", "published");
    }
    if (!tableExists(db, "github_publication_session_lifecycles")) {
      const pending = executeSqliteQueryTakeFirstSync(
        db,
        selection.where("status", "not in", ["published", "failed"]).limit(1),
      );
      if (
        pending &&
        readSharedGitHubPublicationWorkspace(db, session, entry)?.kind === "worktree"
      ) {
        throw new Error("GitHub publication session binding is unavailable.");
      }
      return undefined;
    }
    const ordered = selection
      .leftJoin("github_publication_session_lifecycles as lifecycle", (join) =>
        join
          .onRef("lifecycle.request_id", "=", "github_publication_requests.request_id")
          .on("lifecycle.publication_kind", "=", "shared"),
      )
      .where((eb) =>
        eb.or([
          eb("lifecycle.request_id", "is not", null),
          eb("github_publication_requests.status", "not in", ["published", "failed"]),
        ]),
      )
      .select([
        "lifecycle.request_id as lifecycle_request_id",
        "lifecycle.lifecycle_revision",
        "lifecycle.requester_authority_json",
      ])
      .orderBy("created_at_ms", "desc")
      .orderBy("github_publication_requests.request_id", "desc");
    let workspace: ReturnType<typeof readSharedGitHubPublicationWorkspace>;
    let workspaceRead = false;
    for (const row of iterateSqliteQuerySync(db, ordered)) {
      if (row.session_key !== session.sessionKey) {
        if (
          matchesOriginSource(row, row.lifecycle_revision, originSources) &&
          matchesPublicationOrigin(row.requester_authority_json, session)
        ) {
          checkSharedWorktreeReceipt(row);
          return row;
        }
        continue;
      }
      if (!workspaceRead) {
        workspace = readSharedGitHubPublicationWorkspace(db, session, entry);
        workspaceRead = true;
      }
      if (workspace?.kind !== "worktree") {
        continue;
      }
      checkSharedWorktreeReceipt(row);
      if (row.lifecycle_request_id === null) {
        throw new Error("GitHub publication session binding is unavailable.");
      }
      if (
        row.session_id === session.sessionId &&
        row.lifecycle_revision === (entry.lifecycleRevision ?? null) &&
        row.worktree_id === workspace.worktreeId &&
        row.repository_fingerprint === workspace.repositoryFingerprint &&
        row.branch === workspace.branch
      ) {
        return row;
      }
    }
    return undefined;
  });
}

export function readSharedRepositoryGitHubPublicationInDatabase(
  db: EngineConnection,
  session: SharedGitHubPublicationReadInput["session"],
  selector: SharedGitHubPublicationReadInput["selector"],
  entry: SharedGitHubPublicationReadInput["entry"],
  originSources: SharedGitHubPublicationReadInput["originSources"] = [],
): RepositoryGitHubPublicationRow | undefined {
  return runSqliteReadSnapshotSync(db, () => {
    if (!tableExists(db, table)) {
      return undefined;
    }
    let selection = repositoryQuery(db)
      .selectFrom(table)
      .selectAll()
      .where("owner_profile_id", "is", null)
      .where("agent_id", "=", session.agentId);
    if (!("requestId" in selector) && selector.idempotencyKey !== undefined) {
      const task = executeSqliteQueryTakeFirstSync(
        db,
        selection.where(
          "request_id",
          "=",
          deriveGitHubPublicationTaskId(
            { ...session, lifecycleRevision: session.lifecycleRevision ?? null },
            selector.idempotencyKey,
          ),
        ),
      );
      if (
        task &&
        task.idempotency_key === selector.idempotencyKey &&
        (selector.status === undefined || task.status === "published") &&
        matchesPublicationOrigin(task.requester_authority_json, session)
      ) {
        checked(task);
        assertReadableSharedGitHubPublication(task);
        return task;
      }
    }
    if ("requestId" in selector) {
      selection = selection.where("request_id", "=", selector.requestId);
      const row = executeSqliteQueryTakeFirstSync(db, selection);
      if (!row) {
        return undefined;
      }
      checked(row);
      assertReadableSharedGitHubPublication(row);
      if (row.session_key !== session.sessionKey) {
        return matchesPublicationOrigin(row.requester_authority_json, session) ? row : undefined;
      }
      if (row.status === "published" || row.status === "failed") {
        return row;
      }
    } else if (selector.idempotencyKey !== undefined) {
      selection = selection.where("idempotency_key", "=", selector.idempotencyKey);
    }
    selection = selection.where("session_id", "in", [
      session.sessionId,
      ...originSources.map((source) => source.sessionId),
    ]);
    if ("status" in selector && selector.status === "published") {
      selection = selection.where("status", "=", "published");
    }
    const ordered = selection.orderBy("created_at_ms", "desc").orderBy("request_id", "desc");
    let workspace: ReturnType<typeof readSharedGitHubPublicationWorkspace>;
    let workspaceRead = false;
    for (const row of iterateSqliteQuerySync(db, ordered)) {
      if (row.session_key !== session.sessionKey) {
        if (
          matchesOriginSource(row, row.session_lifecycle_revision, originSources) &&
          matchesPublicationOrigin(row.requester_authority_json, session)
        ) {
          checked(row);
          assertReadableSharedGitHubPublication(row);
          return row;
        }
        continue;
      }
      if (!workspaceRead) {
        workspace = readSharedGitHubPublicationWorkspace(db, session, entry);
        workspaceRead = true;
      }
      if (workspace?.kind !== "repository") {
        continue;
      }
      checked(row);
      assertReadableSharedGitHubPublication(row);
      if (
        row.session_id === session.sessionId &&
        row.session_lifecycle_revision === (entry.lifecycleRevision ?? null) &&
        row.workspace_id === workspace.workspaceId &&
        row.branch === workspace.branch
      ) {
        return row;
      }
    }
    return undefined;
  });
}

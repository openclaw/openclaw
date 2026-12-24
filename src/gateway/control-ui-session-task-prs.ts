import { runWithMainThreadTask } from "../infra/main-thread-stall.js";
import { createRetainedCache } from "../infra/retained-cache.js";
import { isIncognitoSessionKey } from "../routing/session-key.js";
import { getOrCreateWeakOwnerMap } from "../shared/weak-owner-map.js";
import { githubPublicationReceipts } from "../state/github-publication-receipts.js";
import type { TaskPublicationRead } from "../state/github-publication-task-reads.worker.js";
import { registerOpenClawStateDatabaseLifecycleListener } from "../state/openclaw-state-db-cache.js";
import { captureOpenClawStateReadContext } from "../state/openclaw-state-worker-context.js";
import type { ControlUiSessionTaskPullRequest } from "./control-ui-contract.js";
import { SessionRowFactsPending } from "./session-row-prepared-read.js";
import { hasEntry, type EntryRow, type Lookup, type Row } from "./session-row-projection-record.js";
import type { SessionRowProjection } from "./session-row-projection.js";
type PublicationFilter = ((row: EntryRow) => boolean) | undefined;

type PublicationNode = {
  query: Lookup;
  identity: string;
  session: TaskPublicationRead["sessions"][number];
  children?: PublicationNode[];
};
type PublicationRow = Pick<EntryRow, "agentId" | "key" | "storeTarget" | "generation"> & {
  entry: Pick<EntryRow["entry"], "sessionId" | "lifecycleRevision">;
};
const nodesByRevision = new WeakMap<object, Map<EntryRow["generation"], PublicationNode>>();
type PublicationSelection = {
  sessions: TaskPublicationRead["sessions"];
  visits: Array<{ node: PublicationNode; duplicate: boolean; included: boolean }>;
  revision: object;
};
type ProjectionPublicationCache = {
  rows: Map<string, WeakMap<PublicationNode, Row>>;
  unrestrictedSelections: WeakMap<object, Map<EntryRow["generation"], PublicationSelection>>;
};
const rowsByProjection = new WeakMap<SessionRowProjection, ProjectionPublicationCache>();

function publicationCache(projection: SessionRowProjection) {
  if (!projection.sharingRevision) {
    return undefined;
  }
  let cached = rowsByProjection.get(projection);
  if (!cached) {
    const retained: ProjectionPublicationCache = {
      rows: new Map(),
      unrestrictedSelections: new WeakMap(),
    };
    projection.onFactsChange((change) => {
      if (change.kind === "reset") {
        retained.rows.clear();
      } else {
        retained.rows.delete(change.key);
      }
      retained.unrestrictedSelections = new WeakMap();
    });
    projection.onSelectionChange((change) => {
      if (change.kind === "reset") {
        retained.rows.clear();
        retained.unrestrictedSelections = new WeakMap();
      }
    });
    rowsByProjection.set(projection, retained);
    cached = retained;
  }
  return cached;
}

function readPublicationRow(
  projection: SessionRowProjection,
  node: PublicationNode,
  rows: ProjectionPublicationCache["rows"] | undefined,
) {
  let row = rows?.get(node.query.key)?.get(node);
  if (!row) {
    row = projection.capture(node.query);
    if (row) {
      if (rows) {
        let keyed = rows.get(node.query.key);
        if (!keyed) {
          keyed = new WeakMap();
          rows.set(node.query.key, keyed);
        }
        keyed.set(node, row);
      }
    }
  }
  if (row && (row.sharingEntry !== row.storedEntry || row.entryAcquisitionPending)) {
    throw new SessionRowFactsPending([node.query]);
  }
  return row;
}

function allowsPublicationRow(row: Row | undefined, allows: PublicationFilter): row is EntryRow {
  return (
    hasEntry(row) &&
    !row.entry.incognito &&
    !isIncognitoSessionKey(row.key) &&
    allows?.(row) !== false
  );
}

function selectTaskPublicationSessions(
  projection: SessionRowProjection,
  root: PublicationRow,
  allows: PublicationFilter,
): PublicationSelection {
  const revision = projection.readTaskPublicationRevision();
  const cache = publicationCache(projection);
  if (allows === undefined && cache) {
    const cached = cache.unrestrictedSelections.get(revision)?.get(root.generation);
    if (cached) {
      return cached;
    }
  }
  const nodes = getOrCreateWeakOwnerMap(nodesByRevision, revision);
  const rows = cache?.rows;
  const prepare = (row: PublicationRow): PublicationNode => {
    const retained = nodes.get(row.generation);
    if (retained) {
      return retained;
    }
    const node: PublicationNode = {
      query: { agentId: row.agentId, key: row.key, storePath: row.storeTarget.storePath },
      identity: JSON.stringify([row.agentId, row.key, row.entry.sessionId]),
      session: {
        agentId: row.agentId,
        sessionKey: row.key,
        sessionId: row.entry.sessionId,
        lifecycleRevision: row.entry.lifecycleRevision ?? null,
      },
    };
    nodes.set(row.generation, node);
    return node;
  };
  const seen = new Set<string>();
  const pending = [prepare(root)];
  const sessions: TaskPublicationRead["sessions"] = [];
  const visits: Array<{ node: PublicationNode; duplicate: boolean; included: boolean }> = [];
  for (const node of pending) {
    const { identity } = node;
    const row = readPublicationRow(projection, node, rows);
    const duplicate = seen.has(identity);
    const included = !duplicate && allowsPublicationRow(row, allows);
    visits.push({ node, duplicate, included });
    if (!included) {
      continue;
    }
    seen.add(identity);
    sessions.push(node.session);
    node.children ??=
      row.key.startsWith("agent:") && !projection.hasLogicalChildEntries(row)
        ? []
        : runWithMainThreadTask("gateway:task-pr-lineage", () =>
            projection.selectEntries({ parentSessionKey: row }).map(prepare),
          );
    pending.push(...node.children);
  }
  sessions.sort(
    (a, b) => a.sessionKey.localeCompare(b.sessionKey) || a.agentId.localeCompare(b.agentId),
  );
  const result: PublicationSelection = { sessions, visits, revision };
  if (allows === undefined && cache && revision === projection.readTaskPublicationRevision()) {
    let byRoot = cache.unrestrictedSelections.get(revision);
    if (!byRoot) {
      byRoot = new Map();
      cache.unrestrictedSelections.set(revision, byRoot);
    }
    byRoot.set(root.generation, result);
  }
  return result;
}

export function prepareTaskPublicationSessions(
  projection: SessionRowProjection,
  root: PublicationRow,
  getAllows: () => PublicationFilter,
) {
  const initialAllows = getAllows();
  void projection.state;
  let prepared = selectTaskPublicationSessions(projection, root, initialAllows);
  const sessions = prepared.sessions;
  return {
    sessions,
    assertCurrent: () => {
      const allows = getAllows();
      void projection.state;
      const revision = projection.readTaskPublicationRevision();
      const cache = publicationCache(projection);
      if (prepared.revision === revision) {
        if (
          allows === undefined &&
          cache?.unrestrictedSelections.get(revision)?.get(root.generation) === prepared
        ) {
          return;
        }
        const rows = cache?.rows;
        const unchanged = prepared.visits.every(({ node, duplicate, included }) => {
          const row = readPublicationRow(projection, node, rows);
          return duplicate || allowsPublicationRow(row, allows) === included;
        });
        if (unchanged && prepared.revision === projection.readTaskPublicationRevision()) {
          return;
        }
      }
      const current = selectTaskPublicationSessions(projection, root, allows);
      if (
        current.sessions.length !== sessions.length ||
        current.sessions.some((session, index) => {
          const previous = sessions[index];
          return (
            session !== previous &&
            (session.agentId !== previous?.agentId ||
              session.sessionKey !== previous.sessionKey ||
              session.sessionId !== previous.sessionId ||
              session.lifecycleRevision !== previous.lifecycleRevision)
          );
        })
      ) {
        throw new Error("Task pull-request audience changed");
      }
      prepared = current;
    },
  };
}

type ReceiptResult = {
  taskPullRequests: ControlUiSessionTaskPullRequest[];
  taskPullRequestCount: number;
  pullRequestCount: number;
};
const cache = createRetainedCache<Promise<ReceiptResult>>();
githubPublicationReceipts.subscribeFacts((change) => {
  if (change.kind === "committed" || change.kind === "unknown") {
    cache.clear();
  }
});
registerOpenClawStateDatabaseLifecycleListener((event) => {
  if (event.kind !== "opened") {
    cache.clear();
  }
});

export async function readTaskPullRequestReceipts(
  input: TaskPublicationRead,
  assertCurrent: () => void,
  signal?: AbortSignal,
): Promise<ReceiptResult> {
  assertCurrent();
  const source = captureOpenClawStateReadContext();
  source.admission.assertCurrent();
  const key = JSON.stringify([source.admission.identity.key, input]);
  let pending = cache.get(key, signal);
  if (!pending) {
    pending = (async () => {
      const { readGitHubPublicationInWorker } =
        await import("../state/github-publication-worker.js");
      const reply = await readGitHubPublicationInWorker({
        type: "githubPublications.taskReceipts",
        input,
      });
      source.admission.assertCurrent();
      const result =
        reply?.type === "githubPublications.taskReceipts"
          ? reply.result
          : { receipts: [], count: 0, branchMatchCount: 0 };
      const taskPullRequests: ControlUiSessionTaskPullRequest[] = [];
      for (const row of result.receipts) {
        const url = row.pull_request_url ? URL.parse(row.pull_request_url) : null;
        const parts = url?.pathname.split("/");
        const number = Number(parts?.[4]);
        if (
          !url ||
          url.protocol !== "https:" ||
          url.username ||
          url.password ||
          url.search ||
          url.hash ||
          parts?.length !== 5 ||
          parts[3] !== "pull" ||
          !parts[1] ||
          !parts[2] ||
          !Number.isSafeInteger(number) ||
          number < 1
        ) {
          continue;
        }
        taskPullRequests.push({
          url: url.href,
          owner: parts[1],
          repo: parts[2],
          number,
          branch: row.branch,
          ...(row.title ? { title: row.title } : {}),
          sourceSessionKey: row.session_key,
          sourceAgentId: row.agent_id,
        });
      }
      return {
        taskPullRequests,
        taskPullRequestCount: result.count,
        pullRequestCount: result.count + (input.branchUrls?.length ?? 0) - result.branchMatchCount,
      };
    })();
    cache.set(key, pending, signal);
    const selected = pending;
    void pending.catch(() => cache.delete(key, selected));
  }
  const result = await pending;
  source.admission.assertCurrent();
  assertCurrent();
  return result;
}

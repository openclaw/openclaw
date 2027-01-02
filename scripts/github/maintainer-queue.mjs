import {
  PR_HANDOFFS,
  contentEdits,
  outstandingChangeRequests,
  trustedClawSweeper,
  labelsOf,
  reader,
  repositoryPermission,
  snapshotOf,
  time,
} from "./barnacle-state.mjs";
import { verifiedMaintainerWait } from "./stale-lifecycle.mjs";

const openPulls = `query($owner:String!, $repo:String!, $after:String) {
  rateLimit { cost remaining resetAt }
  repository(owner:$owner, name:$repo) {
    pullRequests(states:OPEN, orderBy:{field:CREATED_AT,direction:ASC}, first:100, after:$after) {
      totalCount
      nodes { id number headRefOid isDraft updatedAt labels(first:50) { nodes { name } pageInfo { hasNextPage } } }
      pageInfo { hasNextPage endCursor }
    }
  }
}`;

const checkpoints = [
  [30, "overdue", "Triage owner follows up for a decision or dated deferral."],
  [21, "decision-needed", "Reviewer or triage lead checks what is blocking a decision."],
  [14, "area-review", "Surface to the relevant area and check ownership."],
  [7, "waiting", "Flag in the maintainer queue."],
  [0, "ready"],
];

const initialAction = {
  review: "Review normally.",
  "authorize CI": "Check whether to authorize CI.",
  "proof decision": "Decide whether the proof is sufficient.",
  "maintainer decision": "Resolve the pending maintainer decision.",
};

const iso = (at) => new Date(at).toISOString();

async function deferralFor(io, snapshot, since, now, url) {
  for (const comment of snapshot.comments.toReversed()) {
    const match = /^Defer maintainer review of ([a-f0-9]{40}) until (\d{4}-\d{2}-\d{2})$/.exec(
      comment.body.trim(),
    );
    const recorded = time(comment.created_at);
    if (
      !match ||
      match[1] !== snapshot.pr.head.sha ||
      recorded < since ||
      recorded > now ||
      comment.created_at !== comment.updated_at ||
      comment.user?.type !== "User" ||
      !comment.user.login ||
      snapshot.edits.some((edit) => edit.commentId === comment.id)
    ) {
      continue;
    }
    const revisit = time(match[2]);
    if (revisit <= recorded || iso(revisit).slice(0, 10) !== match[2]) {
      continue;
    }
    const permission = await repositoryPermission(io, comment.user.login);
    if (!permission) {
      return undefined;
    }
    if (permission.writer && permission.id === comment.user.id) {
      return {
        owner: comment.user.login,
        revisitAt: iso(revisit),
        evidence: url + "#issuecomment-" + comment.id,
        due: revisit <= now,
      };
    }
  }
  return null;
}

const queueDetails = `query($ids:[ID!]!) {
  rateLimit { cost remaining resetAt }
  nodes(ids:$ids) { ...on PullRequest {
    id number state createdAt updatedAt headRefOid isDraft
    commits(last:1) { nodes { commit { oid checkSuites(first:50) { nodes { workflowRun { event runAttempt } } pageInfo { hasNextPage } } } } }
    assignees(first:50) { nodes { login } pageInfo { hasNextPage } }
    reviewRequests(first:50) { nodes { requestedReviewer { ...on User { login } ...on Bot { login } ...on Team { slug } } } pageInfo { hasNextPage } }
    reviews(first:100) { nodes { state submittedAt commit { oid } author { __typename ...on User { id:databaseId login } } } pageInfo { hasNextPage } }
    timelineItems(first:100,itemTypes:[LABELED_EVENT,UNLABELED_EVENT,READY_FOR_REVIEW_EVENT,REOPENED_EVENT,HEAD_REF_FORCE_PUSHED_EVENT,REVIEW_DISMISSED_EVENT]) {
      pageInfo { hasNextPage }
      nodes {
        __typename
        ...on LabeledEvent { created_at:createdAt label { name } actor { ...identity } }
        ...on UnlabeledEvent { created_at:createdAt label { name } actor { ...identity } }
        ...on ReopenedEvent { created_at:createdAt }
        ...on ReadyForReviewEvent { created_at:createdAt }
        ...on HeadRefForcePushedEvent { created_at:createdAt afterCommit { oid } }
      }
    }
  }}
}
fragment identity on Actor { type:__typename ...on User { id:databaseId } ...on Bot { id:databaseId } }`;

async function pendingHeads(io) {
  const heads = new Map();
  let total;
  for (let page = 1; page <= 10; page++) {
    const { data } = await io.call(io.github.rest.actions.listWorkflowRunsForRepo, {
      event: "pull_request",
      status: "action_required",
      per_page: 100,
      page,
    });
    total ??= data.total_count;
    if (total !== data.total_count || total > 1000) {
      break;
    }
    for (const run of data.workflow_runs) {
      if (
        !Number.isSafeInteger(run.id) ||
        !/^[a-f0-9]{40}$/.test(run.head_sha) ||
        heads.has(run.id)
      ) {
        throw new Error("Invalid approval inventory");
      }
      heads.set(run.id, run.head_sha);
    }
    if (heads.size === data.total_count) {
      return new Set(heads.values());
    }
    if (data.workflow_runs.length < 100) {
      break;
    }
  }
  throw new Error("Incomplete approval inventory");
}

const events = new Map([
  ["LabeledEvent", "labeled"],
  ["UnlabeledEvent", "unlabeled"],
  ["ReopenedEvent", "reopened"],
  ["ReadyForReviewEvent", "ready_for_review"],
  ["HeadRefForcePushedEvent", "head_ref_force_pushed"],
]);

async function reviewBatch(io, items, approvals) {
  const batch = new Map();
  const contents = [];
  for (const item of items) {
    if (
      item?.isDraft ||
      !item?.id ||
      approvals.has(item.headRefOid) ||
      item.labels?.pageInfo?.hasNextPage !== false
    ) {
      continue;
    }
    const labels = item.labels.nodes;
    if (!labelsOf({ labels }).some((label) => PR_HANDOFFS.includes(label))) {
      batch.set(item.id, null);
      continue;
    }
    let comments;
    try {
      comments = await io.pages(io.github.rest.issues.listComments, { issue_number: item.number });
    } catch (error) {
      if (interrupted(error)) {
        throw error;
      }
      batch.set(item.id, "read");
      continue;
    }
    for (const comment of comments) {
      if (
        trustedClawSweeper(comment) ||
        comment.body.trimStart().startsWith("Defer maintainer review of ")
      ) {
        contents.push({ nodeId: comment.node_id, commentId: comment.id });
      }
    }
    batch.set(item.id, { comments });
  }
  const ids = [...batch.keys()].filter((id) => batch.get(id)?.comments);
  if (!ids.length) {
    return batch;
  }
  const history = await contentEdits(io, contents);
  const { nodes } = await io.graphql(queueDetails, { ids });
  for (const [index, id] of ids.entries()) {
    const details = nodes[index];
    if (details?.id !== id) {
      batch.set(id, "read");
      continue;
    }
    const { assignees, reviewRequests, reviews, timelineItems } = details;
    const head = details.commits?.nodes?.[0]?.commit;
    if (head?.oid !== details.headRefOid) {
      batch.set(id, "changed");
      continue;
    }
    if (
      [assignees, reviewRequests, reviews, timelineItems, head.checkSuites].some(
        (list) => list?.pageInfo?.hasNextPage !== false,
      ) ||
      head.checkSuites.nodes.some(
        ({ workflowRun }) => workflowRun?.event === "pull_request" && workflowRun.runAttempt > 1,
      ) ||
      timelineItems.nodes.some((event) => !events.has(event?.__typename)) ||
      history.activityProtection
    ) {
      batch.delete(id);
      continue;
    }
    batch.set(id, { ...batch.get(id), details, edits: history.edits });
  }
  return batch;
}

async function reviewSnapshot(io, item, { details, comments, edits }) {
  const owners = details.reviewRequests.nodes.map((node) => node.requestedReviewer);
  const pr = {
    number: details.number,
    head: { sha: details.headRefOid },
    draft: details.isDraft,
    state: details.state.toLowerCase(),
    created_at: details.createdAt,
    updated_at: details.updatedAt,
    labels: item.labels.nodes,
    assignees: details.assignees.nodes,
    requested_reviewers: owners.filter((owner) => owner?.login),
    requested_teams: owners.filter((owner) => owner?.slug),
  };
  const timeline = details.timelineItems.nodes.map((node) => ({
    actor: node.actor,
    label: node.label,
    created_at: node.created_at,
    commit_id: node.afterCommit?.oid,
    event: events.get(node.__typename),
  }));
  const reviews = details.reviews.nodes.map((review) => ({
    author: review.author,
    state: review.state,
    submittedAt: review.submittedAt,
    commit_id: review.commit?.oid,
  }));
  return {
    pr,
    comments,
    edits,
    reviews,
    timeline,
    ci: {},
    ...(await outstandingChangeRequests(io, pr, reviews, timeline)),
  };
}

async function inspect(io, item, repo, now, batch) {
  const projected = batch.get(item.id);
  if (item.isDraft || projected === null) {
    return null;
  }
  if (typeof projected === "string") {
    return projected;
  }
  const snapshot = projected
    ? await reviewSnapshot(io, item, projected)
    : await snapshotOf(io.github, io.github, io, item.number);
  const { pr } = snapshot;
  if (
    snapshot.unstable ||
    pr.number !== item.number ||
    pr.state !== "open" ||
    pr.merged ||
    pr.head.sha !== item.headRefOid ||
    pr.updated_at !== item.updatedAt ||
    pr.draft !== item.isDraft
  ) {
    return "changed";
  }
  const wait = verifiedMaintainerWait(snapshot, now);
  if (wait.state !== "ready") {
    return wait.state === "unknown" ? "unverified" : null;
  }
  const url = repo + "/pull/" + item.number;
  const evidence = [];
  if (wait.runId) {
    evidence.push(repo + "/actions/runs/" + wait.runId);
  }
  if (wait.commentId) {
    evidence.push(url + "#issuecomment-" + wait.commentId);
  }
  if (!evidence.length) {
    return "unverified";
  }
  const deferral = await deferralFor(io, snapshot, wait.since, now, url);
  const days = Math.floor((now - wait.since) / 86_400_000);
  const [, stage, action] = checkpoints.find(([threshold]) => days >= threshold);
  return {
    number: item.number,
    url,
    head: pr.head.sha,
    updatedAt: pr.updated_at,
    task: wait.task,
    since: iso(wait.since),
    days,
    stage,
    evidence,
    assignees: pr.assignees.map((user) => user.login),
    reviewers: (pr.requested_reviewers ?? []).map((user) => user.login),
    teams: (pr.requested_teams ?? []).map((team) => team.slug),
    deferral,
    nextAction:
      deferral && !deferral.due
        ? "Revisit on the recorded date."
        : (action ?? initialAction[wait.task]),
  };
}

function interrupted(error) {
  return error.code === "STALE_PR_BUDGET" || error.status === 429 || error.status === 403;
}

export async function* maintainerQueuePages({
  github,
  context,
  now = Date.now,
  after: start = null,
}) {
  const { owner, repo } = context.repo;
  if (!/^[a-f0-9]{40}$/.test(context.sha)) {
    throw new Error("A source commit is required");
  }
  const repository = `https://github.com/${owner}/${repo}`;
  const seen = new Set();
  const cursors = new Set();
  const io = reader(github, github, context, 4500);
  let approvals;
  let totalOpen = null;
  let after = start;
  let partial = after !== null;
  do {
    const refreshedAt = now();
    const rows = [];
    const gaps = [];
    let next = null;
    try {
      cursors.add(after);
      const response = await io.graphql(openPulls, { after });
      const { nodes, totalCount, pageInfo } = response.repository.pullRequests;
      if (
        !Number.isSafeInteger(totalCount) ||
        totalCount < 0 ||
        !Array.isArray(nodes) ||
        typeof pageInfo.hasNextPage !== "boolean" ||
        (pageInfo.hasNextPage &&
          (!nodes.length || !pageInfo.endCursor || cursors.has(pageInfo.endCursor)))
      ) {
        throw new Error("Invalid inventory page");
      }
      totalOpen ??= totalCount;
      if (totalCount !== totalOpen) {
        gaps.push({ reason: "inventory" });
      }
      approvals ??= await pendingHeads(io);
      const batch = await reviewBatch(io, nodes, approvals);
      for (const item of nodes) {
        if (
          !Number.isSafeInteger(item?.number) ||
          item.number <= 0 ||
          seen.has(item.number) ||
          !/^[a-f0-9]{40}$/.test(item.headRefOid) ||
          typeof item.isDraft !== "boolean" ||
          !time(item.updatedAt)
        ) {
          gaps.push({ reason: "inventory" });
          continue;
        }
        seen.add(item.number);
        try {
          const result = await inspect(io, item, repository, refreshedAt, batch);
          if (typeof result === "string") {
            gaps.push({ number: item.number, reason: result });
          } else if (result) {
            if (result.deferral === undefined) {
              gaps.push({ number: item.number, reason: "deferral" });
              result.deferral = null;
            }
            rows.push(result);
          }
        } catch (error) {
          if (interrupted(error)) {
            throw error;
          }
          gaps.push({ number: item.number, reason: "read" });
        }
      }
      next = pageInfo.hasNextPage ? pageInfo.endCursor : null;
      if (!next && seen.size !== totalOpen && !partial) {
        gaps.push({ reason: "inventory" });
      }
    } catch {
      gaps.push({ reason: "interrupted" });
    }
    partial ||= gaps.length > 0;
    yield {
      repository,
      sourceRevision: context.sha,
      refreshedAt: iso(refreshedAt),
      after,
      next,
      totalOpen,
      scanned: seen.size,
      complete: !partial && !next,
      rows,
      gaps,
    };
    after = next;
  } while (after);
}

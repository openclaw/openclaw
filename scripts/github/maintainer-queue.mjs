import {
  PR_HANDOFFS,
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
      nodes { number headRefOid isDraft updatedAt labels(first:50) { nodes { name } pageInfo { hasNextPage } } }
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

async function inspect(io, item, repo, now) {
  if (item.isDraft) {
    return null;
  }
  if (
    item.labels?.pageInfo?.hasNextPage === false &&
    item.labels.nodes.every((label) => label?.name) &&
    !labelsOf({ labels: item.labels.nodes }).some((name) => PR_HANDOFFS.includes(name))
  ) {
    const { data } = await io.call(io.github.rest.actions.listWorkflowRunsForRepo, {
      head_sha: item.headRefOid,
      event: "pull_request",
      status: "action_required",
      per_page: 1,
    });
    if (data.total_count === 0 && data.workflow_runs.length === 0) {
      return null;
    }
  }
  const snapshot = await snapshotOf(io.github, io.github, io, item.number);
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
  let totalOpen = null;
  let after = start;
  let partial = after !== null;
  do {
    const refreshedAt = now();
    const io = reader(github, github, context, 4500);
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
          const result = await inspect(io, item, repository, refreshedAt);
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
          if (error.code === "STALE_PR_BUDGET" || error.status === 429 || error.status === 403) {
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

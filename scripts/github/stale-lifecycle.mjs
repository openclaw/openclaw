import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { hasVerifiedResponseClosure } from "./barnacle-auto-response.mjs";
import {
  BARNACLE,
  CLAWSWEEPER,
  READY_FOR_MAINTAINER,
  WAITING,
  DECISION,
  PR_HANDOFFS,
  ciHandoff,
  sourceMatches,
  trustedClawSweeper,
  time,
  trustedBarnacle,
  labelsOf,
  cheapProtection,
  hasMaintainerMetadata,
  securityProtection,
  reader,
  snapshotOf,
  snapshotAfterComment,
  humanActivityAt,
} from "./barnacle-state.mjs";

const DAY = 86_400_000;
const CI_GATES = new Set(["openclaw/ci-gate", "CI gate", "ci-gate"]);
const PRODUCT_CHECKS = new Set(["checks-node-core", "check", "build-smoke", "build-artifacts"]);
const WARN =
  "This pull request has been automatically marked as stale due to inactivity.\nPlease add updates or it will be closed.";
const ASSIGNED_WARN =
  "This assigned pull request has been automatically marked as stale after being open for 27 days.\nPlease add updates or it will be closed.";
export const closeMessage =
  "Closing due to inactivity.\nIf you believe this PR should be revived, post in #clawtributors on Discord to talk to a maintainer.\nThat channel is the escape hatch for high-quality PRs that get auto-closed.\n";
export function policyFor(item, ownership = null) {
  const bug = !item.head && labelsOf(item).includes("bug");
  if (hasMaintainerMetadata(item) || ownership === "maintainer-ownership") {
    return {
      lane: bug ? "maintainer-bug" : "maintainer",
      inactiveDays: 30,
      graceDays: 14,
    };
  }
  return {
    lane: bug ? "bug" : item.assignees?.length ? "assigned" : "unassigned",
    inactiveDays: bug ? 30 : item.assignees?.length ? 14 : 7,
    graceDays: bug ? 14 : 7,
  };
}

export function noticeBody(item, ownership = null) {
  const policy = policyFor(item, ownership);
  const kind = item.head ? "pull-request" : "issue";
  return [
    policy.lane === "bug" || policy.lane === "maintainer-bug"
      ? `This bug report has had no qualifying human activity for ${policy.inactiveDays} days. Please retest on the current release and share the result.`
      : `This ${item.head ? "pull request" : "issue"} has been automatically marked as stale after ${policy.inactiveDays} days without qualifying human activity.`,
    `Without new human activity, Barnacle may close it as not planned ${policy.graceDays} days after this message was posted. This is administrative inactivity cleanup, not a claim that the problem is fixed.`,
    "A human update restarts the inactivity clock; a new PR head also restarts it. A maintainer can add no-stale for a durable hold, or bad-barnacle to suppress Barnacle. Remove the hold when work can resume.",
    `<!-- barnacle-stale:v2 item=${item.number} kind=${kind} lane=${policy.lane} head=${item.head?.sha ?? "none"} -->`,
    "",
  ].join("\n");
}

function issueCloseBody(item, warning, activity, handoffAware) {
  const check = handoffAware ? " Barnacle checked for pending maintainer work before closing." : "";
  return `Closing as not planned after the inactivity notice and full retest/update grace.${check} This is an administrative close; the reported problem has not been confirmed fixed. Please reopen with current reproduction details if it still occurs.\n\n<!-- barnacle-close:v2 item=${item.number} warning=${warning} activity=${new Date(activity).toISOString()} -->\n`;
}

export function closeBody(item, warning, activity) {
  return item.head ? closeMessage : issueCloseBody(item, warning, activity, true);
}

const isWarning = (comment) =>
  [WARN, ASSIGNED_WARN].includes(
    comment.body.split("\n\n<!-- barnacle-stale-pr:v1")[0].trimEnd(),
  ) || comment.body.includes("<!-- barnacle-stale:v2 ");
const warningHead = (comment) =>
  /<!-- barnacle-stale(?:-pr:v1|:v2 item=\d+ kind=pull-request lane=[a-z]+) head=([0-9a-f]{40}) -->/.exec(
    comment.body,
  )?.[1];

function latestWarning(snapshot) {
  const body = noticeBody(snapshot.pr, snapshot.ownershipProtection);
  return snapshot.comments
    .filter((comment) => trustedBarnacle(comment) && comment.body === body)
    .toSorted((a, b) => time(b.created_at) - time(a.created_at) || b.id - a.id)[0];
}

const warningWasEdited = (snapshot, comment) =>
  comment.created_at !== comment.updated_at ||
  snapshot.edits?.some((edit) => edit.commentId === comment.id);

function headWitnesses(snapshot) {
  const { pr } = snapshot;
  const runs = (snapshot.workflowRuns ?? []).filter(
    (run) =>
      sourceMatches(pr, run) &&
      (!run.pull_requests?.length || run.pull_requests.some((ref) => ref.number === pr.number)) &&
      ["pull_request", "pull_request_target"].includes(run.event) &&
      run.head_sha === pr.head.sha &&
      time(run.created_at) >= time(pr.created_at),
  );
  const reviews = snapshot.reviews.filter(
    (review) => review.commit_id === pr.head.sha && time(review.submitted_at ?? review.submittedAt),
  );
  return [
    ...snapshot.comments
      .filter(
        (comment) =>
          trustedBarnacle(comment) &&
          isWarning(comment) &&
          !warningWasEdited(snapshot, comment) &&
          warningHead(comment) === pr.head.sha,
      )
      .map((comment) => ({ at: time(comment.created_at), source: "warning-head" })),
    ...runs.map((run) => ({
      at: time(run.created_at),
      source: `workflow-run:${run.id}`,
      attributed: Boolean(run.pull_requests?.length || snapshot.uniqueSource),
    })),
    ...reviews.map((review) => ({
      at: time(review.submitted_at ?? review.submittedAt),
      source: `review:${review.id}`,
    })),
  ];
}

const AUTHOR_STATUSES = [
  "status: ⏳ waiting on author",
  "status: 🛠️ actively grinding",
  "status: 📣 needs proof",
  "status: 🔁 re-review loop",
];
const ISSUE_HANDOFFS = [
  "clawsweeper:needs-maintainer-review",
  "clawsweeper:needs-product-decision",
];
const REPORTER_STATUSES = ["clawsweeper:needs-info", "clawsweeper:needs-live-repro"];

function labelTime(snapshot, names, event) {
  let latest = 0;
  for (const entry of snapshot.timeline) {
    if (entry.event === event && names.includes(entry.label?.name?.toLowerCase())) {
      const at = time(entry.created_at);
      if (!at) {
        return Number.NaN;
      }
      latest = Math.max(latest, at);
    }
  }
  return latest;
}

const REVIEW_STATUS = new Map([
  ["ready_for_maintainer_look", READY_FOR_MAINTAINER],
  ["waiting_on_maintainer", WAITING],
  ["needs_maintainer_proof_decision", DECISION],
]);

function reviewAssignment(line, version, state, decision) {
  if (!line?.startsWith("<!-- clawsweeper-verdict:")) {
    return state !== "blocked" ? {} : decision ? { ownership: "legacy" } : null;
  }
  const verdict =
    /^<!-- clawsweeper-verdict:(?<kind>needs-human|needs-changes|pass|human-review) item=(?<item>[1-9]\d*) sha=(?<head>[0-9a-f]{40}) confidence=\S+ updated_at=\S+ reviewed_at=(?<reviewed>\S+) lease_owner=(?<owner>[\w./:@-]+) lease_comment_id=(?<lease>[1-9]\d*) source_revision=(?<source>\S+)(?: prior_head=(?<priorHead>[0-9a-f]{40}) prior_head_reviewed_at=(?<priorHeadReviewed>\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z)(?: prior_handoff=(?<priorKind>ready_for_maintainer_look|waiting_on_maintainer|needs_maintainer_proof_decision))?)?(?: handback=(?<outgoing>\w+) handoff_reviewed_at=(?<prior>\S+))?(?: handoff=(?<incoming>waiting_on_maintainer|needs_maintainer_proof_decision))?(?: handoff_since=(?<since>\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z))?(?: hold=(?<hold>blocked|proof|maintainer_decision|review_failed|normalization_failed|undecided|security|review_identity) findings=\d+)? -->$/.exec(
      line,
    )?.groups;
  if (
    !verdict ||
    verdict.item !== version.item ||
    verdict.head !== version.head ||
    verdict.reviewed !== version.reviewed ||
    verdict.owner !== version.owner ||
    verdict.lease !== version.lease ||
    verdict.source !== version.source
  ) {
    return null;
  }
  const priorHeadAt = time(verdict.priorHeadReviewed);
  if (
    verdict.priorHead &&
    (state !== "needs-changes" ||
      verdict.priorHead === version.head ||
      !priorHeadAt ||
      priorHeadAt >= time(version.reviewed) ||
      verdict.outgoing)
  ) {
    return null;
  }
  const assignmentStart = time(verdict.since);
  if (
    verdict.since &&
    ((!verdict.incoming && verdict.kind !== "pass") ||
      !assignmentStart ||
      assignmentStart > time(verdict.reviewed))
  ) {
    return null;
  }
  const transition = {
    priorHead: verdict.priorHead,
    priorHeadAt,
    priorStatus: REVIEW_STATUS.get(verdict.priorKind),
    assignmentStart,
  };
  const handback = REVIEW_STATUS.get(verdict.outgoing);
  const prior = time(verdict.prior);
  if (verdict.outgoing && (!handback || !prior || prior > time(verdict.reviewed))) {
    return null;
  }
  if (verdict.kind === "pass" || verdict.kind === "needs-changes") {
    const expected = state === "ready" ? "pass" : "needs-changes";
    return state !== "blocked" && verdict.kind === expected && !verdict.incoming && !verdict.hold
      ? { verdict: verdict.kind, handback, prior, ...transition }
      : null;
  }
  if (
    state === "ready" ||
    !verdict.hold ||
    (verdict.incoming && (state !== "blocked" || verdict.kind !== "needs-human"))
  ) {
    return null;
  }
  if (verdict.incoming && !["blocked", "proof", "maintainer_decision"].includes(verdict.hold)) {
    return null;
  }
  if (state === "needs-changes") {
    return { handback, prior, ...transition };
  }
  const ownership =
    REVIEW_STATUS.get(verdict.incoming) ??
    (decision && verdict.hold === "maintainer_decision" ? "legacy" : "unassigned");
  return { ownership, handback, prior, assignmentStart, hold: verdict.hold };
}

function reviewMarker(snapshot) {
  const latest = snapshot.comments
    .filter(
      (comment) =>
        trustedClawSweeper(comment) && comment.body.includes("<!-- clawsweeper-review-state:"),
    )
    .toSorted((a, b) => time(b.updated_at) - time(a.updated_at) || b.id - a.id)[0];
  if (
    !latest ||
    snapshot.edits?.some(
      (edit) => edit.commentId === latest.id && edit.editor?.id !== latest.user.id,
    )
  ) {
    return null;
  }
  const tail = latest.body
    .trimEnd()
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .slice(-4);
  const [stateLine, versionLine, itemLine] = tail.slice(-3);
  if (itemLine !== `<!-- clawsweeper-review item=${snapshot.pr.number} -->`) {
    return null;
  }
  const state =
    /^<!-- clawsweeper-review-state:(ready|blocked|needs-changes) item=([1-9]\d*) sha=([0-9a-f]{40}) v=1( hold=maintainer_decision)? -->$/.exec(
      stateLine,
    );
  const version =
    /^<!-- clawsweeper-review-version item=(?<item>[1-9]\d*) reviewed_at=(?<reviewed>\S+) sha=(?<head>[0-9a-f]{40})(?: source_revision=(?<source>\S+))? lease_owner=(?<owner>[\w./:@-]+) lease_comment_id=(?<lease>[1-9]\d*) v=1 -->$/.exec(
      versionLine,
    )?.groups;
  if (
    !state ||
    !version ||
    Number(state[2]) !== snapshot.pr.number ||
    state[2] !== version.item ||
    state[3] !== version.head ||
    !time(version.reviewed) ||
    version.owner === "unknown" ||
    !Number.isSafeInteger(Number(version.lease)) ||
    (state[4] && state[1] !== "blocked")
  ) {
    return null;
  }
  const assignment = reviewAssignment(tail.at(-4), version, state[1], state[4]);
  if (!assignment) {
    return null;
  }
  const history = reviewHistory(latest.body, version.head, time(version.reviewed));
  if (
    assignment.priorHead &&
    (assignment.priorHeadAt < time(snapshot.pr.created_at) ||
      (history.previousHead &&
        (history.previousHead !== assignment.priorHead ||
          history.previousHeadAt !== assignment.priorHeadAt)))
  ) {
    return null;
  }
  return {
    ...assignment,
    commentId: latest.id,
    reviews: history.reviews,
    previousHeadAt: history.previousHeadAt ?? assignment.priorHeadAt,
    publishedAt: time(latest.updated_at),
    original:
      !warningWasEdited(snapshot, latest) &&
      !latest.body.includes("<!-- clawsweeper-review-history "),
    state: state[1],
    head: state[3],
    decision: Boolean(state[4]),
    at: time(version.reviewed),
  };
}

const ISSUE_ROUTING = new Set([WAITING, ...ISSUE_HANDOFFS, ...REPORTER_STATUSES]);
const UNKNOWN_HANDOFF = { protection: "unknown-maintainer-handoff" };

function issueOwner(labels, released = 0, reporterAt = 0) {
  const waiting = labels.get(WAITING);
  const routes = ISSUE_HANDOFFS.filter(
    (name) => labels.has(name) && (!released || waiting > released || labels.get(name) > released),
  );
  if (waiting === undefined || !routes.length) {
    return {};
  }
  const since = Math.max(waiting, ...routes.map((name) => labels.get(name)));
  const reporter = REPORTER_STATUSES.filter((name) => labels.has(name));
  const requested = Math.max(reporterAt, ...reporter.map((name) => labels.get(name)));
  if (!waiting || !since || (reporter.length && !requested) || requested === since) {
    return UNKNOWN_HANDOFF;
  }
  if (requested > since) {
    return {};
  }
  return {
    since,
    task: routes.includes("clawsweeper:needs-product-decision") ? "product decision" : "review",
  };
}

function rewindRouting(pr, events, routing = ISSUE_ROUTING) {
  const labels = new Set(labelsOf(pr));
  for (const change of events.toReversed()) {
    const name = change.label?.name?.toLowerCase();
    if (!routing.has(name)) {
      continue;
    }
    if (change.event === "labeled") {
      labels.delete(name);
    } else if (change.event === "unlabeled") {
      labels.add(name);
    }
  }
  return [...labels];
}

function issueHandoff(snapshot) {
  const events = snapshot.timeline
    .filter(
      (entry) =>
        ["labeled", "unlabeled"].includes(entry.event) &&
        ISSUE_ROUTING.has(entry.label?.name?.toLowerCase()),
    )
    .toSorted((a, b) => time(a.created_at) - time(b.created_at));
  const current = labelsOf(snapshot.pr).filter((name) => ISSUE_ROUTING.has(name));
  if (!events.length && !current.length) {
    return {};
  }
  const labels = new Map(rewindRouting({ labels: current }, events).map((name) => [name, 0]));
  let owner = issueOwner(labels);
  let released = 0;
  let reporterAt = 0;
  for (const [at, changes] of Map.groupBy(events, (entry) => time(entry.created_at))) {
    if (!at) {
      return UNKNOWN_HANDOFF;
    }
    for (const event of changes) {
      const name = event.label.name.toLowerCase();
      if (event.event === "labeled") {
        labels.set(name, at);
        if (REPORTER_STATUSES.includes(name)) {
          reporterAt = at;
        }
      } else {
        labels.delete(name);
      }
    }
    const next = issueOwner(labels, released, reporterAt);
    if ((owner.task || owner.protection) && !next.task && !next.protection) {
      released = at;
    }
    owner = owner.task && next.task ? { ...next, since: owner.since } : next;
  }
  if (labels.size !== current.length || current.some((name) => !labels.has(name))) {
    return UNKNOWN_HANDOFF;
  }
  return owner.task || owner.protection ? owner : { released };
}

function reviewHistory(body, head, reviewedAt) {
  let before = reviewedAt;
  const history = body.split("<!-- clawsweeper-review-history v=1 total=").at(1);
  const entries = history?.split("</details>", 1)[0].trim().split(/\r?\n/).slice(1) ?? [];
  const reviews = [];
  for (const line of entries.toReversed()) {
    const entry = /^- reviewed (\S+) sha ([0-9a-f]{40}) :: (.+?) :: /.exec(line);
    const at = time(entry?.[1]);
    if (!entry || !at || at >= before) {
      break;
    }
    if (entry[2] !== head) {
      return { reviews, previousHead: entry[2], previousHeadAt: at };
    }
    reviews.push({
      at,
      ready: entry[3] === "passed.",
      blocked: entry[3] === "blocked before merge.",
      decision:
        entry[3] === "needs real behavior proof before merge."
          ? DECISION
          : entry[3] === "ready, awaiting a maintainer decision."
            ? WAITING
            : undefined,
      returned: entry[3].startsWith("needs changes"),
    });
    before = at;
  }
  return { reviews };
}

function assignedBySweeper(snapshot, status, at) {
  return snapshot.timeline.some(
    (entry) =>
      entry.event === "labeled" &&
      entry.actor?.id === CLAWSWEEPER &&
      entry.label?.name?.toLowerCase() === status &&
      time(entry.created_at) === at,
  );
}

function latestForcePush(snapshot, through = Infinity) {
  return snapshot.timeline.findLast(
    (entry) => entry.event === "head_ref_force_pushed" && time(entry.created_at) <= through,
  );
}

function confirmsAssignment(review, status) {
  return status === READY_FOR_MAINTAINER ? review.ready : review.decision === status;
}

function currentHeadWait(snapshot, marker, since, status, end = Infinity) {
  let start = reviewWaitStart(snapshot, marker, since, status, end);
  if (!snapshot.changeRequests?.length) {
    return start;
  }
  const confirmations = marker.reviews
    .filter((review) => confirmsAssignment(review, status))
    .map((review) => review.at);
  if (matchesHandoff(marker, status)) {
    confirmations.push(marker.at);
  } else if (typedOutgoing(snapshot, marker, status, since, end)) {
    confirmations.push(marker.prior);
  }
  const pushed = time(latestForcePush(snapshot, end)?.created_at);
  const initial = Math.min(
    start,
    ...confirmations.filter(
      (at) => at > pushed && at < start && reviewInInterval(snapshot, status, at, since),
    ),
  );
  for (const request of snapshot.changeRequests) {
    if (request.at <= initial || request.at > end) {
      continue;
    }
    const resumed = Math.min(
      request.resumed ? request.until : Infinity,
      ...confirmations.filter((at) => at > request.at),
    );
    if (Number.isFinite(resumed) && resumed <= end) {
      start = Math.max(start, resumed);
    }
  }
  return start;
}

function reviewWaitStart(snapshot, marker, since, status, end) {
  const pushed = time(latestForcePush(snapshot)?.created_at);
  const authorAt = labelTime(snapshot, AUTHOR_STATUSES, "labeled");
  let first = marker.at <= end && marker.state !== "needs-changes" ? marker.at : 0;
  const reviews = marker.reviews.filter((review) => review.at > pushed);
  const outgoing =
    marker.at > end && marker.prior > pushed && typedOutgoing(snapshot, marker, status, since, end);
  if (outgoing) {
    first = marker.prior;
  }
  if (
    !outgoing &&
    matchesHandoff(marker, status) &&
    marker.assignmentStart &&
    (status !== READY_FOR_MAINTAINER || marker.assignmentStart <= end)
  ) {
    const start = Math.max(since, marker.assignmentStart);
    const returned = Math.max(
      snapshot.changeRequestedAt > Math.min(marker.at, end) ? snapshot.changeRequestedAt : 0,
      authorAt,
      marker.handback === status ? marker.prior : 0,
    );
    if (
      start <= end &&
      marker.assignmentStart > pushed &&
      marker.assignmentStart >= time(snapshot.pr.created_at) &&
      returned < start &&
      (!marker.previousHeadAt || marker.assignmentStart > marker.previousHeadAt) &&
      !reviews.some(
        (review) =>
          review.at >= start &&
          (status === READY_FOR_MAINTAINER
            ? !review.ready
            : !review.blocked && review.decision !== status),
      )
    ) {
      if (status !== READY_FOR_MAINTAINER) {
        return start;
      }
      first = start;
    } else {
      return first ? Math.max(since, first) : end;
    }
  }
  if (status !== READY_FOR_MAINTAINER) {
    if (
      (outgoing || marker.ownership === status) &&
      assignedBySweeper(snapshot, status, since) &&
      (snapshot.changeRequestedAt ?? 0) <= since &&
      authorAt <= since
    ) {
      for (const review of reviews) {
        if (outgoing && review.at > marker.prior) {
          continue;
        }
        if (!review.blocked && !(outgoing && review.decision === status)) {
          break;
        }
        if (review.at <= since) {
          if (reviewInInterval(snapshot, status, review.at, since)) {
            return since;
          }
          break;
        }
      }
    }
    return first ? Math.max(since, first) : end;
  }
  const returned = Math.max(authorAt, snapshot.changeRequestedAt ?? 0);
  for (const review of reviews) {
    if (review.at > end) {
      continue;
    }
    if (
      review.at <= returned ||
      !review.ready ||
      !reviewInInterval(snapshot, status, review.at, since)
    ) {
      break;
    }
    first = first ? Math.min(first, review.at) : review.at;
  }
  return first ? Math.max(since, first) : end;
}

function typedOutgoing(snapshot, marker, status, applied, removed = Infinity) {
  return (
    marker.handback === status &&
    marker.prior >= time(snapshot.pr.created_at) &&
    marker.prior <= removed &&
    marker.at >= applied &&
    reviewInInterval(snapshot, status, marker.prior, applied)
  );
}

function reviewInInterval(snapshot, status, reviewed, applied) {
  if (reviewed >= applied) {
    return true;
  }
  return (
    assignedBySweeper(snapshot, status, applied) &&
    !snapshot.timeline.some(
      (entry) =>
        entry.event === "unlabeled" &&
        entry.label?.name?.toLowerCase() === status &&
        time(entry.created_at) >= reviewed &&
        time(entry.created_at) <= applied,
    )
  );
}

function contributorReturn(snapshot, marker, status, applied, removed = Infinity) {
  const confirming = marker.state === "needs-changes" && marker.at > applied;
  const outgoing = typedOutgoing(snapshot, marker, status, applied, removed);
  const history = confirming || outgoing ? marker.reviews : [];
  const latestWait = outgoing
    ? marker.prior
    : confirming
      ? history.find((review) => review.ready)?.at
      : marker.at;
  const after = Math.max(applied, latestWait ?? 0);
  const authorReturns = snapshot.timeline
    .filter(
      (entry) =>
        entry.event === "labeled" && AUTHOR_STATUSES.includes(entry.label?.name?.toLowerCase()),
    )
    .map((entry) => time(entry.created_at));
  const handbacks = authorReturns.filter((date) => date > after && date <= removed);
  if (
    snapshot.changeRequestedAt > (latestWait ?? applied) &&
    snapshot.changeRequestedAt <= removed
  ) {
    handbacks.push(snapshot.changeRequestedAt);
  }
  if (confirming) {
    handbacks.push(marker.at);
  }
  if (confirming || outgoing) {
    for (const review of history) {
      if (review.at <= after) {
        break;
      }
      if (review.returned) {
        handbacks.push(review.at);
      }
    }
  }
  return Math.min(removed, ...handbacks);
}

function matchesHandoff(marker, status) {
  return status === READY_FOR_MAINTAINER
    ? marker.state === "ready"
    : marker.state === "blocked" && (marker.ownership === status || marker.ownership === "legacy");
}

function headTransitionAt(snapshot, witnesses, after, through = Infinity) {
  const replaced = latestForcePush(snapshot, through);
  const pushed = time(replaced?.created_at);
  if (pushed > after && pushed <= through && replaced.commit_id === snapshot.pr.head.sha) {
    return pushed;
  }
  return witnesses.find(
    ({ attributed, at }) => attributed && at >= pushed && at > after && at <= through,
  )?.at;
}

function restoredHeadRelease(snapshot, witnesses, after, removed = Infinity) {
  const pushed = time(latestForcePush(snapshot)?.created_at);
  if (pushed <= after || pushed > removed) {
    return null;
  }
  const restored = headTransitionAt(snapshot, witnesses, after, removed);
  return restored ? { released: restored } : UNKNOWN_HANDOFF;
}

function newHeadRelease(snapshot, marker, status, applied, witnesses, removed = Infinity) {
  if (marker.head !== snapshot.pr.head.sha) {
    const witness = headTransitionAt(snapshot, witnesses, Math.max(applied, marker.at));
    return matchesHandoff(marker, status) &&
      marker.at <= removed &&
      reviewInInterval(snapshot, status, marker.at, applied) &&
      witness
      ? { released: witness }
      : UNKNOWN_HANDOFF;
  }
  if (
    marker.state !== "needs-changes" ||
    marker.handback ||
    !marker.reviews.every((review) => review.returned)
  ) {
    return null;
  }
  if (!marker.priorHeadAt) {
    return marker.previousHeadAt ? UNKNOWN_HANDOFF : null;
  }
  if (
    marker.priorStatus !== status ||
    marker.priorHeadAt > removed ||
    !reviewInInterval(snapshot, status, marker.priorHeadAt, applied)
  ) {
    return UNKNOWN_HANDOFF;
  }
  const firstReview = marker.reviews.at(-1)?.at ?? marker.at;
  const witness = headTransitionAt(
    snapshot,
    witnesses,
    Math.max(applied, marker.priorHeadAt),
    firstReview,
  );
  if (!witness) {
    return UNKNOWN_HANDOFF;
  }
  return restoredHeadRelease(snapshot, witnesses, firstReview) ?? { released: witness };
}

function assignedInInterval(snapshot, marker, status, applied, removed = Infinity) {
  return (
    typedOutgoing(snapshot, marker, status, applied, removed) ||
    (status === READY_FOR_MAINTAINER &&
      marker.reviews.some(
        (review) =>
          review.ready &&
          review.at <= removed &&
          reviewInInterval(snapshot, status, review.at, applied),
      ))
  );
}

function clearedPrHandoff(snapshot, removed, witnesses, marker, statuses = PR_HANDOFFS, after = 0) {
  if (!removed) {
    return {};
  }
  const events = snapshot.timeline
    .filter(
      (entry) =>
        statuses.includes(entry.label?.name?.toLowerCase()) && time(entry.created_at) <= removed,
    )
    .toSorted((a, b) => time(a.created_at) - time(b.created_at));
  const applied = new Map();
  const intervals = [];
  for (const event of events) {
    const status = event.label.name.toLowerCase();
    if (event.event === "labeled") {
      applied.set(status, event);
    } else if (event.event === "unlabeled") {
      const application = applied.get(status);
      intervals.push({
        event,
        status,
        applied: time(application?.created_at),
        bySweeper: application?.actor?.id === CLAWSWEEPER,
        manual:
          application?.actor?.type === "User" &&
          Number.isSafeInteger(application.actor.id) &&
          application.actor.id > 0,
      });
      applied.delete(status);
    }
  }
  let released = after;
  let overlap = Math.min(
    after || Infinity,
    ...Array.from(applied.values(), (entry) => time(entry.created_at)),
  );
  for (const interval of intervals.toReversed()) {
    const cleared = time(interval.event.created_at);
    if (cleared <= released && cleared < overlap) {
      break;
    }
    const outcome = removedInterval(snapshot, interval, witnesses, marker);
    if (
      outcome.protection &&
      cleared <= released &&
      interval.applied &&
      interval.applied < overlap &&
      interval.bySweeper &&
      interval.event.actor?.id === CLAWSWEEPER &&
      marker?.at >= overlap &&
      marker.at <= cleared &&
      PR_HANDOFFS.some(
        (status) =>
          status !== interval.status &&
          matchesHandoff(marker, status) &&
          assignedBySweeper(snapshot, status, overlap),
      )
    ) {
      continue;
    }
    if (outcome.protection) {
      return outcome;
    }
    if (outcome.released) {
      overlap = Math.min(overlap, interval.applied);
      released = Math.max(released, outcome.released);
    }
  }
  return released ? { released } : {};
}

function removedInterval(
  snapshot,
  { event, status, applied, manual, bySweeper },
  witnesses,
  marker,
) {
  const removed = time(event.created_at);
  if (!applied || applied >= removed) {
    return UNKNOWN_HANDOFF;
  }
  const humanReadyRemoval =
    status === READY_FOR_MAINTAINER &&
    event.actor?.type === "User" &&
    Number.isSafeInteger(event.actor.id) &&
    event.actor.id > 0;
  if (!marker) {
    return humanReadyRemoval &&
      !snapshot.comments.some(
        (comment) =>
          trustedClawSweeper(comment) && comment.body.includes("<!-- clawsweeper-review-version "),
      )
      ? { released: removed }
      : UNKNOWN_HANDOFF;
  }
  if (
    humanReadyRemoval &&
    (marker.state !== "ready" || marker.at < applied || marker.at > removed) &&
    marker.head === snapshot.pr.head.sha &&
    (!marker.previousHeadAt || marker.previousHeadAt < applied) &&
    !assignedInInterval(snapshot, marker, status, applied, removed) &&
    manual
  ) {
    return { released: removed };
  }
  const push = newHeadRelease(snapshot, marker, status, applied, witnesses, removed);
  if (push) {
    return push;
  }
  if (
    bySweeper &&
    marker.publishedAt &&
    ((marker.ownership === "unassigned" &&
      marker.original &&
      Math.max(marker.publishedAt, marker.at) <= applied) ||
      (marker.handback &&
        ((marker.state === "needs-changes" && marker.handback !== status) ||
          marker.ownership === "unassigned") &&
        Math.max(marker.at, marker.publishedAt) < applied))
  ) {
    return {};
  }
  const verified =
    matchesHandoff(marker, status) &&
    marker.at <= removed &&
    reviewInInterval(snapshot, status, marker.at, applied);
  if (verified || assignedInInterval(snapshot, marker, status, applied, removed)) {
    const restored =
      verified && restoredHeadRelease(snapshot, witnesses, Math.max(marker.at, applied), removed);
    const transferred =
      typedOutgoing(snapshot, marker, status, applied, removed) &&
      PR_HANDOFFS.some((name) => {
        if (name === status || !matchesHandoff(marker, name)) {
          return false;
        }
        const incoming = labelTime(snapshot, [name], "labeled");
        const cleared = labelTime(snapshot, [name], "unlabeled");
        return (
          incoming &&
          incoming <= removed &&
          cleared >= Math.max(incoming, marker.at) &&
          reviewInInterval(snapshot, name, marker.at, incoming)
        );
      });
    return {
      released: Math.min(
        transferred ? marker.at : removed,
        restored?.released ?? removed,
        contributorReturn(snapshot, marker, status, applied, removed),
      ),
    };
  }
  return UNKNOWN_HANDOFF;
}

function labelHandoff(snapshot, witnesses, marker = snapshot.pr.head && reviewMarker(snapshot)) {
  const { pr } = snapshot;
  if (!pr.head) {
    return issueHandoff(snapshot);
  }
  const handoff = prLabelHandoff(snapshot, witnesses, marker);
  if (!handoff.released) {
    return handoff;
  }
  const removed = labelTime(snapshot, PR_HANDOFFS, "unlabeled");
  if (!Number.isFinite(removed)) {
    return UNKNOWN_HANDOFF;
  }
  return removed
    ? clearedPrHandoff(snapshot, Infinity, witnesses, marker, PR_HANDOFFS, handoff.released)
    : handoff;
}

function prLabelHandoff(snapshot, witnesses, marker) {
  const { pr } = snapshot;
  const labels = labelsOf(pr);
  const active = PR_HANDOFFS.filter((name) => labels.includes(name));
  if (marker?.handback && marker.head === pr.head.sha && active.length <= 1) {
    const outgoing = [marker.handback];
    const applied = labelTime(snapshot, outgoing, "labeled");
    const cleared = active.includes(marker.handback)
      ? Infinity
      : labelTime(snapshot, outgoing, "unlabeled");
    if (
      marker.state === "needs-changes" &&
      cleared &&
      Number.isFinite(cleared) &&
      applied &&
      labelTime(snapshot, PR_HANDOFFS, "labeled") === applied &&
      typedOutgoing(snapshot, marker, marker.handback, applied, cleared)
    ) {
      const superseded = PR_HANDOFFS.every((status) => {
        if (
          status === marker.handback ||
          (!active.includes(status) && labelTime(snapshot, [status], "unlabeled") <= cleared)
        ) {
          return true;
        }
        const since = labelTime(snapshot, [status], "labeled");
        return (
          since &&
          assignedBySweeper(snapshot, status, since) &&
          assignedInInterval(snapshot, marker, status, since, applied)
        );
      });
      if (superseded) {
        return clearedPrHandoff(snapshot, cleared, witnesses, marker, outgoing);
      }
      if (active.length) {
        return UNKNOWN_HANDOFF;
      }
    }
    const incoming = PR_HANDOFFS.filter(
      (status) => status !== marker.handback && matchesHandoff(marker, status),
    );
    const removed = labelTime(snapshot, incoming, "unlabeled");
    if (
      active.every((name) => name === marker.handback) &&
      applied &&
      applied <= marker.at &&
      marker.at <= removed &&
      removed <= cleared &&
      typedOutgoing(snapshot, marker, marker.handback, applied, cleared)
    ) {
      return clearedPrHandoff(snapshot, removed, witnesses, marker, incoming);
    }
  }
  const released = labelTime(snapshot, active.length ? active : PR_HANDOFFS, "unlabeled");
  const unknown = UNKNOWN_HANDOFF;
  if (!Number.isFinite(released)) {
    return unknown;
  }
  if (!active.length) {
    const labeled = labelTime(snapshot, PR_HANDOFFS, "labeled");
    return labeled <= released ? clearedPrHandoff(snapshot, released, witnesses, marker) : unknown;
  }
  const [status] = active;
  const since = labelTime(snapshot, active, "labeled");
  if (active.length !== 1 || !since || released > since) {
    return status === READY_FOR_MAINTAINER ? { protection: "protected-label" } : unknown;
  }
  if (!marker?.at) {
    return unknown;
  }
  const matching =
    matchesHandoff(marker, status) && reviewInInterval(snapshot, status, marker.at, since);
  const outgoing = typedOutgoing(snapshot, marker, status, since);
  const reviewedAt = !matching && outgoing ? marker.prior : marker.at;
  const handoffAt = Math.max(since, reviewedAt);
  const push = newHeadRelease(snapshot, marker, status, since, witnesses);
  if (push) {
    return push;
  }
  if (!matching && !assignedInInterval(snapshot, marker, status, since)) {
    return unknown;
  }
  const returned = labelTime(snapshot, AUTHOR_STATUSES, "labeled");
  if (
    !Number.isFinite(returned) ||
    returned === handoffAt ||
    (!returned && labels.some((name) => AUTHOR_STATUSES.includes(name)))
  ) {
    return unknown;
  }
  if (returned > handoffAt) {
    return { released: Math.max(released, contributorReturn(snapshot, marker, status, since)) };
  }
  if (marker.state === "needs-changes") {
    return marker.at > since
      ? { released: Math.max(released, contributorReturn(snapshot, marker, status, since)) }
      : unknown;
  }
  if (snapshot.changeRequestedAt > reviewedAt) {
    return { released: Math.max(released, snapshot.changeRequestedAt) };
  }
  if (!matching) {
    const handback = outgoing ? contributorReturn(snapshot, marker, status, since) : Infinity;
    return Number.isFinite(handback) ? { released: Math.max(released, handback) } : unknown;
  }
  const restored = restoredHeadRelease(snapshot, witnesses, handoffAt);
  if (restored) {
    return restored;
  }
  return {
    since: currentHeadWait(snapshot, marker, since, status),
    task:
      status === DECISION ? "proof decision" : marker.decision ? "maintainer decision" : "review",
  };
}

function overlappingReviewStart(snapshot, marker, handoff) {
  const status = marker?.handback;
  if (
    !handoff.task ||
    !status ||
    marker.head !== snapshot.pr.head.sha ||
    labelsOf(snapshot.pr).includes(status)
  ) {
    return handoff.since;
  }
  const applied = labelTime(snapshot, [status], "labeled");
  const removed = labelTime(snapshot, [status], "unlabeled");
  const before = handoff.since - 1;
  if (
    !applied ||
    !removed ||
    applied >= before ||
    removed <= handoff.since ||
    marker.prior <= time(latestForcePush(snapshot)?.created_at) ||
    !typedOutgoing(snapshot, marker, status, applied, removed) ||
    !Number.isFinite(labelTime(snapshot, AUTHOR_STATUSES, "labeled")) ||
    contributorReturn(snapshot, marker, status, applied, before) < before
  ) {
    return handoff.since;
  }
  return Math.min(handoff.since, currentHeadWait(snapshot, marker, applied, status, before));
}

function waitTimes(snapshot, ci, handoff, marker) {
  let reviewStart = overlappingReviewStart(snapshot, marker, handoff);
  let since = reviewStart ?? Infinity;
  const intervals = [
    ...(ci.approvalIntervals ?? []),
    { since: ci.approvalSince, through: ci.released },
    { since: ci.since, through: Infinity },
  ].filter((interval) => interval.since > 0 && interval.through >= interval.since);
  for (const interval of intervals.toSorted((a, b) => b.since - a.since)) {
    if (interval.through >= since && interval.since < since) {
      const priorReview = reviewAtApproval(snapshot, marker, handoff, interval.since);
      since = priorReview ?? interval.since;
      reviewStart = priorReview ?? reviewStart;
    }
  }
  return { since, reviewStart };
}

function reviewAtApproval(snapshot, marker, handoff, approvalStart) {
  if (!handoff.task && (handoff.released ? handoff.released < approvalStart : !marker?.handback)) {
    return undefined;
  }
  if (!marker || marker.head !== snapshot.pr.head.sha) {
    return undefined;
  }
  const changeRequests = (snapshot.changeRequests ?? []).filter(({ at }) => at <= approvalStart);
  const changeRequestedAt = Math.max(
    0,
    ...changeRequests
      .filter(({ until }) => !until || until > approvalStart)
      .map((request) => request.at),
  );
  const timeline = snapshot.timeline.filter((entry) => time(entry.created_at) <= approvalStart);
  const labels = rewindRouting(
    snapshot.pr,
    snapshot.timeline.filter((entry) => time(entry.created_at) > approvalStart),
    new Set([...PR_HANDOFFS, ...AUTHOR_STATUSES]),
  );
  const historical = {
    ...snapshot,
    timeline,
    pr: { ...snapshot.pr, labels },
    changeRequestedAt,
    changeRequests,
  };
  if (marker.at > approvalStart) {
    const active = PR_HANDOFFS.filter((name) => labels.includes(name));
    if (active.length !== 1) {
      return undefined;
    }
    const applied = timeline.findLast(
      (event) => event.event === "labeled" && event.label?.name?.toLowerCase() === active[0],
    );
    const since = time(applied?.created_at);
    const outgoing = typedOutgoing(historical, marker, active[0], since, approvalStart);
    if (!handoff.task && !handoff.released && !outgoing) {
      return undefined;
    }
    const pushed = time(latestForcePush(historical)?.created_at);
    const reviewed = outgoing
      ? marker.prior
      : marker.reviews.find(
          (review) =>
            review.at > pushed &&
            review.at <= approvalStart &&
            confirmsAssignment(review, active[0]) &&
            reviewInInterval(historical, active[0], review.at, since),
        )?.at;
    const start = currentHeadWait(historical, marker, since, active[0], approvalStart);
    const assigned = Math.max(start, reviewed ?? 0);
    const confirmed =
      matchesHandoff(marker, active[0]) &&
      marker.assignmentStart >= since &&
      marker.assignmentStart <= approvalStart;
    const author = AUTHOR_STATUSES.filter((name) => labels.includes(name));
    const authorAt = labelTime({ timeline }, AUTHOR_STATUSES, "labeled");
    if (
      !since ||
      (start === approvalStart && !reviewed && !confirmed) ||
      (!outgoing && !confirmed && applied.actor?.id !== CLAWSWEEPER) ||
      !Number.isFinite(authorAt) ||
      (author.length && !authorAt) ||
      (authorAt && authorAt >= assigned) ||
      changeRequestedAt > (reviewed ?? (confirmed ? marker.assignmentStart : assigned))
    ) {
      return undefined;
    }
    return start;
  }
  const prior = labelHandoff(historical, []);
  return prior.task ? prior.since : undefined;
}

function activityAt(snapshot, witnesses, released, ignoredComment) {
  let latest = Math.max(humanActivityAt(snapshot, ignoredComment), released);
  const earliest = witnesses[0];
  if (earliest && earliest.source !== "warning-head") {
    latest = Math.max(latest, earliest.at);
  }
  return latest;
}

function executedCiProof(snapshot, statusesOnly = false) {
  const latestStatuses = new Map();
  for (const status of snapshot.statuses ?? []) {
    if (!latestStatuses.has(status.context)) {
      latestStatuses.set(status.context, status);
    }
  }
  return (
    [...latestStatuses.values()].some(
      (status) => CI_GATES.has(status.context) && status.state === "success",
    ) ||
    (!statusesOnly &&
      (snapshot.runs ?? []).some(
        (run) =>
          run.head_sha === (snapshot.pr.head?.sha ?? null) &&
          run.status === "completed" &&
          run.conclusion === "success" &&
          (CI_GATES.has(run.name) ||
            (snapshot.checkRollup === "SUCCESS" && PRODUCT_CHECKS.has(run.name))),
      ))
  );
}

export function verifiedReadyHandoff(snapshot, now = Date.now()) {
  const { pr } = snapshot;
  const labels = labelsOf(pr);
  if (pr.state !== "open" || pr.merged || pr.draft || !labels.includes(READY_FOR_MAINTAINER)) {
    return { state: "not-ready" };
  }
  if (snapshot.unstable || snapshot.historyProtection || snapshot.activityProtection) {
    return { state: "unknown", reason: "incomplete handoff evidence" };
  }
  if (
    labels.some(
      (label) =>
        AUTHOR_STATUSES.includes(label) ||
        ["security-review-required", "clawsweeper:needs-security-review"].includes(label),
    ) ||
    snapshot.changeRequestedAt ||
    snapshot.reviewDecision === "CHANGES_REQUESTED" ||
    securityProtection(snapshot.comments, pr)
  ) {
    return { state: "not-ready" };
  }
  const marker = reviewMarker(snapshot);
  if (marker?.head === pr.head.sha && marker.state !== "ready") {
    return { state: "not-ready" };
  }
  if (!marker || marker.head !== pr.head.sha || marker.verdict !== "pass") {
    return { state: "unknown", reason: "no authenticated current-head pass" };
  }
  const ci = snapshot.ci ?? ciHandoff(snapshot);
  if (ci.task) {
    return { state: "not-ready" };
  }
  if (
    ci.protection ||
    (ci.forkRun && ci.forkRun.status !== "completed") ||
    snapshot.checkRollup !== "SUCCESS" ||
    !executedCiProof(snapshot, true) ||
    ![null, "APPROVED", "REVIEW_REQUIRED"].includes(snapshot.reviewDecision)
  ) {
    return { state: "unknown", reason: "current checks or author review are unresolved" };
  }
  const handoff = labelHandoff(
    snapshot,
    headWitnesses(snapshot).toSorted((a, b) => a.at - b.at),
    marker,
  );
  if (
    handoff.task !== "review" ||
    !handoff.since ||
    handoff.since < time(pr.created_at) ||
    handoff.since > now ||
    marker.at > now
  ) {
    return { state: "unknown", reason: "no verified ready handoff" };
  }
  return { state: "ready", since: handoff.since };
}

function pendingHandoff(snapshot, witnesses) {
  const ci = snapshot.ci ?? ciHandoff(snapshot);
  const marker = snapshot.pr.head ? reviewMarker(snapshot) : null;
  const handoff = labelHandoff(snapshot, witnesses, marker);
  const { task } = ci.task ? ci : handoff;
  return {
    ci,
    handoff,
    marker,
    task,
    ...(task && waitTimes(snapshot, ci, handoff, marker)),
  };
}

export function verifiedMaintainerWait(snapshot, now) {
  const { pr } = snapshot;
  if (
    snapshot.unstable ||
    snapshot.historyProtection ||
    snapshot.activityProtection ||
    snapshot.unknownReviewer
  ) {
    return { state: "unknown" };
  }
  if (
    pr.state !== "open" ||
    pr.merged ||
    pr.draft ||
    snapshot.changeRequestedAt ||
    securityProtection(snapshot.comments, pr)
  ) {
    return { state: "not-ready" };
  }
  const observed = pendingHandoff(
    snapshot,
    headWitnesses(snapshot).toSorted((a, b) => a.at - b.at),
  );
  const { ci, handoff, marker, task, reviewStart } = observed;
  let { since } = observed;
  if (ci.protection) {
    return { state: "unknown" };
  }
  if (!task) {
    return { state: handoff.protection ? "unknown" : "not-ready" };
  }
  const authorAt = labelTime(snapshot, AUTHOR_STATUSES, "labeled");
  const activeAuthor = labelsOf(pr).some((label) => AUTHOR_STATUSES.includes(label));
  let renewed = reviewStart > authorAt ? reviewStart : handoff.since;
  if (!renewed && authorAt && handoff.released > Math.max(authorAt, ci.since)) {
    renewed = reviewAtApproval(snapshot, marker, handoff, handoff.released - 1);
    if (!renewed) {
      return { state: "unknown" };
    }
  }
  if (activeAuthor && !(authorAt && renewed > authorAt)) {
    return { state: "not-ready" };
  }
  if (ci.task || since < handoff.since) {
    const current = marker?.head === pr.head.sha ? marker : null;
    if (current?.state === "needs-changes") {
      return { state: "not-ready" };
    }
    const cleared = activeAuthor ? renewed : labelTime(snapshot, AUTHOR_STATUSES, "unlabeled");
    if (
      !Number.isFinite(authorAt) ||
      !Number.isFinite(cleared) ||
      (authorAt && cleared <= authorAt)
    ) {
      return { state: "unknown" };
    }
    if (authorAt) {
      const resumed = renewed > authorAt ? Math.min(renewed, cleared) : cleared;
      since = Math.max(since, resumed);
    }
    for (const request of snapshot.changeRequests) {
      if (request.resumed) {
        since = Math.max(since, request.until);
      }
    }
    const returned = current?.reviews.find((review) => review.returned)?.at;
    if (returned >= since) {
      since = Math.min(...[ci.since, handoff.since].filter((start) => start > returned));
      if (!Number.isFinite(since)) {
        return { state: "not-ready" };
      }
    }
  }
  if (!since || since < time(pr.created_at) || since > now || ci.since > now || marker?.at > now) {
    return { state: "unknown" };
  }
  for (const event of snapshot.timeline) {
    if (event.event === "reopened" || event.event === "ready_for_review") {
      const resumed = time(event.created_at);
      if (!resumed || resumed > now) {
        return { state: "unknown" };
      }
      since = Math.max(since, resumed);
    }
  }
  return {
    state: "ready",
    task:
      task === "review" && marker?.hold === "maintainer_decision" ? "maintainer decision" : task,
    since,
    runId: ci.runId,
    commentId: (reviewStart || renewed) && marker?.commentId,
  };
}

export function evaluateItem(snapshot, now = Date.now(), ignoredComment = null) {
  const { pr, comments } = snapshot;
  const head = pr.head?.sha ?? null;
  const kind = head ? "pull-request" : "issue";
  const policy = policyFor(pr, snapshot.ownershipProtection);
  const result = (action, reason, extra = {}) => ({
    number: pr.number,
    kind,
    head,
    lane: policy.lane,
    action,
    reason,
    ...extra,
  });
  if (snapshot.unstable) {
    return result("preserve", "changed-during-observation");
  }
  const protectedReason =
    cheapProtection(pr, "stale") ||
    (snapshot.ownershipProtection !== "maintainer-ownership" && snapshot.ownershipProtection) ||
    securityProtection(comments, pr) ||
    snapshot.historyProtection ||
    snapshot.activityProtection;
  if (protectedReason) {
    return result("preserve", protectedReason);
  }
  const witnesses = head ? headWitnesses(snapshot).toSorted((a, b) => a.at - b.at) : [];
  const { ci, handoff, task, since } = pendingHandoff(snapshot, witnesses);
  if (task) {
    return result("preserve", "maintainer-handoff", { task, since });
  }
  if (ci.protection || handoff.protection) {
    return result("preserve", ci.protection || handoff.protection);
  }
  if (executedCiProof(snapshot)) {
    return result("preserve", "executed-ci-proof");
  }
  const warning = latestWarning(snapshot);
  if (ci.forkRun) {
    return result("preserve", "unknown-ci-authorization");
  }
  const released = Math.max(ci.released ?? 0, handoff.released ?? 0);
  const activity = activityAt(snapshot, witnesses, released, ignoredComment);
  const eligibleAt = activity + policy.inactiveDays * DAY;
  if (now < eligibleAt) {
    return result(
      labelsOf(pr).includes("stale") ? "unmark" : "preserve",
      "human-or-head-activity",
      { eligibleAt: new Date(eligibleAt).toISOString() },
    );
  }
  if (!warning || warningWasEdited(snapshot, warning)) {
    if (head && !witnesses.length) {
      return result("preserve", "unknown-head-timing");
    }
    return result("warn", warning ? "edited-warning" : "initial-warning");
  }
  const warningAt = time(warning.created_at);
  if (activity >= warningAt || (released && warningAt < released + policy.inactiveDays * DAY)) {
    return result("warn", "activity-after-warning");
  }
  const closeAt = warningAt + policy.graceDays * DAY;
  if (now < closeAt) {
    return result("preserve", "warning-grace", {
      warning: warning.id,
      witness: head ? "warning-head" : "issue-notice",
      eligibleAt: new Date(closeAt).toISOString(),
    });
  }
  const currentBody = closeBody(pr, warning.id, activity);
  const legacyBody = head
    ? null
    : issueCloseBody(pr, warning.id, humanActivityAt(snapshot, ignoredComment), false);
  const ownClose = comments.findLast(
    (comment) =>
      trustedBarnacle(comment) &&
      (comment.body === currentBody || (legacyBody && comment.body === legacyBody)) &&
      time(comment.created_at) >= warningAt &&
      !warningWasEdited(snapshot, comment),
  );
  return result("close", "expired-warning", {
    warning: warning.id,
    witness: head ? "warning-head" : "issue-notice",
    closeComment: ownClose?.id,
    legacyClose: Boolean(ownClose && ownClose.body === legacyBody),
    activityAt: activity,
  });
}

export function selectScanSlice(items, checkpoint, limit) {
  const ordered = items.toSorted((a, b) => a.number - b.number);
  const remaining = ordered.filter((item) => item.number > (checkpoint ?? 0));
  const selected = remaining.slice(0, limit);
  return {
    selected,
    next: remaining.length > selected.length ? (selected.at(-1)?.number ?? checkpoint) : null,
  };
}

export async function auditRecentBugClosures({ github, context, now = Date.now, core = console }) {
  const io = reader(github, github, context, 4500);
  const cutoff = now() - 2 * DAY;
  const items = await io.repositoryIssues({
    state: "closed",
    labels: "bug",
    since: new Date(cutoff).toISOString(),
    sort: "updated",
    direction: "desc",
  });
  const violations = [];
  for (const item of items.filter(
    (candidate) => !candidate.pull_request && time(candidate.closed_at) >= cutoff,
  )) {
    const snapshot = await snapshotOf(github, github, io, item.number, "issue");
    const event = snapshot.timeline.findLast((entry) => entry.event === "closed");
    if (!BARNACLE.has(event?.actor?.id)) {
      continue;
    }
    const at = time(event.created_at);
    const closedIndex = snapshot.timeline.indexOf(event);
    const labels = rewindRouting(snapshot.pr, snapshot.timeline.slice(closedIndex + 1));
    const past = {
      ...snapshot,
      pr: { ...snapshot.pr, labels },
      comments: snapshot.comments.filter((comment) => time(comment.created_at) <= at),
      timeline: snapshot.timeline.slice(0, closedIndex),
      edits: snapshot.edits.filter((edit) => time(edit.editedAt) <= at),
    };
    if (hasVerifiedResponseClosure(snapshot, event)) {
      continue;
    }
    const policy = policyFor(past.pr, past.ownershipProtection);
    const warning = latestWarning(past);
    const human = humanActivityAt(past);
    const receipt =
      warning &&
      past.comments.findLast(
        (comment) =>
          trustedBarnacle(comment) &&
          comment.body.includes("<!-- barnacle-close:") &&
          time(comment.created_at) >= time(warning.created_at),
      );
    const legacy = receipt && receipt.body === issueCloseBody(item, warning.id, human, false);
    const handoff = legacy ? {} : labelHandoff(past, []);
    const activity = Math.max(human, handoff.released ?? 0);
    if (
      snapshot.pr.state_reason !== "not_planned" ||
      snapshot.pr.closed_by?.id !== event.actor.id ||
      snapshot.activityProtection ||
      handoff.protection ||
      handoff.task ||
      !warning ||
      warningWasEdited(snapshot, warning) ||
      !receipt ||
      warningWasEdited(snapshot, receipt) ||
      (!legacy && receipt.body !== closeBody(item, warning.id, activity)) ||
      time(warning.created_at) < activity + policy.inactiveDays * DAY ||
      at < time(warning.created_at) + policy.graceDays * DAY ||
      !labelsOf(item).includes("bug") ||
      !labelsOf(past.pr).includes("bug")
    ) {
      violations.push(item.number);
    }
  }
  if (violations.length) {
    throw new Error(`Unauthenticated or premature Barnacle bug closures: ${violations.join(", ")}`);
  }
  core.info(`Audited ${items.length} recent closed bug reports; closure-policy receipts verified`);
  return { inspected: items.length, violations };
}

function sameDecision(left, right) {
  return (
    left.action === right.action &&
    left.head === right.head &&
    left.warning === right.warning &&
    left.lane === right.lane &&
    left.closeComment === right.closeComment &&
    left.legacyClose === right.legacyClose
  );
}

async function mutate(github, checksGithub, mutationGithub, expectedAppId, io, decision, now) {
  const before = io.usage();
  const fresh = await snapshotOf(github, checksGithub, io, decision.number, decision.kind);
  const checked = evaluateItem(fresh, now());
  if (!sameDecision(decision, checked)) {
    return { ...checked, action: "preserve", reason: "changed-before-mutation" };
  }
  const after = io.usage();
  io.reserve({
    app: 2 * (after.app - before.app) + 12,
    checks: 2 * (after.checks - before.checks) + 2,
    graphql: 2 * (after.graphql - before.graphql) + 2,
  });
  const progress = {
    number: decision.number,
    head: decision.head,
    attempted: Boolean(checked.closeComment),
    commentId: checked.closeComment,
    closed: false,
  };
  const write = async (method, params) => {
    progress.attempted = true;
    return io.call(method, params);
  };
  const validComment = (comment, body, existing = false) =>
    comment.body === body &&
    comment.created_at === comment.updated_at &&
    trustedBarnacle(comment) &&
    (existing || comment.performed_via_github_app.id === expectedAppId);
  const base = { issue_number: decision.number };
  try {
    if (decision.action === "unmark") {
      await write(mutationGithub.rest.issues.removeLabel, { ...base, name: "stale" });
    } else if (decision.action === "warn") {
      const body = noticeBody(fresh.pr, fresh.ownershipProtection);
      const { data: comment } = await write(mutationGithub.rest.issues.createComment, {
        ...base,
        body,
      });
      progress.commentId = comment.id;
      const { data: stored } = await io.call(github.rest.issues.getComment, {
        comment_id: comment.id,
      });
      if (!validComment(stored, body)) {
        throw new Error("Warning readback mismatch");
      }
      const afterWarning = await snapshotAfterComment(
        stored,
        github,
        checksGithub,
        io,
        decision.number,
        decision.kind,
      );
      const afterDecision = evaluateItem(afterWarning, now());
      if (
        afterDecision.head !== decision.head ||
        afterDecision.reason !== "warning-grace" ||
        afterDecision.warning !== stored.id
      ) {
        throw new Error(`changed-after-warning: ${afterDecision.reason}`);
      }
      try {
        await write(mutationGithub.rest.issues.addLabels, { ...base, labels: ["stale"] });
      } catch (error) {
        if (error.status !== 422 || !error.message.includes("cannot have more than 100 labels")) {
          throw error;
        }
        return { ...decision, reason: "label-capacity", commentId: progress.commentId };
      }
    } else if (decision.action === "close") {
      let commentId = checked.closeComment;
      if (!commentId) {
        const { data: comment } = await write(mutationGithub.rest.issues.createComment, {
          ...base,
          body: closeBody(fresh.pr, checked.warning, checked.activityAt),
        });
        commentId = comment.id;
      }
      progress.commentId = commentId;
      const { data: stored } = await io.call(github.rest.issues.getComment, {
        comment_id: commentId,
      });
      if (
        stored.id !== commentId ||
        !validComment(
          stored,
          checked.legacyClose
            ? issueCloseBody(fresh.pr, checked.warning, humanActivityAt(fresh), false)
            : closeBody(fresh.pr, checked.warning, checked.activityAt),
          Boolean(checked.closeComment),
        )
      ) {
        throw new Error("Close comment readback mismatch");
      }
      const final = evaluateItem(
        await snapshotAfterComment(
          stored,
          github,
          checksGithub,
          io,
          decision.number,
          decision.kind,
        ),
        now(),
        commentId,
      );
      if (!sameDecision({ ...checked, closeComment: commentId }, final)) {
        throw new Error(`changed-before-close: ${final.reason}`);
      }
      io.reserve({ app: 3 });
      const { data: closed } = decision.head
        ? await write(mutationGithub.rest.pulls.update, {
            pull_number: decision.number,
            state: "closed",
          })
        : await write(mutationGithub.rest.issues.update, {
            issue_number: decision.number,
            state: "closed",
            state_reason: "not_planned",
          });
      progress.closed = closed.state === "closed";
      if (!progress.closed) {
        throw new Error("Closure response did not confirm closed state");
      }
      const { data: terminal } = await io.call(
        decision.head ? github.rest.pulls.get : github.rest.issues.get,
        decision.head ? { pull_number: decision.number } : base,
      );
      const { data: issue } = await io.call(github.rest.issues.get, base);
      const actor = [...BARNACLE].find(([, app]) => app === expectedAppId)?.[0];
      if (
        terminal.state !== "closed" ||
        terminal.merged ||
        (terminal.head?.sha ?? null) !== decision.head ||
        (!decision.head && issue.state_reason !== "not_planned") ||
        issue.closed_by?.id !== actor
      ) {
        throw new Error("Closure readback or actor mismatch");
      }
    }
    return { ...decision, commentId: progress.commentId };
  } catch (cause) {
    if (!progress.attempted) {
      throw cause;
    }
    throw Object.assign(
      new Error(`Unfinished PR mutation ${JSON.stringify(progress)}: ${cause.message}`),
      { code: "STALE_PR_MUTATION", progress },
    );
  }
}

function maintainerQueue(decisions, now) {
  const queue = new Map();
  for (const { number, kind, task, since } of decisions) {
    if (!task) {
      continue;
    }
    const weeks = Math.floor((now - since) / (7 * DAY));
    if (weeks >= 1) {
      queue.set(number, {
        number,
        kind,
        task,
        since: new Date(since).toISOString(),
        due: new Date(since + weeks * 7 * DAY).toISOString(),
        priority: weeks === 1 ? "remind" : "escalate",
      });
    }
  }
  return [...queue.values()].toSorted(
    (a, b) => a.since.localeCompare(b.since) || a.number - b.number,
  );
}

export async function runStaleLifecycle({
  github,
  checksGithub,
  mutationGithub,
  expectedAppId,
  context,
  core = console,
  dryRun = true,
  targets = [],
  maxClosures = 50,
  detailLimit = 350,
  cursorPath,
  now = Date.now,
  includeIssues = false,
  includePrs = true,
  targetKind = "pull-request",
}) {
  if (
    !github ||
    !checksGithub ||
    (!dryRun && (!mutationGithub || ![...BARNACLE.values()].includes(expectedAppId)))
  ) {
    throw new Error(
      "Explicit app reader, checks reader and live Barnacle writer identity are required",
    );
  }
  const io = reader(github, checksGithub, context, 4500);
  if (
    !Number.isSafeInteger(maxClosures) ||
    maxClosures < 0 ||
    maxClosures > 50 ||
    !Number.isSafeInteger(detailLimit) ||
    detailLimit < 1 ||
    detailLimit > 350
  ) {
    throw new Error("Invalid stale PR run bounds");
  }
  if (targets.length > 1000 || targets.some((id) => !Number.isSafeInteger(id) || id <= 0)) {
    throw new Error("Invalid PR targets (maximum 1000 positive PR numbers)");
  }
  await io.init();
  core.info(`Initial API quotas ${JSON.stringify(io.quotas())}`);
  const exact = targets.length > 0;
  let checkpoint = null;
  if (!exact && !dryRun && cursorPath) {
    try {
      checkpoint = JSON.parse(await readFile(cursorPath, "utf8")).lastNumber;
    } catch (error) {
      if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) {
        throw error;
      }
    }
    if (!Number.isSafeInteger(checkpoint) || checkpoint < 0) {
      checkpoint = null;
    }
  }
  const metadataStart = io.count();
  const openMetadataRequestLimit = 200;
  const items = exact
    ? []
    : [
        ...(includePrs
          ? (
              await io.pages(github.rest.pulls.list, {
                state: "open",
                sort: "created",
                direction: "asc",
              })
            ).map((pr) => Object.assign({}, pr, { kind: "pull-request" }))
          : []),
        ...(includeIssues
          ? (
              await io.repositoryIssues(
                { state: "open", sort: "created", direction: "asc" },
                openMetadataRequestLimit - (io.count() - metadataStart),
              )
            )
              .filter((item) => !item.pull_request)
              .map((issue) => Object.assign({}, issue, { kind: "issue" }))
          : []),
      ];
  for (const number of exact ? [...new Set(targets)] : []) {
    const kind =
      targetKind === "auto"
        ? (await io.call(github.rest.issues.get, { issue_number: number })).data.pull_request
          ? "pull-request"
          : "issue"
        : targetKind;
    if ((kind === "issue" && includeIssues) || (kind === "pull-request" && includePrs)) {
      items.push({ number, kind });
    }
  }
  const metadataRequests = io.count() - metadataStart;
  const candidates = exact
    ? items
    : items.filter((item) => {
        if (cheapProtection(item, "stale")) {
          return false;
        }
        const canWait = item.kind === "pull-request" || labelsOf(item).includes(WAITING);
        return now() >= time(item.created_at) + (canWait ? 7 : policyFor(item).inactiveDays) * DAY;
      });
  const slice = selectScanSlice(candidates, checkpoint, exact ? targets.length : detailLimit);
  const decisions = [];
  let closed = 0;
  let lastNumber = checkpoint;
  let exhausted = false;
  let failedTarget;
  /** @type {Error[]} */
  const failures = [];
  try {
    for (const item of slice.selected) {
      failedTarget = item.number;
      try {
        let decision = evaluateItem(
          await snapshotOf(github, checksGithub, io, item.number, item.kind),
          now(),
        );
        if (
          !dryRun &&
          decision.action !== "preserve" &&
          (decision.action !== "close" || closed < maxClosures)
        ) {
          decision = await mutate(
            github,
            checksGithub,
            mutationGithub,
            expectedAppId,
            io,
            decision,
            now,
          );
          if (decision.action === "close") {
            closed++;
          }
        } else if (!dryRun && decision.action === "close") {
          break;
        }
        decisions.push(decision);
        lastNumber = item.number;
        core.info(JSON.stringify(decision));
      } catch (error) {
        if (error.code === "STALE_PR_BUDGET") {
          core.warning?.(error.message);
          exhausted = true;
          break;
        }
        if (error.code === "STALE_PR_MUTATION") {
          closed += Number(error.progress.closed);
          decisions.push({
            ...error.progress,
            action: "preserve",
            reason: "mutation-verification-incomplete",
          });
        }
        throw error;
      }
    }
    failedTarget = undefined;
  } catch (error) {
    failures.push(error);
  }
  const next =
    failures.length === 0 && !exhausted && decisions.length === slice.selected.length
      ? slice.next
      : lastNumber;
  let checkpointWritten = false;
  if (!exact && !dryRun && cursorPath && (failures.length === 0 || lastNumber !== checkpoint)) {
    try {
      await mkdir(dirname(cursorPath), { recursive: true });
      await writeFile(cursorPath, JSON.stringify({ lastNumber: next }) + "\n");
      checkpointWritten = true;
      core.setOutput?.("checkpoint-written", "true");
    } catch (error) {
      failures.push(error);
    }
  }
  const summary = {
    dryRun,
    exact,
    totalOpen: items.length,
    metadataRequests,
    requests: io.count(),
    resourceUsage: io.usage(),
    quotas: io.quotas(),
    considered: decisions.length,
    maintainerQueue: maintainerQueue(decisions, now()),
    closed,
    remainingClosures: Math.max(0, maxClosures - closed),
    checkpoint,
    next,
    checkpointWritten,
    exhausted,
    unfinished: failures.length > 0,
    failedTarget,
    failures: failures.map((error) => error.message),
  };
  core.info(`Stale issue/PR scan ${JSON.stringify(summary)}`);
  try {
    if (core.summary) {
      const { maintainerQueue: queue, ...scan } = summary;
      if (queue.length) {
        core.summary
          .addHeading("Maintainer handoffs in this scan")
          .addTable([
            ["Item", "Next action", "Waiting since", "Weekly reminder", "Priority"],
            ...queue.map(({ number, kind, task, since, due, priority }) => [
              `<a href="https://github.com/${context.repo.owner}/${context.repo.repo}/issues/${number}">${kind} #${number}</a>`,
              task,
              since.slice(0, 10),
              due.slice(0, 10),
              priority,
            ]),
          ]);
      }
      await core.summary
        .addHeading("Barnacle issue/PR lifecycle")
        .addCodeBlock(JSON.stringify({ ...scan, decisions }, null, 2), "json")
        .write();
    }
  } catch (error) {
    failures.push(error);
  }
  for (const error of failures) {
    core.error?.(error.message);
  }
  if (failures.length > 1) {
    throw new AggregateError(failures, failures.map((error) => error.message).join("; "), {
      cause: failures[0],
    });
  }
  if (failures.length === 1) {
    throw failures[0];
  }
  return { ...summary, decisions };
}

import {
  canRetainOmittedActionsJob,
  verifiedActionsAttempt,
  workflowAttemptMatches,
} from "./actions-attempt.mjs";
import {
  CLAWSWEEPER,
  GITHUB_ACTIONS_BOT,
  READY_FOR_MAINTAINER,
  WAITING,
  DECISION,
  labelsOf,
  trustedClawSweeper,
  sourceMatches,
  securityProtection,
  time,
} from "./barnacle-state.mjs";
import { securityReviewContracts, securityReviewDecision } from "./guard-review.mjs";

const QUOTA_BLOCKING_LABELS = new Set([
  WAITING,
  DECISION,
  "status: ⏳ waiting on author",
  "status: 🛠️ actively grinding",
  "status: 📣 needs proof",
  "status: 🔁 re-review loop",
  "security-review-required",
  "clawsweeper:needs-security-review",
]);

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
  return { ownership, handback, prior, assignmentStart };
}

export function reviewMarker(snapshot) {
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
    reviews: history.reviews,
    previousHeadAt: history.previousHeadAt ?? assignment.priorHeadAt,
    publishedAt: time(latest.updated_at),
    original:
      !(
        latest.created_at !== latest.updated_at ||
        snapshot.edits?.some((edit) => edit.commentId === latest.id)
      ) && !latest.body.includes("<!-- clawsweeper-review-history "),
    state: state[1],
    head: state[3],
    decision: Boolean(state[4]),
    at: time(version.reviewed),
  };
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

export function quotaIneligibility(pr) {
  if (pr.state !== "open" || pr.merged || pr.draft) {
    return "closed-or-draft";
  }
  if (pr.mergeable === false) {
    return "merge-conflict";
  }
  const labels = labelsOf(pr);
  if (!labels.includes(READY_FOR_MAINTAINER)) {
    return "not-handed-off";
  }
  if (labels.some((name) => QUOTA_BLOCKING_LABELS.has(name))) {
    return "outstanding-action";
  }
  return null;
}

export function isOwnedClawSweeperAcknowledgement(snapshot, comment) {
  if (
    !trustedClawSweeper(comment) ||
    typeof comment.body !== "string" ||
    !Array.isArray(snapshot.edits)
  ) {
    return false;
  }
  const acknowledgement =
    /^<!-- clawsweeper-(?:command-ack:([1-9]\d*)|pr-ack:[\w-]+ item=([1-9]\d*)) -->/.exec(
      comment.body.trimStart(),
    );
  return Boolean(
    acknowledgement &&
    (!acknowledgement[2] || Number(acknowledgement[2]) === snapshot.pr.number) &&
    !snapshot.edits.some(
      (edit) => edit.commentId === comment.id && edit.editor?.id !== comment.user.id,
    ),
  );
}

function isOwnedSecurityReviewNotice(snapshot, comment) {
  return (
    snapshot.comments.includes(comment) &&
    comment.user?.id === GITHUB_ACTIONS_BOT &&
    comment.user.login === "github-actions[bot]" &&
    comment.user.type === "Bot" &&
    typeof comment.body === "string" &&
    Array.isArray(snapshot.edits) &&
    Object.values(securityReviewContracts).some(
      (contract) =>
        contract.commentMarker && comment.body.startsWith(`${contract.commentMarker}\n`),
    ) &&
    !snapshot.edits.some(
      (edit) => edit.commentId === comment.id && edit.editor?.id !== GITHUB_ACTIONS_BOT,
    )
  );
}

export function quotaReadiness(snapshot, now = Date.now()) {
  const { pr } = snapshot;
  const no = (reason) => ({ state: "not-ready", reason });
  const ineligible = quotaIneligibility(pr);
  if (ineligible) {
    return no(ineligible);
  }
  if (Number.isFinite(snapshot.changeRequestedAt) && snapshot.changeRequestedAt > 0) {
    return no("changes-requested");
  }
  if (snapshot.securityApprovalMissing) {
    return no("security-approval-required");
  }
  if (snapshot.requiresConversationResolution && snapshot.reviewThreadsResolved === false) {
    return no("unresolved-review-threads");
  }
  const security = securityProtection(snapshot.comments, pr);
  if (security) {
    return security === "security-review-required"
      ? no("security-held")
      : { state: "unknown", reason: security };
  }
  if (snapshot.strictChecks && snapshot.baseUpToDate === false) {
    return no("base-update-required");
  }
  if (snapshot.unstable || snapshot.historyProtection || snapshot.activityProtection) {
    return { state: "unknown", reason: "incomplete-handoff-evidence" };
  }
  const assignments = snapshot.timeline.filter(
    (event) =>
      ["labeled", "unlabeled"].includes(event.event) && event.label?.name === READY_FOR_MAINTAINER,
  );
  if (
    assignments.some(
      (event) =>
        !time(event.created_at) ||
        time(event.created_at) < time(pr.created_at) ||
        time(event.created_at) > now,
    )
  ) {
    return { state: "unknown", reason: "unverified-handoff" };
  }
  const assignment = assignments
    .toSorted((a, b) => time(a.created_at) - time(b.created_at) || a.id - b.id)
    .at(-1);
  if (
    assignment?.event !== "labeled" ||
    !Number.isSafeInteger(assignment.actor?.id) ||
    assignment.actor.id <= 0
  ) {
    return { state: "unknown", reason: "unverified-handoff" };
  }
  if (assignment.actor.id !== CLAWSWEEPER) {
    return no("unverified-handoff");
  }
  if (!Number.isFinite(snapshot.lastCommentDeletedAt)) {
    return { state: "unknown", reason: "unknown-comment-deletion-history" };
  }
  const marker = reviewMarker(snapshot);
  if (!marker) {
    return {
      state: "unknown",
      reason:
        snapshot.lastCommentDeletedAt > 0 ? "review-comment-deleted" : "unverified-current-review",
    };
  }
  if (
    marker.at < time(pr.created_at) ||
    marker.at > now ||
    Math.floor(marker.publishedAt / 1000) < Math.floor(marker.at / 1000) ||
    marker.publishedAt > now
  ) {
    return { state: "unknown", reason: "invalid-review-time" };
  }
  if (
    snapshot.comments.some((comment) => {
      if (!trustedClawSweeper(comment) || comment.body.includes("<!-- clawsweeper-review-state:")) {
        return false;
      }
      const edits = snapshot.edits.filter((edit) => edit.commentId === comment.id);
      if (comment.created_at === comment.updated_at && !edits.length) {
        return false;
      }
      if (isOwnedClawSweeperAcknowledgement(snapshot, comment)) {
        return false;
      }
      return (
        !time(comment.updated_at) ||
        Math.max(time(comment.updated_at), ...edits.map((edit) => time(edit.editedAt))) >=
          marker.publishedAt
      );
    })
  ) {
    return { state: "unknown", reason: "possibly-superseding-review-edit" };
  }
  if (snapshot.lastCommentDeletedAt > marker.at) {
    return { state: "unknown", reason: "proof-comment-deleted-after-review" };
  }
  if (marker.state !== "ready" || marker.head !== pr.head.sha) {
    return no("unverified-current-review");
  }
  if (marker.verdict !== "pass") {
    return { state: "unknown", reason: "unverified-current-proof" };
  }
  const proofEdits = [
    ...(snapshot.bodyEditedAt != null ? [time(snapshot.bodyEditedAt)] : []),
    ...[...snapshot.comments, ...snapshot.reviewComments]
      .filter(
        (comment) =>
          !trustedClawSweeper(comment) &&
          !isOwnedSecurityReviewNotice(snapshot, comment) &&
          time(comment.created_at) <= marker.at &&
          comment.created_at !== comment.updated_at,
      )
      .map((comment) => time(comment.updated_at)),
    ...snapshot.reviews
      .filter(
        (review) =>
          review.state !== "PENDING" &&
          review.lastEditedAt != null &&
          (!time(review.submittedAt) || time(review.submittedAt) <= marker.at),
      )
      .map((review) => time(review.lastEditedAt)),
  ];
  if (proofEdits.some((editedAt) => !editedAt || editedAt > marker.at)) {
    return { state: "unknown", reason: "proof-edited-after-review" };
  }
  const { baseChangedAt } = snapshot;
  if (!Number.isFinite(baseChangedAt)) {
    return { state: "unknown", reason: "unknown-base-change" };
  }
  if (marker.at < baseChangedAt) {
    return no("review-before-base-change");
  }
  const forcePushedAt = Math.max(
    0,
    ...snapshot.timeline
      .filter((event) => event.event === "head_ref_force_pushed")
      .map((event) => time(event.created_at)),
  );
  if (marker.at <= forcePushedAt) {
    return no("review-before-force-push");
  }
  if (!pr.base?.ref || !Number.isSafeInteger(pr.base.repo?.id)) {
    return { state: "unknown", reason: "unverified-pr-base" };
  }
  if (snapshot.ci?.protection) {
    return { state: "unknown", reason: snapshot.ci.protection };
  }
  const ciRun = quotaCiRun(snapshot);
  if (!ciRun) {
    return { state: "unknown", reason: "unverified-ci-context" };
  }
  if (!ciRun.status || (ciRun.status === "completed" && !ciRun.conclusion)) {
    return { state: "unknown", reason: "incomplete-ci-result" };
  }
  if (ciRun.status !== "completed" || ciRun.conclusion === "action_required") {
    return no("ci-not-passing");
  }
  const gate = snapshot.runs
    .filter(
      (check) =>
        check.name === "openclaw/ci-gate" &&
        check.head_sha === pr.head.sha &&
        check.app?.slug === "github-actions" &&
        check.check_suite?.id === ciRun.check_suite_id,
    )
    .toSorted((a, b) => b.id - a.id)[0];
  if (!gate) {
    return { state: "unknown", reason: "missing-ci-gate-evidence" };
  }
  if (
    !Number.isSafeInteger(gate.id) ||
    gate.id <= 0 ||
    !gate.status ||
    (gate.status === "completed" && !gate.conclusion)
  ) {
    return { state: "unknown", reason: "incomplete-ci-gate-result" };
  }
  const gateAttempt = requiredActionsAttempt(snapshot, gate, ciRun);
  if (gateAttempt) {
    return gateAttempt;
  }
  if (gate.status !== "completed" || gate.conclusion !== "success") {
    return no("ci-gate-not-passing");
  }
  const required = requiredQuotaChecks(snapshot, gate, baseChangedAt, ciRun, now);
  if (required.state !== "ready") {
    return required;
  }
  const interruptedAt = Math.max(
    baseChangedAt,
    forcePushedAt,
    snapshot.lastCommentDeletedAt,
    ...proofEdits,
    marker.previousHeadAt ?? 0,
    marker.handback === READY_FOR_MAINTAINER ? marker.prior : 0,
    ...(snapshot.changeRequests ?? []).map((request) => request.until || request.at),
    ...snapshot.timeline
      .filter(
        (event) =>
          ["closed", "reopened", "convert_to_draft", "ready_for_review"].includes(event.event) ||
          (["labeled", "unlabeled"].includes(event.event) &&
            QUOTA_BLOCKING_LABELS.has(event.label?.name?.toLowerCase())),
      )
      .map((event) => time(event.created_at)),
  );
  let since = marker.at;
  for (const review of marker.reviews) {
    if (!review.ready || review.at <= interruptedAt) {
      break;
    }
    since = review.at;
  }
  const assigned = Math.max(time(assignment.created_at), marker.assignmentStart || 0);
  if (
    marker.assignmentStart >= time(pr.created_at) &&
    assigned > interruptedAt &&
    !marker.reviews.some((review) => review.at >= assigned && !review.ready)
  ) {
    since = Math.min(since, assigned);
  }
  since = Math.max(
    since,
    time(assignment.created_at),
    interruptedAt,
    required.since,
    snapshot.securityApprovalSince ?? 0,
  );
  return { state: "ready", since };
}

export function quotaCiRun(snapshot) {
  const { pr } = snapshot;
  const { baseChangedAt } = snapshot;
  const matching = snapshot.workflowRuns.filter(
    (run) =>
      run.path?.split("@", 1)[0] === ".github/workflows/ci.yml" &&
      run.head_sha === pr.head.sha &&
      sourceMatches(pr, run),
  );
  if (matching.some((run) => typeof run.event !== "string")) {
    return undefined;
  }
  const candidates = matching.filter(
    (run) =>
      run.event === "pull_request" &&
      !(run.status === "completed" && run.conclusion === "skipped") &&
      Number.isSafeInteger(run.id) &&
      run.id > 0 &&
      Number.isSafeInteger(run.check_suite_id) &&
      run.check_suite_id > 0 &&
      time(run.created_at) &&
      time(run.created_at) >= baseChangedAt &&
      (run.pull_requests?.some(
        (item) =>
          item.number === pr.number &&
          item.head?.sha === pr.head.sha &&
          item.base?.ref === pr.base.ref &&
          item.base?.repo?.id === pr.base.repo.id,
      ) ||
        (Array.isArray(run.pull_requests) &&
          run.pull_requests.length === 0 &&
          time(run.created_at) >= time(pr.created_at))),
  );
  const selected = latestWorkflowRun(candidates);
  return selected && (selected.pull_requests.length > 0 || snapshot.uniqueSource === true)
    ? selected
    : undefined;
}

function latestWorkflowRun(runs) {
  if (runs.some((run) => !Number.isSafeInteger(run.run_number) || run.run_number <= 0)) {
    return undefined;
  }
  return runs.toSorted((a, b) => b.run_number - a.run_number)[0];
}

function requiredActionsAttempt(snapshot, check, selectedRun) {
  let run = selectedRun;
  const unknown = () => ({
    state: "unknown",
    reason: `unverified-required-check-attempt:${check.name}`,
  });
  const request = (attempt) => ({
    ...unknown(),
    requiredActionsRun: selectedRun,
    requiredActionsAttempt: attempt,
  });
  for (;;) {
    const jobs = snapshot.requiredCheckJobs?.get(`${run.id}:${run.run_attempt}`);
    if (!Array.isArray(jobs)) {
      return request(run.run_attempt);
    }
    if (jobs.some((job) => job.name === check.name)) {
      return verifiedActionsAttempt(check, run, jobs) ? null : unknown();
    }
    if (!canRetainOmittedActionsJob(run, jobs)) {
      return unknown();
    }
    const attempt = run.run_attempt - 1;
    run = snapshot.requiredWorkflowAttempts?.get(`${run.id}:${attempt}`);
    if (!run) {
      return request(attempt);
    }
    if (!workflowAttemptMatches(run, selectedRun, attempt)) {
      return unknown();
    }
  }
}

function currentActionsRun(snapshot, check, gate, useMerge, baseChangedAt) {
  const history = useMerge ? snapshot.mergeResults.workflowRuns : snapshot.workflowRuns;
  const suite = history?.find((run) => run.check_suite_id === check.check_suite?.id);
  if (!Number.isSafeInteger(suite?.workflow_id) || suite.workflow_id <= 0) {
    return false;
  }
  const { pr } = snapshot;
  const sha = useMerge ? snapshot.mergeResults.sha : pr.head.sha;
  if (
    history.some(
      (run) =>
        run.workflow_id === suite.workflow_id &&
        run.head_sha === sha &&
        typeof run.event !== "string",
    )
  ) {
    return false;
  }
  const associated = (run) =>
    run.pull_requests?.some(
      (item) =>
        item.number === pr.number &&
        item.head?.sha === pr.head.sha &&
        item.base?.ref === pr.base.ref &&
        item.base?.repo?.id === pr.base.repo.id,
    );
  const candidates = history.filter(
    (run) =>
      run.workflow_id === suite.workflow_id &&
      run.head_sha === sha &&
      [
        "push",
        "pull_request",
        "pull_request_review",
        "pull_request_target",
        "deployment",
        "deployment_status",
      ].includes(run.event) &&
      sourceMatches(pr, run) &&
      time(run.created_at) >= Math.max(baseChangedAt, time(pr.created_at)) &&
      (useMerge || !run.pull_requests?.length || associated(run)),
  );
  const latest = latestWorkflowRun(candidates);
  return latest?.check_suite_id === check.check_suite?.id &&
    (useMerge ||
      associated(latest) ||
      (check.check_suite?.id === gate.check_suite.id &&
        suite.path?.split("@", 1)[0] === ".github/workflows/ci.yml" &&
        snapshot.uniqueSource === true &&
        Array.isArray(latest.pull_requests) &&
        latest.pull_requests.length === 0))
    ? latest
    : undefined;
}

function requiredQuotaChecks(snapshot, gate, baseChangedAt, ciRun, now) {
  const unknown = (reason) => ({ state: "unknown", reason });
  const pending = (reason) => ({ state: "not-ready", reason });
  const sameStatusContext = (left, right) =>
    typeof left === "string" &&
    typeof right === "string" &&
    left.toLowerCase() === right.toLowerCase();
  const headContractFor = (context) =>
    Object.values(securityReviewContracts).find(
      (contract) => contract.commentMarker && sameStatusContext(contract.context, context),
    );
  const statusSince = (results, context) => {
    const headContract = headContractFor(context);
    const combined = sameStatusContext(context, gate.name);
    const history = results.filter((status) => sameStatusContext(status.context, context));
    if (history.some((status) => !Number.isSafeInteger(status.id) || status.id <= 0)) {
      return 0;
    }
    let since = 0;
    let decision;
    for (const result of history.toSorted((a, b) => b.id - a.id)) {
      const at = time(result.created_at);
      if (
        !at ||
        at > now ||
        ((combined || headContract) &&
          (result.creator?.id !== GITHUB_ACTIONS_BOT ||
            !result.description?.startsWith(`PR #${snapshot.pr.number}:`)))
      ) {
        break;
      }
      if (
        since &&
        result.state === "pending" &&
        ((combined &&
          [
            `PR #${snapshot.pr.number}: CI and security review have not completed`,
            `PR #${snapshot.pr.number}: Review scheduled; CI and security review have not completed`,
          ].includes(result.description)) ||
          (headContract &&
            result.description === `PR #${snapshot.pr.number}: Security review has not completed`))
      ) {
        continue;
      }
      if (result.state !== "success") {
        break;
      }
      if (headContract) {
        const currentDecision = securityReviewDecision(
          headContract,
          result.description.slice(`PR #${snapshot.pr.number}: `.length),
        );
        if (!currentDecision || (decision && decision !== currentDecision)) {
          break;
        }
        decision = currentDecision;
      }
      since = since ? Math.min(since, at) : at;
    }
    return since;
  };
  const ciUpdatedAt = time(ciRun.updated_at);
  if (!ciUpdatedAt || ciUpdatedAt < time(ciRun.created_at) || ciUpdatedAt > now) {
    return unknown("unverified-ci-completion-time");
  }
  let since = time(gate.completed_at);
  if (!since || since < time(gate.started_at) || since > now) {
    return unknown("unverified-ci-gate-completion-time");
  }
  const latestStatus = (context) =>
    snapshot.statuses
      .filter((status) => sameStatusContext(status.context, context))
      .toSorted((a, b) => b.id - a.id)[0];
  const defaultBranch = snapshot.pr.base?.repo?.default_branch;
  if (typeof defaultBranch !== "string" || !defaultBranch || !snapshot.pr.base?.ref) {
    return unknown("unverified-security-status-scope");
  }
  const verifyGateStatus = (status, minimumTime = baseChangedAt) => {
    if (
      !status ||
      !time(status.created_at) ||
      time(status.created_at) < Math.max(baseChangedAt, minimumTime) ||
      status.creator?.id !== GITHUB_ACTIONS_BOT ||
      !status.description?.startsWith(`PR #${snapshot.pr.number}:`)
    ) {
      return unknown("unverified-ci-security-status");
    }
    if (!["success", "pending", "failure", "error"].includes(status.state)) {
      return unknown("incomplete-ci-security-status");
    }
    return status.state === "success" ? null : pending("ci-security-not-passing");
  };
  if (snapshot.pr.base.ref === defaultBranch) {
    const result = verifyGateStatus(latestStatus("openclaw/ci-gate"), ciUpdatedAt);
    if (result) {
      return result;
    }
    const statusAt = statusSince(snapshot.statuses, gate.name);
    if (!statusAt) {
      return unknown("unverified-ci-security-time");
    }
    since = Math.max(since, statusAt);
  }
  if (
    !Array.isArray(snapshot.requiredChecks) ||
    typeof snapshot.requiresConversationResolution !== "boolean"
  ) {
    return unknown("missing-required-check-policy");
  }
  if (
    snapshot.requiresConversationResolution &&
    (snapshot.reviewThreadsResolved !== true ||
      !Number.isSafeInteger(snapshot.reviewThreadCount) ||
      snapshot.reviewThreadCount < 0)
  ) {
    return unknown("unverified-review-threads");
  }
  const merge = snapshot.mergeResults;
  if (
    snapshot.pr.mergeable !== true ||
    (snapshot.strictChecks && snapshot.baseUpToDate !== true) ||
    merge?.sha !== snapshot.pr.merge_commit_sha ||
    !merge?.runs ||
    !merge?.statuses
  ) {
    return unknown("unverified-test-merge-results");
  }
  const useMerge = merge.runs.length > 0 || merge.statuses.length > 0;
  for (const requirement of snapshot.requiredChecks) {
    const headContract = headContractFor(requirement.context);
    const useRequiredMerge =
      useMerge &&
      !headContract &&
      (!sameStatusContext(requirement.context, gate.name) ||
        merge.runs.some((check) => sameStatusContext(check.name, requirement.context)) ||
        merge.statuses.some((status) => sameStatusContext(status.context, requirement.context)));
    const checks = useRequiredMerge
      ? merge.runs.filter(
          (check) => check.name === requirement.context && check.head_sha === merge.sha,
        )
      : snapshot.runs.filter(
          (check) => check.name === requirement.context && check.head_sha === snapshot.pr.head.sha,
        );
    const associated = (candidate) =>
      candidate.pull_requests?.some(
        (item) =>
          item.number === snapshot.pr.number &&
          item.head?.sha === snapshot.pr.head.sha &&
          item.base?.ref === snapshot.pr.base.ref &&
          item.base?.repo?.id === snapshot.pr.base.repo.id,
      );
    const attributed = (candidate) =>
      useRequiredMerge ||
      candidate.check_suite?.id === gate.check_suite.id ||
      (candidate.app?.slug === "github-actions" &&
        Array.isArray(candidate.pull_requests) &&
        candidate.pull_requests.length === 0 &&
        currentActionsRun(snapshot, candidate, gate, useRequiredMerge, baseChangedAt)) ||
      (time(candidate.started_at) >= Math.max(baseChangedAt, time(snapshot.pr.created_at)) &&
        associated(candidate));
    const candidates = checks.filter(
      (candidate) =>
        (requirement.integration_id == null || candidate.app?.id === requirement.integration_id) &&
        (attributed(candidate) || associated(candidate) || !candidate.pull_requests?.length),
    );
    const primary = !useRequiredMerge && requirement.context === gate.name;
    const check = primary
      ? candidates.find((candidate) => candidate === gate)
      : candidates
          .filter(
            (candidate) =>
              candidate.app?.slug !== "github-actions" ||
              currentActionsRun(snapshot, candidate, gate, useRequiredMerge, baseChangedAt),
          )
          .toSorted((a, b) => b.id - a.id)[0];
    if (check && !attributed(check)) {
      return unknown(`unverified-required-check:${requirement.context}`);
    }
    const status = useRequiredMerge
      ? merge.statuses
          .filter((result) => sameStatusContext(result.context, requirement.context))
          .toSorted((a, b) => b.id - a.id)[0]
      : latestStatus(requirement.context);
    if (
      headContract &&
      (!status ||
        (requirement.integration_id != null && requirement.integration_id !== gate.app?.id))
    ) {
      return unknown(`unverified-required-status:${requirement.context}`);
    }
    if (status && (headContract || sameStatusContext(requirement.context, gate.name))) {
      const result = verifyGateStatus(status);
      if (result) {
        return result;
      }
      if (
        headContract &&
        !securityReviewDecision(
          headContract,
          status.description.slice(`PR #${snapshot.pr.number}: `.length),
        )
      ) {
        return unknown(`unverified-required-status:${requirement.context}`);
      }
    }
    if (
      status &&
      ((!useRequiredMerge && !headContract && !sameStatusContext(requirement.context, gate.name)) ||
        (useRequiredMerge &&
          requirement.integration_id != null &&
          !(
            requirement.integration_id === gate.app?.id && status.creator?.id === GITHUB_ACTIONS_BOT
          )))
    ) {
      return unknown(`unverified-required-status:${requirement.context}`);
    }
    if (useRequiredMerge && status) {
      if (
        !Number.isSafeInteger(status.id) ||
        !time(status.created_at) ||
        !["success", "pending", "failure", "error"].includes(status.state)
      ) {
        return unknown(`incomplete-required-status:${requirement.context}`);
      }
      if (time(status.created_at) < baseChangedAt) {
        return unknown(`stale-required-status:${requirement.context}`);
      }
      if (status.state !== "success") {
        return pending(`required-status-not-passing:${requirement.context}`);
      }
    }
    if (status) {
      const statusAt = statusSince(
        useRequiredMerge ? merge.statuses : snapshot.statuses,
        requirement.context,
      );
      if (!statusAt) {
        return unknown(`unverified-required-status-time:${requirement.context}`);
      }
      since = Math.max(since, statusAt);
    }
    if (!check && (candidates.length > 0 || !((useRequiredMerge || headContract) && status))) {
      return unknown(`missing-required-check:${requirement.context}`);
    }
    if (!check) {
      continue;
    }
    if (!check.status || (check.status === "completed" && !check.conclusion)) {
      return unknown(`incomplete-required-check:${requirement.context}`);
    }
    if (!primary && check.app?.slug === "github-actions") {
      const attempt = requiredActionsAttempt(
        snapshot,
        check,
        currentActionsRun(snapshot, check, gate, useRequiredMerge, baseChangedAt),
      );
      if (attempt) {
        return attempt;
      }
    }
    if (
      check.status !== "completed" ||
      !["success", "neutral", "skipped"].includes(check.conclusion)
    ) {
      return pending(`required-check-not-passing:${requirement.context}`);
    }
    const completedAt = time(check.completed_at);
    if (!completedAt || completedAt < time(check.started_at) || completedAt > now) {
      return unknown(`unverified-required-check-time:${requirement.context}`);
    }
    since = Math.max(since, completedAt);
  }
  return { state: "ready", since };
}

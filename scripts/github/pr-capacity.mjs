import { ActionsJobInventory, workflowAttemptMatches } from "./actions-attempt.mjs";
import {
  admissionKey,
  BARNACLE,
  CLAWSWEEPER,
  cheapProtection,
  labelsOf,
  READY_FOR_MAINTAINER,
  reader,
  snapshotOf,
  time,
  trustedBarnacle,
  trustedClawSweeper,
} from "./barnacle-state.mjs";
import {
  findMaintainerApproval,
  securityReviewContracts,
  securityReviewDecision,
} from "./guard-review.mjs";
import { addLabelsWithinCap } from "./labeler-labels.mjs";
import {
  isOwnedClawSweeperAcknowledgement,
  quotaCiRun,
  quotaIneligibility,
  quotaReadiness,
} from "./maintainer-handoff.mjs";

const ACTIVE_PR_LIMIT = 20;
const ORIGINAL_PROTECTED_PR_LIMIT = 10;
const PROTECTED_PR_LIMIT = 10;
const CAPACITY_LABEL = "r: too-many-prs";
const CAPACITY_OVERRIDE = "r: too-many-prs-override";

export async function canClearCapacityRestriction(options) {
  const decision = await readContributorCapacity({ ...options, cleanupOnly: true });
  return (
    decision.status === "admit" &&
    (decision.open <= ACTIVE_PR_LIMIT || decision.active <= ACTIVE_PR_LIMIT)
  );
}

export function capacityAdmissionKey(pr) {
  return JSON.stringify([
    admissionKey({
      ...pr,
      labels: labelsOf(pr).filter(
        (label) =>
          /^(r:|status:|proof:|triage:|merge-risk:)/.test(label) ||
          ["dirty", "invalid", "trigger-response"].includes(label) ||
          cheapProtection({ state: "open", head: pr.head, labels: [label] }) === "protected-label",
      ),
    }),
    pr.draft,
    pr.base?.ref,
    pr.base?.repo?.id,
    pr.base?.repo?.default_branch,
  ]);
}

function capacityProtectionEvents(snapshot) {
  return snapshot.timeline.filter(
    (event) =>
      ["labeled", "unlabeled"].includes(event.event) &&
      (event.label?.name === CAPACITY_OVERRIDE ||
        cheapProtection(
          {
            ...snapshot.pr,
            state: "open",
            merged: false,
            locked: false,
            author_association: "NONE",
            labels: [event.label?.name ?? ""],
          },
          "capacity",
        ) === "protected-label"),
  );
}

function temporaryProtectionMayCoverOpening(snapshot, episode, now) {
  const events = capacityProtectionEvents(snapshot)
    .filter(
      (event) =>
        event.label.name !== CAPACITY_OVERRIDE &&
        (time(event.created_at) > episode.at ||
          (time(event.created_at) === episode.at && event.id >= episode.eventId)),
    )
    .toSorted((a, b) => time(b.created_at) - time(a.created_at) || b.id - a.id);
  if (
    new Set(events.map((event) => event.id)).size !== events.length ||
    events.some(
      (event) =>
        time(event.created_at) > now ||
        Math.floor(time(event.created_at) / 1000) <= Math.floor(episode.at / 1000),
    )
  ) {
    return true;
  }
  const labels = new Set(labelsOf(snapshot.pr));
  for (const event of events) {
    const name = event.label.name;
    if (labels.has(name) !== (event.event === "labeled")) {
      return true;
    }
    if (event.event === "labeled") {
      labels.delete(name);
    } else {
      labels.add(name);
    }
  }
  return events.some((event) => labels.has(event.label.name));
}

export function capacityEpisode(snapshot) {
  const events = snapshot.timeline.filter((event) => event.event === "reopened");
  const protections = capacityProtectionEvents(snapshot);
  if (
    [...events, ...protections].some(
      (event) => !Number.isSafeInteger(event.id) || event.id <= 0 || !time(event.created_at),
    )
  ) {
    return null;
  }
  const latest = events
    .toSorted((a, b) => time(a.created_at) - time(b.created_at) || a.id - b.id)
    .at(-1);
  if (latest && protections.some((event) => event.id === latest.id)) {
    return null;
  }
  const at = time(latest?.created_at ?? snapshot.pr.created_at);
  return at
    ? { key: latest ? `reopen-${latest.id}` : "initial", at, eventId: latest?.id ?? 0 }
    : null;
}

export function admittedCapacity(snapshot) {
  const episode = capacityEpisode(snapshot);
  if (
    episode &&
    (labelsOf(snapshot.pr).includes(CAPACITY_OVERRIDE) ||
      capacityProtectionEvents(snapshot).some(
        (event) =>
          event.label?.name === CAPACITY_OVERRIDE &&
          (time(event.created_at) > episode.at ||
            (time(event.created_at) === episode.at && event.id > episode.eventId)),
      ))
  ) {
    return true;
  }
  return hasCapacityAdmissionReceipt(snapshot);
}

export function hasCapacityAdmissionReceipt(snapshot) {
  const episode = capacityEpisode(snapshot);
  return Boolean(
    episode &&
    !snapshot.unstable &&
    !snapshot.historyProtection &&
    (!snapshot.activityProtection || snapshot.activityProtection === "unknown-activity-identity") &&
    snapshot.comments.some(
      (comment) =>
        trustedBarnacle(comment) &&
        comment.created_at === comment.updated_at &&
        !snapshot.edits.some((edit) => edit.commentId === comment.id) &&
        time(comment.created_at) >= episode.at &&
        comment.body
          .trimEnd()
          .endsWith(
            `<!-- barnacle-capacity:v1 item=${snapshot.pr.number} episode=${episode.key} admitted -->`,
          ),
    ),
  );
}

function notReadyAtCapacityEpisode(snapshot, episode, now) {
  const labelEvents = snapshot.timeline.filter((event) =>
    ["labeled", "unlabeled"].includes(event.event),
  );
  if (labelEvents.some((event) => typeof event.label?.name !== "string" || !event.label.name)) {
    return false;
  }
  const assignments = labelEvents.filter((event) => event.label.name === READY_FOR_MAINTAINER);
  if (
    assignments.some(
      (event) =>
        !Number.isSafeInteger(event.id) ||
        event.id <= 0 ||
        !time(event.created_at) ||
        time(event.created_at) < time(snapshot.pr.created_at) ||
        time(event.created_at) > now,
    ) ||
    new Set(assignments.map((event) => event.id)).size !== assignments.length
  ) {
    return false;
  }
  const ordered = assignments.toSorted(
    (a, b) => time(a.created_at) - time(b.created_at) || a.id - b.id,
  );
  const labelled = labelsOf(snapshot.pr).includes(READY_FOR_MAINTAINER);
  if (!ordered.length) {
    return !labelled;
  }
  if (
    (ordered.at(-1).event === "labeled") !== labelled ||
    ordered.some((event, index) => index > 0 && event.event === ordered[index - 1].event)
  ) {
    return false;
  }
  const openingSecond = Math.floor(episode.at / 1000);
  if (ordered.some((event) => Math.floor(time(event.created_at) / 1000) === openingSecond)) {
    return false;
  }
  const prior = ordered.findLast((event) => time(event.created_at) < episode.at);
  return prior
    ? prior.event === "unlabeled" ||
        (Number.isSafeInteger(prior.actor?.id) &&
          prior.actor.id > 0 &&
          prior.actor.id !== CLAWSWEEPER)
    : ordered[0].event === "labeled";
}

function precedesCapacityEpisode(snapshot, candidate) {
  const episode = candidate && capacityEpisode(candidate);
  const other = capacityEpisode(snapshot);
  return Boolean(
    episode &&
    other &&
    (other.at < episode.at ||
      (other.at === episode.at && snapshot.pr.number < candidate.pr.number)),
  );
}

function evaluateCapacity(snapshots, candidateNumber, now = Date.now()) {
  const candidate = snapshots.find((snapshot) => snapshot.pr.number === candidateNumber);
  const episode = candidate && capacityEpisode(candidate);
  const precedesCandidate = (snapshot) => precedesCapacityEpisode(snapshot, candidate);
  if (
    !candidate ||
    snapshots.some(
      (snapshot) =>
        snapshot.pr.state !== "open" ||
        snapshot.unstable ||
        snapshot.historyProtection ||
        (snapshot.activityProtection && snapshot.pr.number === candidateNumber) ||
        !capacityEpisode(snapshot),
    )
  ) {
    return {
      status: "reconcile",
      reason: "Incomplete or changing author inventory; no capacity decision was made.",
    };
  }
  const readiness =
    PROTECTED_PR_LIMIT > 0
      ? snapshots.map((snapshot) => ({
          snapshot,
          readiness: snapshot.capacityReadinessError
            ? { state: "unknown", reason: snapshot.capacityReadinessError }
            : quotaReadiness(snapshot, now),
        }))
      : [];
  if (readiness.some((item) => item.readiness.state === "unknown")) {
    return {
      status:
        snapshots.length <= ACTIVE_PR_LIMIT || admittedCapacity(candidate) ? "admit" : "reconcile",
      open: snapshots.length,
      episode: episode.key,
      candidate,
      reason: `Capacity reconciliation required: ${readiness
        .filter((item) => item.readiness.state === "unknown")
        .map((item) => `#${item.snapshot.pr.number} (${item.readiness.reason})`)
        .join(", ")}. No protected allowance was guessed.`,
    };
  }
  const compareReadiness = (a, b) =>
    a.readiness.since - b.readiness.since || a.snapshot.pr.number - b.snapshot.pr.number;
  const unverifiedPriority = (item) =>
    item.snapshot.requiresConversationResolution && item.snapshot.reviewThreadCount > 0;
  const ready = readiness
    .filter((item) => item.readiness.state === "ready")
    .toSorted(compareReadiness);
  const protectedCount = Math.min(ready.length, PROTECTED_PR_LIMIT);
  const unknownPriority = ready.length > PROTECTED_PR_LIMIT && ready.some(unverifiedPriority);
  const protectedNumbers = unknownPriority
    ? []
    : ready.slice(0, protectedCount).map((item) => item.snapshot.pr.number);
  const active = snapshots.length - protectedCount;
  const occupiedActive = snapshots.filter((snapshot) => {
    if (snapshot.pr.number === candidateNumber || protectedNumbers.includes(snapshot.pr.number)) {
      return false;
    }
    return precedesCandidate(snapshot) || admittedCapacity(snapshot);
  }).length;
  let status =
    admittedCapacity(candidate) ||
    occupiedActive + (protectedNumbers.includes(candidateNumber) ? 0 : 1) <= ACTIVE_PR_LIMIT
      ? "admit"
      : "restrict";
  if (unknownPriority && !admittedCapacity(candidate)) {
    const occupied = ({ snapshot }) =>
      snapshot === candidate || precedesCandidate(snapshot) || admittedCapacity(snapshot);
    const fixed = ready.filter((item) => !unverifiedPriority(item));
    const uncertain = ready.filter(unverifiedPriority);
    let minimumProtected = protectedCount;
    let maximumProtected = 0;
    for (let count = 0; count <= Math.min(protectedCount, fixed.length); count++) {
      const available = uncertain.filter(
        (item) => !fixed[count] || compareReadiness(item, fixed[count]) < 0,
      );
      const remaining = protectedCount - count;
      if (available.length < remaining) {
        continue;
      }
      const fixedOccupied = fixed.slice(0, count).filter(occupied).length;
      const availableOccupied = available.filter(occupied).length;
      minimumProtected = Math.min(
        minimumProtected,
        fixedOccupied + Math.max(0, remaining - (available.length - availableOccupied)),
      );
      maximumProtected = Math.max(
        maximumProtected,
        fixedOccupied + Math.min(remaining, availableOccupied),
      );
    }
    const minimumActive = occupiedActive + 1 - maximumProtected;
    const maximumActive = occupiedActive + 1 - minimumProtected;
    status =
      maximumActive <= ACTIVE_PR_LIMIT
        ? "admit"
        : minimumActive > ACTIVE_PR_LIMIT
          ? "restrict"
          : "reconcile";
  }
  const rankingReconciliation = status === "reconcile";
  if (status === "restrict") {
    const original = snapshots.filter((snapshot) => {
      if (snapshot === candidate) {
        return true;
      }
      const other = capacityEpisode(snapshot);
      return (
        precedesCandidate(snapshot) &&
        (Math.floor(other.at / 1000) < Math.floor(episode.at / 1000) ||
          (other.key === "initial" && episode.key === "initial"))
      );
    });
    const possiblyProtected = original.filter(
      (snapshot) => !notReadyAtCapacityEpisode(snapshot, episode, now),
    ).length;
    if (
      original.length - Math.min(possiblyProtected, ORIGINAL_PROTECTED_PR_LIMIT) <=
      ACTIVE_PR_LIMIT
    ) {
      status = "reconcile";
    }
  }
  const protectionChanged =
    status === "restrict" &&
    (temporaryProtectionMayCoverOpening(candidate, episode, now) ||
      candidate.timeline
        .filter((event) => ["assigned", "unassigned", "locked", "unlocked"].includes(event.event))
        .some((event) => {
          const at = time(event.created_at);
          return (
            !at ||
            at > episode.at ||
            (at === episode.at && (!Number.isSafeInteger(event.id) || event.id >= episode.eventId))
          );
        }));
  if (protectionChanged) {
    status = "reconcile";
  }
  return {
    status,
    ...(status === "reconcile"
      ? {
          reason: rankingReconciliation
            ? "Capacity reconciliation required: unverified-review-thread-priority can change admission; the PR stays open and counted."
            : protectionChanged
              ? "Assignment, lock or temporary-label history may have protected this opening; the PR stays open and counted for reconciliation."
              : "Original opening capacity could not be proven over the limit; the PR stays open and counted for reconciliation. No admission or exemption was granted.",
        }
      : {}),
    open: snapshots.length,
    ready: ready.length,
    protected: protectedCount,
    active,
    available: Math.max(0, ACTIVE_PR_LIMIT - active),
    protectedNumbers,
    episode: episode.key,
    candidate,
  };
}

async function capacityExemption(github, context, pr) {
  const login = pr.user?.login;
  if (!login) {
    throw new Error("Missing author identity");
  }
  if (
    cheapProtection(pr, "capacity") ||
    labelsOf(pr).includes(CAPACITY_OVERRIDE) ||
    pr.user.type === "Bot" ||
    /\[bot\]$/i.test(login) ||
    login.startsWith("app/") ||
    ["clawsweeper/", "clownfish/"].some((prefix) =>
      (pr.head?.ref ?? pr.headRefName ?? "").startsWith(prefix),
    )
  ) {
    return true;
  }
  try {
    const { data } = await github.rest.teams.getMembershipForUserInOrg({
      org: context.repo.owner,
      team_slug: "maintainer",
      username: login,
    });
    if (data.state === "active") {
      return true;
    }
  } catch (error) {
    if (error.status !== 404) {
      throw error;
    }
  }
  try {
    const { data } = await github.rest.repos.getCollaboratorPermissionLevel({
      ...context.repo,
      username: login,
    });
    return ["admin", "maintain"].includes((data.role_name ?? "").toLowerCase());
  } catch (error) {
    if (error.status !== 404) {
      throw error;
    }
    return false;
  }
}

async function authorInventory(io, context, author) {
  const nodes = [];
  const cursors = new Set();
  let after = null;
  let expectedTotal;
  for (let page = 0; page < 100; page++) {
    if (cursors.has(after)) {
      throw new Error("Repeated author inventory cursor");
    }
    cursors.add(after);
    const response = await io.graphql(
      `query($login:String!,$after:String){rateLimit{remaining resetAt cost} user(login:$login){databaseId pullRequests(states:OPEN,first:100,after:$after){totalCount nodes{number headRefOid updatedAt repository{nameWithOwner}} pageInfo{hasNextPage endCursor}}}}`,
      { login: author.login, after },
    );
    const owner = response.user;
    const inventory = owner?.pullRequests;
    if (
      owner?.databaseId !== author.id ||
      !Array.isArray(inventory?.nodes) ||
      !Number.isSafeInteger(inventory.totalCount) ||
      typeof inventory.pageInfo?.hasNextPage !== "boolean"
    ) {
      throw new Error("Incomplete author inventory");
    }
    if (
      inventory.nodes.some(
        (item) =>
          !Number.isSafeInteger(item?.number) ||
          item.number <= 0 ||
          !item.repository?.nameWithOwner ||
          !/^[0-9a-f]{40}$/.test(item.headRefOid) ||
          !time(item.updatedAt),
      )
    ) {
      throw new Error("Incomplete author inventory row");
    }
    expectedTotal ??= inventory.totalCount;
    if (expectedTotal !== inventory.totalCount) {
      throw new Error("Author inventory changed during pagination");
    }
    nodes.push(...inventory.nodes);
    if (!inventory.pageInfo.hasNextPage) {
      if (
        nodes.length !== expectedTotal ||
        new Set(nodes.map((node) => `${node.repository?.nameWithOwner}#${node.number}`)).size !==
          nodes.length
      ) {
        throw new Error("Incomplete author inventory count");
      }
      return nodes
        .filter(
          (node) =>
            node.repository?.nameWithOwner?.toLowerCase() ===
            `${context.repo.owner}/${context.repo.repo}`.toLowerCase(),
        )
        .toSorted((a, b) => a.number - b.number);
    }
    after = inventory.pageInfo.endCursor;
    if (!after) {
      throw new Error("Missing author inventory cursor");
    }
  }
  throw new Error("Author inventory pagination limit reached");
}

async function requiredCapacityChecks(io, github, checksGithub, branch) {
  if (!branch) {
    throw new Error("Missing base branch for required checks");
  }
  const data = await io.pages(
    (params) => github.request("GET /repos/{owner}/{repo}/rules/branches/{branch}", params),
    { branch },
  );
  if (
    !Array.isArray(data) ||
    data.some(
      (rule) =>
        ![
          "creation",
          "update",
          "deletion",
          "non_fast_forward",
          "required_linear_history",
          "merge_queue",
          "pull_request",
          "required_status_checks",
        ].includes(rule?.type),
    )
  ) {
    throw new Error("Incomplete or unsupported required-check policy");
  }
  const checks = [];
  let strict = false;
  let requiresConversationResolution = false;
  for (const rule of data) {
    if (rule.type === "pull_request") {
      if (typeof rule.parameters?.required_review_thread_resolution !== "boolean") {
        throw new Error("Incomplete required review-thread policy");
      }
      requiresConversationResolution ||= rule.parameters.required_review_thread_resolution;
    }
    if (rule.type !== "required_status_checks") {
      continue;
    }
    if (
      !Array.isArray(rule.parameters?.required_status_checks) ||
      typeof rule.parameters.strict_required_status_checks_policy !== "boolean"
    ) {
      throw new Error("Incomplete required-check policy");
    }
    strict ||= rule.parameters.strict_required_status_checks_policy;
    for (const check of rule.parameters.required_status_checks) {
      if (
        !check?.context ||
        (check.integration_id != null &&
          (!Number.isSafeInteger(check.integration_id) || check.integration_id <= 0))
      ) {
        throw new Error("Invalid required-check identity");
      }
      checks.push({ context: check.context, integration_id: check.integration_id ?? null });
    }
  }
  const { data: branchInfo } = await io.call(
    checksGithub.rest.repos.getBranch,
    { branch },
    "checks",
  );
  const classicEnabled =
    branchInfo?.protection?.enabled === undefined
      ? branchInfo?.protected
      : branchInfo.protection.enabled;
  if (branchInfo?.name !== branch || typeof classicEnabled !== "boolean") {
    throw new Error("Classic branch-protection visibility is unknown");
  }
  let classic = null;
  if (classicEnabled) {
    const response = await io.graphql(
      `query($owner:String!,$repo:String!,$branch:String!){rateLimit{remaining resetAt cost} repository(owner:$owner,name:$repo){ref(qualifiedName:$branch){branchProtectionRule{requiresCommitSignatures requiresConversationResolution requiresDeployments requiresStatusChecks requiresStrictStatusChecks requiredStatusChecks{context app{databaseId}}}}}}`,
      { branch: `refs/heads/${branch}` },
    );
    classic = response.repository?.ref?.branchProtectionRule;
    if (classic == null) {
      throw new Error("Enabled classic branch protection is not readable");
    }
  }
  if (
    classic !== null &&
    (typeof classic?.requiresCommitSignatures !== "boolean" ||
      typeof classic.requiresConversationResolution !== "boolean" ||
      typeof classic.requiresDeployments !== "boolean" ||
      typeof classic.requiresStatusChecks !== "boolean" ||
      (classic.requiresStatusChecks &&
        (typeof classic.requiresStrictStatusChecks !== "boolean" ||
          !Array.isArray(classic.requiredStatusChecks))))
  ) {
    throw new Error("Incomplete classic branch protection");
  }
  requiresConversationResolution ||= classic?.requiresConversationResolution ?? false;
  if (classic?.requiresDeployments || classic?.requiresCommitSignatures) {
    throw new Error("Unsupported classic deployment or commit-signature policy");
  }
  if (classic?.requiresStatusChecks) {
    strict ||= classic.requiresStrictStatusChecks;
    for (const check of classic.requiredStatusChecks) {
      if (
        !check?.context ||
        check.app === undefined ||
        (check.app !== null &&
          (!Number.isSafeInteger(check.app.databaseId) || check.app.databaseId <= 0))
      ) {
        throw new Error("Invalid classic required-check identity");
      }
      checks.push({ context: check.context, integration_id: check.app?.databaseId ?? null });
    }
  }
  return {
    strict,
    requiresConversationResolution,
    checks: checks
      .filter(
        (check, index) =>
          checks.findIndex(
            (other) =>
              other.context === check.context && other.integration_id === check.integration_id,
          ) === index,
      )
      .toSorted(
        (a, b) =>
          a.context.localeCompare(b.context) || (a.integration_id ?? 0) - (b.integration_id ?? 0),
      ),
  };
}

async function requiredReviewThreads(io, pr) {
  const cursors = new Set();
  const ids = new Set();
  let after = null;
  let total;
  let resolved = true;
  for (let page = 0; page < 100; page++) {
    if (cursors.has(after)) {
      throw new Error("Repeated review-thread cursor");
    }
    cursors.add(after);
    const response = await io.graphql(
      `query($owner:String!,$repo:String!,$number:Int!,$after:String){rateLimit{remaining resetAt cost} repository(owner:$owner,name:$repo){pullRequest(number:$number){number headRefOid baseRefName reviewThreads(first:100,after:$after){totalCount nodes{id isResolved} pageInfo{hasNextPage endCursor}}}}}`,
      { number: pr.number, after },
    );
    const current = response.repository?.pullRequest;
    const threads = current?.reviewThreads;
    if (
      current?.number !== pr.number ||
      current.headRefOid !== pr.head.sha ||
      current.baseRefName !== pr.base.ref ||
      !Number.isSafeInteger(threads?.totalCount) ||
      threads.totalCount < 0 ||
      !Array.isArray(threads.nodes) ||
      typeof threads.pageInfo?.hasNextPage !== "boolean"
    ) {
      throw new Error("Incomplete or changed review-thread evidence");
    }
    total ??= threads.totalCount;
    if (total !== threads.totalCount) {
      throw new Error("Review threads changed during pagination");
    }
    for (const thread of threads.nodes) {
      if (
        typeof thread?.id !== "string" ||
        !thread.id ||
        ids.has(thread.id) ||
        typeof thread.isResolved !== "boolean"
      ) {
        throw new Error("Invalid review-thread evidence");
      }
      ids.add(thread.id);
      resolved &&= thread.isResolved;
    }
    if (!threads.pageInfo.hasNextPage) {
      if (ids.size !== total) {
        throw new Error("Incomplete review-thread inventory");
      }
      return { resolved, count: ids.size };
    }
    after = threads.pageInfo.endCursor;
    if (!after) {
      throw new Error("Missing review-thread cursor");
    }
  }
  throw new Error("Review-thread pagination limit reached");
}

async function currentBaseIncluded(io, checksGithub, pr) {
  if (!/^[a-f0-9]{40}$/.test(pr.base?.sha ?? "")) {
    throw new Error("Unverified required base commit");
  }
  const { data } = await io.call(
    checksGithub.rest.repos.compareCommitsWithBasehead,
    {
      basehead: `${pr.base.sha}...${pr.head.sha}`,
      per_page: 1,
    },
    "checks",
  );
  if (
    data.base_commit?.sha !== pr.base.sha ||
    !["ahead", "identical", "behind", "diverged"].includes(data.status)
  ) {
    throw new Error("Incomplete required base comparison");
  }
  return ["ahead", "identical"].includes(data.status);
}

async function lastCommentDeletion(io, number, authors = null) {
  const cursors = new Set();
  const seen = new Set();
  let after = null;
  let latest = 0;
  for (let page = 0; page < 100; page++) {
    if (cursors.has(after)) {
      throw new Error("Repeated comment-deletion cursor");
    }
    cursors.add(after);
    const response = await io.graphql(
      `query($owner:String!,$repo:String!,$number:Int!,$after:String){rateLimit{remaining resetAt cost} repository(owner:$owner,name:$repo){pullRequest(number:$number){timelineItems(itemTypes:[COMMENT_DELETED_EVENT],first:100,after:$after){nodes{...on CommentDeletedEvent{id createdAt deletedCommentAuthor{...on User{databaseId} ...on Bot{databaseId}}}} pageInfo{hasNextPage endCursor}}}}}`,
      { number, after },
    );
    const history = response.repository?.pullRequest?.timelineItems;
    if (!Array.isArray(history?.nodes) || typeof history.pageInfo?.hasNextPage !== "boolean") {
      throw new Error("Incomplete comment-deletion history");
    }
    for (const event of history.nodes) {
      if (!event?.id || seen.has(event.id) || !time(event.createdAt)) {
        throw new Error("Invalid comment-deletion event");
      }
      seen.add(event.id);
      const authorId = event.deletedCommentAuthor?.databaseId;
      if (!authors || !Number.isSafeInteger(authorId) || authorId <= 0 || authors.has(authorId)) {
        latest = Math.max(latest, time(event.createdAt));
      }
    }
    if (!history.pageInfo.hasNextPage) {
      return latest;
    }
    after = history.pageInfo.endCursor;
    if (!after) {
      throw new Error("Missing comment-deletion cursor");
    }
  }
  throw new Error("Incomplete comment-deletion pagination");
}

async function capacityHistoryUncertain(snapshot, io, includeSecurity) {
  if (snapshot.unstable || snapshot.historyProtection) {
    return true;
  }
  const episode = capacityEpisode(snapshot);
  if (!episode) {
    return true;
  }
  const openingSecond = Math.floor(episode.at / 1000);
  if (
    snapshot.activityProtection &&
    (includeSecurity ||
      (snapshot.activityProtection !== "unknown-activity-identity" &&
        snapshot.comments.some(
          (comment) =>
            (!Number.isSafeInteger(comment.user?.id) ||
              comment.user.id <= 0 ||
              trustedBarnacle(comment)) &&
            (!time(comment.created_at) ||
              Math.floor(time(comment.created_at) / 1000) >= openingSecond),
        )))
  ) {
    return true;
  }
  const authors = includeSecurity ? new Set([...BARNACLE.keys(), CLAWSWEEPER]) : BARNACLE;
  const deletedAt = await lastCommentDeletion(io, snapshot.pr.number, authors);
  if (deletedAt && Math.floor(deletedAt / 1000) >= openingSecond) {
    return true;
  }
  return snapshot.comments.some((comment) => {
    if (
      (!Number.isSafeInteger(comment.user?.id) || comment.user.id <= 0) &&
      (!time(comment.created_at) || Math.floor(time(comment.created_at) / 1000) >= openingSecond)
    ) {
      return true;
    }
    const security = includeSecurity && trustedClawSweeper(comment);
    if (!security && !trustedBarnacle(comment)) {
      return false;
    }
    if (isOwnedClawSweeperAcknowledgement(snapshot, comment)) {
      return false;
    }
    const edits = snapshot.edits.filter((edit) => edit.commentId === comment.id);
    if (comment.created_at === comment.updated_at && !edits.length) {
      return false;
    }
    if (security && !time(comment.updated_at)) {
      return true;
    }
    const at = security
      ? Math.max(time(comment.updated_at), ...edits.map((edit) => time(edit.editedAt)))
      : time(comment.created_at);
    return !at || Math.floor(at / 1000) >= openingSecond;
  });
}

async function capacityBaseChangedAt(io, github, pr, now) {
  const events = (
    await io.pages(github.rest.issues.listEvents, { issue_number: pr.number })
  ).filter((event) =>
    ["base_ref_changed", "automatic_base_change_succeeded"].includes(event.event),
  );
  if (
    new Set(events.map((event) => event.id)).size !== events.length ||
    events.some(
      (event) =>
        !Number.isSafeInteger(event.id) ||
        event.id <= 0 ||
        !time(event.created_at) ||
        time(event.created_at) < time(pr.created_at) ||
        time(event.created_at) > now,
    )
  ) {
    throw new Error("Incomplete base-retarget history");
  }
  return Math.max(0, ...events.map((event) => time(event.created_at)));
}

async function capacityMergeResults(snapshot, io, github, checksGithub) {
  const { pr } = snapshot;
  const sha = pr.merge_commit_sha;
  if (pr.mergeable !== true || typeof sha !== "string" || !/^[a-f0-9]{40}$/.test(sha)) {
    throw new Error("Current test merge commit is unavailable");
  }
  let count;
  const runs = await io.pages(
    async (params) => {
      const response = await checksGithub.rest.checks.listForRef(params);
      const total = response.data.total_count;
      if (!Number.isSafeInteger(total) || total < 0 || (count != null && count !== total)) {
        throw new Error("Incomplete test merge checks");
      }
      count = total;
      return response;
    },
    { ref: sha, filter: "latest" },
    "check_runs",
    "checks",
  );
  if (
    runs.length !== count ||
    new Set(runs.map((run) => run.id)).size !== runs.length ||
    runs.some((run) => !Number.isSafeInteger(run.id) || run.id <= 0 || run.head_sha !== sha)
  ) {
    throw new Error("Incomplete test merge checks");
  }
  const statuses = await io.pages(
    checksGithub.rest.repos.listCommitStatusesForRef,
    { ref: sha },
    undefined,
    "checks",
  );
  if (runs.length || statuses.length) {
    const { data: commit } = await io.call(
      checksGithub.rest.repos.getCommit,
      { ref: sha },
      "checks",
    );
    if (
      commit.sha !== sha ||
      !Array.isArray(commit.parents) ||
      commit.parents.length !== 2 ||
      commit.parents[0]?.sha !== pr.base.sha ||
      commit.parents[1]?.sha !== pr.head.sha
    ) {
      throw new Error("Test merge parents do not match the evaluated base and head");
    }
  }
  const workflowRuns = runs.some((check) => check.app?.slug === "github-actions")
    ? await io.pages(
        github.rest.actions.listWorkflowRunsForRepo,
        { head_sha: sha },
        "workflow_runs",
      )
    : [];
  const { data: current } = await io.call(github.rest.pulls.get, { pull_number: pr.number });
  if (
    current.mergeable !== true ||
    current.merge_commit_sha !== sha ||
    capacityAdmissionKey(current) !== capacityAdmissionKey(pr) ||
    current.base?.ref !== pr.base.ref ||
    current.base?.sha !== pr.base.sha ||
    current.base?.repo?.id !== pr.base.repo.id
  ) {
    throw new Error("PR changed while reading test merge checks");
  }
  if (admissionKey(current) !== admissionKey(pr) || current.updated_at !== pr.updated_at) {
    return null;
  }
  return { sha, runs, statuses, workflowRuns };
}

async function completeCapacityGates(snapshot, io, checksGithub) {
  if (quotaReadiness(snapshot).reason === "missing-ci-gate-evidence") {
    const check_suite_id = quotaCiRun(snapshot).check_suite_id;
    const { data } = await io.call(
      checksGithub.rest.checks.listForSuite,
      {
        check_suite_id,
        check_name: "openclaw/ci-gate",
        filter: "latest",
        per_page: 100,
      },
      "checks",
    );
    if (
      !Array.isArray(data.check_runs) ||
      data.total_count !== data.check_runs.length ||
      new Set(data.check_runs.map((check) => check.id)).size !== data.total_count ||
      data.check_runs.some(
        (check) =>
          !Number.isSafeInteger(check.id) ||
          check.id <= 0 ||
          check.name !== "openclaw/ci-gate" ||
          check.check_suite?.id !== check_suite_id ||
          check.head_sha !== snapshot.pr.head.sha,
      )
    ) {
      throw new Error("Incomplete or unrelated CI gate evidence");
    }
    snapshot.runs.push(...data.check_runs);
  }
  snapshot.requiredCheckJobs ??= new Map();
  snapshot.requiredWorkflowAttempts ??= new Map();
  for (;;) {
    const readiness = quotaReadiness(snapshot);
    const run = readiness.requiredActionsRun;
    const attempt = readiness.requiredActionsAttempt;
    if (
      !Number.isSafeInteger(run?.id) ||
      run.id <= 0 ||
      !Number.isSafeInteger(attempt) ||
      attempt <= 0 ||
      attempt > run.run_attempt
    ) {
      return;
    }
    const key = `${run.id}:${attempt}`;
    if (attempt < run.run_attempt && !snapshot.requiredWorkflowAttempts.has(key)) {
      const { data } = await io.call(
        checksGithub.rest.actions.getWorkflowRunAttempt,
        { run_id: run.id, attempt_number: attempt },
        "checks",
      );
      if (!workflowAttemptMatches(data, run, attempt)) {
        throw new Error("Incomplete or unrelated workflow attempt evidence");
      }
      snapshot.requiredWorkflowAttempts.set(key, data);
    } else if (snapshot.requiredCheckJobs.has(key)) {
      return;
    }
    if (!snapshot.requiredCheckJobs.has(key)) {
      const inventory = new ActionsJobInventory();
      const jobs = await io.pages(
        async (params) => {
          const response = await checksGithub.rest.actions.listJobsForWorkflowRunAttempt(params);
          inventory.addPage(response.data);
          return response;
        },
        { run_id: run.id, attempt_number: attempt },
        "jobs",
        "checks",
      );
      snapshot.requiredCheckJobs.set(key, jobs);
    }
  }
}

async function revalidateCapacityApprovals(snapshot, io, github, checksGithub, context, now) {
  const pr = snapshot.pr;
  if (pr.base.ref !== pr.base.repo.default_branch) {
    return;
  }
  const prefix = `PR #${pr.number}: `;
  const latest = (name) =>
    snapshot.statuses
      .filter((status) => status.context?.toLowerCase() === name)
      .toSorted((a, b) => b.id - a.id)[0];
  const combined = latest(securityReviewContracts.combined.context);
  const repoPath = `/repos/${context.repo.owner}/${context.repo.repo}`;
  const issuePath = `${repoPath}/issues/${pr.number}`;
  const permissionPath = `${repoPath}/collaborators/`;
  const membershipPath = `/orgs/${context.repo.owner}/teams/openclaw-secops/memberships/`;
  const api = {
    graphql: (query, variables) =>
      io.graphql(query.replace(/}\s*$/, " rateLimit{cost remaining resetAt}}"), variables),
    request: async (path) => {
      if (path.startsWith(permissionPath) && path.endsWith("/permission")) {
        const username = decodeURIComponent(
          path.slice(permissionPath.length, -"/permission".length),
        );
        return (await io.call(github.rest.repos.getCollaboratorPermissionLevel, { username })).data;
      }
      if (!path.startsWith(repoPath + "/")) {
        throw new Error("Approval read outside repository");
      }
      return (await io.call((params) => checksGithub.request("GET " + path, params), {}, "checks"))
        .data;
    },
    paginate: async (path) => {
      if (path === issuePath + "/comments") {
        return snapshot.comments;
      }
      if (path === `${repoPath}/pulls/${pr.number}/files`) {
        return io.pages(
          checksGithub.rest.pulls.listFiles,
          { pull_number: pr.number },
          undefined,
          "checks",
        );
      }
      throw new Error("Unsupported approval inventory");
    },
  };
  const membershipApi = {
    request: async (path) => {
      if (!path.startsWith(membershipPath)) {
        throw new Error("Approval read outside SecOps membership");
      }
      const username = decodeURIComponent(path.slice(membershipPath.length));
      return (
        await io.call(github.rest.teams.getMembershipForUserInOrg, {
          org: context.repo.owner,
          team_slug: "openclaw-secops",
          username,
        })
      ).data;
    },
  };
  snapshot.securityApprovalSince = 0;
  for (const contract of [
    securityReviewContracts.dependency,
    securityReviewContracts.sensitive,
    securityReviewContracts.schemaFloor,
  ]) {
    const status = latest(contract.context);
    const created = time(status?.created_at);
    if (
      !Number.isSafeInteger(status?.id) ||
      status.id <= 0 ||
      status.creator?.id !== 41898282 ||
      status.state !== "success" ||
      !status.description?.startsWith(prefix) ||
      !created ||
      created > now ||
      created > time(combined.created_at) ||
      typeof combined.target_url !== "string" ||
      !combined.target_url ||
      status.target_url !== combined.target_url
    ) {
      throw new Error("Unverified current security clearance decision");
    }
    const decision = securityReviewDecision(contract, status.description.slice(prefix.length));
    if (!decision) {
      throw new Error("Unknown security clearance decision");
    }
    if (decision.requiresApproval) {
      const guard = {
        ...contract,
        ...context.repo,
        pullRequest: pr,
        pullPath: `${repoPath}/pulls/${pr.number}`,
        issuePath,
        api,
        membershipApi,
      };
      const approval = await findMaintainerApproval(guard, { oldestFirst: true });
      if (!approval) {
        if (guard.approvalBlocker || !time(guard.approvalRequest?.requestedAt)) {
          throw new Error("Current security approval evidence is unverified");
        }
        snapshot.securityApprovalMissing = true;
        return;
      }
      if (approval.kind === "comment") {
        const comments = snapshot.comments.filter((comment) => comment.html_url === approval.url);
        const approvedAt = time(comments[0]?.created_at);
        if (comments.length !== 1 || !approvedAt || approvedAt > now) {
          throw new Error("Current security approval time is unverified");
        }
        snapshot.securityApprovalSince = Math.max(snapshot.securityApprovalSince, approvedAt);
      }
    }
  }
}

export async function readContributorCapacity({
  github,
  checksGithub = github,
  context,
  candidate,
  now = Date.now(),
  cleanupOnly = false,
}) {
  try {
    const io = reader(github, checksGithub, context, 4500);
    if (!cleanupOnly && (await capacityExemption(github, context, candidate))) {
      if (!labelsOf(candidate).includes(CAPACITY_OVERRIDE)) {
        return { status: "exempt" };
      }
      const snapshot = await snapshotOf(
        github,
        checksGithub,
        io,
        candidate.number,
        "pull-request",
        false,
      );
      const episode = capacityEpisode(snapshot);
      if (
        !episode ||
        snapshot.unstable ||
        snapshot.historyProtection ||
        snapshot.activityProtection
      ) {
        throw new Error("Incomplete exempt admission evidence");
      }
      return { status: "exempt", candidate: snapshot, episode: episode.key };
    }
    scan: for (let attempt = 0; ; attempt++) {
      const inventory = await authorInventory(io, context, candidate.user);
      if (!inventory.some((item) => item.number === candidate.number)) {
        throw new Error("Candidate is missing from the open author inventory");
      }
      const snapshots = [];
      const requirements = new Map();
      for (const item of inventory) {
        let snapshot;
        try {
          snapshot = await snapshotOf(
            github,
            checksGithub,
            io,
            item.number,
            "pull-request",
            (pr) => PROTECTED_PR_LIMIT > 0 && !quotaIneligibility(pr),
            "all-heads",
          );
          if (PROTECTED_PR_LIMIT > 0 && quotaReadiness(snapshot, now).state !== "not-ready") {
            snapshot.lastCommentDeletedAt = await lastCommentDeletion(io, item.number);
          }
          if (PROTECTED_PR_LIMIT > 0 && quotaReadiness(snapshot, now).state !== "not-ready") {
            snapshot.baseChangedAt = await capacityBaseChangedAt(io, github, snapshot.pr, now);
          }
          if (PROTECTED_PR_LIMIT > 0 && quotaReadiness(snapshot, now).state !== "not-ready") {
            await completeCapacityGates(snapshot, io, checksGithub);
          }
          if (PROTECTED_PR_LIMIT > 0 && quotaReadiness(snapshot, now).state !== "not-ready") {
            const branch = snapshot.pr.base?.ref;
            if (!requirements.has(branch)) {
              requirements.set(
                branch,
                await requiredCapacityChecks(io, github, checksGithub, branch),
              );
            }
            const policy = requirements.get(branch);
            snapshot.requiredChecks = policy.checks;
            snapshot.strictChecks = policy.strict;
            snapshot.requiresConversationResolution = policy.requiresConversationResolution;
            snapshot.baseUpToDate =
              !policy.strict || (await currentBaseIncluded(io, checksGithub, snapshot.pr));
            if (snapshot.baseUpToDate && quotaReadiness(snapshot, now).state !== "not-ready") {
              const threads = policy.requiresConversationResolution
                ? await requiredReviewThreads(io, snapshot.pr)
                : { resolved: true, count: 0 };
              snapshot.reviewThreadsResolved = threads.resolved;
              snapshot.reviewThreadCount = threads.count;
            }
            if (snapshot.baseUpToDate && quotaReadiness(snapshot, now).state !== "not-ready") {
              snapshot.mergeResults = await capacityMergeResults(
                snapshot,
                io,
                github,
                checksGithub,
              );
              if (!snapshot.mergeResults) {
                if (attempt === 0) {
                  continue scan;
                }
                throw new Error("PR changed while reading test merge checks");
              }
              await completeCapacityGates(snapshot, io, checksGithub);
            }
          }
          if (PROTECTED_PR_LIMIT > 0 && quotaReadiness(snapshot, now).state === "ready") {
            await revalidateCapacityApprovals(snapshot, io, github, checksGithub, context, now);
          }
        } catch (error) {
          snapshot = await snapshotOf(
            github,
            checksGithub,
            io,
            item.number,
            "pull-request",
            false,
            inventory.length > ACTIVE_PR_LIMIT ? "all-heads" : undefined,
          );
          if (
            inventory.length > ACTIVE_PR_LIMIT &&
            PROTECTED_PR_LIMIT > 0 &&
            quotaReadiness(snapshot, now).state !== "not-ready"
          ) {
            snapshot.lastCommentDeletedAt = await lastCommentDeletion(io, item.number);
            if (quotaReadiness(snapshot, now).state !== "not-ready") {
              snapshot.baseChangedAt = await capacityBaseChangedAt(io, github, snapshot.pr, now);
            }
          }
          if (quotaReadiness(snapshot, now).state !== "not-ready") {
            if (inventory.length > ACTIVE_PR_LIMIT) {
              throw error;
            }
            snapshot.capacityReadinessError = error.message;
          }
        }
        if (
          snapshot.pr.head?.sha !== item.headRefOid ||
          snapshot.pr.user?.id !== candidate.user.id
        ) {
          throw new Error("Author inventory changed while reading handoffs");
        }
        if (snapshot.unstable || snapshot.pr.updated_at !== item.updatedAt) {
          if (attempt === 0) {
            continue scan;
          }
          throw new Error("Author inventory changed while reading handoffs");
        }
        snapshots.push(snapshot);
      }
      const current = snapshots.find((snapshot) => snapshot.pr.number === candidate.number);
      if (capacityAdmissionKey(current.pr) !== capacityAdmissionKey(candidate)) {
        throw new Error("Candidate changed while reading capacity");
      }
      if (
        JSON.stringify(await authorInventory(io, context, candidate.user)) !==
        JSON.stringify(inventory)
      ) {
        if (attempt === 0) {
          continue;
        }
        throw new Error("Author inventory changed during capacity evaluation");
      }
      for (const [branch, checks] of requirements) {
        try {
          if (
            JSON.stringify(await requiredCapacityChecks(io, github, checksGithub, branch)) !==
            JSON.stringify(checks)
          ) {
            throw new Error("Required-check policy changed during admission");
          }
        } catch (error) {
          if (inventory.length > ACTIVE_PR_LIMIT) {
            throw error;
          }
          for (const snapshot of snapshots) {
            if (snapshot.pr.base?.ref === branch) {
              snapshot.capacityReadinessError = error.message;
            }
          }
        }
      }
      const decision = evaluateCapacity(snapshots, candidate.number, now);
      if (
        decision.status === "admit" &&
        !admittedCapacity(current) &&
        decision.active > ACTIVE_PR_LIMIT
      ) {
        for (const later of snapshots) {
          if (
            later === current ||
            decision.protectedNumbers.includes(later.pr.number) ||
            precedesCapacityEpisode(later, current) ||
            admittedCapacity(later)
          ) {
            continue;
          }
          const observed = await snapshotOf(
            github,
            checksGithub,
            io,
            later.pr.number,
            "pull-request",
            false,
          );
          if (
            capacityAdmissionKey(observed.pr) !== capacityAdmissionKey(later.pr) ||
            observed.pr.updated_at !== later.pr.updated_at ||
            admittedCapacity(observed) !== admittedCapacity(later)
          ) {
            if (attempt === 0) {
              continue scan;
            }
            throw new Error("Later admission changed while verifying capacity");
          }
          if (await capacityHistoryUncertain(observed, io, false)) {
            return {
              ...decision,
              status: "reconcile",
              reason: `Admission history for #${later.pr.number} may occupy the active allowance; the PR stays open and counted for reconciliation.`,
            };
          }
        }
        if (
          JSON.stringify(await authorInventory(io, context, candidate.user)) !==
          JSON.stringify(inventory)
        ) {
          if (attempt === 0) {
            continue;
          }
          throw new Error("Author inventory changed while verifying admission history");
        }
      }
      if (decision.status === "restrict" && (await capacityHistoryUncertain(current, io, true))) {
        return {
          ...decision,
          status: "reconcile",
          reason:
            "An admission receipt or security hold for this opening may have been removed or edited; the PR stays open and counted for reconciliation.",
        };
      }
      return decision;
    }
  } catch (error) {
    return {
      status: "reconcile",
      reason: `Capacity reconciliation required: ${error.message}. No PR was closed and no allowance was guessed.`,
    };
  }
}

function capacitySummary(decision) {
  return decision.reason
    ? `${decision.open} open PRs; protected allowance and active-slot counts remain unverified. ${decision.reason}`
    : `${decision.open} open PRs: ${decision.active}/${ACTIVE_PR_LIMIT} active, ${decision.protected}/${PROTECTED_PR_LIMIT} protected maintainer-ready, ${decision.available} active slots available.`;
}

export function capacityNotice(decision, admitted = false) {
  if (decision.status === "exempt") {
    return `This submission is admitted under the existing contributor-capacity override. Removing the override does not revoke this admission; future submissions and reopenings are checked again.

<!-- barnacle-capacity:v1 item=${decision.candidate.pr.number} episode=${decision.episode} admitted -->
`;
  }
  const counts = capacitySummary(decision);
  const guidance =
    "Protected slots go to the oldest verified current-commit handoffs with passing checks and accepted proof (or an accepted waiver), with no contributor action outstanding. Drafts and PRs awaiting CI, proof or changes still count as active. Keep finished fixes open while maintainers review them. Resolve outstanding work or ask maintainers in #clawtributors about a coordinated exception.";
  return `${admitted ? "This submission is admitted under the contributor capacity policy." : "This new or reopened submission exceeds the active PR limit and will be closed only if the final live check still confirms it."}\n\n${counts}\n\n${guidance}\n\n[PR limits](https://github.com/openclaw/openclaw/blob/main/CONTRIBUTING.md#pr-limits)${admitted ? `\n\n<!-- barnacle-capacity:v1 item=${decision.candidate.pr.number} episode=${decision.episode} admitted -->` : ""}\n`;
}

export async function reportContributorCapacity({ github, checksGithub = github, context, core }) {
  const number = context.payload.pull_request?.number;
  if (!number || !["opened", "reopened"].includes(context.payload.action)) {
    return;
  }
  const { data: candidate } = await github.rest.pulls.get({ ...context.repo, pull_number: number });
  const decision = await readContributorCapacity({ github, checksGithub, context, candidate });
  if (decision.status === "reconcile") {
    core.warning(decision.reason);
    await core.summary
      ?.addHeading("Contributor capacity needs reconciliation")
      .addRaw(decision.reason)
      .write();
    return;
  }
  const summary =
    decision.open == null ? "Existing contributor-capacity exemption." : capacitySummary(decision);
  core.info(summary);
  await core.summary?.addHeading("Contributor capacity").addRaw(summary).write();
}

export async function markCapacityRestriction({ github, context, core, candidate }) {
  const number = candidate.number;
  if (!labelsOf(candidate).includes(CAPACITY_LABEL)) {
    try {
      await github.rest.issues.getLabel({ ...context.repo, name: CAPACITY_LABEL });
    } catch (error) {
      if (error.status !== 404) {
        throw error;
      }
      await github.rest.issues.createLabel({
        ...context.repo,
        name: CAPACITY_LABEL,
        color: "D93F0B",
        description: "New submission exceeds 20 active PRs after verified handoff protection.",
      });
    }
    await addLabelsWithinCap({
      github,
      core,
      ...context.repo,
      issueNumber: number,
      labels: [CAPACITY_LABEL],
    });
  }
}

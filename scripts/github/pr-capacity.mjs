import {
  READY_FOR_MAINTAINER,
  admissionKey,
  cheapProtection,
  freshTarget,
  labelsOf,
  ownershipProtection,
  reader,
  snapshotOf,
  time,
  trustedBarnacle,
  verifiedComment,
} from "./barnacle-state.mjs";
import { addLabelsWithinCap } from "./labeler-labels.mjs";

export const ACTIVE_PR_LIMIT = 20;
const PROTECTED_PR_LIMIT = 10;
const PRIOR_PROTECTED_LIMIT = 10;
const LIMIT_LABEL = "r: too-many-prs";
const OVERRIDE_LABEL = "r: too-many-prs-override";

function episode(snapshot) {
  const { pr, timeline } = snapshot;
  if (
    !time(pr.created_at) ||
    timeline.some(
      (event) =>
        event.event === "reopened" &&
        (!Number.isSafeInteger(event.id) || event.id <= 0 || !time(event.created_at)),
    )
  ) {
    return null;
  }
  const reopened = timeline.findLast((event) => event.event === "reopened");
  return {
    key: reopened ? `reopen-${reopened.id}` : "initial",
    at: time(reopened?.created_at ?? pr.created_at),
  };
}

function admitted(snapshot, opening) {
  return snapshot.comments.some(
    (comment) =>
      trustedBarnacle(comment) &&
      comment.created_at === comment.updated_at &&
      time(comment.created_at) >= opening.at &&
      !snapshot.edits.some((edit) => edit.commentId === comment.id) &&
      comment.body
        .trimEnd()
        .endsWith(
          `<!-- barnacle-capacity:v1 item=${snapshot.pr.number} episode=${opening.key} admitted -->`,
        ),
  );
}

function possiblyProtected(snapshot, opening) {
  const events = snapshot.timeline.filter(
    (event) =>
      ["labeled", "unlabeled"].includes(event.event) &&
      event.label?.name?.toLowerCase() === READY_FOR_MAINTAINER,
  );
  if (events.some((event) => !time(event.created_at) || !Number.isSafeInteger(event.actor?.id))) {
    return true;
  }
  const ordered = events.toSorted((a, b) => time(a.created_at) - time(b.created_at) || a.id - b.id);
  const before = ordered.findLast((event) => time(event.created_at) <= opening.at);
  return Boolean(
    ordered.some(
      (event) =>
        event.event === "unlabeled" &&
        Math.floor(time(event.created_at) / 1000) === Math.floor(opening.at / 1000),
    ) ||
    before?.event === "labeled" ||
    ordered.some((event) => event.event === "labeled" && time(event.created_at) >= opening.at) ||
    (!events.length && labelsOf(snapshot.pr).includes(READY_FOR_MAINTAINER)),
  );
}

function protectedOpening(snapshot, opening) {
  return snapshot.timeline.some((event) => {
    const at = time(event.created_at);
    if (["assigned", "unassigned", "locked", "unlocked"].includes(event.event)) {
      return !at || at >= opening.at;
    }
    if (!["labeled", "unlabeled"].includes(event.event)) {
      return false;
    }
    const label = event.label?.name;
    return (
      (!at || at >= opening.at) &&
      (!label ||
        label.toLowerCase() === OVERRIDE_LABEL ||
        cheapProtection(
          { ...snapshot.pr, locked: false, labels: [{ name: label }] },
          "capacity",
        ) === "protected-label")
    );
  });
}

async function authorInventory(io, context, author) {
  const items = [];
  const visited = new Set();
  let after = null;
  let total;
  let observed = 0;
  for (let page = 0; page < 100; page++) {
    const response = await io.graphql(
      `query($login:String!,$after:String){rateLimit{cost remaining resetAt} user(login:$login){databaseId pullRequests(states:OPEN,first:100,after:$after){totalCount nodes{number headRefOid createdAt updatedAt isDraft labels(first:50){nodes{name} pageInfo{hasNextPage}} repository{nameWithOwner}} pageInfo{hasNextPage endCursor}}}}`,
      { login: author.login, after },
    );
    const list = response.user?.pullRequests;
    if (
      response.user?.databaseId !== author.id ||
      !Array.isArray(list?.nodes) ||
      !Number.isSafeInteger(list.totalCount) ||
      (total !== undefined && total !== list.totalCount) ||
      !list.pageInfo ||
      list.nodes.some(
        (item) =>
          !item?.repository?.nameWithOwner ||
          !Number.isSafeInteger(item.number) ||
          !item.headRefOid ||
          !time(item.createdAt) ||
          !time(item.updatedAt),
      )
    ) {
      throw new Error("Incomplete author inventory");
    }
    total = list.totalCount;
    observed += list.nodes.length;
    items.push(
      ...list.nodes.filter(
        (item) =>
          item.repository.nameWithOwner.toLowerCase() ===
          `${context.repo.owner}/${context.repo.repo}`.toLowerCase(),
      ),
    );
    if (!list.pageInfo.hasNextPage) {
      if (observed !== total || new Set(items.map((item) => item.number)).size !== items.length) {
        throw new Error("Incomplete author inventory");
      }
      return items.toSorted((a, b) => a.number - b.number);
    }
    after = list.pageInfo.endCursor;
    if (!after || visited.has(after)) {
      throw new Error("Incomplete author pagination");
    }
    visited.add(after);
  }
  throw new Error("Author inventory exceeds the bounded reader");
}

const advisoryLabels = new Set([
  LIMIT_LABEL,
  "beta-blocker",
  "gateway",
  "docs",
  "cli",
  "commands",
  "scripts",
  "docker",
  "deploy: cloudflare",
  "agents",
]);

export function capacityKey(pr) {
  return admissionKey({
    ...pr,
    labels: labelsOf(pr).filter(
      (label) =>
        !advisoryLabels.has(label) && !/^(?:size|plugin|channel|extensions|app): /.test(label),
    ),
  });
}

function sameInventoryRow(item, next, candidateNumber) {
  if (JSON.stringify(item) === JSON.stringify(next)) {
    return true;
  }
  return (
    item.number === candidateNumber &&
    next?.number === item.number &&
    item.headRefOid === next.headRefOid &&
    item.isDraft === next.isDraft &&
    item.createdAt === next.createdAt &&
    item.labels?.pageInfo?.hasNextPage === false &&
    next.labels?.pageInfo?.hasNextPage === false &&
    JSON.stringify(item.labels.nodes) !== JSON.stringify(next.labels.nodes) &&
    capacityKey({ labels: item.labels.nodes }) === capacityKey({ labels: next.labels.nodes })
  );
}

export async function readContributorCapacity(
  { github, checksGithub = github, context, candidate, now = Date.now() },
  retry = true,
) {
  try {
    const { isCapacityExempt } = await import("./barnacle-auto-response.mjs");
    const live = await freshTarget(github, context, candidate.number);
    if (live.state !== "open" || live.merged) {
      return { status: "reconcile", reason: "The candidate is no longer open." };
    }
    if (await isCapacityExempt(github, context, live)) {
      return { status: "exempt", candidate: { pr: live } };
    }
    const { verifiedReadyHandoff } = await import("./stale-lifecycle.mjs");
    const io = reader(checksGithub, checksGithub, context, 4500);
    const inventory = await authorInventory(io, context, live.user);
    if (!inventory.some((item) => item.number === live.number)) {
      throw new Error("Candidate is absent from author inventory");
    }
    const entries = [];
    for (const item of inventory) {
      const labels = item.labels;
      if (
        item.number !== live.number &&
        labels?.pageInfo?.hasNextPage === false &&
        Array.isArray(labels.nodes) &&
        labels.nodes.every((label) => label?.name) &&
        (item.isDraft === true ||
          !labelsOf({ labels: labels.nodes }).includes(READY_FOR_MAINTAINER))
      ) {
        entries.push({ number: item.number, readiness: { state: "not-ready" }, item });
        continue;
      }
      let snapshot;
      let readiness;
      try {
        const observe = () =>
          snapshotOf(
            checksGithub,
            checksGithub,
            io,
            item.number,
            "pull-request",
            (pr) => !pr.draft && labelsOf(pr).includes(READY_FOR_MAINTAINER),
          );
        snapshot = await observe();
        if (item.number === live.number && snapshot.unstable) {
          snapshot = await observe();
        }
        if (
          snapshot.pr.state !== "open" ||
          snapshot.pr.user?.id !== live.user.id ||
          snapshot.pr.head.sha !== item.headRefOid ||
          (item.number !== live.number && snapshot.pr.updated_at !== item.updatedAt) ||
          snapshot.unstable
        ) {
          throw new Error("Author inventory changed during observation");
        }
        readiness = verifiedReadyHandoff(snapshot, now);
      } catch (error) {
        snapshot = undefined;
        readiness = { state: "unknown", reason: error.message };
      }
      entries.push({ number: item.number, snapshot, readiness });
    }
    const ready = entries
      .filter((item) => item.readiness.state === "ready")
      .toSorted((a, b) => a.readiness.since - b.readiness.since || a.number - b.number);
    const unknown = entries.filter((item) => item.readiness.state === "unknown");
    const protectedCount = Math.min(ready.length, PROTECTED_PR_LIMIT);
    const active = entries.length - protectedCount;
    const minimumActive =
      entries.length - Math.min(ready.length + unknown.length, PROTECTED_PR_LIMIT);
    if (minimumActive > ACTIVE_PR_LIMIT) {
      for (const entry of entries) {
        if (entry.item) {
          entry.snapshot = {
            pr: { created_at: entry.item.createdAt, labels: entry.item.labels?.nodes },
            timeline: await io.pages(checksGithub.rest.issues.listEventsForTimeline, {
              issue_number: entry.number,
            }),
          };
        }
      }
    }
    const current = entries.find((item) => item.number === live.number);
    const latest = await authorInventory(io, context, live.user);
    if (
      current.snapshot?.unstable ||
      inventory.length !== latest.length ||
      inventory.some((item, i) => !sameInventoryRow(item, latest[i], live.number)) ||
      current.snapshot?.pr.updated_at !==
        latest.find((item) => item.number === live.number)?.updatedAt
    ) {
      if (retry) {
        return readContributorCapacity({ github, checksGithub, context, candidate, now }, false);
      }
      throw new Error("Author inventory changed during observation");
    }
    if (!current.snapshot || capacityKey(current.snapshot.pr) !== capacityKey(live)) {
      throw new Error("Candidate changed during observation");
    }
    const opening = episode(current.snapshot);
    if (!opening || opening.at > now) {
      throw new Error("Candidate opening is unverified");
    }
    const result = {
      open: entries.length,
      protected: protectedCount,
      active,
      available: Math.max(0, ACTIVE_PR_LIMIT - active),
      complete: unknown.length === 0,
      protectedNumbers: unknown.length
        ? []
        : ready.slice(0, protectedCount).map((item) => item.number),
      candidate: current.snapshot,
      episode: opening.key,
      openingAt: opening.at,
    };
    if (admitted(current.snapshot, opening)) {
      return { ...result, status: "admit", recorded: true };
    }
    if (
      active <= ACTIVE_PR_LIMIT ||
      (current.readiness.state === "ready" && ready.length + unknown.length <= PROTECTED_PR_LIMIT)
    ) {
      return { ...result, status: "admit" };
    }
    if (
      minimumActive <= ACTIVE_PR_LIMIT ||
      current.readiness.state === "unknown" ||
      entries.some(
        (item) =>
          !item.snapshot ||
          item.snapshot.historyProtection ||
          (item === current && item.snapshot.activityProtection) ||
          !episode(item.snapshot),
      )
    ) {
      return {
        ...result,
        status: "reconcile",
        reason:
          "Some handoff or opening evidence is unavailable; no allowance or closure is guessed.",
      };
    }
    if (
      entries.some(
        (item) =>
          item.number !== live.number &&
          Math.floor(episode(item.snapshot).at / 1000) === Math.floor(opening.at / 1000) &&
          (opening.key !== "initial" || episode(item.snapshot).key !== "initial"),
      )
    ) {
      return {
        ...result,
        status: "reconcile",
        reason: "Opening order is ambiguous; no admission or closure is guessed.",
      };
    }
    const original = entries.filter((item) => {
      const at = episode(item.snapshot).at;
      return at < opening.at || (at === opening.at && item.number <= live.number);
    });
    if (original.length <= ACTIVE_PR_LIMIT) {
      return {
        ...result,
        status: "admit",
        preserved: true,
        reason: "This opening precedes the excess submissions.",
      };
    }
    const possible = original.filter(
      (item) => item.readiness.state === "unknown" || possiblyProtected(item.snapshot, opening),
    );
    if (
      possible.includes(current) ||
      original.length - Math.min(possible.length, PRIOR_PROTECTED_LIMIT) <= ACTIVE_PR_LIMIT ||
      protectedOpening(current.snapshot, opening)
    ) {
      return {
        ...result,
        status: "reconcile",
        reason:
          "An earlier admission or protected opening cannot be excluded; this PR stays open and counted.",
      };
    }
    return { ...result, status: "restrict" };
  } catch (error) {
    return {
      status: "reconcile",
      reason: `Capacity evidence is unavailable (${Number.isInteger(error.status) ? error.status : "incomplete read"}); ask a maintainer to reconcile it.`,
    };
  }
}

export function capacityMessage(result) {
  if (result.status === "exempt") {
    return "The existing contributor-capacity exemption applies to this PR.";
  }
  if (!Number.isSafeInteger(result.open)) {
    return `Capacity could not be verified. ${result.reason ?? "Please ask a maintainer to reconcile it."}`;
  }
  const counts = result.complete
    ? `${result.active} active, ${result.protected}/${PROTECTED_PR_LIMIT} protected maintainer-ready PRs, ${result.available} available slots`
    : `at most ${result.active} active and at least ${result.protected} verified protected handoffs; some evidence is unavailable`;
  return `Contributor capacity: ${counts} (${result.open} open). The limit is ${ACTIVE_PR_LIMIT} active PRs plus up to ${PROTECTED_PR_LIMIT} verified maintainer-ready handoffs.\n\nKeep finished fixes open. Resolve the next contributor action on active work, or ask a maintainer to verify the handoff or apply the existing override. ${result.reason ?? ""}`.trim();
}

export function admissionBody(result) {
  return `${capacityMessage(result)}\n\nThis PR stays open under the capacity policy; other contribution rules still apply.\n\n<!-- barnacle-capacity:v1 item=${result.candidate.pr.number} episode=${result.episode} admitted -->\n`;
}

export function openingRewrite({ pr, timeline }, openingAt) {
  const rewrite = timeline?.findLast((entry) => entry.event === "head_ref_force_pushed");
  return rewrite?.commit_id &&
    Number.isSafeInteger(rewrite.actor?.id) &&
    rewrite.actor.id === pr.user?.id &&
    rewrite.commit_id === pr.head?.sha &&
    time(rewrite.created_at) >= openingAt
    ? rewrite
    : undefined;
}

export function currentCapacityEvent(context, result) {
  const event = context.payload.pull_request;
  if (!event?.head?.sha || !result.candidate || cheapProtection(event, "capacity")) {
    return false;
  }
  const { pr, timeline } = result.candidate;
  if (event.head.sha !== pr.head?.sha) {
    const commits = new Set(
      timeline?.filter((entry) => entry.event === "committed").map((entry) => entry.sha),
    );
    if (
      !(commits.has(event.head.sha) && commits.has(pr.head?.sha)) &&
      !openingRewrite(result.candidate, result.openingAt)
    ) {
      return false;
    }
  }
  return context.payload.action === "opened"
    ? result.episode === "initial"
    : context.payload.action === "reopened" &&
        Math.floor(time(event.updated_at) / 1000) === Math.floor(result.openingAt / 1000);
}

const capacityReason =
  /^(?:closing|withdrawing)(?: this(?: PR| pull request)?)?(?: for now)? (?:to free(?: up)? (?:a|an open)[ -]PR slot|to stay under the (?:20[ -])?(?:open[ -])?PR limit|(?:due to|because of) (?:the )?(?:20[ -])?(?:open[ -])?PR limit)\.?$/i;

const contraryIntent =
  /\b(?:superseded|replaced by|replacement PR|withdrawn|declined|abandoned|do not (?:pursue|revive|reopen))\b/i;

function declined(item) {
  return labelsOf(item).some((label) =>
    /^(?:r:|dirty$|invalid$|duplicate$|wontfix$|not planned$|declined$|superseded$)/.test(label),
  );
}

function otherProposal(timeline, pr) {
  return timeline.some((entry) => {
    if (entry.event !== "cross-referenced") {
      return false;
    }
    const source = entry.source?.issue;
    if (!source) {
      return true;
    }
    if (!source.pull_request || source.node_id === pr.node_id) {
      return false;
    }
    const earlier = (value) => time(value) > 0 && time(value) < time(pr.created_at);
    return (
      source.state !== "closed" ||
      source.pull_request.merged_at !== null ||
      !earlier(source.closed_at) ||
      !earlier(entry.created_at) ||
      !earlier(entry.updated_at)
    );
  });
}

function explicitWithdrawal(snapshot, event, since) {
  const { pr, timeline, comments } = snapshot;
  const [before, closed] = timeline.filter((entry) => entry.event !== "cross-referenced").slice(-2);
  const reason = comments.at(-1);
  const at = time(pr.closed_at);
  return (
    pr.node_id === event.node_id &&
    pr.user.id === event.user.id &&
    pr.head.sha === event.head.sha &&
    pr.closed_at === event.closed_at &&
    pr.merged === false &&
    pr.locked === false &&
    !cheapProtection(pr, "withdrawal") &&
    !snapshot.ownershipProtection &&
    !declined(pr) &&
    !contraryIntent.test(pr.title) &&
    !contraryIntent.test(pr.body) &&
    closed?.event === "closed" &&
    closed.actor?.id === pr.user.id &&
    time(closed.created_at) >= at &&
    time(closed.created_at) <= at + 1000 &&
    before?.event === "commented" &&
    Number.isSafeInteger(before.id) &&
    before.id === reason?.id &&
    reason.user?.id === pr.user.id &&
    reason.created_at === reason.updated_at &&
    time(reason.created_at) > since &&
    at >= time(reason.created_at) &&
    at - time(reason.created_at) <= 60_000 &&
    capacityReason.test(reason.body.trim()) &&
    !timeline.some((entry) => entry.event === "reopened") &&
    !otherProposal(timeline, pr) &&
    !snapshot.edits.some((edit) => !edit.commentId && time(edit.editedAt) >= since) &&
    !comments.some(
      (comment) =>
        comment !== reason &&
        comment.user?.type !== "Bot" &&
        (comment.user?.id !== pr.user.id ||
          time(comment.updated_at) >= since ||
          contraryIntent.test(comment.body)),
    ) &&
    !snapshot.reviews.some(
      (review) =>
        review.state === "CHANGES_REQUESTED" ||
        (review.author?.__typename === "User" && review.state !== "APPROVED"),
    ) &&
    !snapshot.reviewComments.some((comment) => comment.user?.type !== "Bot")
  );
}

function complete(connection) {
  return (
    connection?.pageInfo?.hasNextPage === false &&
    Array.isArray(connection.nodes) &&
    connection.totalCount === connection.nodes.length &&
    connection.nodes.every((node) => node?.id)
  );
}

async function uncoveredIssues(io, pr, repository) {
  const result = await io.graphql(
    `query($owner:String!,$repo:String!,$number:Int!) {
      rateLimit { cost remaining resetAt }
      repository(owner:$owner,name:$repo) {
        pullRequest(number:$number) {
          id state headRefOid updatedAt
          closingIssuesReferences(first:10) {
            totalCount pageInfo { hasNextPage }
            nodes {
              id number state locked updatedAt duplicateOf { id } repository { nameWithOwner }
              closedByPullRequestsReferences(first:100,includeClosedPrs:true) {
                totalCount pageInfo { hasNextPage }
                nodes { id state }
              }
            }
          }
        }
      }
    }`,
    { number: pr.number },
  );
  const current = result.repository?.pullRequest;
  const links = current?.closingIssuesReferences;
  if (
    current?.id !== pr.node_id ||
    current.state !== "CLOSED" ||
    current.headRefOid !== pr.head.sha ||
    !time(pr.updated_at) ||
    time(current.updatedAt) !== time(pr.updated_at) ||
    !complete(links)
  ) {
    throw new Error("Incomplete or changed withdrawal links");
  }
  return links.nodes.filter((issue) => {
    const refs = issue.closedByPullRequestsReferences;
    return (
      issue.repository?.nameWithOwner === repository &&
      issue.state === "OPEN" &&
      issue.locked === false &&
      issue.duplicateOf === null &&
      Number.isSafeInteger(issue.number) &&
      issue.number > 0 &&
      complete(refs) &&
      refs.nodes.some((ref) => ref.id === pr.node_id) &&
      refs.nodes.every((ref) => ref.state === "CLOSED")
    );
  });
}

export async function reportCapacityWithdrawal({
  github,
  checksGithub,
  context,
  core,
  expectedAppId,
}) {
  const event = context.payload.pull_request;
  const repository = `${context.repo.owner}/${context.repo.repo}`;
  if (
    context.eventName !== "pull_request_target" ||
    repository !== "openclaw/openclaw" ||
    !event?.node_id ||
    !event.head?.sha ||
    !Number.isSafeInteger(event.user?.id) ||
    event.user.type !== "User" ||
    context.payload.sender?.id !== event.user.id ||
    event.merged !== false ||
    cheapProtection(event, "withdrawal") ||
    !labelsOf(event).includes(READY_FOR_MAINTAINER)
  ) {
    return;
  }
  const io = reader(checksGithub, checksGithub, context, 4500);
  const { verifiedReadyHead } = await import("./stale-lifecycle.mjs");
  const review = () =>
    core.info(`Withdrawal #${event.number}: check intent, final head and linked work manually.`);
  let issues;
  let pr;
  try {
    const snapshot = await snapshotOf(checksGithub, checksGithub, io, event.number);
    pr = snapshot.pr;
    const handoff = verifiedReadyHead(snapshot, time(pr.closed_at));
    if (handoff.state !== "ready" || !explicitWithdrawal(snapshot, event, handoff.since)) {
      review();
      return;
    }
    issues = await uncoveredIssues(io, pr, repository);
  } catch {
    review();
    return;
  }
  const unconfirmed = [];
  for (const { id, number } of issues) {
    const target = { issue_number: number };
    const marker = `<!-- barnacle-withdrawal:v1 pr=${pr.number} issue=${number} -->`;
    try {
      const comments = await io.pages(github.rest.issues.listComments, target);
      if (comments.some((comment) => trustedBarnacle(comment) && comment.body.includes(marker))) {
        continue;
      }
      const timeline = await io.pages(github.rest.issues.listEventsForTimeline, target);
      const { data: issue } = await io.call(github.rest.issues.get, target);
      if (
        otherProposal(timeline, pr) ||
        issue.node_id !== id ||
        !time(issue.updated_at) ||
        !Array.isArray(issue.labels) ||
        issue.pull_request ||
        issue.locked !== false ||
        cheapProtection(issue) ||
        declined(issue) ||
        (await ownershipProtection(io, issue)) ||
        !(await uncoveredIssues(io, pr, repository)).some(
          (link) =>
            link.id === id &&
            link.number === number &&
            time(link.updatedAt) === time(issue.updated_at),
        )
      ) {
        review();
        continue;
      }
    } catch {
      review();
      continue;
    }
    const body = `To free a PR slot, the author closed [PR #${pr.number}](https://github.com/${repository}/pull/${pr.number}) without merging it.\n\n${marker}\n`;
    let failure = "create";
    try {
      const { data: posted } = await io.call(github.rest.issues.createComment, { ...target, body });
      failure = "readback";
      const { data: stored } = await io.call(github.rest.issues.getComment, {
        comment_id: posted.id,
      });
      if (verifiedComment(stored, body, expectedAppId)) {
        continue;
      }
      failure = "receipt mismatch";
    } catch (error) {
      if (Number.isInteger(error.status)) {
        failure += ` HTTP ${error.status}`;
      }
    }
    const receipts = await io.pages(github.rest.issues.listComments, target).catch((error) => {
      failure += Number.isInteger(error.status)
        ? `; receipt lookup HTTP ${error.status}`
        : "; receipt lookup failed";
      return [];
    });
    if (!receipts.some((comment) => verifiedComment(comment, body, expectedAppId))) {
      unconfirmed.push(`#${number} (${failure})`);
    }
  }
  if (unconfirmed.length) {
    throw new Error(`Unconfirmed withdrawal notices: ${unconfirmed.join(", ")}`);
  }
}

export async function syncContributorCapacityLabel({
  github,
  checksGithub = github,
  context,
  core = console,
}) {
  const candidate = context.payload.pull_request;
  if (
    !candidate ||
    (!["opened", "reopened"].includes(context.payload.action) &&
      !labelsOf(candidate).includes(LIMIT_LABEL))
  ) {
    return;
  }
  const result = await readContributorCapacity({ github, checksGithub, context, candidate });
  core.info(capacityMessage(result));
  if (!["admit", "restrict", "exempt"].includes(result.status)) {
    return;
  }
  const observed = result.candidate.pr;
  const live = await freshTarget(github, context, observed.number);
  if (admissionKey(live) !== admissionKey(observed) || live.updated_at !== observed.updated_at) {
    core.info("Capacity target changed; label reconciliation deferred.");
    return;
  }
  const target = { ...context.repo, issue_number: live.number };
  if (result.status !== "restrict") {
    if (labelsOf(live).includes(LIMIT_LABEL)) {
      try {
        await github.rest.issues.removeLabel({ ...target, name: LIMIT_LABEL });
      } catch (error) {
        if (error.status !== 404) {
          throw error;
        }
      }
    }
    return;
  }
  if (labelsOf(live).includes(LIMIT_LABEL)) {
    return;
  }
  try {
    await github.rest.issues.getLabel({ ...context.repo, name: LIMIT_LABEL });
  } catch (error) {
    if (error.status !== 404) {
      throw error;
    }
    try {
      await github.rest.issues.createLabel({
        ...context.repo,
        name: LIMIT_LABEL,
        color: "D93F0B",
        description: "New submission exceeds verified active contributor capacity",
      });
    } catch (creation) {
      if (creation.status !== 422) {
        throw creation;
      }
    }
  }
  await addLabelsWithinCap({
    github,
    core,
    ...context.repo,
    issueNumber: live.number,
    labels: [LIMIT_LABEL],
  });
}

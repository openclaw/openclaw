export const BARNACLE = new Map([
  [257215752, 2729701],
  [264559031, 2971289],
]);
export const CLAWSWEEPER = 274271284;
export const READY_FOR_MAINTAINER = "status: 👀 ready for maintainer look";
export const WAITING = "status: ⏳ waiting on maintainer";
export const DECISION = "status: needs maintainer proof decision";
export const PR_HANDOFFS = [READY_FOR_MAINTAINER, WAITING, DECISION];
const SECURITY_BOUNDARY = "merge-risk: 🚨 security-boundary";
const PROTECTED = new Set([
  "maintainer",
  "pinned",
  "hold",
  "in-progress",
  "clawsweeper:queueable-fix",
  "no-stale",
  "bad-barnacle",
  "p0",
  "p1",
  READY_FOR_MAINTAINER,
  "security",
  "impact:security",
  "clawsweeper:needs-security-review",
  "security-review-required",
  "security-sensitive-changed",
  SECURITY_BOUNDARY,
]);
const ROLES = new Set(["admin", "maintain", "write"]);
const ASSOCIATIONS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
const ACTIVITY_EVENTS = new Set([
  "renamed",
  "reopened",
  "convert_to_draft",
  "ready_for_review",
  "review_requested",
  "review_dismissed",
  "assigned",
  "unassigned",
  "labeled",
  "unlabeled",
  "base_ref_changed",
]);
const HEAD_EVENTS = new Set(["head_ref_force_pushed", "head_ref_deleted", "base_ref_force_pushed"]);
export function humanActivityAt(snapshot, ignoredComment) {
  let latest = time(snapshot.pr.created_at);
  for (const comment of [...snapshot.comments, ...snapshot.reviewComments, ...snapshot.reviews]) {
    if (comment.id !== ignoredComment && !automated(comment.user ?? comment.author)) {
      latest = Math.max(
        latest,
        time(comment.submitted_at ?? comment.submittedAt),
        time(comment.created_at ?? comment.createdAt),
      );
    }
  }
  for (const edit of snapshot.edits ?? []) {
    if (!automated(edit.editor)) {
      latest = Math.max(latest, time(edit.editedAt));
    }
  }
  for (const event of snapshot.timeline) {
    if (
      HEAD_EVENTS.has(event.event) ||
      (ACTIVITY_EVENTS.has(event.event) && !automated(event.actor))
    ) {
      latest = Math.max(latest, time(event.created_at));
    }
  }
  return latest;
}
export const time = (value) => Date.parse(value ?? "") || 0;
const automated = (user) =>
  user?.type === "Bot" ||
  user?.__typename === "Bot" ||
  BARNACLE.has(user?.id) ||
  user?.id === CLAWSWEEPER;
export const trustedBarnacle = (comment) =>
  BARNACLE.has(comment.user?.id) &&
  BARNACLE.get(comment.user.id) === comment.performed_via_github_app?.id;
export const verifiedComment = (comment, body, expectedAppId, existing = false) =>
  comment?.body === body &&
  comment.created_at === comment.updated_at &&
  trustedBarnacle(comment) &&
  (existing || comment.performed_via_github_app.id === expectedAppId);
export const labelsOf = (pr) =>
  (pr.labels ?? []).map((label) => (typeof label === "string" ? label : label.name).toLowerCase());
export function hasMaintainerMetadata(item) {
  return ASSOCIATIONS.has(item.author_association) || labelsOf(item).includes("maintainer");
}
export function cheapProtection(pr, policy = "response") {
  if (pr.state !== "open" || pr.merged || pr.locked) {
    return "closed-or-merged";
  }
  const stale = policy === "stale";
  if (
    labelsOf(pr).some((label) => {
      if (policy === "capacity" && label === READY_FOR_MAINTAINER) {
        return false;
      }
      if (
        stale &&
        (label === "maintainer" ||
          (pr.head && label === READY_FOR_MAINTAINER) ||
          (pr.head && label === SECURITY_BOUNDARY))
      ) {
        return false;
      }
      return PROTECTED.has(label);
    })
  ) {
    return "protected-label";
  }
  if (!pr.head && labelsOf(pr).includes("enhancement")) {
    return "protected-label";
  }
  if (!stale && ASSOCIATIONS.has(pr.author_association)) {
    return "maintainer-author";
  }
  return null;
}

export function admissionKey(item) {
  return JSON.stringify([
    item.state,
    item.merged,
    Boolean(item.locked),
    item.title,
    item.body,
    item.user?.id,
    item.author_association,
    item.head?.sha,
    item.milestone?.id,
    labelsOf(item).toSorted(),
    (item.assignees ?? []).map((user) => user.id ?? user.login).toSorted(),
  ]);
}

export async function freshTarget(github, context, number) {
  const { data: issue } = await github.rest.issues.get({ ...context.repo, issue_number: number });
  if (!issue.pull_request) {
    return issue;
  }
  const { data: pr } = await github.rest.pulls.get({ ...context.repo, pull_number: number });
  return { ...pr, locked: issue.locked, closed_by: issue.closed_by };
}

async function repositoryPermission(io, login) {
  try {
    const { data } = await io.call(io.github.rest.repos.getCollaboratorPermissionLevel, {
      username: login,
    });
    return { id: data.user?.id, writer: ROLES.has(data.permission) || ROLES.has(data.role_name) };
  } catch (error) {
    if (error.status === 403 || error.status === 404) {
      return null;
    }
    throw error;
  }
}

function hasReviewHandoff(pr, timeline) {
  return (
    pr.head &&
    (labelsOf(pr).some((name) => PR_HANDOFFS.includes(name)) ||
      timeline.some(
        (entry) =>
          entry.event === "unlabeled" && PR_HANDOFFS.includes(entry.label?.name?.toLowerCase()),
      ))
  );
}

async function outstandingChangeRequests(io, pr, reviews, timeline, reviewScope) {
  const dismissals = new Map();
  for (const event of timeline) {
    const dismissed = event.dismissed_review;
    if (event.event === "review_dismissed" && dismissed && time(event.created_at)) {
      dismissals.set(String(dismissed.review_id), {
        at: time(event.created_at),
        state: dismissed.state,
      });
    }
  }
  const decisions = [];
  for (const review of reviews) {
    const { author, commit_id, submittedAt, id } = review;
    const at = time(submittedAt);
    if (
      (reviewScope !== "all-heads" && commit_id !== pr.head.sha) ||
      author?.__typename !== "User" ||
      !Number.isSafeInteger(author.id) ||
      author.id <= 0 ||
      !at
    ) {
      continue;
    }
    let state = review.state;
    let dismissedAt = 0;
    if (state === "DISMISSED" && Number.isSafeInteger(id) && id > 0) {
      const original = dismissals.get(String(id));
      if (
        original?.at > at &&
        ["changes_requested", "approved", "commented"].includes(original.state)
      ) {
        state = original.state.toUpperCase();
        dismissedAt = original.at;
      }
    }
    if (["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(state)) {
      decisions.push({ author, at, state, dismissedAt });
    }
  }
  const requested = [];
  for (const [id, history] of Map.groupBy(decisions, (review) => review.author.id)) {
    const ordered = history.toSorted(
      (a, b) =>
        a.at - b.at ||
        Number(b.state === "CHANGES_REQUESTED") - Number(a.state === "CHANGES_REQUESTED"),
    );
    const login = ordered.at(-1).author.login;
    if (!login || !ordered.some((review) => review.state === "CHANGES_REQUESTED")) {
      continue;
    }
    const permission = await repositoryPermission(io, login);
    if (!permission && reviewScope === "all-heads") {
      throw new Error("Incomplete reviewer authority");
    }
    if (!permission?.writer || permission.id !== id) {
      continue;
    }
    for (const [index, review] of ordered.entries()) {
      if (review.state !== "CHANGES_REQUESTED") {
        continue;
      }
      const { at, dismissedAt: dismissal } = review;
      const next = ordered[index + 1];
      const superseded = next?.at ?? 0;
      const until = dismissal && (!superseded || dismissal < superseded) ? dismissal : superseded;
      requested.push({
        at,
        until,
        resumed: Boolean(until && (until === dismissal || next?.state === "APPROVED")),
      });
    }
  }
  return requested;
}

export async function ownershipProtection(io, item) {
  let maintainer = false;
  for (const user of [item.user, ...(item.assignees ?? [])]) {
    if (!user?.login) {
      return "unknown-ownership";
    }
    const permission = await repositoryPermission(io, user.login);
    if (!permission) {
      return "unknown-ownership";
    }
    maintainer ||= permission.writer;
  }
  return maintainer ? "maintainer-ownership" : null;
}

export function trustedClawSweeper(comment) {
  return comment.user?.id === CLAWSWEEPER && comment.performed_via_github_app?.id === 3306130;
}

export function securityProtection(comments, pr) {
  for (const comment of comments) {
    if (!trustedClawSweeper(comment)) {
      continue;
    }
    for (const marker of comment.body.matchAll(
      /<!--\s*clawsweeper-(security|verdict|review-state):([a-z-]+)([\s\S]*?)-->/g,
    )) {
      if (marker[1] !== "security" || marker[2] !== "security-sensitive") {
        continue;
      }
      const item = /\bitem=(\d+)\b/.exec(marker[3]);
      const sha = /\bsha=([0-9a-f]{40})\b/.exec(marker[3]);
      if (!item || !sha) {
        return "unknown-security-marker";
      }
      if (Number(item[1]) !== pr.number) {
        continue;
      }
      return sha[1] === pr.head?.sha ? "security-review-required" : "unknown-security-head";
    }
  }
  return null;
}

export function reader(github, checksGithub, context, budget) {
  let requests = 0;
  const usage = { app: 0, checks: 0, graphql: 0 };
  const quotas = {};
  const exhausted = (reason) =>
    Object.assign(
      new Error(
        `Stale PR API budget exhausted: ${reason}; checkpoint includes only completed decisions`,
      ),
      { code: "STALE_PR_BUDGET" },
    );
  const reserve = (needed) => {
    const total = Object.values(needed).reduce((sum, count) => sum + count, 0);
    if (requests + total > budget) {
      throw exhausted(`${requests}/${budget}, need ${total}`);
    }
    for (const [lane, count] of Object.entries(needed)) {
      if (quotas[lane] && quotas[lane].remaining < count + 10) {
        throw exhausted(`${lane} remaining=${quotas[lane].remaining}, reset=${quotas[lane].reset}`);
      }
    }
  };
  const take = (lane) => {
    reserve({ [lane]: 1 });
    requests++;
    usage[lane]++;
    if (quotas[lane]) {
      quotas[lane].remaining--;
    }
  };
  const update = (lane, remaining, reset) => {
    if (!Number.isFinite(Number(remaining))) {
      return;
    }
    const previous = quotas[lane];
    quotas[lane] = {
      remaining: previous ? Math.min(previous.remaining, Number(remaining)) : Number(remaining),
      reset,
    };
  };
  const call = async (method, params, lane = "app") => {
    take(lane);
    const response = await method({ ...context.repo, ...params });
    update(
      lane,
      response.headers?.["x-ratelimit-remaining"],
      response.headers?.["x-ratelimit-reset"],
    );
    return response;
  };
  const init = async () => {
    const results = await Promise.allSettled([
      call(github.rest.rateLimit.get, {}),
      call(checksGithub.rest.rateLimit.get, {}, "checks"),
    ]);
    const failure = results.find((result) => result.status === "rejected");
    if (failure) {
      throw failure.reason;
    }
    const [app, checks] = results.map((result) => result.value.data.resources);
    for (const [lane, resource] of [
      ["app", app.core],
      ["checks", checks.core],
      ["graphql", checks.graphql],
    ]) {
      if (!resource || !Number.isFinite(resource.remaining)) {
        throw new Error(`Missing ${lane} quota evidence`);
      }
      quotas[lane] = { remaining: resource.remaining, reset: resource.reset };
    }
  };
  const pages = async (method, params, key, lane = "app") => {
    const rows = [];
    for (let page = 1; page <= 100; page++) {
      const { data } = await call(method, { ...params, per_page: 100, page }, lane);
      if (key === "workflow_runs" && data.total_count > 1000) {
        const error = new Error("Filtered workflow history exceeds GitHub's 1000-run limit");
        error.code = "STALE_PR_HISTORY";
        throw error;
      }
      const batch = key ? data[key] : data;
      rows.push(...batch);
      if (batch.length < 100) {
        if (key === "jobs" && data.total_count !== rows.length) {
          throw Object.assign(new Error("Incomplete workflow job inventory"), {
            code: "STALE_PR_JOBS_INCOMPLETE",
          });
        }
        return rows;
      }
    }
    throw new Error("Stale PR pagination incomplete after 100 pages; checkpoint unchanged");
  };
  const repositoryIssues = async (params, initialMaxPages = 100) => {
    const issues = new Map();
    const visited = new Set();
    let position = {};
    let maxPages = initialMaxPages;
    for (let page = 0; page < maxPages; page++) {
      const { data, headers } = await call(github.rest.issues.listForRepo, {
        ...params,
        per_page: 100,
        ...position,
      });
      for (const issue of data) {
        if (!issues.has(issue.number)) {
          issues.set(issue.number, issue);
        }
      }
      const next = headers?.link?.match(/<([^>]+)>;\s*rel="next"/i)?.[1];
      if (!next) {
        return [...issues.values()];
      }
      const query = new URL(next).searchParams;
      const key = ["after", "before", "page"].find((name) => query.get(name));
      if (!key) {
        throw new Error("Stale issue pagination missing position; checkpoint unchanged");
      }
      const value = query.get(key);
      if (key === "page") {
        maxPages = Math.min(maxPages, 100);
      }
      const marker = `${key}:${value}`;
      if (visited.has(marker)) {
        throw new Error("Stale issue pagination repeated a position; checkpoint unchanged");
      }
      visited.add(marker);
      position = { [key]: value };
    }
    throw new Error(
      `Stale issue pagination incomplete after ${maxPages} pages; checkpoint unchanged`,
    );
  };
  const graphql = async (query, variables) => {
    take("graphql");
    const response = await checksGithub.graphql(query, { ...context.repo, ...variables });
    if (!response.rateLimit || !Number.isSafeInteger(response.rateLimit.cost)) {
      throw new Error("Missing GraphQL quota evidence");
    }
    usage.graphql += Math.max(0, response.rateLimit.cost - 1);
    update("graphql", response.rateLimit.remaining, response.rateLimit.resetAt);
    return response;
  };
  return {
    github,
    call,
    pages,
    repositoryIssues,
    graphql,
    reserve,
    init,
    count: () => requests,
    usage: () => ({ ...usage }),
    quotas: () => structuredClone(quotas),
  };
}

async function contentEdits(io, contents) {
  const edits = [];
  const fields = `id ...on Comment{lastEditedAt userContentEdits(first:100,after:$after){totalCount nodes{id editedAt editor{__typename ...on User{id:databaseId} ...on Bot{id:databaseId}}} pageInfo{hasNextPage endCursor}}}`;
  let protection = null;
  const collect = async (content, initial) => {
    let node = initial;
    let latest = 0;
    let count = 0;
    const seen = new Set();
    for (let page = 0; page < 100; page++) {
      const history = node?.userContentEdits;
      if (
        node?.id !== content.nodeId ||
        !history?.nodes ||
        typeof history.pageInfo?.hasNextPage !== "boolean"
      ) {
        protection = "unknown-edit-history";
        return;
      }
      for (const edit of history.nodes) {
        if (
          !time(edit?.editedAt) ||
          !edit.id ||
          seen.has(edit.id) ||
          !Number.isSafeInteger(edit.editor?.id) ||
          edit.editor.id <= 0
        ) {
          protection = "unknown-edit-identity";
          return;
        }
        latest = Math.max(latest, time(edit.editedAt));
        count++;
        seen.add(edit.id);
        edits.push({ ...edit, commentId: content.commentId });
      }
      if (!history.pageInfo.hasNextPage) {
        if (
          count !== history.totalCount ||
          (node.lastEditedAt && latest !== time(node.lastEditedAt))
        ) {
          protection = "incomplete-edit-history";
        }
        return;
      }
      if (!history.pageInfo.endCursor) {
        break;
      }
      const response = await io.graphql(
        `query($id:ID!,$after:String){rateLimit{remaining resetAt cost} node(id:$id){${fields}}}`,
        { id: content.nodeId, after: history.pageInfo.endCursor },
      );
      node = response.node;
    }
    protection = "incomplete-edit-history";
  };
  for (let offset = 0; offset < contents.length; offset += 25) {
    const batch = contents.slice(offset, offset + 25);
    if (batch.some((content) => !content.nodeId)) {
      return { edits, activityProtection: "unknown-edit-history" };
    }
    const response = await io.graphql(
      `query($ids:[ID!]!,$after:String){rateLimit{remaining resetAt cost} nodes(ids:$ids){${fields}}}`,
      { ids: batch.map((content) => content.nodeId), after: null },
    );
    for (const content of batch) {
      await collect(
        content,
        response.nodes?.find((node) => node?.id === content.nodeId),
      );
    }
  }
  return { edits, activityProtection: protection };
}

export function sourceMatches(pr, run) {
  return (
    Number.isSafeInteger(pr.head.repo?.id) &&
    pr.head.repo.id > 0 &&
    typeof pr.head.ref === "string" &&
    pr.head.ref.length > 0 &&
    run.head_repository?.id === pr.head.repo.id &&
    run.head_branch === pr.head.ref
  );
}

export const GITHUB_ACTIONS_BOT = 41898282;

function singleSkip(run) {
  return run.status === "completed" && run.conclusion === "skipped" && (run.run_attempt ?? 1) === 1;
}

function required(run) {
  return run.status === "action_required" || run.conclusion === "action_required";
}

export function ciHandoff(snapshot) {
  const ci = selectCiHandoff(snapshot);
  return ci.unattributedRuns?.length || ci.unattributedApproval
    ? { protection: "unknown-ci-authorization", needsSourceCheck: true }
    : ci;
}

function selectCiHandoff({ pr, workflowRuns, timeline = [], uniqueSource = false, unexecuted }) {
  if (!pr.head) {
    return {};
  }
  const restored = timeline.findLast(
    (event) => event.event === "head_ref_force_pushed" && event.commit_id === pr.head.sha,
  );
  const currentSince = Math.max(time(pr.created_at), time(restored?.created_at));
  const candidates = (workflowRuns ?? []).filter(
    (run) =>
      run.event === "pull_request" &&
      run.path?.split("@", 1)[0] === ".github/workflows/ci.yml" &&
      run.head_sha === pr.head.sha &&
      (!run.pull_requests?.length || run.pull_requests.some((ref) => ref.number === pr.number)) &&
      (!run.head_repository?.id ||
        !pr.head.repo?.id ||
        run.head_repository.id === pr.head.repo.id) &&
      (!run.head_branch || !pr.head.ref || run.head_branch === pr.head.ref) &&
      (!time(run.created_at) || time(run.created_at) >= currentSince),
  );
  const unknown = { protection: "unknown-ci-authorization" };
  if (
    candidates.some((run) => required(run) && (!sourceMatches(pr, run) || !time(run.created_at)))
  ) {
    return unknown;
  }
  const sameRepository = pr.base?.repo?.id && pr.base.repo.id === pr.head.repo?.id;
  const ordered = candidates
    .filter((run) => sourceMatches(pr, run))
    .toSorted((a, b) => time(a.created_at) - time(b.created_at) || a.id - b.id);
  const approvalCapable = (run) =>
    required(run) || (sameRepository && run.actor?.id === GITHUB_ACTIONS_BOT && !singleSkip(run));
  const unattributed = uniqueSource ? [] : ordered.filter((run) => !run.pull_requests?.length);
  const shared = unattributed.length > 0;
  if (shared && (sameRepository ? !ordered.some(approvalCapable) : ordered.every(singleSkip))) {
    return {};
  }
  let pendingApproval = false;
  let needsExecution = false;
  const matching = [];
  for (const run of ordered) {
    if (shared && !run.pull_requests?.length) {
      needsExecution ||= required(run);
      continue;
    }
    if (!sameRepository || approvalCapable(run) || pendingApproval || needsExecution) {
      matching.push(run);
    }
    pendingApproval = required(run);
    if (!pendingApproval && !singleSkip(run) && !unexecuted?.has(run)) {
      needsExecution = false;
    }
  }
  const confirmed = matchingCiHandoff(pr, matching.toReversed(), unexecuted);
  if (!shared) {
    return confirmed;
  }
  const boundary = confirmed.forkRun
    ? time(confirmed.forkRun.created_at)
    : (confirmed.released ?? 0);
  let unattributedApproval = 0;
  const unattributedRuns = [];
  if (!confirmed.task) {
    for (const run of unattributed) {
      if (singleSkip(run) || (sameRepository && !approvalCapable(run))) {
        continue;
      }
      const created = time(run.created_at);
      if (!boundary || !created || (required(run) && created >= boundary)) {
        return { ...unknown, needsSourceCheck: true };
      }
      if (required(run)) {
        unattributedApproval = Math.max(unattributedApproval, created);
        continue;
      }
      const queued = run.status === "queued" && !run.conclusion && (run.run_attempt ?? 1) === 1;
      if (!queued) {
        unattributedRuns.push(run);
      }
    }
  }
  return { ...confirmed, needsSourceCheck: true, unattributedRuns, unattributedApproval };
}

function matchingCiHandoff(pr, matching, unexecuted) {
  const unknown = { protection: "unknown-ci-authorization" };
  const index = matching.findIndex((run) => !unexecuted?.has(run) && !singleSkip(run));
  if (index < 0) {
    return {};
  }
  const run = matching[index];
  const replacement = matching[index - 1];
  if (
    !time(run.created_at) ||
    !run.status ||
    (run.status === "completed" && !run.conclusion) ||
    (replacement && !time(replacement.created_at))
  ) {
    return unknown;
  }
  let approvalSince = 0;
  const approvalIntervals = [];
  for (const earlier of matching.slice(index + 1).toReversed()) {
    if (required(earlier)) {
      approvalSince ||= time(earlier.created_at);
      continue;
    }
    if (time(earlier.created_at) > approvalSince) {
      approvalIntervals.push({
        since: approvalSince,
        through: time(earlier.created_at),
        replacement: earlier,
      });
    }
    approvalSince = 0;
  }
  if (required(run)) {
    const since = approvalSince || time(run.created_at);
    return replacement
      ? { released: time(replacement.created_at), approvalSince: since, approvalIntervals }
      : { task: "authorize CI", since, approvalIntervals };
  }
  return pr.base?.repo?.id ? { forkRun: run, approvalSince, approvalIntervals } : {};
}

async function uniqueCiSource(io, pr) {
  const owner = pr.head.repo?.owner?.login;
  if (!owner) {
    return false;
  }
  const pulls = await io.pages(io.github.rest.pulls.list, {
    state: "all",
    head: `${owner}:${pr.head.ref}`,
  });
  const matching = pulls.filter(
    ({ head }) => head?.repo?.id === pr.head.repo.id && head.ref === pr.head.ref,
  );
  return matching.length === 1 && matching[0].number === pr.number;
}

function resolvingStart(execution, approval) {
  return execution?.executedRunAt > approval ? execution.firstStart : Infinity;
}

async function observedApprovalHistory(io, ci, unexecuted, checkOverlap) {
  const approvalIntervals = [];
  let pending = 0;
  let released = 0;
  let resolvedAt = Infinity;
  let incomplete = false;
  for (const { since, through, replacement } of ci.approvalIntervals ?? []) {
    pending ||= since;
    if (singleSkip(replacement) || unexecuted.has(replacement)) {
      if (pending) {
        approvalIntervals.push({ since: pending, through });
      }
      pending = 0;
      continue;
    }
    const outcome = await forkRunOutcome(io, replacement, checkOverlap, pending);
    if (outcome.jobless) {
      continue;
    }
    resolvedAt = Math.min(resolvedAt, resolvingStart(outcome, ci.unattributedApproval));
    released = Math.max(released, outcome.released ?? 0);
    incomplete ||= !outcome.released && !outcome.unexecuted;
    approvalIntervals.push(...(outcome.approvalIntervals ?? []));
    if (outcome.approvalSince && outcome.released) {
      approvalIntervals.push({ since: outcome.approvalSince, through: outcome.released });
    } else if (pending) {
      approvalIntervals.push({ since: pending, through });
    }
    pending = 0;
  }
  return { approvalIntervals, pending, released, resolvedAt, incomplete };
}

async function observedCiHandoff(io, pr, workflowRuns, timeline, verifiedSource) {
  const unexecuted = new Set();
  const jobless = new Set();
  let uniqueSource = verifiedSource;
  const checkApproval = labelsOf(pr).some((name) => PR_HANDOFFS.includes(name));
  for (;;) {
    const ci = selectCiHandoff({
      pr,
      workflowRuns: jobless.size ? workflowRuns.filter((run) => !jobless.has(run)) : workflowRuns,
      timeline,
      uniqueSource,
      unexecuted,
    });
    if (ci.needsSourceCheck && uniqueSource === undefined) {
      uniqueSource = await uniqueCiSource(io, pr);
      continue;
    }
    const history = await observedApprovalHistory(
      io,
      ci,
      unexecuted,
      checkApproval || Boolean(ci.task),
    );
    const approvalSince = history.pending || ci.approvalSince || 0;
    const execution =
      ci.forkRun && (await forkRunOutcome(io, ci.forkRun, checkApproval, approvalSince));
    if (
      execution?.jobless &&
      pr.base?.repo?.id === pr.head.repo.id &&
      ci.forkRun.actor?.id !== GITHUB_ACTIONS_BOT
    ) {
      jobless.add(ci.forkRun);
      continue;
    }
    if (jobless.size && ci.task) {
      return { protection: "unknown-ci-authorization" };
    }
    if (execution?.unexecuted) {
      unexecuted.add(ci.forkRun);
      continue;
    }
    const result = execution?.released ? execution : ci;
    const { approvalIntervals } = history;
    approvalIntervals.push(...(execution?.approvalIntervals ?? []));
    const currentSince = execution?.released ? execution.approvalSince : approvalSince;
    if (currentSince && result.released) {
      approvalIntervals.push({ since: currentSince, through: result.released });
    }
    if (ci.task) {
      return { ...ci, since: history.pending || ci.since, approvalIntervals };
    }
    if (!result.released) {
      return { ...result, approvalIntervals };
    }
    const resolvedAt = ci.unattributedApproval
      ? Math.min(history.resolvedAt, resolvingStart(execution, ci.unattributedApproval))
      : 0;
    if (history.incomplete || !Number.isFinite(resolvedAt)) {
      return { protection: "unknown-ci-authorization", approvalIntervals };
    }
    const released = Math.max(result.released, history.released, resolvedAt);
    if (pr.base?.repo?.id) {
      for (const run of ci.unattributedRuns ?? []) {
        const outcome = await forkRunOutcome(io, run, false, 0);
        if (outcome.jobless && time(run.created_at) < released) {
          continue;
        }
        const boundary = outcome.firstStart ?? outcome.released;
        if (!outcome.unexecuted && (!boundary || boundary > released)) {
          return { protection: "unknown-ci-authorization" };
        }
      }
    }
    return { ...result, released, approvalSince: 0, approvalIntervals };
  }
}

async function workflowAttempt(io, run, attempt) {
  try {
    const { data } = await io.call(io.github.rest.actions.getWorkflowRunAttempt, {
      run_id: run.id,
      attempt_number: attempt,
    });
    return data.id === run.id && data.head_sha === run.head_sha && data.run_attempt === attempt
      ? data
      : null;
  } catch (error) {
    if (error.status === 404 || error.status === 403) {
      return null;
    }
    throw error;
  }
}

async function forkRunOutcome(io, run, checkApproval, initialApprovalSince) {
  let approvalSince = initialApprovalSince;
  let ownApproval = false;
  const attempts = run.run_attempt ?? 1;
  if (
    !Number.isSafeInteger(run.id) ||
    run.id <= 0 ||
    !Number.isSafeInteger(attempts) ||
    attempts < 1
  ) {
    return {};
  }
  const terminalRun =
    run.status === "completed" && ["cancelled", "skipped"].includes(run.conclusion);
  const approvalIntervals = [];
  let releasedAt = 0;
  let incomplete = false;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    let jobs;
    try {
      jobs = await io.pages(
        io.github.rest.actions.listJobsForWorkflowRunAttempt,
        { run_id: run.id, attempt_number: attempt },
        "jobs",
      );
    } catch (error) {
      if (error.status === 404 || error.code === "STALE_PR_JOBS_INCOMPLETE") {
        return {};
      }
      throw error;
    }
    if (
      jobs.some(
        (job) =>
          job.run_id !== run.id ||
          (job.run_attempt !== undefined && job.run_attempt !== attempt) ||
          job.head_sha !== run.head_sha,
      )
    ) {
      return {};
    }
    if (
      !jobs.length &&
      attempts === 1 &&
      run.status === "completed" &&
      run.conclusion === "failure"
    ) {
      return { jobless: true };
    }
    const starts = jobs
      .filter(
        (job) =>
          time(job.started_at) >= time(run.created_at) &&
          job.steps?.some(
            (step) =>
              step.status === "completed" &&
              ["success", "failure", "cancelled"].includes(step.conclusion) &&
              time(step.started_at) >= time(job.started_at) &&
              time(step.started_at) <= Date.now(),
          ),
      )
      .map((job) => time(job.started_at));
    const inspectTerminal = terminalRun && !starts.length;
    const unexecuted = jobs.every(
      (job) =>
        job.status === "completed" &&
        ["cancelled", "skipped"].includes(job.conclusion) &&
        !job.steps?.some((step) => time(step.started_at)),
    );
    if (inspectTerminal && !unexecuted) {
      incomplete = true;
      continue;
    }
    const earlierAttempt = unexecuted && attempt < attempts;
    if (
      inspectTerminal ||
      earlierAttempt ||
      (checkApproval && (!starts.length || !approvalSince))
    ) {
      const data =
        inspectTerminal && attempt === attempts ? run : await workflowAttempt(io, run, attempt);
      const terminal =
        data?.status === "completed" && ["cancelled", "skipped"].includes(data.conclusion);
      if (data?.status === "action_required" || data?.conclusion === "action_required") {
        ownApproval = true;
        approvalSince ||= time(data.created_at);
        if (inspectTerminal && !approvalSince) {
          return {};
        }
      } else if (inspectTerminal && !terminal) {
        incomplete = true;
        approvalSince = 0;
        ownApproval = false;
      } else if (!starts.length && terminal) {
        if (!unexecuted) {
          return {};
        }
        if (approvalSince) {
          const through =
            attempt === 1 && time(run.created_at) > approvalSince
              ? time(run.created_at)
              : time(data.run_started_at);
          if (through > approvalSince) {
            approvalIntervals.push({ since: approvalSince, through });
            if (ownApproval) {
              releasedAt = through;
            }
          } else if (inspectTerminal) {
            return {};
          }
          approvalSince = 0;
          ownApproval = false;
        }
      } else if (!starts.length && !data) {
        approvalSince = 0;
        ownApproval = false;
      }
    }
    if (starts.length) {
      const firstStart = Math.min(...starts);
      return {
        firstStart,
        executedRunAt: time(run.created_at),
        released: releasedAt && !approvalSince ? releasedAt : firstStart,
        approvalSince,
        approvalIntervals,
      };
    }
  }
  if (incomplete) {
    return {};
  }
  if (releasedAt) {
    return { released: releasedAt, approvalIntervals };
  }
  return terminalRun ? { unexecuted: true } : {};
}

export async function snapshotOf(
  github,
  checksGithub,
  io,
  number,
  kind = "pull-request",
  checkPolicy = true,
  reviewScope = "current-head",
  changeKey = admissionKey,
) {
  const get = () =>
    io.call(
      kind === "issue" ? github.rest.issues.get : github.rest.pulls.get,
      kind === "issue" ? { issue_number: number } : { pull_number: number },
    );
  const { data: pr } = await get();
  const inspectChecks = typeof checkPolicy === "function" ? checkPolicy(pr) : checkPolicy;
  const base = { issue_number: number };
  const observations = await Promise.allSettled([
    io.pages(github.rest.issues.listComments, base),
    kind === "issue" ? [] : io.pages(github.rest.pulls.listReviewComments, { pull_number: number }),
    io.pages(github.rest.issues.listEventsForTimeline, base),
    kind === "issue" || !inspectChecks
      ? []
      : io.pages(
          checksGithub.rest.checks.listForRef,
          { ref: pr.head.sha, filter: "latest" },
          "check_runs",
          "checks",
        ),
    kind === "issue" || !inspectChecks
      ? []
      : io.pages(
          github.rest.actions.listWorkflowRunsForRepo,
          { head_sha: pr.head.sha },
          "workflow_runs",
        ),
    kind === "issue" || !inspectChecks
      ? []
      : io.pages(
          checksGithub.rest.repos.listCommitStatusesForRef,
          { ref: pr.head.sha },
          undefined,
          "checks",
        ),
  ]);
  const failure = observations.find(
    (item) => item.status === "rejected" && item.reason.code !== "STALE_PR_HISTORY",
  );
  if (failure) {
    throw failure.reason;
  }
  const historyProtection = observations.some((item) => item.status === "rejected")
    ? "incomplete-workflow-history"
    : null;
  const [comments, reviewComments, timeline, runs, workflowRuns, statuses] = observations.map(
    (item) => (item.status === "fulfilled" ? item.value : []),
  );
  let after = null;
  const reviews = [];
  let meta;
  let checkRollup;
  if (kind === "issue") {
    const response = await io.graphql(
      `query($owner:String!,$repo:String!,$number:Int!){rateLimit{remaining resetAt cost} repository(owner:$owner,name:$repo){issue(number:$number){id lastEditedAt}}}`,
      { number },
    );
    meta = response.repository.issue;
  } else {
    const cursors = new Set();
    let reviewPages = 0;
    do {
      if (++reviewPages > 100 || cursors.has(after)) {
        throw new Error("Incomplete review pagination");
      }
      cursors.add(after);
      const response = await io.graphql(
        `query($owner:String!,$repo:String!,$number:Int!,${inspectChecks ? "$head:GitObjectID!," : ""}$after:String){rateLimit{remaining resetAt cost} repository(owner:$owner,name:$repo){${inspectChecks ? "object(oid:$head){...on Commit{oid statusCheckRollup{state}}}" : ""} pullRequest(number:$number){id lastEditedAt reviews(first:100,after:$after){nodes{id databaseId:fullDatabaseId submittedAt state lastEditedAt commit{oid} author{__typename ...on User{id:databaseId login} ...on Bot{id:databaseId}}} pageInfo{hasNextPage endCursor}}}}}`,
        { number, ...(inspectChecks ? { head: pr.head.sha } : {}), after },
      );
      checkRollup =
        response.repository.object?.oid === pr.head.sha
          ? response.repository.object.statusCheckRollup?.state
          : null;
      meta = response.repository.pullRequest;
      if (
        !meta?.reviews?.nodes ||
        typeof meta.reviews.pageInfo?.hasNextPage !== "boolean" ||
        (meta.reviews.pageInfo.hasNextPage && !meta.reviews.pageInfo.endCursor)
      ) {
        throw new Error("Incomplete review history");
      }
      reviews.push(
        ...meta.reviews.nodes.map((review) => ({
          ...review,
          node_id: review.id,
          id: Number(review.databaseId),
          commit_id: review.commit?.oid,
        })),
      );
      after = meta.reviews.pageInfo.hasNextPage ? meta.reviews.pageInfo.endCursor : null;
    } while (after);
  }
  if (!meta?.id) {
    throw new Error("Missing content identity");
  }
  const editHistory = await contentEdits(io, [
    ...(meta.lastEditedAt ? [{ nodeId: meta.id }] : []),
    ...[...comments, ...reviewComments]
      .filter((comment) => automated(comment.user) || comment.updated_at !== comment.created_at)
      .map((comment) => ({ nodeId: comment.node_id, commentId: comment.id })),
    ...reviews
      .filter((review) => review.lastEditedAt)
      .map((review) => ({ nodeId: review.node_id })),
  ]);
  const ownerProtection = await ownershipProtection(io, pr);
  if (
    [...comments, ...reviewComments, ...reviews].some(
      (comment) => !Number.isSafeInteger((comment.user ?? comment.author)?.id),
    ) ||
    timeline.some(
      (event) => ACTIVITY_EVENTS.has(event.event) && !Number.isSafeInteger(event.actor?.id),
    )
  ) {
    editHistory.activityProtection = "unknown-activity-identity";
  }
  const checkReview =
    (inspectChecks || reviewScope === "all-heads") && hasReviewHandoff(pr, timeline);
  const uniqueSource =
    checkReview &&
    workflowRuns.some(
      (run) => !run.pull_requests?.length && run.head_sha === pr.head.sha && sourceMatches(pr, run),
    )
      ? await uniqueCiSource(io, pr)
      : undefined;
  const ci = inspectChecks
    ? await observedCiHandoff(io, pr, workflowRuns, timeline, uniqueSource)
    : {};
  const changeRequests = checkReview
    ? await outstandingChangeRequests(io, pr, reviews, timeline, reviewScope)
    : [];
  const { data: observed } = await get();
  const unstable =
    (observed.updated_at !== pr.updated_at && admissionKey(observed) === admissionKey(pr)) ||
    observed.head?.sha !== pr.head?.sha ||
    changeKey(observed) !== changeKey(pr);
  return {
    pr,
    kind,
    bodyEditedAt: meta.lastEditedAt,
    comments,
    reviewComments,
    reviews,
    changeRequests,
    changeRequestedAt: Math.max(
      0,
      ...changeRequests.filter((request) => !request.until).map((request) => request.at),
    ),
    timeline,
    runs,
    workflowRuns,
    uniqueSource,
    ci,
    statuses,
    checkRollup,
    ownershipProtection: ownerProtection,
    historyProtection,
    unstable,
    ...editHistory,
  };
}

export async function snapshotAfterComment(comment, ...args) {
  const changeKey = args[7] ?? admissionKey;
  const first = await snapshotOf(...args);
  if (!first.unstable) {
    return first;
  }
  const settled = await snapshotOf(...args);
  return {
    ...settled,
    unstable:
      settled.unstable ||
      changeKey(first.pr) !== changeKey(settled.pr) ||
      time(settled.pr.updated_at) > time(comment.created_at) + 1000,
  };
}

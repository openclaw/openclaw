const CI_WORKFLOW_FILE = "ci.yml";
const LOOKBACK_MS = 24 * 60 * 60 * 1000;
const MIN_QUIET_MS = 10 * 60 * 1000;
const MAX_BOT_CLOSES = 2;
const MAX_REFIRES_PER_SWEEP = 10;
const KNOWN_SWEEPER_LOGINS = ["openclaw-barnacle[bot]"];
const REOPEN_DELAY_MS = 5_000;
const CI_READ_RETRY_DELAYS_MS = [1_000, 2_000];

const sleep = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/**
 * @param {{
 *   pr: {
 *     draft?: boolean;
 *     created_at: string;
 *     updated_at: string;
 *     mergeable?: boolean | null;
 *     auto_merge?: object | null;
 *   };
 *   ciRuns: Array<{ conclusion: string | null }>;
 *   botCloseCount: number;
 *   now: number;
 * }} params
 * @returns {{ action: "refire" | "skip"; reason: string }}
 */
export function classifyPrForSweep({ pr, ciRuns, botCloseCount, now }) {
  if (pr.draft) {
    return { action: "skip", reason: "draft" };
  }
  if (now - Date.parse(pr.updated_at) < MIN_QUIET_MS) {
    return { action: "skip", reason: "recently-updated" };
  }
  if (pr.mergeable === false) {
    return { action: "skip", reason: "merge-conflict" };
  }
  if (pr.auto_merge) {
    return { action: "skip", reason: "auto-merge-enabled" };
  }
  if (ciRuns.some((run) => run.conclusion !== "startup_failure")) {
    return { action: "skip", reason: "ci-attached" };
  }
  if (botCloseCount >= MAX_BOT_CLOSES) {
    return { action: "skip", reason: "refire-budget-exhausted" };
  }
  return {
    action: "refire",
    reason: ciRuns.length === 0 ? "ci-run-missing" : "ci-startup-failure",
  };
}

async function listRecentOpenPrs({ github, owner, repo, now }) {
  return await github.paginate(
    github.rest.pulls.list,
    { owner, repo, state: "open", sort: "created", direction: "desc", per_page: 100 },
    (response, done) => {
      if (response.data.some((item) => now - Date.parse(item.created_at) > LOOKBACK_MS)) {
        done();
      }
      return response.data;
    },
  );
}

async function listPullRequestCiRuns({ github, owner, repo, headSha }) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await github.paginate(github.rest.actions.listWorkflowRuns, {
        owner,
        repo,
        workflow_id: CI_WORKFLOW_FILE,
        head_sha: headSha,
        event: "pull_request",
        per_page: 100,
      });
    } catch (error) {
      const delay = CI_READ_RETRY_DELAYS_MS[attempt];
      if (!(error?.status >= 500 && error.status < 600) || delay === undefined) {
        throw error;
      }
      await sleep(delay);
    }
  }
}

async function someoneElseClosed({
  github,
  owner,
  repo,
  pullNumber,
  sweeperLogins,
  knownCloseIds,
}) {
  const events = await github.paginate(github.rest.issues.listEvents, {
    owner,
    repo,
    issue_number: pullNumber,
    per_page: 100,
  });
  const newClose = events.findLast(
    (event) => event.event === "closed" && !knownCloseIds.has(event.id),
  );
  if (!newClose?.actor) {
    return false;
  }
  return !(newClose.actor.type === "Bot" && sweeperLogins.has(newClose.actor.login));
}

async function reopenWithRetry({ github, core, owner, repo, pullNumber }) {
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      await github.rest.pulls.update({ owner, repo, pull_number: pullNumber, state: "open" });
      return true;
    } catch (error) {
      lastError = error;
      if (attempt < 3) {
        core.warning(
          `pr-ci-sweeper: GitHub reopen failed for #${pullNumber}; retrying infrastructure recovery (${attempt}/3)`,
        );
      }
      await sleep(REOPEN_DELAY_MS * attempt);
    }
  }
  await github.rest.issues
    .createComment({
      owner,
      repo,
      issue_number: pullNumber,
      body: "PR CI Sweeper closed this PR to re-fire a dropped CI run but could not reopen it. Please reopen manually.",
    })
    .catch(() => undefined);
  core.setFailed(`pr-ci-sweeper: failed to reopen #${pullNumber}: ${String(lastError)}`);
  return false;
}

/**
 * @param {{
 *   github: Record<string, unknown>;
 *   context: Record<string, unknown>;
 *   core: Pick<Console, "info"> & { warning: (message: string) => void; setFailed: (message: string) => void };
 *   dryRun?: boolean;
 *   appSlug?: string;
 *   now?: number;
 * }} params
 * @returns {Promise<Array<{
 *   number: number;
 *   sha: string;
 *   action: "refire" | "skip";
 *   reason: string;
 * }>>}
 */
export async function runPrCiSweeper({
  github,
  context,
  core,
  dryRun = false,
  appSlug = "",
  now = Date.now(),
}) {
  const sweeperLogins = new Set(KNOWN_SWEEPER_LOGINS);
  if (appSlug) {
    sweeperLogins.add(`${appSlug}[bot]`);
  }
  const { owner, repo } = context.repo;
  const results = [];
  let refires = 0;
  const openPrs = await listRecentOpenPrs({ github, owner, repo, now });

  for (const listed of openPrs) {
    if (now - Date.parse(listed.created_at) > LOOKBACK_MS) {
      break;
    }
    const ciRuns =
      classifyPrForSweep({ pr: listed, ciRuns: [], botCloseCount: 0, now }).action === "refire"
        ? await listPullRequestCiRuns({ github, owner, repo, headSha: listed.head.sha })
        : [];
    const preliminary = classifyPrForSweep({ pr: listed, ciRuns, botCloseCount: 0, now });
    if (preliminary.action !== "refire") {
      const attachedRuns = ciRuns
        .filter((run) => run.conclusion !== "startup_failure")
        .map((run) => `${run.id ?? "?"}:${run.status ?? "?"}/${run.conclusion ?? "pending"}`);
      const detail = preliminary.reason === "ci-attached" ? `: ${attachedRuns.join(", ")}` : "";
      results.push({ number: listed.number, sha: listed.head.sha.slice(0, 12), ...preliminary });
      core.info(`pr-ci-sweeper: skip #${listed.number} (${preliminary.reason}${detail})`);
      continue;
    }
    if (refires >= MAX_REFIRES_PER_SWEEP) {
      results.push({
        number: listed.number,
        sha: listed.head.sha.slice(0, 12),
        action: "skip",
        reason: "refire-cap-reached",
      });
      core.info(`pr-ci-sweeper: skip #${listed.number} (refire-cap-reached)`);
      continue;
    }
    const { data: pr } = await github.rest.pulls.get({ owner, repo, pull_number: listed.number });
    if (pr.state !== "open" || pr.head.sha !== listed.head.sha) {
      results.push({
        number: listed.number,
        sha: listed.head.sha.slice(0, 12),
        action: "skip",
        reason: "changed-during-sweep",
      });
      core.info(`pr-ci-sweeper: #${listed.number} changed during sweep; leaving it alone`);
      continue;
    }
    const events = await github.paginate(github.rest.issues.listEvents, {
      owner,
      repo,
      issue_number: pr.number,
      per_page: 100,
    });
    const botCloseCount = events.filter(
      (event) =>
        event.event === "closed" &&
        event.actor?.type === "Bot" &&
        sweeperLogins.has(event.actor.login),
    ).length;
    const verdict = classifyPrForSweep({ pr, ciRuns, botCloseCount, now });
    if (verdict.action !== "refire") {
      results.push({ number: pr.number, sha: pr.head.sha.slice(0, 12), ...verdict });
      core.info(`pr-ci-sweeper: skip #${pr.number} (${verdict.reason})`);
      continue;
    }
    if (dryRun) {
      refires += 1;
      results.push({ number: pr.number, sha: pr.head.sha.slice(0, 12), ...verdict });
      core.info(`pr-ci-sweeper: dry-run, would re-fire #${pr.number} (${verdict.reason})`);
      continue;
    }
    const { data: fresh } = await github.rest.pulls.get({ owner, repo, pull_number: pr.number });
    if (
      fresh.state !== "open" ||
      fresh.draft ||
      fresh.head.sha !== pr.head.sha ||
      fresh.auto_merge ||
      fresh.mergeable === false
    ) {
      results.push({
        number: pr.number,
        sha: pr.head.sha.slice(0, 12),
        action: "skip",
        reason: "changed-during-sweep",
      });
      core.info(`pr-ci-sweeper: #${pr.number} changed during sweep; leaving it alone`);
      continue;
    }
    const latestRuns = await listPullRequestCiRuns({
      github,
      owner,
      repo,
      headSha: fresh.head.sha,
    });
    if (latestRuns.some((run) => run.conclusion !== "startup_failure")) {
      results.push({
        number: pr.number,
        sha: pr.head.sha.slice(0, 12),
        action: "skip",
        reason: "ci-attached",
      });
      core.info(`pr-ci-sweeper: #${pr.number} CI attached during sweep; leaving it alone`);
      continue;
    }
    refires += 1;
    results.push({ number: pr.number, sha: pr.head.sha.slice(0, 12), ...verdict });
    core.warning(
      `pr-ci-sweeper: re-firing CI for #${pr.number} (${verdict.reason}; GitHub startup recovery)`,
    );
    const knownCloseIds = new Set(
      events.filter((event) => event.event === "closed").map((event) => event.id),
    );
    await github.rest.pulls.update({ owner, repo, pull_number: pr.number, state: "closed" });
    await sleep(REOPEN_DELAY_MS);
    let humanClosed = false;
    try {
      humanClosed = await someoneElseClosed({
        github,
        owner,
        repo,
        pullNumber: pr.number,
        sweeperLogins,
        knownCloseIds,
      });
    } catch (error) {
      core.info(`pr-ci-sweeper: close-ownership check failed (${String(error)}); reopening`);
    }
    if (humanClosed) {
      core.info(`pr-ci-sweeper: #${pr.number} was closed by someone else; not reopening`);
      continue;
    }
    await reopenWithRetry({ github, core, owner, repo, pullNumber: pr.number });
  }
  core.info(
    `pr-ci-sweeper: scanned ${openPrs.length} open PRs, ${results.length} classified, ${refires} re-fire${refires === 1 ? "" : "s"}${dryRun ? " (dry-run)" : ""}`,
  );
  return results;
}

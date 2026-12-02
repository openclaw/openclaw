import { isRecord } from "../../packages/normalization-core/src/record-coerce.ts";

type DiscoveryContext = {
  repo: string;
  sha: string;
  pr: number;
  headBranch: string;
  headRepository: string;
  workflows: ReadonlyMap<string, string>;
};
type ReadJson = (endpoint: string) => unknown;
const PAGE_SIZE = 100;
const MAX_RESULTS = 1_000;
const positiveInteger = (value: unknown): value is number =>
  Number.isSafeInteger(value) && Number(value) > 0;

function readPages(read: ReadJson, endpoint: string, key: string) {
  const rows: Record<string, unknown>[] = [];
  let total: number | undefined;
  for (let page = 1; page <= MAX_RESULTS / PAGE_SIZE; page += 1) {
    const result = read(`${endpoint}?per_page=${PAGE_SIZE}&page=${page}`);
    if (
      !isRecord(result) ||
      !Number.isSafeInteger(result.total_count) ||
      Number(result.total_count) < 0 ||
      Number(result.total_count) > MAX_RESULTS ||
      !Array.isArray(result[key]) ||
      !result[key].every(isRecord)
    ) {
      throw new Error(`Invalid or incomplete hosted workflow discovery: ${key}.`);
    }
    total ??= Number(result.total_count);
    if (result.total_count !== total || result[key].length > PAGE_SIZE) {
      throw new Error(`Hosted workflow discovery changed while reading ${key}.`);
    }
    rows.push(...result[key]);
    if (rows.length === total) {
      return rows;
    }
    if (rows.length > total || result[key].length === 0) {
      break;
    }
  }
  throw new Error(`Incomplete hosted workflow discovery: ${key}.`);
}

/** Check links discover IDs only; the run API owns identity and outcome. */
export function loadHostedWorkflowRunsFromChecks(context: DiscoveryContext, read: ReadJson) {
  const prefix = `repos/${context.repo}`;
  const suites = readPages(read, `${prefix}/commits/${context.sha}/check-suites`, "check_suites");
  const suiteIds = new Set<number>();
  const candidates = new Map<number, number>();
  let checkCount = 0;
  for (const suite of suites) {
    if (
      !positiveInteger(suite.id) ||
      suiteIds.has(suite.id) ||
      suite.head_sha !== context.sha ||
      !isRecord(suite.app)
    ) {
      throw new Error("Invalid hosted workflow check-suite identity.");
    }
    suiteIds.add(suite.id);
    if (suite.app.slug !== "github-actions") {
      continue;
    }
    const checks = readPages(read, `${prefix}/check-suites/${suite.id}/check-runs`, "check_runs");
    checkCount += checks.length;
    if (checkCount > MAX_RESULTS) {
      throw new Error("Hosted workflow discovery exceeded its check-run limit.");
    }
    const checkIds = new Set<number>();
    for (const check of checks) {
      if (
        !positiveInteger(check.id) ||
        checkIds.has(check.id) ||
        check.head_sha !== context.sha ||
        !isRecord(check.check_suite) ||
        check.check_suite.id !== suite.id
      ) {
        throw new Error("Invalid hosted workflow check-run identity.");
      }
      checkIds.add(check.id);
      if (typeof check.details_url !== "string") {
        continue;
      }
      let url: URL;
      try {
        url = new URL(check.details_url);
      } catch {
        continue;
      }
      const match = /^\/([^/]+\/[^/]+)\/actions\/runs\/([1-9][0-9]*)(?:\/job\/[1-9][0-9]*)?$/u.exec(
        url.pathname,
      );
      if (
        url.origin !== "https://github.com" ||
        url.username ||
        url.password ||
        !match ||
        match[1] !== context.repo
      ) {
        continue;
      }
      const runId = Number(match[2]);
      if (
        !positiveInteger(runId) ||
        (candidates.has(runId) && candidates.get(runId) !== suite.id)
      ) {
        throw new Error("Conflicting hosted workflow run identity.");
      }
      candidates.set(runId, suite.id);
    }
  }

  const workflows = new Map<string, Record<string, unknown>>();
  const runs: Record<string, unknown>[] = [];
  for (const [runId, suiteId] of candidates) {
    const run = read(`${prefix}/actions/runs/${runId}`);
    if (
      !isRecord(run) ||
      run.id !== runId ||
      run.head_sha !== context.sha ||
      run.check_suite_id !== suiteId ||
      !positiveInteger(run.workflow_id) ||
      !positiveInteger(run.run_attempt) ||
      !positiveInteger(run.run_number) ||
      typeof run.name !== "string" ||
      typeof run.path !== "string" ||
      typeof run.event !== "string" ||
      !["queued", "in_progress", "completed", "waiting", "requested", "pending"].includes(
        String(run.status),
      ) ||
      (run.conclusion !== null && typeof run.conclusion !== "string") ||
      (run.status === "completed" && typeof run.conclusion !== "string") ||
      typeof run.created_at !== "string" ||
      !Number.isFinite(Date.parse(run.created_at)) ||
      typeof run.updated_at !== "string" ||
      !Number.isFinite(Date.parse(run.updated_at)) ||
      run.html_url !== `https://github.com/${context.repo}/actions/runs/${runId}` ||
      !isRecord(run.repository) ||
      run.repository.full_name !== context.repo
    ) {
      throw new Error(`Invalid hosted workflow run ${runId}.`);
    }
    const workflowPath = run.path.split("@", 1)[0];
    const workflowName = context.workflows.get(workflowPath);
    if (!workflowName || !["pull_request", "workflow_dispatch"].includes(String(run.event))) {
      continue;
    }
    if (
      typeof run.head_branch !== "string" ||
      !isRecord(run.head_repository) ||
      typeof run.head_repository.full_name !== "string" ||
      !Array.isArray(run.pull_requests) ||
      !run.pull_requests.every((pr) => isRecord(pr) && positiveInteger(pr.number))
    ) {
      throw new Error(`Invalid hosted workflow run ${runId} PR source.`);
    }
    let workflow = workflows.get(workflowPath);
    if (!workflow) {
      const value = read(`${prefix}/actions/workflows/${workflowPath.split("/").at(-1)}`);
      if (!isRecord(value) || value.path !== workflowPath || !positiveInteger(value.id)) {
        throw new Error("Invalid hosted workflow identity.");
      }
      workflow = value;
      workflows.set(workflowPath, workflow);
    }
    if (run.workflow_id !== workflow.id) {
      throw new Error(`Hosted workflow run ${runId} has the wrong workflow.`);
    }
    // A shared commit can have unrelated PRs and ordinary manual runs. They
    // remain out of scope; malformed identities above still fail discovery.
    if (
      (run.pull_requests.length > 0 && !run.pull_requests.some((pr) => pr.number === context.pr)) ||
      (run.pull_requests.length === 0 &&
        (run.head_branch !== context.headBranch ||
          run.head_repository.full_name !== context.headRepository)) ||
      (run.event === "workflow_dispatch" &&
        (workflowPath !== ".github/workflows/ci.yml" ||
          run.display_title !== `CI release gate ${context.sha}` ||
          context.headRepository !== context.repo))
    ) {
      continue;
    }
    if (
      (run.event === "pull_request" && run.name !== workflowName) ||
      run.head_branch !== context.headBranch ||
      run.head_repository.full_name !== context.headRepository
    ) {
      throw new Error(`Hosted workflow run ${runId} does not match this PR.`);
    }
    runs.push(run);
  }
  return runs;
}

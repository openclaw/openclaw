import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { parse } from "yaml";
import {
  revalidatePublishedSecurityClearance,
  securityReviewContracts,
} from "../github/guard-review.mjs";
import { parseGithubResponse } from "./gh-api-preflight.mjs";
import { execPrGhAsync } from "./github.mjs";

const oid = /^[a-f0-9]{40}$/u;
const positiveInteger = (value) => Number.isSafeInteger(value) && value > 0;
const workflowPath = ".github/workflows/security-review.yml";
function requireEvidence(condition, message) {
  if (!condition) {
    throw new Error(`Prior-CI security admission: ${message}`);
  }
}

async function read(path) {
  let raw;
  try {
    raw = await execPrGhAsync(
      [
        "api",
        "--hostname",
        "github.com",
        path.replace(/^\//u, ""),
        "--include",
        "-H",
        "Cache-Control: max-age=0",
      ],
      { encoding: "utf8" },
      "plain",
    );
  } catch (error) {
    const response = parseGithubResponse(String(error?.stdout ?? ""));
    if (response.status === "404") {
      const missing = new Error("Security review metadata is unavailable");
      missing.status = 404;
      throw missing;
    }
    throw error;
  }
  const response = parseGithubResponse(raw);
  requireEvidence(
    response.status === "200" && response.body !== null && response.body !== undefined,
    "complete writer-observed metadata is required",
  );
  return response.body;
}

async function pages(path, key, head) {
  const rows = [];
  let total;
  for (let page = 1; ; page += 1) {
    const result = await read(`${path}?per_page=100&page=${page}`);
    requireEvidence(
      Array.isArray(result[key]) &&
        Number.isSafeInteger(result.total_count) &&
        result.total_count >= 0 &&
        (total === undefined || total === result.total_count) &&
        (head === undefined || result.sha === head),
      "incomplete publisher or status pagination",
    );
    total = result.total_count;
    rows.push(...result[key]);
    requireEvidence(
      rows.length <= total && page <= 100,
      "incomplete publisher or status pagination",
    );
    if (rows.length === total) {
      return rows;
    }
    requireEvidence(result[key].length > 0, "incomplete publisher or status pagination");
  }
}

async function list(path) {
  const rows = [];
  for (let page = 1; ; page += 1) {
    const values = await read(`${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`);
    requireEvidence(
      Array.isArray(values) && page <= 100,
      "incomplete security authority pagination",
    );
    rows.push(...values);
    if (values.length < 100) {
      return rows;
    }
  }
}

async function latestStatuses(path) {
  // Only history carries creator identity. GitHub orders it newest first,
  // including earlier failures superseded by a current guard decision.
  const history = await list(path);
  requireEvidence(
    history.every((status) => positiveInteger(status?.id) && typeof status.context === "string") &&
      new Set(history.map((status) => status.id)).size === history.length,
    "incomplete status history identities",
  );
  const latest = new Map();
  for (const status of history) {
    const context = status.context.toLowerCase();
    if (!latest.has(context)) {
      latest.set(context, status);
    }
  }
  return [...latest.values()];
}

async function readSource(prefix, path, revision) {
  const source = await read(`${prefix}/contents/${path}?ref=${revision}`);
  requireEvidence(
    source.type === "file" &&
      source.path === path &&
      oid.test(source.sha ?? "") &&
      source.encoding === "base64" &&
      typeof source.content === "string",
    `complete protected publisher source is required: ${path}`,
  );
  const bytes = Buffer.from(source.content, "base64");
  requireEvidence(
    createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex") === source.sha,
    `Security Review publisher source differs from the current owner: ${path} (blob bytes mismatch)`,
  );
  return { path, sha: source.sha, bytes };
}

function sourceFiles(bytes) {
  const workflow = parse(bytes.toString("utf8"));
  const primary = workflow?.jobs?.review?.steps?.find((step) => step.id === "checkout");
  const retry = workflow?.jobs?.review?.steps?.find((step) => step.id === "checkout_retry");
  for (const step of [primary, retry]) {
    requireEvidence(
      /^actions\/checkout@[a-f0-9]{40}$/u.test(step?.uses ?? "") &&
        step.with?.ref === undefined &&
        step.with?.repository === undefined &&
        step.with?.["sparse-checkout-cone-mode"] === false &&
        typeof step.with?.["sparse-checkout"] === "string",
      "unsupported protected publisher checkout",
    );
  }
  requireEvidence(
    primary.with["sparse-checkout"] === retry.with["sparse-checkout"],
    "publisher checkout sources differ",
  );
  const paths = primary.with["sparse-checkout"]
    .trim()
    .split(/\r?\n/u)
    .map((path) => path.trim().replace(/^\//u, ""));
  requireEvidence(
    paths.length > 0 &&
      new Set(paths).size === paths.length &&
      paths.every(
        (path) =>
          /^[A-Za-z0-9._/-]+$/u.test(path) &&
          path.split("/").every((part) => part && part !== "." && part !== ".."),
      ),
    "publisher sources must be explicit repository files",
  );
  return [workflowPath, ...paths];
}

function statusSnapshot(statuses) {
  requireEvidence(
    statuses.every((status) => positiveInteger(status?.id) && typeof status.context === "string") &&
      new Set(statuses.map((status) => status.context.toLowerCase())).size === statuses.length,
    "ambiguous latest status identities",
  );
  const contexts = new Set(
    Object.values(securityReviewContracts).map((contract) => contract.context),
  );
  return statuses
    .filter((status) => contexts.has(status.context))
    .map(
      ({
        id,
        node_id,
        context,
        state,
        description,
        target_url,
        creator,
        created_at,
        updated_at,
      }) => ({
        id,
        node_id,
        context,
        state,
        description,
        target_url,
        creator: { id: creator?.id, login: creator?.login, type: creator?.type },
        created_at,
        updated_at,
      }),
    )
    .toSorted((left, right) => left.context.localeCompare(right.context));
}

function publisherIdentity(run) {
  return JSON.stringify([
    run?.id,
    run?.run_attempt,
    run?.head_sha,
    run?.head_branch,
    run?.path,
    run?.event,
    run?.status,
    run?.conclusion,
    run?.repository?.id,
    run?.repository?.full_name,
    run?.head_repository?.id,
  ]);
}

async function readTogether(reads) {
  // Drain all children before surfacing a failure; the shared transport bounds fan-out.
  const settled = await Promise.allSettled(reads);
  return settled.map((result) => {
    if (result.status === "rejected") {
      throw result.reason;
    }
    return result.value;
  });
}

export function verifyPriorCiSecurityMainSources(proof, main) {
  requireEvidence(oid.test(main ?? ""), "complete current main identity is required");
  const sources = proof.sources;
  requireEvidence(
    Array.isArray(sources) &&
      sources.length > 0 &&
      sources.every((source) => typeof source.path === "string" && oid.test(source.sha ?? "")),
    "protected publisher source identities are required",
  );
  const output = execFileSync(
    process.env.OPENCLAW_PR_GIT || process.env.GIT_EXEC || "git",
    ["--no-lazy-fetch", "ls-tree", "-r", "-z", main, "--", ...sources.map((source) => source.path)],
    { encoding: "utf8", env: { ...process.env, GIT_NO_LAZY_FETCH: "1" } },
  );
  const blobs = new Map();
  for (const entry of output.split("\0").filter(Boolean)) {
    const match = /^\d+ blob ([a-f0-9]{40})\t(.+)$/u.exec(entry);
    requireEvidence(match && !blobs.has(match[2]), "ambiguous current publisher source");
    blobs.set(match[2], match[1]);
  }
  for (const { path, sha } of sources) {
    requireEvidence(
      blobs.get(path) === sha,
      `Security Review publisher source differs from the current owner: ${path}`,
    );
  }
  return { main, sources };
}

const actionsAppId = 15368;
const actionsBotId = 41898282;
const requiredStatusQuery = `query RequiredStatus($id: ID!, $pr: Int!) {
  node(id: $id) {
    __typename
    ... on StatusContext {
      id context state isRequired(pullRequestNumber: $pr)
      creator { __typename login ... on Bot { databaseId } }
      commit { oid repository { databaseId nameWithOwner pullRequest(number: $pr) { headRefOid } } }
    }
  }
}`;

export async function verifyPriorCiSecurity({
  repository,
  repositoryId,
  pr,
  head,
  ciRunId,
  ciRunAttempt,
  main,
  statusId,
  requiredStatuses = [],
}) {
  const [owner, repo] = repository.split("/");
  const prefix = `/repos/${repository}`;
  const statusPath = `${prefix}/commits/${head}/statuses`;
  const pullPath = `${prefix}/pulls/${pr}`;
  const [statuses, pullRequest] = await readTogether([latestStatuses(statusPath), read(pullPath)]);
  const snapshot = statusSnapshot(statuses);
  const combined = statuses.find(
    (status) => status.id === statusId && status.context === "openclaw/ci-gate",
  );
  const runPrefix = `https://github.com/${repository}/actions/runs/`;
  const runId =
    typeof combined?.target_url === "string" && combined.target_url.startsWith(runPrefix)
      ? Number(combined.target_url.slice(runPrefix.length))
      : Number.NaN;
  requireEvidence(
    positiveInteger(runId) && combined.target_url === `${runPrefix}${runId}`,
    "combined status has no exact Security Review publisher",
  );
  const runPath = `${prefix}/actions/runs/${runId}`;
  const run = await read(runPath);
  requireEvidence(
    run.id === runId &&
      positiveInteger(run.run_attempt) &&
      run.status === "completed" &&
      run.conclusion === "success" &&
      run.path === workflowPath &&
      ["workflow_run", "schedule", "issue_comment", "workflow_dispatch"].includes(run.event) &&
      run.head_branch === "main" &&
      oid.test(run.head_sha ?? "") &&
      run.repository?.id === repositoryId &&
      run.repository?.full_name === repository &&
      run.head_repository?.id === repositoryId,
    "successful protected Security Review publisher is required",
  );
  const attemptPath = `${runPath}/attempts/${run.run_attempt}`;
  requireEvidence(oid.test(main ?? ""), "complete current main identity is required");
  // The publisher follows protected main, independently of the frozen PR wrapper.
  // Read pinned owner blobs remotely: this observation may precede main materialization.
  const workflow = await readSource(prefix, workflowPath, main);
  const paths = sourceFiles(workflow.bytes);
  const [attempt, comparison, sources, jobs] = await readTogether([
    read(attemptPath),
    read(`${prefix}/compare/${run.head_sha}...${main}?per_page=1&page=2`),
    readTogether(
      paths.map(async (path) => {
        const currentSource = path === workflowPath ? workflow : readSource(prefix, path, main);
        const [source, expected] = await readTogether([
          run.head_sha === main ? currentSource : readSource(prefix, path, run.head_sha),
          currentSource,
        ]);
        requireEvidence(
          source.sha === expected.sha,
          `Security Review publisher source differs from the current owner: ${path}`,
        );
        return { path, sha: source.sha };
      }),
    ),
    pages(`${attemptPath}/jobs`, "jobs"),
  ]);
  requireEvidence(
    publisherIdentity(attempt) === publisherIdentity(run),
    "publisher attempt identity changed",
  );
  requireEvidence(
    comparison.base_commit?.sha === run.head_sha &&
      comparison.merge_base_commit?.sha === run.head_sha &&
      ["ahead", "identical"].includes(comparison.status),
    "publisher source is not on protected main",
  );
  requireEvidence(
    new Set(jobs.map((job) => job.id)).size === jobs.length &&
      jobs.every(
        (job) =>
          positiveInteger(job.id) &&
          job.run_id === run.id &&
          job.head_sha === run.head_sha &&
          job.status === "completed",
      ),
    "incomplete Security Review job identities",
  );
  // Dispatched CI replays must name the selected attempt, not just its PR head.
  const matches = jobs.filter(
    (job) =>
      (run.event !== "workflow_dispatch" && job.name === `review (${pr}, ${head})`) ||
      job.name === `review (${pr}, ${head}, ${ciRunId}, ${ciRunAttempt})`,
  );
  const steps = matches[0]?.steps?.filter((step) => step.name === "Enforce security review");
  requireEvidence(
    matches.length === 1 &&
      matches[0].conclusion === "success" &&
      Array.isArray(steps) &&
      steps.length === 1 &&
      steps[0].status === "completed" &&
      steps[0].conclusion === "success",
    "successful exact-head security enforcement is required",
  );
  requireEvidence(
    pullRequest.number === pr &&
      pullRequest.head?.sha === head &&
      pullRequest.base?.ref === "main" &&
      pullRequest.base?.repo?.id === repositoryId,
    "security review PR identity changed",
  );
  const api = {
    request: async (path, options) => {
      requireEvidence(
        options === undefined && path.startsWith(`${prefix}/`),
        "security admission only reads this repository",
      );
      return read(path);
    },
    paginate: async (path) => {
      requireEvidence(
        path.startsWith(`${prefix}/`),
        "security admission only reads this repository",
      );
      return list(path);
    },
  };
  api.graphql = async (query, variables) => {
    const fields = Object.entries(variables).flatMap(([key, value]) => [
      typeof value === "number" ? "-F" : "-f",
      `${key}=${value}`,
    ]);
    const raw = await execPrGhAsync(
      [
        "api",
        "graphql",
        "--hostname",
        "github.com",
        "--include",
        "-H",
        "Cache-Control: max-age=0",
        ...fields,
        "-f",
        `query=${query}`,
      ],
      { encoding: "utf8" },
      "plain",
    );
    const response = parseGithubResponse(raw);
    requireEvidence(
      response.status === "200" && response.body?.data && !response.body.errors,
      "complete GraphQL security evidence is required",
    );
    return response.body.data;
  };
  const membershipApi = {
    request: async (path) => {
      requireEvidence(
        path.startsWith(`/orgs/${owner}/teams/openclaw-secops/memberships/`),
        "security admission only reads this repository’s SecOps membership",
      );
      return read(path);
    },
  };
  const proof = await revalidatePublishedSecurityClearance(
    { api, membershipApi, owner, repo, pullRequest, pullPath, issuePath: `${prefix}/issues/${pr}` },
    statuses,
    {
      url: combined.target_url,
      startedAt: steps[0].started_at,
      completedAt: steps[0].completed_at,
    },
  );
  for (const { appId, context, statusId: id, nodeId } of requiredStatuses) {
    const status = statuses.find((entry) => entry.id === id);
    requireEvidence(
      appId === actionsAppId &&
        proof.guardStatusIds.includes(id) &&
        status?.context === context &&
        status.node_id === nodeId &&
        status.creator?.id === actionsBotId,
      "required status lacks a verified Actions guard publisher",
    );
    const { node } = await api.graphql(requiredStatusQuery, { id: nodeId, pr });
    const source = node?.commit?.repository;
    requireEvidence(
      node?.__typename === "StatusContext" &&
        node.id === nodeId &&
        node.context === context &&
        node.state === "SUCCESS" &&
        node.isRequired === true &&
        node.creator?.__typename === "Bot" &&
        node.creator.login === "github-actions" &&
        node.creator.databaseId === actionsBotId &&
        node.commit?.oid === head &&
        source?.databaseId === repositoryId &&
        source.nameWithOwner === repository &&
        source.pullRequest?.headRefOid === head,
      "required status does not match the current PR and protected publisher",
    );
  }
  const [current, currentStatuses] = await readTogether([
    read(runPath),
    latestStatuses(statusPath),
  ]);
  requireEvidence(
    publisherIdentity(current) === publisherIdentity(run) &&
      JSON.stringify(statusSnapshot(currentStatuses)) === JSON.stringify(snapshot),
    "security publisher or current statuses changed during admission",
  );
  return {
    ...proof,
    ...(requiredStatuses.length ? { requiredStatuses } : {}),
    runId,
    runAttempt: run.run_attempt,
    jobId: matches[0].id,
    sourceSha: run.head_sha,
    sources,
  };
}

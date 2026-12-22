#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  downloadActionsArtifactArchive,
  inspectActionsArtifactZipWithPolicy,
  isActiveActionsWorkflowRun,
} from "./lib/actions-artifact-archive.mjs";
import { isObservationPath } from "./lib/ci-test-observations.mjs";

const MAX_ARCHIVE_BYTES = 32 * 1024 * 1024;
const MAX_MEMBER_BYTES = 8 * 1024 * 1024;
const MAX_TREE_BYTES = 32 * 1024 * 1024;
const MAX_ARCHIVES = 2;
const SHA = /^[a-f0-9]{40}$/u;
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;
const MEMBER = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}\/(?:observations|launch)\.json$/u;
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const positive = (value) =>
  /^[1-9][0-9]*$/u.test(String(value)) && Number.isSafeInteger(Number(value));
const time = (value) => typeof value === "string" && Number.isFinite(Date.parse(value));

class PriorRestoreError extends Error {
  constructor(reason, status = null) {
    super(reason);
    this.status = status;
  }
}

function requirePrior(condition, reason) {
  if (!condition) {
    throw new PriorRestoreError(reason);
  }
}

function describeRestoreFailure(stage, error, fallbackReason = "request-failed") {
  return {
    stage,
    reason:
      error instanceof PriorRestoreError
        ? error.message
        : error instanceof SyntaxError
          ? "invalid-metadata"
          : fallbackReason,
    status: error instanceof PriorRestoreError ? error.status : null,
  };
}

async function readJson(
  fetchImpl,
  token,
  repository,
  endpoint,
  deadline,
  maxBytes = 2 * 1024 * 1024,
  byteBudget = null,
) {
  const remaining = deadline - Date.now();
  requirePrior(remaining > 0, "deadline-exceeded");
  const response = await fetchImpl(`https://api.github.com/repos/${repository}/${endpoint}`, {
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${token}`,
      "x-github-api-version": "2026-03-10",
    },
    redirect: "error",
    signal: AbortSignal.timeout(remaining),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new PriorRestoreError("metadata-unavailable", response.status);
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (byteBudget !== null) {
      byteBudget.remaining -= chunk.length;
    }
    requirePrior(
      size <= maxBytes && (byteBudget === null || byteBudget.remaining >= 0),
      "metadata-too-large",
    );
    chunks.push(chunk);
  }
  return JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(Buffer.concat(chunks)));
}

async function compareTrees(readTree, baseTree, headTree, root, deadline) {
  const remaining = deadline - Date.now();
  requirePrior(remaining > 0, "deadline-exceeded");
  const bytes = execFileSync("git", ["ls-tree", "-r", "-t", "-z", "--full-tree", headTree], {
    cwd: root,
    timeout: Math.min(1000, remaining),
    maxBuffer: MAX_TREE_BYTES,
    stdio: ["ignore", "pipe", "ignore"],
  });
  const current = new Map();
  for (const row of new TextDecoder("utf8", { fatal: true }).decode(bytes).split("\0")) {
    if (!row) {
      continue;
    }
    const separator = row.indexOf("\t");
    const path = row.slice(separator + 1);
    requirePrior(separator > 0 && isObservationPath(path), "invalid-head-tree-entry");
    current.set(path, row.slice(0, separator));
  }
  const prior = new Map();
  const unchanged = new Set();
  const pending = [];
  const readEntries = async (sha, prefix, recursive) => {
    const result = await readTree(sha, recursive);
    requirePrior(
      result.sha === sha && result.truncated === false && Array.isArray(result.tree),
      "prior-tree-unavailable",
    );
    const paths = new Set();
    for (const entry of result.tree) {
      requirePrior(
        isObservationPath(entry.path) &&
          (recursive || !entry.path.includes("/")) &&
          !paths.has(entry.path) &&
          SHA.test(entry.sha) &&
          ((entry.type === "tree" && entry.mode === "040000") ||
            (entry.type === "blob" && ["100644", "100755", "120000"].includes(entry.mode)) ||
            (entry.type === "commit" && entry.mode === "160000")),
        "invalid-prior-tree-entry",
      );
      paths.add(entry.path);
      const path = `${prefix}${entry.path}`;
      const identity = `${entry.mode} ${entry.type} ${entry.sha}`;
      if (entry.type !== "tree") {
        prior.set(path, identity);
      } else if (!recursive) {
        if (current.get(path) === identity) {
          unchanged.add(path);
        } else {
          pending.push({ sha: entry.sha, prefix: `${path}/` });
        }
      }
    }
  };
  await readEntries(baseTree, "", false);
  const results = await Promise.allSettled(
    Array.from({ length: Math.min(2, pending.length) }, async () => {
      while (pending.length > 0) {
        const { sha, prefix } = pending.shift();
        await readEntries(sha, prefix, true);
      }
    }),
  );
  for (const result of results) {
    if (result.status === "rejected") {
      throw result.reason;
    }
  }
  const changed = new Set();
  for (const [path, identity] of current) {
    if (identity.startsWith("040000 tree ") || unchanged.has(path.split("/")[0])) {
      continue;
    }
    if (prior.get(path) !== identity) {
      changed.add(path);
    }
    prior.delete(path);
  }
  for (const path of prior.keys()) {
    changed.add(path);
  }
  requirePrior(Date.now() < deadline, "deadline-exceeded");
  requirePrior(changed.size < 600, "prior-tree-diff-too-large");
  return changed;
}

export async function restoreCiAdaptivePriors(options = {}) {
  const deadline = Date.now() + 10_000;
  const env = options.env ?? process.env;
  const repository = env.GITHUB_REPOSITORY ?? "";
  const root = options.repositoryRoot ?? process.cwd();
  let revision = "";
  let tree = "";
  try {
    [revision, tree] = execFileSync("git", ["rev-parse", "HEAD", "HEAD^{tree}"], {
      cwd: root,
      encoding: "utf8",
      timeout: 1000,
      stdio: ["ignore", "pipe", "ignore"],
    })
      .trim()
      .split("\n");
  } catch {}
  const bundle = {
    version: 1,
    restoredAt: new Date().toISOString(),
    cutoffAt: null,
    repository,
    consumer: {
      runId: env.GITHUB_RUN_ID ?? "",
      runAttempt: env.GITHUB_RUN_ATTEMPT ?? "",
      revision,
      tree,
    },
    candidates: [],
    fallbackReasons: [],
    restoreFailure: null,
  };
  const token = env.GITHUB_TOKEN;
  if (
    !token ||
    !REPOSITORY.test(repository) ||
    !SHA.test(revision) ||
    !SHA.test(tree) ||
    !positive(bundle.consumer.runId) ||
    !positive(bundle.consumer.runAttempt)
  ) {
    bundle.fallbackReasons.push("restore-context-unavailable");
    return bundle;
  }
  const transport = options.fetchImpl ?? fetch;
  let requestFailure = null;
  const fetchImpl = async (input, init) => {
    if (requestFailure) {
      throw requestFailure;
    }
    const response = await transport(input, init);
    const url = input instanceof Request ? input.url : String(input);
    const origin = new URL(response.url || url).origin;
    if (
      response.status === 429 ||
      (!response.ok && response.headers.has("retry-after")) ||
      (origin === "https://api.github.com" && [401, 403].includes(response.status))
    ) {
      requestFailure = new PriorRestoreError("metadata-unavailable", response.status);
      await response.body?.cancel().catch(() => {});
      throw requestFailure;
    }
    return response;
  };
  const read = (endpoint) => readJson(fetchImpl, token, repository, endpoint, deadline);
  const comparisons = new Map();
  let firstArtifactFailure = null;
  let stage = "consumer-run";
  try {
    const current = await read(
      `actions/runs/${bundle.consumer.runId}/attempts/${bundle.consumer.runAttempt}`,
    );
    requirePrior(
      current.id === Number(bundle.consumer.runId) &&
        current.run_attempt === Number(bundle.consumer.runAttempt) &&
        current.repository?.full_name === repository &&
        current.head_repository?.full_name === repository &&
        current.path === ".github/workflows/ci.yml" &&
        ["schedule", "pull_request"].includes(current.event) &&
        time(current.created_at),
      "consumer-run-unavailable",
    );
    bundle.cutoffAt = current.created_at;
    const cutoff = Date.parse(current.created_at);
    stage = "prior-run-list";
    const listing = await read(
      `actions/workflows/ci.yml/runs?event=schedule&branch=main&created=${encodeURIComponent(`<${current.created_at}`)}&per_page=5`,
    );
    requirePrior(Array.isArray(listing.workflow_runs), "run-list-unavailable");
    let downloads = 0;
    for (const run of listing.workflow_runs.slice(0, 5)) {
      if (downloads === MAX_ARCHIVES) {
        break;
      }
      if (
        !positive(run.id) ||
        !positive(run.run_attempt) ||
        run.id === Number(bundle.consumer.runId) ||
        run.event !== "schedule" ||
        run.head_branch !== "main" ||
        !(
          isActiveActionsWorkflowRun(run) ||
          (run.status === "completed" && ["success", "failure"].includes(run.conclusion))
        ) ||
        !SHA.test(run.head_sha) ||
        run.repository?.full_name !== repository ||
        run.head_repository?.full_name !== repository ||
        !time(run.created_at) ||
        Date.parse(run.created_at) >= cutoff
      ) {
        continue;
      }
      stage = "prior-artifact-list";
      let artifacts;
      try {
        const byteBudget = { remaining: 2 * 1024 * 1024 };
        artifacts = { artifacts: [], total_count: null };
        for (let page = 1; ; page++) {
          const pageListing = await readJson(
            fetchImpl,
            token,
            repository,
            `actions/runs/${run.id}/artifacts?per_page=100${page === 1 ? "" : `&page=${page}`}`,
            deadline,
            2 * 1024 * 1024,
            byteBudget,
          );
          artifacts.total_count ??= pageListing.total_count;
          requirePrior(
            Number.isSafeInteger(pageListing.total_count) &&
              pageListing.total_count >= 0 &&
              pageListing.total_count === artifacts.total_count &&
              Array.isArray(pageListing.artifacts) &&
              pageListing.artifacts.length <= 100,
            "artifact-list-incomplete",
          );
          artifacts.artifacts.push(...pageListing.artifacts);
          if (artifacts.artifacts.length === artifacts.total_count) {
            break;
          }
          requirePrior(
            pageListing.artifacts.length === 100 &&
              artifacts.artifacts.length < artifacts.total_count,
            "artifact-list-incomplete",
          );
        }
        requirePrior(
          new Set(artifacts.artifacts.map((artifact) => artifact.id)).size ===
            artifacts.artifacts.length,
          "artifact-list-incomplete",
        );
      } catch (error) {
        if (requestFailure || Date.now() >= deadline) {
          throw requestFailure ?? error;
        }
        bundle.fallbackReasons.push("prior-artifact-unavailable");
        firstArtifactFailure ??= describeRestoreFailure("prior-artifact-list", error);
        continue;
      }
      const matches = artifacts.artifacts.filter(
        (artifact) =>
          new RegExp(
            `^ci-test-observations-${run.id}-${run.run_attempt}-(?:job-)?[0-9]+$`,
            "u",
          ).test(artifact.name) &&
          (artifact.name.includes("-job-") ||
            (run.status === "completed" &&
              time(run.updated_at) &&
              Date.parse(run.updated_at) < cutoff)) &&
          artifact.expired === false &&
          Number.isSafeInteger(artifact.size_in_bytes) &&
          artifact.size_in_bytes > 0 &&
          artifact.size_in_bytes <= MAX_ARCHIVE_BYTES &&
          time(artifact.created_at) &&
          Date.parse(artifact.created_at) < cutoff,
      );
      matches.sort(
        (left, right) =>
          right.size_in_bytes - left.size_in_bytes ||
          Date.parse(right.created_at) - Date.parse(left.created_at) ||
          right.id - left.id,
      );
      for (const artifact of matches.slice(0, MAX_ARCHIVES)) {
        if (downloads === MAX_ARCHIVES) {
          break;
        }
        try {
          stage = "prior-artifact";
          const producerJobId = artifact.name.match(/-job-([0-9]+)$/u)?.[1];
          const { archiveBytes } = await downloadActionsArtifactArchive({
            token,
            fetchImpl: (input, init) => {
              const url = input instanceof Request ? input.url : String(input);
              if (
                url ===
                `https://api.github.com/repos/${repository}/actions/artifacts/${artifact.id}/zip`
              ) {
                requirePrior(downloads < MAX_ARCHIVES, "archive-budget-exhausted");
                downloads++;
              }
              return fetchImpl(input, init);
            },
            deadlineMs: deadline,
            timeoutMs: 10_000,
            retryAttempts: 1,
            maxArchiveBytes: MAX_ARCHIVE_BYTES,
            expected: {
              repository,
              artifactId: artifact.id,
              artifactName: artifact.name,
              artifactDigest: artifact.digest,
              artifactSizeBytes: artifact.size_in_bytes,
              artifactCreatedAt: artifact.created_at,
              publishedBefore: current.created_at,
              runId: run.id,
              runAttempt: run.run_attempt,
              workflowSha: run.head_sha,
              workflowPath: ".github/workflows/ci.yml",
              workflowEvent: "schedule",
              workflowHeadBranch: "main",
              runStatePolicy: producerJobId
                ? "completed-producer-before-cutoff"
                : "completed-success-or-failure",
              ...(producerJobId
                ? {
                    producerJobId: Number(producerJobId),
                    producerStepName: "Upload adaptive CI observations",
                  }
                : {}),
            },
          });
          const files = inspectActionsArtifactZipWithPolicy(archiveBytes, {
            minEntries: 1,
            maxEntries: 4,
            maxArchiveBytes: MAX_ARCHIVE_BYTES,
            maxExpandedBytes: MAX_ARCHIVE_BYTES,
            allowPath: (name) => MEMBER.test(name),
            maxEntryBytes: () => MAX_MEMBER_BYTES,
          });
          const candidates = [];
          for (const [memberPath, bytes] of files) {
            requirePrior(Date.now() < deadline, "deadline-exceeded");
            if (!memberPath.endsWith("/observations.json")) {
              continue;
            }
            const observations = JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(bytes));
            const context = observations.observations?.context;
            requirePrior(
              observations.version === 1 &&
                [1, 2].includes(observations.observations?.version) &&
                String(observations.source?.runId) === String(run.id) &&
                String(observations.source?.runAttempt) === String(run.run_attempt) &&
                observations.source?.event === "schedule" &&
                context?.repository === repository &&
                context.revision === run.head_sha,
              "prior-source-mismatch",
            );
            const preContext = observations.preExecution?.observations?.context;
            requirePrior(
              !preContext ||
                (preContext.repository === repository &&
                  preContext.revision === context.revision &&
                  preContext.tree === context.tree),
              "prior-inventory-mismatch",
            );
            const launchHash = observations.preExecution?.launchInputs?.sha256;
            const launch = files.get(memberPath.replace(/observations\.json$/u, "launch.json"));
            requirePrior(launch && hash(launch) === launchHash, "prior-launch-mismatch");
            candidates.push({
              artifactId: artifact.id,
              runId: run.id,
              runAttempt: run.run_attempt,
              createdAt: artifact.created_at,
              archiveSha256: hash(archiveBytes),
              memberPath,
              memberSha256: hash(bytes),
              observations,
            });
          }
          requirePrior(
            candidates.length > 0 && candidates.length <= 2 && files.size === candidates.length * 2,
            "prior-member-count",
          );
          let comparison = comparisons.get(run.head_sha);
          if (!comparison) {
            const result = await read(`compare/${run.head_sha}...${revision}?per_page=1&page=1`);
            requirePrior(
              result.base_commit?.sha === run.head_sha &&
                SHA.test(result.base_commit?.commit?.tree?.sha) &&
                result.merge_base_commit?.sha === run.head_sha &&
                ["ahead", "identical"].includes(result.status) &&
                result.behind_by === 0 &&
                Array.isArray(result.files),
              "prior-comparison-unavailable",
            );
            const treeBudget = { remaining: MAX_TREE_BYTES };
            const changedFiles =
              result.files.length >= 300
                ? await compareTrees(
                    (sha, recursive) =>
                      readJson(
                        fetchImpl,
                        token,
                        repository,
                        `git/trees/${sha}${recursive ? "?recursive=1" : ""}`,
                        deadline,
                        MAX_TREE_BYTES,
                        treeBudget,
                      ),
                    result.base_commit.commit.tree.sha,
                    tree,
                    root,
                    deadline,
                  )
                : new Set();
            for (const file of result.files.length >= 300 ? [] : result.files) {
              requirePrior(isObservationPath(file.filename), "invalid-comparison-path");
              changedFiles.add(file.filename);
              if (file.status === "renamed" || file.previous_filename !== undefined) {
                requirePrior(isObservationPath(file.previous_filename), "invalid-comparison-path");
                changedFiles.add(file.previous_filename);
              }
            }
            requirePrior(
              result.status !== "identical" ||
                (run.head_sha === revision &&
                  result.base_commit.commit.tree.sha === tree &&
                  changedFiles.size === 0),
              "invalid-identical-comparison",
            );
            comparison = {
              baseRevision: run.head_sha,
              baseTree: result.base_commit.commit.tree.sha,
              headRevision: revision,
              headTree: tree,
              changedFiles: [...changedFiles].toSorted((left, right) =>
                left < right ? -1 : left > right ? 1 : 0,
              ),
            };
            comparisons.set(run.head_sha, comparison);
          }
          for (const candidate of candidates) {
            requirePrior(
              candidate.observations.observations.context.tree === comparison.baseTree,
              "prior-source-mismatch",
            );
            candidate.comparison = comparison;
          }
          requirePrior(Date.now() < deadline, "deadline-exceeded");
          bundle.candidates.push(...candidates);
        } catch (error) {
          if (requestFailure || Date.now() >= deadline) {
            throw requestFailure ?? error;
          }
          bundle.fallbackReasons.push("prior-artifact-unavailable");
          firstArtifactFailure ??= describeRestoreFailure(
            "prior-artifact",
            error,
            "artifact-unavailable",
          );
          if (error instanceof PriorRestoreError && error.message === "prior-tree-diff-too-large") {
            break;
          }
        }
      }
    }
    if (!bundle.candidates.length) {
      bundle.fallbackReasons.push("no-eligible-prior");
    }
  } catch (error) {
    bundle.fallbackReasons.push("restore-unavailable");
    if (bundle.candidates.length === 0) {
      bundle.restoreFailure = describeRestoreFailure(stage, error);
    }
  }
  if (bundle.candidates.length === 0) {
    bundle.restoreFailure ??= firstArtifactFailure;
  }
  bundle.restoredAt = new Date().toISOString();
  bundle.fallbackReasons = [...new Set(bundle.fallbackReasons)];
  return bundle;
}

async function main() {
  const args = process.argv.slice(2);
  requirePrior(
    args.length === 0 || (args.length === 2 && args[0] === "--output"),
    "usage: ci-adaptive-priors.mjs [--output path]",
  );
  const output = resolve(args[1] ?? ".artifacts/ci-adaptive-priors.json");
  const bundle = await restoreCiAdaptivePriors();
  const temporary = `${output}.${process.pid}.tmp`;
  try {
    mkdirSync(dirname(output), { recursive: true });
    writeFileSync(temporary, JSON.stringify(bundle), { flag: "wx", mode: 0o600 });
    renameSync(temporary, output);
    console.log(`[adaptive-ci] restored ${bundle.candidates.length} prior observations`);
    if (bundle.restoreFailure) {
      console.warn("[adaptive-ci] prior restore failed; tests unchanged:", bundle.restoreFailure);
    }
  } finally {
    rmSync(temporary, { force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(() => console.warn("[adaptive-ci] prior restore unavailable; tests unchanged"));
}

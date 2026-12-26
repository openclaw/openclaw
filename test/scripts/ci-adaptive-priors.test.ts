import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { restoreCiAdaptivePriors } from "../../scripts/ci-adaptive-priors.mjs";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { makeStoredZip } from "./actions-artifact-zip.test-support.js";

const repository = "openclaw/openclaw";
const revision = "a".repeat(40);
const tree = "b".repeat(40);
const consumerRevision = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const consumerTree = execFileSync("git", ["rev-parse", "HEAD^{tree}"], { encoding: "utf8" }).trim();
const cutoff = "2026-11-04T01:00:00Z";
const earlier = "2026-11-03T01:00:00Z";
const later = "2026-11-04T02:00:00Z";
const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const env = {
  GITHUB_REPOSITORY: repository,
  GITHUB_RUN_ID: "30",
  GITHUB_RUN_ATTEMPT: "2",
  GITHUB_TOKEN: "synthetic-test-token",
};
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

function bareRepository() {
  const root = tempDirs.make("ci-prior-tree-");
  const git = (args: string[], input?: string) =>
    execFileSync("git", args, {
      cwd: root,
      input,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
    }).trim();
  git(["init", "--bare"]);
  return { root, git };
}

function fixture(
  options: {
    artifacts?: number;
    auditCli?: boolean;
    compact?: boolean;
    consumerFork?: boolean;
    wrongConsumer?: boolean;
    sourceAttempt?: number;
    contextTree?: string;
    launchMismatch?: boolean;
    extraMember?: boolean;
    freshFork?: boolean;
    createdAt?: string;
    updatedAt?: string;
    runCreatedAt?: string;
    freshRunCreatedAt?: string;
    digestMismatch?: boolean;
    status?: string;
    freshStatus?: string;
    producerJobId?: number;
    producerJob?: Record<string, unknown>;
    conclusion?: string | null;
    freshConclusion?: string | null;
    comparison?: Record<string, unknown>;
    checkoutRevision?: string;
    treeResponse?: Record<string, unknown>;
    subtreeResponses?: Record<string, Record<string, unknown>>;
    truncatedRecursiveRoot?: boolean;
    prior?: { id: number; revision: string; artifactId: number };
  } = {},
) {
  const prior = options.prior ?? { id: 20, revision, artifactId: 100 };
  const run = {
    id: prior.id,
    run_attempt: 1,
    head_sha: prior.revision,
    head_branch: "main",
    event: "schedule",
    path: ".github/workflows/ci.yml",
    status: options.status ?? "completed",
    conclusion: options.conclusion === undefined ? "success" : options.conclusion,
    repository: { full_name: repository },
    head_repository: { full_name: repository },
    created_at: options.runCreatedAt ?? earlier,
    updated_at: earlier,
  };
  const context = { repository, revision: prior.revision, tree: options.contextTree ?? tree };
  const launch = JSON.stringify({ version: 1, runtime: "node" });
  const exported = {
    version: 1,
    source: {
      runId: String(prior.id),
      runAttempt: String(options.sourceAttempt ?? 1),
      event: "schedule",
    },
    preExecution: {
      observations: { version: 1, context, invocations: [] },
      launchInputs: { sha256: options.launchMismatch ? "0".repeat(64) : sha256(launch) },
    },
    observations: options.compact
      ? { version: 2, context, invocations: [], dependencyPaths: ["src/shared.ts"] }
      : { version: 1, context, invocations: [] },
  };
  const files: Record<string, string> = {};
  for (const runtime of ["node", "bun"]) {
    files[`${runtime}/observations.json`] = JSON.stringify(exported);
    files[`${runtime}/launch.json`] = launch;
  }
  if (options.extraMember) {
    files["unexpected.txt"] = "outside the observation contract";
  }
  const archive = makeStoredZip(files);
  const artifacts = Array.from({ length: options.artifacts ?? 1 }, (_, index) => ({
    id: index + prior.artifactId,
    name: `ci-test-observations-${prior.id}-1-${options.producerJobId ? `job-${options.producerJobId + index}` : index}`,
    expired: false,
    created_at: options.createdAt ?? earlier,
    size_in_bytes: archive.length,
    digest: `sha256:${options.digestMismatch ? "0".repeat(64) : sha256(archive)}`,
    workflow_run: { id: run.id, head_sha: prior.revision },
  }));
  if (options.auditCli) {
    artifacts.push({
      ...artifacts[0]!,
      id: 999,
      name: "ci-test-observations-audit-cli-20-1-0",
      created_at: new Date(Date.parse(cutoff) - 1_000).toISOString(),
    });
  }
  const requests: string[] = [];
  const fetchImpl: typeof fetch = async (input) => {
    const url = new URL(input instanceof Request ? input.url : input);
    requests.push(url.pathname);
    const endpoint = url.pathname.replace(`/repos/${repository}/`, "");
    let body: unknown;
    if (endpoint === "actions/runs/30/attempts/2") {
      body = {
        ...run,
        id: options.wrongConsumer ? 31 : 30,
        run_attempt: 2,
        event: "pull_request",
        created_at: cutoff,
        head_repository: { full_name: options.consumerFork ? "contributor/fork" : repository },
      };
    } else if (endpoint === "actions/workflows/ci.yml/runs") {
      body = {
        workflow_runs:
          url.searchParams.get("status") === "completed" && run.status !== "completed" ? [] : [run],
      };
    } else if (endpoint.startsWith("actions/jobs/")) {
      const id = Number(endpoint.slice("actions/jobs/".length));
      body = {
        id,
        run_id: prior.id,
        run_attempt: 1,
        head_sha: prior.revision,
        check_run_url: `https://api.github.com/repos/${repository}/check-runs/${id}`,
        status: "completed",
        conclusion: "success",
        started_at: earlier,
        completed_at: earlier,
        steps: [
          { name: "Upload adaptive CI observations", status: "completed", conclusion: "success" },
        ],
        ...options.producerJob,
      };
    } else if (endpoint === `actions/runs/${prior.id}/artifacts`) {
      body = { artifacts, total_count: artifacts.length };
    } else if (endpoint === `actions/runs/${prior.id}/attempts/1`) {
      body = {
        ...run,
        status: options.freshStatus ?? run.status,
        conclusion:
          options.freshConclusion === undefined ? run.conclusion : options.freshConclusion,
        created_at: options.freshRunCreatedAt ?? run.created_at,
        updated_at: options.updatedAt ?? earlier,
        head_repository: { full_name: options.freshFork ? "contributor/fork" : repository },
      };
    } else if (
      endpoint === `compare/${prior.revision}...${options.checkoutRevision ?? consumerRevision}`
    ) {
      body = {
        status: "ahead",
        behind_by: 0,
        base_commit: { sha: prior.revision, commit: { tree: { sha: tree } } },
        merge_base_commit: { sha: prior.revision },
        files: [
          { filename: "src/removed.ts", status: "removed" },
          { filename: "src/new.ts", previous_filename: "src/old.ts", status: "renamed" },
        ],
        ...options.comparison,
      };
    } else if (endpoint.startsWith("git/trees/")) {
      const sha = endpoint.slice("git/trees/".length);
      body = sha === tree ? options.treeResponse : options.subtreeResponses?.[sha];
      if (
        sha === tree &&
        url.searchParams.get("recursive") === "1" &&
        options.truncatedRecursiveRoot
      ) {
        body = { ...options.treeResponse, truncated: true };
      }
    } else if (/^actions\/artifacts\/\d+\/zip$/u.test(endpoint)) {
      return new Response(new Uint8Array(archive));
    } else {
      body = artifacts.find((artifact) => endpoint === `actions/artifacts/${artifact.id}`);
      if (!body) {
        throw new Error(`Unexpected request: ${endpoint}`);
      }
    }
    return Response.json(body);
  };
  return { fetchImpl, requests, exported, archive, files, artifacts, run };
}

describe("adaptive CI prior restore", () => {
  it("keeps the fifth earlier run in the discovery window for scheduled consumers", async () => {
    const f = fixture();
    const runs = [
      { ...f.run, id: 30, status: "in_progress", conclusion: null, created_at: cutoff },
      ...[24, 23, 22, 21].map((id) => Object.assign({}, f.run, { id })),
      f.run,
    ];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.pathname.endsWith("/actions/workflows/ci.yml/runs")) {
        const created = url.searchParams.get("created");
        return Response.json({
          workflow_runs: runs
            .filter(
              (run) =>
                (url.searchParams.get("status") !== "completed" || run.status === "completed") &&
                (!created || Date.parse(run.created_at) < Date.parse(created.slice(1))),
            )
            .slice(0, 5),
        });
      }
      if (/\/actions\/runs\/2[1-4]\/artifacts$/u.test(url.pathname)) {
        return Response.json({ artifacts: [], total_count: 0 });
      }
      return f.fetchImpl(input, init);
    };
    expect((await restoreCiAdaptivePriors({ env, fetchImpl })).candidates).toHaveLength(2);
  });

  it.each([
    { status: "in_progress", conclusion: null },
    ...["pending", "queued", "requested", "waiting"].map((status) => ({
      status,
      conclusion: null,
    })),
    { status: "completed", conclusion: "failure" },
    { status: "in_progress", conclusion: null, freshStatus: "pending" },
    {
      status: "in_progress",
      conclusion: null,
      freshStatus: "completed",
      freshConclusion: "failure",
    },
  ])("restores published observations while unrelated jobs finish: %j", async (state) => {
    const f = fixture({ ...state, updatedAt: later, producerJobId: 1000 });
    const bundle = await restoreCiAdaptivePriors({ env, fetchImpl: f.fetchImpl });
    expect(bundle.candidates).toHaveLength(2);
    expect(bundle.candidates).toEqual([
      expect.objectContaining({ observations: f.exported }),
      expect.objectContaining({ observations: f.exported }),
    ]);
    expect(bundle.fallbackReasons).toEqual([]);
  });

  it("checks the fresh artifact publication time before downloading its archive", async () => {
    const f = fixture({ status: "in_progress", conclusion: null, producerJobId: 1000 });
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.pathname.endsWith("/artifacts/100")) {
        return Response.json({ ...f.artifacts[0], created_at: cutoff });
      }
      return f.fetchImpl(input, init);
    };
    expect((await restoreCiAdaptivePriors({ env, fetchImpl })).candidates).toEqual([]);
    expect(f.requests.some((request) => request.endsWith("/zip"))).toBe(false);
  });

  it.each([
    { started_at: later },
    { completed_at: "2026-11-02T00:00:00Z" },
    { completed_at: cutoff },
    { completed_at: later },
    { run_attempt: 2 },
    { head_sha: "f".repeat(40) },
    { check_run_url: `https://api.github.com/repos/${repository}/check-runs/999` },
    { status: "in_progress", conclusion: null },
    { conclusion: "cancelled" },
    {
      steps: [
        { name: "Upload adaptive CI observations", status: "completed", conclusion: "failure" },
      ],
    },
  ])("rejects an unavailable or mismatched producer before download: %j", async (producerJob) => {
    const f = fixture({
      status: "in_progress",
      conclusion: null,
      producerJobId: 1000,
      producerJob,
    });
    expect((await restoreCiAdaptivePriors({ env, fetchImpl: f.fetchImpl })).candidates).toEqual([]);
    expect(f.requests.some((request) => request.endsWith("/zip"))).toBe(false);
  });

  it.each(["unfinished", "incomplete", "unavailable", "changed-metadata"])(
    "continues to older evidence after ineligible producers: %s",
    async (reason) => {
      const older = fixture();
      const newer = fixture({
        artifacts: 3,
        prior: { id: 21, revision, artifactId: 200 },
        status: "in_progress",
        conclusion: null,
        producerJobId: 1000,
        producerJob: {
          completed_at:
            reason === "unfinished" ? later : new Date(Date.parse(earlier) + 10_000).toISOString(),
        },
      });
      const fetchImpl: typeof fetch = async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : input);
        if (url.pathname.endsWith("/actions/workflows/ci.yml/runs")) {
          return Response.json({ workflow_runs: [newer.run, older.run] });
        }
        if (reason === "unavailable" && url.pathname.endsWith("/actions/runs/21/artifacts")) {
          return new Response("not found", { status: 404 });
        }
        if (reason === "incomplete" && url.pathname.endsWith("/actions/runs/21/artifacts")) {
          return Response.json({
            artifacts: Array(100).fill(newer.artifacts[0]),
            total_count: 101,
          });
        }
        if (reason === "changed-metadata" && /\/actions\/artifacts\/20[0-2]$/u.test(url.pathname)) {
          const id = Number(url.pathname.split("/").at(-1));
          return Response.json({
            ...newer.artifacts.find((artifact) => artifact.id === id),
            created_at: new Date(Date.parse(earlier) + 1000).toISOString(),
          });
        }
        return /\/actions\/(?:runs\/21\/|artifacts\/20[0-2](?:\/|$)|jobs\/100[0-2]$)/u.test(
          url.pathname,
        )
          ? newer.fetchImpl(input, init)
          : older.fetchImpl(input, init);
      };
      const bundle = await restoreCiAdaptivePriors({ env, fetchImpl });
      expect(bundle.candidates).toHaveLength(2);
      expect(bundle.candidates).toMatchObject([{ runId: 20 }, { runId: 20 }]);
      expect(bundle.restoreFailure).toBeNull();
      expect(newer.requests.filter((request) => request.includes("/actions/jobs/"))).toHaveLength(
        reason === "unfinished" ? 2 : 0,
      );
      expect(newer.requests.some((request) => request.endsWith("/zip"))).toBe(false);
      expect(older.requests.filter((request) => request.endsWith("/zip"))).toHaveLength(1);
    },
  );

  it.each([0, 100])(
    "finds observations among paginated evaluation artifacts at index %s",
    async (index) => {
      const f = fixture();
      const artifacts = Array.from({ length: 100 }, (_, id) => ({
        ...f.artifacts[0]!,
        id: id + 1000,
        name: `ci-adaptive-evaluations-20-1-job-${id}`,
      }));
      artifacts.splice(index, 0, f.artifacts[0]!);
      const pages: number[] = [];
      const fetchImpl: typeof fetch = async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : input);
        if (url.pathname.endsWith("/actions/runs/20/artifacts")) {
          const page = Number(url.searchParams.get("page") ?? 1);
          pages.push(page);
          return Response.json({
            artifacts: artifacts.slice((page - 1) * 100, page * 100),
            total_count: artifacts.length,
          });
        }
        return f.fetchImpl(input, init);
      };
      const bundle = await restoreCiAdaptivePriors({ env, fetchImpl });
      expect(bundle.candidates).toHaveLength(2);
      expect(bundle.fallbackReasons).toEqual([]);
      expect(pages).toEqual([1, 2]);
      expect(f.requests.filter((request) => request.endsWith("/zip"))).toHaveLength(1);
    },
  );

  it("retains the workflow-completion cutoff for legacy artifact names", async () => {
    for (const state of [
      { status: "in_progress", conclusion: null },
      { status: "pending", conclusion: null },
      { status: "completed", conclusion: "success", updatedAt: later },
    ]) {
      const f = fixture(state);
      expect((await restoreCiAdaptivePriors({ env, fetchImpl: f.fetchImpl })).candidates).toEqual(
        [],
      );
      expect(f.requests.some((request) => request.endsWith("/zip"))).toBe(false);
    }
  });

  it("keeps a verified archive when a later probe requests backoff", async () => {
    const f = fixture({
      artifacts: 2,
      status: "in_progress",
      conclusion: null,
      producerJobId: 1000,
    });
    let stopped = false;
    const after: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (stopped) {
        after.push(url.pathname);
      }
      if (url.pathname.endsWith("/artifacts/100")) {
        stopped = true;
        return new Response("backoff", { status: 429, headers: { "retry-after": "60" } });
      }
      return f.fetchImpl(input, init);
    };
    const bundle = await restoreCiAdaptivePriors({ env, fetchImpl });
    expect(stopped).toBe(true);
    expect(after).toEqual([]);
    expect(bundle.candidates).toHaveLength(2);
    expect(bundle.restoreFailure).toBeNull();
    expect(bundle.fallbackReasons).toContain("restore-unavailable");
  });

  it("treats an expired storage redirect as one archive failure", async () => {
    const f = fixture({
      artifacts: 2,
      status: "in_progress",
      conclusion: null,
      producerJobId: 1000,
    });
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.pathname.endsWith("/artifacts/101/zip")) {
        f.requests.push(url.pathname);
        const response = new Response("expired", { status: 403 });
        Object.defineProperty(response, "url", { value: "https://storage.example.invalid/blob" });
        return response;
      }
      return f.fetchImpl(input, init);
    };
    const bundle = await restoreCiAdaptivePriors({ env, fetchImpl });
    expect(bundle.candidates).toHaveLength(2);
    expect(bundle.candidates).toMatchObject([{ artifactId: 100 }, { artifactId: 100 }]);
    expect(bundle.restoreFailure).toBeNull();
    expect(f.requests.filter((request) => request.endsWith("/zip"))).toHaveLength(2);
  });

  it.each([
    { endpoint: "artifacts/102", status: 401 },
    { endpoint: "artifacts/102", status: 403 },
    { endpoint: "artifacts/102", status: 429 },
    { endpoint: "jobs/1002", status: 429 },
    { endpoint: "artifacts/102", status: 503 },
  ])("stops all probes after backoff from $endpoint ($status)", async ({ endpoint, status }) => {
    const f = fixture({
      artifacts: 3,
      status: "in_progress",
      conclusion: null,
      producerJobId: 1000,
    });
    let stopped = false;
    const after: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (stopped) {
        after.push(url.pathname);
      }
      if (url.pathname.endsWith(`/actions/${endpoint}`)) {
        stopped = true;
        return new Response("unavailable", {
          status,
          headers: status >= 429 ? { "retry-after": "60" } : {},
        });
      }
      return f.fetchImpl(input, init);
    };
    const bundle = await restoreCiAdaptivePriors({ env, fetchImpl });
    expect(stopped).toBe(true);
    expect(after).toEqual([]);
    expect(bundle.candidates).toEqual([]);
    expect(bundle.restoreFailure).toEqual({
      stage: "prior-artifact",
      reason: "metadata-unavailable",
      status,
    });
    expect(f.requests.some((request) => request.endsWith("/zip"))).toBe(false);
  });

  it.each([false, true])("prefers broader archives (invalid sizes=%s)", async (invalidSizes) => {
    const f = fixture({ artifacts: 3 });
    const broad = makeStoredZip({
      ...f.files,
      "node/observations.json": JSON.stringify({
        ...f.exported,
        observations: {
          ...f.exported.observations,
          invocations: [
            {
              files: Array.from({ length: 32 }, (_, index) => ({
                file: `src/example-${index}.test.ts`,
                complete: true,
                outcome: "passed",
                dependencies: [`src/example-${index}.ts`],
              })),
            },
          ],
        },
      }),
    });
    Object.assign(f.artifacts[0]!, {
      size_in_bytes: broad.length,
      digest: `sha256:${sha256(broad)}`,
    });
    if (invalidSizes) {
      for (const [index, size] of ["999999", 32 * 1024 * 1024 + 1].entries()) {
        const artifact = { ...f.artifacts[0]!, id: 200 + index };
        Object.assign(artifact, { size_in_bytes: size });
        f.artifacts.push(artifact);
      }
    }
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.pathname.endsWith("/artifacts/100/zip")) {
        f.requests.push(url.pathname);
        return new Response(new Uint8Array(broad));
      }
      return f.fetchImpl(input, init);
    };
    const bundle = await restoreCiAdaptivePriors({ env, fetchImpl });
    expect(bundle.candidates).toMatchObject([
      { artifactId: 100 },
      { artifactId: 100 },
      { artifactId: 102 },
      { artifactId: 102 },
    ]);
    expect(bundle.fallbackReasons).toEqual([]);
    expect(f.requests.filter((request) => request.endsWith("/zip"))).toHaveLength(2);
  });

  it.each([
    { count: 486, olderPrior: false },
    { count: 599, olderPrior: false },
    { count: 600, olderPrior: false },
    { count: 600, olderPrior: true },
  ])("$count paths; older=$olderPrior", async ({ count, olderPrior }) => {
    const { root, git } = bareRepository();
    const blob = git(["hash-object", "-w", "--stdin"], "content");
    const paths = Array.from({ length: count - 6 }, (_, index) => `file-${index}`);
    const entries = [
      ...paths.map((path) => `100644 blob ${blob}\t${path}`),
      `100755 blob ${blob}\tmode`,
      `120000 blob ${blob}\tlink`,
      `160000 commit ${revision}\tmodule`,
      `100644 blob ${blob}\tnew-name`,
      `100644 blob ${blob}\treplace`,
    ];
    const unchangedTree = git(["mktree"], `100644 blob ${blob}\tuntouched\n`);
    entries.push(`040000 tree ${unchangedTree}\tunchanged`);
    const headTree = git(["mktree", "--missing"], entries.join("\n") + "\n");
    const head = git(
      [
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "commit-tree",
        headTree,
      ],
      "fixture\n",
    );
    git(["update-ref", "HEAD", head]);
    expect(() => git(["cat-file", "-e", revision])).toThrow();
    const leaf = (path: string, mode = "100644", type = "blob") => ({
      path,
      mode,
      type,
      sha: blob,
    });
    const f = fixture({
      artifacts: 2,
      checkoutRevision: head,
      truncatedRecursiveRoot: true,
      comparison: { files: Array.from({ length: 300 }, () => ({ filename: "partial" })) },
      treeResponse: {
        sha: tree,
        truncated: false,
        padding: count === 486 ? "x".repeat(2 * 1024 * 1024) : "",
        tree: [
          ...paths.map((path) => ({ ...leaf(path), sha: "c".repeat(40) })),
          leaf("mode"),
          leaf("link", "120000"),
          leaf("module", "160000", "commit"),
          leaf("old-name"),
          leaf("replace", "040000", "tree"),
          { path: "unchanged", mode: "040000", type: "tree", sha: unchangedTree },
        ],
      },
      subtreeResponses: {
        [blob]: { sha: blob, truncated: false, tree: [leaf("child")] },
      },
    });
    const older = olderPrior
      ? fixture({
          prior: { id: 19, revision: "d".repeat(40), artifactId: 200 },
          checkoutRevision: head,
        })
      : undefined;
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (older && url.pathname.endsWith("/actions/workflows/ci.yml/runs")) {
        f.requests.push(url.pathname);
        return Response.json({ workflow_runs: [f.run, older.run] });
      }
      if (
        older &&
        (url.pathname.includes("/actions/runs/19/") ||
          url.pathname.includes("/actions/artifacts/200") ||
          url.pathname.includes(`/compare/${older.run.head_sha}...`))
      ) {
        return older.fetchImpl(input, init);
      }
      return f.fetchImpl(input, init);
    };
    const bundle = await restoreCiAdaptivePriors({
      env,
      repositoryRoot: root,
      fetchImpl,
    });
    expect(f.requests).not.toContain(`/repos/${repository}/git/trees/${unchangedTree}`);
    expect({
      archives: f.requests.filter((request) => request.endsWith("/zip")).length,
      comparisons: f.requests.filter((request) => request.includes("/compare/")).length,
      trees: f.requests.filter((request) => request.includes("/git/trees/")).length,
      total: f.requests.length,
    }).toEqual({
      archives: count === 600 ? 1 : 2,
      comparisons: 1,
      trees: 2,
      total: count === 600 ? 9 : 12,
    });
    if (older) {
      expect(older.requests.filter((request) => request.endsWith("/zip"))).toHaveLength(1);
      expect(bundle.candidates).toMatchObject([{ runId: 19 }, { runId: 19 }]);
      expect(bundle.restoreFailure).toBeNull();
    } else if (count === 600) {
      expect(bundle.candidates).toEqual([]);
      expect(bundle.restoreFailure).toEqual({
        stage: "prior-artifact",
        reason: "prior-tree-diff-too-large",
        status: null,
      });
    } else {
      const comparison = {
        changedFiles: [
          ...paths,
          "mode",
          "module",
          "new-name",
          "old-name",
          "replace",
          "replace/child",
        ].toSorted(),
        headTree,
      };
      expect(bundle.candidates).toMatchObject([
        { comparison },
        { comparison },
        { comparison },
        { comparison },
      ]);
    }
  });

  it.each([
    { truncated: true },
    { sha: "c".repeat(40) },
    { tree: [{ path: "../outside", mode: "100644", type: "blob", sha: revision }] },
    { tree: [{ path: "x", mode: "100644", type: "tree", sha: revision }] },
    {
      tree: Array.from({ length: 2 }, () => ({
        path: "x",
        mode: "100644",
        type: "blob",
        sha: revision,
      })),
    },
    { padding: "x".repeat(32 * 1024 * 1024) },
  ])("rejects incomplete or invalid large-diff trees ($truncated)", async (change) => {
    const { root, git } = bareRepository();
    const headTree = git(["mktree"], "");
    const head = git(
      [
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "commit-tree",
        headTree,
      ],
      "fixture\n",
    );
    git(["update-ref", "HEAD", head]);
    const restore = async (treeChange: Record<string, unknown> = {}) => {
      const f = fixture({
        artifacts: 2,
        checkoutRevision: head,
        comparison: { files: Array.from({ length: 300 }, () => ({ filename: "partial" })) },
        treeResponse: { sha: tree, truncated: false, tree: [], ...treeChange },
      });
      const bundle = await restoreCiAdaptivePriors({
        env,
        repositoryRoot: root,
        fetchImpl: f.fetchImpl,
      });
      expect(f.requests.filter((request) => request.endsWith("/zip"))).toHaveLength(2);
      return bundle;
    };
    expect((await restore()).candidates).toHaveLength(4);
    expect((await restore(change)).candidates).toEqual([]);
  });

  it("retains verified observations from a failed workflow without admitting cancelled runs", async () => {
    const failed = fixture({ conclusion: "failure" });
    expect(
      (await restoreCiAdaptivePriors({ env, fetchImpl: failed.fetchImpl })).candidates,
    ).toHaveLength(2);
    const cancelled = fixture({ conclusion: "cancelled" });
    expect(
      (await restoreCiAdaptivePriors({ env, fetchImpl: cancelled.fetchImpl })).candidates,
    ).toEqual([]);
    expect(cancelled.requests.some((request) => request.endsWith("/zip"))).toBe(false);
    const changed = fixture({ producerJobId: 1000, freshConclusion: "cancelled" });
    expect(
      (await restoreCiAdaptivePriors({ env, fetchImpl: changed.fetchImpl })).candidates,
    ).toEqual([]);
    expect(changed.requests.some((request) => request.endsWith("/zip"))).toBe(false);
  });

  it.each([false, true])("restores bounded source-bound archives (compact=%s)", async (compact) => {
    const f = fixture({ artifacts: 3, compact, auditCli: true });
    const bundle = await restoreCiAdaptivePriors({ env, fetchImpl: f.fetchImpl });
    expect(bundle.consumer).toEqual({
      runId: "30",
      runAttempt: "2",
      revision: consumerRevision,
      tree: consumerTree,
    });
    expect(bundle.cutoffAt).toBe(cutoff);
    expect(bundle.candidates).toHaveLength(4);
    expect(bundle.fallbackReasons).toEqual([]);
    expect(f.requests.filter((request) => request.endsWith("/zip"))).toHaveLength(2);
    expect(f.requests.some((request) => request.includes("/artifacts/999/"))).toBe(false);
    expect(f.requests.filter((request) => request.includes("/compare/"))).toHaveLength(1);
    expect(bundle.candidates[0]).toEqual({
      artifactId: 102,
      runId: 20,
      runAttempt: 1,
      createdAt: earlier,
      archiveSha256: sha256(f.archive),
      memberPath: "node/observations.json",
      memberSha256: sha256(JSON.stringify(f.exported)),
      observations: f.exported,
      comparison: {
        baseRevision: revision,
        baseTree: tree,
        headRevision: consumerRevision,
        headTree: consumerTree,
        changedFiles: ["src/new.ts", "src/old.ts", "src/removed.ts"],
      },
    });
    expect(JSON.stringify(bundle)).not.toContain(env.GITHUB_TOKEN);
  });

  it.each([
    ["source attempt", { sourceAttempt: 2 }, "prior-source-mismatch"],
    ["launch binding", { launchMismatch: true }, "prior-launch-mismatch"],
  ] as const)(
    "discards an invalid %s before comparing repository trees",
    async (_name, options, reason) => {
      const f = fixture(options);
      const bundle = await restoreCiAdaptivePriors({ env, fetchImpl: f.fetchImpl });
      expect(bundle.candidates).toEqual([]);
      expect(bundle.fallbackReasons).toContain("prior-artifact-unavailable");
      expect(bundle.restoreFailure).toEqual({ stage: "prior-artifact", reason, status: null });
      expect(
        f.requests.filter(
          (request) => request.includes("/compare/") || request.includes("/git/trees/"),
        ),
      ).toEqual([]);
    },
  );

  it.each([false, true])(
    "reports failed artifacts only without a usable prior (recovers=%s)",
    async (recovers) => {
      const f = fixture({ artifacts: 2 });
      const fetchImpl: typeof fetch = async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : input);
        if (url.pathname.endsWith("/artifacts/101/zip")) {
          throw new SyntaxError(`invalid response containing ${env.GITHUB_TOKEN}`);
        }
        if (!recovers && url.pathname.endsWith("/artifacts/100/zip")) {
          throw new Error(`transport error containing ${env.GITHUB_TOKEN}`);
        }
        return f.fetchImpl(input, init);
      };
      const bundle = await restoreCiAdaptivePriors({ env, fetchImpl });
      expect(bundle.candidates).toHaveLength(recovers ? 2 : 0);
      expect(bundle.restoreFailure).toEqual(
        recovers ? null : { stage: "prior-artifact", reason: "invalid-metadata", status: null },
      );
      expect(JSON.stringify(bundle)).not.toContain(env.GITHUB_TOKEN);
    },
  );

  it.each([
    ["context tree", { contextTree: "c".repeat(40) }],
    ["unexpected archive member", { extraMember: true }],
    ["fresh fork provenance", { freshFork: true }],
    ["archive digest", { digestMismatch: true }],
    ["fresh producer start after cutoff", { producerJobId: 1000, freshRunCreatedAt: later }],
    ["legacy completion after cutoff", { updatedAt: later }],
    ["divergent history", { comparison: { merge_base_commit: { sha: "c".repeat(40) } } }],
    [
      "wrong comparison base",
      { comparison: { base_commit: { sha: "c".repeat(40), commit: { tree: { sha: tree } } } } },
    ],
    ["behind comparison", { comparison: { status: "behind", behind_by: 1 } }],
    [
      "saturated comparison",
      { comparison: { files: Array.from({ length: 300 }, () => ({ filename: "src/a.ts" })) } },
    ],
    ["incomplete rename", { comparison: { files: [{ filename: "src/a.ts", status: "renamed" }] } }],
    ["invalid comparison path", { comparison: { files: [{ filename: "../outside.ts" }] } }],
  ] as const)("discards a prior with invalid %s", async (_name, options) => {
    const f = fixture(options);
    const bundle = await restoreCiAdaptivePriors({ env, fetchImpl: f.fetchImpl });
    expect(bundle.candidates).toEqual([]);
    expect(bundle.fallbackReasons).toContain("prior-artifact-unavailable");
  });

  it("does not download an artifact created after the current run began", async () => {
    const f = fixture({ createdAt: later });
    const bundle = await restoreCiAdaptivePriors({ env, fetchImpl: f.fetchImpl });
    expect(bundle.candidates).toEqual([]);
    expect(f.requests.some((request) => request.endsWith("/zip"))).toBe(false);
  });

  it("does not inspect a producer started after the current run began", async () => {
    const f = fixture({ runCreatedAt: later });
    expect((await restoreCiAdaptivePriors({ env, fetchImpl: f.fetchImpl })).candidates).toEqual([]);
    expect(f.requests.some((request) => request.includes("/artifacts"))).toBe(false);
  });

  it.each([{ consumerFork: true }, { wrongConsumer: true }])(
    "rejects another consumer identity",
    async (options) => {
      const f = fixture(options);
      const bundle = await restoreCiAdaptivePriors({ env, fetchImpl: f.fetchImpl });
      expect(bundle.candidates).toEqual([]);
      expect(f.requests).toHaveLength(1);
    },
  );

  it("uses no network without credentials and does not retry an unavailable API", async () => {
    const f = fixture();
    const unauthenticated = await restoreCiAdaptivePriors({
      env: { ...env, GITHUB_TOKEN: "" },
      fetchImpl: f.fetchImpl,
    });
    expect(unauthenticated.fallbackReasons).toEqual(["restore-context-unavailable"]);
    expect(f.requests).toEqual([]);
    let calls = 0;
    const failed = await restoreCiAdaptivePriors({
      env,
      fetchImpl: async () => {
        calls++;
        return new Response("unavailable", { status: 503 });
      },
    });
    expect(failed.candidates).toEqual([]);
    expect(failed.fallbackReasons).toEqual(["restore-unavailable"]);
    expect(failed.restoreFailure).toEqual({
      stage: "consumer-run",
      reason: "metadata-unavailable",
      status: 503,
    });
    expect(calls).toBe(1);
  });

  it("distinguishes invalid consumer metadata from transport failure without retaining error text", async () => {
    const invalid = fixture({ wrongConsumer: true });
    const rejected = await restoreCiAdaptivePriors({ env, fetchImpl: invalid.fetchImpl });
    expect(rejected.restoreFailure).toEqual({
      stage: "consumer-run",
      reason: "consumer-run-unavailable",
      status: null,
    });
    const failed = await restoreCiAdaptivePriors({
      env,
      fetchImpl: async () => {
        throw new Error(`transport error with ${env.GITHUB_TOKEN}`);
      },
    });
    expect(failed.restoreFailure).toEqual({
      stage: "consumer-run",
      reason: "request-failed",
      status: null,
    });
    for (const bundle of [rejected, failed]) {
      expect(bundle.cutoffAt).toBeNull();
      expect(bundle.candidates).toEqual([]);
      expect(JSON.stringify(bundle)).not.toContain(env.GITHUB_TOKEN);
    }
  });
});

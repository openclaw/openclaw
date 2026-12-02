import { describe, expect, it } from "vitest";
import { loadHostedWorkflowRunsFromChecks } from "../../scripts/lib/hosted-workflow-discovery.mts";

const sha = "a".repeat(40);
const repo = "openclaw/openclaw";
const prefix = `repos/${repo}`;
const context = {
  repo,
  sha,
  pr: 42,
  headBranch: "fix/catalog",
  headRepository: repo,
  workflows: new Map([
    [".github/workflows/ci.yml", "CI"],
    [".github/workflows/workflow-sanity.yml", "Workflow Sanity"],
  ]),
};
const pagePath = (endpoint: string, page = 1) => `${endpoint}?per_page=100&page=${page}`;
const suitePath = pagePath(`${prefix}/commits/${sha}/check-suites`);

function run(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 100,
    check_suite_id: 200,
    workflow_id: 300,
    run_number: 10,
    run_attempt: 1,
    name: "CI",
    path: ".github/workflows/ci.yml",
    event: "pull_request",
    head_sha: sha,
    head_branch: context.headBranch,
    repository: { full_name: repo },
    head_repository: { full_name: repo },
    pull_requests: [{ number: context.pr }],
    status: "completed",
    conclusion: "success",
    created_at: "2026-06-17T10:00:00Z",
    updated_at: "2026-06-17T10:05:00Z",
    html_url: `https://github.com/${repo}/actions/runs/100`,
    ...overrides,
  };
}

function fixture(runs = [run()]) {
  const replies = new Map<string, unknown>([
    [
      suitePath,
      {
        total_count: runs.length,
        check_suites: runs.map((candidate) => ({
          id: candidate.check_suite_id,
          head_sha: sha,
          app: { slug: "github-actions" },
        })),
      },
    ],
    [`${prefix}/actions/workflows/ci.yml`, { id: 300, path: ".github/workflows/ci.yml" }],
    [
      `${prefix}/actions/workflows/workflow-sanity.yml`,
      { id: 301, path: ".github/workflows/workflow-sanity.yml" },
    ],
  ]);
  for (const candidate of runs) {
    replies.set(pagePath(`${prefix}/check-suites/${candidate.check_suite_id}/check-runs`), {
      total_count: 1,
      check_runs: [
        {
          id: Number(candidate.id) + 1_000,
          head_sha: sha,
          check_suite: { id: candidate.check_suite_id },
          details_url: candidate.html_url,
          // Neither a successful check nor its title establishes run success.
          name: "arbitrary check title",
          conclusion: "success",
        },
      ],
    });
    replies.set(`${prefix}/actions/runs/${candidate.id}`, candidate);
  }
  const reads: string[] = [];
  const read = (endpoint: string) => {
    reads.push(endpoint);
    if (!replies.has(endpoint)) {
      throw new Error(`Unexpected request: ${endpoint}`);
    }
    return structuredClone(replies.get(endpoint));
  };
  return { replies, reads, read, discover: () => loadHostedWorkflowRunsFromChecks(context, read) };
}

describe("hosted workflow discovery", () => {
  it("finds a run through its suite and deduplicates job URLs without selecting an outcome", () => {
    const candidate = run({ run_attempt: 2, status: "in_progress", conclusion: null });
    const f = fixture([candidate]);
    f.replies.set(pagePath(`${prefix}/check-suites/200/check-runs`), {
      total_count: 2,
      check_runs: [1_001, 1_002].map((id) => ({
        id,
        head_sha: sha,
        check_suite: { id: 200 },
        details_url: `${candidate.html_url}/job/${id}`,
        conclusion: "success",
      })),
    });
    expect(f.discover()).toEqual([candidate]);
    expect(f.reads.filter((endpoint) => endpoint === `${prefix}/actions/runs/100`)).toHaveLength(1);
  });

  it("retains newer failed and pending runs for the existing outcome selector", () => {
    const runs = [
      run(),
      run({
        id: 101,
        check_suite_id: 201,
        run_number: 11,
        conclusion: "failure",
        html_url: `https://github.com/${repo}/actions/runs/101`,
      }),
      run({
        id: 102,
        check_suite_id: 202,
        run_number: 12,
        status: "queued",
        conclusion: null,
        html_url: `https://github.com/${repo}/actions/runs/102`,
      }),
    ];
    expect(fixture(runs).discover()).toEqual(runs);
  });

  it.each([
    [
      "fork without a PR association",
      { head_repository: { full_name: "contributor/openclaw" }, pull_requests: [] },
      "contributor/openclaw",
    ],
    [
      "release-gate dispatch",
      { event: "workflow_dispatch", display_title: `CI release gate ${sha}`, pull_requests: [] },
      repo,
    ],
    [
      "release-gate dispatch with its dynamic API name",
      {
        name: `CI release gate ${sha}`,
        event: "workflow_dispatch",
        display_title: `CI release gate ${sha}`,
        pull_requests: [],
      },
      repo,
    ],
    [
      "scheduled hosted workflow",
      { name: "Workflow Sanity", path: ".github/workflows/workflow-sanity.yml", workflow_id: 301 },
      repo,
    ],
  ])("preserves %s", (_name, overrides, headRepository) => {
    const candidate = run(overrides);
    const f = fixture([candidate]);
    expect(
      loadHostedWorkflowRunsFromChecks(
        {
          ...context,
          headRepository,
        },
        f.read,
      ),
    ).toEqual([candidate]);
  });

  it.each([
    ["ID", { id: 999 }],
    ["repository", { repository: { full_name: "other/repo" } }],
    ["head", { head_sha: "b".repeat(40) }],
    ["suite", { check_suite_id: 999 }],
    ["workflow", { workflow_id: 999 }],
    ["workflow name", { name: "unrelated" }],
    ["missing attempt", { run_attempt: undefined }],
    ["zero attempt", { run_attempt: 0 }],
    ["fractional attempt", { run_attempt: 1.5 }],
    ["run order", { run_number: 0 }],
    ["branch", { head_branch: "other-branch" }],
    ["source repository", { head_repository: { full_name: "other/repo" } }],
    ["other PR", { pull_requests: [{ number: 43 }] }],
    ["malformed PR", { pull_requests: [{ number: "42" }] }],
    ["missing associations", { pull_requests: undefined }],
    ["unqualified dispatch", { event: "workflow_dispatch", display_title: "CI" }],
    ["invalid status", { status: "green" }],
    ["missing terminal result", { status: "completed", conclusion: null }],
    ["missing workflow path", { path: undefined }],
    ["invalid time", { updated_at: "yesterday" }],
    ["result URL", { html_url: `https://github.com/other/repo/actions/runs/100` }],
  ])("rejects mismatched raw %s even when the check claims success", (_name, overrides) => {
    const f = fixture();
    f.replies.set(`${prefix}/actions/runs/100`, run(overrides));
    expect(f.discover).toThrow();
  });

  it("does not admit other workflows or event kinds", () => {
    for (const overrides of [
      { name: "Labeler", path: ".github/workflows/labeler.yml" },
      { event: "pull_request_target" },
    ]) {
      expect(fixture([run(overrides)]).discover()).toEqual([]);
    }
  });

  it("does not read an external check URL as a run API endpoint", () => {
    const f = fixture();
    f.replies.set(pagePath(`${prefix}/check-suites/200/check-runs`), {
      total_count: 1,
      check_runs: [
        {
          id: 1_001,
          head_sha: sha,
          check_suite: { id: 200 },
          details_url: "https://example.invalid/actions/runs/100",
        },
      ],
    });
    expect(f.discover()).toEqual([]);
    expect(f.reads).not.toContain(`${prefix}/actions/runs/100`);
  });

  it("reads every suite page before deciding what evidence exists", () => {
    const f = fixture();
    const unrelated = Array.from({ length: 100 }, (_, i) => ({
      id: i + 1_000,
      head_sha: sha,
      app: { slug: "other-app" },
    }));
    f.replies.set(suitePath, { total_count: 101, check_suites: unrelated });
    f.replies.set(pagePath(`${prefix}/commits/${sha}/check-suites`, 2), {
      total_count: 101,
      check_suites: [{ id: 200, head_sha: sha, app: { slug: "github-actions" } }],
    });
    expect(f.discover()).toEqual([run()]);
  });

  it("reads every child page and rejects a changing page count", () => {
    const f = fixture();
    const endpoint = `${prefix}/check-suites/200/check-runs`;
    const check = (id: number) => ({
      id,
      head_sha: sha,
      check_suite: { id: 200 },
      details_url: `https://github.com/${repo}/actions/runs/100/job/${id}`,
    });
    f.replies.set(pagePath(endpoint), {
      total_count: 101,
      check_runs: Array.from({ length: 100 }, (_, id) => check(id + 1)),
    });
    f.replies.set(pagePath(endpoint, 2), { total_count: 101, check_runs: [check(101)] });
    expect(f.discover()).toEqual([run()]);
    f.replies.set(pagePath(endpoint, 2), { total_count: 102, check_runs: [check(101)] });
    expect(f.discover).toThrow("changed while reading check_runs");
  });

  it.each([{ head_sha: "b".repeat(40) }, { check_suite: { id: 999 } }, { id: 0 }])(
    "rejects a child check outside its captured identity",
    (overrides) => {
      const f = fixture();
      f.replies.set(pagePath(`${prefix}/check-suites/200/check-runs`), {
        total_count: 1,
        check_runs: [{ id: 1_001, head_sha: sha, check_suite: { id: 200 }, ...overrides }],
      });
      expect(f.discover).toThrow("Invalid hosted workflow check-run identity");
    },
  );

  it.each([
    { total_count: 1_001, check_suites: [] },
    { total_count: 1, check_suites: [] },
    {
      total_count: 1,
      check_suites: [{ id: 200, head_sha: "b".repeat(40), app: { slug: "github-actions" } }],
    },
    {
      total_count: 2,
      check_suites: [200, 200].map((id) => ({
        id,
        head_sha: sha,
        app: { slug: "github-actions" },
      })),
    },
  ])("rejects incomplete or mismatched suite evidence", (reply) => {
    const f = fixture();
    f.replies.set(suitePath, reply);
    expect(f.discover).toThrow();
  });
});

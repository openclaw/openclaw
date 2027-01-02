import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const head = "a".repeat(40);
const pullPath = "/repos/openclaw/openclaw/pulls/7";
const actions = "/repos/openclaw/openclaw/actions";
const pr = {
  number: 7,
  state: "open",
  draft: false,
  maintainer_can_modify: true,
  created_at: "2026-01-01T00:00:00Z",
  user: { id: 1, login: "maintainer", type: "User" },
  changed_files: 2,
  head: { sha: head, ref: "change", repo: { id: 2 } },
  base: { sha: "b".repeat(40), ref: "main", repo: { id: 1 } },
};
const lifecycleChanges = [
  { name: "closed PR", changedPr: { ...pr, state: "closed" } },
  {
    name: "closed PR with maintainer edits disabled",
    changedPr: { ...pr, state: "closed", maintainer_can_modify: false },
  },
  { name: "draft PR", changedPr: { ...pr, draft: true } },
  { name: "target branch", changedPr: { ...pr, base: { ...pr.base, ref: "stable" } } },
];
const mergedPr = { ...pr, state: "closed", merged: true, maintainer_can_modify: false };
const run = {
  id: 10,
  run_number: 20,
  run_attempt: 1,
  check_suite_id: 100,
  event: "pull_request",
  path: ".github/workflows/ci.yml",
  head_sha: head,
  head_branch: "change",
  repository: { id: 1 },
  status: "completed",
};
const gate = {
  id: 51,
  name: "openclaw/ci-gate",
  head_sha: head,
  run_id: run.id,
  run_attempt: 1,
  check_run_url: "https://api.github.com/repos/openclaw/openclaw/check-runs/51",
  status: "completed",
  conclusion: "success",
};
const secondGate = {
  ...gate,
  id: 52,
  run_attempt: 2,
  check_run_url: "https://api.github.com/repos/openclaw/openclaw/check-runs/52",
};
const check = {
  id: gate.id,
  url: gate.check_run_url,
  name: gate.name,
  head_sha: head,
  check_suite: { id: run.check_suite_id },
  status: "completed",
  conclusion: "success",
};
const secondCheck = { ...check, id: secondGate.id, url: secondGate.check_run_url };
const checks = { total_count: 1, check_runs: [check] };
const checksPath =
  "GET /repos/openclaw/openclaw/check-suites/100/check-runs?check_name=openclaw%2Fci-gate&filter=all&per_page=100";
const gatePath = `GET ${actions}/jobs/51`;
const secondGatePath = `GET ${actions}/jobs/52`;
const jobs = { total_count: 1, jobs: [gate] };
const rolePath = "GET /repos/openclaw/openclaw/collaborators/maintainer/permission";
const statusPath = `POST /repos/openclaw/openclaw/statuses/${head}`;
const runsPath = `GET ${actions}/workflows/ci.yml/runs`;
const jobsPath = `GET ${actions}/runs/10/attempts/1/jobs`;
const files = [
  { filename: "src/gateway/auth.ts", status: "modified" },
  { filename: "pnpm-workspace.yaml", status: "modified" },
];

const historyPath = `GET /repos/openclaw/openclaw/commits/${head}/statuses`;
const otherReview = {
  context: "openclaw/ci-gate",
  description: "PR #8: Security review has not completed",
  creator: { login: "github-actions[bot]", type: "Bot" },
};

const lockfilePr = {
  ...pr,
  changed_files: 1,
  head: { ...pr.head, repo: { id: 1, full_name: "openclaw/openclaw" } },
};
const lockfileContents = {
  type: "file",
  encoding: "base64",
  content: Buffer.from("lockfileVersion: '9.0'\n").toString("base64"),
};
const lockfileRoutes = {
  [`GET ${pullPath}/files`]: [{ filename: "pnpm-lock.yaml", status: "modified" }],
  [rolePath]: { role_name: "read" },
  [`GET /repos/openclaw/openclaw/dependency-graph/compare/${pr.base.sha}...${head}`]: [],
  [`GET /repos/openclaw/openclaw/compare/${pr.base.sha}...${head}`]: {
    base_commit: { sha: pr.base.sha },
    merge_base_commit: { sha: pr.base.sha },
  },
};

function evaluate(
  routes: Record<string, unknown> = {},
  mode = "enforce",
  deadline?: number,
  completedCi?: { id: number; number: number; attempt: number },
  ciObservations = "",
) {
  const root = tempDirs.make("security-review-");
  const logPath = path.join(root, "requests.jsonl");
  const fixturePath = path.join(root, "fixture.json");
  const eventPath = path.join(root, "event.json");
  const environmentPath = path.join(root, "environment");
  const outputPath = path.join(root, "output");
  writeFileSync(outputPath, "");
  writeFileSync(environmentPath, "");
  writeFileSync(logPath, "");
  writeFileSync(
    eventPath,
    JSON.stringify({
      repository: { full_name: "openclaw/openclaw", default_branch: "main" },
      workflow_run: { id: 10 },
    }),
  );
  writeFileSync(
    fixturePath,
    JSON.stringify({
      logPath,
      clock: true,
      routes: {
        [`GET ${pullPath}`]: pr,
        [`GET /repos/openclaw/openclaw/commits/${head}/statuses`]: [],
        [`GET ${pullPath}/files`]: files,
        "GET /repos/openclaw/openclaw/issues/7/comments": [],
        "GET /repos/openclaw/openclaw/issues/7/labels": [],
        [rolePath]: { role_name: "admin" },
        "GET /orgs/openclaw/teams/openclaw-secops/memberships/maintainer": { httpError: 404 },
        [runsPath]: { total_count: 1, workflow_runs: [run] },
        [jobsPath]: jobs,
        [`GET /repos/openclaw/openclaw/check-runs/51`]: check,
        [`GET ${actions}/runs/10`]: run,
        ...routes,
      },
    }),
  );
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      path.resolve("test/fixtures/github-guard-fetch.mjs"),
      path.resolve("scripts/github/security-review.mjs"),
    ],
    {
      encoding: "utf8",
      env: {
        OPENCLAW_SECURITY_REVIEW_CI_OBSERVATIONS: ciObservations,
        GITHUB_TOKEN: "fixture-token",
        GH_APP_TOKEN: "fixture-members-token",
        OPENCLAW_DEPENDENCY_GUARD_AUTOSCRUB_TOKEN: "fixture-autoscrub-token",
        ...(deadline === undefined
          ? {}
          : { OPENCLAW_SECURITY_REVIEW_DEADLINE_MS: String(deadline) }),
        GITHUB_EVENT_PATH: eventPath,
        ...(completedCi
          ? {
              OPENCLAW_SECURITY_REVIEW_CI_RUN_ID: String(completedCi.id),
              OPENCLAW_SECURITY_REVIEW_CI_RUN_NUMBER: String(completedCi.number),
              OPENCLAW_SECURITY_REVIEW_CI_RUN_ATTEMPT: String(completedCi.attempt),
            }
          : {}),
        GITHUB_ENV: environmentPath,
        GITHUB_OUTPUT: outputPath,
        GITHUB_REPOSITORY: "openclaw/openclaw",
        GITHUB_RUN_ID: "123",
        OPENCLAW_SECURITY_REVIEW_PR_NUMBER: "7",
        OPENCLAW_SECURITY_REVIEW_HEAD_SHA: head,
        OPENCLAW_SECURITY_REVIEW_MODE: mode,
        OPENCLAW_GUARD_TEST_FIXTURE: fixturePath,
      },
    },
  );
  const requests = readFileSync(logPath, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map(
      (line) =>
        JSON.parse(line) as {
          method: string;
          delay?: number;
          path: string;
          body?: { context?: string; state?: string; body?: string };
        },
    );
  return {
    ...result,
    environment: readFileSync(environmentPath, "utf8"),
    output: readFileSync(outputPath, "utf8"),
    requests,
    waits: requests.filter((entry) => entry.method === "WAIT").map((entry) => entry.delay!),
    combined: requests
      .filter((entry) => entry.body?.context === "openclaw/ci-gate")
      .map((entry) => entry.body?.state),
    reviews: requests.filter((entry) => entry.body?.context?.endsWith("-review")),
  };
}

type ReviewResult = ReturnType<typeof evaluate>;

function expectReview(
  result: ReviewResult,
  expectedGate: string | string[] | false,
  status = 0,
  waits?: number[],
) {
  expect(result.status, result.stderr).toBe(status);
  if (expectedGate === false) {
    expect(result.combined).not.toContain("success");
  } else if (Array.isArray(expectedGate)) {
    expect(result.combined).toEqual(expectedGate);
  } else {
    expect(result.combined.at(-1)).toBe(expectedGate);
  }
  if (waits) {
    expect(result.waits).toEqual(waits);
  }
}

function changedAfter<T>(reads: number, next: T, initial = pr) {
  return { responses: [...Array.from({ length: reads }, () => initial), next] };
}

function settles<T, U>(before: T, after: U, seconds = 30) {
  return { settlesAt: `2026-01-02T00:00:${String(seconds).padStart(2, "0")}Z`, before, after };
}

function requestsFor(result: ReviewResult, route: string) {
  return result.requests.filter((entry) => `${entry.method} ${entry.path}` === route.split("?")[0]);
}

function clearsApprovalGuard(entry: { body?: { state?: string; context?: string } | null }) {
  return entry.body?.state === "success" && entry.body.context !== "openclaw/schema-floor-review";
}

function afterFirstWait(result: ReviewResult) {
  return result.requests.slice(result.requests.findIndex((entry) => entry.method === "WAIT") + 1);
}

const filePage = () =>
  Array.from({ length: 100 }, (_, index) => ({
    filename: `docs/page-${index}.md`,
    status: "modified",
  }));

describe("combined security review entry point", () => {
  it("finishes ordinary preparation with the same decisions and fewer requests than separate detection", () => {
    const detection = evaluate({}, "detect");
    const enforcement = evaluate();
    const prepared = evaluate({}, "prepare");
    expectReview(prepared, ["pending", "success"]);
    expect(prepared.output).toContain("autoscrub=false\n");
    expect(prepared.output).toContain("completed=true\n");
    expect(prepared.output).not.toContain("ci_observations=");
    expect(prepared.requests).toEqual(enforcement.requests);
    expect(prepared.reviews).toEqual(enforcement.reviews);
    expect(detection.requests.length).toBeGreaterThan(0);
    expect(prepared.requests.length).toBeLessThan(
      detection.requests.length + enforcement.requests.length,
    );
  });

  it("leaves cleanup candidates pending for autoscrub and fresh enforcement", () => {
    const routes = { ...lockfileRoutes, [`GET ${pullPath}`]: lockfilePr };
    const prepared = evaluate(routes, "prepare");
    expectReview(prepared, ["pending"]);
    expect(prepared.output).toContain("autoscrub=true\n");
    expect(prepared.output).not.toContain("completed=true");
    expect(prepared.output.match(/^ci_observations=/gmu)).toHaveLength(1);
    expect(prepared.requests.some((entry) => entry.path === "/graphql")).toBe(false);
    const enforcement = evaluate(routes);
    expect(enforcement.requests[0]).toMatchObject({ method: "GET", path: pullPath });
    expect(enforcement.combined.at(-1)).toBe("failure");
  });

  it.each([
    { name: "real error", response: { httpError: 401 }, status: 1 },
    { name: "ineligible PR", response: { ...pr, draft: true }, status: 0 },
  ])("does not complete preparation after $name", ({ response, status }) => {
    const result = evaluate({ [`GET ${pullPath}`]: response }, "prepare");
    expect(result.status, result.stderr).toBe(status);
    expect(result.output).not.toContain("completed=true");
    expect(result.combined).not.toContain("success");
    expect(result.output.match(/^ci_observations=/gmu)).toHaveLength(1);
    const snapshot = result.output.split("\n").find((line) => line.startsWith("ci_observations="));
    expect(snapshot).toBe(`ci_observations=${JSON.stringify({ head, runs: [] })}`);
    const recovered = evaluate(
      {},
      "enforce",
      undefined,
      undefined,
      snapshot!.slice("ci_observations=".length),
    );
    expectReview(recovered, ["pending", "success"], 0, []);
  });

  it("does not transfer sensitive-product maintainer authority to dependency changes", () => {
    const result = evaluate({
      [rolePath]: { role_name: "maintain" },
      [`GET /repos/openclaw/openclaw/compare/${pr.base.sha}...${head}`]: {
        base_commit: { sha: pr.base.sha },
        merge_base_commit: { sha: pr.base.sha },
      },
      ...Object.fromEntries(
        [pr.base.sha, head].map((ref) => [
          `GET /repos/openclaw/openclaw/contents/pnpm-workspace.yaml?ref=${ref}`,
          {
            type: "file",
            content: Buffer.from(`minimumReleaseAge: ${ref === head ? 0 : 10080}\n`).toString(
              "base64",
            ),
          },
        ]),
      ),
    });
    expectReview(result, "failure");
    expect(
      result.reviews.findLast((entry) => entry.body?.context === "openclaw/dependency-review")?.body
        ?.state,
    ).toBe("pending");
    expect(
      result.reviews.findLast(
        (entry) => entry.body?.context === "openclaw/security-sensitive-review",
      )?.body?.state,
    ).toBe("success");
  });

  it("shares notice inventories between both guards without sharing approval authority", () => {
    const result = evaluate();
    expectReview(result, "success");
    for (const inventory of ["comments", "labels"]) {
      expect(
        result.requests.filter(
          (entry) =>
            entry.method === "GET" &&
            entry.path === `/repos/openclaw/openclaw/issues/7/${inventory}`,
        ),
      ).toHaveLength(1);
    }
    expect(
      result.requests.filter((entry) => entry.method === "GET" && entry.path === rolePath.slice(4))
        .length,
    ).toBeGreaterThan(1);
  });

  it.each([
    {
      name: "fetch deadline",
      route: `GET ${pullPath}`,
      response: pr,
      failure: { requestTimeout: "fetch" },
    },
    {
      name: "body deadline",
      route: rolePath,
      response: { role_name: "admin" },
      failure: { requestTimeout: "body" },
    },
    ...[{ httpError: 500 }, { transportError: "ECONNRESET" }].map((failure) => ({
      name: JSON.stringify(failure),
      route: statusPath,
      response: {},
      failure,
    })),
  ])("restarts evaluation after $name", ({ route, response, failure }) => {
    const result = evaluate({ [route]: { responses: [failure, response] } });
    expectReview(result, "success", 0, [1_000]);
    const afterWait = afterFirstWait(result);
    expect(afterWait[0]).toMatchObject({ method: "GET", path: pullPath });
  });

  it("rereads author authority after a read deadline instead of retaining approval", () => {
    const result = evaluate({
      [jobsPath]: { responses: [{ requestTimeout: "fetch" }, jobs] },
      [checksPath]: { total_count: 0, check_runs: [] },
      [rolePath]: settles({ role_name: "admin" }, { role_name: "read" }),
    });
    expectReview(result, "failure", 0, [1_000]);
    const afterWait = afterFirstWait(result);
    expect(afterWait[0]).toMatchObject({ method: "GET", path: pullPath });
    expect(afterWait.some(clearsApprovalGuard)).toBe(false);
  });

  it("recovers a lockfile read deadline before submitting one cleanup commit", () => {
    const result = evaluate(
      {
        ...lockfileRoutes,
        [`GET ${pullPath}`]: lockfilePr,
        [`GET /repos/openclaw/openclaw/contents/pnpm-lock.yaml?ref=${pr.base.sha}`]: {
          responses: [{ requestTimeout: "fetch" }, lockfileContents],
        },
        "POST /graphql": { data: { createCommitOnBranch: { commit: { oid: "e".repeat(40) } } } },
      },
      "autoscrub",
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.waits).toEqual([1_000]);
    const afterWait = afterFirstWait(result);
    expect(afterWait[0]).toMatchObject({ method: "GET", path: pullPath });
    expect(result.requests.filter((entry) => entry.path === "/graphql")).toHaveLength(1);
  });

  const permissionDenied = { httpError: 403, message: "Resource not accessible by integration" };
  const forbiddenMutation = { type: "FORBIDDEN", path: ["createCommitOnBranch"] };
  const committed = { createCommitOnBranch: { commit: { oid: "e".repeat(40) } } };
  function cleanupCase<T>(name: string, response: T, unavailable = false, baseReadDenied = false) {
    return { name, response, unavailable, baseReadDenied };
  }
  it.each([
    cleanupCase("HTTP permission denial", permissionDenied, true),
    cleanupCase(
      "GraphQL permission denial",
      {
        errors: [{ ...forbiddenMutation, message: "Resource not accessible by integration" }],
      },
      true,
    ),
    cleanupCase("unknown HTTP 403", { httpError: 403 }),
    cleanupCase("stale head", {
      errors: [{ type: "STALE_DATA", message: "Expected branch head to match" }],
    }),
    cleanupCase("mixed GraphQL errors", { errors: [forbiddenMutation, { type: "INTERNAL" }] }),
    cleanupCase("commit response field denial", {
      errors: [{ type: "FORBIDDEN", path: ["createCommitOnBranch", "commit", "oid"] }],
    }),
    cleanupCase("partial commit response", { data: committed, errors: [forbiddenMutation] }),
    cleanupCase("base read permission denial", permissionDenied, false, true),
  ])(
    "keeps cleanup $name separate from dependency approval",
    ({ response, unavailable, baseReadDenied }) => {
      const routes = {
        ...lockfileRoutes,
        [`GET ${pullPath}`]: {
          ...lockfilePr,
          maintainer_can_modify: true,
          head: { ...pr.head, repo: { id: 2, full_name: "contributor/openclaw" } },
        },
        [`GET /repos/openclaw/openclaw/contents/pnpm-lock.yaml`]: baseReadDenied
          ? response
          : lockfileContents,
        "POST /graphql": response,
      };
      const cleanup = evaluate(routes, "autoscrub");
      expect(cleanup.status, cleanup.stderr).toBe(unavailable ? 0 : 1);
      expect(cleanup.requests.filter((entry) => entry.path === "/graphql")).toHaveLength(
        baseReadDenied ? 0 : 1,
      );
      expect(cleanup.reviews.some((entry) => entry.body?.state === "success")).toBe(false);
      expect(cleanup.waits).toEqual([]);
      if (unavailable) {
        const notice = cleanup.requests.find(
          (entry) => entry.method === "POST" && entry.path.endsWith("/comments"),
        );
        expect(notice?.body?.body).toContain("Automatic lockfile cleanup is best effort.");
        const enforcement = evaluate(routes);
        expectReview(enforcement, "failure");
        expect(
          enforcement.reviews.findLast(
            (entry) => entry.body?.context === "openclaw/dependency-review",
          )?.body?.state,
        ).toBe("pending");
        expect(enforcement.stdout).toContain("Automatic lockfile cleanup is best effort.");
      } else {
        expect(cleanup.combined.at(-1)).toBe("failure");
        expect(cleanup.stderr).toContain("autoscrub failed");
      }
    },
  );

  it.each([
    { name: "cleanup mutation", response: { httpError: 500 }, noticeFailure: false },
    {
      name: "cleanup notice",
      response: { data: { createCommitOnBranch: { commit: { oid: "e".repeat(40) } } } },
      noticeFailure: true,
    },
  ])("preserves a failed $name when the PR then closes", ({ response, noticeFailure }) => {
    const result = evaluate(
      {
        ...lockfileRoutes,
        [`GET ${pullPath}`]: changedAfter(4, { ...lockfilePr, state: "closed" }, lockfilePr),
        [`GET /repos/openclaw/openclaw/contents/pnpm-lock.yaml`]: lockfileContents,
        "POST /graphql": response,
        ...(noticeFailure
          ? { "POST /repos/openclaw/openclaw/issues/7/comments": { httpError: 500 } }
          : {}),
      },
      "autoscrub",
    );
    expectReview(result, false, 1, []);
    expect(result.stderr).toContain("Dependency lockfile autoscrub failed");
    expect(result.stderr).toContain("Fixture API failure");
    expect(result.requests.filter((entry) => entry.path === "/graphql")).toHaveLength(1);
  });

  it("does not replay a rejected notice write when a sibling read later times out", () => {
    const commentPath = "/repos/openclaw/openclaw/issues/7/comments";
    const result = evaluate({
      [`POST ${commentPath}`]: { httpError: 400 },
      [rolePath]: {
        responses: [{ role_name: "admin" }, { role_name: "admin" }, { requestTimeout: "fetch" }],
      },
    });
    expectReview(result, "failure", 1, []);
    expect(requestsFor(result, `POST ${commentPath}`)).toHaveLength(1);
    expect(result.stderr).toContain(`GitHub API POST ${commentPath} failed: 400`);
  });

  it.each([
    { name: "status", route: statusPath },
    { name: "comment", route: "POST /repos/openclaw/openclaw/issues/7/comments" },
  ])("does not restart evaluation after an uncertain $name write deadline", ({ route }) => {
    const result = evaluate({
      [`GET ${pullPath}`]: { ...pr, changed_files: 1 },
      [`GET ${pullPath}/files`]: [files[1]],
      [route]: { requestTimeout: "body" },
    });
    expectReview(result, false, 1, []);
    expect(requestsFor(result, route)).toHaveLength(1);
    expect(result.stderr).toContain("exceeded timeout 30000ms");
  });

  it.each([
    { phase: "before dependency approval", stableReads: 2 },
    { phase: "between guards", stableReads: 3 },
    { phase: "before combined success", stableReads: 7 },
  ])("restarts the complete review when the file count changes $phase", ({ stableReads }) => {
    const changed = { ...pr, changed_files: 3 };
    const result = evaluate({
      [`GET ${pullPath}`]: changedAfter(stableReads, changed),
      [`GET ${pullPath}/files`]: {
        responses: [files, [...files, { filename: "src/secrets/store.ts", status: "modified" }]],
      },
      [rolePath]: settles({ role_name: "admin" }, { role_name: "read" }),
    });
    expectReview(result, "failure", 0, [30_000, 30_000]);
    const afterWait = afterFirstWait(result);
    expect(afterWait[0]).toMatchObject({ method: "GET", path: pullPath });
    expect(afterWait.some(clearsApprovalGuard)).toBe(false);
    expect(afterWait.map((entry) => entry.body?.body ?? "").join("\n")).toContain(
      "src/secrets/store.ts",
    );
  });

  it("restarts incomplete pagination and still requires approval for recovered sensitive files", () => {
    const firstPage = filePage();
    const result = evaluate({
      [`GET ${pullPath}`]: { ...pr, changed_files: 102 },
      [`GET ${pullPath}/files`]: { responses: [firstPage, [], firstPage, files] },
      [rolePath]: { role_name: "read" },
    });
    expectReview(result, "failure", 0, [30_000, 30_000]);
    expect(result.reviews.some(clearsApprovalGuard)).toBe(false);
    const notices = result.requests.map((entry) => entry.body?.body ?? "").join("\n");
    expect(notices).toContain("/allow-dependencies-change");
    expect(notices).toContain("/allow-security-sensitive-change");
  });

  it.each([
    { name: "head", changedPr: { ...pr, head: { ...pr.head, sha: "d".repeat(40) } }, status: 0 },
    ...lifecycleChanges.map(({ name, changedPr }) => ({ name, changedPr, status: 0 })),
    {
      name: "author",
      changedPr: { ...pr, user: { id: 2, login: "other-author", type: "User" } },
      status: 1,
    },
  ])("stops for a changed $name during file-list recovery", ({ changedPr, status }) => {
    const result = evaluate({
      [`GET ${pullPath}`]: changedAfter(2, changedPr),
      [`GET ${pullPath}/files`]: { responses: [files.slice(0, 1), files] },
    });
    expect(result.status).toBe(status);
    expect(result.stdout + result.stderr).toContain(
      status === 0 ? "skipping" : "pull request changed",
    );
    expect(result.requests.some((entry) => entry.body?.state === "success")).toBe(false);
  });

  it.each([false, true])(
    "checks the head before more slow file pages (superseded=%s)",
    (superseded) => {
      const firstPage = filePage();
      const original = { ...pr, changed_files: 202 };
      const result = evaluate({
        [`GET ${pullPath}`]: settles(
          original,
          superseded ? { ...original, head: { ...pr.head, sha: "d".repeat(40) } } : original,
        ),
        [`GET ${pullPath}/files`]: {
          responses: [
            { advanceMs: 15_000, response: firstPage },
            { advanceMs: 15_000, response: firstPage },
            files,
          ],
        },
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.requests.filter((entry) => entry.path === pullPath + "/files")).toHaveLength(
        superseded ? 2 : 3,
      );
      if (superseded) {
        expect(result.stdout).toContain("Superseded");
        expect(result.requests.at(-1)).toEqual({ method: "GET", path: pullPath });
        expect(result.requests.some((entry) => entry.path.endsWith("/comments"))).toBe(false);
        expect(result.combined).not.toContain("success");
      } else {
        expect(result.combined.at(-1)).toBe("success");
      }
    },
  );

  it("keeps checkpoint reads inside the original backoff interval", () => {
    const result = evaluate({
      [`GET ${pullPath}`]: { responses: [pr, pr, { advanceMs: 20_000, response: pr }, pr] },
      [`GET ${pullPath}/files`]: { responses: [files.slice(0, 1), files] },
    });
    expectReview(result, "success", 0, [30_000, 10_000]);
  });

  it("honors a rate limit from a recovery checkpoint before observing supersession", () => {
    const result = evaluate({
      [`GET ${pullPath}`]: {
        responses: [
          pr,
          pr,
          { httpError: 429, headers: { "retry-after": "180" } },
          { ...pr, head: { ...pr.head, sha: "d".repeat(40) } },
        ],
      },
      [`GET ${pullPath}/files`]: files.slice(0, 1),
    });
    expectReview(result, false);
    expect(result.stdout).toContain("Superseded");
    expect(result.waits).toHaveLength(2);
    expect(result.waits[0]).toBe(30_000);
    expect(result.waits[1]).toBeGreaterThanOrEqual(180_000);
    const checkpoint = result.requests.findIndex((entry) => entry.method === "WAIT");
    expect(result.requests.slice(checkpoint).map((entry) => entry.method)).toEqual([
      "WAIT",
      "GET",
      "WAIT",
      "GET",
    ]);
  });

  it("fails closed when a recovery checkpoint cannot read the PR", () => {
    const result = evaluate({
      [`GET ${pullPath}`]: { responses: [pr, pr, { httpError: 403 }] },
      [`GET ${pullPath}/files`]: files.slice(0, 1),
    });
    expectReview(result, "failure", 1, [30_000]);
    expect(result.stderr).toContain("Fixture API failure");
  });

  it("bounds file-list recovery across both guards and reports the conflicting counts", () => {
    const result = evaluate({ [`GET ${pullPath}/files`]: files.slice(0, 1) });
    expectReview(result, "failure", 1, Array<number>(14).fill(30_000));
    expect(result.requests.filter((entry) => entry.path === `${pullPath}/files`)).toHaveLength(4);
    expect(result.stderr).toContain("expected 2, received 1, current count 2");
    expect(result.stderr).toContain("recovery budget exhausted");
    expect(result.stderr).not.toContain("Split the PR");
    expect(result.requests.some((entry) => entry.body?.state === "success")).toBe(false);
  });

  it.each([
    {
      httpError: 403,
      headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1767315600" },
      minimum: 3_600_000,
    },
    { httpError: 429, headers: { "retry-after": "90" }, minimum: 90_000 },
    {
      httpError: 403,
      headers: {
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": "1767315600",
        "retry-after": "120",
      },
      minimum: 3_600_000,
    },
    { httpError: 403, message: "You have exceeded a secondary rate limit.", minimum: 60_000 },
  ])(
    "recovers a rate-limited PR lookup using server timing: $httpError $minimum",
    ({ minimum, ...limited }) => {
      const result = evaluate({ [`GET ${pullPath}`]: { responses: [limited, pr] } });
      expectReview(result, "success");
      expect(result.waits).toHaveLength(1);
      expect(result.waits[0]).toBeGreaterThanOrEqual(minimum);
      expect(result.waits[0]).toBeLessThan(minimum + 17_000);
      expect(result.environment).toBe(
        `OPENCLAW_SECURITY_REVIEW_DEADLINE_MS=${Date.parse("2026-01-02T01:05:00Z")}\n`,
      );
    },
  );

  it.each([
    { httpError: 429 },
    { httpError: 500, recordStatusBeforeError: true },
    { transportError: "ECONNRESET" },
  ])("rereads authority after a failed success write instead of replaying it: %j", (failure) => {
    const result = evaluate({
      [statusPath]: {
        responses: [{}, {}, failure, {}],
      },
      [rolePath]: {
        responses: [{ role_name: "admin" }, { role_name: "admin" }, { role_name: "read" }],
      },
    });
    expectReview(result, "failure");
    expect(result.waits).toHaveLength(1);
    const afterWait = afterFirstWait(result);
    expect(afterWait[0]?.path).toBe(pullPath);
    expect(afterWait.some(clearsApprovalGuard)).toBe(false);
  });

  it("stops after the head changes while recovering a failed success write", () => {
    const result = evaluate({
      [statusPath]: { responses: [{}, {}, { httpError: 500 }, {}] },
      [`GET ${pullPath}`]: changedAfter(3, { ...pr, head: { ...pr.head, sha: "d".repeat(40) } }),
    });
    expectReview(result, false, 0, [1_000]);
    expect(result.stdout).toContain("Superseded");
    const afterWait = afterFirstWait(result);
    expect(afterWait.every((entry) => entry.method === "GET")).toBe(true);
  });

  it.each([
    { failure: { httpError: 429, headers: { "retry-after": "120" } }, minimumDelay: 120_000 },
    { failure: { httpError: 500 }, minimumDelay: 1_000 },
  ])(
    "preserves publication recovery when reporting an inconsistent diff: $failure.httpError",
    ({ failure, minimumDelay }) => {
      const result = evaluate({
        [statusPath]: { responses: [{}, {}, {}, failure, {}] },
        [`GET ${pullPath}/files`]: { responses: [files.slice(0, 1), files] },
      });
      expectReview(result, "success");
      expect(result.waits).toHaveLength(1);
      expect(result.waits[0]).toBeGreaterThanOrEqual(minimumDelay);
      expect(result.waits[0]).toBeLessThan(minimumDelay + 17_000);
    },
  );

  it("rereads CI after a failed combined-success publication", () => {
    const result = evaluate({
      [statusPath]: { responses: [{}, {}, {}, {}, {}, {}, {}, { httpError: 500 }, {}] },
      [jobsPath]: {
        responses: [jobs, { ...jobs, jobs: [{ ...jobs.jobs[0], conclusion: "failure" }] }],
      },
    });
    expectReview(result, "failure", 0, [1_000]);
    expect(result.requests.filter((entry) => `GET ${entry.path}` === jobsPath)).toHaveLength(2);
  });

  it("shares three evaluation restarts between status failures and rate limits", () => {
    const result = evaluate({
      [statusPath]: {
        responses: [{ httpError: 500 }, { httpError: 429 }, { httpError: 500 }],
      },
    });
    expectReview(result, false, 1);
    expect(result.waits).toHaveLength(3);
    expect(result.waits[0]).toBe(1_000);
    expect(result.waits[1]).toBeGreaterThanOrEqual(120_000);
    expect(result.waits[1]).toBeLessThan(137_000);
    expect(result.waits[2]).toBe(4_000);
    expect(result.requests.filter((entry) => entry.method === "POST")).toHaveLength(4);
    expect(result.stderr).toContain("recovery budget exhausted");
  });

  it.each([
    { name: "comment only", statusReplies: [{}] },
    { name: "failure report also fails", statusReplies: [{}, {}, {}, {}, {}, { httpError: 500 }] },
    { name: "sibling status also fails", statusReplies: [{}, {}, {}, { httpError: 500 }, {}] },
  ])(
    "does not restart evaluation for a rejected comment publication: $name",
    ({ statusReplies }) => {
      const commentPath = "/repos/openclaw/openclaw/issues/7/comments";
      const result = evaluate({
        [statusPath]: { responses: statusReplies },
        [`GET ${pullPath}`]: { ...pr, changed_files: 1 },
        [`GET ${pullPath}/files`]: [files[1]],
        [`POST ${commentPath}`]: { httpError: 400 },
      });
      expectReview(result, "failure", 1, []);
      expect(requestsFor(result, `POST ${commentPath}`)).toHaveLength(1);
      expect(result.stderr).toContain(`GitHub API POST ${commentPath} failed: 400`);
    },
  );

  it.each([
    { name: "dependency", file: files[1] },
    { name: "security-sensitive", file: files[0] },
  ])("recovers a failed $name notice without creating a duplicate", ({ file }) => {
    const commentPath = "/repos/openclaw/openclaw/issues/7/comments";
    for (const accepted of [false, true]) {
      const result = evaluate({
        [`GET ${pullPath}`]: { ...pr, changed_files: 1 },
        [`GET ${pullPath}/files`]: [file],
        [`POST ${commentPath}`]: {
          responses: [{ httpError: 500, recordCommentBeforeError: accepted }, {}],
        },
      });
      expectReview(result, "success", 0, [1_000]);
      const afterWait = afterFirstWait(result);
      expect(afterWait[0]).toMatchObject({ method: "GET", path: pullPath });
      const commentRead = afterWait.findIndex(
        (entry) => entry.method === "GET" && entry.path === commentPath,
      );
      const commentWrite = afterWait.findIndex((entry) => entry.body?.body);
      expect(commentRead).toBeGreaterThanOrEqual(0);
      expect(commentWrite).toBeGreaterThan(commentRead);
      expect(afterWait[commentWrite]).toMatchObject({
        method: accepted ? "PATCH" : "POST",
        path: accepted ? "/repos/openclaw/openclaw/issues/comments/321" : commentPath,
      });
      expect(requestsFor(result, `POST ${commentPath}`)).toHaveLength(accepted ? 1 : 2);
    }
  });

  it("rereads author authority while recovering an accepted notice write", () => {
    const commentPath = "/repos/openclaw/openclaw/issues/7/comments";
    const result = evaluate({
      [`GET ${pullPath}`]: { ...pr, changed_files: 1 },
      [`GET ${pullPath}/files`]: [files[0]],
      [`POST ${commentPath}`]: { httpError: 500, recordCommentBeforeError: true },
      [rolePath]: settles({ role_name: "admin" }, { role_name: "read" }, 1),
    });
    expectReview(result, "failure", 0, [1_000]);
    const notice = result.requests.findLast((entry) => entry.method === "PATCH");
    expect(notice?.body?.body).toContain("/allow-security-sensitive-change");
    expect(notice?.body?.body).not.toContain("informational");
    expect(
      result.reviews.findLast(
        (entry) => entry.body?.context === "openclaw/security-sensitive-review",
      )?.body?.state,
    ).toBe("pending");
  });

  it("recovers rate-limited notice writes instead of treating them as missing permissions", () => {
    const result = evaluate({
      "POST /repos/openclaw/openclaw/issues/7/labels": {
        responses: [{ httpError: 403, headers: { "retry-after": "60" } }, {}],
      },
    });
    expectReview(result, "success");
    expect(result.waits).toHaveLength(1);
    expect(result.stderr).not.toContain("Skipping");
  });

  it.each([
    {
      route: `GET ${pullPath}`,
      failure: { httpError: 429, headers: { "retry-after": "120" } },
      deadline: "2026-01-02T00:01:00Z",
    },
    { route: statusPath, failure: { httpError: 500 }, deadline: "2026-01-02T00:00:30Z" },
    {
      route: `GET ${pullPath}`,
      failure: { requestTimeout: "fetch" },
      deadline: "2026-01-02T00:01:00Z",
    },
    {
      route: `GET ${pullPath}/files`,
      failure: files.slice(0, 1),
      deadline: "2026-01-02T00:01:00Z",
    },
  ])("keeps $route recovery within the shared deadline", ({ route, failure, deadline }) => {
    const result = evaluate({ [route]: failure }, "enforce", Date.parse(deadline));
    expectReview(result, false, 1, []);
    expect(result.stderr).toContain("recovery budget exhausted");
  });

  it("settles pending statuses after read recovery is exhausted", () => {
    const result = evaluate(
      { [rolePath]: { requestTimeout: "fetch" } },
      "enforce",
      Date.parse("2026-01-02T00:00:30Z"),
    );
    expectReview(result, "failure", 1, []);
    expect(
      result.reviews.findLast((entry) => entry.body?.context === "openclaw/dependency-review")?.body
        ?.state,
    ).toBe("failure");
    expect(result.stderr).toContain("recovery budget exhausted");
  });

  it("preserves a second guard read timeout after an earlier guard error", () => {
    const result = evaluate(
      {
        [rolePath]: {
          responses: [{ httpError: 403 }, { requestTimeout: "fetch" }],
        },
      },
      "enforce",
      Date.parse("2026-01-02T00:00:30Z"),
    );
    expectReview(result, "failure", 1, []);
    for (const context of ["openclaw/dependency-review", "openclaw/security-sensitive-review"]) {
      expect(result.reviews.findLast((entry) => entry.body?.context === context)?.body?.state).toBe(
        "failure",
      );
    }
    expect(result.stderr).toContain("exceeded timeout");
  });

  it.each([rolePath, statusPath, historyPath])(
    "does not retry an ordinary permission rejection: %s",
    (route) => {
      const result = evaluate({ [route]: { httpError: 403 } });
      expectReview(result, route === statusPath ? ["pending"] : ["pending", "failure"], 1, []);
      expect(result.stderr).not.toBe("");
    },
  );

  it.each([
    { name: "unchanged PR", responses: [pr] },
    { name: "merged PR", responses: [pr, pr, pr, pr, pr, mergedPr] },
    {
      name: "advanced base and null metadata",
      responses: [
        { ...pr, maintainer_can_modify: undefined },
        { ...pr, base: { ...pr.base, sha: "e".repeat(40) }, maintainer_can_modify: null },
      ],
    },
  ])("requires CI and both guards on the actual head of an $name", ({ responses }) => {
    const result = evaluate({ [`GET ${pullPath}`]: { responses } });
    expectReview(result, ["pending", "success"]);
    expect(result.reviews.filter((entry) => entry.body?.state === "success")).toHaveLength(3);
    expect(
      result.requests
        .filter((entry) => entry.path.includes("/statuses/"))
        .every((entry) => entry.path.endsWith(head)),
    ).toBe(true);
  });

  it("rechecks recorded PR identities before the combined success", () => {
    const result = evaluate({
      [historyPath]: { responses: [[], [], [otherReview]] },
      "GET /repos/openclaw/openclaw/pulls/8": { ...pr, number: 8 },
    });
    expectReview(result, false, 1);
  });

  it.each([
    { ...otherReview, creator: { login: "contributor", type: "User" } },
    { ...otherReview, context: "unrelated-check" },
    { ...otherReview, description: "unstructured legacy result" },
  ])("ignores untrusted or unrelated status records (%j)", (record) => {
    const result = evaluate({ [historyPath]: [record] });
    expect(result.status, result.stderr).toBe(0);
    expect(result.requests.some((entry) => entry.path.endsWith("/pulls/8"))).toBe(false);
  });

  it.each([
    { ...pr, number: 8, state: "closed" },
    { ...pr, number: 8, head: { ...pr.head, sha: "d".repeat(40) } },
  ])("recovers after another recorded PR stops sharing the head (%j)", (other) => {
    const result = evaluate({
      [historyPath]: [otherReview],
      "GET /repos/openclaw/openclaw/pulls/8": other,
    });
    expectReview(result, ["pending", "success"]);
  });

  it.each(["openclaw/ci-gate", "openclaw/dependency-review", "openclaw/security-sensitive-review"])(
    "leaves %s failed before GitHub can exhaust its status-write capacity",
    (context) => {
      const result = evaluate({
        [historyPath]: Array.from({ length: 900 }, () => ({
          ...otherReview,
          context,
          description: "PR #7: Previous review",
          state: "success",
        })),
      });
      expectReview(result, false, 1);
      expect(result.stderr).toContain("capacity is nearly exhausted");
      expect(
        result.requests.filter(
          (entry) => entry.body?.context === context && entry.body?.state === "failure",
        ),
      ).toHaveLength(1);
    },
  );

  it.each([
    { name: "superseded head", changedPr: { ...pr, head: { ...pr.head, sha: "d".repeat(40) } } },
    ...lifecycleChanges,
  ])("skips an ineligible $name at each workflow step", ({ name, changedPr }) => {
    for (const mode of ["detect", "autoscrub", "enforce"]) {
      const result = evaluate({ [`GET ${pullPath}`]: changedPr }, mode);
      expect(result.status, result.stderr).toBe(0);
      expect(result.requests.every((entry) => entry.method === "GET")).toBe(true);
      if (name === "superseded head") {
        expect(result.stdout).toContain("Superseded");
      }
    }
  });

  it.each(["before enforcement", "during review", "during recovery", "before publication"])(
    "finishes merged PR evidence %s without waiving missing approval",
    (phase) => {
      const result = evaluate({
        [`GET ${pullPath}`]: {
          responses:
            phase === "before enforcement"
              ? [mergedPr]
              : phase === "during recovery"
                ? [pr, pr, mergedPr]
                : phase === "before publication"
                  ? [pr, pr, pr, mergedPr]
                  : [pr, mergedPr],
        },
        [`GET ${pullPath}/files`]: {
          responses: phase === "during recovery" ? [files.slice(0, 1), files] : [files],
        },
        [rolePath]: { role_name: "read" },
      });
      expectReview(result, "failure");
      for (const context of ["openclaw/dependency-review", "openclaw/security-sensitive-review"]) {
        expect(
          result.reviews.findLast((entry) => entry.body?.context === context)?.body?.state,
        ).toBe("pending");
      }
      const notices = result.requests.map((entry) => entry.body?.body ?? "").join("\n");
      expect(notices).toContain("/allow-dependencies-change");
      expect(notices).toContain("/allow-security-sensitive-change");
      expect(result.stdout).not.toContain("skipping");
    },
  );

  it("keeps reading file pages after a merge so late sensitive files are reviewed", () => {
    const page = filePage();
    const result = evaluate({
      [`GET ${pullPath}`]: settles(
        { ...pr, changed_files: 202 },
        { ...mergedPr, changed_files: 202 },
      ),
      [`GET ${pullPath}/files`]: {
        responses: [
          { advanceMs: 15_000, response: page },
          { advanceMs: 15_000, response: page },
          files,
        ],
      },
      [rolePath]: { role_name: "read" },
    });
    expectReview(result, "failure");
    expect(result.requests.filter((entry) => entry.path === `${pullPath}/files`)).toHaveLength(3);
    expect(result.stdout).toContain("src/gateway/auth.ts");
  });

  it.each(["diff", "notice"])(
    "retains the original dependency base when a merge arrives during %s recovery",
    (kind) => {
      const result = evaluate({
        [`GET ${pullPath}`]: {
          settlesAt: kind === "diff" ? "2026-01-02T00:00:30Z" : "2026-01-02T00:00:01Z",
          before: pr,
          after: { ...mergedPr, base: { ...pr.base, sha: "e".repeat(40) } },
        },
        [`GET ${pullPath}/files`]: {
          responses: [
            ...(kind === "diff" ? [files.slice(0, 1)] : []),
            [files[0], { filename: "package.json", status: "modified" }],
          ],
        },
        [`GET /repos/openclaw/openclaw/compare/${pr.base.sha}...${head}`]: {
          base_commit: { sha: pr.base.sha },
          merge_base_commit: { sha: pr.base.sha },
        },
        [`GET /repos/openclaw/openclaw/dependency-graph/compare/${pr.base.sha}...${head}`]: [],
        [`GET /repos/openclaw/openclaw/contents/package.json?ref=${pr.base.sha}`]: {
          type: "file",
          content: Buffer.from('{"dependencies":{"fixture":"1"}}').toString("base64"),
        },
        [`GET /repos/openclaw/openclaw/contents/package.json?ref=${head}`]: {
          type: "file",
          content: Buffer.from('{"dependencies":{"fixture":"2"}}').toString("base64"),
        },
        [rolePath]: { role_name: "read" },
        ...(kind === "notice"
          ? {
              "POST /repos/openclaw/openclaw/issues/7/comments": {
                responses: [{ httpError: 500, recordCommentBeforeError: true }, {}],
              },
            }
          : {}),
      });
      expectReview(result, "failure", 0, kind === "diff" ? [30_000, 30_000] : [1_000]);
      expect(result.stdout).toContain("package.json");
      expect(result.stdout).toContain("/allow-dependencies-change");
    },
  );

  it.each(["before cleanup", "before commit"])(
    "preserves merged lockfiles %s and still reports their missing approval",
    (phase) => {
      const merged = {
        ...lockfilePr,
        state: "closed",
        merged: true,
        maintainer_can_modify: false,
      };
      const routes = {
        ...lockfileRoutes,
        [`GET ${pullPath}`]: {
          responses:
            phase === "before cleanup" ? [merged] : [lockfilePr, lockfilePr, lockfilePr, merged],
        },
        [`GET /repos/openclaw/openclaw/contents/pnpm-lock.yaml`]: lockfileContents,
      };
      const cleanup = evaluate(routes, "autoscrub");
      expect(cleanup.status, cleanup.stderr).toBe(0);
      expect(cleanup.requests.some((entry) => entry.path === "/graphql")).toBe(false);
      const enforcement = evaluate({ ...routes, [`GET ${pullPath}`]: merged });
      expectReview(enforcement, "failure");
      expect(enforcement.stdout).toContain("/allow-dependencies-change");
    },
  );

  it.each([
    ...lifecycleChanges,
    { name: "merged PR", changedPr: mergedPr },
    { name: "superseded head", changedPr: { ...pr, head: { ...pr.head, sha: "d".repeat(40) } } },
  ])("preserves an earlier guard error after a $name change", ({ changedPr }) => {
    const result = evaluate({
      [rolePath]: { httpError: 403 },
      [`GET ${pullPath}`]: changedAfter(2, changedPr),
    });
    expectReview(result, "failure", 1);
    expect(result.stderr).toContain("Fixture API failure");
    expect(result.reviews.some(clearsApprovalGuard)).toBe(false);
  });

  it.each([
    { ...pr, state: "unknown" },
    { ...pr, draft: "true" },
    { ...pr, base: { ...pr.base, ref: "" } },
    { ...pr, maintainer_can_modify: false },
    { ...pr, state: "closed", maintainer_can_modify: null },
    { ...mergedPr, user: { ...pr.user, id: 2 } },
    { ...pr, draft: true, user: { ...pr.user, id: 2 } },
    { ...pr, base: { ref: "stable", repo: { id: 3 } } },
  ])("keeps invalid or authority-changing transitions as failures: %j", (changedPr) => {
    const result = evaluate({ [`GET ${pullPath}`]: changedAfter(1, changedPr) });
    expectReview(result, false, 1);
    expect(result.stderr).toContain("pull request changed");
  });

  it.each([undefined, "main"])("does not treat an invalid live head %s as superseded", (sha) => {
    const result = evaluate({ [`GET ${pullPath}`]: { ...pr, head: { ...pr.head, sha } } });
    expect(result.status).toBe(1);
    expect(result.stdout).not.toContain("Superseded");
    expect(result.requests.some((entry) => entry.method !== "GET")).toBe(false);
  });

  const skippedRun = { ...run, id: 12, run_number: 22, conclusion: "skipped" };
  const skippedJobs = {
    ...jobs,
    jobs: [{ ...gate, run_id: skippedRun.id, conclusion: "skipped" }],
  };
  const skippedRunRoutes = {
    [`GET ${actions}/runs/12`]: skippedRun,
    [`GET ${actions}/runs/12/attempts/1/jobs`]: skippedJobs,
  };
  const fallback = { ...run, event: "workflow_dispatch", display_title: `CI release gate ${head}` };
  const skippedFallback = {
    ...skippedRun,
    event: "workflow_dispatch",
    display_title: `CI release gate ${head}`,
  };
  const listedRuns = (workflow_runs: object[]) => ({
    [runsPath]: { total_count: workflow_runs.length, workflow_runs },
  });

  describe("completion reconciliation", () => {
    const completedCi = { id: run.id, number: run.run_number, attempt: 1 };
    const reconcile = (routes: Record<string, unknown>) =>
      evaluate(routes, "enforce", undefined, completedCi);
    const pending = { ...run, status: "in_progress" };
    const listed = (workflow_runs: object[]) => ({
      total_count: workflow_runs.length,
      workflow_runs,
    });
    const older = { ...run, id: 11, run_number: 19 };
    it.each([
      {
        name: "stale listing with a higher ID",
        routes: {
          [runsPath]: { responses: [listed([older]), listed([run])] },
          [`GET ${actions}/runs/11`]: older,
          [`GET ${actions}/runs/11/attempts/1/jobs`]: {
            total_count: 1,
            jobs: [{ ...gate, run_id: older.id }],
          },
        },
      },
      {
        name: "stale live attempt",
        routes: {
          [`GET ${actions}/runs/10`]: { responses: [pending, run] },
        },
      },
    ])("retries a $name before reporting success", ({ routes }) => {
      const result = reconcile(routes);
      expectReview(result, "success");
      expect(result.waits.reduce((sum, delay) => sum + delay, 0)).toBe(60_000);
    });

    it("fails the pass when the completed run remains missing", () => {
      const result = reconcile(listedRuns([]));
      expectReview(result, "failure", 1);
      expect(result.stderr).toContain("completed CI run is missing");
    });

    it.each([false, true])(
      "keeps missing rediscovery pending after observing a newer attempt, recovery=%s",
      (recovers) => {
        const current = { ...run, run_attempt: 3 };
        const result = reconcile({
          [runsPath]: {
            responses: [
              listed([{ ...current, status: "queued" }]),
              listed([]),
              ...(recovers ? [listed([current])] : []),
            ],
          },
          [`GET ${actions}/runs/10`]: {
            responses: [{ ...pending, run_attempt: 2 }, current],
          },
          [`GET ${actions}/runs/10/attempts/3/jobs`]: {
            total_count: 1,
            jobs: [{ ...gate, run_attempt: 3 }],
          },
        });
        expectReview(
          result,
          recovers
            ? ["pending", "pending", "pending", "success"]
            : ["pending", "pending", "pending", "pending"],
          recovers ? 0 : 1,
          recovers ? [1_000, 2_000] : [1_000, 2_000, 4_000],
        );
        expect(requestsFor(result, runsPath)).toHaveLength(recovers ? 3 : 4);
        expect(requestsFor(result, jobsPath)).toHaveLength(0);
        expect(requestsFor(result, `GET ${actions}/runs/10/attempts/2/jobs`)).toHaveLength(0);
        expect(requestsFor(result, `GET ${actions}/runs/10/attempts/3/jobs`)).toHaveLength(
          recovers ? 1 : 0,
        );
        if (recovers) {
          const verified = result.requests.findIndex(
            (entry) => entry.path === `${actions}/runs/10/attempts/3/jobs`,
          );
          const success = result.requests.findIndex(
            (entry) => entry.body?.context === "openclaw/ci-gate" && entry.body.state === "success",
          );
          expect(success).toBeGreaterThan(verified);
        } else {
          expect(result.stderr).toContain("CI evidence recovery budget exhausted");
        }
      },
    );

    it.each(["primary", "fallback"])(
      "keeps a stale %s refresh pending after observing the hinted attempt",
      (phase) => {
        const result = evaluate(
          {
            ...listedRuns([{ ...run, run_attempt: 2 }]),
            [`GET ${actions}/runs/10`]: run,
            [`GET ${actions}/runs/10/attempts/2/jobs`]:
              phase === "primary" ? { total_count: 1, jobs: [secondGate] } : { httpError: 400 },
          },
          "enforce",
          undefined,
          { ...completedCi, attempt: 2 },
        );
        expectReview(
          result,
          ["pending", "pending", "pending", "pending"],
          1,
          [1_000, 2_000, 4_000],
        );
        expect(result.stderr).toContain("CI evidence recovery budget exhausted");
        expect(requestsFor(result, jobsPath)).toHaveLength(0);
        expect(requestsFor(result, `GET ${actions}/runs/10/attempts/2/jobs`)).toHaveLength(4);
        expect(requestsFor(result, `GET ${actions}/runs/10`)).toHaveLength(4);
        expect(requestsFor(result, checksPath)).toHaveLength(0);
      },
    );

    it.each([
      { runNumber: 19, state: "success" },
      { runNumber: 21, state: "failure" },
    ])("publishes $state when the cancelled run is #$runNumber", ({ runNumber, state }) => {
      const cancelled = { ...run, id: 11, run_number: runNumber, conclusion: "cancelled" };
      const result = evaluate(
        {
          ...listedRuns([cancelled, run]),
          [`GET ${actions}/runs/11`]: cancelled,
          [`GET ${actions}/runs/11/attempts/1/jobs`]: { total_count: 0, jobs: [] },
        },
        "enforce",
        undefined,
        { id: cancelled.id, number: cancelled.run_number, attempt: 1 },
      );
      expectReview(result, ["pending", state]);
    });

    it("settles a completed run without waiting for the pending listing to refresh", () => {
      const result = evaluate(
        listedRuns([{ ...run, status: "in_progress" }]),
        "enforce",
        undefined,
        completedCi,
      );
      expect(result.status, result.stderr).toBe(0);
      expect(result.waits).toEqual([]);
      expect(result.combined).toEqual(["pending", "success"]);
    });

    it.each([
      { name: "run", newer: { ...run, id: 9, run_number: 21, status: "in_progress" } },
      { name: "attempt", newer: { ...run, run_attempt: 2, status: "in_progress" } },
    ])("keeps a newer active $name pending", ({ newer }) => {
      expectReview(
        reconcile({ ...listedRuns([newer]), [`GET ${actions}/runs/${newer.id}`]: newer }),
        "pending",
        0,
        [],
      );
    });
  });

  it("settles completed CI when the run list still reports its previous attempt in progress", () => {
    const current = { ...run, run_attempt: 2 };
    const result = evaluate({
      ...listedRuns([{ ...run, status: "in_progress" }]),
      [`GET ${actions}/runs/10`]: current,
      [`GET ${actions}/runs/10/attempts/2/jobs`]: { total_count: 1, jobs: [secondGate] },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.combined).toEqual(["pending", "success"]);
    expect(result.requests.filter((entry) => entry.path.endsWith("/jobs"))).toEqual([
      expect.objectContaining({ path: `${actions}/runs/10/attempts/2/jobs` }),
    ]);
  });

  it.each([
    { field: "id", value: 11 },
    { field: "run_number", value: 21 },
    { field: "head_sha", value: "d".repeat(40) },
    { field: "head_branch", value: "other-branch" },
    { field: "path", value: ".github/workflows/other.yml" },
    { field: "repository", value: { id: 2 } },
    { field: "event", value: "push" },
  ])("keeps a changed $field pending when refreshing an unfinished run", ({ field, value }) => {
    const result = evaluate({
      ...listedRuns([{ ...run, status: "in_progress" }]),
      [`GET ${actions}/runs/10`]: { ...run, [field]: value },
    });
    expectReview(result, ["pending", "pending", "pending", "pending"], 1, [1_000, 2_000, 4_000]);
    expect(result.stderr).toContain("CI evidence recovery budget exhausted");
    expect(
      result.requests.some((entry) => entry.method === "GET" && entry.path.endsWith("/jobs")),
    ).toBe(false);
  });

  const jobPage = (from: number, count: number, total: number) => ({
    total_count: total,
    jobs: Array.from({ length: count }, (_, index) => ({
      id: from + index + 1,
      name: from + index === total - 1 ? "openclaw/ci-gate" : `job ${from + index}`,
      run_id: run.id,
      head_sha: head,
      run_attempt: run.run_attempt,
      status: "completed",
      conclusion: "success",
    })),
  });

  function ciCase(
    name: string,
    routes: Record<string, unknown>,
    outcome = "pending",
    status = 0,
    error = "",
    jobReads = 0,
  ) {
    return { name, routes, outcome, status, error, jobReads };
  }
  it.each([
    ciCase(
      "exact-head fallback",
      { ...listedRuns([fallback]), [`GET ${actions}/runs/10`]: fallback },
      "success",
    ),
    ciCase(
      "historical manual run",
      listedRuns([{ ...run, event: "workflow_dispatch", display_title: "CI" }]),
    ),
    ciCase(
      "paginated gate",
      {
        [jobsPath]: { responses: [jobPage(0, 100, 101), jobPage(100, 1, 101)] },
      },
      "success",
      0,
      "",
      2,
    ),
    ciCase(
      "delayed skipped workflow",
      { ...skippedRunRoutes, ...listedRuns([skippedRun, run]) },
      "success",
    ),
    ...[
      { status: "in_progress", conclusion: null, outcome: "pending" },
      { status: "completed", conclusion: "failure", outcome: "failure" },
    ].flatMap(({ status, conclusion, outcome }) => {
      const rerun = { ...skippedRun, run_attempt: 2, status, conclusion };
      const newer = { ...run, id: 11, run_number: 21, status, conclusion };
      return [
        ciCase(
          `skipped workflow rerun ${status}`,
          {
            ...skippedRunRoutes,
            ...listedRuns([skippedRun, run]),
            [`GET ${actions}/runs/12`]: rerun,
            [`GET ${actions}/runs/12/attempts/2/jobs`]: {
              total_count: 1,
              jobs: [{ ...secondGate, run_id: rerun.id, status, conclusion }],
            },
          },
          outcome,
        ),
        ciCase(
          `newer substantive run ${status}`,
          {
            ...skippedRunRoutes,
            ...listedRuns([run, skippedRun, newer]),
            [`GET ${actions}/runs/11`]: newer,
            [`GET ${actions}/runs/11/attempts/1/jobs`]: {
              total_count: 1,
              jobs: [{ ...gate, run_id: newer.id, status, conclusion }],
            },
          },
          outcome,
        ),
      ];
    }),
    ciCase("all workflows skipped", { ...skippedRunRoutes, ...listedRuns([skippedRun]) }),
    ciCase(
      "skipped release gate",
      {
        ...skippedRunRoutes,
        ...listedRuns([run, skippedFallback]),
        [`GET ${actions}/runs/12`]: skippedFallback,
      },
      "failure",
    ),
    ...[
      { name: "missing CI", runs: [] },
      {
        name: "unfinished CI",
        runs: [{ ...run, status: "in_progress" }],
        current: { ...run, status: "in_progress" },
      },
      { name: "another workflow", runs: [{ ...run, path: ".github/workflows/forged.yml" }] },
      { name: "stale head", runs: [{ ...run, head_sha: "d".repeat(40) }] },
      {
        name: "newer unfinished CI",
        runs: [run, { ...run, id: 11, run_number: 21, status: "queued" }],
        current: { ...run, id: 11, run_number: 21, status: "queued" },
      },
    ].map(({ name, runs, current }) =>
      ciCase(name, {
        ...listedRuns(runs),
        ...(current ? { [`GET ${actions}/runs/${current.id}`]: current } : {}),
      }),
    ),
    ...["failure", "skipped"].map((conclusion) =>
      ciCase(
        `${conclusion} gate`,
        {
          [jobsPath]: { ...jobs, jobs: [{ ...jobs.jobs[0], conclusion }] },
        },
        "failure",
      ),
    ),
    ciCase("new attempt running", {
      [`GET ${actions}/runs/10`]: { ...run, run_attempt: 2, status: "in_progress" },
    }),
    ...[
      { name: "CI API failure", routes: { [runsPath]: { httpError: 403 } } },
      { name: "initial CI listing outage", routes: { [runsPath]: { httpError: 503 } } },
      { name: "invalid CI list", routes: { [runsPath]: { workflow_runs: null } } },
      { name: "null CI response", routes: { [runsPath]: { responses: [null] } } },
      {
        name: "null CI candidate",
        routes: { [runsPath]: { total_count: 1, workflow_runs: [null] } },
      },
      {
        name: "initial CI listing overflow",
        routes: { [runsPath]: { total_count: 101, workflow_runs: [run] } },
      },
    ].map(({ name, routes }) => ciCase(name, routes, "failure", 1)),
  ])("uses current CI evidence for $name", ({ name, routes, status, outcome, error, jobReads }) => {
    const result = evaluate(routes);
    expectReview(result, ["pending", outcome], status);
    if (name === "new attempt running") {
      expect(requestsFor(result, checksPath)).toHaveLength(0);
      expect(result.requests.some((entry) => entry.path.startsWith(`${actions}/jobs/`))).toBe(
        false,
      );
    }
    if (status === 1) {
      expect(result.stderr).not.toBe("");
    }
    if (error) {
      expect(result.stderr).toContain(error);
    }
    if (jobReads) {
      expect(result.requests.filter((entry) => `GET ${entry.path}` === jobsPath)).toHaveLength(
        jobReads,
      );
    }
  });

  it.each([
    {
      name: "the first page",
      pages: {
        "per_page=100&page=1": { httpError: 502 },
        "per_page=50&page=1": jobPage(0, 50, 60),
        "per_page=50&page=2": jobPage(50, 10, 60),
      },
    },
    {
      name: "a later page at two sizes",
      pages: {
        "per_page=100&page=1": jobPage(0, 100, 130),
        "per_page=100&page=2": { httpError: 502 },
        "per_page=50&page=3": { httpError: 502 },
        "per_page=25&page=5": jobPage(100, 25, 130),
        "per_page=25&page=6": jobPage(125, 5, 130),
      },
    },
  ])("lists the same CI job range at a smaller page size after 5xx on $name", ({ pages }) => {
    const result = evaluate({
      [jobsPath]: { httpError: 404 },
      ...Object.fromEntries(
        Object.entries(pages).map(([query, response]) => [`${jobsPath}?${query}`, response]),
      ),
    });
    expectReview(result, ["pending", "success"], 0, []);
    expect(result.requests.filter((entry) => `GET ${entry.path}` === jobsPath)).toHaveLength(
      Object.keys(pages).length,
    );
  });

  it("does not read fallback evidence after a healthy primary lookup", () => {
    const current = { ...run, run_attempt: 2 };
    const result = evaluate({
      ...listedRuns([current]),
      [`GET ${actions}/runs/10`]: current,
      [`GET ${actions}/runs/10/attempts/2/jobs`]: { total_count: 1, jobs: [secondGate] },
    });
    expectReview(result, ["pending", "success"], 0, []);
    expect(requestsFor(result, runsPath)).toHaveLength(1);
    expect(requestsFor(result, `GET ${actions}/runs/10`)).toHaveLength(1);
    expect(requestsFor(result, `GET ${actions}/runs/10/attempts/2/jobs`)).toHaveLength(1);
    expect(requestsFor(result, checksPath)).toHaveLength(0);
    expect(result.requests.some((entry) => entry.path.startsWith(`${actions}/jobs/`))).toBe(false);
  });

  it.each([
    { name: "failed", gates: [{ ...gate, conclusion: "failure" }] },
    { name: "missing", gates: [] },
    { name: "duplicate", gates: [gate, { ...secondGate, run_attempt: 1 }] },
  ])(
    "does not overturn a complete primary $name gate with passing Checks evidence",
    ({ gates }) => {
      const result = evaluate({
        [jobsPath]: { total_count: gates.length, jobs: gates },
        [checksPath]: checks,
        [gatePath]: gate,
      });
      expectReview(result, ["pending", "failure"], 0, []);
      expect(requestsFor(result, checksPath)).toHaveLength(0);
    },
  );

  it.each([
    { field: "run_id", value: 99 },
    { field: "run_attempt", value: 1 },
    { field: "head_sha", value: "d".repeat(40) },
  ])(
    "fails the pass with mismatched primary $field while retaining pending",
    ({ field, value }) => {
      const current = { ...run, run_attempt: 2 };
      const result = evaluate({
        ...listedRuns([current]),
        [`GET ${actions}/runs/10`]: current,
        [`GET ${actions}/runs/10/attempts/2/jobs`]: {
          total_count: 1,
          jobs: [{ ...secondGate, [field]: value }],
        },
      });
      expectReview(result, ["pending", "pending", "pending", "pending"], 1, [1_000, 2_000, 4_000]);
      expect(result.stderr).toContain("CI evidence recovery budget exhausted");
      expect(result.output).not.toContain("completed=true");
      expect(requestsFor(result, `GET ${actions}/runs/10/attempts/2/jobs`)).toHaveLength(4);
      expect(requestsFor(result, checksPath)).toHaveLength(0);
      expect(
        result.requests.some(
          (entry) => entry.method === "GET" && entry.path.startsWith(`${actions}/jobs/`),
        ),
      ).toBe(false);
    },
  );

  it.each([
    { field: "run_id", value: 99 },
    { field: "head_sha", value: "d".repeat(40) },
  ])(
    "does not raise the attempt floor from a foreign non-gate job's $field",
    ({ field, value }) => {
      const result = evaluate({
        [jobsPath]: {
          responses: [
            {
              total_count: 2,
              jobs: [{ ...secondGate, name: "build", [field]: value }, gate],
            },
            jobs,
          ],
        },
      });
      expectReview(result, ["pending", "pending", "success"], 0, [1_000]);
      expect(requestsFor(result, jobsPath)).toHaveLength(2);
      expect(requestsFor(result, `GET ${actions}/runs/10/attempts/2/jobs`)).toHaveLength(0);
    },
  );

  it.each(["primary", "fallback"])(
    "verifies a changed completed attempt after the %s read without waiting for the run list",
    (phase) => {
      const current = { ...run, run_attempt: 2 };
      const result = evaluate({
        [jobsPath]: phase === "primary" ? jobs : { httpError: 400 },
        [`GET ${actions}/runs/10`]: current,
        [`GET ${actions}/runs/10/attempts/2/jobs`]: { total_count: 1, jobs: [secondGate] },
      });
      expectReview(result, ["pending", "success"], 0, []);
      expect(requestsFor(result, runsPath)).toHaveLength(1);
      expect(requestsFor(result, jobsPath)).toHaveLength(1);
      expect(requestsFor(result, `GET ${actions}/runs/10/attempts/2/jobs`)).toHaveLength(1);
      expect(requestsFor(result, `GET ${actions}/runs/10`)).toHaveLength(2);
      expect(requestsFor(result, checksPath)).toHaveLength(0);
    },
  );

  it.each([
    { name: "an older exact attempt", retry: false, latest: { ...run, run_attempt: 2 } },
    {
      name: "an older refresh of an unfinished attempt",
      retry: false,
      latest: { ...run, run_attempt: 2, status: "in_progress" },
    },
    { name: "a stale attempt relist", retry: true, latest: { ...run, run_attempt: 2 } },
    { name: "a stale run relist", retry: true, latest: { ...run, id: 11, run_number: 21 } },
  ])(
    "rejects $name without a completion hint or forgetting newer evidence",
    ({ retry, latest }) => {
      const result = evaluate({
        [runsPath]: {
          responses: [
            { total_count: 1, workflow_runs: [latest] },
            { total_count: 1, workflow_runs: [retry ? run : latest] },
          ],
        },
        [`GET ${actions}/runs/${latest.id}`]: { responses: [retry ? latest : run, run] },
        [`GET ${actions}/runs/${latest.id}/attempts/${latest.run_attempt}/jobs`]: retry
          ? { httpError: 400 }
          : { total_count: 1, jobs: [secondGate] },
        [checksPath]: { total_count: 0, check_runs: [] },
      });
      expectReview(result, ["pending", "pending", "pending", "pending"], 1, [1_000, 2_000, 4_000]);
      expect(result.stderr).toContain("CI evidence recovery budget exhausted");
      expect(requestsFor(result, runsPath)).toHaveLength(4);
      expect(requestsFor(result, jobsPath)).toHaveLength(0);
      expect(result.output).not.toContain("completed=true");
    },
  );

  it.each([
    {
      name: "persistent outage",
      response: { httpError: 503 },
      recovers: false,
      repeats: 4,
      listingReads: 13,
      waits: [1_000, 1_000, 2_000, 4_000, 2_000, 1_000, 2_000, 4_000, 4_000, 1_000, 2_000, 4_000],
    },
    {
      name: "recovered outage",
      response: { httpError: 503 },
      recovers: true,
      repeats: 4,
      listingReads: 6,
      waits: [1_000, 1_000, 2_000, 4_000, 2_000],
    },
    {
      name: "invalid list",
      response: { workflow_runs: null },
      recovers: false,
      repeats: 4,
      listingReads: 4,
      waits: [1_000, 2_000, 4_000],
    },
    ...[
      { name: "null response", response: null },
      { name: "null candidate", response: { total_count: 1, workflow_runs: [null] } },
      {
        name: "invalid candidate identity",
        response: { total_count: 1, workflow_runs: [{ ...run, id: 0 }] },
      },
    ].flatMap(({ name, response }) =>
      [false, true].map((recovers) => ({
        name: `${name}, recovery=${recovers}`,
        response,
        recovers,
        repeats: 1,
        listingReads: recovers ? 3 : 4,
        waits: recovers ? [1_000, 2_000] : [1_000, 2_000, 4_000],
      })),
    ),
    {
      name: "overflowing list",
      response: { total_count: 101, workflow_runs: [run] },
      recovers: false,
      repeats: 4,
      listingReads: 4,
      waits: [1_000, 2_000, 4_000],
    },
  ])(
    "keeps known CI observations pending through a rediscovery $name",
    ({ response, recovers, repeats, listingReads, waits }) => {
      const current = { ...run, run_attempt: 2 };
      const result = evaluate({
        [runsPath]: {
          responses: [
            { total_count: 1, workflow_runs: [{ ...current, status: "queued" }] },
            ...Array.from({ length: repeats }, () => response),
            ...(recovers ? [{ total_count: 1, workflow_runs: [current] }] : []),
          ],
        },
        [`GET ${actions}/runs/10`]: {
          responses: [{ ...run, status: "in_progress" }, current],
        },
        [`GET ${actions}/runs/10/attempts/2/jobs`]: { total_count: 1, jobs: [secondGate] },
      });
      expectReview(
        result,
        recovers
          ? ["pending", "pending", "pending", "success"]
          : ["pending", "pending", "pending", "pending"],
        recovers ? 0 : 1,
        waits,
      );
      expect(requestsFor(result, runsPath)).toHaveLength(listingReads);
      expect(requestsFor(result, jobsPath)).toHaveLength(0);
      expect(requestsFor(result, `GET ${actions}/runs/10/attempts/2/jobs`)).toHaveLength(
        recovers ? 1 : 0,
      );
      if (recovers) {
        const verified = result.requests.findIndex(
          (entry) => entry.path === `${actions}/runs/10/attempts/2/jobs`,
        );
        const success = result.requests.findIndex(
          (entry) => entry.body?.context === "openclaw/ci-gate" && entry.body.state === "success",
        );
        expect(success).toBeGreaterThan(verified);
      } else {
        expect(result.stderr).toContain("CI evidence recovery budget exhausted");
      }
    },
  );

  it.each(
    ["primary", "fallback"].flatMap((phase) =>
      [
        { name: "outage", response: { httpError: 503 }, repeats: 4 },
        { name: "JSON null", response: null, repeats: 1 },
        { name: "invalid identity", response: { ...run, run_number: undefined }, repeats: 1 },
        { name: "invalid status", response: { ...run, status: "unknown" }, repeats: 1 },
        { name: "unrelated run", response: { ...run, id: 11 }, repeats: 1 },
      ].flatMap(({ name, response, repeats }) =>
        [true, false].map((recovers) => ({ phase, name, response, repeats, recovers })),
      ),
    ),
  )(
    "keeps the final $phase run-read $name non-red, recovery=$recovers",
    ({ phase, response, repeats, recovers }) => {
      const outage = Array.from({ length: recovers ? 1 : 4 }, () => [
        ...(phase === "fallback" ? [run] : []),
        ...Array.from({ length: repeats }, () => response),
      ]).flat();
      const result = evaluate({
        [jobsPath]: phase === "primary" ? jobs : { httpError: 400 },
        [checksPath]: checks,
        [gatePath]: gate,
        [`GET ${actions}/runs/10`]: { responses: [...outage, ...(recovers ? [run] : [])] },
      });
      expectReview(
        result,
        recovers ? ["pending", "pending", "success"] : ["pending", "pending", "pending", "pending"],
        recovers ? 0 : 1,
      );
      expect(requestsFor(result, runsPath)).toHaveLength(recovers ? 2 : 4);
      expect(requestsFor(result, checksPath)).toHaveLength(
        phase === "primary" ? 0 : recovers ? 2 : 4,
      );
      expect(result.waits).toHaveLength(repeats === 4 ? (recovers ? 4 : 15) : recovers ? 1 : 3);
      expect(result.waits.every((delay) => delay > 0 && delay <= 4_000)).toBe(true);
      if (!recovers) {
        expect(result.stderr).toContain("CI evidence recovery budget exhausted");
        expect(result.output).not.toContain("completed=true");
      }
    },
  );

  it.each(
    [
      { name: "JSON null", response: null },
      { name: "invalid identity", response: { ...run, run_attempt: 0 } },
      { name: "invalid status", response: { ...run, status: "unknown" } },
      { name: "unrelated run", response: { ...run, id: 11, run_attempt: 2 } },
    ].flatMap(({ name, response }) =>
      [false, true].map((recovers) => ({ name, response, recovers })),
    ),
  )(
    "preserves the retained attempt floor through $name, recovery=$recovers",
    ({ response, recovers }) => {
      const current = { ...run, run_attempt: 2 };
      const result = evaluate(
        {
          [jobsPath]: { total_count: 2, jobs: [secondGate, gate] },
          [`GET ${actions}/runs/10`]: { responses: [response, ...(recovers ? [current] : [])] },
          [`GET ${actions}/runs/10/attempts/2/jobs`]: { total_count: 1, jobs: [secondGate] },
        },
        "prepare",
      );
      expectReview(
        result,
        recovers
          ? ["pending", "pending", "pending", "success"]
          : ["pending", "pending", "pending", "pending"],
        recovers ? 0 : 1,
        recovers ? [1_000, 2_000] : [1_000, 2_000, 4_000],
      );
      expect(requestsFor(result, jobsPath)).toHaveLength(1);
      expect(requestsFor(result, `GET ${actions}/runs/10/attempts/2/jobs`)).toHaveLength(
        recovers ? 1 : 0,
      );
      if (recovers) {
        expect(result.output).toContain("completed=true");
        const verified = result.requests.findIndex(
          (entry) => entry.path === `${actions}/runs/10/attempts/2/jobs`,
        );
        const success = result.requests.findIndex(
          (entry) => entry.body?.context === "openclaw/ci-gate" && entry.body.state === "success",
        );
        expect(success).toBeGreaterThan(verified);
      } else {
        expect(result.stderr).toContain("CI evidence recovery budget exhausted");
        expect(
          result.output.split("\n").filter((line) => line.startsWith("ci_observations=")),
        ).toEqual([
          `ci_observations=${JSON.stringify({ head, runs: [{ id: run.id, run_number: run.run_number, run_attempt: 2, skipped: false }] })}`,
        ]);
        expect(result.output).not.toContain("completed=true");
      }
    },
  );

  it.each(
    ["Checks", "primary", "partial primary"].flatMap((source) =>
      [false, true].map((ready) => ({ source, ready })),
    ),
  )(
    "remembers newer native job attempts across recovery, source=$source, metadata settles=$ready",
    ({ source, ready }) => {
      const current = { ...run, run_attempt: 2 };
      const result = evaluate({
        [jobsPath]: {
          responses:
            source === "Checks"
              ? [{ httpError: 400 }, jobs]
              : source === "primary"
                ? [{ total_count: 2, jobs: [secondGate, gate] }, jobs]
                : [
                    { total_count: 3, jobs: [{ ...secondGate, name: "build" }, gate] },
                    { httpError: 400 },
                    jobs,
                  ],
        },
        [checksPath]:
          source === "Checks" ? { total_count: 2, check_runs: [check, secondCheck] } : checks,
        [gatePath]: gate,
        [secondGatePath]: { ...secondGate, status: "in_progress", conclusion: null },
        [`GET ${actions}/runs/10`]: { responses: [run, run, ready ? current : run] },
        [`GET ${actions}/runs/10/attempts/2/jobs`]: { total_count: 1, jobs: [secondGate] },
      });
      expectReview(result, ready ? "success" : "pending", ready ? 0 : 1);
      expect(result.combined).not.toContain("failure");
      expect(requestsFor(result, jobsPath)).toHaveLength(source === "partial primary" ? 2 : 1);
      if (source !== "Checks") {
        expect(requestsFor(result, checksPath)).toHaveLength(0);
      }
      if (ready) {
        const verified = result.requests.findIndex(
          (entry) => entry.path === `${actions}/runs/10/attempts/2/jobs`,
        );
        const success = result.requests.findIndex(
          (entry) => entry.body?.context === "openclaw/ci-gate" && entry.body.state === "success",
        );
        expect(verified).toBeGreaterThan(-1);
        expect(success).toBeGreaterThan(verified);
      } else {
        expect(result.combined).not.toContain("success");
      }
    },
  );

  it("hands failed preparation observations to enforcement without authorizing an older attempt", () => {
    const current = { ...run, run_attempt: 2 };
    const prepared = evaluate(
      {
        ...skippedRunRoutes,
        ...listedRuns([skippedRun, current]),
        [`GET ${actions}/runs/10`]: current,
        [`GET ${actions}/runs/10/attempts/2/jobs`]: { httpError: 400 },
        [checksPath]: checks,
        [gatePath]: gate,
      },
      "prepare",
    );
    expectReview(prepared, ["pending", "pending", "pending", "pending"], 1, [1_000, 2_000, 4_000]);
    expect(prepared.output).not.toContain("completed=true");
    const observations = prepared.output
      .split("\n")
      .filter((line) => line.startsWith("ci_observations="));
    expect(observations).toHaveLength(1);
    expect(prepared.environment).not.toContain("OPENCLAW_SECURITY_REVIEW_CI_OBSERVATIONS=");
    const serialized = observations[0]!.slice("ci_observations=".length);
    expect(JSON.parse(serialized)).toEqual({
      head,
      runs: [
        { id: skippedRun.id, run_number: skippedRun.run_number, run_attempt: 1, skipped: true },
        { id: run.id, run_number: run.run_number, run_attempt: 2, skipped: false },
      ],
    });

    const stale = evaluate({}, "enforce", undefined, undefined, serialized);
    expectReview(stale, ["pending", "pending", "pending", "pending"], 1, [1_000, 2_000, 4_000]);
    expect(requestsFor(stale, jobsPath)).toHaveLength(0);

    const recovered = evaluate(
      {
        [`GET ${actions}/runs/10`]: current,
        [`GET ${actions}/runs/10/attempts/2/jobs`]: { total_count: 1, jobs: [secondGate] },
      },
      "enforce",
      undefined,
      undefined,
      serialized,
    );
    expectReview(recovered, ["pending", "success"], 0, []);
    expect(requestsFor(recovered, jobsPath)).toHaveLength(0);
    expect(requestsFor(recovered, `GET ${actions}/runs/10/attempts/2/jobs`)).toHaveLength(1);
    expect(recovered.environment).not.toContain("OPENCLAW_SECURITY_REVIEW_CI_OBSERVATIONS=");
  });

  it.each([
    { name: "missing final preparation output", serialized: "unavailable" },
    { name: "invalid JSON", serialized: `{"head":"${head}","runs":[` },
    ...[
      {
        name: "a non-numeric attempt",
        entry: { id: 11, run_number: 21, run_attempt: "2", skipped: false },
      },
      {
        name: "a non-boolean skipped fact",
        entry: { id: 11, run_number: 21, run_attempt: 2, skipped: "false" },
      },
      {
        name: "a duplicate run ID",
        entry: { id: 10, run_number: 21, run_attempt: 2, skipped: false },
      },
      {
        name: "a duplicate run number",
        entry: { id: 11, run_number: 20, run_attempt: 2, skipped: false },
      },
      {
        name: "an extra workflow status",
        entry: { id: 11, run_number: 21, run_attempt: 2, skipped: false, status: "completed" },
      },
    ].map(({ name, entry }) => ({
      name,
      serialized: JSON.stringify({
        head,
        runs: [{ id: run.id, run_number: run.run_number, run_attempt: 2, skipped: false }, entry],
      }),
    })),
  ])("rejects the whole CI handoff with $name", ({ serialized }) => {
    const result = evaluate({}, "enforce", undefined, undefined, serialized);
    expectReview(result, ["pending", "pending", "pending", "pending"], 1, [1_000, 2_000, 4_000]);
    expect(result.stderr).toContain("Invalid CI observation handoff.");
    expect(requestsFor(result, runsPath)).toHaveLength(0);
  });

  it("ignores valid CI observations for a different review head", () => {
    const serialized = JSON.stringify({
      head: "d".repeat(40),
      runs: [{ id: run.id, run_number: run.run_number, run_attempt: 2, skipped: false }],
    });
    const result = evaluate({}, "enforce", undefined, undefined, serialized);
    expectReview(result, ["pending", "success"], 0, []);
    expect(requestsFor(result, jobsPath)).toHaveLength(1);
  });

  it.each([
    {
      name: "server errors at all page sizes",
      failure: { httpError: 502 },
      waits: [1_000, 2_000, 4_000],
      reads: 6,
    },
    { name: "fetch deadline", failure: { requestTimeout: "fetch" }, waits: [], reads: 1 },
    { name: "body deadline", failure: { requestTimeout: "body" }, waits: [], reads: 1 },
  ])("verifies the native gate after job enumeration hits $name", ({ failure, waits, reads }) => {
    const result = evaluate({
      [jobsPath]: failure,
      [checksPath]: checks,
      [gatePath]: gate,
    });
    expectReview(result, ["pending", "success"], 0, waits);
    expect(requestsFor(result, jobsPath)).toHaveLength(reads);
    expect(requestsFor(result, checksPath)).toHaveLength(1);
    expect(requestsFor(result, gatePath)).toHaveLength(1);
  });

  it.each(["success", "failure"])(
    "publishes fresh combined success after a partial rerun with %s outcome retains its gate",
    (conclusion) => {
      const current = { ...run, run_attempt: 3, conclusion };
      const prior = { ...current, run_attempt: 2 };
      const original = { ...current, run_attempt: 1 };
      const omitted = (attempt: number) => ({
        responses: [0, 1].map((page) => ({
          total_count: 101,
          jobs: Array.from({ length: page === 0 ? 100 : 1 }, (_, index) => ({
            ...gate,
            id: attempt * 1_000 + page * 100 + index,
            name: `other-${page * 100 + index}`,
            run_attempt: attempt,
            conclusion,
          })),
        })),
      });
      const result = evaluate({
        ...listedRuns([current]),
        [`GET ${actions}/runs/10`]: current,
        [`GET ${actions}/runs/10/attempts/3/jobs`]: omitted(3),
        [`GET ${actions}/runs/10/attempts/2`]: prior,
        [`GET ${actions}/runs/10/attempts/2/jobs`]: omitted(2),
        [`GET ${actions}/runs/10/attempts/1`]: original,
        [jobsPath]: { total_count: 1, jobs: [{ ...gate, id: 1051 }] },
      });
      expectReview(result, ["pending", "success"], 0, []);
      expect(requestsFor(result, jobsPath)).toHaveLength(1);
      for (const context of ["openclaw/dependency-review", "openclaw/security-sensitive-review"]) {
        expect(
          result.reviews.findLast((review) => review.body?.context === context)?.body?.state,
        ).toBe("success");
      }
    },
  );

  it.each([
    "approval-blocked-workflow",
    "approval-blocked-job",
    "jobless-latest-attempt",
    "jobless-prior-attempt",
    ...[
      "repeated-page",
      "changing-total",
      "excess-jobs",
      "missing-job-id",
      "negative-total",
      "invalid-json",
      "empty-json",
    ].flatMap((fault) => [2, 3].map((attempt) => `${fault}-${attempt}`)),
    ...["run_attempt", "run_id", "head_sha", "missing-run_id", "missing-head_sha"].flatMap(
      (field) => [1, 2, 3].map((attempt) => `mixed-${field}-${attempt}`),
    ),
    "wrong-attempt",
    "wrong-head",
    "unfinished-attempt",
    "missing-attempt",
    "wrong-check-url",
    "newer-failing-gate",
    "pending-security",
  ])("does not publish retained-gate success with %s", (fault) => {
    const current = {
      ...run,
      run_attempt: 3,
      conclusion: fault.startsWith("jobless-") ? "cancelled" : "success",
    };
    const prior = {
      ...current,
      run_attempt: fault === "wrong-attempt" ? 1 : 2,
      head_sha: fault === "wrong-head" ? "c".repeat(40) : head,
      status: fault === "unfinished-attempt" ? "in_progress" : "completed",
      conclusion: fault === "approval-blocked-workflow" ? "action_required" : current.conclusion,
    };
    const omitted = (attempt: number) => ({
      total_count: 1,
      jobs: [
        {
          ...gate,
          id: 80 + attempt,
          name: "other",
          run_attempt: attempt,
          conclusion: fault === "approval-blocked-job" ? "action_required" : "success",
        },
      ],
    });
    const inventory = (attempt: number) => {
      const complete = omitted(attempt);
      if (!fault.endsWith(`-${attempt}`)) {
        return complete;
      }
      const job = complete.jobs[0];
      if (fault.startsWith("mixed-")) {
        const selected = { ...gate, run_attempt: attempt };
        const field = fault.slice("mixed-".length, -2);
        const binding =
          field === "run_attempt"
            ? { run_attempt: attempt === 3 ? 2 : 3 }
            : field === "run_id"
              ? { run_id: 11 }
              : field === "head_sha"
                ? { head_sha: "c".repeat(40) }
                : field === "missing-run_id"
                  ? { run_id: undefined }
                  : { head_sha: undefined };
        return { total_count: 2, jobs: [selected, { ...job, ...binding }] };
      }
      if (fault.startsWith("invalid-json") || fault.startsWith("empty-json")) {
        return { rawBody: fault.startsWith("empty-json") ? "" : '{"jobs":[' };
      }
      if (fault.startsWith("repeated-page")) {
        const page = Array.from({ length: 100 }, (_, index) => ({ ...job, id: 100 + index }));
        return {
          responses: [
            { total_count: 200, jobs: page },
            { total_count: 200, jobs: page },
          ],
        };
      }
      if (fault.startsWith("changing-total")) {
        return {
          responses: Array.from({ length: 4 }, () => [
            { total_count: 2, jobs: [job] },
            { total_count: 1, jobs: [{ ...job, id: 99 }] },
          ]).flat(),
        };
      }
      if (fault.startsWith("excess-jobs")) {
        return { total_count: 1, jobs: [job, { ...job, id: 99 }] };
      }
      if (fault.startsWith("missing-job-id")) {
        return { total_count: 1, jobs: [{ ...job, id: undefined }] };
      }
      return { total_count: -1, jobs: [job] };
    };
    const routes = {
      ...listedRuns([current]),
      [`GET ${actions}/runs/10`]: current,
      [`GET ${actions}/runs/10/attempts/3/jobs`]:
        fault === "jobless-latest-attempt" ? { total_count: 0, jobs: [] } : inventory(3),
      [`GET ${actions}/runs/10/attempts/2`]:
        fault === "missing-attempt" ? { httpError: 404 } : prior,
      [`GET ${actions}/runs/10/attempts/2/jobs`]:
        fault === "newer-failing-gate"
          ? { total_count: 1, jobs: [{ ...secondGate, conclusion: "failure" }] }
          : fault === "jobless-prior-attempt"
            ? { total_count: 0, jobs: [] }
            : inventory(2),
      [`GET ${actions}/runs/10/attempts/1`]: { ...current, run_attempt: 1 },
      [jobsPath]:
        fault === "wrong-check-url"
          ? {
              total_count: 1,
              jobs: [
                {
                  ...gate,
                  check_run_url: "https://api.github.com/repos/openclaw/openclaw/check-runs/99",
                },
              ],
            }
          : fault.startsWith("mixed-") && fault.endsWith("-1")
            ? inventory(1)
            : jobs,
      ...(fault.startsWith("invalid-json") || fault.startsWith("empty-json")
        ? { [checksPath]: checks, [gatePath]: { ...gate, run_attempt: 3 } }
        : {}),
      ...(fault === "newer-failing-gate"
        ? {
            "GET /repos/openclaw/openclaw/check-runs/52": {
              ...secondCheck,
              conclusion: "failure",
            },
          }
        : {}),
      ...(fault === "pending-security" ? { [rolePath]: { role_name: "read" } } : {}),
    };
    const result = evaluate(routes);
    const inventoryFault = /-[23]$/.test(fault) || fault.startsWith("mixed-");
    const uncertain =
      [
        "approval-blocked-workflow",
        "wrong-attempt",
        "wrong-head",
        "unfinished-attempt",
        "missing-attempt",
        "wrong-check-url",
      ].includes(fault) || inventoryFault;
    expect(result.combined).not.toContain("success");
    expectReview(result, false, uncertain ? 1 : 0);
    expect(result.combined[0]).toBe("pending");
    if (inventoryFault) {
      expect(requestsFor(result, checksPath)).toHaveLength(0);
      const attempt = Number(fault.at(-1));
      const recovered = evaluate({
        ...routes,
        [`GET ${actions}/runs/10/attempts/${attempt}/jobs`]: fault.startsWith("mixed-")
          ? {
              total_count: 2,
              jobs: [
                { ...gate, run_attempt: attempt },
                { ...omitted(attempt).jobs[0], run_attempt: undefined },
              ],
            }
          : omitted(attempt),
      });
      expectReview(recovered, ["pending", "success"], 0, []);
    }
    if (fault === "pending-security") {
      expect(
        result.reviews.some(
          (review) =>
            review.body?.context === "openclaw/security-sensitive-review" &&
            review.body.state !== "success",
        ),
      ).toBe(true);
    }
  });

  it("accepts only the current native gate from a suite containing an older failed attempt", () => {
    const current = { ...run, run_attempt: 2 };
    const result = evaluate({
      ...listedRuns([current]),
      [`GET ${actions}/runs/10`]: current,
      [`GET ${actions}/runs/10/attempts/2/jobs`]: { httpError: 400 },
      [checksPath]: { total_count: 2, check_runs: [check, secondCheck] },
      [gatePath]: { ...gate, conclusion: "failure" },
      [secondGatePath]: secondGate,
    });
    expectReview(result, ["pending", "success"], 0, []);
    expect(requestsFor(result, gatePath)).toHaveLength(1);
    expect(requestsFor(result, secondGatePath)).toHaveLength(1);
  });

  it.each([
    "repeatedly changing completed attempts",
    "a missing current gate",
    "an unreadable historical job",
    "a Checks API outage",
  ])("exhausts CI evidence recovery without publishing failure for %s", (name) => {
    const current = { ...run, run_attempt: 2 };
    const changes = name === "repeatedly changing completed attempts";
    const unavailable = name === "a Checks API outage";
    const result = evaluate({
      ...listedRuns([changes ? run : current]),
      [`GET ${actions}/runs/10`]: changes
        ? {
            responses: [current, { ...run, run_attempt: 3 }, current],
          }
        : current,
      [jobsPath]: { httpError: 400 },
      [`GET ${actions}/runs/10/attempts/2/jobs`]: { httpError: 400 },
      [checksPath]: unavailable
        ? { httpError: 503 }
        : name === "a missing current gate"
          ? checks
          : { total_count: 2, check_runs: [check, secondCheck] },
      [gatePath]: name === "an unreadable historical job" ? { httpError: 403 } : gate,
      [secondGatePath]: secondGate,
    });
    expectReview(result, ["pending", "pending", "pending", "pending"], 1);
    expect(result.stderr).toContain("CI evidence recovery budget exhausted");
    expect(requestsFor(result, runsPath)).toHaveLength(4);
    if (changes) {
      expect(requestsFor(result, jobsPath)).toHaveLength(1);
      expect(requestsFor(result, checksPath)).toHaveLength(0);
    }
    expect(result.waits).toEqual(
      unavailable
        ? [
            1_000, 2_000, 4_000, 1_000, 1_000, 2_000, 4_000, 2_000, 1_000, 2_000, 4_000, 4_000,
            1_000, 2_000, 4_000,
          ]
        : [1_000, 2_000, 4_000],
    );
    expect(result.output).not.toContain("completed=true");
  });

  it("recovers a Checks outage by restarting the complete evaluation before success", () => {
    const result = evaluate({
      [jobsPath]: { httpError: 400 },
      [checksPath]: {
        responses: [...Array.from({ length: 4 }, () => ({ httpError: 503 })), checks],
      },
      [gatePath]: gate,
    });
    expectReview(result, ["pending", "pending", "success"], 0, [1_000, 2_000, 4_000, 1_000]);
    expect(requestsFor(result, runsPath)).toHaveLength(2);
    const restart = result.requests.findLastIndex((entry) => entry.method === "WAIT");
    expect(result.requests[restart + 1]).toMatchObject({ method: "GET", path: pullPath });
  });

  it.each([
    {
      name: "invalid primary list",
      primary: { jobs: null },
      list: { total_count: 0, check_runs: [] },
    },
    { name: "truncated check list", list: { ...checks, total_count: 2 } },
    { name: "repeated check identity", list: { total_count: 2, check_runs: [check, check] } },
    {
      name: "foreign suite",
      list: { ...checks, check_runs: [{ ...check, check_suite: { id: 500 } }] },
    },
    { name: "foreign head", job: { ...gate, head_sha: "b".repeat(40) } },
    { name: "foreign run", job: { ...gate, run_id: 11 } },
    { name: "different native job", job: { ...gate, name: "other job" } },
    { name: "unbound check", job: { ...gate, check_run_url: secondGate.check_run_url } },
    { name: "missing attempt", job: { ...gate, run_attempt: undefined } },
  ])(
    "never publishes success from unverified fallback evidence: $name",
    ({ primary, list, job }) => {
      const result = evaluate({
        [jobsPath]: primary ?? { httpError: 400 },
        [checksPath]: list ?? checks,
        [gatePath]: job ?? gate,
      });
      expectReview(result, ["pending", "pending", "pending", "pending"], 1, [1_000, 2_000, 4_000]);
      expect(result.stderr).toContain("CI evidence recovery budget exhausted");
    },
  );

  it.each([
    { name: "failed", gates: [{ ...gate, conclusion: "failure" }], checkRuns: [check] },
    {
      name: "duplicate",
      gates: [gate, { ...secondGate, run_attempt: 1 }],
      checkRuns: [check, secondCheck],
    },
  ])("still rejects a proven $name gate from fallback", ({ gates, checkRuns }) => {
    const result = evaluate({
      [jobsPath]: { httpError: 400 },
      [checksPath]: { total_count: checkRuns.length, check_runs: checkRuns },
      [gatePath]: gates[0],
      [secondGatePath]: gates[1],
    });
    expectReview(result, ["pending", "failure"], 0, []);
  });

  it.each(["primary", "fallback"])("preserves quota recovery from the %s read", (phase) => {
    const limited = { httpError: 429, headers: { "retry-after": "60" } };
    const result = evaluate({
      [jobsPath]: phase === "primary" ? { responses: [limited, jobs] } : { httpError: 400 },
      [checksPath]: phase === "fallback" ? { responses: [limited, checks] } : checks,
      [gatePath]: gate,
    });
    expectReview(result, ["pending", "pending", "success"]);
    expect(result.waits).toHaveLength(1);
    expect(result.waits[0]).toBeGreaterThanOrEqual(60_000);
    expect(result.waits[0]).toBeLessThan(77_000);
    expect(afterFirstWait(result)[0]).toMatchObject({ method: "GET", path: pullPath });
    expect(requestsFor(result, checksPath)).toHaveLength(phase === "primary" ? 0 : 2);
  });

  it("stops CI evidence recovery when the PR becomes obsolete", () => {
    const result = evaluate({
      [jobsPath]: { httpError: 400 },
      [checksPath]: { total_count: 0, check_runs: [] },
      [`GET ${pullPath}`]: settles(pr, { ...pr, head: { ...pr.head, sha: "d".repeat(40) } }, 1),
    });
    expectReview(result, ["pending"], 0, [1_000]);
    expect(result.stdout).toContain("Superseded");
    expect(afterFirstWait(result).every((entry) => entry.method === "GET")).toBe(true);
  });

  it.each([
    { name: "shared restart count", statusReplies: [{ httpError: 500 }, {}], deadline: undefined },
    { name: "shared deadline", statusReplies: [{}], deadline: Date.parse("2026-01-02T00:00:30Z") },
  ])("keeps exhausted CI evidence pending within the $name", ({ statusReplies, deadline }) => {
    const result = evaluate(
      {
        [statusPath]: { responses: statusReplies },
        [jobsPath]: { httpError: 400 },
        [checksPath]: { total_count: 0, check_runs: [] },
      },
      "enforce",
      deadline,
    );
    expectReview(
      result,
      deadline ? ["pending"] : ["pending", "pending", "pending", "pending"],
      1,
      deadline ? [] : [1_000, 2_000, 4_000],
    );
    expect(requestsFor(result, runsPath)).toHaveLength(deadline ? 1 : 3);
    expect(result.stderr).toContain("CI evidence recovery budget exhausted");
  });

  it.each([
    ...[
      { field: "status", value: "unknown" },
      { field: "run_number", value: undefined },
      { field: "run_attempt", value: undefined },
      { field: "run_attempt", value: 0 },
      { field: "id", value: undefined },
      { field: "id", value: 0 },
    ].flatMap(({ field, value }) => {
      const malformed = { ...run, [field]: value };
      return [
        {
          name: `listed ${field}=${value}`,
          routes: listedRuns([malformed]),
          pending: false,
          error: "",
        },
        {
          name: `live ${field}=${value}`,
          routes: { [`GET ${actions}/runs/10`]: malformed },
          pending: true,
          error: "",
        },
      ];
    }),
    ...[
      { field: "id", value: 13 },
      { field: "head_sha", value: "d".repeat(40) },
      { field: "run_attempt", value: 0 },
      { field: "status", value: "unknown" },
    ].map(({ field, value }) => ({
      name: `skipped ${field}`,
      pending: true,
      routes: {
        ...skippedRunRoutes,
        ...listedRuns([skippedRun, run]),
        [`GET ${actions}/runs/12`]: { ...skippedRun, [field]: value },
      },
      error: "",
    })),
    ...[0, undefined].map((id) => ({
      name: `newer invalid ID ${id}`,
      pending: false,
      routes: listedRuns([run, { ...run, id, status: "queued" }]),
      error: "invalid run identity",
    })),
  ])("rejects malformed CI identity: $name", ({ routes, pending, error }) => {
    const result = evaluate(routes);
    expectReview(
      result,
      pending ? ["pending", "pending", "pending", "pending"] : ["pending", "failure"],
      1,
      pending ? [1_000, 2_000, 4_000] : [],
    );
    if (error) {
      expect(result.stderr).toContain(error);
    }
  });

  it.each(["src/gateway/auth.ts", "pnpm-workspace.yaml"])(
    "keeps the combined gate closed when only %s requires approval",
    (filename) => {
      const result = evaluate({
        [rolePath]: { role_name: "write" },
        [`GET ${pullPath}`]: { ...pr, changed_files: 1 },
        [`GET ${pullPath}/files`]: [{ filename, status: "modified" }],
      });
      expectReview(result, "failure");
      expect(result.reviews.filter((entry) => entry.body?.state === "success")).toHaveLength(2);
    },
  );

  it("does not hide a guard error when the other guard awaits approval", () => {
    const result = evaluate({
      [rolePath]: { responses: [{ httpError: 403 }, { role_name: "write" }] },
    });
    expectReview(result, false, 1);
    expect(result.stderr).toContain("Fixture API failure");
    expect(
      result.reviews.findLast((entry) => entry.body?.context === "openclaw/dependency-review")?.body
        ?.state,
    ).toBe("failure");
    expect(
      result.requests.some((entry) =>
        entry.body?.body?.includes("/allow-security-sensitive-change"),
      ),
    ).toBe(true);
  });

  it("publishes both review notices and settles automatically after command approval", () => {
    const result = evaluate({ [rolePath]: { role_name: "write" } });
    expectReview(result, ["pending", "failure"]);
    const notices = result.requests.filter(
      (entry) => entry.method === "POST" && entry.path.endsWith("/comments"),
    );
    expect(notices).toHaveLength(2);
    expect(notices.map((entry) => entry.body?.body).join("\n")).toContain(
      "/allow-dependencies-change",
    );
    expect(notices.map((entry) => entry.body?.body).join("\n")).toContain(
      "/allow-security-sensitive-change",
    );
    expect(result.reviews.some(clearsApprovalGuard)).toBe(false);
    const approved = evaluate({
      [rolePath]: { role_name: "write" },
      "GET /repos/openclaw/openclaw/collaborators/reviewer/permission": { role_name: "admin" },
      "GET /repos/openclaw/openclaw/issues/7/comments": [
        ...notices.map((entry, index) => ({
          id: index + 1,
          body: entry.body?.body,
          user: { login: "github-actions[bot]", type: "Bot" },
          updated_at: "2026-01-01T00:00:00Z",
        })),
        {
          id: 3,
          user: { id: 2, login: "reviewer", type: "User" },
          body: "/allow-dependencies-change\n/allow-security-sensitive-change",
          created_at: "2026-01-01T00:01:00Z",
          updated_at: "2026-01-01T00:01:00Z",
          html_url: "https://github.com/openclaw/openclaw/pull/7#issuecomment-3",
        },
      ],
    });
    expectReview(approved, "success");
    expect(approved.reviews.filter((entry) => entry.body?.state === "success")).toHaveLength(3);
  });

  it("rechecks author authority after CI reads before publishing success", () => {
    const result = evaluate({
      [rolePath]: {
        responses: [
          { role_name: "admin" },
          { role_name: "admin" },
          { role_name: "admin" },
          { role_name: "read" },
        ],
      },
    });
    expectReview(result, "failure");
    expect(
      ["openclaw/dependency-review", "openclaw/security-sensitive-review"]
        .map(
          (context) =>
            result.reviews.findLast((entry) => entry.body?.context === context)?.body?.state,
        )
        .toSorted((left, right) => String(left).localeCompare(String(right))),
    ).toEqual(["pending", "success"]);
    expect(result.stdout).toContain("approval changed");
  });

  it.each([
    {
      name: "head",
      changedPr: { ...pr, head: { ...pr.head, sha: "d".repeat(40) } },
      changedFields: [],
    },
    ...lifecycleChanges.map(({ name, changedPr }) => ({ name, changedPr, changedFields: [] })),
    {
      name: "missing head",
      changedPr: { ...pr, head: { ...pr.head, sha: undefined } },
      changedFields: ["head.sha"],
    },
    {
      name: "author and edit permission",
      changedPr: {
        ...pr,
        user: { id: 2, login: "changed-author", type: "Bot" },
        maintainer_can_modify: false,
      },
      changedFields: ["user.id", "user.login", "user.type", "maintainer_can_modify"],
    },
  ])("does not publish combined success after a changed $name", ({ changedPr, changedFields }) => {
    const result = evaluate({
      [`GET ${pullPath}`]: changedAfter(5, changedPr),
    });
    const obsolete = changedFields.length === 0;
    expect(result.status).toBe(obsolete ? 0 : 1);
    expect(result.combined).not.toContain("success");
    if (obsolete) {
      expect(result.stdout).toContain("skipping");
      expect(result.stderr).toBe("");
      expect(result.requests.at(-1)).toMatchObject({ method: "GET", path: pullPath });
      expect(
        result.requests
          .filter((entry) => entry.method === "POST" && entry.path.includes("/statuses/"))
          .every((entry) => entry.path.endsWith(head)),
      ).toBe(true);
    } else {
      expect(result.stderr.trim()).toBe(
        `The pull request changed during security review (changed fields: ${changedFields.join(", ")}); the next automatic event will evaluate it.`,
      );
    }
  });

  it("requires both security approvals for an old contributor PR", () => {
    const result = evaluate({
      [rolePath]: { role_name: "read" },
    });
    expectReview(result, ["pending", "failure"]);
    for (const context of ["openclaw/dependency-review", "openclaw/security-sensitive-review"]) {
      expect(result.reviews.findLast((entry) => entry.body?.context === context)?.body?.state).toBe(
        "pending",
      );
    }
    const notices = result.requests
      .filter((entry) => entry.path === "/repos/openclaw/openclaw/issues/7/comments")
      .map((entry) => entry.body?.body)
      .join("\n");
    expect(notices).toContain("/allow-dependencies-change");
    expect(notices).toContain("/allow-security-sensitive-change");
  });

  const floorFile = "src/state/openclaw-agent-schema.sql";
  const checkFile = "scripts/check-schema-reader-floor.mts";
  const commentsPath = "GET /repos/openclaw/openclaw/issues/7/comments";
  const floorJob = {
    ...gate,
    id: 61,
    name: "schema-reader-floor",
    check_run_url: "https://api.github.com/repos/openclaw/openclaw/check-runs/61",
    conclusion: "failure",
    html_url: "https://github.com/openclaw/openclaw/actions/runs/10/job/61",
    steps: [{ name: "Check reader floors", conclusion: "failure" }],
  };
  const passedJob = {
    ...floorJob,
    conclusion: "success",
    steps: [{ name: "Check reader floors", conclusion: "success" }],
  };
  const floorNotice = {
    id: 70,
    user: { login: "github-actions[bot]", type: "Bot" },
    body: `<!-- openclaw:schema-floor-guard -->\n<!-- openclaw:approval-request ${JSON.stringify({ head, base: "main", requestedAt: "2026-01-01T10:00:00Z" })} -->`,
    updated_at: "2026-01-01T10:00:00Z",
  };
  const floorApproval = {
    id: 71,
    user: { id: 9, login: "reviewer", type: "User" },
    body: "/allow-schema-floor-change",
    created_at: "2026-01-01T11:00:00Z",
    updated_at: "2026-01-01T11:00:00Z",
    html_url: "https://github.com/openclaw/openclaw/pull/7#issuecomment-71",
  };
  const person = (id: number | null, email = `${id}@example.com`) => ({
    email,
    user: id === null ? null : { databaseId: id },
  });
  function commitPeople(authors = [person(1)], committer = person(1), totalCount = 1) {
    return {
      data: {
        repository: {
          pullRequest: {
            headRefOid: head,
            commits: {
              totalCount,
              pageInfo: { hasNextPage: false },
              nodes: [
                {
                  commit: {
                    abbreviatedOid: "aaaaaaa",
                    authors: { totalCount: authors.length, nodes: authors },
                    committer,
                  },
                },
              ],
            },
          },
        },
      },
    };
  }
  function floorReview({
    filenames = [floorFile],
    patch = undefined as string | undefined,
    job = floorJob as object | null,
    ci = {},
    gateJob = gate as object,
    comments = [] as object[],
    people = commitPeople() as object,
    routes = {},
  } = {}) {
    const currentRun = { ...run, conclusion: "success", ...ci };
    const result = evaluate({
      [`GET ${pullPath}`]: { ...pr, changed_files: filenames.length, commits: 1 },
      [`GET ${pullPath}/files`]: filenames.map((filename) => ({
        filename,
        status: "modified",
        patch,
      })),
      [runsPath]: { total_count: 1, workflow_runs: [currentRun] },
      [`GET ${actions}/runs/10`]: currentRun,
      [jobsPath]: { total_count: job ? 2 : 1, jobs: [gateJob, ...(job ? [job] : [])] },
      "GET /repos/openclaw/openclaw/collaborators/reviewer/permission": { role_name: "maintain" },
      [commentsPath]: comments,
      "POST /graphql": people,
      ...routes,
    });
    const statuses = result.requests.filter(
      (entry) => entry.body?.context === "openclaw/schema-floor-review",
    );
    const notice = result.requests.findLast((entry) =>
      entry.body?.body?.includes("openclaw:schema-floor-guard"),
    )?.body?.body;
    return { result, floor: statuses.at(-1)?.body?.state, notice };
  }
  function expectFloor(
    options: Parameters<typeof floorReview>[0],
    floor: string,
    combined: string,
    status = 0,
  ) {
    const review = floorReview(options);
    expectReview(review.result, combined, status);
    expect(review.floor).toBe(floor);
    return review;
  }

  it("clears a PR without watched files before it reads CI", () => {
    const { result, notice } = expectFloor(
      { filenames: ["docs/index.md"], ci: { status: "in_progress", conclusion: null } },
      "success",
      "pending",
    );
    expect(notice).toBeUndefined();
    const cleared = result.requests.findIndex(
      (entry) =>
        entry.body?.context === "openclaw/schema-floor-review" && entry.body.state === "success",
    );
    expect(result.requests.slice(0, cleared).some((entry) => entry.path.startsWith(actions))).toBe(
      false,
    );
  });

  it.each([
    { name: "passed", latest: passedJob, previous: floorJob, floor: "success" },
    { name: "failed", latest: floorJob, previous: passedJob, floor: "pending" },
  ])(
    "keeps the current $name floor result when retaining a prior CI gate",
    ({ latest, previous, floor }) => {
      expectFloor(
        {
          ci: { run_attempt: 2 },
          routes: {
            [jobsPath]: { total_count: 2, jobs: [gate, previous] },
            [`GET ${actions}/runs/10/attempts/2/jobs`]: {
              total_count: 1,
              jobs: [{ ...latest, run_attempt: 2 }],
            },
            [`GET ${actions}/runs/10/attempts/1`]: { ...run, conclusion: "success" },
          },
        },
        floor,
        floor === "success" ? "success" : "failure",
      );
    },
  );

  it.each(
    [
      { gateAttempt: 1, floorAttempt: 1 },
      { gateAttempt: 1, floorAttempt: 2 },
      { gateAttempt: 2, floorAttempt: 1 },
      { gateAttempt: 3, floorAttempt: 1 },
      { gateAttempt: 2, floorAttempt: 1, skipped: true, latest: "cancelled" },
      { gateAttempt: 2, floorAttempt: 1, skipped: true, latest: "failure" },
      {
        gateAttempt: 2,
        floorAttempt: 1,
        skipped: true,
        original: "cancelled",
        expected: "failure",
      },
      {
        gateAttempt: 2,
        floorAttempt: 1,
        skipped: true,
        original: "timed_out",
        expected: "failure",
      },
    ].map((item) =>
      Object.assign(
        {
          skipped: false,
          latest: "success",
          original: "success",
          expected: "success",
        },
        item,
      ),
    ),
  )(
    "retains gate $gateAttempt and schema $floorAttempt: skipped=$skipped, latest=$latest, original=$original",
    ({ gateAttempt, floorAttempt, skipped, latest, original, expected }) => {
      const routes: Record<string, unknown> = {};
      const schemaJob = skipped ? { ...floorJob, conclusion: "skipped", steps: [] } : passedJob;
      const comments = skipped ? [floorNotice, floorApproval] : [];
      for (const attempt of [1, 2, 3]) {
        const selected = [
          { ...gate, id: 1051, run_attempt: attempt },
          { ...schemaJob, id: 1061, run_attempt: attempt },
        ].filter((job) =>
          job.name === gate.name ? attempt === gateAttempt : attempt === floorAttempt,
        );
        selected.push({
          ...gate,
          id: 100 + attempt,
          name: "seal_release_child_evidence",
          run_attempt: attempt,
          conclusion: attempt === 3 ? latest : original,
        });
        routes[`GET ${actions}/runs/10/attempts/${attempt}/jobs`] = {
          total_count: selected.length,
          jobs: selected,
        };
        routes[`GET ${actions}/runs/10/attempts/${attempt}`] = {
          ...run,
          conclusion: attempt === 3 ? latest : original,
          run_attempt: attempt,
        };
      }
      const floorCheck = {
        ...check,
        id: 61,
        name: schemaJob.name,
        url: schemaJob.check_run_url,
        conclusion: schemaJob.conclusion,
      };
      routes["GET /repos/openclaw/openclaw/check-runs/61"] = floorCheck;
      expectFloor(
        { ci: { run_attempt: 3, conclusion: latest }, routes, comments },
        expected,
        expected,
      );
      for (const invalid of [
        { head_sha: "c".repeat(40) },
        { check_suite: { id: 999 } },
        { id: 999 },
        { url: gate.check_run_url },
        { status: "in_progress", conclusion: null },
        { httpError: 404 },
      ]) {
        const checkPath = "GET /repos/openclaw/openclaw/check-runs/61";
        const result = floorReview({
          ci: { run_attempt: 3, conclusion: latest },
          comments,
          routes: { ...routes, [checkPath]: { ...floorCheck, ...invalid } },
        });
        expect(result.result.combined).not.toContain("success");
      }
      expectFloor(
        { ci: { run_attempt: 3, conclusion: latest }, routes, comments },
        expected,
        expected,
      );
    },
  );

  it.each([
    { name: "passed", job: passedJob, floor: "success" },
    {
      name: "passed without the check step",
      job: { ...passedJob, steps: [{ name: "Checkout", conclusion: "success" }] },
      floor: "failure",
    },
    { name: "failed", job: floorJob, floor: "pending" },
    {
      name: "passed with a failed step",
      job: { ...floorJob, conclusion: "success" },
      floor: "pending",
    },
    {
      name: "failed during setup",
      job: { ...floorJob, steps: [{ name: "Checkout", conclusion: "failure" }] },
      floor: "failure",
    },
    { name: "missing", job: null, floor: "pending" },
    { name: "skipped", job: { ...floorJob, conclusion: "skipped" }, floor: "pending" },
    { name: "cancelled", job: { ...floorJob, conclusion: "cancelled" }, floor: "failure" },
    { name: "timed out", job: { ...floorJob, conclusion: "timed_out" }, floor: "failure" },
    {
      name: "missing from cancelled CI",
      job: null,
      ci: { conclusion: "cancelled" },
      floor: "failure",
    },
  ])("decides a watched change when the floor job $name", ({ name, floor, ...options }) => {
    const { notice } = expectFloor(options, floor, floor === "success" ? "success" : "failure");
    if (floor === "pending") {
      expect(notice).toContain("/allow-schema-floor-change");
      expect(notice).toContain("make the change additive");
      expect(notice).toContain("can no longer go back to an older release");
      expect(notice?.includes(floorJob.html_url)).toBe(name !== "missing");
    } else {
      expect(notice).toBeUndefined();
    }
  });

  it("does not let approval replace a cancelled or running floor job", () => {
    const comments = [floorNotice, floorApproval];
    expectFloor({ comments, job: { ...floorJob, conclusion: "cancelled" } }, "failure", "failure");
    expectFloor(
      { comments, ci: { status: "in_progress", conclusion: null } },
      "pending",
      "pending",
    );
  });

  it("clears an edit of the check or a file it reads when its job passed", () => {
    const filenames = [checkFile, "src/infra/database-engine/port.worker.ts"];
    const { notice } = expectFloor({ filenames, job: passedJob }, "success", "success");
    expect(notice).toBeUndefined();
  });

  it.each([
    { file: ".github/workflows/ci.yml", patch: undefined },
    {
      file: "package.json",
      patch: '+    "other": "1",\n     "check:schema-reader-floor": "x"',
    },
  ])("does not review a $file edit next to the check", ({ file, patch }) => {
    const manifest = {
      type: "file",
      encoding: "base64",
      content: Buffer.from('{"name":"openclaw"}').toString("base64"),
    };
    const { notice } = expectFloor(
      {
        filenames: [file],
        job: null,
        patch,
        routes: {
          [`GET /repos/openclaw/openclaw/compare/${pr.base.sha}...${head}`]: {
            base_commit: { sha: pr.base.sha },
            merge_base_commit: { sha: pr.base.sha },
          },
          [`GET /repos/openclaw/openclaw/dependency-graph/compare/${pr.base.sha}...${head}`]: [],
          [`GET /repos/openclaw/openclaw/contents/package.json?ref=${pr.base.sha}`]: manifest,
          [`GET /repos/openclaw/openclaw/contents/package.json?ref=${head}`]: manifest,
        },
      },
      "success",
      "success",
    );
    expect(notice).toBeUndefined();
  });

  it("passes after another maintainer approves, without hiding other CI failures", () => {
    const comments = [floorNotice, floorApproval];
    const { notice } = expectFloor({ comments }, "success", "success");
    expect(notice).toContain("Approved by @reviewer");
    expectFloor({ comments, gateJob: { ...gate, conclusion: "failure" } }, "success", "failure");
  });

  it.each([
    { name: "the PR author, an admin", comment: { user: pr.user } },
    { name: "a co-author of a bot PR", people: commitPeople([person(1), person(9)]) },
    { name: "a committer", people: commitPeople([person(1)], person(9)) },
    { name: "a write-only user", role: "write" },
    { name: "a bot", comment: { user: { ...floorApproval.user, type: "Bot" } } },
    { name: "an edited comment", comment: { updated_at: "2026-01-01T11:05:00Z" } },
    {
      name: "a comment older than the notice",
      comment: { created_at: "2026-01-01T09:00:00Z", updated_at: "2026-01-01T09:00:00Z" },
    },
    {
      name: "a comment for an earlier push",
      notice: { body: floorNotice.body.replace(head, "c".repeat(40)) },
    },
    {
      name: "an unlinked commit identity",
      people: commitPeople([person(null)]),
      blocked: "cannot link",
    },
    {
      name: "an incomplete commit list",
      people: commitPeople(undefined, undefined, 2),
      blocked: "did not return every commit",
    },
  ])("refuses approval by $name", ({ comment, notice, people, role = "maintain", blocked }) => {
    const review = expectFloor(
      {
        people,
        comments: [
          { ...floorNotice, ...notice },
          { ...floorApproval, ...comment },
        ],
        routes: {
          "GET /repos/openclaw/openclaw/collaborators/reviewer/permission": { role_name: role },
        },
      },
      "pending",
      "failure",
    );
    if (blocked) {
      expect(review.notice).toContain(blocked);
    } else {
      expect(review.notice).not.toContain("Nobody can approve yet");
    }
  });

  it("ignores web-flow and GitHub App identities in commits", () => {
    expectFloor(
      {
        comments: [floorNotice, floorApproval],
        people: commitPeople(
          [person(1), person(null, "5+helper[bot]@users.noreply.github.com")],
          person(null, "noreply@github.com"),
        ),
      },
      "success",
      "success",
    );
  });

  it("withdraws approval when the approver loses the role before publication", () => {
    expectFloor(
      {
        comments: [floorNotice, floorApproval],
        routes: {
          "GET /repos/openclaw/openclaw/collaborators/reviewer/permission": {
            responses: [{ role_name: "maintain" }, { role_name: "write" }],
          },
        },
      },
      "pending",
      "failure",
    );
  });

  it("fails closed when commit authors stay unavailable", () => {
    const { result } = floorReview({
      comments: [floorNotice, floorApproval],
      people: { httpError: 502 },
    });
    expectReview(result, false, 1, [1_000, 2_000, 4_000]);
    expect(result.combined.at(-1)).toBe("failure");
  });
});

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
  runBarnacleAutoResponse,
  managedLabelSpecs,
} from "../../scripts/github/barnacle-auto-response.mjs";
import { securityReviewContracts } from "../../scripts/github/guard-review.mjs";
import { quotaReadiness } from "../../scripts/github/maintainer-handoff.mjs";
import {
  reportContributorCapacity,
  readContributorCapacity,
} from "../../scripts/github/pr-capacity.mjs";

const NOW = Date.parse("2026-12-30T12:00:00Z");
const HEAD = "a".repeat(39) + "1";
const repo = { owner: "openclaw", repo: "openclaw" };
const author = { id: 123, login: "contributor", type: "User" };
const sweeper = { id: 274271284, type: "Bot" };
const barnacle = { id: 257215752, type: "Bot" };
const READY = "status: 👀 ready for maintainer look";
const PROOF = "proof: sufficient";
const MAIN_CHECKS = [
  { context: "openclaw/ci-gate", integration_id: 15368 },
  { context: "openclaw/schema-floor-review", integration_id: 15368 },
];
const at = (number) => new Date(Date.parse("2026-12-01T00:00:00Z") + number * 1000).toISOString();

function entry(number, ready = false) {
  const sha = number.toString(16).padStart(40, "a");
  const reviewed = "2026-12-20T00:00:00Z";
  const snapshot = {
    pr: {
      number,
      node_id: `pr-${number}`,
      title: "fix: retain a useful contribution",
      body: "Fixes #1",
      state: "open",
      merged: false,
      locked: false,
      draft: false,
      mergeable: true,
      merge_commit_sha: number.toString(16).padStart(40, "e"),
      user: author,
      author_association: "CONTRIBUTOR",
      assignees: [],
      base: { ref: "main", sha: "d".repeat(40), repo: { id: 1, default_branch: "main" } },
      head: {
        sha,
        ref: `feature-${number}`,
        repo: { id: 55, owner: { login: "contributor" } },
      },
      created_at: at(number),
      updated_at: at(number),
      labels: [],
      pull_request: {},
    },
    timeline: [],
    issueEvents: [],
    baseChangedAt: 0,
    mergeResults: { sha: number.toString(16).padStart(40, "e"), runs: [], statuses: [] },
    comments: [],
    reviewComments: [],
    reviews: [],
    edits: [],
    bodyEditedAt: null,
    deletedComments: [],
    lastCommentDeletedAt: 0,
    requiresConversationResolution: false,
    reviewThreadsResolved: true,
    reviewThreadCount: 0,
    reviewThreads: [],
    changeRequestedAt: 0,
    runs: [],
    workflowRuns: [],
    requiredCheckJobs: new Map(),
    statuses: [],
    checkRollup: "SUCCESS",
    requiredChecks: structuredClone(MAIN_CHECKS),
  };
  if (ready) {
    snapshot.pr.labels = [READY, PROOF].map((name) => ({ name }));
    snapshot.timeline = [READY, PROOF].map((name, index) => ({
      id: number * 10 + index,
      event: "labeled",
      label: { name },
      actor: { ...sweeper },
      created_at: reviewed,
    }));
    snapshot.comments.push({
      id: number * 100,
      node_id: `review-${number}`,
      user: { ...sweeper },
      performed_via_github_app: { id: 3306130 },
      created_at: reviewed,
      updated_at: reviewed,
      body: [
        `<!-- clawsweeper-verdict:pass item=${number} sha=${sha} confidence=high updated_at=${reviewed} reviewed_at=${reviewed} lease_owner=fixture lease_comment_id=77 source_revision=${"b".repeat(64)} -->`,
        `<!-- clawsweeper-review-state:ready item=${number} sha=${sha} v=1 -->`,
        `<!-- clawsweeper-review-version item=${number} reviewed_at=${reviewed} sha=${sha} source_revision=${"b".repeat(64)} lease_owner=fixture lease_comment_id=77 v=1 -->`,
        `<!-- clawsweeper-review item=${number} -->`,
      ].join("\n"),
    });
    snapshot.statuses.push({
      id: number * 500,
      context: "openclaw/ci-gate",
      state: "success",
      description: `PR #${number}: CI and security review passed`,
      creator: { id: 41898282 },
      created_at: reviewed,
    });
    snapshot.statuses[0].target_url = "https://github.com/openclaw/openclaw/actions/runs/9000";
    for (const [index, contract] of [
      securityReviewContracts.dependency,
      securityReviewContracts.sensitive,
      securityReviewContracts.schemaFloor,
    ].entries()) {
      snapshot.statuses.push({
        id: number * 500 + index + 1,
        context: contract.context,
        state: "success",
        description: `PR #${number}: ${contract.success.clear.description}`,
        creator: { id: 41898282, login: "github-actions[bot]", type: "Bot" },
        created_at: reviewed,
        updated_at: reviewed,
        target_url: snapshot.statuses[0].target_url,
      });
    }
    snapshot.runs.push({
      id: number,
      url: `https://api.github.com/repos/openclaw/openclaw/check-runs/${number}`,
      check_suite: { id: number },
      name: "openclaw/ci-gate",
      head_sha: sha,
      app: { slug: "github-actions", id: 15368 },
      started_at: reviewed,
      completed_at: reviewed,
      status: "completed",
      conclusion: "success",
    });
  }
  if (ready) {
    snapshot.requiredCheckJobs.set(`${number}:1`, [
      {
        id: number,
        check_run_url: `https://api.github.com/repos/openclaw/openclaw/check-runs/${number}`,
        name: "openclaw/ci-gate",
        run_id: number,
        run_attempt: 1,
        head_sha: sha,
        status: "completed",
        conclusion: "success",
      },
    ]);
    snapshot.workflowRuns.push({
      id: number,
      run_number: number,
      workflow_id: 1,
      check_suite_id: number,
      head_sha: sha,
      head_branch: snapshot.pr.head.ref,
      head_repository: { id: 55 },
      event: "pull_request",
      path: ".github/workflows/ci.yml",
      created_at: reviewed,
      updated_at: reviewed,
      status: "completed",
      conclusion: "success",
      run_attempt: 1,
      pull_requests: [
        {
          number,
          head: structuredClone(snapshot.pr.head),
          base: structuredClone(snapshot.pr.base),
        },
      ],
    });
  }
  return snapshot;
}

function workflowCheck(snapshot, { suite = 900, name = "extra", merge = false } = {}) {
  const run = {
    ...structuredClone(snapshot.workflowRuns[0]),
    id: suite,
    run_number: suite,
    workflow_id: name === "openclaw/ci-gate" ? 1 : 2,
    check_suite_id: suite,
    head_sha: merge ? snapshot.pr.merge_commit_sha : snapshot.pr.head.sha,
    path: name === "openclaw/ci-gate" ? ".github/workflows/ci.yml" : ".github/workflows/extra.yml",
  };
  snapshot.workflowRuns.push(run);
  return {
    ...structuredClone(snapshot.runs[0]),
    id: suite,
    url: `https://api.github.com/repos/openclaw/openclaw/check-runs/${suite}`,
    name,
    head_sha: run.head_sha,
    check_suite: { id: suite },
    started_at: run.created_at,
    pull_requests: structuredClone(run.pull_requests),
  };
}

function harness(entries, number = entries.at(-1).pr.number, action = "opened") {
  const state = new Map(entries.map((snapshot) => [snapshot.pr.number, structuredClone(snapshot)]));
  const payload = { action, pull_request: structuredClone(state.get(number).pr) };
  const context = { repo, payload };
  const writes = [];
  const messages = [];
  const data = (value) => ({ data: structuredClone(value) });
  const pick = (params) => state.get(params.pull_number ?? params.issue_number ?? number);
  const pages = (select) => async (params) =>
    data(select(pick(params)).slice(((params.page ?? 1) - 1) * 100, (params.page ?? 1) * 100));
  const github = {
    request: async (route, params) => {
      assert.equal(route, "GET /repos/{owner}/{repo}/rules/branches/{branch}");
      assert.ok(params.branch);
      return data([
        {
          type: "required_status_checks",
          parameters: {
            strict_required_status_checks_policy: false,
            required_status_checks: structuredClone(
              params.branch === "main" ? MAIN_CHECKS : MAIN_CHECKS.slice(0, 1),
            ),
          },
        },
      ]);
    },
    rest: {
      issues: {
        get: async (params) => data(pick(params).pr),
        listComments: pages((item) => item.comments),
        listEventsForTimeline: pages((item) => item.timeline),
        listEvents: pages((item) => item.issueEvents),
        getComment: async ({ comment_id }) =>
          data(
            [...state.values()]
              .flatMap((item) => item.comments)
              .find((comment) => comment.id === comment_id),
          ),
        createComment: async (params) => {
          writes.push({ method: "comment", ...params });
          const comment = {
            ...params,
            id: 100000 + writes.length,
            node_id: `comment-${writes.length}`,
            user: barnacle,
            performed_via_github_app: { id: 2729701 },
            created_at: new Date(NOW).toISOString(),
            updated_at: new Date(NOW).toISOString(),
          };
          pick(params).comments.push(comment);
          h.onComment?.(params);
          return data(comment);
        },
        update: async (params) => {
          writes.push({ method: "close", ...params });
          Object.assign(pick(params).pr, params, { closed_by: barnacle });
          return data(pick(params).pr);
        },
        addLabels: async (params) => {
          writes.push({ method: "label", ...params });
          pick(params).pr.labels.push(...params.labels.map((name) => ({ name })));
          return data(pick(params).pr.labels);
        },
        removeLabel: async (params) => {
          writes.push({ method: "unlabel", ...params });
          pick(params).pr.labels = pick(params).pr.labels.filter(
            (label) => label.name !== params.name,
          );
          return data({});
        },
        getLabel: async ({ name }) =>
          data(managedLabelSpecs[name] ?? { color: "D93F0B", description: "" }),
        createLabel: async () => data({}),
        updateLabel: async () => data({}),
      },
      pulls: {
        list: async ({ head, state: requestedState = "open" }) =>
          data(
            [...state.values()]
              .map((item) => item.pr)
              .filter(
                (pr) =>
                  `${pr.head.repo.owner.login}:${pr.head.ref}` === head &&
                  (requestedState === "all" || pr.state === requestedState),
              ),
          ),
        get: async (params) => data(pick(params).pr),
        listReviewComments: pages((item) => item.reviewComments),
        listFiles: async () => data([]),
      },
      checks: {
        listForSuite: async ({ check_suite_id, check_name }) => {
          const check_runs = [...state.values()]
            .flatMap((item) => item.runs)
            .filter(
              (check) => check.name === check_name && check.check_suite?.id === check_suite_id,
            );
          return data({ check_runs, total_count: check_runs.length });
        },
        listForRef: async ({ ref, page = 1 }) => {
          const checks = [...state.values()].flatMap((item) =>
            item.pr.head.sha === ref
              ? item.runs
              : item.mergeResults.sha === ref
                ? item.mergeResults.runs
                : [],
          );
          return data({
            check_runs: checks.slice((page - 1) * 100, page * 100),
            total_count: checks.length,
          });
        },
      },
      actions: {
        listJobsForWorkflowRunAttempt: async ({
          run_id,
          attempt_number,
          page = 1,
          per_page = 100,
        }) => {
          const run = [...state.values()]
            .flatMap((item) => item.workflowRuns)
            .find((item) => item.id === run_id);
          const checks = [...state.values()]
            .flatMap((item) => item.runs.concat(item.mergeResults.runs))
            .filter(
              (check) =>
                check.check_suite?.id === run.check_suite_id && check.head_sha === run.head_sha,
            );
          const jobs = checks.map((check) => ({
            id: check.id,
            check_run_url: check.url,
            name: check.name,
            run_id,
            run_attempt: attempt_number,
            head_sha: run.head_sha,
            status: check.status,
            conclusion: check.conclusion,
          }));
          return data({
            jobs: [
              ...jobs,
              {
                id: run_id * 1000,
                name: "unrelated",
                run_id,
                run_attempt: attempt_number,
                head_sha: run.head_sha,
                started_at: run.created_at,
                status: "completed",
                conclusion: "success",
                steps: [{ status: "completed", conclusion: "success", started_at: run.created_at }],
              },
            ].slice((page - 1) * per_page, page * per_page),
            total_count: jobs.length + 1,
          });
        },
        getWorkflowRunAttempt: async ({ run_id, attempt_number }) =>
          data({
            ...[...state.values()]
              .flatMap((item) => item.workflowRuns)
              .find((item) => item.id === run_id),
            run_attempt: attempt_number,
          }),
        listWorkflowRunsForRepo: async ({ head_sha }) => {
          const runs = [...state.values()]
            .flatMap((item) => item.workflowRuns)
            .filter((run) => run.head_sha === head_sha);
          return data({ workflow_runs: runs, total_count: runs.length });
        },
      },
      repos: {
        getCommit: async ({ ref }) => {
          const item = [...state.values()].find((snapshot) => snapshot.mergeResults.sha === ref);
          assert.ok(item, "only the advertised test merge may be read");
          return data({
            sha: item.mergeResults.commitSha ?? ref,
            parents: item.mergeResults.parents ?? [
              { sha: item.pr.base.sha },
              { sha: item.pr.head.sha },
            ],
          });
        },
        getBranch: async ({ branch }) =>
          data({ name: branch, protected: true, protection: { enabled: h.classicProtection } }),
        getCollaboratorPermissionLevel: async () =>
          data({ permission: "read", role_name: "read", user: author }),
        listCommitStatusesForRef: async ({ ref }) =>
          data(
            [...state.values()].flatMap((item) =>
              item.pr.head.sha === ref
                ? item.statuses
                : item.mergeResults.sha === ref
                  ? item.mergeResults.statuses
                  : [],
            ),
          ),
      },
      teams: {
        getMembershipForUserInOrg: async () => {
          throw Object.assign(new Error("Not Found"), { status: 404 });
        },
      },
    },
    paginate: async (method, params) => (await method(params)).data,
    graphql: async (query, variables) => {
      const rateLimit = { remaining: 5000, cost: 1 };
      if (variables.branch) {
        assert.ok(query.includes("branchProtectionRule"));
        assert.ok(query.includes("requiredStatusChecks"));
        assert.ok(variables.branch.startsWith("refs/heads/"));
        return { rateLimit, repository: { ref: { branchProtectionRule: null } } };
      }
      if (variables.login) {
        const inventory = [...state.values()]
          .filter((item) => item.pr.state === "open")
          .map(({ pr }) => ({
            number: pr.number,
            headRefOid: pr.head.sha,
            updatedAt: pr.updated_at,
            repository: { nameWithOwner: "openclaw/openclaw" },
          }));
        const offset = Number(variables.after ?? 0);
        return {
          rateLimit,
          user: {
            databaseId: author.id,
            pullRequests: {
              totalCount: inventory.length,
              nodes: inventory.slice(offset, offset + 100),
              pageInfo: {
                hasNextPage: offset + 100 < inventory.length,
                endCursor: String(offset + 100),
              },
            },
          },
        };
      }
      if (variables.ids) {
        return {
          rateLimit,
          nodes: variables.ids.map((id) => {
            const body = [...state.values()].find((item) => item.pr.node_id === id);
            const review = [...state.values()]
              .flatMap((item) => item.reviews)
              .find((item) => item.id === id);
            const commentOwner = [...state.values()].find((item) =>
              [...item.comments, ...item.reviewComments].some((comment) => comment.node_id === id),
            );
            const comment =
              commentOwner &&
              [...commentOwner.comments, ...commentOwner.reviewComments].find(
                (item) => item.node_id === id,
              );
            const commentEdits =
              commentOwner?.edits.filter((edit) => edit.commentId === comment?.id) ?? [];
            const lastEditedAt =
              body?.bodyEditedAt ??
              review?.lastEditedAt ??
              commentEdits.toSorted((a, b) => Date.parse(b.editedAt) - Date.parse(a.editedAt))[0]
                ?.editedAt ??
              null;
            const edits = commentEdits.length
              ? commentEdits.map((edit, index) => ({
                  id: `edit-${id}-${index}`,
                  editedAt: edit.editedAt,
                  editor: edit.editor,
                }))
              : lastEditedAt
                ? [{ id: `edit-${id}`, editedAt: lastEditedAt, editor: author }]
                : [];
            return {
              id,
              lastEditedAt,
              userContentEdits: {
                totalCount: edits.length,
                nodes: edits,
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            };
          }),
        };
      }
      const item = state.get(variables.number);
      if (query.includes("reviewThreads")) {
        const offset = Number(variables.after ?? 0);
        return {
          rateLimit,
          repository: {
            pullRequest: {
              number: item.pr.number,
              headRefOid: item.pr.head.sha,
              baseRefName: item.pr.base.ref,
              reviewThreads: {
                totalCount: item.reviewThreads.length,
                nodes: item.reviewThreads.slice(offset, offset + 100),
                pageInfo: {
                  hasNextPage: offset + 100 < item.reviewThreads.length,
                  endCursor: String(offset + 100),
                },
              },
            },
          },
        };
      }
      if (query.includes("timelineItems")) {
        assert.ok(query.includes("itemTypes:[COMMENT_DELETED_EVENT]"));
        const offset = Number(variables.after ?? 0);
        return {
          rateLimit,
          repository: {
            pullRequest: {
              timelineItems: {
                totalCount: item.timeline.length + item.deletedComments.length,
                nodes: item.deletedComments.slice(offset, offset + 100),
                pageInfo: {
                  hasNextPage: offset + 100 < item.deletedComments.length,
                  endCursor: String(offset + 100),
                },
              },
            },
          },
        };
      }
      return {
        rateLimit,
        repository: {
          object: { oid: item.pr.head.sha, statusCheckRollup: { state: item.checkRollup } },
          pullRequest: {
            id: item.pr.node_id,
            lastEditedAt: item.bodyEditedAt,
            reviews: { nodes: item.reviews, pageInfo: { hasNextPage: false, endCursor: null } },
          },
        },
      };
    },
  };
  const core = {
    info: (message) => messages.push(message),
    warning: (message) => messages.push(message),
  };
  const h = {
    state,
    context,
    github,
    core,
    writes,
    messages,
    onComment: null,
    classicProtection: false,
    run: () => runBarnacleAutoResponse({ github, context, core, expectedAppId: 2729701 }),
    label: () => reportContributorCapacity({ github, context, core }),
    read: () =>
      readContributorCapacity({ github, context, candidate: state.get(number).pr, now: NOW }),
  };
  return h;
}

const inventory = (open, ready = 0) =>
  Array.from({ length: open }, (_, index) => entry(index + 1, index < ready));
const closed = (h) =>
  h.writes.filter((write) => write.method === "close").map((write) => write.issue_number);

describe("protected contributor capacity", () => {
  for (const [open, ready, active, available] of [
    [20, 0, 20, 0],
    [20, 8, 12, 8],
    [25, 10, 15, 5],
    [30, 15, 20, 0],
  ]) {
    it(`${open} open / ${ready} ready counts ${active} active and ${available} available`, async () => {
      const decision = await harness(inventory(open, ready)).read();
      assert.equal(decision.active, active);
      assert.equal(decision.available, available);
      assert.equal(decision.protected, Math.min(ready, 10));
    });
  }
  it("protects the oldest ready handoffs with a PR-number tie break", async () => {
    const items = inventory(16, 15).toReversed();
    const earlier = items.find((item) => item.pr.number === 15);
    earlier.comments[0].body = earlier.comments[0].body.replaceAll("2026-12-20", "2026-12-19");
    earlier.comments[0].created_at = earlier.comments[0].updated_at = "2026-12-19T00:00:00Z";
    earlier.timeline.forEach((event) => {
      event.created_at = "2026-12-19T00:00:00Z";
    });
    earlier.workflowRuns[0].created_at = earlier.workflowRuns[0].updated_at =
      "2026-12-19T00:00:00Z";
    earlier.runs[0].started_at = earlier.runs[0].completed_at = "2026-12-19T00:00:00Z";
    earlier.statuses.forEach((status) => {
      status.created_at = status.updated_at = "2026-12-19T00:00:00Z";
    });
    assert.deepEqual(
      (await harness(items, 16).read()).protectedNumbers,
      [15, 1, 2, 3, 4, 5, 6, 7, 8, 9],
    );
  });
  /** @type {Array<[string, (snapshot: ReturnType<typeof entry>) => void, ("not-ready" | "unknown")?]>} */
  const ineligibleCases = [
    [
      "failed gate",
      (s) => {
        s.requiredCheckJobs.get(`${s.workflowRuns[0].id}:1`)[0].conclusion = "failure";
        s.runs[0].conclusion = "failure";
      },
    ],
    [
      "pending gate",
      (s) => {
        s.requiredCheckJobs.get(`${s.workflowRuns[0].id}:1`)[0].status = "in_progress";
        s.runs[0].status = "in_progress";
      },
    ],
    [
      "draft",
      (s) => {
        s.pr.draft = true;
      },
    ],
    [
      "spoofed bot",
      (s) => {
        s.comments[0].user.id = 456;
      },
      "unknown",
    ],
    [
      "wrong app",
      (s) => {
        s.comments[0].performed_via_github_app.id = 1;
      },
      "unknown",
    ],
    [
      "bare label",
      (s) => {
        s.comments = [];
      },
      "unknown",
    ],
    [
      "new head",
      (s) => {
        s.pr.head.sha = "c".repeat(40);
      },
    ],
    [
      "proof-blocked review",
      (s) => {
        s.comments[0].body = s.comments[0].body.replace(
          "review-state:ready",
          "review-state:blocked",
        );
      },
      "unknown",
    ],
    [
      "pending CI",
      (s) => {
        s.workflowRuns[0].status = "in_progress";
      },
    ],
    [
      "wrong-head CI gate",
      (s) => {
        s.runs[0].head_sha = "c".repeat(40);
      },
      "unknown",
    ],
    [
      "spoofed CI gate",
      (s) => {
        s.runs[0].app.slug = "other";
      },
      "unknown",
    ],
    [
      "changes requested",
      (s) => {
        s.changeRequestedAt = NOW - 1000;
      },
    ],
    [
      "author action",
      (s) => {
        s.pr.labels.push({ name: "status: 📣 needs proof" });
      },
    ],
    [
      "maintainer proof decision",
      (s) => {
        s.pr.labels.push({ name: "status: needs maintainer proof decision" });
      },
    ],
    [
      "foreign edit",
      (s) => {
        s.edits.push({ commentId: s.comments[0].id, editor: author });
      },
      "unknown",
    ],
  ];
  for (const [name, change, expected = "not-ready"] of ineligibleCases) {
    it(`does not protect ${name}`, () => {
      const s = entry(1, true);
      change(s);
      assert.equal(quotaReadiness(s, NOW).state, expected);
    });
  }
  for (const failure of ["classic-policy", "checks"]) {
    it(`counts a known human-labelled handoff as active despite unavailable ${failure}`, async () => {
      const h = harness(inventory(21, 1));
      h.state.get(1).timeline[0].actor = author;
      const target = h.state.get(21);
      target.pr.created_at = target.pr.updated_at = "2026-12-21T00:00:00Z";
      h.context.payload.pull_request = structuredClone(target.pr);
      h.classicProtection = true;
      let policyReads = 0;
      const getBranch = h.github.rest.repos.getBranch;
      h.github.rest.repos.getBranch = async (params) => {
        policyReads++;
        return getBranch(params);
      };
      if (failure === "checks") {
        h.github.rest.checks.listForRef = async () => {
          throw new Error("check service unavailable");
        };
      }
      const result = await h.read();
      assert.equal(result.status, "restrict");
      assert.equal(result.protected, 0);
      assert.equal(policyReads, 0);
      await h.run();
      assert.deepEqual(closed(h), [21]);
      assert.equal(policyReads, 0);
    });
  }
  for (const failure of ["policy", "checks"]) {
    it(`counts a verified outstanding change request as active with unavailable ${failure}`, async () => {
      const h = harness(inventory(21, 1));
      const s = h.state.get(1);
      s.reviews.push({
        id: "review",
        databaseId: 901,
        author: { __typename: "User", id: 900, login: "reviewer" },
        state: "CHANGES_REQUESTED",
        submittedAt: "2026-12-21T00:00:00Z",
        commit: { oid: s.pr.head.sha },
        lastEditedAt: null,
      });
      const permission = h.github.rest.repos.getCollaboratorPermissionLevel;
      h.github.rest.repos.getCollaboratorPermissionLevel = async (params) =>
        params.username === "reviewer"
          ? { data: { permission: "write", user: { id: 900 } } }
          : permission(params);
      h.classicProtection = true;
      if (failure === "checks") {
        h.github.rest.checks.listForRef = async () => {
          throw new Error("checks unavailable");
        };
      }
      let policyReads = 0;
      const branch = h.github.rest.repos.getBranch;
      h.github.rest.repos.getBranch = async (params) => {
        policyReads++;
        return branch(params);
      };
      const result = await h.read();
      assert.equal(result.status, "restrict");
      assert.equal(result.protected, 0);
      assert.equal(policyReads, 0);
      await h.run();
      assert.deepEqual(closed(h), [21]);
    });
  }
  for (const fault of ["missing", "creator", "publisher", "future", "decision"]) {
    it(`reconciles ${fault} security clearance evidence without trusting a green aggregate`, async () => {
      const h = harness(inventory(21, 1));
      const s = h.state.get(1);
      const original = structuredClone(s.statuses);
      const status = s.statuses[1];
      if (fault === "missing") {
        s.statuses.splice(1, 1);
      } else if (fault === "creator") {
        status.creator = author;
      } else if (fault === "publisher") {
        status.target_url = "https://example.test/foreign-publisher";
      } else if (fault === "future") {
        status.created_at = new Date(NOW + 1000).toISOString();
      } else {
        status.description = "PR #1: Unknown success";
      }
      assert.equal((await h.read()).status, "reconcile");
      await h.run();
      assert.deepEqual(h.writes, []);
      s.statuses = original;
      await h.run();
      assert.match(h.state.get(21).comments[0].body, / admitted -->/);
    });
  }
  for (const mode of ["maintain", "admin", "secops", "schema"]) {
    it(`revalidates required ${mode} security approval before protecting a handoff`, async () => {
      const h = harness(inventory(21, 1));
      const s = h.state.get(1);
      h.state.get(21).pr.created_at = h.state.get(21).pr.updated_at = "2026-12-22T00:00:00Z";
      h.context.payload.pull_request = structuredClone(h.state.get(21).pr);
      const contract =
        mode === "maintain"
          ? securityReviewContracts.sensitive
          : mode === "schema"
            ? securityReviewContracts.schemaFloor
            : securityReviewContracts.dependency;
      const approver = { id: 9876, login: "security-reviewer", type: "User" };
      const alternate = { id: 9877, login: "alternate-reviewer", type: "User" };
      let authority = "valid";
      let reads = 0;
      let contributor = false;
      let commitEvidence = true;
      let commitReads = 0;
      const graphql = h.github.graphql;
      s.pr.commits = 1;
      h.github.graphql = async (query, variables) => {
        if (!query.includes("commits(first:100")) {
          return graphql(query, variables);
        }
        commitReads++;
        assert.equal(variables.number, s.pr.number);
        if (!commitEvidence) {
          throw new Error("commit evidence unavailable");
        }
        return {
          rateLimit: { cost: 1, remaining: 5000 },
          repository: {
            pullRequest: {
              headRefOid: s.pr.head.sha,
              commits: {
                totalCount: 1,
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [
                  {
                    commit: {
                      abbreviatedOid: s.pr.head.sha.slice(0, 12),
                      authors: {
                        totalCount: 1,
                        nodes: [{ user: { databaseId: contributor ? approver.id : author.id } }],
                      },
                      committer: { user: { databaseId: author.id } },
                    },
                  },
                ],
              },
            },
          },
        };
      };
      const permission = h.github.rest.repos.getCollaboratorPermissionLevel;
      h.github.rest.repos.getCollaboratorPermissionLevel = async (params) => {
        if (![approver.login, alternate.login].includes(params.username)) {
          return permission(params);
        }
        reads++;
        if (authority === "unavailable") {
          throw Object.assign(new Error("authority unavailable"), { status: 403 });
        }
        const role =
          params.username === alternate.login
            ? "admin"
            : authority === "valid" && mode !== "secops"
              ? mode === "schema"
                ? "maintain"
                : mode
              : "read";
        return {
          data: {
            role_name: role,
            permission: role,
            user: params.username === alternate.login ? alternate : approver,
          },
        };
      };
      const membership = h.github.rest.teams.getMembershipForUserInOrg;
      h.github.rest.teams.getMembershipForUserInOrg = async (params) => {
        if (params.team_slug !== "openclaw-secops" || params.username !== approver.login) {
          return membership(params);
        }
        reads++;
        if (authority === "unavailable") {
          throw Object.assign(new Error("membership unavailable"), { status: 403 });
        }
        if (authority === "valid" && mode === "secops") {
          return { data: { state: "active" } };
        }
        throw Object.assign(new Error("Not Found"), { status: 404 });
      };
      s.comments.push(
        {
          id: 9001,
          node_id: "security-notice",
          user: { id: 41898282, login: "github-actions[bot]", type: "Bot" },
          created_at: "2026-12-18T00:00:00Z",
          updated_at: "2026-12-18T00:00:00Z",
          body:
            contract.commentMarker +
            "\n<!-- openclaw:approval-request " +
            JSON.stringify({
              head: s.pr.head.sha,
              base: "main",
              requestedAt: "2026-12-18T00:00:00Z",
            }) +
            " -->",
        },
        {
          id: 9002,
          node_id: "security-approval",
          user: approver,
          created_at: "2026-12-19T00:00:00Z",
          updated_at: "2026-12-19T00:00:00Z",
          html_url: "https://example.test/security-approval",
          body: contract.approvalCommand,
        },
      );
      const status = s.statuses.find((value) => value.context === contract.context);
      status.description = "PR #1: " + contract.success.approved.description;
      const result = await h.read();
      assert.equal(result.status, "admit");
      assert.equal(result.protected, 1);
      assert.ok(reads > 0);
      if (mode === "schema") {
        assert.ok(commitReads > 0);
        contributor = true;
        assert.equal((await h.read()).protected, 0);
        assert.equal((await h.read()).status, "reconcile");
        await h.run();
        assert.deepEqual(h.writes, []);
        contributor = false;
        commitEvidence = false;
        assert.equal((await h.read()).status, "reconcile");
        await h.run();
        assert.deepEqual(h.writes, []);
        commitEvidence = true;
        assert.equal((await h.read()).protected, 1);
      }
      for (authority of ["revoked", "unavailable"]) {
        const revoked = await h.read();
        assert.equal(revoked.status, "reconcile");
        if (authority === "revoked") {
          assert.equal(revoked.active, 21);
          assert.equal(revoked.protected, 0);
        }
        await h.run();
        assert.deepEqual(h.writes, []);
      }
      const fresh = entry(22);
      fresh.pr.created_at = fresh.pr.updated_at = "2026-12-23T00:00:00Z";
      h.state.set(22, fresh);
      const freshContext = { ...h.context, payload: { action: "opened", pull_request: fresh.pr } };
      const readFresh = () =>
        readContributorCapacity({
          github: h.github,
          context: freshContext,
          candidate: fresh.pr,
          now: NOW,
        });
      for (const missing of [
        "authority",
        "request",
        ...(mode === "schema" ? ["contributors", "incomplete-contributors"] : []),
      ]) {
        authority = missing === "authority" ? "unavailable" : "revoked";
        const notice = s.comments[1].body;
        if (missing === "request") {
          s.comments[1].body = contract.commentMarker;
        }
        if (missing === "contributors") {
          commitEvidence = false;
        }
        if (missing === "incomplete-contributors") {
          s.pr.commits = 2;
        }
        assert.equal((await readFresh()).status, "reconcile", missing);
        await runBarnacleAutoResponse({
          github: h.github,
          context: freshContext,
          core: h.core,
          expectedAppId: 2729701,
        });
        assert.deepEqual(h.writes, []);
        s.comments[1].body = notice;
        commitEvidence = true;
        s.pr.commits = 1;
      }
      authority = "revoked";
      const excess = await readFresh();
      assert.equal(excess.status, "restrict");
      assert.equal(excess.active, 22);
      assert.equal(excess.protected, 0);
      await runBarnacleAutoResponse({
        github: h.github,
        context: freshContext,
        core: h.core,
        expectedAppId: 2729701,
      });
      assert.deepEqual(closed(h), [22]);
      assert.equal(h.state.get(21).pr.state, "open");
      h.state.delete(22);
      h.writes.length = 0;
      authority = "valid";
      for (let number = 2; number <= 11; number++) {
        h.state.set(number, entry(number, true));
      }
      s.comments.push({
        ...s.comments.at(-1),
        id: 9004,
        node_id: "repeated-approval",
        html_url: "https://example.test/repeated-approval",
        created_at: "2026-12-21T00:00:00Z",
        updated_at: "2026-12-21T00:00:00Z",
      });
      const combined = s.statuses.find((value) => value.context === "openclaw/ci-gate");
      s.statuses.push(
        {
          ...combined,
          id: 8000,
          state: "pending",
          description: "PR #1: Review scheduled; CI and security review have not completed",
          created_at: "2026-12-21T00:00:00Z",
        },
        {
          ...combined,
          id: 8001,
          state: "pending",
          description: "PR #1: CI and security review have not completed",
          created_at: "2026-12-21T00:00:00Z",
        },
        { ...combined, id: 8002, created_at: "2026-12-21T00:01:00Z" },
      );
      const notice = s.comments.find((comment) => comment.id === 9001);
      notice.updated_at = "2026-12-21T00:01:00Z";
      notice.body += "\nApproved: https://example.test/repeated-approval";
      const noticeEdit = {
        commentId: notice.id,
        editedAt: notice.updated_at,
        editor: { __typename: "Bot", id: 41898282 },
      };
      s.edits.push(noticeEdit);
      assert.deepEqual((await h.read()).protectedNumbers, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
      for (const fault of ["id", "login", "type", "marker", "editor"]) {
        const original = structuredClone(notice);
        if (fault === "id") {
          notice.user.id = author.id;
        } else if (fault === "login") {
          notice.user.login = "unrelated-bot";
        } else if (fault === "type") {
          notice.user.type = "User";
        } else if (fault === "marker") {
          notice.body = notice.body.replace(contract.commentMarker, "<!-- unrelated-notice -->");
        } else {
          noticeEdit.editor = { __typename: "User", id: author.id };
        }
        assert.equal((await h.read()).status, "reconcile", fault);
        Object.assign(notice, original);
        noticeEdit.editor = { __typename: "Bot", id: 41898282 };
      }
      assert.deepEqual((await h.read()).protectedNumbers, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
      s.comments.pop();
      authority = "unavailable";
      assert.equal((await h.read()).status, "reconcile");
      await h.run();
      assert.deepEqual(h.writes, []);
      authority = "revoked";
      assert.deepEqual((await h.read()).protectedNumbers, [2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
      s.comments.push({
        ...s.comments.at(-1),
        id: 9003,
        node_id: "alternate-approval",
        html_url: "https://example.test/alternate-approval",
        user: alternate,
        created_at: "2026-12-19T01:00:00Z",
        updated_at: "2026-12-19T01:00:00Z",
      });
      assert.equal((await h.read()).status, "admit");
      for (let number = 2; number <= 11; number++) {
        h.state.set(number, entry(number, true));
      }
      assert.deepEqual((await h.read()).protectedNumbers, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
      const replacement = s.comments.at(-1);
      replacement.created_at = replacement.updated_at = "2026-12-21T00:00:00Z";
      assert.deepEqual((await h.read()).protectedNumbers, [2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
      for (const invalidTime of ["invalid", new Date(NOW + 1000).toISOString()]) {
        replacement.created_at = replacement.updated_at = invalidTime;
        const invalid = await h.read();
        if (invalidTime === "invalid") {
          assert.deepEqual(invalid.protectedNumbers, [2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
        } else {
          assert.equal(invalid.status, "reconcile");
        }
      }
      replacement.created_at = replacement.updated_at = "2026-12-21T00:00:00Z";
      await h.run();
      assert.match(h.state.get(21).comments[0].body, / admitted -->/);
      s.comments.pop();
      await h.run();
      assert.deepEqual(closed(h), []);
      assert.equal(h.state.get(21).comments.length, 1);
      status.description = "PR #1: " + contract.success.clear.description;
      reads = 0;
      assert.equal((await h.read()).status, "admit");
      assert.equal(reads, 0);
    });
  }

  for (const base of ["main", "release"]) {
    it(`never grants a protected slot from an active authenticated security hold on ${base}`, async () => {
      const h = harness(inventory(21, 1));
      const s = h.state.get(1);
      s.pr.base.ref = base;
      s.workflowRuns[0].pull_requests[0].base.ref = base;
      const hold = {
        id: 901,
        node_id: "held-handoff",
        user: { ...sweeper },
        performed_via_github_app: { id: 3306130 },
        created_at: "2026-12-21T00:00:00Z",
        updated_at: "2026-12-21T00:00:00Z",
        body: `<!-- clawsweeper-security:security-sensitive item=1 sha=${s.pr.head.sha} -->`,
      };
      s.comments.push(hold);
      assert.equal((await h.read()).protected, 0);
      hold.body = hold.body.replace(s.pr.head.sha, "c".repeat(40));
      assert.equal((await h.read()).status, "reconcile");
      hold.body = `<!-- clawsweeper-security:security-sensitive item=1 sha=${s.pr.head.sha} -->`;
      hold.user = { ...author };
      assert.equal((await h.read()).status, "admit");
      hold.user = { ...sweeper };
      hold.body = "<!-- clawsweeper-security:security-sensitive -->";
      assert.equal((await h.read()).status, "reconcile");
      hold.body = `<!-- clawsweeper-security:security-sensitive item=1 sha=${s.pr.head.sha} -->`;
      await h.run();
      assert.deepEqual(closed(h), [21]);
      assert.equal(s.pr.state, "open");
    });
  }
  for (const failure of ["policy", "checks"]) {
    it(`rules out a stale authenticated review before unavailable ${failure}`, async () => {
      const h = harness(inventory(21, 1));
      const s = h.state.get(1);
      s.pr.head.sha = "c".repeat(40);
      s.pr.updated_at = "2026-12-21T00:00:00Z";
      h.classicProtection = true;
      if (failure === "checks") {
        h.github.rest.checks.listForRef = async () => {
          throw new Error("checks unavailable");
        };
      }
      let policyReads = 0;
      const branch = h.github.rest.repos.getBranch;
      h.github.rest.repos.getBranch = async (params) => {
        policyReads++;
        return branch(params);
      };
      assert.equal((await h.read()).status, "restrict");
      assert.equal(policyReads, 0);
      s.deletedComments.push({ id: "possibly-newer-review", createdAt: "2026-12-22T00:00:00Z" });
      assert.equal((await h.read()).status, "reconcile");
      s.deletedComments = [];
      policyReads = 0;
      await h.run();
      assert.deepEqual(closed(h), [21]);
      assert.equal(policyReads, 0);
    });
  }
  for (const rule of [
    "workflows",
    "code_scanning",
    "required_deployments",
    "code_quality",
    "code_coverage",
    "required_signatures",
    "commit_message_pattern",
    "commit_author_email_pattern",
    "committer_email_pattern",
    "unknown_future_rule",
  ]) {
    it(`reconciles unsupported required gate ${rule} without guessing protection`, async () => {
      const h = harness(inventory(21, 1));
      const request = h.github.request;
      h.github.request = async (route, params) => {
        const result = await request(route, params);
        result.data.push({ type: rule });
        return result;
      };
      const result = await h.read();
      assert.equal(result.status, "reconcile");
      assert.match(result.reason, /unsupported required-check policy/);
      await h.run();
      assert.deepEqual(h.writes, []);
      h.github.request = request;
      await h.run();
      assert.deepEqual(closed(h), []);
      assert.match(h.state.get(21).comments[0].body, / admitted -->/);
    });
  }
  it("keeps branch-operation and maintainer merge rules distinct from contributor gates", async () => {
    const h = harness(inventory(21, 1));
    const request = h.github.request;
    h.github.request = async (route, params) => {
      const result = await request(route, params);
      result.data.push(
        ...[
          "creation",
          "update",
          "deletion",
          "non_fast_forward",
          "required_linear_history",
          "merge_queue",
        ].map((type) => ({ type })),
      );
      return result;
    };
    assert.equal((await h.read()).status, "admit");
    await h.run();
    assert.deepEqual(closed(h), []);
    assert.match(h.state.get(21).comments[0].body, / admitted -->/);
  });
  for (const created of ["2026-12-19", "2026-12-21"]) {
    it(`reconciles a hidden newer review created on ${created}`, async () => {
      const h = harness(inventory(21, 1));
      const s = h.state.get(1);
      const newer = {
        ...structuredClone(s.comments[0]),
        id: created.endsWith("19") ? 99 : 101,
        node_id: "hidden-review",
        created_at: created + "T00:00:00Z",
        updated_at: "2026-12-21T00:00:00Z",
        body: s.comments[0].body
          .replaceAll("2026-12-20", "2026-12-21")
          .replace("clawsweeper-verdict:pass", "clawsweeper-verdict:needs-changes")
          .replace("review-state:ready", "review-state:needs-changes"),
      };
      s.comments.push(newer);
      assert.equal((await h.read()).status, "restrict");
      newer.body = "Review unavailable.";
      newer.updated_at = "2026-12-22T00:00:00Z";
      s.edits.push({
        commentId: newer.id,
        editedAt: newer.updated_at,
        editor: { __typename: "Bot", id: sweeper.id },
      });
      assert.equal((await h.read()).status, "reconcile");
      s.comments[0].body = s.comments[0].body.replaceAll("2026-12-20", "2026-12-23");
      s.comments[0].updated_at = "2026-12-23T00:00:00Z";
      assert.equal((await h.read()).status, "admit");
    });
  }
  for (const marker of [
    "<!-- clawsweeper-command-ack:123 -->",
    "<!-- clawsweeper-pr-ack:opened item=1 -->",
  ]) {
    it(`keeps bot-owned progress separate from review evidence: ${marker}`, async () => {
      const h = harness(inventory(21, 1));
      const s = h.state.get(1);
      const ack = {
        id: 901,
        node_id: "progress-ack",
        user: sweeper,
        performed_via_github_app: { id: 3306130 },
        created_at: "2026-12-19T00:00:00Z",
        updated_at: "2026-12-22T00:00:00Z",
        body: marker + "\nReview complete.",
      };
      s.comments.push(ack);
      const edit = {
        commentId: ack.id,
        editedAt: ack.updated_at,
        editor: { __typename: "Bot", id: sweeper.id },
      };
      s.edits.push(edit);
      assert.equal((await h.read()).status, "admit");
      edit.editor = { __typename: "User", id: author.id };
      assert.equal((await h.read()).status, "reconcile");
      edit.editor = { __typename: "Bot", id: sweeper.id };
      assert.equal((await h.read()).status, "admit");
    });
  }
  for (const marker of [
    "<!-- clawsweeper-command-ack:123 -->",
    "<!-- clawsweeper-pr-ack:opened item=21 -->",
  ]) {
    for (const editor of ["bot", "foreign"]) {
      it(`does not mistake ${editor} acknowledgement edits for admission: ${marker}`, async () => {
        const h = harness(inventory(21));
        const target = h.state.get(21);
        const ack = {
          id: 901,
          node_id: "capacity-ack",
          user: sweeper,
          performed_via_github_app: { id: 3306130 },
          created_at: at(30),
          updated_at: at(31),
          body: marker + "\nReview complete.",
        };
        target.comments.push(ack);
        target.edits.push({
          commentId: ack.id,
          editedAt: ack.updated_at,
          editor:
            editor === "bot"
              ? { __typename: "Bot", id: sweeper.id }
              : { __typename: "User", id: author.id },
        });
        const decision = await h.read();
        assert.equal(decision.status, editor === "bot" ? "restrict" : "reconcile");
        await h.run();
        assert.deepEqual(closed(h), editor === "bot" ? [21] : []);
        if (editor === "foreign") {
          assert.equal(h.writes.length, 0);
        }
      });
    }
  }
  for (const label of ["security-review-required", "clawsweeper:needs-security-review"]) {
    it(`counts explicit security review hold ${label} as active without optional checks`, async () => {
      const h = harness(inventory(21, 1));
      const s = h.state.get(1);
      s.pr.labels.push({ name: label });
      assert.equal((await h.read()).protected, 0);
      const checks = h.github.rest.checks.listForRef;
      let reads = 0;
      h.github.rest.checks.listForRef = async () => {
        reads++;
        throw new Error("checks unavailable");
      };
      assert.equal((await h.read()).status, "restrict");
      assert.equal(reads, 0);
      h.github.rest.checks.listForRef = checks;
      s.pr.labels = s.pr.labels.filter((item) => item.name !== label);
      s.pr.labels.push({ name: "security-sensitive-changed" });
      assert.equal((await h.read()).status, "admit");
      s.pr.labels.push({ name: label });
      await h.run();
      assert.deepEqual(closed(h), [21]);
      assert.equal(s.pr.state, "open");
    });
  }
  for (const blocker of ["workflow", "gate", "security"]) {
    for (const unavailable of ["policy", "merge"]) {
      it(`counts verified ${blocker} failure before unavailable ${unavailable} evidence`, async () => {
        const h = harness(inventory(21, 1));
        const s = h.state.get(1);
        const blocked =
          blocker === "workflow"
            ? s.workflowRuns[0]
            : blocker === "gate"
              ? s.runs[0]
              : s.statuses[0];
        const field =
          blocker === "workflow" ? "status" : blocker === "security" ? "state" : "conclusion";
        const failing = blocker === "workflow" ? "in_progress" : "failure";
        const passing = blocker === "workflow" ? "completed" : "success";
        blocked[field] = failing;
        h.classicProtection = unavailable === "policy";
        let policyReads = 0,
          mergeReads = 0;
        const branch = h.github.rest.repos.getBranch;
        h.github.rest.repos.getBranch = async (params) => {
          policyReads++;
          return branch(params);
        };
        const checks = h.github.rest.checks.listForRef;
        h.github.rest.checks.listForRef = async (params) => {
          if (unavailable === "merge" && params.ref === s.pr.merge_commit_sha) {
            mergeReads++;
            throw new Error("merge results unavailable");
          }
          return checks(params);
        };
        assert.equal((await h.read()).status, "restrict");
        assert.equal(policyReads, 0);
        assert.equal(mergeReads, 0);
        blocked[field] = passing;
        assert.equal((await h.read()).status, "reconcile");
        blocked[field] = failing;
        policyReads = mergeReads = 0;
        await h.run();
        assert.deepEqual(closed(h), [21]);
        assert.equal(policyReads, 0);
        assert.equal(mergeReads, 0);
      });
    }
  }
  for (const source of ["ruleset", "classic"]) {
    it(`uses verified counts and decision-relevant thread priority under ${source} policy`, async () => {
      const h = harness(inventory(31, 11));
      const s = h.state.get(1);
      s.reviewThreads = Array.from({ length: 101 }, (_, index) => ({
        id: `thread-${index}`,
        isResolved: index !== 100,
      }));
      assert.deepEqual((await h.read()).protectedNumbers, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
      if (source === "ruleset") {
        const request = h.github.request;
        h.github.request = async (route, params) => {
          const result = await request(route, params);
          result.data.push({
            type: "pull_request",
            parameters: { required_review_thread_resolution: true },
          });
          return result;
        };
      } else {
        h.classicProtection = true;
        const read = h.github.graphql;
        h.github.graphql = async (query, vars) =>
          vars.branch
            ? {
                rateLimit: { remaining: 5000, cost: 1 },
                repository: {
                  ref: {
                    branchProtectionRule: {
                      requiresCommitSignatures: false,
                      requiresDeployments: false,
                      requiresConversationResolution: true,
                      requiresStatusChecks: false,
                      requiredStatusChecks: null,
                    },
                  },
                },
              }
            : read(query, vars);
      }
      assert.equal((await h.read()).status, "restrict");
      s.reviewThreads.at(-1).isResolved = true;
      const excess = await h.read();
      assert.equal(excess.status, "restrict");
      assert.equal(excess.ready, 11);
      assert.equal(excess.protected, 10);
      assert.equal(excess.active, 21);
      assert.deepEqual(excess.protectedNumbers, []);
      const marker = s.comments[0];
      const original = marker.body;
      const reviewed = "2026-12-23T00:00:00Z";
      marker.updated_at = reviewed;
      marker.body = original
        .replaceAll("2026-12-20T00:00:00Z", reviewed)
        .replace(
          "source_revision=" + "b".repeat(64) + " -->",
          "source_revision=" + "b".repeat(64) + " handoff_since=2026-12-20T00:00:00Z -->",
        );
      assert.equal((await h.read()).status, "restrict");
      const laterReady = h.state.get(11);
      laterReady.pr.created_at = laterReady.pr.updated_at = at(32);
      const resolvedThreads = s.reviewThreads;
      s.reviewThreads = [];
      laterReady.reviewThreads = resolvedThreads;
      const bounded = await h.read();
      assert.equal(bounded.status, "admit");
      assert.equal(bounded.ready, 11);
      assert.equal(bounded.protected, 10);
      assert.equal(bounded.active, 21);
      s.reviewThreads = resolvedThreads;
      laterReady.reviewThreads = [];
      const ambiguous = await h.read();
      assert.equal(ambiguous.status, "reconcile");
      assert.equal(ambiguous.protected, 10);
      assert.equal(ambiguous.active, 21);
      assert.match(ambiguous.reason, /unverified-review-thread-priority/);
      await h.run();
      assert.deepEqual(h.writes, []);
      laterReady.pr.created_at = laterReady.pr.updated_at = at(11);
      const laterActive = h.state.get(30);
      laterActive.pr.created_at = laterActive.pr.updated_at = at(32);
      const safeReplay = await h.read();
      assert.equal(safeReplay.status, "admit");
      assert.equal(safeReplay.active, 21);
      laterActive.pr.created_at = laterActive.pr.updated_at = at(30);
      assert.equal((await h.read()).status, "restrict");
      for (let number = 12; number <= 22; number++) {
        h.state.get(number).pr.state = "closed";
      }
      assert.equal((await h.read()).status, "admit");
      for (let number = 12; number <= 22; number++) {
        h.state.get(number).pr.state = "open";
      }
      h.state.get(11).pr.state = "closed";
      assert.equal((await h.read()).status, "admit");
      s.reviewThreads.at(-1).isResolved = false;
      assert.equal((await h.read()).status, "restrict");
      s.reviewThreads.at(-1).isResolved = true;
      assert.equal((await h.read()).status, "admit");
      h.state.get(11).pr.state = "open";
      await h.run();
      assert.deepEqual(closed(h), [31]);
      assert.match(h.state.get(31).comments.at(-1).body, /21\/20 active, 10\/10 protected/);
    });
  }
  for (const failure of ["unavailable", "partial", "wrong-head", "wrong-base"]) {
    it(`reconciles required review-thread evidence that is ${failure}`, async () => {
      const h = harness(inventory(21, 1));
      h.state.get(1).reviewThreads = [{ id: "thread", isResolved: true }];
      const request = h.github.request;
      h.github.request = async (route, params) => {
        const result = await request(route, params);
        result.data.push({
          type: "pull_request",
          parameters: { required_review_thread_resolution: true },
        });
        return result;
      };
      const read = h.github.graphql;
      let broken = true;
      h.github.graphql = async (query, vars) => {
        if (broken && query.includes("reviewThreads") && failure === "unavailable") {
          throw new Error("review threads unavailable");
        }
        const result = await read(query, vars);
        if (broken && query.includes("reviewThreads")) {
          const pr = result.repository.pullRequest;
          if (failure === "partial") {
            pr.reviewThreads.totalCount++;
          }
          if (failure === "wrong-head") {
            pr.headRefOid = "c".repeat(40);
          }
          if (failure === "wrong-base") {
            pr.baseRefName = "release";
          }
        }
        return result;
      };
      await h.run();
      assert.deepEqual(h.writes, []);
      broken = false;
      await h.run();
      assert.match(h.state.get(21).comments[0].body, / admitted -->/);
    });
  }
  for (const status of ["in_progress", "failure"]) {
    for (const unavailable of ["policy", "merge"]) {
      it(`uses selected-suite ${status} before optional ${unavailable} reads`, async () => {
        const h = harness(inventory(21, 1));
        const s = h.state.get(1);
        s.runs[0].status = status === "in_progress" ? "in_progress" : "completed";
        s.runs[0].conclusion = status === "in_progress" ? null : "failure";
        h.classicProtection = unavailable === "policy";
        let optionalReads = 0;
        const branch = h.github.rest.repos.getBranch;
        h.github.rest.repos.getBranch = async (params) => {
          optionalReads++;
          return branch(params);
        };
        h.github.rest.checks.listForRef = async (params) => {
          if (params.ref === s.pr.merge_commit_sha) {
            optionalReads++;
            if (unavailable === "merge") {
              throw new Error("merge unavailable");
            }
          }
          return { data: { check_runs: [], total_count: 0 } };
        };
        assert.equal((await h.read()).status, "restrict");
        assert.equal(optionalReads, 0);
        await h.run();
        assert.deepEqual(closed(h), [21]);
      });
    }
  }
  it("withholds the entire allowance when evidence is incomplete", async () => {
    const h = harness(inventory(21, 8));
    h.github.rest.checks.listForRef = async () => {
      throw new Error("incomplete checks");
    };
    assert.equal((await h.read()).status, "reconcile");
  });

  for (const ineligible of ["unlabelled", "draft", "conflicted", "needs-proof"]) {
    it(`does not read CI for ineligible PRs: ${ineligible}`, async () => {
      const h = harness(inventory(21, ineligible === "unlabelled" ? 0 : 20));
      for (const snapshot of h.state.values()) {
        snapshot.pr.draft = ineligible === "draft";
        if (ineligible === "conflicted") {
          snapshot.pr.mergeable = false;
          snapshot.pr.merge_commit_sha = null;
        }
        if (ineligible === "needs-proof") {
          snapshot.pr.labels.push({ name: "status: 📣 needs proof" });
          snapshot.pr.mergeable = null;
        }
      }
      h.context.payload.pull_request = structuredClone(h.state.get(21).pr);
      const unavailable = async () => {
        throw new Error("CI must not be read for an ineligible PR");
      };
      h.github.rest.checks.listForRef = unavailable;
      h.github.rest.actions.listWorkflowRunsForRepo = unavailable;
      h.github.rest.repos.listCommitStatusesForRef = unavailable;
      const decision = await h.read();
      assert.equal(decision.status, "restrict");
      assert.equal(decision.active, 21);
      assert.equal(decision.protected, 0);
      const earlier = h.state.get(1);
      earlier.reviews.push({
        id: "unattributed-review",
        databaseId: 901,
        author: null,
        state: "COMMENTED",
        commit: { oid: earlier.pr.head.sha },
        submittedAt: at(19),
        lastEditedAt: null,
      });
      for (const createdAt of [earlier.pr.created_at, h.state.get(21).pr.created_at]) {
        earlier.pr.created_at = createdAt;
        const observed = await h.read();
        assert.equal(observed.status, "restrict");
        assert.equal(observed.active, 21);
        assert.equal(observed.protected, 0);
      }
      await h.run();
      assert.deepEqual(closed(h), [21]);
    });
  }

  for (const affected of [1, 21, 22]) {
    it(`requires attributable activity only when it affects readiness or admission: #${affected}`, async () => {
      const h = harness(inventory(22, affected === 1 ? 1 : 0), 21);
      const snapshot = h.state.get(affected);
      const review = {
        id: "unattributed-review",
        databaseId: 901,
        author: null,
        state: "COMMENTED",
        commit: { oid: snapshot.pr.head.sha },
        submittedAt: at(22),
        lastEditedAt: null,
      };
      snapshot.reviews.push(review);
      assert.equal((await h.read()).status, affected === 22 ? "restrict" : "reconcile");
      await h.run();
      assert.deepEqual(closed(h), affected === 22 ? [21] : []);
      if (affected === 22) {
        return;
      }
      review.author = { __typename: "User", ...author };
      assert.equal((await h.read()).status, affected === 1 ? "admit" : "restrict");
      await h.run();
      assert.deepEqual(closed(h), affected === 1 ? [] : [21]);
    });
  }

  it("uses the same live decision in labeler and Barnacle and closes only the new PR", async () => {
    const h = harness(inventory(21));
    await h.label();
    assert.deepEqual(h.writes, []);
    assert.ok(h.messages.some((message) => message.includes("21/20 active, 0/10 protected")));
    await h.run();
    assert.ok(h.state.get(21).pr.labels.some((label) => label.name === "r: too-many-prs"));
    assert.deepEqual(closed(h), [21]);
    assert.ok(
      h.writes
        .find((write) => write.method === "comment")
        .body.includes("21/20 active, 0/10 protected"),
    );
    assert.equal([...h.state.values()].filter((item) => item.pr.state === "open").length, 20);
  });
  for (const [previousLabel, nextLabel] of [
    ["size: S", "size: M"],
    ["ui", "scripts"],
    ["plugin: knowledge", "channel: discord"],
  ]) {
    for (const phase of [
      "candidate",
      "inventory-start",
      "inventory-end",
      "snapshot",
      "quota-label",
      "notice",
      "post-notice-snapshot",
      "post-notice-retry",
    ]) {
      for (const count of phase.startsWith("post-notice-") ? [21] : [20, 21]) {
        it(`settles ${count}-PR admission when Labeler changes ${previousLabel} to ${nextLabel} at ${phase}`, async () => {
          const h = harness(inventory(count));
          const target = h.state.get(count);
          target.pr.labels.push({ name: previousLabel });
          let relabeled = false;
          let postNoticeReads = 0;
          const relabel = () => {
            relabeled = true;
            target.pr.labels = target.pr.labels.filter((label) => label.name !== previousLabel);
            target.pr.labels.push({ name: nextLabel });
            target.pr.updated_at = new Date(NOW).toISOString();
          };
          if (phase === "candidate") {
            const read = h.github.rest.pulls.listFiles;
            h.github.rest.pulls.listFiles = async (...args) => {
              relabel();
              return read(...args);
            };
          } else if (phase.startsWith("inventory-")) {
            const read = h.github.graphql;
            let inventories = 0;
            h.github.graphql = async (query, variables) => {
              if (variables.login) {
                inventories++;
                if (phase === "inventory-end" && inventories === 2) {
                  relabel();
                }
              }
              const result = await read(query, variables);
              if (variables.login && phase === "inventory-start" && inventories === 1) {
                relabel();
              }
              return result;
            };
          } else if (phase === "snapshot") {
            const read = h.github.graphql;
            h.github.graphql = async (query, variables) => {
              if (variables.number === count && !relabeled) {
                relabel();
              }
              return read(query, variables);
            };
          } else if (phase.startsWith("post-notice-")) {
            let notified = false;
            h.onComment = () => {
              notified = true;
            };
            if (phase === "post-notice-retry") {
              const read = h.github.rest.pulls.get;
              h.github.rest.pulls.get = async (params) => {
                const result = await read(params);
                if (notified && params.pull_number === count) {
                  postNoticeReads++;
                  if (postNoticeReads === 1) {
                    target.pr.updated_at = new Date(NOW).toISOString();
                  } else if (postNoticeReads === 2) {
                    relabel();
                  }
                }
                return result;
              };
            } else {
              const read = h.github.graphql;
              h.github.graphql = async (query, variables) => {
                if (notified && variables.number === count && !relabeled) {
                  relabel();
                  target.pr.updated_at = new Date(Date.now() + 2000).toISOString();
                }
                return read(query, variables);
              };
            }
          } else if (phase === "notice") {
            h.onComment = relabel;
          } else {
            const read = h.github.rest.issues.getLabel;
            h.github.rest.issues.getLabel = async (params) => {
              if (params.name === "r: too-many-prs") {
                relabel();
              }
              return read(params);
            };
          }
          await h.run();
          assert.deepEqual(closed(h), count === 21 ? [21] : []);
          assert.ok(relabeled);
          if (phase === "post-notice-retry") {
            assert.ok(postNoticeReads >= 4);
          }
          assert.ok(h.writes.some((write) => write.method === "comment"));
          if (count === 20) {
            assert.ok(target.comments.some((comment) => comment.body.includes(" admitted -->")));
          }
        });
      }
    }
  }
  for (const count of [21, 22]) {
    it(`settles ${count}-PR admission after a protected handoff's size changes during merge-check reads`, async () => {
      const h = harness(inventory(count, 1));
      const ready = h.state.get(1);
      const read = h.github.rest.checks.listForRef;
      let relabeled = false;
      h.github.rest.checks.listForRef = async (params) => {
        if (params.ref === ready.pr.merge_commit_sha && !relabeled) {
          relabeled = true;
          ready.pr.labels.push({ name: "size: M" });
          ready.pr.updated_at = new Date(NOW).toISOString();
        }
        return read(params);
      };
      await h.run();
      assert.ok(relabeled);
      assert.deepEqual(closed(h), count === 22 ? [22] : []);
      assert.ok(h.writes.some((write) => write.body?.includes("1/10 protected")));
      if (count === 21) {
        assert.ok(
          h.state.get(count).comments.some((comment) => comment.body.includes(" admitted -->")),
        );
      }
    });
  }

  it("bounds inventory retries and recovers after size-label churn settles", async () => {
    const h = harness(inventory(21));
    const read = h.github.graphql;
    let inventories = 0;
    h.github.graphql = async (query, variables) => {
      const result = await read(query, variables);
      if (variables.login) {
        inventories++;
        h.state.get(21).pr.updated_at = new Date(NOW + inventories * 1000).toISOString();
        h.state.get(21).pr.labels = [{ name: inventories % 2 ? "size: S" : "size: M" }];
      }
      return result;
    };
    await h.run();
    assert.equal(inventories, 2);
    assert.deepEqual(closed(h), []);
    assert.ok(h.messages.some((message) => message.includes("Capacity reconciliation")));
    h.github.graphql = read;
    await h.run();
    assert.deepEqual(closed(h), [21]);
  });

  for (const field of ["title", "draft", "base-ref", "base-repository", "default-branch"]) {
    it(`does not retry away a candidate's changed ${field}`, async () => {
      const h = harness(inventory(21));
      const read = h.github.graphql;
      let changed = false;
      h.github.graphql = async (query, variables) => {
        const result = await read(query, variables);
        if (variables.login && !changed) {
          changed = true;
          const pr = h.state.get(21).pr;
          if (field === "title") {
            pr.title = "fix: changed admission input";
          } else if (field === "draft") {
            pr.draft = true;
          } else if (field === "base-ref") {
            pr.base.ref = "release";
          } else if (field === "default-branch") {
            pr.base.repo.default_branch = "trunk";
          } else {
            pr.base.repo.id = 2;
          }
          pr.updated_at = new Date(NOW).toISOString();
        }
        return result;
      };
      await h.run();
      assert.ok(changed);
      assert.deepEqual(closed(h), []);
      assert.ok(h.messages.some((message) => message.includes("Candidate changed")));
      h.github.graphql = read;
      await h.run();
      assert.deepEqual(closed(h), [21]);
    });
  }

  for (const label of [
    "hold",
    "r: too-many-prs-override",
    READY,
    "dirty",
    "invalid",
    "trigger-response",
    "status: ⏳ waiting on author",
    "proof: sufficient",
    "triage: blank-template",
    "security",
    "p1",
  ]) {
    for (const phase of ["quota-label", "post-notice-snapshot", "post-notice-retry"]) {
      it(`does not ignore a concurrent ${label} change as cosmetic at ${phase}`, async () => {
        const h = harness(inventory(21));
        let changed = false;
        const relabel = () => {
          changed = true;
          h.state.get(21).pr.labels.push({ name: label });
        };
        if (phase === "quota-label") {
          const read = h.github.rest.issues.getLabel;
          h.github.rest.issues.getLabel = async (params) => {
            if (params.name === "r: too-many-prs") {
              relabel();
            }
            return read(params);
          };
        } else if (phase === "post-notice-retry") {
          let notified = false;
          let reads = 0;
          h.onComment = () => {
            notified = true;
          };
          const read = h.github.rest.pulls.get;
          h.github.rest.pulls.get = async (params) => {
            const result = await read(params);
            if (notified && params.pull_number === 21) {
              reads++;
              if (reads === 1) {
                h.state.get(21).pr.updated_at = new Date(NOW).toISOString();
              } else if (reads === 2) {
                relabel();
              }
            }
            return result;
          };
        } else {
          let notified = false;
          h.onComment = () => {
            notified = true;
          };
          const read = h.github.graphql;
          h.github.graphql = async (query, variables) => {
            if (notified && variables.number === 21 && !changed) {
              relabel();
            }
            return read(query, variables);
          };
        }
        try {
          await h.run();
        } catch (error) {
          assert.match(error.message, /target changed (during response admission|after notice)/);
        }
        assert.ok(changed);
        assert.deepEqual(closed(h), []);
      });
    }
  }
  it("admits 20 total with eight verified handoffs and records the remaining slots", async () => {
    const h = harness(inventory(20, 8));
    await h.run();
    assert.deepEqual(closed(h), []);
    assert.ok(
      h.writes.some((write) => write.body?.includes("12/20 active, 8/10 protected")),
      JSON.stringify({ messages: h.messages, writes: h.writes }),
    );
  });
  for (const action of ["opened", "reopened"]) {
    for (const phase of ["label", "notice"]) {
      it(`settles ${action} admission when synchronize runs after the quota ${phase}`, async () => {
        const h = harness(inventory(21), 21, action);
        const target = h.state.get(21);
        target.pr.head.sha = "c".repeat(40);
        if (action === "reopened") {
          target.pr.updated_at = new Date(NOW).toISOString();
          target.timeline.push({
            id: 900,
            event: "reopened",
            actor: author,
            created_at: target.pr.updated_at,
          });
        }
        h.context.payload.pull_request = structuredClone(target.pr);
        const method = phase === "label" ? "addLabels" : "createComment";
        const writeApi = h.github.rest.issues[method];
        let synchronized = false;
        h.github.rest.issues[method] = async (params) => {
          const result = await writeApi(params);
          if (!synchronized && (phase === "notice" || params.labels.includes("r: too-many-prs"))) {
            synchronized = true;
            await runBarnacleAutoResponse({
              github: h.github,
              core: h.core,
              expectedAppId: 2729701,
              context: {
                repo,
                payload: { action: "synchronize", pull_request: structuredClone(target.pr) },
              },
            });
          }
          return result;
        };
        await h.run();
        assert.ok(synchronized);
        assert.deepEqual(closed(h), [21]);
        assert.ok(
          !h.writes.some((write) => write.method === "unlabel" && write.name === "r: too-many-prs"),
        );
      });
    }
  }
  for (const [count, ready] of [
    [20, 0],
    [21, 1],
    [21, 0],
  ]) {
    for (const held of [false, true]) {
      it(`cleans only the legacy quota label on synchronize with ${count} open, ${ready} ready and held=${held}`, async () => {
        const h = harness(inventory(count, ready), count, "synchronize");
        const target = h.state.get(count);
        target.pr.labels.push({ name: "r: too-many-prs" }, { name: "bug" });
        if (held) {
          target.pr.labels.push({ name: "hold" });
        }
        h.context.payload.pull_request = structuredClone(target.pr);
        await h.run();
        assert.deepEqual(closed(h), []);
        assert.equal(target.comments.length, 0);
        assert.deepEqual(
          h.writes.map((write) => write.method),
          count - ready <= 20 ? ["unlabel"] : [],
        );
        assert.equal(
          target.pr.labels.some((label) => label.name === "r: too-many-prs"),
          count - ready > 20,
        );
        assert.ok(target.pr.labels.some((label) => label.name === "bug"));
        assert.equal(
          target.pr.labels.some((label) => label.name === "hold"),
          held,
        );
      });
    }
  }

  for (const fault of ["incomplete", "unavailable", "changed"]) {
    for (const held of [false, true]) {
      it(`leaves legacy quota cleanup pending on ${fault} inventory with held=${held} and recovers`, async () => {
        const h = harness(inventory(20), 20, "synchronize");
        const target = h.state.get(20);
        target.pr.labels.push({ name: "r: too-many-prs" });
        if (held) {
          target.pr.labels.push({ name: "hold" });
        }
        h.context.payload.pull_request = structuredClone(target.pr);
        const read = h.github.graphql;
        h.github.graphql = async (query, variables) => {
          const response = await read(query, variables);
          if (variables.login) {
            if (fault === "unavailable") {
              throw new Error("Inventory unavailable");
            }
            if (fault === "changed") {
              target.pr.head.sha =
                target.pr.head.sha === "c".repeat(40) ? "d".repeat(40) : "c".repeat(40);
            } else {
              response.user.pullRequests.totalCount++;
            }
          }
          return response;
        };
        await h.run();
        assert.deepEqual(h.writes, []);
        h.github.graphql = read;
        h.context.payload.pull_request = structuredClone(target.pr);
        await h.run();
        assert.deepEqual(
          h.writes.map((write) => write.method),
          ["unlabel"],
        );
        assert.equal(target.comments.length, 0);
        assert.deepEqual(closed(h), []);
        assert.equal(
          target.pr.labels.some((label) => label.name === "hold"),
          held,
        );
      });
    }
  }

  for (const event of ["human", "app", "new-hold"]) {
    it(`preserves the original ${event} moderation event after legacy quota cleanup`, async () => {
      const h = harness(inventory(20), 20, "synchronize");
      const target = h.state.get(20);
      target.pr.title = "Add test coverage";
      target.pr.body = "";
      target.pr.labels.push({ name: "r: too-many-prs" }, { name: "trigger-response" });
      h.context.payload.pull_request = structuredClone(target.pr);
      h.context.payload.sender = event === "app" ? barnacle : author;
      h.github.rest.pulls.listFiles = async () => ({
        data: [
          {
            filename: "src/gateway/example.test.ts",
            status: "modified",
            additions: 1,
            deletions: 0,
          },
        ],
      });
      const remove = h.github.rest.issues.removeLabel;
      h.github.rest.issues.removeLabel = async (params) => {
        const result = await remove(params);
        if (event === "new-hold" && params.name === "r: too-many-prs") {
          target.pr.labels.push({ name: "hold" });
        }
        return result;
      };
      await h.run();
      assert.ok(!target.pr.labels.some((label) => label.name === "r: too-many-prs"));
      assert.deepEqual(
        closed(h),
        event === "human" ? [20] : [],
        JSON.stringify({ writes: h.writes, messages: h.messages }),
      );
      assert.equal(target.comments.length, event === "human" ? 1 : 0);
      if (event === "human") {
        assert.match(target.comments[0].body, /only changes tests without a linked bug/);
      }
      assert.ok(!target.comments.some((comment) => comment.body.includes(" admitted -->")));
      assert.equal(
        target.pr.labels.some((label) => label.name === "trigger-response"),
        event === "new-hold",
      );
      assert.equal(
        target.pr.labels.some((label) => label.name === "hold"),
        event === "new-hold",
      );
      const writes = h.writes.length;
      await h.run();
      assert.equal(h.writes.length, writes);
    });
  }

  for (const receipt of ["valid", "spoofed", "edited", "deleted"]) {
    it(`cleans a settled admission on synchronize only with a ${receipt} receipt`, async () => {
      const h = harness(inventory(20));
      const target = h.state.get(20);
      await h.run();
      assert.match(target.comments[0].body, / admitted -->/);
      if (receipt === "spoofed") {
        target.comments[0].user = author;
      }
      if (receipt === "edited") {
        target.comments[0].updated_at = new Date(NOW + 1000).toISOString();
      }
      if (receipt === "deleted") {
        target.comments = [];
      }
      h.state.set(21, entry(21));
      target.pr.labels.push({ name: "r: too-many-prs" });
      h.context.payload = { action: "synchronize", pull_request: structuredClone(target.pr) };
      const before = h.writes.length;
      await h.run();
      assert.deepEqual(closed(h), []);
      assert.equal(
        target.pr.labels.some((label) => label.name === "r: too-many-prs"),
        receipt !== "valid",
      );
      assert.deepEqual(
        h.writes.slice(before).map((write) => write.method),
        receipt === "valid" ? ["unlabel"] : [],
      );
    });
  }
  it("does not trust an old quota label on synchronize or labeled events", async () => {
    for (const action of ["synchronize", "labeled"]) {
      const h = harness(inventory(21), 1, action);
      h.state.get(1).pr.labels.push({ name: "r: too-many-prs" });
      h.context.payload.label = { name: "r: too-many-prs" };
      await h.run();
      assert.deepEqual(closed(h), []);
    }
  });
  for (const unavailable of [
    "review",
    "checks",
    "policy",
    "policy-recheck",
    "reviewer-authority",
  ]) {
    it(`preserves a within-limit admission when ${unavailable} is initially unavailable`, async () => {
      const h = harness(inventory(20, 1));
      const target = h.state.get(20);
      const opening = structuredClone(h.context.payload);
      const handoff = h.state.get(1);
      const review = handoff.comments[0].body;
      const checks = h.github.rest.checks.listForRef;
      const policy = h.github.request;
      const permission = h.github.rest.repos.getCollaboratorPermissionLevel;
      if (unavailable === "review") {
        handoff.comments[0].body = "Review evidence unavailable";
      } else if (unavailable === "reviewer-authority") {
        handoff.reviews.push({
          id: "unknown-role-review",
          databaseId: 901,
          author: { __typename: "User", id: 900, login: "reviewer" },
          state: "CHANGES_REQUESTED",
          submittedAt: "2026-12-21T00:00:00Z",
          commit: { oid: handoff.pr.head.sha },
        });
        h.github.rest.repos.getCollaboratorPermissionLevel = async (params) => {
          if (params.username === "reviewer") {
            throw Object.assign(new Error("reviewer authority unavailable"), { status: 403 });
          }
          return permission(params);
        };
      } else if (unavailable === "checks") {
        h.github.rest.checks.listForRef = async () => {
          throw new Error("check read unavailable");
        };
      } else {
        let reads = 0;
        h.github.request = async (...args) => {
          reads++;
          if (unavailable === "policy-recheck" && reads % 2 === 1) {
            return policy(...args);
          }
          throw new Error("policy read unavailable");
        };
      }
      const decision = await h.read();
      assert.equal(decision.status, "admit");
      assert.equal(decision.open, 20);
      assert.equal(decision.protected, undefined);
      assert.equal(decision.active, undefined);
      assert.match(decision.reason, /reconciliation/i);
      await h.label();
      assert.ok(h.messages.some((message) => /reconciliation/i.test(message)));
      await h.run();
      assert.deepEqual(closed(h), []);
      assert.equal(target.comments.length, 1);
      assert.match(target.comments[0].body, /episode=initial admitted/);
      assert.match(target.comments[0].body, /20 open PRs/);
      assert.match(target.comments[0].body, /unverified/);
      assert.doesNotMatch(target.comments[0].body, /undefined|0\/10 protected/);
      handoff.comments[0].body = review;
      h.github.rest.checks.listForRef = checks;
      h.github.request = policy;
      h.github.rest.repos.getCollaboratorPermissionLevel = permission;
      const next = entry(21);
      h.state.set(21, next);
      h.context.payload = { action: "opened", pull_request: structuredClone(next.pr) };
      await h.run();
      assert.match(next.comments[0].body, /episode=initial admitted/);
      handoff.pr.labels = [];
      h.context.payload = opening;
      await h.run();
      assert.deepEqual(closed(h), []);
      assert.equal(target.pr.state, "open");
      assert.equal(target.comments.length, 1);
      const overCapacity = entry(22);
      h.state.set(22, overCapacity);
      h.context.payload = { action: "opened", pull_request: structuredClone(overCapacity.pr) };
      await h.run();
      assert.deepEqual(closed(h), [22]);
    });
  }
  for (const [action, incomplete, settled] of ["opened", "reopened"].flatMap((event) =>
    ["inventory", "history"].flatMap((source) =>
      ["receipt", "retained-override"].map((evidence) => [event, source, evidence]),
    ),
  )) {
    it(`reconciles ${action} after incomplete ${incomplete} while a later ${settled} occupies capacity`, async () => {
      const h = harness(inventory(20, 1), 20, action);
      const target = h.state.get(20);
      if (action === "reopened") {
        target.pr.created_at = at(0);
        target.timeline.push({ id: 900, event: "reopened", created_at: at(20), actor: author });
        h.context.payload.pull_request = structuredClone(target.pr);
      }
      const opening = structuredClone(h.context.payload);
      const read = h.github.graphql;
      const comments = h.github.rest.issues.listComments;
      if (incomplete === "inventory") {
        h.github.graphql = async (query, vars) => {
          const result = await read(query, vars);
          if (vars.login) {
            result.user.pullRequests.totalCount++;
          }
          return result;
        };
      } else {
        h.github.rest.issues.listComments = async () => {
          throw new Error("unavailable admission history");
        };
      }
      assert.equal((await h.read()).status, "reconcile");
      await h.run();
      assert.deepEqual(closed(h), []);
      assert.equal(h.writes.length, 0);
      h.github.graphql = read;
      h.github.rest.issues.listComments = comments;
      const next = entry(21);
      h.state.set(21, next);
      if (settled === "receipt") {
        h.context.payload = { action: "opened", pull_request: structuredClone(next.pr) };
        await h.run();
        assert.match(next.comments[0].body, /episode=initial admitted/);
      } else {
        next.pr.labels.push({ name: "r: too-many-prs-override" });
        next.pr.updated_at = at(30);
        next.timeline.push(
          {
            id: 901,
            event: "labeled",
            created_at: at(22),
            actor: author,
            label: { name: "r: too-many-prs-override" },
          },
          { id: 902, event: "reopened", created_at: at(30), actor: author },
        );
        assert.equal(next.comments.length, 0);
      }
      h.state.get(1).pr.labels = [];
      h.state.get(1).timeline.push({
        id: 9999,
        event: "unlabeled",
        label: { name: READY },
        actor: sweeper,
        created_at: new Date(NOW).toISOString(),
      });
      h.context.payload = opening;
      await h.run();
      assert.deepEqual(closed(h), []);
      assert.equal(h.state.get(20).pr.state, "open");
      assert.equal(target.comments.length, 0);
      assert.ok(h.messages.some((message) => /reconciliation/i.test(message)));
      h.state.get(21).pr.state = "closed";
      await h.run();
      assert.ok(
        target.comments[0].body.includes(
          `episode=${action === "opened" ? "initial" : "reopen-900"} admitted`,
        ),
      );
      const later = entry(22);
      h.state.set(22, later);
      h.context.payload = { action: "opened", pull_request: structuredClone(later.pr) };
      await h.run();
      assert.deepEqual(closed(h), [22]);
    });
  }
  for (const action of ["opened", "reopened"]) {
    for (const incomplete of ["inventory", "history"]) {
      it(`reconciles ${action} replay when original protected capacity cannot be disproved after incomplete ${incomplete}`, async () => {
        const h = harness(inventory(21, 1), 21, action);
        const target = h.state.get(21);
        const opened = "2026-12-21T00:00:00Z";
        target.pr.updated_at = opened;
        if (action === "opened") {
          target.pr.created_at = opened;
        } else {
          target.timeline.push({ id: 900, event: "reopened", created_at: opened, actor: author });
        }
        h.context.payload.pull_request = structuredClone(target.pr);
        const opening = structuredClone(h.context.payload);
        const graphql = h.github.graphql;
        const comments = h.github.rest.issues.listComments;
        if (incomplete === "inventory") {
          h.github.graphql = async (query, vars) => {
            const result = await graphql(query, vars);
            if (vars.login) {
              result.user.pullRequests.totalCount++;
            }
            return result;
          };
        } else {
          h.github.rest.issues.listComments = async () => {
            throw new Error("history unavailable");
          };
        }
        await h.run();
        assert.deepEqual(h.writes, []);
        h.github.graphql = graphql;
        h.github.rest.issues.listComments = comments;
        const ready = h.state.get(1);
        ready.pr.labels = [];
        ready.timeline.push({
          id: 901,
          event: "unlabeled",
          label: { name: READY },
          created_at: "2026-12-22T00:00:00Z",
          actor: sweeper,
        });
        target.pr.title = "fix: clarify contribution";
        target.pr.updated_at = "2026-12-22T01:00:00Z";
        await h.run();
        assert.deepEqual(closed(h), []);
        assert.equal(target.pr.state, "open");
        assert.equal(target.comments.length, 0);
        assert.ok(
          h.messages.some((message) => /original.*capacity|capacity.*original/i.test(message)),
        );
        const next = entry(22);
        next.pr.created_at = next.pr.updated_at = "2026-12-23T00:00:00Z";
        h.state.set(22, next);
        h.context.payload = { action: "opened", pull_request: structuredClone(next.pr) };
        await h.run();
        assert.deepEqual(closed(h), [22]);
        h.context.payload = opening;
        await h.run();
        assert.equal(target.pr.state, "open");
        target.pr.updated_at = "2026-12-24T00:00:00Z";
        target.timeline.push({
          id: 902,
          event: "reopened",
          created_at: target.pr.updated_at,
          actor: author,
        });
        h.context.payload = { action: "reopened", pull_request: structuredClone(target.pr) };
        await h.run();
        assert.deepEqual(closed(h), [22, 21]);
      });
    }
  }
  for (const recovered of [false, true]) {
    it(`requires original and current excess after an incomplete opening: recovered=${recovered}`, async () => {
      const h = harness(inventory(21));
      const read = h.github.graphql;
      h.github.graphql = async (query, vars) => {
        const result = await read(query, vars);
        if (vars.login) {
          result.user.pullRequests.totalCount++;
        }
        return result;
      };
      await h.run();
      assert.equal(h.writes.length, 0);
      h.github.graphql = read;
      if (recovered) {
        h.state.get(1).pr.state = "closed";
      }
      await h.run();
      assert.deepEqual(closed(h), recovered ? [] : [21]);
      assert.equal(h.state.get(21).pr.state, recovered ? "open" : "closed");
      if (recovered) {
        assert.match(h.state.get(21).comments[0].body, /episode=initial admitted/);
      }
    });
  }
  for (const history of [
    "removed-before",
    "added-after",
    "same-second",
    "missing-time",
    "missing-id",
    "missing-name",
    "duplicate-id",
    "current-mismatch",
    "missing-reapplication",
    "missing-removal",
    "human-assigned",
    "other-bot-assigned",
    "unknown-actor",
  ]) {
    it(`uses a conservative original-capacity bound with ${history} ready-label history`, async () => {
      const h = harness(inventory(21));
      const target = h.state.get(21);
      target.pr.created_at = target.pr.updated_at = "2026-12-21T00:00:00Z";
      h.context.payload.pull_request = structuredClone(target.pr);
      const earlier = h.state.get(1);
      const assigned = {
        id: 10,
        event: "labeled",
        label: { name: READY },
        actor: sweeper,
        created_at: "2026-12-19T00:00:00Z",
      };
      const removed = {
        id: 11,
        event: "unlabeled",
        label: { name: READY },
        actor: sweeper,
        created_at: "2026-12-20T00:00:00Z",
      };
      earlier.timeline.push(assigned, removed);
      if (history === "added-after") {
        assigned.created_at = "2026-12-22T00:00:00Z";
        removed.created_at = "2026-12-23T00:00:00Z";
      } else if (history === "same-second") {
        removed.created_at = "2026-12-21T00:00:00.500Z";
      } else if (history === "missing-time") {
        removed.created_at = "";
      } else if (history === "missing-id") {
        removed.id = 0;
      } else if (history === "missing-name") {
        removed.label.name = "";
      } else if (history === "duplicate-id") {
        removed.id = assigned.id;
      } else if (history === "current-mismatch") {
        earlier.timeline.pop();
      } else if (history === "missing-reapplication") {
        earlier.timeline.push({ ...removed, id: 12, created_at: "2026-12-22T00:00:00Z" });
      } else if (history === "missing-removal") {
        earlier.timeline.unshift({ ...assigned, id: 9, created_at: "2026-12-18T00:00:00Z" });
      }
      if (["human-assigned", "other-bot-assigned", "unknown-actor"].includes(history)) {
        removed.created_at = "2026-12-22T00:00:00Z";
        assigned.actor =
          history === "human-assigned"
            ? author
            : history === "other-bot-assigned"
              ? { id: 456, type: "Bot" }
              : { id: 0, type: "Bot" };
      }
      const proven = [
        "removed-before",
        "added-after",
        "human-assigned",
        "other-bot-assigned",
      ].includes(history);
      const result = await h.read();
      assert.equal(result.active, 21);
      assert.equal(result.protected, 0);
      assert.equal(result.status, proven ? "restrict" : "reconcile");
      await h.run();
      assert.deepEqual(closed(h), proven ? [21] : []);
      if (!proven) {
        assert.equal(target.comments.length, 0);
        assert.equal(h.writes.length, 0);
      }
    });
  }
  for (const loss of ["deleted", "edited"]) {
    it(`does not allocate an occupied slot after a later receipt is ${loss}`, async () => {
      const h = harness(inventory(20, 1), 20);
      const target = h.state.get(20);
      const opening = structuredClone(h.context.payload);
      const read = h.github.graphql;
      h.github.graphql = async (query, vars) => {
        const result = await read(query, vars);
        if (vars.login) {
          result.user.pullRequests.totalCount++;
        }
        return result;
      };
      await h.run();
      assert.equal(h.writes.length, 0);
      h.github.graphql = read;
      const later = entry(21);
      h.state.set(21, later);
      h.context.payload = { action: "opened", pull_request: structuredClone(later.pr) };
      await h.run();
      assert.match(later.comments[0].body, / admitted -->/);
      if (loss === "deleted") {
        later.comments = [];
        later.deletedComments.push({
          id: "lost-later-receipt",
          createdAt: new Date(NOW + 1000).toISOString(),
          deletedCommentAuthor: { databaseId: barnacle.id },
        });
      } else {
        later.comments[0].body = "Receipt withdrawn.";
        later.comments[0].updated_at = new Date(NOW + 1000).toISOString();
      }
      h.state.get(1).pr.labels = [];
      h.state.get(1).timeline.push({
        id: 999,
        event: "unlabeled",
        label: { name: READY },
        actor: sweeper,
        created_at: new Date(NOW).toISOString(),
      });
      h.context.payload = opening;
      await h.run();
      assert.deepEqual(closed(h), []);
      assert.equal(target.comments.length, 0);
      h.state.get(1).pr.state = "closed";
      await h.run();
      assert.match(target.comments[0].body, /episode=initial admitted/);
    });
  }
  it("does not let unrelated later acknowledgement edit uncertainty consume a slot", async () => {
    const h = harness(inventory(21), 20);
    const later = h.state.get(21);
    later.comments.push({
      id: 901,
      node_id: "unrelated-later-ack",
      user: sweeper,
      performed_via_github_app: { id: 3306130 },
      created_at: at(30),
      updated_at: at(30),
      body: "<!-- clawsweeper-command-ack:123 -->\nPending.",
    });
    later.edits.push({ commentId: 901, editedAt: at(30), editor: { id: 0 } });
    await h.run();
    assert.deepEqual(closed(h), []);
    assert.match(h.state.get(20).comments[0].body, /episode=initial admitted/);
  });
  it("rechecks decisive later admissions even when their metadata timestamp is unchanged", async () => {
    const h = harness(inventory(21), 20);
    const later = h.state.get(21);
    later.pr.updated_at = new Date(NOW).toISOString();
    const read = h.github.graphql;
    let inventories = 0,
      settled = false;
    h.github.graphql = async (query, vars) => {
      if (vars.login && ++inventories === 2) {
        settled = true;
        later.comments.push({
          id: 901,
          node_id: "concurrent-admission",
          user: barnacle,
          performed_via_github_app: { id: 2729701 },
          created_at: new Date(NOW).toISOString(),
          updated_at: new Date(NOW).toISOString(),
          body: "<!-- barnacle-capacity:v1 item=21 episode=initial admitted -->",
        });
      }
      return read(query, vars);
    };
    await h.run();
    assert.ok(settled);
    assert.equal(h.writes.length, 0);
    assert.equal(h.state.get(20).pr.state, "open");
    h.state.get(1).pr.state = "closed";
    await h.run();
    assert.match(h.state.get(20).comments[0].body, /episode=initial admitted/);
  });
  it("does not close from an unverifiable later receipt when its occupancy is decisive", async () => {
    const h = harness(inventory(22, 1), 21);
    const later = h.state.get(22);
    later.comments.push({
      id: 901,
      node_id: "unverifiable-receipt",
      user: barnacle,
      performed_via_github_app: { id: 2729701 },
      created_at: at(30),
      updated_at: at(30),
      body: "<!-- barnacle-capacity:v1 item=22 episode=initial admitted -->",
    });
    later.edits.push({ commentId: 901, editedAt: at(30), editor: { id: 0 } });
    await h.run();
    assert.deepEqual(h.writes, []);
    h.state.get(2).pr.state = "closed";
    await h.run();
    assert.match(h.state.get(21).comments[0].body, /episode=initial admitted/);
  });
  it("does not close a previously admitted PR when protection changes and its event replays", async () => {
    const h = harness(inventory(21, 1));
    await h.run();
    assert.deepEqual(closed(h), [], JSON.stringify(h.messages));
    assert.ok(
      h.writes.some((write) => write.body?.includes(" admitted -->")),
      JSON.stringify({ messages: h.messages, writes: h.writes }),
    );
    h.state.get(1).pr.labels = [];
    await h.label();
    await h.run();
    assert.deepEqual(closed(h), []);
    assert.equal(h.writes.filter((write) => write.method === "comment").length, 1);
    const next = entry(22);
    h.state.set(22, next);
    h.context.payload.pull_request = structuredClone(next.pr);
    await h.run();
    assert.deepEqual(closed(h), [22]);
    assert.equal(h.state.get(21).pr.state, "open");
  });
  for (const mutation of ["deleted", "deleted-barnacle", "edited"]) {
    it(`reconciles a potentially ${mutation} admission receipt without exempting later reopening`, async () => {
      const h = harness(inventory(21, 1));
      const target = h.state.get(21);
      await h.run();
      assert.match(target.comments[0].body, /episode=initial admitted/);
      assert.deepEqual(closed(h), []);
      const receipt = target.comments[0];
      if (mutation.startsWith("deleted")) {
        target.comments = [];
        target.deletedComments.push({
          id: "deleted-receipt",
          createdAt: new Date(NOW + 1000).toISOString(),
          deletedCommentAuthor:
            mutation === "deleted-barnacle" ? { databaseId: barnacle.id } : null,
        });
      } else {
        receipt.updated_at = new Date(NOW + 1000).toISOString();
        receipt.body = "Admission receipt withdrawn.";
      }
      const handoff = h.state.get(1);
      handoff.pr.labels = [];
      handoff.timeline.push({
        id: 900,
        event: "unlabeled",
        label: { name: READY },
        actor: sweeper,
        created_at: new Date(NOW + 1000).toISOString(),
      });
      const decision = await readContributorCapacity({
        github: h.github,
        context: h.context,
        candidate: target.pr,
        now: NOW + 2000,
      });
      assert.equal(decision.status, "reconcile");
      assert.match(decision.reason, /admission.*receipt/i);
      const writes = h.writes.length;
      await h.run();
      assert.equal(h.writes.length, writes);
      assert.equal(target.pr.state, "open");
      target.pr.updated_at = new Date(NOW + 3000).toISOString();
      target.timeline.push({
        id: 901,
        event: "reopened",
        actor: author,
        created_at: target.pr.updated_at,
      });
      h.context.payload = { action: "reopened", pull_request: structuredClone(target.pr) };
      await h.run();
      assert.deepEqual(closed(h), [21]);
    });
  }
  for (const [mutation, action, open] of ["deleted", "edited"].flatMap((change) =>
    ["opened", "reopened"].flatMap((event) => [20, 21].map((count) => [change, event, count])),
  )) {
    it(`reconciles ${mutation} authenticated security protection on ${action} with ${open} open PRs without a label`, async () => {
      const h = harness(inventory(21), 21, action);
      const target = h.state.get(21);
      if (open === 20) {
        h.state.get(1).pr.state = "closed";
      }
      if (action === "reopened") {
        target.pr.updated_at = at(25);
        target.timeline.push({ id: 800, event: "reopened", created_at: at(25), actor: author });
        h.context.payload.pull_request = structuredClone(target.pr);
      }
      target.comments.push({
        id: 901,
        node_id: "security-hold",
        user: sweeper,
        performed_via_github_app: { id: 3306130 },
        created_at: at(action === "reopened" ? 22 : 30),
        updated_at: at(action === "reopened" ? 22 : 30),
        body: `<!-- clawsweeper-security:security-sensitive item=21 sha=${target.pr.head.sha} -->`,
      });
      await h.run();
      assert.deepEqual(closed(h), []);
      assert.ok(!target.comments.some((comment) => comment.body.includes(" admitted -->")));
      const writes = h.writes.length;
      if (mutation === "deleted") {
        target.comments = [];
        target.deletedComments.push({
          id: "removed-security-hold",
          createdAt: at(31),
          deletedCommentAuthor: { databaseId: sweeper.id },
        });
      } else {
        target.comments[0].body = "Security hold withdrawn.";
        target.comments[0].updated_at = at(31);
      }
      await h.run();
      assert.deepEqual(closed(h), []);
      assert.equal(h.writes.length, writes + (open === 20 ? 1 : 0));
      if (open === 20) {
        assert.ok(target.comments.some((comment) => comment.body.includes(" admitted -->")));
      }
      target.pr.updated_at = at(40);
      target.timeline.push({ id: 902, event: "reopened", created_at: at(40), actor: author });
      h.context.payload = { action: "reopened", pull_request: structuredClone(target.pr) };
      await h.run();
      assert.deepEqual(closed(h), open === 21 ? [21] : []);
      if (open === 20) {
        assert.ok(target.comments.some((comment) => comment.body.includes(" admitted -->")));
      }
    });
  }
  for (const [name, identity, blocks] of [
    ["contributor", author.id, false],
    ["other-bot", 789, false],
    ["ClawSweeper", sweeper.id, true],
    ["Barnacle", barnacle.id, true],
    ["other-Barnacle", 264559031, true],
    ["unknown", null, true],
    ["invalid", 0, true],
  ]) {
    it(`classifies deleted ${name} comments only for possible admission loss`, async () => {
      const h = harness(inventory(21));
      h.state.get(21).deletedComments.push({
        id: "deleted-discussion",
        createdAt: at(30),
        deletedCommentAuthor: identity === null ? null : { databaseId: identity },
      });
      await h.run();
      assert.deepEqual(closed(h), blocks ? [] : [21]);
      if (blocks) {
        assert.equal(h.writes.length, 0);
      }
    });
  }
  it("preserves existing unreceipted PRs on activation without admitting new over-capacity work", async () => {
    const h = harness(inventory(21), 21, "synchronize");
    await h.label();
    await h.run();
    assert.deepEqual(closed(h), []);
    assert.ok(!h.writes.some((write) => write.body?.includes(" admitted -->")));
    const next = entry(22);
    h.state.set(22, next);
    h.context.payload = { action: "opened", pull_request: structuredClone(next.pr) };
    await h.run();
    assert.deepEqual(closed(h), [22]);
  });
  for (const [action, open] of ["opened", "reopened"].flatMap((event) =>
    [21, 22].map((count) => [event, count]),
  )) {
    it(`settles ${action} admission when a competing PR closes leaving ${open - 1} open`, async () => {
      const h = harness(inventory(open), open, action);
      const target = h.state.get(open);
      if (action === "reopened") {
        target.pr.updated_at = new Date(NOW).toISOString();
        target.timeline.push({
          id: 900,
          event: "reopened",
          created_at: target.pr.updated_at,
          actor: author,
        });
        h.context.payload.pull_request = structuredClone(target.pr);
      }
      h.onComment = () => {
        h.state.get(open - 1).pr.state = "closed";
      };
      await h.run();
      if (open === 22) {
        assert.deepEqual(closed(h), [22]);
        assert.ok(!target.comments.some((comment) => comment.body.includes(" admitted -->")));
        return;
      }
      assert.deepEqual(closed(h), []);
      assert.ok(!target.pr.labels.some((label) => label.name === "r: too-many-prs"));
      const receipts = target.comments.filter((comment) => comment.body.includes(" admitted -->"));
      assert.equal(receipts.length, 1);
      assert.ok(
        receipts[0].body.includes(
          `episode=${action === "opened" ? "initial" : "reopen-900"} admitted`,
        ),
      );
      assert.ok(receipts[0].body.includes("20/20 active, 0/10 protected"));
      h.onComment = null;
      h.state.get(open - 1).pr.state = "open";
      await h.run();
      assert.deepEqual(closed(h), []);
      assert.equal(target.comments.length, 2);
      assert.ok(!target.pr.labels.some((label) => label.name === "r: too-many-prs"));
    });
  }
  for (const change of ["deleted", "edited"]) {
    it(`withholds closure when the notice is ${change} during the final inventory scan`, async () => {
      const h = harness(inventory(21));
      const target = h.state.get(21);
      const read = h.github.graphql;
      let changed = false;
      h.github.graphql = async (query, vars) => {
        if (vars.login && !changed && h.writes.some((write) => write.method === "comment")) {
          changed = true;
          if (change === "deleted") {
            target.comments = [];
          } else {
            target.comments.at(-1).body = "Quota notice withdrawn.";
          }
        }
        return read(query, vars);
      };
      await assert.rejects(h.run(), /notice|capacity changed/i);
      assert.ok(changed);
      assert.deepEqual(closed(h), []);
      h.github.graphql = read;
      await h.run();
      assert.deepEqual(closed(h), [21]);
      assert.equal(h.writes.filter((write) => write.method === "comment").length, 2);
    });
  }

  for (const kind of ["human-reply", "security-marker"]) {
    it(`preserves ${kind} observed during the final post-notice inventory scan`, async () => {
      const h = harness(inventory(21));
      const read = h.github.graphql;
      let replied = false;
      h.github.graphql = async (query, vars) => {
        if (vars.login && !replied && h.writes.some((write) => write.method === "comment")) {
          replied = true;
          const created_at = new Date().toISOString();
          h.state.get(21).comments.push({
            id: 999,
            node_id: "human-reply",
            user: kind === "human-reply" ? author : sweeper,
            performed_via_github_app: kind === "human-reply" ? undefined : { id: 3306130 },
            created_at,
            updated_at: created_at,
            body:
              kind === "human-reply"
                ? "Please keep this open."
                : `<!-- clawsweeper-security:security-sensitive item=21 sha=${h.state.get(21).pr.head.sha} -->`,
          });
        }
        return read(query, vars);
      };
      await assert.rejects(h.run(), /capacity changed before closure/);
      assert.ok(replied);
      assert.deepEqual(closed(h), []);
    });
  }

  it("keeps uncertain inventories open with a visible reconciliation message", async () => {
    const h = harness(inventory(21));
    const read = h.github.graphql;
    h.github.graphql = async (query, vars) => {
      const result = await read(query, vars);
      if (vars.login) {
        result.user.pullRequests.totalCount++;
      }
      return result;
    };
    await h.run();
    assert.deepEqual(closed(h), []);
    assert.ok(h.messages.some((message) => message.includes("reconciliation")));
  });
  it("paginates the author inventory without search-index counts", async () => {
    const h = harness(inventory(101));
    const decision = await h.read();
    assert.equal(decision.open, 101);
    assert.equal(decision.status, "restrict");
  });
  for (const [action, otherAction] of [
    ["opened", "reopened"],
    ["reopened", "opened"],
    ["reopened", "reopened"],
  ]) {
    it(`does not infer historical order for same-second ${otherAction}/${action} episodes`, async () => {
      const h = harness(inventory(21), 21, action);
      const timestamp = "2026-12-21T00:00:00Z";
      for (const [number, event] of [
        [21, action],
        [20, otherAction],
      ]) {
        const snapshot = h.state.get(number);
        snapshot.pr.updated_at = timestamp;
        if (event === "opened") {
          snapshot.pr.created_at = timestamp;
        } else {
          snapshot.timeline.push({
            id: 900 + number,
            event: "reopened",
            created_at: timestamp,
            actor: author,
          });
        }
      }
      const target = h.state.get(21);
      h.context.payload.pull_request = structuredClone(target.pr);
      assert.equal((await h.read()).status, "reconcile");
      await h.run();
      assert.equal(h.writes.length, 0);
      target.pr.updated_at = "2026-12-21T00:00:01Z";
      target.timeline.push({
        id: 1000,
        event: "reopened",
        created_at: target.pr.updated_at,
        actor: author,
      });
      h.context.payload = { action: "reopened", pull_request: structuredClone(target.pr) };
      await h.run();
      assert.deepEqual(closed(h), [21]);
    });
  }
  it("admits the earlier of simultaneous submissions regardless of event delivery order", async () => {
    for (const order of [
      [20, 21],
      [21, 20],
    ]) {
      const h = harness(inventory(21));
      for (const number of order) {
        h.context.payload.pull_request = structuredClone(h.state.get(number).pr);
        await h.run();
      }
      assert.deepEqual(closed(h), [21]);
      assert.equal(h.state.get(20).pr.state, "open");
    }
  });
  for (const label of ["triage: blank-template", "triage: needs-pr-context"]) {
    it(`decides a reopening after removing ${label}`, async () => {
      const h = harness(inventory(21), 21, "reopened");
      const target = h.state.get(21);
      target.pr.labels.push({ name: label });
      target.pr.updated_at = new Date(NOW).toISOString();
      target.timeline.push({
        id: 900,
        event: "reopened",
        created_at: target.pr.updated_at,
        actor: author,
      });
      h.context.payload.pull_request = structuredClone(target.pr);
      await h.run();
      assert.deepEqual(closed(h), [21]);
      assert.ok(!target.pr.labels.some((item) => item.name === label));
    });
  }
  it("reconciles an unlocked protected reopening without exempting a later episode", async () => {
    const h = harness(inventory(21), 21, "reopened");
    const target = h.state.get(21);
    target.pr.locked = true;
    target.pr.updated_at = at(25);
    target.timeline.push(
      { id: 900, event: "locked", created_at: at(24), actor: author },
      { id: 901, event: "reopened", created_at: at(25), actor: author },
    );
    h.context.payload.pull_request = structuredClone(target.pr);
    await h.run();
    assert.equal(h.writes.length, 0);
    target.pr.locked = false;
    target.timeline.push({ id: 902, event: "unlocked", created_at: at(30), actor: author });
    await h.run();
    assert.equal(h.writes.length, 0);
    target.pr.updated_at = at(40);
    target.timeline.push({ id: 903, event: "reopened", created_at: at(40), actor: author });
    h.context.payload.pull_request = structuredClone(target.pr);
    await h.run();
    assert.deepEqual(closed(h), [21]);
  });
  it("preserves a reopened maintainer-assignment hold after unassignment without exempting a new episode", async () => {
    const h = harness(inventory(21), 21, "reopened");
    const target = h.state.get(21);
    const maintainer = { id: 456, login: "area-maintainer", type: "User" };
    const permissions = h.github.rest.repos.getCollaboratorPermissionLevel;
    h.github.rest.repos.getCollaboratorPermissionLevel = async (params) =>
      params.username === maintainer.login
        ? { data: { permission: "write", user: maintainer } }
        : permissions(params);
    target.pr.assignees = [maintainer];
    target.pr.updated_at = "2026-12-21T00:00:00Z";
    target.timeline.push(
      {
        id: 900,
        event: "assigned",
        created_at: "2026-12-20T00:00:00Z",
        actor: maintainer,
        assignee: maintainer,
      },
      { id: 901, event: "reopened", created_at: target.pr.updated_at, actor: author },
    );
    h.context.payload.pull_request = structuredClone(target.pr);
    await h.run();
    assert.equal(h.writes.length, 0);
    target.pr.assignees = [];
    target.timeline.push({
      id: 902,
      event: "unassigned",
      created_at: "2026-12-22T00:00:00Z",
      actor: maintainer,
      assignee: maintainer,
    });
    await h.run();
    assert.deepEqual(closed(h), []);
    assert.equal(h.writes.length, 0);
    assert.ok(h.messages.some((message) => /assignment/i.test(message)));
    target.pr.updated_at = "2026-12-23T00:00:00Z";
    target.timeline.push({
      id: 903,
      event: "reopened",
      created_at: target.pr.updated_at,
      actor: author,
    });
    h.context.payload.pull_request = structuredClone(target.pr);
    await h.run();
    assert.deepEqual(closed(h), [21]);
  });
  it("ignores an old opened event after a reopen and evaluates the actual reopening", async () => {
    const h = harness(inventory(21), 1);
    h.state.get(1).timeline.push({
      id: 500,
      event: "reopened",
      created_at: new Date(NOW).toISOString(),
      actor: author,
    });
    h.state.get(1).pr.updated_at = new Date(NOW).toISOString();
    await h.run();
    assert.deepEqual(closed(h), []);
    h.context.payload.action = "reopened";
    h.context.payload.pull_request = structuredClone(h.state.get(1).pr);
    await h.run();
    assert.deepEqual(closed(h), [1]);
  });
  for (const label of [
    "r: too-many-prs-override",
    "hold",
    "no-stale",
    "bad-barnacle",
    "maintainer",
  ]) {
    it(`preserves ${label}`, async () => {
      const h = harness(inventory(21));
      h.state.get(21).pr.labels.push({ name: label });
      await h.run();
      assert.deepEqual(closed(h), []);
    });
  }

  for (const action of ["opened", "reopened", "synchronize"]) {
    it(`removes a stale quota label with an override on ${action}`, async () => {
      const h = harness(inventory(21), 21, action);
      const target = h.state.get(21);
      target.pr.labels.push({ name: "r: too-many-prs" }, { name: "r: too-many-prs-override" });
      if (action === "reopened") {
        target.pr.updated_at = new Date(NOW).toISOString();
        target.timeline.push({
          id: 900,
          event: "reopened",
          created_at: target.pr.updated_at,
          actor: author,
        });
      }
      target.timeline.push({
        id: 901,
        event: "labeled",
        label: { name: "r: too-many-prs-override" },
        created_at: new Date(NOW).toISOString(),
        actor: author,
      });
      h.context.payload.pull_request = structuredClone(target.pr);
      await h.run();
      assert.deepEqual(closed(h), []);
      assert.ok(!target.pr.labels.some((label) => label.name === "r: too-many-prs"));
      assert.ok(target.pr.labels.some((label) => label.name === "r: too-many-prs-override"));
      if (action !== "synchronize") {
        assert.equal(
          target.comments.filter((comment) => comment.body.includes(" admitted -->")).length,
          1,
        );
        await h.run();
        assert.equal(
          target.comments.filter((comment) => comment.body.includes(" admitted -->")).length,
          1,
        );
      }
    });
  }
  for (const exemption of ["role", "team", "association", "label", "app"]) {
    for (const action of ["opened", "reopened", "synchronize"]) {
      for (const held of [false, true]) {
        it(`clears stale quota labels for an exempt author via ${exemption} on ${action}, held=${held}`, async () => {
          const h = harness(inventory(21), 21, action);
          const target = h.state.get(21);
          target.pr.labels.push({ name: "r: too-many-prs" }, { name: "scripts" });
          if (exemption === "role") {
            h.github.rest.repos.getCollaboratorPermissionLevel = async () => ({
              data: { permission: "maintain", role_name: "maintain", user: author },
            });
          } else if (exemption === "team") {
            h.github.rest.teams.getMembershipForUserInOrg = async () => ({
              data: { state: "active" },
            });
          } else if (exemption === "association") {
            target.pr.author_association = "MEMBER";
          } else if (exemption === "app") {
            target.pr.user = { id: 456, login: "fixture[bot]", type: "Bot" };
          } else {
            target.pr.labels.push({ name: "maintainer" });
          }
          if (held) {
            target.pr.labels.push({ name: "hold" });
          }
          h.context.payload.pull_request = structuredClone(target.pr);
          const query = h.github.graphql;
          let inventoryReads = 0;
          h.github.graphql = async (text, variables) => {
            if (variables.login) {
              inventoryReads++;
            }
            return query(text, variables);
          };
          await h.run();
          assert.deepEqual(closed(h), []);
          assert.ok(!target.pr.labels.some((label) => label.name === "r: too-many-prs"));
          assert.ok(target.pr.labels.some((label) => label.name === "scripts"));
          assert.deepEqual(
            h.writes.map((write) => write.method),
            ["unlabel"],
          );
          assert.equal(
            target.pr.labels.some((label) => label.name === "hold"),
            held,
          );
          assert.equal(target.comments.length, 0);
          if (exemption === "app") {
            assert.equal(inventoryReads, 0);
          }
          await h.run();
          assert.equal(h.writes.length, 1);
        });
      }
    }
  }

  it("does not turn a bare ready label on a draft into a quota exemption", async () => {
    const h = harness(inventory(21));
    h.state.get(21).pr.draft = true;
    h.state.get(21).pr.labels.push({ name: READY });
    h.state.get(21).timeline.push({
      id: 901,
      event: "labeled",
      label: { name: READY },
      actor: author,
      created_at: at(30),
    });
    await h.run();
    assert.deepEqual(closed(h), [21]);
  });
  it("admits a genuinely ready candidate without treating its label as an override", async () => {
    const items = inventory(20);
    items.push(entry(21, true));
    const h = harness(items);
    await h.run();
    assert.deepEqual(closed(h), []);
    assert.ok(h.writes.some((write) => write.body?.includes("20/20 active, 1/10 protected")));
  });
  for (const open of [30, 31]) {
    it(`bounds a protected reopening that displaces another handoff: ${open} open`, async () => {
      const h = harness(inventory(open, 11), 1, "reopened");
      const s = h.state.get(1);
      s.pr.updated_at = "2026-12-25T00:00:00Z";
      s.timeline.push({ id: 990, event: "reopened", actor: author, created_at: s.pr.updated_at });
      h.context.payload.pull_request = structuredClone(s.pr);
      const decision = await h.read();
      assert.equal(decision.protected, 10);
      assert.equal(decision.active, open - 10);
      assert.equal(decision.status, open === 30 ? "admit" : "restrict");
      await h.run();
      assert.deepEqual(closed(h), open === 30 ? [] : [1]);
      assert.equal(h.state.get(11).pr.state, "open");
    });
  }

  it("does not accept a contributor-authored admission marker", async () => {
    const h = harness(inventory(21));
    h.state.get(21).comments.push({
      id: 998,
      node_id: "spoof",
      user: author,
      performed_via_github_app: { id: 2729701 },
      created_at: at(30),
      updated_at: at(30),
      body: "<!-- barnacle-capacity:v1 item=21 episode=initial admitted -->",
    });
    await h.run();
    assert.deepEqual(closed(h), [21]);
  });
  it("does not infer current proof from a legacy marker and a lingering proof label", () => {
    const s = entry(1, true);
    s.comments[0].body = s.comments[0].body.split("\n").slice(1).join("\n");
    assert.deepEqual(quotaReadiness(s, NOW), {
      state: "unknown",
      reason: "unverified-current-proof",
    });
  });

  it("reconciles a missing required-check policy instead of assuming no checks apply", () => {
    const s = entry(1, true);
    delete s.requiredChecks;
    assert.equal(quotaReadiness(s, NOW).state, "unknown");
  });

  it("leaves the candidate open on incomplete review pagination", async () => {
    const h = harness(inventory(21));
    const read = h.github.graphql;
    h.github.graphql = async (query, vars) => {
      const result = await read(query, vars);
      if (vars.number) {
        result.repository.pullRequest.reviews.pageInfo = {};
      }
      return result;
    };
    await h.run();
    assert.deepEqual(closed(h), []);
    assert.ok(h.messages.some((message) => message.includes("Incomplete review history")));
  });
  it("orders concurrent decisions by admission time rather than event arrival", async () => {
    const h = harness(inventory(21));
    await Promise.all(
      [21, 20].map((number) =>
        runBarnacleAutoResponse({
          github: h.github,
          context: {
            repo,
            payload: { action: "opened", pull_request: structuredClone(h.state.get(number).pr) },
          },
          core: h.core,
          expectedAppId: 2729701,
        }),
      ),
    );
    assert.deepEqual(closed(h), [21]);
    assert.equal(h.state.get(20).pr.state, "open");
  });

  it("reconciles edited proof without requiring an artifact for an accepted waiver", async () => {
    const h = harness(inventory(21, 1));
    const s = h.state.get(1);
    s.pr.body = "Proof is covered by the accepted waiver.";
    s.pr.labels = [{ name: READY }];
    s.bodyEditedAt = "2026-12-19T00:00:00Z";
    assert.equal((await h.read()).status, "admit");
    s.pr.body = "Proof has changed.";
    s.bodyEditedAt = "2026-12-21T00:00:00Z";
    assert.equal((await h.read()).status, "reconcile");
    await h.run();
    assert.deepEqual(closed(h), []);
    assert.ok(h.messages.some((message) => message.includes("proof-edited-after-review")));
    s.comments[0].updated_at = "2026-12-22T00:00:00Z";
    s.comments[0].body = s.comments[0].body.replaceAll("2026-12-20", "2026-12-22");
    assert.equal((await h.read()).status, "admit");
  });

  it("reconciles edits to previously reviewed comment evidence but permits new discussion", async () => {
    for (const comments of ["comments", "reviewComments", "reviews"]) {
      const h = harness(inventory(21, 1));
      const s = h.state.get(1);
      const comment = {
        id: 901,
        node_id: "proof-comment",
        body: "Proof: https://example.test/evidence",
        user: author,
        created_at: "2026-12-21T00:00:00Z",
        updated_at: "2026-12-22T00:00:00Z",
      };
      const evidence =
        comments === "reviews"
          ? {
              id: "proof-review",
              databaseId: 901,
              author: { __typename: "User", ...author },
              state: "COMMENTED",
              commit: { oid: s.pr.head.sha },
              submittedAt: comment.created_at,
              lastEditedAt: comment.updated_at,
            }
          : comment;
      s[comments].push(evidence);
      assert.equal((await h.read()).status, "admit");
      evidence[comments === "reviews" ? "submittedAt" : "created_at"] = "2026-12-19T00:00:00Z";
      assert.equal((await h.read()).status, "reconcile");
      await h.run();
      assert.deepEqual(closed(h), []);
      s.comments[0].updated_at = "2026-12-23T00:00:00Z";
      s.comments[0].body = s.comments[0].body.replaceAll("2026-12-20", "2026-12-23");
      assert.equal((await h.read()).status, "admit");
    }
  });

  for (const [evidence, reviewState] of [
    ["missing", "ready"],
    ["malformed", "ready"],
    ["pre-creation-time", "ready"],
    ["pre-creation-time", "needs-changes"],
    ["pre-creation-time", "different-head"],
    ["future-time", "needs-changes"],
    ["future-time", "different-head"],
    ["early-publication", "needs-changes"],
    ["early-publication", "different-head"],
  ]) {
    it(`reconciles an authenticated handoff with ${evidence} ${reviewState} review evidence`, async () => {
      const h = harness(inventory(21, 1));
      const s = h.state.get(1);
      const review = structuredClone(s.comments[0]);
      if (evidence === "missing") {
        s.comments = [];
      } else if (evidence === "malformed") {
        s.comments[0].body = s.comments[0].body.replace("v=1", "v=unknown");
      } else if (evidence === "early-publication") {
        s.comments[0].updated_at = "2026-12-19T00:00:00Z";
      } else {
        const date = evidence === "future-time" ? "2099-12-20" : "2026-11-30";
        s.comments[0].body = s.comments[0].body.replaceAll("2026-12-20", date);
        s.comments[0].updated_at = `${date}T00:00:00Z`;
      }
      if (reviewState === "needs-changes") {
        s.comments[0].body = s.comments[0].body
          .replace("clawsweeper-verdict:pass", "clawsweeper-verdict:needs-changes")
          .replace("review-state:ready", "review-state:needs-changes");
      } else if (reviewState === "different-head") {
        s.comments[0].body = s.comments[0].body.replaceAll(s.pr.head.sha, "c".repeat(40));
      }
      const reason =
        evidence === "missing" || evidence === "malformed"
          ? "unverified-current-review"
          : "invalid-review-time";
      const result = await h.read();
      assert.equal(result.status, "reconcile");
      assert.ok(result.reason.includes(reason));
      await h.run();
      assert.deepEqual(closed(h), []);
      assert.ok(h.messages.some((message) => message.includes(reason)));
      s.comments = [review];
      assert.equal((await h.read()).status, "admit");
      s.comments[0].body = review.body
        .replace("clawsweeper-verdict:pass", "clawsweeper-verdict:needs-changes")
        .replace("review-state:ready", "review-state:needs-changes");
      assert.equal((await h.read()).status, "restrict");
    });
  }

  for (const history of [
    "missing",
    "removed",
    "invalid-time",
    "pre-creation",
    "future",
    "missing-actor",
  ]) {
    it(`reconciles a ready label with ${history} application history`, async () => {
      const h = harness(inventory(21, 1));
      const s = h.state.get(1);
      const original = structuredClone(s.timeline);
      const assignment = s.timeline[0];
      if (history === "missing") {
        s.timeline = [];
      } else if (history === "removed") {
        assignment.event = "unlabeled";
      } else if (history === "missing-actor") {
        delete assignment.actor;
      } else {
        assignment.created_at =
          history === "invalid-time"
            ? "unavailable"
            : history === "future"
              ? "2099-12-20T00:00:00Z"
              : "2026-11-30T00:00:00Z";
      }
      const reason =
        history === "missing-actor" ? "incomplete-handoff-evidence" : "unverified-handoff";
      const result = await h.read();
      assert.equal(result.status, "reconcile");
      assert.ok(result.reason.includes(reason), result.reason);
      await h.run();
      assert.deepEqual(closed(h), []);
      assert.ok(h.messages.some((message) => message.includes(reason)));
      s.timeline = original;
      assert.equal((await h.read()).status, "admit");
      s.timeline[0].actor = author;
      assert.equal((await h.read()).status, "restrict");
    });
  }

  for (const removeReview of [false, true]) {
    it(`reconciles deleted comments across pages until a refreshed review: removeReview=${removeReview}`, async () => {
      const h = harness(inventory(21, 1));
      const s = h.state.get(1);
      s.pr.labels = [{ name: READY }];
      s.deletedComments = Array.from({ length: 100 }, (_, id) => ({
        id: String(id),
        createdAt: "2026-12-19T00:00:00Z",
      }));
      assert.equal((await h.read()).status, "admit");
      s.deletedComments.push({
        id: "101",
        createdAt: "2026-12-21T00:00:00Z",
        deletedCommentAuthor: { databaseId: author.id },
      });
      const review = s.comments[0];
      if (removeReview) {
        s.comments = [];
      }
      const result = await h.read();
      assert.equal(result.status, "reconcile");
      assert.ok(
        result.reason.includes(
          removeReview ? "review-comment-deleted" : "proof-comment-deleted-after-review",
        ),
      );
      await h.run();
      assert.deepEqual(closed(h), []);
      s.comments = [review];
      s.comments[0].updated_at = "2026-12-22T00:00:00Z";
      s.comments[0].body = s.comments[0].body.replaceAll("2026-12-20", "2026-12-22");
      assert.equal((await h.read()).status, "admit");
    });
  }

  for (const [failure, target] of [
    "unavailable",
    "repeated-cursor",
    "invalid-event",
    "missing-page",
  ].flatMap((mode) => [1, 21].map((number) => [mode, number]))) {
    it(`reconciles incomplete deletion history for #${target}: ${failure}`, async () => {
      const h = harness(inventory(21, target === 1 ? 1 : 0));
      const graphql = h.github.graphql;
      h.github.graphql = async (query, variables) => {
        const result = await graphql(query, variables);
        if (query.includes("timelineItems") && variables.number === target) {
          if (failure === "unavailable") {
            throw new Error("Deletion history unavailable");
          }
          const timeline = result.repository.pullRequest.timelineItems;
          if (failure === "repeated-cursor") {
            timeline.pageInfo = { hasNextPage: true, endCursor: "same" };
          } else if (failure === "invalid-event") {
            timeline.nodes = [{ id: "missing-time" }];
          } else {
            timeline.pageInfo = undefined;
          }
        }
        return result;
      };
      assert.equal((await h.read()).status, "reconcile");
      await h.run();
      assert.deepEqual(closed(h), []);
      h.github.graphql = graphql;
      await h.run();
      assert.deepEqual(closed(h), target === 21 ? [21] : []);
    });
  }

  it("accepts proof waived by an authenticated current-head passing verdict", () => {
    const s = entry(1, true);
    s.pr.labels = [{ name: READY }];
    s.timeline = s.timeline.filter((event) => event.label.name !== PROOF);
    assert.equal(quotaReadiness(s, NOW).state, "ready");
    s.comments[0].body = s.comments[0].body.replace(
      "clawsweeper-verdict:pass",
      "clawsweeper-verdict:needs-changes",
    );
    assert.equal(quotaReadiness(s, NOW).state, "unknown");
  });

  for (const [role, reviewHead, expected] of [
    ["read", HEAD, "admitted"],
    ["write", HEAD, "closed"],
    ["write", "c".repeat(40), "closed"],
    [null, HEAD, "reconcile"],
  ]) {
    it(`uses authenticated ${role ?? "unavailable"} reviewer authority on ${reviewHead.slice(0, 1)}`, async () => {
      const h = harness(inventory(21, 1));
      h.state.get(1).reviews.push({
        id: "review-node",
        databaseId: 9000,
        submittedAt: "2026-12-21T00:00:00Z",
        state: "CHANGES_REQUESTED",
        commit: { oid: reviewHead },
        author: { __typename: "User", id: 900, login: "reviewer" },
      });
      h.github.rest.repos.getCollaboratorPermissionLevel = async ({ username }) => {
        if (username === "reviewer" && role === null) {
          throw Object.assign(new Error("Unavailable"), { status: 403 });
        }
        return {
          data: {
            permission: username === "reviewer" ? role : "read",
            role_name: username === "reviewer" ? role : "read",
            user: { id: username === "reviewer" ? 900 : 123 },
          },
        };
      };
      await h.run();
      assert.deepEqual(closed(h), expected === "closed" ? [21] : []);
      if (expected === "admitted") {
        assert.ok(h.writes.some((write) => write.body?.includes("1/10 protected")));
      }
      if (expected === "reconcile") {
        assert.ok(h.messages.some((message) => message.includes("Incomplete reviewer authority")));
      }
    });
  }
  it("preserves an exempt admission after the override is removed and opened is replayed", async () => {
    const h = harness(inventory(21));
    h.state.get(21).pr.labels.push({ name: "r: too-many-prs-override" });
    await h.run();
    assert.ok(
      h.writes.some((write) => write.body?.includes("existing contributor-capacity override")),
    );
    h.state.get(21).pr.labels = [];
    await h.run();
    assert.deepEqual(closed(h), []);
    assert.equal(h.writes.filter((write) => write.method === "comment").length, 1);
  });
  for (const label of ["hold", "no-stale"]) {
    for (const action of ["opened", "reopened"]) {
      it(`does not turn removed ${label} protection into a permanent ${action} admission`, async () => {
        const h = harness(inventory(21), 21, action);
        const target = h.state.get(21);
        if (action === "reopened") {
          target.pr.updated_at = at(25);
          target.timeline.push({ id: 900, event: "reopened", created_at: at(25), actor: author });
          h.context.payload.pull_request = structuredClone(target.pr);
        }
        target.pr.labels.push({ name: label });
        target.timeline.push({
          id: 901,
          event: "labeled",
          label: { name: label },
          actor: author,
          created_at: action === "reopened" ? at(24) : target.pr.created_at,
        });
        await h.run();
        assert.deepEqual(h.writes, []);
        target.pr.labels = [];
        target.timeline.push({
          id: 902,
          event: "unlabeled",
          label: { name: label },
          actor: author,
          created_at: at(31),
        });
        await h.run();
        assert.deepEqual(closed(h), []);
        assert.equal(target.comments.length, 0);
        target.pr.labels.push({ name: "r: too-many-prs" });
        h.context.payload = { action: "synchronize", pull_request: structuredClone(target.pr) };
        await h.run();
        assert.ok(target.pr.labels.some((item) => item.name === "r: too-many-prs"));
        assert.equal(target.comments.length, 0);
        target.pr.updated_at = at(40);
        target.timeline.push({ id: 903, event: "reopened", created_at: at(40), actor: author });
        h.context.payload = { action: "reopened", pull_request: structuredClone(target.pr) };
        await h.run();
        assert.deepEqual(closed(h), [21]);

        const later = harness(inventory(21), 21, action);
        const pr = later.state.get(21);
        if (action === "reopened") {
          pr.pr.updated_at = at(25);
          pr.timeline.push({ id: 900, event: "reopened", created_at: at(25), actor: author });
          later.context.payload.pull_request = structuredClone(pr.pr);
        }
        const interval = [
          { id: 901, event: "labeled", label: { name: label }, actor: author, created_at: at(30) },
          {
            id: 902,
            event: "unlabeled",
            label: { name: label },
            actor: author,
            created_at: at(31),
          },
        ];
        pr.pr.labels = [{ name: label }];
        pr.timeline.push(structuredClone(interval[0]));
        await later.run();
        assert.deepEqual(later.writes, []);
        pr.pr.labels = [];
        const episodeEvents = pr.timeline.filter((event) => event.event === "reopened");
        for (const events of [
          [interval[1]],
          [interval[0]],
          [interval[0], interval[0], interval[1]],
          [interval[0], { ...interval[1], id: 901 }],
          [interval[0], { ...interval[1], created_at: "9999-01-01T00:00:00Z" }],
          [
            { ...interval[0], created_at: action === "reopened" ? at(25) : pr.pr.created_at },
            interval[1],
          ],
        ]) {
          pr.timeline = [...episodeEvents, ...structuredClone(events)];
          assert.equal((await later.read()).status, "reconcile");
          await later.run();
          assert.deepEqual(later.writes, []);
        }
        pr.timeline = [...episodeEvents, ...structuredClone(interval)];
        assert.equal((await later.read()).status, "restrict");
        await later.run();
        assert.deepEqual(closed(later), [21]);
        assert.ok(!pr.comments.some((comment) => /episode=\S+ admitted/.test(comment.body)));
      });
    }
  }
  it("gives open and reopen workflow runs independent pending concurrency slots", () => {
    const workflow = readFileSync(
      new URL("../../.github/workflows/auto-response.yml", import.meta.url),
      "utf8",
    );
    const group = workflow.split("\n").find((line) => line.trimStart().startsWith("group:"));
    assert.ok(group.includes('contains(fromJSON(\'["opened","reopened"]\'), github.event.action)'));
    assert.ok(group.includes("format('admission-{0}', github.run_id)"));
    assert.ok(
      workflow.includes(
        "cancel-in-progress: ${{ github.event_name == 'pull_request_target' && github.event.action == 'synchronize' }}",
      ),
    );
  });

  it("keeps capacity reporting read-only while Barnacle owns the quota label", async () => {
    const h = harness(inventory(21));
    h.state.get(21).pr.labels.push({ name: "r: too-many-prs" });
    await h.label();
    assert.deepEqual(h.writes, []);
    await runBarnacleAutoResponse({
      github: h.github,
      context: {
        repo,
        payload: {
          action: "labeled",
          label: { name: "r: too-many-prs" },
          pull_request: structuredClone(h.state.get(21).pr),
        },
      },
      core: h.core,
      expectedAppId: 2729701,
    });
    assert.ok(h.state.get(21).pr.labels.some((label) => label.name === "r: too-many-prs"));
    await h.run();
    assert.deepEqual(closed(h), [21]);
    const existing = harness(inventory(21), 1, "synchronize");
    existing.state.get(1).pr.labels.push({ name: "r: too-many-prs" });
    await existing.label();
    assert.deepEqual(existing.writes, []);
    await existing.run();
    assert.deepEqual(existing.state.get(1).pr.labels, [{ name: "r: too-many-prs" }]);
    assert.deepEqual(existing.writes, []);
    assert.deepEqual(closed(existing), []);
    assert.deepEqual(
      existing.writes.filter((write) => write.method === "comment"),
      [],
    );
  });

  for (const action of ["opened", "reopened"]) {
    it(`evaluates the current ${action} episode after a contributor push`, async () => {
      const h = harness(inventory(21), 21, action);
      if (action === "reopened") {
        h.state.get(21).timeline.push({
          id: 901,
          event: "reopened",
          created_at: new Date(NOW).toISOString(),
          actor: author,
        });
        h.context.payload.pull_request.updated_at = new Date(NOW).toISOString();
      }
      h.state.get(21).pr.head.sha = "c".repeat(40);
      h.state.get(21).pr.updated_at = new Date(NOW + 1000).toISOString();
      await h.run();
      assert.deepEqual(closed(h), [21]);
      assert.ok(h.writes.some((write) => write.body?.includes(`head=${"c".repeat(40)}`)));
    });
  }
  it("does not credit another PR's successful CI on the same head", async () => {
    const h = harness(inventory(21, 1));
    h.state.get(1).workflowRuns[0].pull_requests[0].number = 999;
    const result = await h.read();
    assert.equal(result.status, "reconcile");
    assert.ok(result.reason.includes("#1 (unverified-ci-context)"));
    assert.deepEqual(closed(h), []);
  });
  it("does not credit a gate from a different check suite", () => {
    const s = entry(1, true);
    s.runs[0].check_suite.id = 999;
    assert.equal(quotaReadiness(s, NOW).state, "unknown");
  });
  it("requires applicable review and CI after base retargeting, not every main advance", () => {
    const s = entry(1, true);
    s.pr.base.sha = "e".repeat(40);
    assert.equal(quotaReadiness(s, NOW).state, "ready");
    s.pr.base.ref = "release";
    assert.equal(quotaReadiness(s, NOW).state, "unknown");
    s.pr.base.ref = "main";
    s.timeline.push({
      id: 902,
      event: "base_ref_changed",
      created_at: "2026-12-22T00:00:00Z",
      actor: author,
    });
    s.baseChangedAt = Date.parse("2026-12-22T00:00:00Z");
    assert.equal(quotaReadiness(s, NOW).state, "not-ready");
    s.comments[0].updated_at = "2026-12-23T00:00:00Z";
    s.comments[0].body = s.comments[0].body.replaceAll("2026-12-20", "2026-12-23");
    assert.equal(quotaReadiness(s, NOW).state, "unknown");
  });

  for (const event of ["base_ref_changed", "automatic_base_change_succeeded"]) {
    it(`reads paginated retarget issue events: ${event}`, async () => {
      const h = harness(inventory(21, 1));
      const s = h.state.get(1);
      s.workflowRuns[0].pull_requests = [];
      s.issueEvents = Array.from({ length: 100 }, (_, index) => ({
        id: index + 1000,
        event: "mentioned",
        created_at: "2026-12-21T00:00:00Z",
      }));
      s.issueEvents.push({
        id: 1100,
        event: "automatic_base_change_failed",
        created_at: "2026-12-22T00:00:00Z",
      });
      assert.equal((await h.read()).status, "admit");
      s.issueEvents[100].event = event;
      assert.equal((await h.read()).status, "restrict");
      const events = h.github.rest.issues.listEvents;
      h.github.rest.issues.listEvents = async (params) => {
        if (params.page === 2) {
          throw new Error("Retarget history unavailable");
        }
        return events(params);
      };
      assert.equal((await h.read()).status, "reconcile");
      await h.run();
      assert.deepEqual(closed(h), []);
      h.github.rest.issues.listEvents = events;
      s.comments[0].updated_at = "2026-12-23T00:00:00Z";
      s.comments[0].body = s.comments[0].body.replaceAll("2026-12-20", "2026-12-23");
      s.workflowRuns[0].created_at = s.workflowRuns[0].updated_at = "2026-12-23T00:00:00Z";
      s.statuses[0].created_at = "2026-12-23T00:00:00Z";
      assert.equal((await h.read()).status, "reconcile");
      s.statuses.forEach((status) => {
        status.created_at = status.updated_at = "2026-12-23T00:00:00Z";
      });
      assert.equal((await h.read()).status, "admit");
    });
  }

  for (const fault of ["base", "head", "missing-parent", "commit-sha", "unavailable"]) {
    for (const evidence of ["check", "status"]) {
      it(`binds both merge parents before crediting ${evidence}: ${fault}`, async () => {
        const h = harness(inventory(21, 1));
        const s = h.state.get(1);
        if (evidence === "check") {
          s.mergeResults.runs.push(workflowCheck(s, { name: "openclaw/ci-gate", merge: true }));
        } else {
          s.mergeResults.statuses.push({ ...s.statuses[0], id: 900 });
        }
        assert.equal((await h.read()).status, "admit");
        const getCommit = h.github.rest.repos.getCommit;
        s.mergeResults.parents = [{ sha: s.pr.base.sha }, { sha: s.pr.head.sha }];
        if (fault === "base") {
          s.mergeResults.parents[0].sha = "f".repeat(40);
        }
        if (fault === "head") {
          s.mergeResults.parents[1].sha = "f".repeat(40);
        }
        if (fault === "missing-parent") {
          s.mergeResults.parents.pop();
        }
        if (fault === "commit-sha") {
          s.mergeResults.commitSha = "f".repeat(40);
        }
        if (fault === "unavailable") {
          h.github.rest.repos.getCommit = async () => {
            throw new Error("Merge parents unavailable");
          };
        }
        assert.equal((await h.read()).status, "reconcile");
        await h.run();
        assert.deepEqual(closed(h), []);
        assert.ok(!h.writes.some((write) => write.body?.includes(" admitted -->")));
        s.mergeResults.parents = [{ sha: s.pr.base.sha }, { sha: s.pr.head.sha }];
        delete s.mergeResults.commitSha;
        h.github.rest.repos.getCommit = getCommit;
        assert.equal((await h.read()).status, "admit");
        await h.run();
        assert.ok(h.writes.some((write) => write.body?.includes(" admitted -->")));
      });
    }
  }

  it("reads merge parents through the existing read-only client", async () => {
    const h = harness(inventory(21, 1));
    const s = h.state.get(1);
    s.mergeResults.runs.push(workflowCheck(s, { name: "openclaw/ci-gate", merge: true }));
    const read = h.github.rest.repos.getCommit;
    let reads = 0;
    const checksGithub = {
      ...h.github,
      rest: {
        ...h.github.rest,
        repos: {
          ...h.github.rest.repos,
          getCommit: async (params) => {
            reads++;
            return read(params);
          },
        },
      },
    };
    h.github.rest.repos.getCommit = async () => {
      throw new Error("App token has no Contents read permission");
    };
    await runBarnacleAutoResponse({
      github: h.github,
      checksGithub,
      context: h.context,
      core: h.core,
      expectedAppId: 2729701,
    });
    assert.ok(reads > 0);
    assert.deepEqual(closed(h), []);
    assert.ok(h.writes.some((write) => write.body?.includes("1/10 protected")));
  });

  it("accepts a completed workflow failure only when its current required CI gate passes", async () => {
    const h = harness(inventory(21, 1));
    const s = h.state.get(1);
    s.workflowRuns[0].conclusion = "failure";
    s.checkRollup = "FAILURE";
    assert.equal((await h.read()).status, "admit");
    const gate = s.runs.pop();
    assert.equal((await h.read()).status, "reconcile");
    s.workflowRuns[0].conclusion = "action_required";
    const request = h.github.request;
    h.github.request = async () => {
      throw new Error("Policy unavailable during verified approval wait");
    };
    assert.equal((await h.read()).status, "restrict");
    h.github.request = request;
    s.workflowRuns[0].conclusion = "failure";
    s.runs.push(gate);
    gate.conclusion = "failure";
    assert.equal((await h.read()).status, "restrict");
    gate.conclusion = "success";
    s.workflowRuns[0].status = "in_progress";
    assert.equal((await h.read()).status, "restrict");
    s.workflowRuns[0].status = "completed";
    await h.run();
    assert.deepEqual(closed(h), []);
    assert.ok(h.writes.some((write) => write.body?.includes("1/10 protected")));
  });

  for (const failure of [
    "old-attempt",
    "missing-gate",
    "wrong-run",
    "wrong-head",
    "unavailable",
    "duplicate-gate",
    "wrong-link",
    "missing-link",
  ]) {
    it(`reconciles an unverified CI gate attempt on a non-default base: ${failure}`, async () => {
      const h = harness(inventory(21, 1));
      const s = h.state.get(1);
      s.pr.base.ref = "release";
      s.workflowRuns[0].pull_requests[0].base.ref = "release";
      s.statuses = [];
      s.workflowRuns[0].run_attempt = 2;
      const read = h.github.rest.actions.listJobsForWorkflowRunAttempt;
      let verified = false;
      h.github.rest.actions.listJobsForWorkflowRunAttempt = async (params) => {
        const response = await read(params);
        if (verified || (params.attempt_number !== 2 && failure !== "missing-gate")) {
          return response;
        }
        if (failure === "unavailable") {
          throw new Error("Attempt jobs unavailable");
        }
        if (failure === "missing-gate") {
          response.data.jobs = response.data.jobs.filter((job) => job.name !== "openclaw/ci-gate");
          response.data.total_count = response.data.jobs.length;
        } else if (failure === "duplicate-gate") {
          response.data.jobs.push({
            ...response.data.jobs.find((job) => job.name === "openclaw/ci-gate"),
          });
          response.data.total_count = response.data.jobs.length;
        } else {
          for (const job of response.data.jobs) {
            if (failure === "old-attempt") {
              job.run_attempt = 1;
            } else if (failure === "wrong-run") {
              job.run_id = 999;
            } else if (failure === "wrong-link") {
              job.check_run_url = "https://api.github.com/repos/openclaw/openclaw/check-runs/999";
            } else if (failure === "missing-link") {
              delete job.check_run_url;
            } else {
              job.head_sha = "f".repeat(40);
            }
          }
        }
        return response;
      };
      assert.equal((await h.read()).status, "reconcile");
      await h.run();
      assert.deepEqual(closed(h), []);
      assert.ok(!h.writes.some((write) => write.body?.includes(" admitted -->")));
      verified = true;
      await h.run();
      assert.ok(h.writes.some((write) => write.body?.includes(" admitted -->")));
    });
  }

  for (const attempt of ["present", "absent"]) {
    it(`accepts attempt-scoped jobs with a distinct job ID and ${attempt} optional attempt`, async () => {
      const h = harness(inventory(21, 1));
      const s = h.state.get(1);
      s.pr.base.ref = "release";
      s.workflowRuns[0].pull_requests[0].base.ref = "release";
      s.workflowRuns[0].run_attempt = 2;
      s.statuses = [];
      const read = h.github.rest.actions.listJobsForWorkflowRunAttempt;
      const attempts = [];
      h.github.rest.actions.listJobsForWorkflowRunAttempt = async (params) => {
        attempts.push(params.attempt_number);
        const response = await read(params);
        for (const job of response.data.jobs) {
          job.id += 5000;
          if (attempt === "absent") {
            delete job.run_attempt;
          }
        }
        return response;
      };
      assert.equal((await h.read()).status, "admit");
      await h.run();
      assert.deepEqual(closed(h), []);
      assert.ok(h.writes.some((write) => write.body?.includes(" admitted -->")));
      assert.ok(attempts.includes(2));
    });
  }

  for (const source of ["primary", "required-head", "required-merge"]) {
    for (const result of ["queued", "failure"]) {
      it(`orders ${source} by workflow run number when IDs arrive out of order: ${result}`, async () => {
        const h = harness(inventory(21, 1));
        const s = h.state.get(1);
        s.pr.base.ref = "release";
        s.workflowRuns[0].pull_requests[0].base.ref = "release";
        s.statuses = [];
        const merge = source === "required-merge";
        const oldCheck = source === "primary" ? s.runs[0] : workflowCheck(s, { merge });
        const checks = merge ? s.mergeResults.runs : s.runs;
        if (source !== "primary") {
          checks.push(oldCheck);
          h.github.request = async () => ({
            data: [
              {
                type: "required_status_checks",
                parameters: {
                  strict_required_status_checks_policy: false,
                  required_status_checks: [{ context: "extra", integration_id: 15368 }],
                },
              },
            ],
          });
        }
        const oldRun = s.workflowRuns.at(-1);
        oldRun.id = 900;
        oldRun.run_number = 20;
        oldCheck.id = 900;
        assert.equal((await h.read()).status, "admit");
        const newer = {
          ...structuredClone(oldRun),
          id: 2,
          run_number: 21,
          check_suite_id: 902,
          status: result === "queued" ? "queued" : "completed",
          conclusion: result === "queued" ? null : result,
        };
        s.workflowRuns.push(newer);
        const newerCheck = {
          ...structuredClone(oldCheck),
          id: 2,
          check_suite: { id: 902 },
          status: newer.status,
          conclusion: newer.conclusion,
        };
        checks.push(newerCheck);
        assert.equal((await h.read()).status, "restrict");
        newer.status = newerCheck.status = "completed";
        newer.conclusion = newerCheck.conclusion = "success";
        assert.equal((await h.read()).status, "admit");
        delete newer.run_number;
        assert.equal((await h.read()).status, "reconcile");
        await h.run();
        assert.deepEqual(closed(h), []);
        assert.ok(!h.writes.some((write) => write.body?.includes(" admitted -->")));
        newer.run_number = 21;
        await h.run();
        assert.ok(h.writes.some((write) => write.body?.includes(" admitted -->")));
      });
    }
  }

  for (const state of ["failure", "pending"]) {
    it(`uses required test-merge checks rather than a passing head: ${state}`, async () => {
      const h = harness(inventory(21, 1));
      const s = h.state.get(1);
      s.mergeResults.runs.push({
        ...workflowCheck(s, { name: "openclaw/ci-gate", merge: true }),
        status: state === "pending" ? "in_progress" : "completed",
        conclusion: state === "pending" ? null : state,
      });
      assert.equal((await h.read()).status, "restrict");
      s.mergeResults.runs[0].status = "completed";
      s.mergeResults.runs[0].conclusion = "success";
      assert.equal((await h.read()).status, "admit");
      s.runs[0].conclusion = "failure";
      assert.equal((await h.read()).status, "restrict");
    });
  }

  it("uses selected merge results instead of obsolete head status on a non-default base", async () => {
    const h = harness(inventory(21, 1));
    const s = h.state.get(1);
    s.pr.base.ref = "release";
    s.workflowRuns[0].pull_requests[0].base.ref = "release";
    s.issueEvents.push({ id: 900, event: "base_ref_changed", created_at: "2026-12-19T00:00:00Z" });
    s.statuses[0].created_at = "2026-12-18T00:00:00Z";
    s.mergeResults.runs.push(workflowCheck(s, { name: "openclaw/ci-gate", merge: true }));
    assert.equal((await h.read()).status, "admit");
    s.mergeResults.runs[0].conclusion = "failure";
    assert.equal((await h.read()).protected, 0);
    s.mergeResults.runs[0].conclusion = "success";
    s.pr.base.ref = "main";
    s.workflowRuns.forEach((run) => {
      run.pull_requests[0].base.ref = "main";
    });
    assert.equal((await h.read()).status, "reconcile");
  });
  for (const checkPresent of [false, true]) {
    it(`requires current-PR attribution for selected merge gate status: check=${checkPresent}`, async () => {
      const h = harness(inventory(21, 1));
      const s = h.state.get(1);
      s.pr.base.ref = "release";
      s.workflowRuns[0].pull_requests[0].base.ref = "release";
      s.issueEvents.push({
        id: 900,
        event: "base_ref_changed",
        created_at: "2026-12-19T00:00:00Z",
      });
      if (checkPresent) {
        s.mergeResults.runs.push(workflowCheck(s, { name: "openclaw/ci-gate", merge: true }));
      }
      const status = { ...s.statuses[0], id: 902 };
      s.mergeResults.statuses.push(status);
      assert.equal((await h.read()).status, "admit");
      status.description = "PR #999: another pull request";
      assert.equal((await h.read()).status, "reconcile");
      status.description = "PR #1: CI and security review passed";
      status.created_at = "2026-12-18T00:00:00Z";
      assert.equal((await h.read()).status, "reconcile");
      status.created_at = "2026-12-20T00:00:00Z";
      assert.equal((await h.read()).status, "admit");
    });
  }
  it("requires merge statuses as well as checks, and ignores unrelated merge failures", async () => {
    const h = harness(inventory(21, 1));
    const s = h.state.get(1);
    s.mergeResults.runs.push(workflowCheck(s, { name: "openclaw/ci-gate", merge: true }), {
      ...structuredClone(s.runs[0]),
      id: 901,
      head_sha: s.pr.merge_commit_sha,
      name: "optional",
      conclusion: "failure",
    });
    s.mergeResults.statuses.push({ ...structuredClone(s.statuses[0]), id: 902, state: "pending" });
    assert.equal((await h.read()).status, "restrict");
    s.mergeResults.statuses[0].state = "success";
    assert.equal((await h.read()).status, "admit");
    const newer = {
      ...s.mergeResults.statuses[0],
      id: 903,
      context: "OpenClaw/CI-Gate",
      state: "failure",
    };
    s.mergeResults.statuses.push(newer);
    assert.equal((await h.read()).protected, 0);
    newer.state = "success";
    assert.equal((await h.read()).status, "admit");
    s.mergeResults.runs.splice(0, 1);
    assert.equal((await h.read()).status, "admit");
  });

  it("requires retarget freshness for additional merge status-only requirements", async () => {
    const h = harness(inventory(21, 1));
    const s = h.state.get(1);
    s.issueEvents.push({ id: 900, event: "base_ref_changed", created_at: "2026-12-19T00:00:00Z" });
    s.mergeResults.runs.push(workflowCheck(s, { name: "openclaw/ci-gate", merge: true }));
    const request = h.github.request;
    h.github.request = async (route, params) => {
      const result = await request(route, params);
      result.data[0].parameters.required_status_checks.push({
        context: "extra",
        integration_id: null,
      });
      return result;
    };
    const status = {
      ...s.statuses[0],
      id: 902,
      context: "extra",
      created_at: "2026-12-18T00:00:00Z",
    };
    s.mergeResults.statuses.push(status);
    assert.equal((await h.read()).status, "reconcile");
    status.created_at = "2026-12-20T00:00:00Z";
    assert.equal((await h.read()).status, "admit");
    status.state = "pending";
    assert.equal((await h.read()).protected, 0);
    status.state = "success";
    assert.equal((await h.read()).status, "admit");
  });
  it("reads required merge checks beyond the first page", async () => {
    const h = harness(inventory(21, 1));
    const s = h.state.get(1);
    const gate = workflowCheck(s, { name: "openclaw/ci-gate", merge: true });
    s.mergeResults.runs = Array.from({ length: 101 }, (_, index) => ({
      ...gate,
      id: 1000 + index,
      head_sha: s.pr.merge_commit_sha,
      name: index === 100 ? "openclaw/ci-gate" : `optional-${index}`,
      conclusion: "failure",
    }));
    assert.equal((await h.read()).status, "restrict");
    s.mergeResults.runs.at(-1).conclusion = "success";
    assert.equal((await h.read()).status, "admit");
  });

  for (const fault of [
    "unavailable",
    "partial",
    "missing-ref",
    "unknown-mergeability",
    "changed-ref",
  ]) {
    it(`reconciles unverifiable test-merge evidence: ${fault}`, async () => {
      const h = harness(inventory(21, 1));
      const s = h.state.get(1);
      const read = h.github.rest.checks.listForRef;
      h.github.rest.checks.listForRef = async (params) => {
        if (params.ref === s.pr.merge_commit_sha) {
          if (fault === "unavailable") {
            throw new Error("Merge checks unavailable");
          }
          if (fault === "partial") {
            return { data: { total_count: 1, check_runs: [] } };
          }
          if (fault === "changed-ref") {
            s.pr.merge_commit_sha = "f".repeat(40);
          }
        }
        return read(params);
      };
      if (fault === "missing-ref") {
        s.pr.merge_commit_sha = null;
      }
      if (fault === "unknown-mergeability") {
        s.pr.mergeable = null;
      }
      assert.equal((await h.read()).status, "reconcile");
      await h.run();
      assert.deepEqual(closed(h), []);
    });
  }

  it("binds fork CI with an empty PR array through the existing unique-source reader", async () => {
    const h = harness(inventory(21, 1));
    const s = h.state.get(1);
    s.workflowRuns[0].pull_requests = [];
    s.workflowRuns[0].run_number = 10;
    const request = h.github.request;
    h.github.request = async (...args) => {
      const result = await request(...args);
      result.data[0].parameters.required_status_checks.push({
        context: "extra",
        integration_id: 15368,
      });
      return result;
    };
    const extra = {
      ...structuredClone(s.runs[0]),
      id: 900,
      url: "https://api.github.com/repos/openclaw/openclaw/check-runs/900",
      name: "extra",
      pull_requests: [],
    };
    s.runs.push(extra);
    const decision = await h.read();
    assert.equal(decision.status, "admit");
    assert.equal(decision.protected, 1);
    const readJobs = h.github.rest.actions.listJobsForWorkflowRunAttempt;
    let verifiedJob = false;
    let observedJob = false;
    h.github.rest.actions.listJobsForWorkflowRunAttempt = async (params) => {
      const result = await readJobs(params);
      const job = result.data.jobs.find((item) => item.name === "extra");
      if (job) {
        observedJob = true;
        if (!verifiedJob) {
          job.check_run_url = "https://api.github.com/repos/openclaw/openclaw/check-runs/901";
        }
      }
      return result;
    };
    assert.equal((await h.read()).status, "reconcile");
    await h.run();
    assert.deepEqual(closed(h), []);
    assert.ok(!h.writes.some((write) => write.body?.includes(" admitted -->")));
    assert.equal(observedJob, true);
    verifiedJob = true;
    assert.equal((await h.read()).status, "admit");
    const unrelatedSuite = {
      ...structuredClone(s.workflowRuns[0]),
      id: 900,
      run_number: 9,
      workflow_id: 2,
      check_suite_id: 900,
    };
    s.workflowRuns.push(unrelatedSuite);
    extra.check_suite.id = unrelatedSuite.check_suite_id;
    assert.equal((await h.read()).status, "reconcile");
    extra.check_suite.id = s.runs[0].check_suite.id;
    assert.equal((await h.read()).status, "admit");
    const closedOtherBase = structuredClone(s);
    closedOtherBase.pr.number = 999;
    closedOtherBase.pr.state = "closed";
    closedOtherBase.pr.base.ref = "release";
    closedOtherBase.workflowRuns = [];
    closedOtherBase.runs = [];
    closedOtherBase.statuses = [];
    h.state.set(999, closedOtherBase);
    const ambiguous = await h.read();
    assert.equal(ambiguous.status, "reconcile");
    assert.ok(ambiguous.reason.includes("unknown-ci-authorization"));
  });
  for (const status of ["action_required", "queued"]) {
    it(`accepts ref-qualified CI paths and reconciles newer ambiguous CI: ${status}`, async () => {
      const h = harness(inventory(21, 1));
      const s = h.state.get(1);
      s.workflowRuns[0].path += "@refs/pull/1/merge";
      assert.equal((await h.read()).status, "admit");
      s.workflowRuns[0].path = ".github/workflows/ci.yml";
      const other = entry(999);
      other.pr.state = "closed";
      other.pr.head = structuredClone(s.pr.head);
      other.pr.base.ref = "release";
      h.state.set(999, other);
      s.workflowRuns.push({
        ...structuredClone(s.workflowRuns[0]),
        id: 901,
        run_number: 901,
        check_suite_id: 901,
        pull_requests: [],
        created_at: "2026-12-21T00:00:00Z",
        updated_at: "2026-12-21T00:00:00Z",
        status,
        conclusion: status === "action_required" ? "action_required" : null,
      });
      const result = await h.read();
      assert.equal(result.status, "reconcile");
      assert.ok(
        result.reason.includes(
          status === "queued" ? "unverified-ci-context" : "unknown-ci-authorization",
        ),
      );
      await h.run();
      assert.deepEqual(closed(h), []);
      if (status === "queued") {
        const newer = s.workflowRuns.at(-1);
        newer.pull_requests = structuredClone(s.workflowRuns[0].pull_requests);
        assert.equal((await h.read()).status, "restrict");
        newer.status = "completed";
        newer.conclusion = "success";
        s.runs[0].check_suite.id = newer.check_suite_id;
        assert.equal((await h.read()).status, "reconcile");
        s.statuses[0].created_at = newer.updated_at;
        assert.equal((await h.read()).status, "admit");
      }
    });
  }

  for (const label of ["hold", "r: too-many-prs-override"]) {
    for (const sameSecond of [true, false]) {
      for (const removedAfterReopen of [true, false]) {
        it(`preserves ${label} only when it covered the reopened episode: after=${removedAfterReopen}, same-second=${sameSecond}`, async () => {
          const h = harness(inventory(21), 21, "reopened");
          const target = h.state.get(21);
          const reopened = "2026-12-25T00:00:00Z";
          target.pr.updated_at = reopened;
          h.context.payload.pull_request.updated_at = reopened;
          target.timeline.push(
            {
              id: 801,
              event: "labeled",
              label: { name: label },
              actor: author,
              created_at: "2026-12-02T00:00:00Z",
            },
            { id: 802, event: "closed", actor: author, created_at: "2026-12-03T00:00:00Z" },
            { id: 804, event: "reopened", actor: author, created_at: reopened },
          );
          if (removedAfterReopen && label === "hold") {
            target.pr.labels.push({ name: label });
            await h.run();
            assert.deepEqual(h.writes, []);
            target.pr.labels = [];
          }
          target.timeline.push({
            id: removedAfterReopen ? 805 : 803,
            event: "unlabeled",
            label: { name: label },
            actor: author,
            created_at: sameSecond
              ? reopened
              : removedAfterReopen
                ? "2026-12-26T00:00:00Z"
                : "2026-12-24T00:00:00Z",
          });
          await h.run();
          assert.deepEqual(closed(h), removedAfterReopen ? [] : [21]);
        });
      }
    }
  }

  for (const id of [undefined, 0, 804]) {
    it(`reconciles an unordered hold removal at the reopening boundary: ${id}`, async () => {
      const h = harness(inventory(21), 21, "reopened");
      const target = h.state.get(21);
      const reopened = "2026-12-25T00:00:00Z";
      target.pr.updated_at = reopened;
      h.context.payload.pull_request.updated_at = reopened;
      target.timeline.push(
        { id: 804, event: "reopened", actor: author, created_at: reopened },
        { id, event: "unlabeled", label: { name: "hold" }, actor: author, created_at: reopened },
      );
      assert.equal((await h.read()).status, "reconcile");
      await h.run();
      assert.deepEqual(closed(h), []);
      assert.ok(h.messages.some((message) => message.includes("reconciliation")));
      target.timeline.at(-1).id = 803;
      await h.run();
      assert.deepEqual(closed(h), [21]);
    });
  }

  it("recovers a gate omitted by commit-level latest checks from its selected check suite", async () => {
    const h = harness(inventory(21, 1));
    h.github.rest.checks.listForRef = async () => ({ data: { check_runs: [], total_count: 0 } });
    const result = await h.read();
    assert.equal(result.status, "admit");
    assert.equal(result.protected, 1);
  });
  it("does not close when a successful CI run's gate remains missing", async () => {
    const h = harness(inventory(21, 1));
    h.github.rest.checks.listForRef = async () => ({ data: { check_runs: [], total_count: 0 } });
    h.github.rest.checks.listForSuite = async () => ({ data: { check_runs: [], total_count: 0 } });
    await h.run();
    assert.deepEqual(closed(h), []);
    assert.ok(h.messages.some((message) => message.includes("missing-ci-gate-evidence")));
  });
  it("reconciles an incomplete check-suite gate response", async () => {
    const h = harness(inventory(21, 1));
    h.github.rest.checks.listForRef = async () => ({ data: { check_runs: [], total_count: 0 } });
    h.github.rest.checks.listForSuite = async () => ({ data: { check_runs: [], total_count: 1 } });
    const result = await h.read();
    assert.equal(result.status, "reconcile");
    assert.ok(result.reason.includes("Incomplete or unrelated CI gate evidence"));
  });

  for (const source of ["head", "merge", "merge with status"]) {
    it(`does not credit an older Actions suite on ${source}`, async () => {
      const merge = source !== "head";
      const h = harness(inventory(21, 1));
      const s = h.state.get(1);
      h.github.request = async () => ({
        data: [
          {
            type: "required_status_checks",
            parameters: {
              strict_required_status_checks_policy: false,
              required_status_checks: [{ context: "extra", integration_id: 15368 }],
            },
          },
        ],
      });
      const check = workflowCheck(s, { merge });
      const run = s.workflowRuns.at(-1);
      const checks = merge ? s.mergeResults.runs : s.runs;
      if (source === "merge with status") {
        s.mergeResults.statuses.push({
          id: 900,
          context: "extra",
          state: "success",
          creator: { id: 41898282 },
          created_at: "2026-12-20T00:00:00Z",
        });
        assert.equal((await h.read()).status, "admit");
      }
      checks.push(check);
      assert.equal((await h.read()).status, "admit");
      s.workflowRuns.push({
        ...structuredClone(run),
        id: 999,
        run_number: 999,
        check_suite_id: 999,
        event: "workflow_dispatch",
        created_at: "2026-12-22T00:00:00Z",
        updated_at: "2026-12-22T00:00:00Z",
      });
      assert.equal((await h.read()).status, "admit");
      checks.push({
        ...structuredClone(check),
        id: 999,
        check_suite: { id: 999 },
        conclusion: "failure",
      });
      assert.equal((await h.read()).status, "admit");
      s.workflowRuns.at(-1).event = undefined;
      assert.equal((await h.read()).status, "reconcile");
      checks.pop();
      s.workflowRuns.pop();
      s.workflowRuns.push({
        ...structuredClone(run),
        id: 901,
        run_number: 901,
        check_suite_id: 901,
        created_at: "2026-12-21T00:00:00Z",
        updated_at: "2026-12-21T00:00:00Z",
      });
      assert.equal((await h.read()).status, "reconcile");
      const newer = s.workflowRuns.at(-1);
      const association = structuredClone(newer.pull_requests);
      for (const ambiguous of [[], undefined]) {
        newer.pull_requests = ambiguous;
        assert.equal((await h.read()).status, "reconcile");
        await h.run();
        assert.deepEqual(closed(h), []);
      }
      newer.pull_requests = association;
      check.check_suite.id = 901;
      assert.equal((await h.read()).status, "admit");
      check.conclusion = "failure";
      assert.equal((await h.read()).status, "restrict");
      check.conclusion = "success";
      assert.equal((await h.read()).status, "admit");
    });
  }

  it("ignores failing or pending commit checks that are not required for this PR", async () => {
    const h = harness(inventory(21, 1));
    const ready = h.state.get(1);
    ready.checkRollup = "FAILURE";
    ready.runs.push({ ...ready.runs[0], id: 900, name: "manual benchmark", conclusion: "failure" });
    ready.statuses.push({ id: 901, context: "optional preview", state: "pending" });
    await h.run();
    assert.deepEqual(closed(h), []);
    assert.ok(h.writes.some((write) => write.body?.includes("1/10 protected")));
  });
  it("reassesses newly required checks and distinguishes missing, pending and passing", async () => {
    const h = harness(inventory(21, 1));
    h.github.request = async () => ({
      data: [
        {
          type: "required_status_checks",
          parameters: {
            strict_required_status_checks_policy: false,
            required_status_checks: [
              { context: "openclaw/ci-gate", integration_id: 15368 },
              { context: "new-required-check", integration_id: 15368 },
            ],
          },
        },
      ],
    });
    assert.equal((await h.read()).status, "reconcile");
    const check = {
      ...h.state.get(1).runs[0],
      id: 902,
      name: "new-required-check",
      status: "in_progress",
      conclusion: null,
    };
    h.state.get(1).runs.push(check);
    assert.equal((await h.read()).status, "restrict");
    check.status = "completed";
    check.conclusion = "success";
    assert.equal((await h.read()).status, "admit");
  });
  for (const mismatch of ["PR", "base", "time"]) {
    it(`reconciles an additional required check with an unverified ${mismatch}`, async () => {
      const h = harness(inventory(21, 1));
      const s = h.state.get(1);
      h.github.request = async () => ({
        data: [
          {
            type: "required_status_checks",
            parameters: {
              strict_required_status_checks_policy: false,
              required_status_checks: [{ context: "extra", integration_id: 15368 }],
            },
          },
        ],
      });
      s.issueEvents.push({
        id: 901,
        event: "base_ref_changed",
        created_at: "2026-12-19T00:00:00Z",
        actor: author,
      });
      const extra = workflowCheck(s, { suite: 999 });
      s.runs.push(extra);
      assert.equal((await h.read()).status, "admit");
      if (mismatch === "PR") {
        extra.pull_requests[0].number = 999;
      }
      if (mismatch === "base") {
        extra.pull_requests[0].base.ref = "release";
      }
      if (mismatch === "time") {
        extra.started_at = "2026-12-18T00:00:00Z";
      }
      assert.equal((await h.read()).status, "reconcile");
      await h.run();
      assert.deepEqual(closed(h), []);
    });
  }
  it("does not use unbound third-party checks to decide quota readiness", async () => {
    const h = harness(inventory(21, 1));
    const s = h.state.get(1);
    h.github.request = async () => ({
      data: [
        {
          type: "required_status_checks",
          parameters: {
            strict_required_status_checks_policy: false,
            required_status_checks: [{ context: "external", integration_id: 999 }],
          },
        },
      ],
    });
    const check = {
      ...structuredClone(s.runs[0]),
      name: "external",
      id: 900,
      app: { slug: "external-checks", id: 999 },
      check_suite: { id: 900 },
      pull_requests: [],
      started_at: "2026-12-20T00:00:00Z",
    };
    s.runs.push(check);
    for (const conclusion of ["failure", "success"]) {
      check.conclusion = conclusion;
      assert.equal((await h.read()).status, "reconcile");
      await h.run();
      assert.deepEqual(closed(h), []);
    }
    check.pull_requests = structuredClone(s.workflowRuns[0].pull_requests);
    assert.equal((await h.read()).status, "admit");
    const newer = { ...structuredClone(check), id: 901, check_suite: { id: 901 } };
    s.runs.push(newer);
    for (const result of [
      { status: "queued", conclusion: null },
      { status: "completed", conclusion: "failure" },
      { status: "completed", conclusion: "success" },
    ]) {
      Object.assign(newer, result);
      for (const association of [[], undefined]) {
        newer.pull_requests = association;
        assert.equal((await h.read()).status, "reconcile");
        await h.run();
        assert.deepEqual(closed(h), []);
      }
      newer.pull_requests = structuredClone(check.pull_requests);
      for (const startedAt of [null, undefined, "invalid"]) {
        newer.started_at = startedAt;
        assert.equal((await h.read()).status, "reconcile");
        await h.run();
        assert.deepEqual(closed(h), []);
      }
      newer.started_at = check.started_at;
      assert.equal((await h.read()).status, result.conclusion === "success" ? "admit" : "restrict");
      newer.pull_requests[0].base.ref = "release";
      assert.equal((await h.read()).status, "admit");
    }
    newer.pull_requests = structuredClone(check.pull_requests);
    assert.equal((await h.read()).status, "admit");
    newer.conclusion = "failure";
    assert.equal((await h.read()).status, "restrict");
  });

  it("attributes empty fork-check associations through their verified workflow suite", async () => {
    const h = harness(inventory(21, 1));
    const s = h.state.get(1);
    h.github.request = async () => ({
      data: [
        {
          type: "required_status_checks",
          parameters: {
            strict_required_status_checks_policy: false,
            required_status_checks: [{ context: "extra", integration_id: 15368 }],
          },
        },
      ],
    });
    const check = workflowCheck(s);
    check.pull_requests = [];
    s.runs.push(check);
    assert.equal((await h.read()).status, "admit");
    const run = s.workflowRuns.at(-1);
    run.pull_requests = [];
    for (const event of ["push", "pull_request"]) {
      run.event = event;
      assert.equal((await h.read()).status, "reconcile");
      await h.run();
      assert.deepEqual(closed(h), []);
    }
    run.pull_requests = structuredClone(s.workflowRuns[0].pull_requests);
    assert.equal((await h.read()).status, "admit");
    run.pull_requests[0].base.ref = "release";
    assert.equal((await h.read()).status, "reconcile");
    run.head_sha = s.pr.merge_commit_sha;
    check.head_sha = s.pr.merge_commit_sha;
    run.pull_requests = [];
    s.runs.pop();
    s.mergeResults.runs.push(check);
    assert.equal((await h.read()).status, "admit");
  });

  for (const source of ["ruleset", "classic"]) {
    it(`counts a behind PR as active only under strict ${source} policy`, async () => {
      const h = harness(inventory(21, 1));
      const s = h.state.get(1);
      if (source === "ruleset") {
        const request = h.github.request;
        h.github.request = async (...args) => {
          const response = await request(...args);
          response.data[0].parameters.strict_required_status_checks_policy = true;
          return response;
        };
      } else {
        h.classicProtection = true;
        const read = h.github.graphql;
        h.github.graphql = async (query, vars) =>
          vars.branch
            ? {
                rateLimit: { remaining: 5000, cost: 1 },
                repository: {
                  ref: {
                    branchProtectionRule: {
                      requiresConversationResolution: false,
                      requiresCommitSignatures: false,
                      requiresDeployments: false,
                      requiresStatusChecks: true,
                      requiresStrictStatusChecks: true,
                      requiredStatusChecks: [],
                    },
                  },
                },
              }
            : read(query, vars);
      }
      let freshness = "diverged";
      h.github.rest.repos.compareCommitsWithBasehead = async (params) => {
        assert.equal(params.basehead, `${s.pr.base.sha}...${s.pr.head.sha}`);
        return { data: { base_commit: { sha: s.pr.base.sha }, status: freshness } };
      };
      assert.equal((await h.read()).status, "restrict");
      freshness = "ahead";
      assert.equal((await h.read()).status, "admit");
      freshness = "missing";
      assert.equal((await h.read()).status, "reconcile");
      await h.run();
      assert.deepEqual(closed(h), []);
    });
  }

  it("selects the newest applicable required check instead of another PR's newer result", async () => {
    const h = harness(inventory(21, 1));
    const s = h.state.get(1);
    h.github.request = async () => ({
      data: [
        {
          type: "required_status_checks",
          parameters: {
            strict_required_status_checks_policy: false,
            required_status_checks: [{ context: "extra", integration_id: 15368 }],
          },
        },
      ],
    });
    const own = workflowCheck(s, { suite: 999 });
    const other = structuredClone(own);
    other.id = 1000;
    other.url = "https://api.github.com/repos/openclaw/openclaw/check-runs/1000";
    other.check_suite = { id: 1000 };
    other.pull_requests[0].number = 999;
    other.conclusion = "failure";
    s.workflowRuns.push({
      ...structuredClone(s.workflowRuns.at(-1)),
      id: 1000,
      run_number: 1000,
      check_suite_id: 1000,
      pull_requests: structuredClone(other.pull_requests),
    });
    s.runs.push(own, other);
    assert.equal((await h.read()).status, "admit");
    own.conclusion = "failure";
    assert.equal((await h.read()).status, "restrict");
  });
  it("reconciles an additional unbound status even alongside an applicable passing check", async () => {
    const h = harness(inventory(21, 1));
    const s = h.state.get(1);
    h.github.request = async () => ({
      data: [
        {
          type: "required_status_checks",
          parameters: {
            strict_required_status_checks_policy: false,
            required_status_checks: [{ context: "extra", integration_id: null }],
          },
        },
      ],
    });
    s.timeline.push({
      id: 902,
      event: "base_ref_changed",
      actor: author,
      created_at: "2026-12-19T00:00:00Z",
    });
    s.runs.push({ ...s.runs[0], id: 903, name: "extra" });
    assert.equal((await h.read()).status, "admit");
    for (const state of ["failure", "pending", "success"]) {
      s.statuses.push({
        id: 904 + s.statuses.length,
        context: "extra",
        state,
        created_at: "2026-12-18T00:00:00Z",
      });
      assert.equal((await h.read()).status, "reconcile");
      await h.run();
      assert.deepEqual(closed(h), []);
    }
  });

  for (const visibility of ["absent", "unprotected-omitted", "hidden-null", "denied", "unknown"]) {
    it(`distinguishes absent classic policy from unreadable policy: ${visibility}`, async () => {
      const h = harness(inventory(21, 1));
      h.classicProtection = visibility === "unknown" ? undefined : visibility !== "absent";
      if (visibility === "unprotected-omitted") {
        h.github.rest.repos.getBranch = async ({ branch }) => ({
          data: { name: branch, protected: false, protection: {} },
        });
      }
      const read = h.github.graphql;
      h.github.graphql = async (query, vars) => {
        if (vars.branch) {
          if (visibility !== "hidden-null") {
            throw Object.assign(new Error("Classic details unavailable"), { status: 403 });
          }
          return {
            rateLimit: { remaining: 5000, cost: 1 },
            repository: { ref: { branchProtectionRule: null } },
          };
        }
        return read(query, vars);
      };
      assert.equal(
        (await h.read()).status,
        ["absent", "unprotected-omitted"].includes(visibility) ? "admit" : "reconcile",
      );
      await h.run();
      assert.deepEqual(closed(h), []);
    });
  }

  for (const enabled of [true, undefined]) {
    it(`includes classic branch requirements with enabled=${enabled} and rechecks admission`, async () => {
      const h = harness(inventory(21, 1));
      h.classicProtection = true;
      const getBranch = h.github.rest.repos.getBranch;
      h.github.rest.repos.getBranch = async (params) => {
        const response = await getBranch(params);
        if (enabled === undefined) {
          delete response.data.protection.enabled;
        }
        return response;
      };
      const read = h.github.graphql;
      let rule = {
        requiresConversationResolution: false,
        requiresCommitSignatures: false,
        requiresDeployments: false,
        requiresStatusChecks: true,
        requiresStrictStatusChecks: false,
        requiredStatusChecks: [{ context: "classic-check", app: { databaseId: 15368 } }],
      };
      h.github.graphql = async (query, vars) =>
        vars.branch
          ? {
              rateLimit: { remaining: 5000, cost: 1 },
              repository: { ref: { branchProtectionRule: rule } },
            }
          : read(query, vars);
      assert.equal((await h.read()).status, "reconcile");
      const check = {
        ...h.state.get(1).runs[0],
        id: 905,
        name: "classic-check",
        conclusion: "failure",
      };
      h.state.get(1).runs.push(check);
      assert.equal((await h.read()).status, "restrict");
      check.conclusion = "success";
      assert.equal((await h.read()).status, "admit");
      const validBranch = h.github.rest.repos.getBranch;
      for (const branch of [
        null,
        {},
        { name: "other", protected: true },
        { name: "main", protected: "yes" },
        { name: "main", protected: true, protection: { enabled: "yes" } },
        { name: "main", protected: true, protection: { enabled: null } },
      ]) {
        h.github.rest.repos.getBranch = async () => ({ data: branch });
        assert.equal((await h.read()).status, "reconcile");
        await h.run();
        assert.equal(h.writes.length, 0);
      }
      h.github.rest.repos.getBranch = validBranch;
      assert.equal((await h.read()).status, "admit");
      h.state.get(1).runs[0].conclusion = "failure";
      assert.equal((await h.read()).status, "restrict");
      h.state.get(1).runs[0].conclusion = "success";
      rule.requiresDeployments = true;
      assert.equal((await h.read()).status, "reconcile");
      rule.requiresDeployments = false;
      rule.requiresCommitSignatures = true;
      assert.equal((await h.read()).status, "reconcile");
      rule.requiresCommitSignatures = false;
      const classicRule = rule;
      rule = {
        requiresConversationResolution: false,
        requiresCommitSignatures: false,
        requiresDeployments: true,
        requiresStatusChecks: false,
        requiredStatusChecks: null,
      };
      assert.equal((await h.read()).status, "reconcile");
      rule.requiresDeployments = false;
      rule.requiresCommitSignatures = true;
      assert.equal((await h.read()).status, "reconcile");
      rule.requiresCommitSignatures = false;
      assert.equal((await h.read()).status, "admit");
      rule = classicRule;
      let reads = 0;
      h.github.graphql = async (query, vars) => {
        if (vars.branch && ++reads === 2) {
          rule = {
            ...rule,
            requiredStatusChecks: [
              ...rule.requiredStatusChecks,
              { context: "new-classic", app: null },
            ],
          };
        }
        return vars.branch
          ? {
              rateLimit: { remaining: 5000, cost: 1 },
              repository: { ref: { branchProtectionRule: rule } },
            }
          : read(query, vars);
      };
      assert.equal((await h.read()).status, "reconcile");
    });
  }

  for (const incomplete of [
    null,
    {},
    { branchProtectionRule: {} },
    {
      branchProtectionRule: {
        requiresConversationResolution: false,
        requiresStatusChecks: false,
        requiredStatusChecks: null,
      },
    },
    {
      branchProtectionRule: {
        requiresCommitSignatures: false,
        requiresDeployments: false,
        requiresStatusChecks: false,
        requiredStatusChecks: null,
      },
    },
    {
      branchProtectionRule: {
        requiresConversationResolution: false,
        requiresCommitSignatures: false,
        requiresDeployments: false,
        requiresStatusChecks: true,
        requiresStrictStatusChecks: false,
        requiredStatusChecks: [{ context: "extra" }],
      },
    },
  ]) {
    it(`reconciles incomplete classic branch evidence: ${JSON.stringify(incomplete)}`, async () => {
      const h = harness(inventory(21, 1));
      h.classicProtection = true;
      const read = h.github.graphql;
      h.github.graphql = async (query, vars) =>
        vars.branch
          ? { rateLimit: { remaining: 5000, cost: 1 }, repository: { ref: incomplete } }
          : read(query, vars);
      assert.equal((await h.read()).status, "reconcile");
      await h.run();
      assert.deepEqual(closed(h), []);
    });
  }

  for (const merge of [false, "gate", "unrelated"]) {
    it(`admits from both required main head statuses with merge results=${merge}`, async () => {
      const h = harness(inventory(21, 1));
      const handoff = h.state.get(1);
      if (merge) {
        handoff.mergeResults.runs.push(
          workflowCheck(handoff, {
            merge: true,
            name: merge === "gate" ? "openclaw/ci-gate" : "independent-merge-check",
          }),
        );
      }
      assert.equal((await h.read()).status, "admit");
      if (merge === "unrelated") {
        handoff.runs[0].conclusion = "failure";
        assert.equal((await h.read()).status, "restrict");
        handoff.runs[0].conclusion = "success";
      }
      const status = handoff.statuses.find(
        (item) => item.context === "openclaw/schema-floor-review",
      );
      const original = structuredClone(status);
      for (const fault of ["missing", "publisher", "pr", "decision", "run", "future"]) {
        handoff.statuses = handoff.statuses.filter((item) => item.context !== original.context);
        const invalid = structuredClone(original);
        if (fault === "publisher") {
          invalid.creator.id = 123;
        } else if (fault === "pr") {
          invalid.description = "PR #999: No schema floor change requires review";
        } else if (fault === "decision") {
          invalid.description = "PR #1: Unrecognized clearance";
        } else if (fault === "run") {
          invalid.target_url = "https://github.com/openclaw/openclaw/actions/runs/9999";
        } else if (fault === "future") {
          invalid.created_at = "2099-01-01T00:00:00Z";
        }
        if (fault !== "missing") {
          handoff.statuses.push(invalid);
        }
        assert.equal((await h.read()).status, "reconcile", fault);
        await h.run();
        assert.equal(h.writes.length, 0, fault);
        handoff.statuses = handoff.statuses.filter((item) => item.context !== original.context);
        handoff.statuses.push(structuredClone(original));
        assert.equal((await h.read()).status, "admit", fault);
      }
      for (const state of ["pending", "failure", "error"]) {
        handoff.statuses.find((item) => item.context === original.context).state = state;
        const result = await h.read();
        assert.equal(result.protected, 0, state);
        assert.equal(result.status, "restrict", state);
      }
      Object.assign(
        handoff.statuses.find((item) => item.context === original.context),
        original,
      );
      const request = h.github.request;
      h.github.request = async (route, params) => {
        const result = await request(route, params);
        result.data[0].parameters.required_status_checks[1].integration_id = 9999;
        return result;
      };
      assert.equal((await h.read()).status, "reconcile");
      h.github.request = request;
      await h.run();
      assert.deepEqual(closed(h), []);
      assert.match(h.state.get(21).comments[0].body, /20\/20 active, 1\/10 protected/);
    });
  }

  it("reconciles an additional status without PR and base attribution", async () => {
    const h = harness(inventory(21, 1));
    h.github.request = async () => ({
      data: [
        {
          type: "required_status_checks",
          parameters: {
            strict_required_status_checks_policy: false,
            required_status_checks: [{ context: "legacy extra", integration_id: null }],
          },
        },
      ],
    });
    h.state.get(1).statuses.push({
      id: 903,
      context: "legacy extra",
      state: "success",
      created_at: "2026-12-20T00:00:00Z",
    });
    assert.equal((await h.read()).status, "reconcile");
  });
  for (const defaultBranch of ["main", "trunk"]) {
    it(`uses the combined security publisher scope for default branch ${defaultBranch}`, async () => {
      const h = harness(inventory(21, 1));
      const handoff = h.state.get(1);
      handoff.pr.base.repo.default_branch = defaultBranch;
      handoff.pr.base.ref = "release";
      handoff.workflowRuns[0].pull_requests[0].base.ref = "release";
      handoff.statuses = [];
      assert.equal((await h.read()).status, "admit");
      const status = {
        id: 501,
        context: "openclaw/ci-gate",
        state: "success",
        creator: { id: 41898282 },
        created_at: "2026-12-20T00:00:00Z",
        description: "PR #1: required commit status",
      };
      handoff.statuses.push(status);
      for (const state of ["pending", "failure", "error"]) {
        status.state = state;
        assert.equal((await h.read()).protected, 0);
      }
      status.state = "success";
      assert.equal((await h.read()).status, "admit");
      status.description = "PR #999: another pull request";
      assert.equal((await h.read()).status, "reconcile");
      handoff.statuses = [];
      handoff.runs[0].conclusion = "failure";
      assert.equal((await h.read()).protected, 0);
      handoff.runs[0].conclusion = "success";
      const request = h.github.request;
      h.github.request = async (route, params) => {
        const result = await request(route, params);
        result.data[0].parameters.required_status_checks.push({
          context: "release-policy",
          integration_id: 15368,
        });
        return result;
      };
      handoff.runs.push({
        ...structuredClone(handoff.runs[0]),
        id: 502,
        name: "release-policy",
        conclusion: "failure",
      });
      assert.equal((await h.read()).protected, 0);
      handoff.runs.at(-1).conclusion = "success";
      assert.equal((await h.read()).status, "admit");
      handoff.pr.base.ref = defaultBranch;
      handoff.workflowRuns[0].pull_requests[0].base.ref = defaultBranch;
      assert.equal((await h.read()).status, "reconcile");
      handoff.pr.base.ref = "release";
      handoff.workflowRuns[0].pull_requests[0].base.ref = "release";
      await h.run();
      assert.deepEqual(closed(h), []);
      assert.match(h.state.get(21).comments[0].body, /1\/10 protected/);
    });
  }
  it("reconciles missing security publisher scope rather than skipping security", async () => {
    const h = harness(inventory(21, 1));
    h.state.get(1).pr.base.repo.default_branch = "";
    const result = await h.read();
    assert.equal(result.status, "reconcile");
    assert.match(result.reason, /unverified-security-status-scope/);
    await h.run();
    assert.equal(h.writes.length, 0);
    h.state.get(1).pr.base.repo.default_branch = "main";
    await h.run();
    assert.deepEqual(closed(h), []);
    assert.match(h.state.get(21).comments[0].body, /1\/10 protected/);
  });
  it("requires combined security evidence after the selected CI attempt completes", async () => {
    const h = harness(inventory(21, 1));
    const s = h.state.get(1);
    s.workflowRuns[0].run_attempt = 2;
    s.workflowRuns[0].updated_at = "2026-12-21T00:00:00Z";
    s.runs[0].id += 1000;
    assert.equal((await h.read()).status, "reconcile");
    s.statuses[0].created_at = s.workflowRuns[0].updated_at;
    assert.equal((await h.read()).status, "admit");
    s.workflowRuns[0].updated_at = "";
    assert.equal((await h.read()).status, "reconcile");
    s.workflowRuns[0].updated_at = "2026-12-19T00:00:00Z";
    assert.equal((await h.read()).status, "reconcile");
  });
  it("retains the combined CI/security status gate and binds it to the PR", async () => {
    const h = harness(inventory(21, 1));
    const status = h.state.get(1).statuses[0];
    status.state = "pending";
    assert.equal((await h.read()).status, "restrict");
    status.state = "success";
    const newer = { ...status, id: status.id + 1, context: "OPENCLAW/CI-GATE", state: "pending" };
    h.state.get(1).statuses.push(newer);
    assert.equal((await h.read()).protected, 0);
    newer.state = "success";
    assert.equal((await h.read()).status, "admit");
    h.state.get(1).statuses = [status];
    status.description = "PR #999: passed";
    assert.equal((await h.read()).status, "reconcile");
    h.state.get(1).statuses = [];
    assert.equal((await h.read()).status, "reconcile");
  });
  it("reads every branch-rule page and reconciles a missing or changing final page", async () => {
    const h = harness(inventory(21, 1));
    const request = h.github.request;
    const visited = [];
    let mode = "stable";
    h.github.request = async (route, params) => {
      const page = params.page ?? 1;
      visited.push(page);
      if (page === 1) {
        const response = await request(route, params);
        response.data.push(...Array.from({ length: 99 }, () => ({ type: "deletion" })));
        return response;
      }
      assert.equal(params.page, 2);
      if (mode === "unavailable") {
        throw new Error("Final policy page unavailable");
      }
      return {
        data: [
          {
            type: "required_status_checks",
            parameters: {
              strict_required_status_checks_policy: false,
              required_status_checks: [
                {
                  context:
                    mode === "changed" && visited.length > 2 ? "new-policy-check" : "page-two",
                  integration_id: 15368,
                },
              ],
            },
          },
        ],
      };
    };
    const s = h.state.get(1);
    s.runs.push({
      ...structuredClone(s.runs[0]),
      id: 902,
      name: "page-two",
      conclusion: "failure",
    });
    assert.equal((await h.read()).status, "restrict");
    assert.deepEqual(visited, [1, 2, 1, 2]);
    s.runs.at(-1).conclusion = "success";
    assert.equal((await h.read()).status, "admit");
    for (mode of ["unavailable", "changed"]) {
      visited.length = 0;
      assert.equal((await h.read()).status, "reconcile");
      await h.run();
      assert.deepEqual(closed(h), []);
    }
  });

  it("does not guess required checks when the live rules read fails or changes", async () => {
    const h = harness(inventory(21, 1));
    const read = h.github.request;
    h.github.request = async () => {
      throw Object.assign(new Error("Policy unavailable"), { status: 403 });
    };
    assert.equal((await h.read()).status, "reconcile");
    let reads = 0;
    h.github.request = async (...args) => {
      const response = await read(...args);
      if (++reads > 1) {
        response.data[0].parameters.required_status_checks.push({
          context: "new",
          integration_id: null,
        });
      }
      return response;
    };
    const result = await h.read();
    assert.equal(result.status, "reconcile");
    assert.ok(result.reason.includes("policy changed during admission"));
  });
  for (const kind of [
    "ci",
    "head-check",
    "merge-check",
    "merge-status",
    "security-status",
    "required-head-status",
    "schema-status",
  ]) {
    it(`restarts protected priority after required ${kind} recovery without a new review`, async () => {
      const h = harness(inventory(31, 11));
      const s = h.state.get(11);
      const original = "2026-12-19T00:00:00Z";
      const stopped = "2026-12-21T00:00:00Z";
      const resumed = "2026-12-22T00:00:00Z";
      s.timeline.forEach((event) => {
        event.created_at = original;
      });
      s.comments[0].created_at = s.comments[0].updated_at = original;
      s.comments[0].body = s.comments[0].body.replaceAll("2026-12-20T00:00:00Z", original);
      s.workflowRuns[0].created_at = s.workflowRuns[0].updated_at = original;
      s.runs[0].started_at = s.runs[0].completed_at = original;
      s.statuses.forEach((status) => {
        status.created_at = status.updated_at = original;
      });
      let check = s.runs[0];
      if (kind === "schema-status") {
        s.statuses.sort(
          (a, b) =>
            Number(b.context === "openclaw/schema-floor-review") -
            Number(a.context === "openclaw/schema-floor-review"),
        );
      }
      let statuses = s.statuses;
      if (kind === "required-head-status") {
        s.pr.base.ref = "release";
        s.workflowRuns[0].pull_requests[0].base.ref = "release";
      }
      if (kind === "head-check" || kind.startsWith("merge-")) {
        const request = h.github.request;
        h.github.request = async (...args) => {
          const response = await request(...args);
          response.data[0].parameters.required_status_checks.push({
            context: "extra",
            integration_id: kind === "merge-status" ? null : 15368,
          });
          return response;
        };
        for (const item of h.state.values()) {
          if (!item.runs.length) {
            continue;
          }
          if (kind.startsWith("merge-")) {
            item.mergeResults.runs.push(
              workflowCheck(item, {
                suite: 900 + item.pr.number * 10,
                name: "openclaw/ci-gate",
                merge: true,
              }),
            );
          }
          if (kind === "merge-status") {
            item.mergeResults.statuses.push({
              id: 900,
              context: "extra",
              state: "success",
              created_at: item.workflowRuns[0].created_at,
            });
          } else {
            const extra = workflowCheck(item, {
              suite: 901 + item.pr.number * 10,
              merge: kind === "merge-check",
            });
            (kind === "merge-check" ? item.mergeResults.runs : item.runs).push(extra);
          }
        }
        check = kind === "head-check" ? s.runs.at(-1) : s.mergeResults.runs.at(-1);
        statuses = kind === "merge-status" ? s.mergeResults.statuses : s.statuses;
      }
      assert.deepEqual((await h.read()).protectedNumbers, [11, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
      if (kind === "ci") {
        const run = s.workflowRuns[0];
        const readJobs = h.github.rest.actions.listJobsForWorkflowRunAttempt;
        run.run_attempt = 2;
        run.updated_at = stopped;
        h.github.rest.actions.listJobsForWorkflowRunAttempt = async (params) => {
          const response = await readJobs(params);
          if (params.run_id === run.id && params.attempt_number === 2) {
            response.data.jobs = response.data.jobs.filter((job) => job.name !== check.name);
            response.data.total_count = response.data.jobs.length;
          }
          return response;
        };
        assert.equal((await h.read()).status, "reconcile");
        statuses.push({ ...statuses[0], id: 7000, created_at: resumed });
        assert.deepEqual((await h.read()).protectedNumbers, [11, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
        h.github.rest.actions.listJobsForWorkflowRunAttempt = readJobs;
        run.run_attempt = 1;
        run.updated_at = original;
        statuses.pop();
      }
      const combinedRefresh =
        kind === "schema-status"
          ? {
              ...statuses.find((status) => status.context === "openclaw/ci-gate"),
              id: 7999,
              created_at: resumed,
            }
          : undefined;
      if (combinedRefresh) {
        statuses.push(combinedRefresh);
      }
      if (["security-status", "required-head-status", "schema-status"].includes(kind)) {
        const initialization =
          kind === "schema-status"
            ? "Security review has not completed"
            : "CI and security review have not completed";
        const refresh = {
          ...statuses[0],
          id: 8001,
          state: "pending",
          description: `PR #11: ${initialization}`,
          created_at: stopped,
        };
        statuses.push({
          ...refresh,
          id: 8000,
          description:
            kind === "schema-status"
              ? `PR #11: ${initialization}`
              : "PR #11: Review scheduled; CI and security review have not completed",
        });
        assert.deepEqual((await h.read()).protectedNumbers, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
        statuses.push(refresh);
        assert.deepEqual((await h.read()).protectedNumbers, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
        statuses.push({ ...statuses[0], id: 8002, created_at: resumed });
        const refreshed = await h.read();
        assert.deepEqual(
          refreshed.protectedNumbers,
          [11, 1, 2, 3, 4, 5, 6, 7, 8, 9],
          JSON.stringify(refreshed),
        );
        for (const invalidRefresh of [
          { creator: { id: author.id } },
          { description: "PR #999: CI and security review have not completed" },
          { description: "PR #11: Waiting for CI; review updates automatically" },
          { state: "failure" },
          ...(kind === "schema-status"
            ? [
                {
                  state: "success",
                  description: "PR #11: Another maintainer approved the schema change",
                },
              ]
            : []),
          { created_at: "invalid" },
          { created_at: new Date(NOW + 1000).toISOString() },
        ]) {
          statuses[statuses.length - 2] = { ...refresh, ...invalidRefresh };
          assert.deepEqual(
            (await h.read()).protectedNumbers,
            [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
            JSON.stringify(invalidRefresh),
          );
        }
        statuses[statuses.length - 2] = { ...refresh, id: undefined };
        assert.equal((await h.read()).status, "reconcile");
        statuses.splice(-3);
      }
      if (kind.endsWith("status")) {
        statuses.push({ ...statuses[0], id: 9001, state: "failure", created_at: stopped });
      } else {
        check.status = "completed";
        check.conclusion = "failure";
        check.started_at = check.completed_at = stopped;
        if (kind === "ci") {
          s.workflowRuns[0].run_attempt = 2;
          s.workflowRuns[0].updated_at = stopped;
          s.statuses[0].created_at = stopped;
        }
      }
      assert.deepEqual((await h.read()).protectedNumbers, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
      if (kind.endsWith("status")) {
        statuses.push({ ...statuses[0], id: 9002, created_at: resumed });
      } else {
        check.conclusion = "success";
        check.completed_at = resumed;
        if (kind === "ci") {
          s.workflowRuns[0].updated_at = resumed;
          s.statuses[0].created_at = resumed;
        }
      }
      assert.deepEqual((await h.read()).protectedNumbers, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
      if (kind.endsWith("status")) {
        const later = h.state.get(10);
        const laterAt = "2026-12-22T12:00:00Z";
        later.comments[0].created_at = later.comments[0].updated_at = laterAt;
        later.comments[0].body = later.comments[0].body.replaceAll("2026-12-20T00:00:00Z", laterAt);
        later.timeline.forEach((event) => {
          event.created_at = laterAt;
        });
        assert.deepEqual((await h.read()).protectedNumbers, [1, 2, 3, 4, 5, 6, 7, 8, 9, 11]);
        statuses.push({ ...statuses[0], id: 9003, created_at: "2026-12-23T00:00:00Z" });
        if (combinedRefresh) {
          combinedRefresh.created_at = "2026-12-23T00:00:00Z";
        }
        assert.deepEqual((await h.read()).protectedNumbers, [1, 2, 3, 4, 5, 6, 7, 8, 9, 11]);
      }
      h.state.get(1).pr.state = "closed";
      assert.ok((await h.read()).protectedNumbers.includes(11));
      await h.run();
      assert.deepEqual(closed(h), []);
    });
  }

  for (const history of ["retained", "truncated"]) {
    for (const evidence of [
      "body",
      "comment",
      "review-comment",
      "submitted-review",
      "deleted-comment",
    ]) {
      it(`restarts protected priority after reverified ${evidence} proof with ${history} history`, async () => {
        const h = harness(inventory(31, 11));
        const s = h.state.get(11);
        const original = "2026-12-19T00:00:00Z";
        const edited = "2026-12-21T00:00:00Z";
        const reviewed = "2026-12-23T00:00:00Z";
        s.timeline.forEach((event) => {
          event.created_at = original;
        });
        const marker = s.comments[0];
        marker.created_at = marker.updated_at = original;
        marker.body = marker.body.replaceAll("2026-12-20T00:00:00Z", original);
        s.workflowRuns[0].created_at = s.workflowRuns[0].updated_at = original;
        s.runs[0].started_at = s.runs[0].completed_at = original;
        s.statuses.forEach((status) => {
          status.created_at = status.updated_at = original;
        });
        const originalBody = marker.body;
        const publishReview = () => {
          marker.updated_at = reviewed;
          marker.body = originalBody.replaceAll(original, reviewed);
          if (history === "truncated") {
            marker.body = marker.body.replace(
              "source_revision=" + "b".repeat(64) + " -->",
              "source_revision=" + "b".repeat(64) + ` handoff_since=${original} -->`,
            );
          } else {
            marker.body = [
              "<!-- clawsweeper-review-history v=1 total=1 -->",
              `- reviewed ${original} sha ${s.pr.head.sha} :: passed. :: retained`,
              "</details>",
              marker.body,
            ].join("\n");
          }
        };
        publishReview();
        assert.deepEqual((await h.read()).protectedNumbers, [11, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
        marker.body = originalBody;
        marker.updated_at = original;
        if (evidence === "body") {
          s.bodyEditedAt = edited;
        } else if (evidence === "deleted-comment") {
          s.deletedComments.push({
            id: "proof-deletion",
            createdAt: edited,
            deletedCommentAuthor: { __typename: "User", databaseId: author.id },
          });
        } else if (evidence === "submitted-review") {
          s.reviews.push({
            id: "proof-review",
            databaseId: 901,
            author: { __typename: "User", ...author },
            state: "COMMENTED",
            commit: { oid: s.pr.head.sha },
            submittedAt: original,
            lastEditedAt: edited,
          });
        } else {
          s[evidence === "comment" ? "comments" : "reviewComments"].push({
            id: 901,
            node_id: "proof-comment",
            body: "Proof: https://example.test/evidence",
            user: author,
            created_at: original,
            updated_at: edited,
          });
        }
        assert.equal((await h.read()).status, "reconcile");
        publishReview();
        assert.deepEqual((await h.read()).protectedNumbers, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
        h.state.get(1).pr.state = "closed";
        assert.ok((await h.read()).protectedNumbers.includes(11));
        await h.run();
        assert.deepEqual(closed(h), []);
      });
    }
  }

  it("preserves authenticated continuous handoff priority when review history is truncated", async () => {
    const h = harness(inventory(12, 11));
    const s = h.state.get(11);
    const original = "2026-12-19T00:00:00Z";
    const reviewed = "2026-12-23T00:00:00Z";
    s.timeline.forEach((event) => {
      event.created_at = original;
    });
    s.comments[0].created_at = original;
    s.comments[0].updated_at = reviewed;
    s.workflowRuns[0].created_at = s.workflowRuns[0].updated_at = original;
    s.runs[0].started_at = s.runs[0].completed_at = original;
    s.statuses.forEach((status) => {
      status.created_at = status.updated_at = original;
    });
    s.comments[0].body = s.comments[0].body
      .replaceAll("2026-12-20T00:00:00Z", reviewed)
      .replace(
        "source_revision=" + "b".repeat(64) + " -->",
        "source_revision=" + "b".repeat(64) + ` handoff_since=${original} -->`,
      );
    assert.deepEqual((await h.read()).protectedNumbers, [11, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    s.timeline.push({
      id: 900,
      event: "labeled",
      label: { name: "status: ⏳ waiting on author" },
      actor: { ...sweeper },
      created_at: "2026-12-21T00:00:00Z",
    });
    assert.deepEqual((await h.read()).protectedNumbers, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    s.timeline.pop();
    s.timeline.push({
      id: 902,
      event: "head_ref_force_pushed",
      created_at: "2026-12-21T00:00:00Z",
    });
    assert.deepEqual((await h.read()).protectedNumbers, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const confirmation = s.comments[0].body;
    s.comments[0].body = confirmation.replaceAll(reviewed, original);
    s.comments[0].updated_at = original;
    s.timeline.push({
      id: 905,
      event: "head_ref_force_pushed",
      created_at: "2026-12-22T00:00:00Z",
    });
    s.workflowRuns[0].created_at = s.workflowRuns[0].updated_at = reviewed;
    s.statuses[0].created_at = reviewed;
    assert.deepEqual((await h.read()).protectedNumbers, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    assert.equal(quotaReadiness(s, NOW).state, "not-ready");
    s.comments[0].body = confirmation.replaceAll(reviewed, "2026-12-22T00:00:00Z");
    s.comments[0].updated_at = "2026-12-22T00:00:00Z";
    assert.equal(quotaReadiness(s, NOW).state, "not-ready");
    s.comments[0].body = confirmation;
    s.comments[0].updated_at = reviewed;
    assert.equal(quotaReadiness(s, NOW).since, Date.parse(reviewed));
    assert.deepEqual((await h.read()).protectedNumbers, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    s.timeline.splice(-2);
    s.timeline.push(
      {
        id: 903,
        event: "unlabeled",
        label: { name: READY },
        actor: { ...sweeper },
        created_at: "2026-12-21T00:00:00Z",
      },
      {
        id: 904,
        event: "labeled",
        label: { name: READY },
        actor: { ...sweeper },
        created_at: "2026-12-22T00:00:00Z",
      },
    );
    assert.deepEqual((await h.read()).protectedNumbers, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    s.timeline.splice(-2);
    s.issueEvents.push({ id: 901, event: "base_ref_changed", created_at: "2026-12-22T00:00:00Z" });
    s.baseChangedAt = Date.parse("2026-12-22T00:00:00Z");
    s.workflowRuns[0].created_at = s.workflowRuns[0].updated_at = reviewed;
    s.statuses[0].created_at = reviewed;
    assert.equal(quotaReadiness(s, NOW).state, "unknown");
    s.statuses.forEach((status) => {
      status.created_at = status.updated_at = reviewed;
    });
    assert.deepEqual((await h.read()).protectedNumbers, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  for (const interruption of [
    "approved",
    "dismissed",
    "reopened",
    "ready_for_review",
    "status: ⏳ waiting on author",
    "status: 🛠️ actively grinding",
    "status: 📣 needs proof",
    "status: 🔁 re-review loop",
    "status: ⏳ waiting on maintainer",
    "status: needs maintainer proof decision",
    "security-review-required",
    "clawsweeper:needs-security-review",
  ]) {
    it(`restarts protected priority after ${interruption} on the same head`, async () => {
      const h = harness(inventory(12, 11));
      const s = h.state.get(11);
      const original = "2026-12-19T00:00:00Z";
      const stopped = "2026-12-21T00:00:00Z";
      const resumed = "2026-12-22T00:00:00Z";
      s.timeline.forEach((event) => {
        event.created_at = original;
      });
      s.comments[0].created_at = s.comments[0].updated_at = original;
      s.comments[0].body = s.comments[0].body.replaceAll("2026-12-20T00:00:00Z", original);
      s.workflowRuns[0].created_at = s.workflowRuns[0].updated_at = original;
      s.runs[0].started_at = s.runs[0].completed_at = original;
      s.statuses.forEach((status) => {
        status.created_at = status.updated_at = original;
      });
      assert.deepEqual((await h.read()).protectedNumbers, [11, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
      if (["approved", "dismissed"].includes(interruption)) {
        const review = {
          id: "review",
          databaseId: 901,
          author: { __typename: "User", id: 900, login: "reviewer" },
          state: interruption === "dismissed" ? "DISMISSED" : "CHANGES_REQUESTED",
          submittedAt: stopped,
          commit: { oid: s.pr.head.sha },
          lastEditedAt: null,
        };
        s.reviews.push(review);
        if (interruption === "approved") {
          s.reviews.push({
            ...review,
            id: "approval",
            databaseId: 902,
            state: "APPROVED",
            submittedAt: resumed,
          });
        } else {
          s.timeline.push({
            id: 902,
            event: "review_dismissed",
            actor: { ...author },
            dismissed_review: { review_id: 901, state: "changes_requested" },
            created_at: resumed,
          });
        }
        const permission = h.github.rest.repos.getCollaboratorPermissionLevel;
        h.github.rest.repos.getCollaboratorPermissionLevel = async (params) =>
          params.username === "reviewer"
            ? { data: { permission: "write", user: { id: 900 } } }
            : permission(params);
      } else if (["reopened", "ready_for_review"].includes(interruption)) {
        s.timeline.push(
          {
            id: 901,
            event: interruption === "reopened" ? "closed" : "convert_to_draft",
            actor: { ...author },
            created_at: stopped,
          },
          { id: 902, event: interruption, actor: { ...author }, created_at: resumed },
        );
      } else {
        s.timeline.push(
          {
            id: 901,
            event: "labeled",
            label: { name: interruption },
            actor: { ...sweeper },
            created_at: stopped,
          },
          {
            id: 902,
            event: "unlabeled",
            label: { name: interruption },
            actor: { ...sweeper },
            created_at: resumed,
          },
        );
      }
      assert.deepEqual((await h.read()).protectedNumbers, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
      h.state.get(1).pr.state = "closed";
      assert.ok((await h.read()).protectedNumbers.includes(11));
      await h.run();
      assert.deepEqual(closed(h), []);
    });
  }

  it("does not inherit protected-slot priority from reviews before a base retarget", async () => {
    const h = harness(inventory(12, 11));
    const s = h.state.get(1);
    const head = s.pr.head.sha;
    s.comments[0].updated_at = "2026-12-23T00:00:00Z";
    s.comments[0].body = `<!-- clawsweeper-review-history v=1 total=1 -->\n- reviewed 2026-12-20T00:00:00Z sha ${head} :: passed. :: earlier review\n</details>\n${s.comments[0].body.replaceAll("2026-12-20", "2026-12-23")}`;
    assert.equal(quotaReadiness(s, NOW).since, Date.parse("2026-12-20T00:00:00Z"));
    s.timeline.push({
      id: 903,
      event: "base_ref_changed",
      actor: author,
      created_at: "2026-12-22T00:00:00Z",
    });
    s.baseChangedAt = Date.parse("2026-12-22T00:00:00Z");
    s.issueEvents = s.timeline.filter((event) => event.event === "base_ref_changed");
    s.workflowRuns[0].created_at = s.workflowRuns[0].updated_at = "2026-12-23T00:00:00Z";
    s.runs[0].started_at = s.runs[0].completed_at = "2026-12-23T00:00:00Z";
    s.statuses[0].created_at = "2026-12-21T00:00:00Z";
    assert.equal(quotaReadiness(s, NOW).state, "unknown");
    s.statuses[0].created_at = "2026-12-23T00:00:00Z";
    assert.equal(quotaReadiness(s, NOW).state, "unknown");
    s.statuses.forEach((status) => {
      status.created_at = status.updated_at = "2026-12-23T00:00:00Z";
    });
    assert.equal(quotaReadiness(s, NOW).since, Date.parse("2026-12-23T00:00:00Z"));
    assert.deepEqual((await h.read()).protectedNumbers, [2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  });

  for (const field of ["ci", "gate", "combined", "ci-time", "check-time", "future-check-time"]) {
    it(`reconciles incomplete ${field} result fields`, () => {
      const s = entry(1, true);
      if (field === "ci") {
        s.workflowRuns[0].conclusion = null;
      }
      if (field === "gate") {
        s.runs[0].conclusion = null;
      }
      if (field === "combined") {
        delete s.statuses[0].state;
      }
      if (field === "ci-time") {
        delete s.workflowRuns[0].updated_at;
      }
      if (field === "check-time") {
        delete s.runs[0].completed_at;
      }
      if (field === "future-check-time") {
        s.runs[0].completed_at = new Date(NOW + 1000).toISOString();
      }
      assert.equal(quotaReadiness(s, NOW).state, "unknown");
    });
  }

  it("compares same-second review publication at GitHub timestamp precision", async () => {
    const h = harness(inventory(21, 1));
    const s = h.state.get(1);
    s.comments[0].body = s.comments[0].body.replaceAll(
      "2026-12-20T00:00:00Z",
      "2026-12-20T00:00:00.250Z",
    );
    assert.equal((await h.read()).status, "admit");
    s.comments[0].body = s.comments[0].body
      .replaceAll(".250Z", "Z")
      .replaceAll("2026-12-20T00:00:00Z", "2026-12-20T00:00:01Z");
    assert.equal((await h.read()).status, "reconcile");
  });

  for (const merge of [false, true]) {
    for (const fault of [
      "missing",
      "old-attempt",
      "wrong-link",
      "wrong-run",
      "wrong-head",
      "duplicate",
      "pending",
      "unavailable",
    ]) {
      it(`verifies additional ${merge ? "merge" : "head"} Actions checks against the current attempt: ${fault}`, async () => {
        const h = harness(inventory(21, 1));
        const s = h.state.get(1);
        const check = workflowCheck(s, { merge });
        (merge ? s.mergeResults.runs : s.runs).push(check);
        const run = s.workflowRuns.at(-1);
        h.github.request = async () => ({
          data: [
            {
              type: "required_status_checks",
              parameters: {
                strict_required_status_checks_policy: false,
                required_status_checks: [{ context: "extra", integration_id: 15368 }],
              },
            },
          ],
        });
        assert.equal((await h.read()).status, "admit");
        run.run_attempt = 2;
        run.status = "queued";
        run.conclusion = null;
        const read = h.github.rest.actions.listJobsForWorkflowRunAttempt;
        let verified = false;
        let observed = false;
        h.github.rest.actions.listJobsForWorkflowRunAttempt = async (params) => {
          const response = await read(params);
          if (params.run_id !== run.id || params.attempt_number !== 2) {
            return response;
          }
          observed = true;
          if (verified) {
            for (const job of response.data.jobs) {
              job.id += 10000;
              delete job.run_attempt;
            }
            return response;
          }
          if (fault === "unavailable") {
            throw new Error("Current attempt jobs unavailable");
          }
          const job = response.data.jobs.find((item) => item.name === "extra");
          if (fault === "missing") {
            response.data.jobs = response.data.jobs.filter((item) => item !== job);
          } else if (fault === "duplicate") {
            response.data.jobs.push({ ...job });
          } else if (fault === "old-attempt") {
            job.run_attempt = 1;
          } else if (fault === "wrong-link") {
            job.check_run_url = "https://api.github.com/repos/openclaw/openclaw/check-runs/9999";
          } else if (fault === "wrong-run") {
            job.run_id = 9999;
          } else if (fault === "wrong-head") {
            job.head_sha = "f".repeat(40);
          } else {
            job.status = "queued";
            job.conclusion = null;
          }
          response.data.total_count = response.data.jobs.length;
          return response;
        };
        assert.equal((await h.read()).status, "reconcile");
        await h.run();
        assert.deepEqual(closed(h), []);
        assert.ok(!h.writes.some((write) => write.body?.includes(" admitted -->")));
        assert.equal(observed, true);
        verified = true;
        check.status = "queued";
        check.conclusion = null;
        assert.equal((await h.read()).status, "restrict");
        run.status = "completed";
        run.conclusion = "failure";
        check.status = "completed";
        check.conclusion = "failure";
        assert.equal((await h.read()).status, "restrict");
        run.conclusion = "success";
        check.conclusion = "success";
        assert.equal((await h.read()).status, "admit");
        await h.run();
        assert.ok(h.writes.some((write) => write.body?.includes(" admitted -->")));
      });
    }
  }

  for (const source of ["head", "merge", "primary", "primary-non-default"]) {
    for (const conclusion of ["success", "failure"]) {
      it(`retains a verified ${source} check after a completed partial rerun with ${conclusion}`, async () => {
        const h = harness(inventory(21, 1));
        const s = h.state.get(1);
        const primary = source.startsWith("primary");
        const merge = source === "merge";
        if (source === "primary-non-default") {
          s.pr.base.ref = "release";
          s.workflowRuns[0].pull_requests[0].base.ref = "release";
          s.statuses = [];
        }
        const check = primary ? s.runs[0] : workflowCheck(s, { merge });
        if (!primary) {
          (merge ? s.mergeResults.runs : s.runs).push(check);
        }
        const run = s.workflowRuns.at(-1);
        run.run_attempt = 3;
        run.status = "queued";
        run.conclusion = null;
        h.github.request = async () => ({
          data: [
            {
              type: "required_status_checks",
              parameters: {
                strict_required_status_checks_policy: false,
                required_status_checks: [{ context: check.name, integration_id: 15368 }],
              },
            },
          ],
        });
        const read = h.github.rest.actions.listJobsForWorkflowRunAttempt;
        const attempts = [];
        let retained = false;
        let replaced = false;
        let incomplete = false;
        let invalidConclusionAt = 0;
        let joblessAttempt = 0;
        let inventoryAttempt = 0;
        let inventoryFault;
        let inventoryJob;
        let bindingAttempt = 0;
        let bindingFault;
        let omittedConclusion;
        h.github.rest.actions.listJobsForWorkflowRunAttempt = async (params) => {
          const response = await read(params);
          if (params.run_id !== run.id) {
            return response;
          }
          attempts.push(params.attempt_number);
          if (params.attempt_number === 1 || (replaced && params.attempt_number === 3)) {
            for (const job of response.data.jobs) {
              if (job.name === check.name) {
                job.check_run_url = replaced
                  ? "https://api.github.com/repos/openclaw/openclaw/check-runs/1900"
                  : retained
                    ? check.url
                    : "https://api.github.com/repos/openclaw/openclaw/check-runs/9999";
              }
            }
          } else {
            response.data.jobs = response.data.jobs.filter((job) => job.name !== check.name);
            if (incomplete) {
              delete response.data.jobs[0].name;
            }
            if (params.attempt_number === invalidConclusionAt) {
              for (const job of response.data.jobs) {
                job.conclusion = omittedConclusion;
              }
            }
          }
          if (params.attempt_number === bindingAttempt) {
            const sibling = response.data.jobs.find((job) => job.name !== check.name);
            assert.ok(sibling);
            if (bindingFault === "optional-attempt") {
              delete sibling.run_attempt;
            } else if (bindingFault.startsWith("missing-")) {
              delete sibling[bindingFault.slice("missing-".length)];
            } else {
              sibling[bindingFault] =
                bindingFault === "head_sha"
                  ? "f".repeat(40)
                  : bindingFault === "run_attempt"
                    ? params.attempt_number === 3
                      ? 2
                      : 3
                    : run.id + 1;
            }
          }
          if (params.attempt_number === joblessAttempt) {
            response.data.jobs = [];
          }
          response.data.total_count = response.data.jobs.length;
          if (params.attempt_number === inventoryAttempt) {
            if (params.page === 1) {
              inventoryJob = response.data.jobs[0];
            }
            const job = inventoryJob;
            if (inventoryFault === "missing-id") {
              delete job.id;
            } else if (inventoryFault === "excess-jobs") {
              response.data.total_count = 0;
            } else if (inventoryFault === "negative-total") {
              response.data.total_count = -1;
            } else {
              response.data.jobs =
                params.page === 1
                  ? Array.from({ length: 100 }, (_, index) => ({ ...job, id: 90000 + index }))
                  : [{ ...job, id: inventoryFault === "repeated-page" ? 90000 : 90100 }];
              response.data.total_count =
                inventoryFault === "changing-total" && params.page === 1 ? 102 : 101;
            }
          }
          return response;
        };
        assert.equal((await h.read()).status, primary ? "restrict" : "reconcile");
        if (!primary) {
          assert.deepEqual([...new Set(attempts)], [3]);
        }
        run.status = "completed";
        run.conclusion = conclusion;
        assert.equal((await h.read()).status, "reconcile");
        await h.run();
        assert.deepEqual(closed(h), []);
        assert.ok(!h.writes.some((write) => write.body?.includes(" admitted -->")));
        retained = true;
        incomplete = true;
        assert.equal((await h.read()).status, "reconcile");
        incomplete = false;
        for (const invalid of [undefined, null, "", "action_required", "pending", "unrecognized"]) {
          run.conclusion = invalid;
          assert.equal(
            (await h.read()).status,
            primary && invalid === "action_required" ? "restrict" : "reconcile",
            `workflow outcome ${invalid}`,
          );
        }
        run.conclusion = conclusion;
        for (const attempt of [3, 2]) {
          invalidConclusionAt = attempt;
          for (const invalid of [
            undefined,
            null,
            "",
            "action_required",
            "pending",
            "unrecognized",
          ]) {
            omittedConclusion = invalid;
            assert.equal((await h.read()).status, "reconcile", `attempt ${attempt}: ${invalid}`);
            await h.run();
            assert.deepEqual(closed(h), []);
            assert.ok(!h.writes.some((write) => write.body?.includes(" admitted -->")));
          }
        }
        invalidConclusionAt = 0;
        const readAttempt = h.github.rest.actions.getWorkflowRunAttempt;
        let invalidAttempt = 0;
        let workflowFault;
        const workflowAttempts = [];
        h.github.rest.actions.getWorkflowRunAttempt = async (params) => {
          const response = await readAttempt(params);
          if (params.run_id !== run.id) {
            return response;
          }
          workflowAttempts.push(params.attempt_number);
          if (params.attempt_number !== invalidAttempt) {
            return response;
          }
          if (workflowFault === "unavailable") {
            throw new Error("Attempt outcome unavailable");
          }
          if (workflowFault === "missing") {
            return { data: null };
          }
          const historical = response.data;
          if (workflowFault === "status") {
            historical.status = "in_progress";
          } else if (workflowFault.startsWith("wrong-")) {
            const field = workflowFault.slice("wrong-".length);
            historical[field] = typeof historical[field] === "number" ? 999999 : "unrelated";
          } else {
            historical.conclusion =
              workflowFault === "absent"
                ? undefined
                : workflowFault === "null"
                  ? null
                  : workflowFault;
          }
          return response;
        };
        for (const attempt of [2, 1]) {
          invalidAttempt = attempt;
          for (const fault of [
            "unavailable",
            "missing",
            "status",
            "absent",
            "null",
            "",
            "action_required",
            "pending",
            "unrecognized",
            "wrong-id",
            "wrong-run_attempt",
            "wrong-head_sha",
            "wrong-check_suite_id",
            "wrong-workflow_id",
            "wrong-run_number",
            "wrong-event",
          ]) {
            workflowFault = fault;
            assert.equal(
              (await h.read()).status,
              "reconcile",
              `workflow attempt ${attempt}: ${fault}`,
            );
            await h.run();
            assert.deepEqual(closed(h), []);
            assert.ok(!h.writes.some((write) => write.body?.includes(" admitted -->")));
          }
        }
        invalidAttempt = 0;
        for (const attempt of [3, 2]) {
          joblessAttempt = attempt;
          for (const outcome of ["cancelled", "success", "failure"]) {
            run.conclusion = outcome;
            assert.equal(
              (await h.read()).status,
              "reconcile",
              `jobless attempt ${attempt}: ${outcome}`,
            );
            await h.run();
            assert.deepEqual(closed(h), []);
            assert.ok(!h.writes.some((write) => write.body?.includes(" admitted -->")));
          }
        }
        joblessAttempt = 0;
        run.conclusion = conclusion;
        for (const attempt of [3, 2]) {
          inventoryAttempt = attempt;
          for (const fault of [
            "repeated-page",
            "changing-total",
            "missing-id",
            "excess-jobs",
            "negative-total",
          ]) {
            inventoryFault = fault;
            assert.equal((await h.read()).status, "reconcile", `inventory ${attempt}: ${fault}`);
            await h.run();
            assert.deepEqual(closed(h), []);
            assert.ok(!h.writes.some((write) => write.body?.includes(" admitted -->")));
          }
          inventoryFault = "complete";
          assert.equal((await h.read()).status, "admit", `complete inventory ${attempt}`);
        }
        inventoryAttempt = 0;
        const originalCheckId = check.id;
        const originalCheckUrl = check.url;
        for (const attempt of [1, 3]) {
          bindingAttempt = attempt;
          replaced = attempt === 3;
          check.id = replaced ? 1900 : check.id;
          if (replaced) {
            check.url = "https://api.github.com/repos/openclaw/openclaw/check-runs/1900";
          }
          for (const fault of [
            "run_attempt",
            "run_id",
            "head_sha",
            "missing-run_id",
            "missing-head_sha",
          ]) {
            bindingFault = fault;
            assert.equal((await h.read()).status, "reconcile", `sibling ${attempt}: ${fault}`);
            await h.run();
            assert.deepEqual(closed(h), []);
            assert.ok(!h.writes.some((write) => write.body?.includes(" admitted -->")));
          }
          bindingFault = "optional-attempt";
          assert.equal((await h.read()).status, "admit", `optional sibling attempt ${attempt}`);
        }
        bindingAttempt = 0;
        replaced = false;
        check.id = originalCheckId;
        check.url = originalCheckUrl;
        assert.equal((await h.read()).status, "admit");
        assert.ok(attempts.includes(2) && attempts.includes(1));
        assert.ok(workflowAttempts.includes(2) && workflowAttempts.includes(1));
        replaced = true;
        assert.equal((await h.read()).status, "reconcile");
        check.id = 1900;
        check.url = "https://api.github.com/repos/openclaw/openclaw/check-runs/1900";
        check.conclusion = "failure";
        assert.equal((await h.read()).status, "restrict");
        check.conclusion = "success";
        assert.equal((await h.read()).status, "admit");
        await h.run();
        assert.ok(h.writes.some((write) => write.body?.includes(" admitted -->")));
      });
    }
  }

  it("verifies additional gate-suite checks against a newer omitted-job suite", async () => {
    const h = harness(inventory(21, 1));
    const s = h.state.get(1);
    h.github.request = async () => ({
      data: [
        {
          type: "required_status_checks",
          parameters: {
            strict_required_status_checks_policy: false,
            required_status_checks: [
              { context: "openclaw/ci-gate", integration_id: 15368 },
              { context: "extra", integration_id: 15368 },
            ],
          },
        },
      ],
    });
    s.runs.push({ ...structuredClone(s.runs[0]), id: 900, name: "extra" });
    assert.equal((await h.read()).status, "admit");
    s.workflowRuns.push({
      ...structuredClone(s.workflowRuns[0]),
      id: 901,
      run_number: 901,
      check_suite_id: 901,
      created_at: "2026-12-21T00:00:00Z",
      conclusion: "skipped",
    });
    assert.equal((await h.read()).status, "reconcile");
    s.workflowRuns.pop();
    assert.equal((await h.read()).status, "admit");
  });

  for (const emptyAssociation of [false, true]) {
    it(`keeps the verified primary gate across a passive skipped suite with ${emptyAssociation ? "unique-source" : "explicit"} PR association`, async () => {
      const h = harness(inventory(21, 1));
      const s = h.state.get(1);
      if (emptyAssociation) {
        s.workflowRuns[0].pull_requests = [];
      }
      assert.equal((await h.read()).status, "admit");
      const check = workflowCheck(s, { name: "openclaw/ci-gate", suite: 901 });
      s.workflowRuns.at(-1).created_at = "2026-12-21T00:00:00Z";
      s.workflowRuns.at(-1).conclusion = "skipped";
      assert.equal((await h.read()).status, "admit");
      s.workflowRuns.at(-1).conclusion = "success";
      assert.equal((await h.read()).status, "reconcile");
      await h.run();
      assert.deepEqual(closed(h), []);
      assert.ok(!h.writes.some((write) => write.body?.includes(" admitted -->")));
      s.runs.push(check);
      const completed = "2026-12-21T00:00:00Z";
      s.workflowRuns.at(-1).updated_at = completed;
      check.started_at = check.completed_at = completed;
      s.statuses[0].created_at = completed;
      assert.equal((await h.read()).status, "admit");
      await h.run();
      assert.ok(h.writes.some((write) => write.body?.includes(" admitted -->")));
    });
  }

  it("ignores a delayed wholly skipped run but not a newer runnable CI attempt", async () => {
    const h = harness(inventory(21, 1));
    const s = h.state.get(1);
    const newer = {
      ...structuredClone(s.workflowRuns[0]),
      id: 999,
      run_number: 999,
      check_suite_id: 999,
      created_at: "2026-12-21T00:00:00Z",
      conclusion: "skipped",
    };
    s.workflowRuns.push(newer);
    assert.equal((await h.read()).status, "admit");
    await h.run();
    assert.deepEqual(closed(h), []);
    assert.ok(h.writes.some((write) => write.body?.includes(" admitted -->")));
    assert.equal(quotaReadiness(s, NOW).state, "ready");
    newer.event = "workflow_dispatch";
    newer.conclusion = "failure";
    assert.equal(quotaReadiness(s, NOW).state, "ready");
    delete newer.event;
    assert.equal(quotaReadiness(s, NOW).state, "unknown");
    newer.event = "pull_request";
    newer.check_suite_id = 999;
    newer.status = "in_progress";
    newer.conclusion = null;
    assert.equal(quotaReadiness(s, NOW).state, "not-ready");
    newer.status = "completed";
    newer.conclusion = "failure";
    assert.equal(quotaReadiness(s, NOW).state, "unknown");
    s.runs[0].check_suite.id = newer.check_suite_id;
    const jobs = s.requiredCheckJobs.get(`${s.workflowRuns[0].id}:1`);
    jobs[0].run_id = newer.id;
    s.requiredCheckJobs.set(`${newer.id}:1`, jobs);
    newer.updated_at = newer.created_at;
    s.statuses[0].created_at = newer.updated_at;
    assert.equal(quotaReadiness(s, NOW).state, "ready");
    jobs[0].conclusion = "failure";
    s.runs[0].conclusion = "failure";
    assert.equal(quotaReadiness(s, NOW).state, "not-ready");
  });
});

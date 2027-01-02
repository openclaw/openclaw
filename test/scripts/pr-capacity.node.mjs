import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { compileFunction, constants } from "node:vm";
import { runBarnacleAutoResponse } from "../../scripts/github/barnacle-auto-response.mjs";
import { maintainerQueuePages } from "../../scripts/github/maintainer-queue.mjs";
import {
  readContributorCapacity,
  syncContributorCapacityLabel,
} from "../../scripts/github/pr-capacity.mjs";

const READY = "status: 👀 ready for maintainer look";
const LIMIT = "r: too-many-prs";
const HOLD = "no-stale";
const author = { id: 123, login: "contributor", type: "User" };
const sweeper = { id: 274271284, login: "openclaw-clawsweeper[bot]", type: "Bot" };
const bot = { id: 257215752, login: "openclaw-barnacle[bot]", type: "Bot" };
const repo = { owner: "openclaw", repo: "openclaw" };
const at = (n) => new Date(Date.parse("2026-12-01T00:00:00Z") + n * 1000).toISOString();
const now = "2027-01-02T00:00:00Z";

function entry(number, ready = false) {
  const sha = number.toString(16).padStart(40, "a");
  const reviewed = `2026-12-${String(10 + (number % 10)).padStart(2, "0")}T00:00:00Z`;
  const row = {
    pr: {
      number,
      node_id: `pr-${number}`,
      title: "fix: preserve useful work",
      body: "Fixes #1",
      state: "open",
      merged: false,
      locked: false,
      draft: false,
      user: { ...author },
      author_association: "CONTRIBUTOR",
      assignees: [],
      labels: ready ? [{ name: READY }] : [],
      head: { sha, ref: `feature-${number}`, repo: { id: 55, owner: { login: "contributor" } } },
      base: { ref: "main", repo: { id: 1, default_branch: "main" } },
      created_at: at(number),
      updated_at: at(number),
      pull_request: {},
    },
    comments: [],
    timeline: [],
    reviews: [],
    runs: [],
    workflows: [],
    statuses: [],
    rollup: "SUCCESS",
    reviewDecision: null,
    edits: [],
  };
  if (ready) {
    row.timeline.push({
      id: number * 10,
      event: "labeled",
      actor: { ...sweeper },
      label: { name: READY },
      created_at: reviewed,
    });
    row.comments.push({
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
    row.pr.updated_at = reviewed;
    row.statuses.push({
      id: number * 1000,
      context: "openclaw/ci-gate",
      state: "success",
      creator: { id: 41898282 },
      created_at: reviewed,
    });
    row.runs.push({
      id: number,
      head_sha: sha,
      name: "openclaw/ci-gate",
      status: "completed",
      conclusion: "success",
      started_at: reviewed,
      completed_at: reviewed,
    });
  }
  return row;
}

function harness(count, ready = 0, candidate = count, action = "opened") {
  const rows = new Map(
    Array.from({ length: count }, (_, index) => [index + 1, entry(index + 1, index < ready)]),
  );
  const writes = [];
  const messages = [];
  let nextId = 100000;
  const data = (value) => ({ data: structuredClone(value) });
  const pick = (params) => rows.get(params.issue_number ?? params.pull_number);
  const paged = (read) => async (params) =>
    data(read(params).slice(((params.page ?? 1) - 1) * 100, (params.page ?? 1) * 100));
  const context = {
    repo,
    eventName: "pull_request_target",
    payload: {
      action,
      pull_request: structuredClone(rows.get(candidate).pr),
      sender: { ...author },
    },
  };
  const github = {
    rest: {
      users: { getAuthenticated: async () => data(bot) },
      rateLimit: {
        get: async () =>
          data({ resources: { core: { remaining: 5000 }, graphql: { remaining: 5000 } } }),
      },
      teams: {
        getMembershipForUserInOrg: async () => {
          throw Object.assign(new Error("not a member"), { status: 404 });
        },
      },
      repos: {
        getCollaboratorPermissionLevel: async ({ username }) =>
          data({
            permission: username === "reviewer" ? "write" : "read",
            role_name: username === "reviewer" ? "write" : "read",
            user: { id: username === "reviewer" ? 999 : author.id },
          }),
        listCommitStatusesForRef: async ({ ref }) =>
          data([...rows.values()].find((row) => row.pr.head.sha === ref)?.statuses ?? []),
      },
      pulls: {
        get: async (params) => data(pick(params).pr),
        listReviewComments: async () => data([]),
        listFiles: async () => data([]),
        list: async () => data([...rows.values()].map((row) => row.pr)),
      },
      issues: {
        get: async (params) => data(pick(params).pr),
        listComments: paged((params) => pick(params).comments),
        listEventsForTimeline: paged((params) => pick(params).timeline),
        listLabelsOnIssue: async (params) => data(pick(params).pr.labels),
        getLabel: async ({ name }) => data({ name, color: "000000", description: "fixture" }),
        createLabel: async (params) => data(params),
        updateLabel: async (params) => data(params),
        addLabels: async (params) => {
          const row = pick(params);
          writes.push({ kind: "label", number: row.pr.number });
          for (const name of params.labels) {
            if (!row.pr.labels.some((label) => label.name === name)) {
              row.pr.labels.push({ name });
            }
          }
          return data(row.pr.labels);
        },
        removeLabel: async (params) => {
          const row = pick(params);
          writes.push({ kind: "unlabel", number: row.pr.number, name: params.name });
          row.pr.labels = row.pr.labels.filter((label) => label.name !== params.name);
          return data({});
        },
        createComment: async (params) => {
          const row = pick(params);
          const comment = {
            id: nextId++,
            node_id: `comment-${nextId}`,
            body: params.body,
            user: { ...bot },
            performed_via_github_app: { id: 2729701 },
            created_at: now,
            updated_at: now,
          };
          row.comments.push(comment);
          row.pr.updated_at = now;
          writes.push({ kind: "comment", number: row.pr.number });
          h.onComment?.(row, comment);
          return data(comment);
        },
        getComment: async ({ comment_id }) =>
          data(
            [...rows.values()]
              .flatMap((row) => row.comments)
              .find((comment) => comment.id === comment_id),
          ),
        update: async (params) => {
          const row = pick(params);
          writes.push({ kind: "close", number: row.pr.number });
          row.pr.state = params.state;
          row.pr.closed_by = { ...bot };
          return data(row.pr);
        },
        lock: async () => {
          throw new Error("Capacity must never lock a PR");
        },
      },
      checks: {
        listForRef: async ({ ref }) => {
          const runs = [...rows.values()].find((row) => row.pr.head.sha === ref)?.runs ?? [];
          return data({ check_runs: runs, total_count: runs.length });
        },
      },
      actions: {
        listWorkflowRunsForRepo: async ({ head_sha, status, page, per_page }) => {
          if (status === "action_required") {
            const runs = [...rows.values()]
              .flatMap((row) => row.workflows)
              .filter((run) => run.status === status || run.conclusion === status);
            return data({
              workflow_runs: runs.slice((page - 1) * per_page, page * per_page),
              total_count: runs.length,
            });
          }
          const runs =
            [...rows.values()].find((row) => row.pr.head.sha === head_sha)?.workflows ?? [];
          return data({ workflow_runs: runs, total_count: runs.length });
        },
      },
      search: {
        issuesAndPullRequests: async () =>
          data({ total_count: [...rows.values()].filter((row) => row.pr.state === "open").length }),
      },
    },
  };
  github.paginate = async (method, params) => (await method(params)).data;
  github.graphql = async (query, variables) => {
    const rateLimit = { cost: 1, remaining: 5000, resetAt: "2027-01-03T00:00:00Z" };
    if (variables.login || query.includes("pullRequests(")) {
      if (h.inventoryError) {
        throw new Error("inventory unavailable");
      }
      const open = [...rows.values()].filter((row) => row.pr.state === "open");
      const start = Number(variables.after ?? 0);
      return {
        rateLimit,
        [variables.login ? "user" : "repository"]: {
          databaseId: author.id,
          pullRequests: {
            totalCount: open.length + (h.incompleteInventory ? 1 : 0),
            nodes: open.slice(start, start + 100).map(({ pr }) => ({
              id: pr.node_id,
              number: pr.number,
              headRefOid: pr.head.sha,
              isDraft: pr.draft,
              labels: { nodes: structuredClone(pr.labels), pageInfo: { hasNextPage: false } },
              createdAt: pr.created_at,
              updatedAt: pr.updated_at,
              repository: { nameWithOwner: "openclaw/openclaw" },
            })),
            pageInfo: { hasNextPage: start + 100 < open.length, endCursor: String(start + 100) },
          },
        },
      };
    }
    if (query.includes("timelineItems(")) {
      const connection = (nodes) => ({ nodes, pageInfo: { hasNextPage: false } });
      const nodes = variables.ids.map((id) => {
        const row = rows.get(Number(id.slice(3)));
        if (row.readError) {
          return null;
        }
        const { pr } = row;
        return {
          id,
          number: pr.number,
          state: pr.state.toUpperCase(),
          createdAt: pr.created_at,
          updatedAt: pr.updated_at,
          headRefOid: pr.head.sha,
          isDraft: pr.draft,
          commits: connection([
            {
              commit: {
                oid: pr.head.sha,
                checkSuites: connection(
                  row.workflows.map((run) => ({
                    workflowRun: { event: run.event, runAttempt: run.run_attempt ?? 1 },
                  })),
                ),
              },
            },
          ]),
          assignees: connection(pr.assignees),
          reviewRequests: connection([]),
          reviews: connection(row.reviews),
          timelineItems: connection(
            row.timeline.map((event) => ({
              actor: event.actor,
              created_at: event.created_at,
              label: event.label,
              afterCommit: { oid: event.commit_id },
              __typename: {
                labeled: "LabeledEvent",
                unlabeled: "UnlabeledEvent",
                reopened: "ReopenedEvent",
                ready_for_review: "ReadyForReviewEvent",
                head_ref_force_pushed: "HeadRefForcePushedEvent",
              }[event.event],
            })),
          ),
        };
      });
      return { rateLimit, nodes };
    }
    if (variables.ids || variables.id) {
      const ids = variables.ids ?? [variables.id];
      const nodes = ids.map((id) => {
        const row = [...rows.values()].find(
          (item) =>
            item.pr.node_id === id || item.comments.some((comment) => comment.node_id === id),
        );
        const comment = row?.comments.find((item) => item.node_id === id);
        const edits = row?.edits.filter((edit) => edit.commentId === comment?.id) ?? [];
        return {
          id,
          lastEditedAt: edits.at(-1)?.editedAt ?? null,
          userContentEdits: {
            totalCount: edits.length,
            nodes: edits.map((edit, index) => Object.assign({}, edit, { id: `edit-${index}` })),
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        };
      });
      return { rateLimit, ...(variables.ids ? { nodes } : { node: nodes[0] }) };
    }
    const row = rows.get(variables.number);
    if (row.readError) {
      throw new Error("handoff evidence unavailable");
    }
    return {
      rateLimit,
      repository: {
        object: { oid: row.pr.head.sha, statusCheckRollup: { state: row.rollup } },
        pullRequest: {
          id: row.pr.node_id,
          lastEditedAt: null,
          reviewDecision: row.reviewDecision,
          reviews: { nodes: row.reviews, pageInfo: { hasNextPage: false, endCursor: null } },
        },
      },
    };
  };
  const core = {
    info: (message) => messages.push(message),
    warning: (message) => messages.push(message),
  };
  const h = {
    rows,
    writes,
    messages,
    github,
    context,
    core,
    onComment: null,
    runAttempt: 1,
    read: () =>
      readContributorCapacity({
        github,
        context,
        candidate: rows.get(context.payload.pull_request.number).pr,
      }),
    run: () =>
      runBarnacleAutoResponse({
        github,
        context,
        core,
        expectedAppId: 2729701,
        runAttempt: h.runAttempt,
      }),
    label: () => syncContributorCapacityLabel({ github, context, core }),
    closed: () => writes.filter((write) => write.kind === "close").map((write) => write.number),
  };
  return h;
}

function select(h, number, action = "opened") {
  h.context.payload = {
    action,
    pull_request: structuredClone(h.rows.get(number).pr),
    sender: { ...author },
  };
}

describe("read-only maintainer queue", () => {
  const source = "e".repeat(40);
  const scan = (h, date = now, after = null) =>
    Array.fromAsync(
      maintainerQueuePages({
        github: h.github,
        context: { repo, sha: source },
        now: () => Date.parse(date),
        after,
      }),
    );

  function blockCi(ci, createdAt) {
    ci.workflows.push({
      id: 1000 + ci.pr.number,
      event: "pull_request",
      path: ".github/workflows/ci.yml",
      status: "completed",
      conclusion: "action_required",
      created_at: createdAt,
      head_sha: ci.pr.head.sha,
      head_repository: ci.pr.head.repo,
      head_branch: ci.pr.head.ref,
      pull_requests: [{ number: ci.pr.number }],
    });
  }

  it("batches repository-sized discovery and keeps verified reviews during same-head CI reruns without freeing slots", async () => {
    const h = harness(3158, 934);
    h.rows.get(1).rollup = "PENDING";
    for (const { pr, timeline } of h.rows.values()) {
      if (timeline.length) {
        timeline.unshift({
          event: "head_ref_force_pushed",
          actor: author,
          commit_id: pr.head.sha,
          created_at: "2026-12-09T00:00:00Z",
        });
      }
    }
    blockCi(h.rows.get(3158), now);
    let rest = 0;
    let graphql = 0;
    for (const group of Object.values(h.github.rest)) {
      for (const [name, method] of Object.entries(group)) {
        group[name] = (params) => {
          rest++;
          return method(params);
        };
      }
    }
    const read = h.github.graphql;
    h.github.graphql = (...args) => {
      graphql++;
      return read(...args);
    };
    const pages = await scan(h);
    assert.partialDeepStrictEqual(pages.at(-1), { complete: true, scanned: 3158 });
    assert.equal(pages.flatMap((page) => page.rows).length, 935);
    assert.equal(pages.at(-1).rows[0].task, "authorize CI");
    assert.equal(pages[0].rows[0].since, "2026-12-11T00:00:00.000Z");
    assert.equal(rest, 944);
    assert.ok(graphql < 100);
    assert.deepEqual(h.writes, []);
    const single = harness(1, 1);
    single.rows.get(1).rollup = "PENDING";
    assert.equal((await single.read()).protected, 0);
  });

  it("keeps the verified CI start through a rerun that starts after the review handoff", async () => {
    const h = harness(1, 1);
    const item = h.rows.get(1);
    blockCi(item, "2026-12-10T00:00:00Z");
    const [run] = item.workflows;
    assert.equal((await scan(h))[0].rows[0].task, "authorize CI");
    const actions = h.github.rest.actions;
    const started = "2026-12-12T00:00:00Z";
    actions.getWorkflowRunAttempt = async () => ({
      data: { ...run, run_attempt: 1, conclusion: "action_required" },
    });
    actions.listJobsForWorkflowRunAttempt = async ({ attempt_number }) => ({
      data: {
        total_count: 1,
        jobs: [
          {
            run_id: run.id,
            head_sha: run.head_sha,
            started_at: started,
            steps:
              attempt_number === 1
                ? []
                : [{ status: "completed", conclusion: "success", started_at: started }],
          },
        ],
      },
    });
    run.run_attempt = 2;
    run.conclusion = "success";
    assert.partialDeepStrictEqual((await scan(h))[0].rows[0], {
      task: "review",
      since: "2026-12-10T00:00:00.000Z",
    });
  });

  it("checks later approval pages and rejects changing counts before claiming coverage", async () => {
    const h = harness(1);
    blockCi(h.rows.get(1), now);
    const actions = h.github.rest.actions;
    const list = actions.listWorkflowRunsForRepo;
    let total = 101;
    actions.listWorkflowRunsForRepo = async (params) => {
      if (params.head_sha) {
        return list(params);
      }
      const runs =
        params.page === 1
          ? Array.from({ length: 100 }, (_, index) => ({ id: index + 1, head_sha: "f".repeat(40) }))
          : h.rows.get(1).workflows;
      return { data: { workflow_runs: runs, total_count: params.page === 1 ? 101 : total } };
    };
    const [page] = await scan(h);
    assert.equal(page.complete, true);
    assert.equal(page.rows[0].task, "authorize CI");
    total = 102;
    assert.partialDeepStrictEqual((await scan(h))[0], {
      complete: false,
      gaps: [{ reason: "interrupted" }],
    });
  });

  it("includes the eleventh ready PR and discovers unlabeled CI and proof work beyond the first page", async () => {
    const h = harness(102, 11);
    assert.equal((await h.read()).protectedNumbers.length, 10);
    blockCi(h.rows.get(101), now);
    h.rows.get(101).reviewDecision = "CHANGES_REQUESTED";
    h.rows.get(101).reviews.push({
      id: "previous-head",
      databaseId: 7,
      author: { __typename: "User", id: 999, login: "reviewer" },
      state: "CHANGES_REQUESTED",
      submittedAt: "2026-12-17T00:00:00Z",
      commit: { oid: "f".repeat(40) },
    });
    for (const [number, label, handoff, hold] of [
      [102, "status: needs maintainer proof decision", "needs_maintainer_proof_decision", "proof"],
      [103, "status: ⏳ waiting on maintainer", "waiting_on_maintainer", "maintainer_decision"],
    ]) {
      const item = entry(number, true);
      h.rows.set(number, item);
      item.timeline[0].label.name = item.pr.labels[0].name = label;
      item.comments[0].body = item.comments[0].body
        .replace("verdict:pass", "verdict:needs-human")
        .replaceAll(item.pr.updated_at, now)
        .replace(
          " -->",
          ` handoff=${handoff} handoff_since=${item.pr.updated_at} hold=${hold} findings=0 -->`,
        )
        .replace("state:ready", "state:blocked");
      item.comments[0].updated_at = now;
    }
    const [first, last] = await scan(h);
    assert.partialDeepStrictEqual(first, {
      scanned: 100,
      complete: false,
      next: "100",
      sourceRevision: source,
    });
    assert.deepEqual(
      first.rows.map((row) => row.number),
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
    );
    assert.partialDeepStrictEqual(last, {
      scanned: 103,
      totalOpen: 103,
      complete: true,
      after: "100",
      next: null,
    });
    assert.deepEqual(
      last.rows.map(({ number, task }) => [number, task]),
      [
        [101, "authorize CI"],
        [102, "proof decision"],
        [103, "maintainer decision"],
      ],
    );
    assert.partialDeepStrictEqual(last.rows[0], {
      days: 0,
      stage: "ready",
      nextAction: "Check whether to authorize CI.",
      evidence: ["https://github.com/openclaw/openclaw/actions/runs/1101"],
    });
    assert.equal(
      last.rows[1].evidence[0],
      "https://github.com/openclaw/openclaw/pull/102#issuecomment-10200",
    );
    assert.equal(last.rows[1].since, "2026-12-12T00:00:00.000Z");
    const proof = h.rows.get(102);
    blockCi(proof, "2026-12-15T00:00:00Z");
    const old = { actor: sweeper, label: { name: "status: ⏳ waiting on author" } };
    proof.timeline.unshift({ ...old, event: "labeled", created_at: "2026-12-10T00:00:00Z" });
    const approval = async () => (await scan(h, now, first.next))[0].rows[1];
    const expected = {
      task: "authorize CI",
      since: "2026-12-12T00:00:00.000Z",
      evidence: [
        "https://github.com/openclaw/openclaw/actions/runs/1102",
        "https://github.com/openclaw/openclaw/pull/102#issuecomment-10200",
      ],
    };
    proof.pr.labels.push(old.label);
    assert.partialDeepStrictEqual(await approval(), expected);
    proof.pr.labels.pop();
    proof.timeline.push({ ...old, event: "unlabeled", created_at: "2026-12-31T00:00:00Z" });
    assert.partialDeepStrictEqual(await approval(), expected);
    const marker = proof.comments[0];
    const typed = marker.body;
    marker.body = typed.replace(" handoff_since=2026-12-12T00:00:00Z", "");
    assert.equal((await approval()).since, "2026-12-31T00:00:00.000Z");
    marker.updated_at = "2026-12-14T00:00:00Z";
    marker.body = typed.replaceAll(now, marker.updated_at);
    proof.timeline.splice(2, 0, {
      actor: sweeper,
      event: "unlabeled",
      label: proof.pr.labels.pop(),
      created_at: "2026-12-20T00:00:00Z",
    });
    assert.partialDeepStrictEqual(await approval(), expected);
    assert.deepEqual(h.writes, []);
  });

  it("keeps the first verified handoff across a confirmation, assignment, hold and comments at every checkpoint", async () => {
    const h = harness(1, 1);
    const { pr, comments } = h.rows.get(1);
    pr.assignees = [{ id: 999, login: "reviewer" }];
    pr.labels.push({ name: HOLD });
    const original = comments[0].created_at;
    const confirmed = "2026-12-12T00:00:00Z";
    comments[0].body = comments[0].body
      .replaceAll(original, confirmed)
      .replace(" -->", " handoff_since=" + original + " -->");
    comments[0].updated_at = confirmed;
    comments.push({
      id: 123,
      user: author,
      body: "Still interested",
      created_at: confirmed,
      updated_at: confirmed,
    });
    for (const [days, stage] of [
      [6, "ready"],
      [7, "waiting"],
      [14, "area-review"],
      [21, "decision-needed"],
      [30, "overdue"],
    ]) {
      const [page] = await scan(h, new Date(Date.parse(original) + days * 86400000).toISOString());
      assert.partialDeepStrictEqual(page.rows[0], {
        days,
        stage,
        since: "2026-12-11T00:00:00.000Z",
        assignees: ["reviewer"],
        task: "review",
      });
      assert.ok(page.rows[0].nextAction);
    }
    assert.deepEqual(h.writes, []);
  });

  it("drops a superseded head and a real author handback, then dates a new verified period", async () => {
    const h = harness(1, 1);
    const { pr, comments, timeline, runs } = h.rows.get(1);
    const old = pr.head.sha;
    runs[0].head_sha = pr.head.sha = "d".repeat(40);
    assert.deepEqual((await scan(h))[0].rows, []);
    const refresh = (reviewed) => {
      comments[0].body = comments[0].body
        .replaceAll(old, pr.head.sha)
        .replaceAll(comments[0].updated_at, reviewed);
      comments[0].updated_at = reviewed;
    };
    refresh("2026-12-23T00:00:00Z");
    assert.equal((await scan(h))[0].rows[0].days, 10);
    const label = { name: "status: ⏳ waiting on author" };
    timeline.push({ event: "labeled", label, actor: sweeper, created_at: "2026-12-24T00:00:00Z" });
    pr.labels.push(label);
    assert.deepEqual((await scan(h))[0].rows, []);
    blockCi(h.rows.get(1), "2026-12-23T12:00:00Z");
    refresh("2026-12-30T00:00:00Z");
    comments[0].body = [
      "<!-- clawsweeper-review-history v=1 total=1 -->",
      `- reviewed 2026-12-23T00:00:00Z sha ${pr.head.sha} :: passed. :: none`,
      "</details>",
      comments[0].body,
    ].join("\n");
    assert.partialDeepStrictEqual((await scan(h))[0].rows[0], { task: "authorize CI", days: 3 });
    const ready = pr.labels.shift();
    timeline.push({
      event: "unlabeled",
      label: ready,
      actor: sweeper,
      created_at: "2026-12-31T00:00:00Z",
    });
    assert.partialDeepStrictEqual((await scan(h))[0].rows[0], { task: "authorize CI", days: 3 });
    pr.labels.pop();
    timeline.push({
      event: "unlabeled",
      label,
      actor: sweeper,
      created_at: "2027-01-01T00:00:00Z",
    });
    assert.partialDeepStrictEqual((await scan(h))[0].rows[0], { task: "authorize CI", days: 3 });
    timeline.splice(-2);
    pr.labels.push(ready, label);
    h.rows.get(1).workflows = [];
    pr.labels.pop();
    timeline.push({
      event: "unlabeled",
      label,
      actor: sweeper,
      created_at: "2026-12-25T00:00:00Z",
    });
    assert.equal((await scan(h))[0].rows[0].days, 3);
  });

  it("breaks a pending CI wait on a verified writer handback and only resumes at approval", async () => {
    const h = harness(2, 1);
    for (const item of h.rows.values()) {
      blockCi(item, "2026-12-15T00:00:00Z");
    }
    assert.deepEqual(
      (await scan(h))[0].rows.map((row) => row.days),
      [22, 18],
    );
    for (const item of h.rows.values()) {
      item.reviews.push({
        id: "request",
        databaseId: 1,
        author: { __typename: "User", id: 999, login: "reviewer" },
        state: "CHANGES_REQUESTED",
        submittedAt: "2026-12-17T00:00:00Z",
        commit: { oid: item.pr.head.sha },
      });
    }
    assert.deepEqual((await scan(h))[0].rows, []);
    const repos = h.github.rest.repos;
    const lookup = repos.getCollaboratorPermissionLevel;
    repos.getCollaboratorPermissionLevel = async ({ username }) => {
      if (username === "reviewer") {
        throw Object.assign(new Error("forbidden"), { status: 403 });
      }
      return lookup({ username });
    };
    const [partial] = await scan(h);
    assert.equal(partial.complete, false);
    assert.deepEqual(partial.rows, []);
    assert.deepEqual(
      partial.gaps.map((gap) => gap.reason),
      ["unverified", "unverified"],
    );
    repos.getCollaboratorPermissionLevel = lookup;
    const handback = { actor: sweeper, label: { name: "status: ⏳ waiting on author" } };
    h.rows
      .get(2)
      .timeline.push(
        { ...handback, event: "labeled", created_at: "2026-12-18T00:00:00Z" },
        { ...handback, event: "unlabeled", created_at: "2026-12-31T00:00:00Z" },
      );
    for (const item of h.rows.values()) {
      item.reviews.push({
        ...item.reviews[0],
        id: "approval",
        databaseId: 2,
        state: "APPROVED",
        submittedAt: "2026-12-31T00:00:00Z",
      });
    }
    assert.deepEqual(
      (await scan(h))[0].rows.map((row) => row.days),
      [2, 2],
    );
    h.rows.get(2).reviews = [];
    assert.equal((await scan(h))[0].rows[1]?.days, 2);
    h.rows.get(2).workflows[0].created_at = "2026-12-21T00:00:00Z";
    assert.equal((await scan(h))[0].rows[1]?.days, 2);
    const { workflows } = h.rows.get(2);
    const [pending] = workflows;
    workflows.unshift(
      { ...pending, id: 79, created_at: "2026-12-19T00:00:00Z" },
      { ...pending, id: 80, created_at: "2026-12-20T00:00:00Z", conclusion: "success" },
    );
    const started = "2026-12-22T00:00:00Z";
    h.github.rest.actions.listJobsForWorkflowRunAttempt = async () => ({
      data: {
        total_count: 1,
        jobs: [
          {
            run_id: 80,
            head_sha: pending.head_sha,
            started_at: started,
            steps: [{ status: "completed", conclusion: "success", started_at: started }],
          },
        ],
      },
    });
    assert.equal((await scan(h))[0].rows[1]?.days, 2);
    const item = h.rows.get(1);
    item.timeline.push(...h.rows.get(2).timeline);
    const marker = item.comments[0];
    marker.updated_at = "2026-12-17T12:00:00Z";
    marker.body = marker.body
      .replaceAll(marker.created_at, marker.updated_at)
      .replace("verdict:pass", "verdict:needs-changes")
      .replace("state:ready", "state:needs-changes");
    assert.deepEqual(
      (await scan(h))[0].rows.map((row) => row.number),
      [2],
    );
  });

  it("only defers for a verified writer on this head and resurfaces at midnight UTC without resetting age", async () => {
    const h = harness(1, 1);
    const { pr, comments } = h.rows.get(1);
    const decision = {
      id: 15,
      node_id: "decision-15",
      user: author,
      created_at: now,
      updated_at: now,
      body: "Defer maintainer review of " + pr.head.sha + " until 2027-01-05",
    };
    comments.push(decision);
    const row = async (date) => (await scan(h, date))[0].rows[0];
    assert.equal((await row()).deferral, null);
    decision.user = { type: "User", login: "reviewer", id: 999 };
    const pending = await row();
    assert.partialDeepStrictEqual(pending.deferral, {
      owner: "reviewer",
      due: false,
      revisitAt: "2027-01-05T00:00:00.000Z",
    });
    const due = await row("2027-01-05T00:00:00Z");
    assert.equal(due.deferral.due, true);
    assert.equal(due.since, pending.since);
    assert.notEqual(due.nextAction, pending.nextAction);
    const repos = h.github.rest.repos;
    const permission = repos.getCollaboratorPermissionLevel;
    repos.getCollaboratorPermissionLevel = async ({ username }) => {
      if (username === "reviewer") {
        throw Object.assign(new Error("rate limited"), { status: 403 });
      }
      return permission({ username });
    };
    const [partial] = await scan(h);
    assert.equal(partial.complete, false);
    assert.equal(partial.rows[0].deferral, null);
    assert.deepEqual(partial.gaps, [{ number: 1, reason: "deferral" }]);
    repos.getCollaboratorPermissionLevel = permission;
    for (const event of ["reopened", "ready_for_review"]) {
      const timeline = h.rows.get(1).timeline;
      timeline.push({ event, actor: author, created_at: "2027-01-03T00:00:00Z" });
      assert.partialDeepStrictEqual(await row("2027-01-04T00:00:00Z"), { days: 1, deferral: null });
      timeline.pop();
    }
    decision.updated_at = "2027-01-02T01:00:00Z";
    assert.equal((await row()).deferral, null);
  });

  it("keeps verified rows but never promotes incomplete evidence, a changed head or a resumed suffix to a full scan", async () => {
    const h = harness(101, 3);
    h.rows.get(1).readError = true;
    const get = h.github.graphql;
    h.github.graphql = async (query, params) => {
      const response = await get(query, params);
      if (query.includes("timelineItems(")) {
        response.nodes[1].headRefOid = "f".repeat(40);
      }
      return response;
    };
    const [first, last] = await scan(h);
    assert.deepEqual(first.gaps, [
      { number: 1, reason: "read" },
      { number: 2, reason: "changed" },
    ]);
    assert.deepEqual(
      first.rows.map((row) => row.number),
      [3],
    );
    assert.equal(last.complete, false);
    assert.equal((await scan(h, now, first.next))[0].complete, false);
    h.github.graphql = get;
    h.rows.get(1).readError = false;
    h.incompleteInventory = true;
    assert.equal((await scan(h)).at(-1).complete, false);
    h.incompleteInventory = false;
    assert.equal((await scan(h)).at(-1).complete, true);
    const pages = maintainerQueuePages({ github: h.github, context: { repo, sha: source } });
    assert.equal((await pages.next()).value.complete, false);
    h.inventoryError = true;
    assert.partialDeepStrictEqual((await pages.next()).value, {
      after: "100",
      next: null,
      complete: false,
      gaps: [{ reason: "interrupted" }],
    });
  });
});

describe("protected contributor capacity", () => {
  for (const [open, ready, active, available] of [
    [20, 0, 20, 0],
    [20, 8, 12, 8],
    [25, 10, 15, 5],
    [30, 15, 20, 0],
  ]) {
    it(`counts ${open} open with ${ready} verified handoffs`, async () => {
      const h = harness(open, ready);
      const result = await h.read();
      assert.equal(result.status, "admit", result.reason);
      assert.equal(result.active, active);
      assert.equal(result.available, available);
      assert.equal(result.protected, Math.min(ready, 10));
      if (ready > 10) {
        assert.deepEqual(result.protectedNumbers, [10, 1, 11, 2, 12, 3, 13, 4, 14, 5]);
      }
    });
  }
  it("skips peer history unless a handoff or excess decision needs it", async () => {
    const h = harness(10);
    const reads = [];
    const timeline = h.github.rest.issues.listEventsForTimeline;
    h.github.rest.issues.listEventsForTimeline = (params) => {
      reads.push(params.issue_number);
      return timeline(params);
    };
    assert.equal((await h.read()).active, 10);
    assert.deepEqual(reads, [10]);
  });
  for (const action of ["synchronize", "edited"]) {
    it(`skips quota inventory on ${action} unless a stale label needs cleanup`, async () => {
      const h = harness(10, 0, 10, action);
      let reads = 0;
      const query = h.github.graphql;
      h.github.graphql = (...args) => {
        reads++;
        return query(...args);
      };
      await h.label();
      assert.equal(reads, 0);
      h.rows.get(10).pr.labels.push({ name: LIMIT });
      select(h, 10, action);
      await h.label();
      assert.deepEqual(h.rows.get(10).pr.labels, []);
    });
  }
  for (const [phase, name] of [
    ["during inventory", "size: M"],
    ["before notice", "size: M"],
    ["after notice", "size: M"],
    ["during final read", "size: M"],
    ["before notice", "beta-blocker"],
    ["after notice", "docs"],
  ]) {
    it(`keeps the opening decision across ${name} ${phase}`, async () => {
      const h = harness(21);
      const row = h.rows.get(21);
      const label = () => {
        row.pr.labels.push({ name });
        row.pr.updated_at = now;
      };
      if (phase === "after notice") {
        h.onComment = label;
      } else {
        const api = h.github.rest.issues;
        const method = phase === "during inventory" ? "listEventsForTimeline" : "listComments";
        const original = api[method];
        let reads = 0;
        api[method] = (params) => {
          if (
            params.issue_number === 21 &&
            (phase !== "during final read" || row.comments.length) &&
            ++reads === (phase === "during inventory" ? 1 : 2)
          ) {
            label();
          }
          return original(params);
        };
      }
      await h.run();
      assert.deepEqual(h.closed(), [21]);
      assert.equal(row.comments.length, 1);
      assert.ok(row.pr.labels.some((item) => item.name === name));
    });
  }
  for (const last of ["size: S", HOLD]) {
    it(`handles successive inventory updates for docs then ${last}`, async () => {
      const h = harness(21);
      const row = h.rows.get(21);
      const timeline = h.github.rest.issues.listEventsForTimeline;
      const pending = ["docs", last];
      h.github.rest.issues.listEventsForTimeline = (params) => {
        if (params.issue_number === 21 && pending.length) {
          row.pr.labels.push({ name: pending.shift() });
          row.pr.updated_at = at(30 - pending.length);
        }
        return timeline(params);
      };
      await h.run();
      assert.deepEqual(h.closed(), last === HOLD ? [] : [21]);
    });
  }
  it("still withholds closure when a hold arrives with a size label", async () => {
    const h = harness(21);
    h.onComment = (row) => row.pr.labels.push({ name: "size: S" }, { name: HOLD });
    await assert.rejects(h.run(), /closure withheld/);
    assert.deepEqual(h.closed(), []);
  });
  it("blocks only a new provably excessive submission with useful guidance", async () => {
    const h = harness(21);
    await h.run();
    assert.deepEqual(h.closed(), [21]);
    assert.match(h.rows.get(21).comments[0].body, /21 active, 0\/10 protected/);
    assert.doesNotMatch(h.rows.get(21).comments[0].body, /close your own/i);
  });
  for (const [label, reason] of [
    ["r: spam", "spam"],
    ["r: moltbook", "off-topic"],
  ]) {
    it(`preserves the existing ${label} lock on an excess reopening`, async () => {
      const h = harness(21, 0, 21, "reopened");
      const row = h.rows.get(21);
      row.pr.labels = [{ name: label }];
      row.pr.updated_at = "2026-12-20T00:00:00Z";
      row.timeline.push({
        id: 900,
        event: "reopened",
        actor: author,
        created_at: row.pr.updated_at,
      });
      select(h, 21, "reopened");
      h.github.rest.issues.lock = async (params) => {
        assert.equal(params.lock_reason, reason);
        h.writes.push({ kind: "lock", number: params.issue_number });
        row.pr.locked = true;
        return { data: {} };
      };
      await h.run();
      assert.deepEqual(h.closed(), [21]);
      assert.equal(row.pr.locked, true);
      assert.equal(h.writes.filter((write) => write.kind === "lock").length, 1);
      assert.doesNotMatch(row.comments[0].body, /Contributor capacity:/);
    });
  }
  for (const fault of [
    "draft",
    "spoofed",
    "old-head",
    "missing-proof",
    "proof-decision",
    "wrong-app",
    "checks",
    "missing-ci-decision",
    "failed-ci-decision",
    "security-hold",
    "author-review",
    "author-label",
    "missing-signal",
  ]) {
    it(`never grants protection for ${fault} evidence`, async () => {
      const h = harness(21, 1);
      const row = h.rows.get(1);
      if (fault === "draft") {
        row.pr.draft = true;
      }
      if (fault === "spoofed") {
        row.comments[0].user = { ...author };
      }
      if (fault === "old-head") {
        row.pr.head.sha = "c".repeat(40);
      }
      if (fault === "missing-proof") {
        row.comments[0].body = row.comments[0].body.split("\n").slice(1).join("\n");
      }
      if (fault === "proof-decision") {
        row.comments[0].body = row.comments[0].body
          .replace("clawsweeper-verdict:pass", "clawsweeper-verdict:needs-human")
          .replace(
            `source_revision=${"b".repeat(64)} -->`,
            `source_revision=${"b".repeat(64)} handoff=needs_maintainer_proof_decision hold=proof findings=0 -->`,
          )
          .replace("review-state:ready", "review-state:blocked");
      }
      if (fault === "wrong-app") {
        row.comments[0].performed_via_github_app.id = 1;
      }
      if (fault === "checks") {
        row.rollup = "PENDING";
      }
      if (fault === "missing-ci-decision") {
        row.statuses = [];
      }
      if (fault === "failed-ci-decision") {
        row.statuses[0].state = "failure";
      }
      if (fault === "security-hold") {
        row.pr.labels.push({ name: "security-review-required" });
      }
      if (fault === "author-review") {
        row.reviewDecision = "CHANGES_REQUESTED";
      }
      if (fault === "author-label") {
        row.pr.labels.push({ name: "status: ⏳ waiting on author" });
      }
      if (fault === "missing-signal") {
        row.reviewDecision = undefined;
      }
      const result = await h.read();
      assert.notEqual(result.status, "admit", fault);
      assert.equal(result.protected, 0);
    });
  }
  for (const [count, freesSlot] of [
    [21, false],
    [22, false],
    [22, true],
  ]) {
    it(`checks ${count} open with one unresolved peer and freesSlot=${freesSlot}`, async () => {
      const h = harness(count, 1);
      h.rows.get(1).rollup = "PENDING";
      if (freesSlot) {
        h.onComment = () => {
          h.rows.get(2).pr.state = "closed";
        };
      }
      await h.run();
      assert.equal(h.rows.get(count).comments.length, count === 22 ? 1 : 0);
      assert.deepEqual(h.closed(), count === 22 && !freesSlot ? [22] : []);
    });
  }
  for (const number of [1, 22]) {
    it(`checks uncertain comment activity on PR ${number} before restricting PR 22`, async () => {
      const h = harness(22, 1);
      h.rows.get(number).comments.push({
        id: 901,
        user: null,
        body: "Prior comment",
        created_at: at(25),
        updated_at: at(25),
      });
      await h.run();
      assert.deepEqual(h.closed(), number === 1 ? [22] : []);
    });
  }
  it("admits from a verified upper bound but never from an incomplete inventory", async () => {
    const h = harness(22, 3);
    h.rows.get(3).readError = true;
    const bounded = await h.read();
    assert.equal(bounded.status, "admit");
    assert.equal(bounded.active, 20);
    assert.equal(bounded.complete, false);
    await h.run();
    assert.deepEqual(h.closed(), []);
    assert.match(h.rows.get(22).comments[0].body, /at most 20 active/);
    const unavailable = harness(22, 1);
    unavailable.rows.get(1).readError = true;
    await unavailable.run();
    assert.deepEqual(unavailable.closed(), []);
    assert.equal(unavailable.rows.get(22).comments.length, 0);
    const incomplete = harness(21, 1);
    incomplete.incompleteInventory = true;
    await incomplete.run();
    assert.deepEqual(incomplete.closed(), []);
    assert.equal(incomplete.rows.get(21).comments.length, 0);
  });
  for (const action of ["opened", "reopened"]) {
    it(`does not enforce a replayed ${action} after an unavailable first scan`, async () => {
      const h = harness(21, 0, 21, action);
      const row = h.rows.get(21);
      if (action === "reopened") {
        row.pr.updated_at = "2026-12-20T00:00:00Z";
        row.timeline.push({
          id: 900,
          event: "reopened",
          actor: author,
          created_at: row.pr.updated_at,
        });
        select(h, 21, action);
      }
      h.inventoryError = true;
      await h.run();
      h.inventoryError = false;
      for (const attempt of [0, 2]) {
        h.runAttempt = attempt;
        await h.run();
        assert.deepEqual(h.closed(), []);
        assert.equal(row.comments.length, 0);
      }
      h.rows.set(22, entry(22));
      h.rows.get(22).pr.created_at = h.rows.get(22).pr.updated_at = "2026-12-22T00:00:00Z";
      h.runAttempt = 1;
      select(h, 22);
      await h.run();
      assert.deepEqual(h.closed(), [22]);
      assert.equal(row.pr.state, "open");
    });
  }
  it("preserves an opening after a verified human-labeled handoff loses protection", async () => {
    const h = harness(21, 1);
    const handoff = h.rows.get(1);
    const reviewer = { id: 999, login: "reviewer", type: "User" };
    handoff.timeline[0].actor = reviewer;
    handoff.timeline[0].created_at = "2026-12-10T00:00:00Z";
    h.rows.get(21).pr.created_at = h.rows.get(21).pr.updated_at = "2026-12-20T00:00:00Z";
    select(h, 21);
    assert.equal((await h.read()).protected, 1);
    handoff.pr.labels = [];
    handoff.timeline.push({
      id: 12,
      event: "unlabeled",
      actor: reviewer,
      label: { name: READY },
      created_at: "2026-12-21T00:00:00Z",
    });
    assert.equal((await h.read()).status, "reconcile");
    await h.run();
    assert.deepEqual(h.closed(), []);
    assert.equal(h.rows.get(21).comments.length, 0);
    handoff.timeline.at(-1).created_at = h.rows.get(21).pr.created_at;
    assert.equal((await h.read()).status, "reconcile");
    await h.run();
    assert.deepEqual(h.closed(), []);
    handoff.timeline.at(-1).created_at = "2026-12-21T00:00:00Z";
    h.rows.set(22, entry(22));
    h.rows.get(22).pr.created_at = h.rows.get(22).pr.updated_at = "2026-12-22T00:00:00Z";
    select(h, 22);
    await h.run();
    assert.deepEqual(h.closed(), [22]);
  });
  it("reconciles rather than closing a draft reopening with uncertain ready-label history", async () => {
    const h = harness(21, 0, 21, "reopened");
    const row = h.rows.get(21);
    row.pr.draft = true;
    row.pr.labels = [{ name: READY }];
    row.pr.updated_at = "2026-12-20T00:00:00Z";
    row.timeline.push(
      {
        id: 890,
        event: "labeled",
        actor: author,
        label: { name: READY },
        created_at: "2026-12-10T00:00:00Z",
      },
      { id: 900, event: "reopened", actor: author, created_at: row.pr.updated_at },
    );
    select(h, 21, "reopened");
    const result = await h.read();
    assert.equal(result.protected, 0);
    assert.equal(result.status, "reconcile");
    await h.run();
    assert.deepEqual(h.closed(), []);
    assert.equal(row.comments.length, 0);
  });
  it("preserves admitted and originally uncertain work after protection loss", async () => {
    const h = harness(21, 1);
    await h.run();
    assert.match(h.rows.get(21).comments[0].body, / admitted -->/);
    h.rows.get(1).pr.labels = [];
    h.rows.get(1).timeline.push({
      id: 12,
      event: "unlabeled",
      actor: sweeper,
      label: { name: READY },
      created_at: now,
    });
    await h.run();
    assert.deepEqual(h.closed(), []);
    assert.equal(h.rows.get(21).comments.length, 1);
    h.rows.get(21).comments = [];
    await h.run();
    assert.deepEqual(h.closed(), []);
    h.rows.set(22, entry(22));
    h.rows.get(22).pr.created_at = h.rows.get(22).pr.updated_at = "2027-01-02T01:00:00Z";
    select(h, 22);
    await h.run();
    assert.deepEqual(h.closed(), [22]);
  });
  for (const order of [
    [20, 21],
    [21, 20],
  ]) {
    it(`respects opening order with delivery ${order.join(",")}`, async () => {
      const h = harness(21);
      for (const number of order) {
        select(h, number);
        await h.run();
      }
      assert.deepEqual(h.closed(), [21]);
      assert.equal(h.rows.get(20).pr.state, "open");
    });
  }
  it("keeps simultaneous submissions deterministic", async () => {
    const h = harness(21);
    await Promise.all(
      [20, 21].map((number) =>
        runBarnacleAutoResponse({
          github: h.github,
          core: h.core,
          context: {
            ...h.context,
            payload: {
              action: "opened",
              pull_request: structuredClone(h.rows.get(number).pr),
              sender: author,
            },
          },
          expectedAppId: 2729701,
          runAttempt: 1,
        }),
      ),
    );
    assert.deepEqual(h.closed(), [21]);
    assert.equal(h.rows.get(20).pr.state, "open");
  });
  it("reconciles unordered same-second reopenings and recovers with a later episode", async () => {
    const h = harness(21, 0, 21, "reopened");
    for (const number of [20, 21]) {
      const row = h.rows.get(number);
      row.pr.updated_at = "2026-12-25T00:00:00Z";
      row.timeline.push({
        id: 900 + number,
        event: "reopened",
        actor: author,
        created_at: row.pr.updated_at,
      });
    }
    select(h, 21, "reopened");
    await h.run();
    assert.deepEqual(h.closed(), []);
    assert.equal(h.rows.get(21).comments.length, 0);
    const row = h.rows.get(21);
    row.pr.updated_at = "2026-12-25T00:00:01Z";
    row.timeline.push(
      { id: 950, event: "closed", actor: author, created_at: "2026-12-25T00:00:00.500Z" },
      { id: 951, event: "reopened", actor: author, created_at: row.pr.updated_at },
    );
    select(h, 21, "reopened");
    await h.run();
    assert.deepEqual(h.closed(), [21]);
  });
  it("rechecks capacity after its notice before closing", async () => {
    const h = harness(21);
    h.onComment = () => {
      h.rows.get(1).pr.state = "closed";
    };
    await h.run();
    assert.deepEqual(h.closed(), []);
    assert.equal(h.rows.get(21).pr.state, "open");
  });
  for (const phase of [
    "before start",
    "during inventory",
    "after notice",
    "rebase",
    "rebase before notice",
    "rebase again before notice",
    "rebase again with comment before notice",
    "rebase with comment before notice",
    "rebase before notice with comment on retry",
    "maintainer force-push before notice",
    "rebase after notice",
    "maintainer force-push after notice",
    "rebase with comment",
    "wrong force-push head",
    "old force-push",
  ]) {
    it(`checks the same opening on the current commit after a push ${phase}`, async () => {
      const h = harness(21);
      const row = h.rows.get(21);
      const comment = () => {
        row.comments.push({
          id: 801,
          user: author,
          body: "Checking this",
          created_at: now,
          updated_at: now,
        });
      };
      const push = (sha = "c".repeat(40)) => {
        if (phase.startsWith("rebase") || phase.includes("force-push")) {
          row.timeline.push({
            event: "head_ref_force_pushed",
            commit_id: phase === "wrong force-push head" ? "d".repeat(40) : sha,
            created_at: phase === "old force-push" ? at(1) : now,
            actor: phase.startsWith("maintainer")
              ? { id: 999, login: "reviewer", type: "User" }
              : author,
          });
        } else {
          row.timeline.push({ event: "committed", sha: row.pr.head.sha });
        }
        row.pr.head.sha = sha;
        row.pr.updated_at = now;
        row.timeline.push({ event: "committed", sha: row.pr.head.sha });
        if (phase.endsWith("on retry")) {
          h.onComment = comment;
        } else if (phase.includes("with comment") && sha === "c".repeat(40)) {
          comment();
        }
      };
      if (
        phase === "before start" ||
        phase === "rebase" ||
        phase.startsWith("wrong") ||
        phase.startsWith("old")
      ) {
        push();
      } else if (phase.includes("before notice")) {
        if (phase.includes("again")) {
          push("b".repeat(40));
        }
        const issues = h.github.rest.issues;
        const list = issues.listComments;
        let reads = 0;
        issues.listComments = (params) => {
          if (params.issue_number === 21 && ++reads === 2) {
            push();
          }
          return list(params);
        };
      } else if (phase.endsWith("after notice") || phase === "rebase with comment") {
        h.onComment = () => {
          h.onComment = null;
          push();
        };
      } else {
        const timeline = h.github.rest.issues.listEventsForTimeline;
        h.github.rest.issues.listEventsForTimeline = (params) => {
          h.github.rest.issues.listEventsForTimeline = timeline;
          push();
          return timeline(params);
        };
      }
      await h.run();
      if (phase.endsWith("on retry")) {
        assert.equal(h.writes.filter((write) => write.kind === "comment").length, 1);
      }
      if (phase.includes("force-push") || phase.includes("with comment")) {
        assert.deepEqual(h.closed(), []);
      } else {
        assert.deepEqual(h.closed(), [21]);
        if (phase.includes("before notice")) {
          assert.equal(row.comments.length, 1);
        }
        assert.ok(row.comments.at(-1).body.includes("head=" + row.pr.head.sha));
      }
    });
  }
  for (const change of ["hold", "reopened", "slot freed", "human comment"]) {
    it(`withholds a stale closure after a push with ${change}`, async () => {
      const h = harness(21);
      h.onComment = (row) => {
        h.onComment = null;
        row.timeline.push({ event: "committed", sha: row.pr.head.sha });
        row.pr.head.sha = "d".repeat(40);
        row.timeline.push({ event: "committed", sha: row.pr.head.sha });
        if (change === "human comment") {
          row.comments.push({
            id: 800,
            user: author,
            body: "Please check this handoff",
            created_at: now,
            updated_at: now,
          });
        } else if (change === "hold") {
          row.pr.labels.push({ name: HOLD });
        } else if (change === "reopened") {
          row.timeline.push({ event: "reopened", id: 900, created_at: now, actor: author });
        } else {
          h.rows.get(1).pr.state = "closed";
        }
      };
      await h.run();
      assert.deepEqual(h.closed(), []);
      assert.equal(h.writes.filter((write) => write.kind === "comment").length, 1);
    });
  }
  it("ignores stale label-only and stale-head events", async () => {
    const h = harness(21);
    h.rows.get(21).pr.labels = [{ name: LIMIT }];
    select(h, 21, "labeled");
    h.context.payload.label = { name: LIMIT };
    await h.run();
    assert.deepEqual(h.closed(), []);
    select(h, 21);
    h.rows.get(21).pr.head.sha = "c".repeat(40);
    await h.run();
    assert.deepEqual(h.closed(), []);
  });
  for (const action of ["opened", "reopened", "synchronize"]) {
    it(`cleans only the stale quota label for a held override on ${action}`, async () => {
      const h = harness(31, 0, 31, action);
      const row = h.rows.get(31);
      row.pr.labels = [{ name: LIMIT }, { name: HOLD }, { name: "r: too-many-prs-override" }];
      select(h, 31, action);
      await h.label();
      await h.run();
      assert.deepEqual(
        row.pr.labels.map((label) => label.name).toSorted(),
        [HOLD, "r: too-many-prs-override"].toSorted(),
      );
      assert.deepEqual(h.closed(), []);
      assert.equal(row.comments.length, 0);
      const writes = h.writes.length;
      await h.label();
      await h.run();
      assert.equal(h.writes.length, writes);
    });
  }
  for (const kind of ["app", "automation-branch", "maintainer", "hold"]) {
    it(`preserves the existing ${kind} protection`, async () => {
      const h = harness(21);
      const row = h.rows.get(21);
      if (kind === "app") {
        row.pr.user.type = "Bot";
      }
      if (kind === "automation-branch") {
        row.pr.head.ref = "clawsweeper/existing";
      }
      if (kind === "maintainer") {
        h.github.rest.teams.getMembershipForUserInOrg = async () => ({ data: { state: "active" } });
      }
      if (kind === "hold") {
        row.pr.labels = [{ name: HOLD }];
      }
      select(h, 21);
      await h.run();
      assert.deepEqual(h.closed(), []);
    });
  }
  it("binds reopenings to their own episode and preserves a stale retry", async () => {
    const h = harness(21, 0, 1, "reopened");
    const row = h.rows.get(1);
    row.pr.updated_at = "2026-12-25T00:00:00Z";
    row.timeline.push({ id: 900, event: "reopened", actor: author, created_at: row.pr.updated_at });
    select(h, 1, "reopened");
    await h.run();
    assert.deepEqual(h.closed(), [1]);
    row.pr.state = "open";
    row.pr.closed_by = undefined;
    row.pr.updated_at = "2026-12-26T00:00:00Z";
    row.timeline.push({ id: 901, event: "reopened", actor: author, created_at: row.pr.updated_at });
    await h.run();
    assert.deepEqual(h.closed(), [1]);
  });
  for (const workflow of ["labeler", "auto-response"]) {
    it(`loads the actual capacity reader from ${workflow} sparse checkout`, () => {
      const yaml = readFileSync(`.github/workflows/${workflow}.yml`, "utf8");
      const files = yaml
        .split("          sparse-checkout: |\n")[1]
        .split("          sparse-checkout-cone-mode:")[0]
        .trim()
        .split("\n")
        .map((line) => line.trim().replace(/^\//, ""));
      const directory = mkdtempSync(join(tmpdir(), "openclaw-capacity-sparse-"));
      try {
        for (const file of files) {
          const destination = join(directory, file);
          mkdirSync(dirname(destination), { recursive: true });
          cpSync(file, destination, { recursive: true });
        }
        const module = pathToFileURL(join(directory, "scripts/github/pr-capacity.mjs")).href;
        const script = `import assert from "node:assert/strict"; import { readContributorCapacity } from ${JSON.stringify(module)};
          let queried = false; const pr={number:1,state:"open",merged:false,user:{id:123,login:"contributor",type:"User"},head:{sha:"a".repeat(40),ref:"feature"},labels:[],pull_request:{}};
          const github={rest:{issues:{get:async()=>({data:pr})},pulls:{get:async()=>({data:pr})},teams:{getMembershipForUserInOrg:async()=>{throw Object.assign(new Error("not a member"),{status:404});}},repos:{getCollaboratorPermissionLevel:async()=>({data:{permission:"read",role_name:"read"}})}},graphql:async()=>{queried=true;throw new Error("fixture inventory unavailable");}};
          const result=await readContributorCapacity({github,context:{repo:{owner:"openclaw",repo:"openclaw"}},candidate:pr});assert.equal(queried,true);assert.equal(result.status,"reconcile");`;
        const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
          cwd: directory,
          encoding: "utf8",
          env: { PATH: process.env.PATH ?? "" },
        });
        assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    });
  }
  for (const [workflow, step] of [
    ["labeler", "Apply too-many-prs label"],
    ["auto-response", "Run Barnacle auto-response"],
  ]) {
    it(`verifies the protected slot through the actual ${workflow} workflow without App CI access`, async () => {
      const h = harness(21, 1);
      const checks = { ...h.github, rest: { ...h.github.rest } };
      const denied = () => {
        throw new Error("App lacks CI read permissions");
      };
      h.github.rest.actions = { listWorkflowRunsForRepo: denied };
      h.github.rest.checks = { listForRef: denied };
      h.github.rest.repos = { ...h.github.rest.repos, listCommitStatusesForRef: denied };
      const yaml = readFileSync(`.github/workflows/${workflow}.yml`, "utf8");
      const section = yaml.split(`      - name: ${step}`)[1].split("\n  backfill-pr-labels:")[0];
      for (const access of ["actions", "checks", "statuses"]) {
        assert.ok(yaml.split("    runs-on:")[0].includes(`      ${access}: read`));
      }
      assert.ok(section.includes("CAPACITY_READ_TOKEN: ${{ github.token }}"));
      const script = section
        .split("          script: |\n")[1]
        .split("\n")
        .filter((line) => line.startsWith("            "))
        .map((line) => line.slice(12))
        .join("\n");
      const execute = compileFunction(
        `return (async()=>{${script.replace(/[$][{][{].*?[}][}]/g, "2729701")}})()`,
        ["github", "context", "core", "require", "getOctokit"],
        { importModuleDynamically: constants.USE_MAIN_CONTEXT_DEFAULT_LOADER },
      );
      const attempt = process.env.GITHUB_RUN_ATTEMPT;
      process.env.GITHUB_RUN_ATTEMPT = "1";
      const previous = process.env.GITHUB_WORKSPACE;
      process.env.GITHUB_WORKSPACE = process.cwd();
      try {
        await execute(h.github, h.context, h.core, createRequire(import.meta.url), () => checks);
      } finally {
        if (attempt === undefined) {
          delete process.env.GITHUB_RUN_ATTEMPT;
        } else {
          process.env.GITHUB_RUN_ATTEMPT = attempt;
        }
        if (previous === undefined) {
          delete process.env.GITHUB_WORKSPACE;
        } else {
          process.env.GITHUB_WORKSPACE = previous;
        }
      }
      assert.ok(!h.rows.get(21).pr.labels.some((label) => label.name === LIMIT));
      assert.ok(
        h.messages.some((message) => message.includes("20 active, 1/10 protected")),
        h.messages.join("; "),
      );
      if (workflow === "auto-response") {
        assert.match(h.rows.get(21).comments[0].body, / admitted -->/);
      }
    });
  }
});

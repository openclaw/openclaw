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
          data([...rows.values()].find((row) => row.pr.head?.sha === ref)?.statuses ?? []),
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
          const runs = [...rows.values()].find((row) => row.pr.head?.sha === ref)?.runs ?? [];
          return data({ check_runs: runs, total_count: runs.length });
        },
      },
      actions: {
        listWorkflowRunsForRepo: async ({ head_sha }) => {
          const runs =
            [...rows.values()].find((row) => row.pr.head?.sha === head_sha)?.workflows ?? [];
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
    if (variables.login) {
      if (h.inventoryError) {
        throw new Error("inventory unavailable");
      }
      const open = [...rows.values()].filter((row) => row.pr.state === "open");
      const start = Number(variables.after ?? 0);
      return {
        rateLimit,
        user: {
          databaseId: author.id,
          pullRequests: {
            totalCount: open.length + (h.incompleteInventory ? 1 : 0),
            nodes: open.slice(start, start + 100).map(({ pr }) => ({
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

function withdrawal(reason = "Closing this PR to free a PR slot.") {
  const h = harness(3, 3);
  const row = h.rows.get(3);
  const closed = "2027-01-01T00:00:00Z";
  const created = "2026-12-31T23:59:59Z";
  Object.assign(row.pr, {
    state: "closed",
    closed_by: author,
    closed_at: closed,
    updated_at: closed,
  });
  row.comments.push({
    id: 451,
    user: author,
    body: reason,
    created_at: created,
    updated_at: created,
  });
  row.timeline.push(
    { id: 451, event: "commented", actor: author, created_at: created },
    { id: 452, event: "closed", actor: author, created_at: closed },
  );
  select(h, 3, "closed");
  for (const number of [1, 2]) {
    const issue = h.rows.get(number);
    issue.pr = {
      number,
      node_id: `issue-${number}`,
      state: "open",
      locked: false,
      labels: [],
      user: author,
      updated_at: created,
    };
    issue.comments = [];
    issue.timeline = [];
    issue.links = [{ id: row.pr.node_id, state: "CLOSED" }];
  }
  const graphql = h.github.graphql;
  const connection = (nodes) => ({
    nodes,
    totalCount: nodes.length,
    pageInfo: { hasNextPage: false },
  });
  h.github.graphql = async (query, variables) => {
    if (!query.includes("closingIssuesReferences")) {
      return graphql(query, variables);
    }
    assert.equal(variables.number, 3);
    assert.match(query, /closedByPullRequestsReferences\(.*includeClosedPrs:\s*true/);
    const issues = [1, 2].map((number) => {
      const { pr, links } = h.rows.get(number);
      return {
        id: pr.node_id,
        number,
        state: pr.state.toUpperCase(),
        locked: pr.locked,
        duplicateOf: null,
        updatedAt: pr.updated_at,
        repository: { nameWithOwner: "openclaw/openclaw" },
        closedByPullRequestsReferences: connection(links),
      };
    });
    const links = connection(issues);
    h.onLinks?.(links);
    return {
      rateLimit: { cost: 1 },
      repository: {
        pullRequest: {
          id: row.pr.node_id,
          state: row.pr.state.toUpperCase(),
          headRefOid: row.pr.head.sha,
          updatedAt: row.pr.updated_at,
          closingIssuesReferences: links,
        },
      },
    };
  };
  return h;
}

describe("capacity withdrawals", () => {
  for (const reason of [
    "Closing to stay under the 20-PR limit.",
    "Withdrawing due to the open PR limit.",
  ]) {
    it(reason, async () => {
      const h = withdrawal(reason);
      await h.run();
      assert.equal(h.writes.length, 2, h.messages.join("; "));
    });
  }
  for (const reason of [
    "Closing.",
    "Not closing to free a PR slot.",
    "Closing to free a PR slot and because this was declined.",
    "Closing to free a PR slot. Please do not pursue this.",
    "> Closing to free a PR slot.",
  ]) {
    it(`defers ambiguous intent: ${reason}`, async () => {
      const h = withdrawal(reason);
      await h.run();
      assert.deepEqual(h.writes, []);
      assert.match(h.messages.join(";"), /manually/);
    });
  }
  for (const [name, change] of Object.entries({
    "other closer": (row) => (row.timeline.at(-1).actor = bot),
    "earlier closure": (row) => (row.timeline.at(-1).created_at = row.comments.at(-1).created_at),
    "unrelated later closure": (row) => (row.timeline.at(-1).created_at = now),
    "another commenter": (row) => (row.comments.at(-1).user = bot),
    "earlier comment": (row) =>
      Object.assign(row.comments.at(-1), { created_at: at(5), updated_at: at(5) }),
    "edited reason": (row) => (row.comments.at(-1).updated_at = now),
    "declined work": (row) => row.pr.labels.push({ name: "r: duplicate" }),
    "author follow-up after review": (row) =>
      row.comments.unshift({
        id: 450,
        user: author,
        created_at: row.pr.closed_at,
        updated_at: row.pr.closed_at,
        body: "Please leave this alone.",
      }),
    "human rejection": (row) =>
      row.comments.unshift({ id: 450, user: { id: 999, type: "User" }, body: "Declined." }),
    "maintainer hold": (row) => row.pr.labels.push({ name: "hold" }),
    "requested changes": (row) => (row.reviewDecision = "CHANGES_REQUESTED"),
    "historical pass": (row) =>
      (row.comments[0].body = row.comments[0].body.replaceAll(row.pr.head.sha, "e".repeat(40))),
    "late CI gate": (row) => (row.statuses[0].created_at = now),
    "undated gate": (row) => (row.statuses[0].created_at = null),
    "late check": (row) => (row.runs[0].completed_at = now),
    "late review publication": (row) => (row.comments[0].updated_at = now),
    "workflow rerun": (_, h) => (h.runAttempt = 2),
    "outgoing replacement": (row) => (row.pr.body = "Fixes #1. Superseded by #920."),
    "missing history": (row) => (row.readError = true),
    reopened: (row) => (row.pr.state = "open"),
    reclosed: (row) =>
      row.timeline.unshift({ event: "reopened", actor: author, created_at: at(4) }),
    merged: (row) => (row.pr.merged = true),
    "replacement referencing the original": (row) =>
      row.timeline.unshift({
        event: "cross-referenced",
        source: { issue: { pull_request: {} } },
      }),
    "incomplete links": (_, h) => (h.onLinks = (links) => (links.pageInfo.hasNextPage = true)),
    "wrong event actor": (_, h) => (h.context.payload.sender = bot),
  })) {
    it(`does not notify on ${name}`, async () => {
      const h = withdrawal();
      change(h.rows.get(3), h);
      await h.run();
      assert.deepEqual(h.writes, []);
    });
  }
  for (const [name, change] of Object.entries({
    "open successor": (issue) => issue.links.push({ id: "other", state: "OPEN" }),
    "merged successor": (issue) => issue.links.push({ id: "other", state: "MERGED" }),
    "unconfirmed original": (issue) => (issue.links = []),
    "closed issue": (issue) => (issue.pr.state = "closed"),
    "locked issue": (issue) => (issue.pr.locked = true),
    "held issue": (issue) => issue.pr.labels.push({ name: "bad-barnacle" }),
    "native duplicate": (_, h) =>
      (h.onLinks = (links) => (links.nodes[0].duplicateOf = { id: "canonical" })),
    "another PR referencing the issue": (issue) =>
      issue.timeline.push({
        event: "cross-referenced",
        source: { issue: { node_id: "other", pull_request: {} } },
      }),
    "another repository": (_, h) =>
      (h.onLinks = (links) => (links.nodes[0].repository.nameWithOwner = "other/project")),
    "partial successor history": (_, h) =>
      (h.onLinks = (links) => links.nodes[0].closedByPullRequestsReferences.totalCount++),
  })) {
    it(`skips only the issue with ${name}`, async () => {
      const h = withdrawal();
      change(h.rows.get(1), h);
      await h.run();
      assert.deepEqual(h.writes, [{ kind: "comment", number: 2 }]);
    });
  }
  it("rechecks the original between issues", async () => {
    const h = withdrawal();
    h.onComment = () => (h.rows.get(3).pr.state = "open");
    await h.run();
    assert.deepEqual(h.writes, [{ kind: "comment", number: 1 }]);
  });
  for (const [name, merged, updated] of [
    ["merged work", at(1), at(1)],
    ["a recent reference", null, at(5)],
    ["missing timing", null, null],
  ]) {
    it("distinguishes a prior unmerged attempt from " + name, async () => {
      const h = withdrawal();
      for (const n of [1, 2]) {
        h.rows.get(n).timeline.push({
          event: "cross-referenced",
          created_at: at(1),
          updated_at: n === 1 ? at(1) : updated,
          source: {
            issue: {
              node_id: "prior",
              state: "closed",
              closed_at: at(2),
              pull_request: { merged_at: n === 1 ? null : merged },
            },
          },
        });
      }
      await h.run();
      assert.deepEqual(h.writes, [{ kind: "comment", number: 1 }]);
    });
  }
  for (const failure of ["lost response", "unavailable readback", "rejected write", "wrong App"]) {
    it("continues to the next issue: " + failure, async () => {
      const h = withdrawal();
      const api = h.github.rest.issues;
      const create = api.createComment;
      const get = api.getComment;
      const attempts = [];
      api.createComment = async (params) => {
        attempts.push(params.issue_number);
        if (params.issue_number === 1 && failure === "rejected write") {
          throw Object.assign(new Error(failure), { status: 403 });
        }
        const response = await create(params);
        if (params.issue_number === 1 && failure === "wrong App") {
          h.rows.get(1).comments[0].performed_via_github_app.id = 99;
        }
        if (params.issue_number === 1 && failure === "lost response") {
          h.rows
            .get(3)
            .timeline.push({ event: "cross-referenced", source: { issue: h.rows.get(1).pr } });
          throw new Error(failure);
        }
        return response;
      };
      api.getComment = (params) => {
        if (attempts.length === 1 && failure === "unavailable readback") {
          throw new Error(failure);
        }
        return get(params);
      };
      if (failure === "rejected write") {
        await assert.rejects(h.run(), /unconfirmed.*#1.*create.*403/i);
      } else if (failure === "wrong App") {
        await assert.rejects(h.run(), /unconfirmed.*#1.*receipt mismatch/i);
      } else {
        await h.run();
      }
      assert.deepEqual(attempts, [1, 2]);
      assert.equal(h.rows.get(1).comments.length, failure === "rejected write" ? 0 : 1);
      assert.equal(h.rows.get(2).comments.length, 1);
    });
  }
  it("preserves the original link once per issue across retries", async () => {
    const h = withdrawal();
    await h.run();
    await h.run();
    assert.deepEqual(h.writes, [
      { kind: "comment", number: 1 },
      { kind: "comment", number: 2 },
    ]);
    for (const n of [1, 2]) {
      assert.equal(
        h.rows.get(n).comments[0].body,
        `To free a PR slot, the author closed [PR #3](https://github.com/openclaw/openclaw/pull/3) without merging it.\n\n<!-- barnacle-withdrawal:v1 pr=3 issue=${n} -->\n`,
      );
    }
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
        if (workflow === "auto-response") {
          const close = withdrawal();
          close.rows.get(3).timeline.at(-1).created_at = "2027-01-01T00:00:01Z";
          const { issues } = close.github.rest;
          const app = { rest: { issues } };
          close.github.rest.issues = { ...issues, createComment: denied, getComment: denied };
          await execute(
            app,
            close.context,
            close.core,
            createRequire(import.meta.url),
            () => close.github,
          );
          assert.deepEqual(close.writes, [
            { kind: "comment", number: 1 },
            { kind: "comment", number: 2 },
          ]);
        }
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

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { isDeepStrictEqual } from "node:util";
import {
  runBarnacleAutoResponse,
  managedLabelSpecs,
} from "../../scripts/github/barnacle-auto-response.mjs";
import { cheapProtection, reader, snapshotOf } from "../../scripts/github/barnacle-state.mjs";
import {
  closeMessage,
  closeBody,
  noticeBody,
  policyFor,
  auditRecentBugClosures,
  evaluateItem,
  runStaleLifecycle,
  selectScanSlice,
} from "../../scripts/github/stale-lifecycle.mjs";

const NOW = Date.parse("2026-10-14T12:00:00Z");
const HEAD = "a".repeat(40);
const BOUNDARY_LABEL = "merge-risk: 🚨 security-boundary";
const OLD = "2026-07-01T00:00:00Z";
const WARNING = "2026-08-01T00:00:00Z";
const RECENT = "2026-10-14T10:00:00Z";
const bot = { id: 257215752, type: "Bot", login: "openclaw-barnacle[bot]" };
const human = { id: 123, type: "User", login: "contributor" };
const warningBody =
  "This pull request has been automatically marked as stale due to inactivity.\nPlease add updates or it will be closed.";

function comment(id, body, at = WARNING, user = bot) {
  return {
    id,
    node_id: `comment-${id}`,
    body,
    user,
    created_at: at,
    updated_at: at,
    performed_via_github_app: user === bot ? { id: 2729701 } : null,
  };
}

function snapshot(number = 10) {
  const value = {
    pr: {
      number,
      node_id: `pr-${number}`,
      state: "open",
      merged: false,
      head: { sha: HEAD, ref: "feature", repo: { id: 55, owner: { login: "fork-owner" } } },
      user: human,
      author_association: "CONTRIBUTOR",
      created_at: OLD,
      updated_at: RECENT,
      labels: [{ name: "stale" }],
      assignees: [],
    },
    comments: [],
    reviews: [],
    reviewComments: [],
    timeline: [],
    runs: [],
    statuses: [],
    checkRollup: "FAILURE",
    workflowRuns: [
      {
        id: 900,
        head_sha: HEAD,
        head_branch: "feature",
        head_repository: { id: 55 },
        event: "pull_request_target",
        created_at: "2026-07-02T00:00:00Z",
      },
    ],
    edits: [],
    lastEditedAt: null,
    ownershipProtection: null,
  };
  value.comments = [comment(1, noticeBody(value.pr))];
  return value;
}

function commentForItem(entry, source, target) {
  return { ...entry, body: entry.body.replace(`item=${source} `, `item=${target} `) };
}

function harness(seed = snapshot(), onComment = null) {
  const state = structuredClone(seed);
  const writes = [];
  const pages = [];
  let nextId = 200;
  const data = (value) => ({ data: structuredClone(value) });
  const list =
    (endpoint, rows, key) =>
    async ({ page = 1, issue_number }) => {
      pages.push({ endpoint, page });
      const values = rows()
        .slice((page - 1) * 100, page * 100)
        .map((value) =>
          endpoint === "comments" && issue_number
            ? commentForItem(value, seed.pr.number, issue_number)
            : value,
        );
      return data(key ? { [key]: values } : values);
    };
  const github = {
    rest: {
      rateLimit: {
        get: async () =>
          data({
            resources: {
              core: { remaining: 15000, reset: 1800000000 },
              graphql: { remaining: 5000, reset: 1800000000 },
            },
          }),
      },
      pulls: {
        get: async () => data(state.pr),
        list: list("pulls", () => (state.pr.state === "open" ? [state.pr] : [])),
        listReviewComments: list("review-comments", () => state.reviewComments),
        update: async () => {
          writes.push("close");
          state.pr.state = "closed";
          return data(state.pr);
        },
      },
      issues: {
        get: async () =>
          data({ ...state.pr, closed_by: bot, ...(state.pr.head ? { pull_request: {} } : {}) }),
        listForRepo: list("issues", () => []),
        getLabel: async ({ name }) => data(managedLabelSpecs[name]),
        createLabel: async () => {},
        updateLabel: async () => {},
        update: async ({ state: value, state_reason }) => {
          writes.push("close");
          state.pr.state = value;
          state.pr.state_reason = state_reason;
          state.pr.closed_at = new Date(NOW).toISOString();
          return data(state.pr);
        },
        lock: async () => {
          writes.push("lock");
          state.pr.locked = true;
          return data(state.pr);
        },
        listComments: list("comments", () => state.comments),
        listEventsForTimeline: list("timeline", () => state.timeline),
        createComment: async ({ body }) => {
          writes.push(
            body === closeMessage || body.startsWith("Closing as not planned after")
              ? "close-comment"
              : "warning",
          );
          const created = comment(nextId++, body, new Date(NOW).toISOString());
          state.comments.push(created);
          onComment?.(state);
          return data(created);
        },
        getComment: async ({ comment_id }) =>
          data(state.comments.find((item) => item.id === comment_id)),
        addLabels: async () => {
          writes.push("label");
          return data([]);
        },
        removeLabel: async () => {
          writes.push("unlabel");
          return data({});
        },
      },
      checks: { listForRef: list("checks", () => state.runs, "check_runs") },
      actions: {
        listWorkflowRunsForRepo: list("workflow-runs", () => state.workflowRuns, "workflow_runs"),
      },
      repos: {
        getCollaboratorPermissionLevel: async () => data({ permission: "read", role_name: "read" }),
        listCommitStatusesForRef: list("statuses", () => state.statuses),
      },
      teams: {
        getMembershipForUserInOrg: async () => {
          throw Object.assign(new Error("not a member"), { status: 404 });
        },
      },
    },
    graphql: async (query, variables = {}) => {
      const rateLimit = { remaining: 5000, resetAt: "2027-01-15T08:00:00Z", cost: 1 };
      if (variables.ids || variables.id) {
        const contents = [
          { ...state.pr, lastEditedAt: state.lastEditedAt },
          ...state.comments,
          ...state.reviewComments,
          ...state.reviews,
        ];
        const nodes = (variables.ids ?? [variables.id]).map((id) => {
          const content = contents.find((item) => item.node_id === id || item.id === id);
          if (!content) {
            return null;
          }
          const edits = [];
          for (const edit of state.edits) {
            if (edit.nodeId === id) {
              edits.push({ ...edit, id: `${id}-edit-${edits.length}` });
            }
          }
          edits.reverse();
          const start = Number(variables.after ?? 0);
          pages.push({ endpoint: "edits", id, start });
          return {
            id,
            lastEditedAt: content.lastEditedAt ?? edits[0]?.editedAt ?? null,
            userContentEdits: {
              totalCount: edits.length,
              nodes: edits.slice(start, start + 100),
              pageInfo: {
                hasNextPage: edits.length > start + 100,
                endCursor: String(start + 100),
              },
            },
          };
        });
        return { rateLimit, ...(variables.ids ? { nodes } : { node: nodes[0] }) };
      }
      return {
        rateLimit: { remaining: 5000, resetAt: "2027-01-15T08:00:00Z", cost: 1 },
        repository: {
          issue: { id: state.pr.node_id, lastEditedAt: state.lastEditedAt },
          object: { oid: state.pr.head?.sha, statusCheckRollup: { state: state.checkRollup } },
          pullRequest: {
            id: state.pr.node_id,
            lastEditedAt: state.lastEditedAt,
            reviews: {
              nodes: state.reviews.map((review) => ({
                ...review,
                id: review.node_id,
                databaseId: review.id,
              })),
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      };
    },
  };
  const options = {
    github,
    checksGithub: github,
    mutationGithub: github,
    expectedAppId: 2729701,
    includeIssues: !seed.pr.head,
    includePrs: Boolean(seed.pr.head),
    targetKind: seed.pr.head ? "pull-request" : "issue",
    context: { repo: { owner: "example", repo: "project" } },
    core: { info() {}, warning() {} },
    targets: [seed.pr.number],
    now: () => NOW,
  };
  return { state, writes, pages, options };
}

function batchHarness(...members) {
  let active = members[0];
  const github = { rest: {}, graphql: (...args) => active.options.github.graphql(...args) };
  for (const [group, methods] of Object.entries(active.options.github.rest)) {
    github.rest[group] = {};
    for (const method of Object.keys(methods)) {
      github.rest[group][method] = async (params) => {
        if (group === "pulls" && method === "get") {
          active = members.find((member) => member.state.pr.number === params.pull_number);
        }
        return active.options.github.rest[group][method](params);
      };
    }
  }
  github.rest.pulls.list = async () => ({
    data: members.map((member) => structuredClone(member.state.pr)),
  });
  return {
    ...members[0].options,
    github,
    checksGithub: github,
    mutationGithub: github,
    targets: [],
    dryRun: false,
  };
}

function delayOwnCommentTimestamp(h, duringObservation = () => {}) {
  const { issues, pulls, repos } = h.options.github.rest;
  const resource = h.state.pr.head ? pulls : issues;
  const { get } = resource;
  const { createComment } = issues;
  const { getCollaboratorPermissionLevel } = repos;
  let previous;
  let observations = 0;
  issues.createComment = async (params) => {
    previous = h.state.pr.updated_at;
    const response = await createComment(params);
    h.state.pr.updated_at = new Date(NOW + 1000).toISOString();
    return response;
  };
  resource.get = async (params) => {
    const response = await get(params);
    if (previous) {
      response.data.updated_at = previous;
      previous = undefined;
      observations = 1;
    }
    return response;
  };
  repos.getCollaboratorPermissionLevel = async (params) => {
    if (observations) {
      duringObservation(h.state, observations++);
    }
    return getCollaboratorPermissionLevel(params);
  };
}

const replyDuringObservation = (state, observation) => {
  if (observation !== 1) {
    return;
  }
  state.comments.push(comment(999, "Still reproducible.", state.pr.updated_at, human));
};

function issueSnapshot({ assigned = false, bug = false } = {}) {
  const value = snapshot();
  delete value.pr.head;
  value.pr.assignees = assigned ? [human] : [];
  value.pr.labels = bug ? [{ name: "bug" }] : [];
  value.workflowRuns = [];
  value.comments = [];
  return value;
}

const WAITING = "status: ⏳ waiting on maintainer";
const READY = "status: 👀 ready for maintainer look";
const DECISION = "status: needs maintainer proof decision";
const DAY = 86_400_000;

function statusEvent(name, created_at, event = "labeled") {
  return { event, label: { name }, created_at, actor: { id: 274271284, type: "Bot" } };
}

function blockedCi() {
  return {
    ...snapshot().workflowRuns[0],
    event: "pull_request",
    path: ".github/workflows/ci.yml",
    status: "completed",
    conclusion: "action_required",
    pull_requests: [],
    updated_at: WARNING,
  };
}

function handOff(seed, label, at = "2026-09-01T00:00:00Z") {
  seed.pr.labels.push({ name: label });
  seed.timeline.push(statusEvent(label, at));
  if (seed.pr.head) {
    const state = label === READY ? "ready" : "blocked";
    const handoff =
      label === DECISION ? "needs_maintainer_proof_decision" : "waiting_on_maintainer";
    const body = [
      ...(state === "blocked"
        ? [
            `<!-- clawsweeper-verdict:needs-human item=${seed.pr.number} sha=${HEAD} confidence=high updated_at=${OLD} reviewed_at=${at} lease_owner=fixture lease_comment_id=77 source_revision=${"c".repeat(64)} handoff=${handoff} hold=blocked findings=0 -->`,
          ]
        : []),
      `<!-- clawsweeper-review-state:${state} item=${seed.pr.number} sha=${HEAD} v=1 -->`,
      `<!-- clawsweeper-review-version item=${seed.pr.number} reviewed_at=${at} sha=${HEAD} source_revision=${"c".repeat(64)} lease_owner=fixture lease_comment_id=77 v=1 -->`,
      `<!-- clawsweeper-review item=${seed.pr.number} -->`,
    ].join("\n\n");
    seed.comments.push({
      ...comment(99, body, at, { id: 274271284, type: "Bot" }),
      performed_via_github_app: { id: 3306130 },
    });
    seed.checkRollup = "PENDING";
  } else {
    seed.pr.labels.push({ name: "clawsweeper:needs-product-decision" });
    seed.timeline.push(statusEvent("clawsweeper:needs-product-decision", at));
  }
  return seed;
}

describe("Barnacle maintainer handoffs", () => {
  for (const [kind, label, idle, grace] of [
    ["issue", WAITING, 7, 7],
    ["bug", WAITING, 30, 14],
    ["pr", WAITING, 7, 7],
    ["pr", READY, 7, 7],
    ["pr", DECISION, 7, 7],
  ]) {
    it(`gives ${kind} a full window and new grace when automation releases ${label}`, async () => {
      const seed = kind === "pr" ? snapshot() : issueSnapshot({ bug: kind === "bug" });
      seed.comments = [comment(1, noticeBody(seed.pr))];
      handOff(seed, label);
      const h = harness(seed);
      const run = (at) => runStaleLifecycle({ ...h.options, now: () => at, dryRun: false });
      assert.equal((await run(NOW)).decisions[0].reason, "maintainer-handoff");
      assert.deepEqual(h.writes, []);
      h.state.pr.labels = h.state.pr.labels.filter(({ name }) => name !== label);
      h.state.timeline.push(
        statusEvent(label, new Date(NOW - idle * DAY).toISOString(), "unlabeled"),
      );
      const before = await run(NOW - 1);
      assert.equal(before.decisions[0].eligibleAt, new Date(NOW).toISOString());
      assert.equal((await run(NOW)).decisions[0].action, "warn");
      assert.equal((await run(NOW + grace * DAY - 1)).decisions[0].reason, "warning-grace");
      assert.equal((await run(NOW + grace * DAY)).closed, 1);
      assert.deepEqual(h.writes, [
        ...(kind === "pr" ? ["unlabel"] : []),
        "warning",
        "label",
        "close-comment",
        "close",
      ]);
      if (kind === "bug") {
        h.state.pr.closed_at = new Date(NOW + grace * DAY).toISOString();
        h.state.timeline.push({ event: "closed", created_at: h.state.pr.closed_at, actor: bot });
        h.options.github.rest.issues.listForRepo = async () => ({ data: [h.state.pr] });
        assert.deepEqual(
          (await auditRecentBugClosures({ ...h.options, now: () => NOW + grace * DAY })).violations,
          [],
        );
      }
    });
  }

  it("audits an unchanged pre-handoff v2 receipt after later routing edits", async () => {
    const seed = issueSnapshot({ bug: true });
    const closed = new Date(NOW).toISOString();
    Object.assign(seed.pr, { state: "closed", state_reason: "not_planned", closed_at: closed });
    const notice = [
      "This bug report has had no qualifying human activity for 30 days. Please retest on the current release and share the result.",
      "Without new human activity, Barnacle may close it as not planned 14 days after this message was posted. This is administrative inactivity cleanup, not a claim that the problem is fixed.",
      "A human update restarts the inactivity clock; a new PR head also restarts it. A maintainer can add no-stale for a durable hold, or bad-barnacle to suppress Barnacle. Remove the hold when work can resume.",
      "<!-- barnacle-stale:v2 item=10 kind=issue lane=bug head=none -->\n",
    ].join("\n");
    const receipt =
      "Closing as not planned after the inactivity notice and full retest/update grace. This is an administrative close; the reported problem has not been confirmed fixed. Please reopen with current reproduction details if it still occurs.\n\n<!-- barnacle-close:v2 item=10 warning=1 activity=2026-07-01T00:00:00.000Z -->\n";
    seed.comments = [comment(1, notice, "2026-09-05T00:00:00Z"), comment(2, receipt, RECENT)];
    const retry = harness({ ...issueSnapshot({ bug: true }), comments: seed.comments });
    const resumed = await runStaleLifecycle({ ...retry.options, dryRun: false });
    assert.deepEqual(retry.writes, ["close"]);
    assert.equal(resumed.closed, 1);
    assert.deepEqual(retry.state.comments, seed.comments);
    for (const change of ["id", "body", "hold", "replaced"]) {
      const pending = harness({ ...issueSnapshot({ bug: true }), comments: seed.comments });
      const issues = pending.options.github.rest.issues;
      const readback = issues.getComment;
      issues.getComment = async (params) => {
        assert.equal(params.comment_id, 2);
        const response = await readback(params);
        if (change === "id") {
          response.data.id = 3;
        } else if (change === "body") {
          response.data.body = closeBody(pending.state.pr, 1, Date.parse(OLD));
        } else if (change === "hold") {
          handOff(pending.state, WAITING, RECENT);
        } else {
          pending.state.comments[1].body = closeBody(pending.state.pr, 1, Date.parse(OLD));
        }
        return response;
      };
      await assert.rejects(
        runStaleLifecycle({ ...pending.options, dryRun: false }),
        /readback mismatch|changed-before-close/,
      );
      assert.deepEqual(pending.writes, []);
    }
    seed.pr.labels.push(WAITING, "clawsweeper:needs-product-decision");
    seed.timeline = [
      statusEvent(WAITING, "2026-07-20T00:00:00Z"),
      statusEvent(WAITING, WARNING, "unlabeled"),
      { event: "closed", created_at: closed, actor: bot },
      statusEvent(WAITING, closed),
      statusEvent("clawsweeper:needs-product-decision", closed),
    ];
    const h = harness(seed);
    h.options.github.rest.issues.listForRepo = async () => ({ data: [h.state.pr] });
    const audit = () => auditRecentBugClosures(h.options);
    assert.deepEqual((await audit()).violations, []);
    assert.deepEqual((await audit()).violations, []);
    assert.deepEqual(h.state.comments, seed.comments);
    h.state.timeline[1].created_at = "2026-09-04T00:00:00Z";
    assert.deepEqual((await audit()).violations, []);
    const duringRollout = structuredClone(h.state);
    duringRollout.timeline = [
      statusEvent(WAITING, WARNING),
      statusEvent("clawsweeper:needs-product-decision", WARNING),
      { event: "closed", created_at: closed, actor: bot },
    ];
    const mixed = harness(duringRollout);
    mixed.options.github.rest.issues.listForRepo = async () => ({ data: [mixed.state.pr] });
    const replay = () => auditRecentBugClosures(mixed.options);
    assert.deepEqual((await replay()).violations, []);
    assert.deepEqual((await replay()).violations, []);
    assert.deepEqual(mixed.state.comments, seed.comments);
    mixed.state.comments[0] = comment(1, notice, "2026-10-06T00:00:00Z");
    await assert.rejects(replay(), /premature/);
    mixed.state.comments[0] = comment(1, notice, "2026-09-05T00:00:00Z");
    mixed.state.comments[1].updated_at = closed;
    await assert.rejects(replay(), /premature/);
    mixed.state.comments[1] = comment(2, receipt, RECENT, human);
    await assert.rejects(replay(), /premature/);
    mixed.state.comments[1] = comment(2, receipt.replace("warning=1", "warning=3"), RECENT);
    await assert.rejects(replay(), /premature/);
    mixed.state.comments[1] = comment(2, closeBody(mixed.state.pr, 1, Date.parse(OLD)), RECENT);
    await assert.rejects(replay(), /premature/);
    assert.deepEqual(mixed.writes, []);
    const reporterOnly = structuredClone(h.state);
    reporterOnly.pr.labels = ["bug", WAITING, "clawsweeper:needs-info"];
    reporterOnly.timeline = [
      statusEvent(WAITING, WARNING),
      statusEvent("clawsweeper:needs-info", RECENT),
      { event: "closed", created_at: closed, actor: bot },
    ];
    const legacy = harness(reporterOnly);
    legacy.options.github.rest.issues.listForRepo = async () => ({ data: [legacy.state.pr] });
    assert.deepEqual((await auditRecentBugClosures(legacy.options)).violations, []);
    assert.deepEqual(legacy.state.comments, seed.comments);
    assert.deepEqual(legacy.writes, []);
    h.state.timeline.unshift(statusEvent("clawsweeper:needs-maintainer-review", OLD));
    h.state.pr.labels.push("clawsweeper:needs-maintainer-review");
    assert.deepEqual((await audit()).violations, []);
    h.state.comments[1].body = closeBody(h.state.pr, 1, Date.parse(OLD));
    await assert.rejects(audit(), /premature/);
    assert.deepEqual(h.writes, []);
  });

  it("keeps advisory labels, ordinary review requests and handoff prose out of the hold policy", () => {
    const seed = snapshot();
    seed.pr.labels.push(
      "clawsweeper:needs-maintainer-review",
      "clawsweeper:needs-product-decision",
    );
    seed.comments.push(comment(2, WAITING, OLD, human));
    seed.timeline.push({ event: "review_requested", actor: human, created_at: OLD });
    assert.equal(evaluateItem(seed, NOW).action, "close");
    for (const label of [WAITING, DECISION]) {
      assert.equal(cheapProtection({ ...seed.pr, labels: [label] }), null);
    }
  });

  it("shows one weekly queue row per held item, escalates oldest first and drops released items", async () => {
    const start = new Date(NOW - 7 * DAY).toISOString();
    const review = harness(handOff(snapshot(10), READY, start));
    const approval = harness(handOff(snapshot(11), DECISION, start));
    approval.state.workflowRuns = [{ ...blockedCi(), pull_requests: [{ number: 11 }] }];
    const tables = [];
    const summary = {
      addHeading() {
        return this;
      },
      addTable(rows) {
        tables.push(rows);
        return this;
      },
      addCodeBlock() {
        return this;
      },
      async write() {},
    };
    const scan = async (at) =>
      (
        await runStaleLifecycle({
          ...batchHarness(review, approval),
          core: { info() {}, summary },
          now: () => at,
        })
      ).maintainerQueue;
    assert.deepEqual(
      (await scan(NOW - 1)).map((row) => row.number),
      [11],
    );
    const queue = await scan(NOW);
    assert.deepEqual(
      queue.map(({ number, task, priority }) => [number, task, priority]),
      [
        [11, "authorize CI", "escalate"],
        [10, "review", "remind"],
      ],
    );
    assert.match(tables.at(-1)[2][0], /project\/issues\/10/);
    assert.deepEqual(await scan(NOW + 6 * 3600_000), queue);
    assert.partialDeepStrictEqual((await scan(NOW + 7 * DAY))[1], {
      priority: "escalate",
      due: "2026-10-21T12:00:00.000Z",
    });
    review.state.pr.labels = [];
    review.state.timeline.push(statusEvent(READY, RECENT, "unlabeled"));
    assert.deepEqual(
      (await scan(NOW)).map((row) => row.number),
      [11],
    );
    assert.deepEqual([...review.writes, ...approval.writes], []);
  });

  it("requires a matching leased durable review and accepts both blocked proof variants", () => {
    const seed = handOff(snapshot(), DECISION);
    const marker = seed.comments.at(-1);
    const original = marker.body;
    const untyped = original.split("\n\n").slice(1).join("\n\n");
    assert.equal(evaluateItem(seed, NOW).task, "proof decision");
    marker.body = original.replace(" v=1 -->", " v=1 hold=maintainer_decision -->");
    assert.equal(evaluateItem(seed, NOW).task, "proof decision");
    for (const body of [
      untyped,
      untyped.split("\n")[0],
      original.replace("item=10", "item=11"),
      original.replace("needs_maintainer_proof_decision", "waiting_on_maintainer"),
      original.replace("lease_owner=fixture", "lease_owner=another"),
      original.replace("lease_comment_id=77", "lease_comment_id=78"),
      original.replace("reviewed_at=2026-09", "reviewed_at=2026-08"),
      original.replace(
        "handoff=needs_maintainer_proof_decision hold=blocked",
        "hold=review_failed",
      ),
      original.replace("hold=blocked", "hold=normalization_failed"),
      original.replace("review-version item=10", "review-version item=11"),
      original.replace("review item=10", "review item=11"),
      original.replace(HEAD, "b".repeat(40)),
      original.replace("lease_owner=fixture", "lease_owner=unknown"),
      original.replace("lease_comment_id=77", "lease_comment_id=0"),
      original.replace("reviewed_at=2026", "reviewed_at=invalid"),
      original + "\nquoted review",
      original.replace("state:blocked", "state:ready"),
      untyped
        .replace("state:blocked", "state:needs-changes")
        .replace("reviewed_at=2026-09", "reviewed_at=2026-08"),
    ]) {
      marker.body = body;
      assert.equal(evaluateItem(seed, NOW).reason, "unknown-maintainer-handoff");
    }
    marker.body = original;
    marker.performed_via_github_app.id = 1;
    assert.equal(evaluateItem(seed, NOW).reason, "unknown-maintainer-handoff");
    marker.performed_via_github_app.id = 3306130;
    marker.body = untyped.replace(" v=1 -->", " v=1 hold=maintainer_decision -->");
    assert.equal(evaluateItem(seed, NOW).task, "proof decision");
    seed.pr.labels = [WAITING];
    seed.timeline = [statusEvent(WAITING, WARNING)];
    marker.body = original.replace("needs_maintainer_proof_decision", "waiting_on_maintainer");
    assert.equal(evaluateItem(seed, NOW).task, "review");
    marker.body = untyped.replace(" v=1 -->", " v=1 hold=maintainer_decision -->");
    assert.equal(evaluateItem(seed, NOW).task, "maintainer decision");
  });

  it("preserves a generic replacement block without assigning the previous proof task", async () => {
    const h = harness(handOff(snapshot(), DECISION));
    const scan = () => runStaleLifecycle({ ...h.options, dryRun: false });
    assert.equal((await scan()).maintainerQueue[0]?.task, "proof decision");
    const latest = h.state.comments.at(-1);
    latest.updated_at = RECENT;
    latest.body = latest.body
      .replaceAll("2026-09-01T00:00:00Z", RECENT)
      .replace("handoff=needs_maintainer_proof_decision hold=blocked", "hold=review_failed");
    const result = await scan();
    assert.deepEqual(result.maintainerQueue, []);
    assert.equal(result.decisions[0].reason, "unknown-maintainer-handoff");
    h.state.pr.labels = ["stale"];
    h.state.timeline.push(statusEvent(DECISION, RECENT, "unlabeled"));
    assert.equal((await scan()).decisions[0].reason, "unknown-maintainer-handoff");
    assert.deepEqual(h.writes, []);
  });

  it("resumes a legacy ready hold only after a dated human removal", async () => {
    const h = harness();
    h.state.timeline.push(statusEvent(READY, "2026-09-01T00:00:00Z"));
    const scan = async (at) =>
      (await runStaleLifecycle({ ...h.options, now: () => at })).decisions[0];
    const deadline = Date.parse(RECENT) + 7 * DAY;
    const cleared = statusEvent(READY, RECENT, "unlabeled");
    h.state.timeline.push(cleared);
    assert.equal((await scan(deadline)).reason, "unknown-maintainer-handoff");
    cleared.actor = { id: 42, login: "release-owner", type: "User" };
    assert.equal((await scan(deadline - 1)).eligibleAt, new Date(deadline).toISOString());
    assert.equal((await scan(deadline)).action, "warn");
    h.state.comments.push(comment(2, noticeBody(h.state.pr), new Date(deadline).toISOString()));
    assert.equal((await scan(deadline + 7 * DAY - 1)).reason, "warning-grace");
    assert.equal((await scan(deadline + 7 * DAY)).action, "close");
    h.state.timeline[0].actor = human;
    const unrelated = handOff(snapshot(), READY, firstProof).comments.at(-1);
    unrelated.body = authorVerdict(firstProof, "");
    h.state.comments.push(unrelated);
    assert.equal((await scan(deadline - 1)).eligibleAt, new Date(deadline).toISOString());
    assert.equal((await scan(deadline + 7 * DAY)).action, "close");
    unrelated.body = unrelated.body
      .replace("verdict:needs-changes", "verdict:needs-human")
      .replace("state:needs-changes", "state:blocked")
      .replace(
        " -->\n<!-- clawsweeper-review-state:",
        " hold=blocked findings=1 -->\n<!-- clawsweeper-review-state:",
      );
    assert.equal((await scan(deadline - 1)).eligibleAt, new Date(deadline).toISOString());
    assert.equal((await scan(deadline)).reason, "warning-grace");
    assert.equal((await scan(deadline + 7 * DAY)).action, "close");
    const application = h.state.timeline[0];
    const owner = cleared.actor;
    application.created_at = "2026-10-05T00:00:00Z";
    cleared.actor = statusEvent(READY, RECENT).actor;
    assert.equal((await scan(deadline + 7 * DAY)).reason, "unknown-maintainer-handoff");
    cleared.actor = owner;
    assert.equal((await scan(deadline - 1)).eligibleAt, new Date(deadline).toISOString());
    application.created_at = "2026-09-01T00:00:00Z";
    unrelated.body = reviewHistory(WARNING, "passed.") + unrelated.body;
    assert.equal((await scan(deadline - 1)).eligibleAt, new Date(deadline).toISOString());
    const passed = handOff(snapshot(), READY, WARNING).comments.at(-1);
    h.state.comments[h.state.comments.length - 1] = passed;
    h.state.timeline.unshift(
      statusEvent(READY, OLD),
      statusEvent(READY, "2026-08-02T00:00:00Z", "unlabeled"),
    );
    assert.equal((await scan(deadline - 1)).eligibleAt, new Date(deadline).toISOString());
    assert.equal((await scan(deadline)).reason, "warning-grace");
    assert.equal((await scan(deadline + 7 * DAY)).action, "close");
    h.state.comments[h.state.comments.length - 1] = handOff(
      snapshot(),
      READY,
      new Date(NOW).toISOString(),
    ).comments.at(-1);
    assert.equal((await scan(deadline - 1)).eligibleAt, new Date(deadline).toISOString());
    assert.equal((await scan(deadline)).reason, "warning-grace");
    assert.equal((await scan(deadline + 7 * DAY)).action, "close");
    h.state.timeline[2].actor = bot;
    assert.equal((await scan(deadline)).reason, "unknown-maintainer-handoff");
    h.state.comments[h.state.comments.length - 1] = passed;
    assert.equal((await scan(deadline)).reason, "unknown-maintainer-handoff");
    h.state.timeline[2].actor = human;
    h.state.comments[h.state.comments.length - 1] = unrelated;
    unrelated.body = unrelated.body.replace("lease_comment_id=88", "lease_comment_id=89");
    assert.equal((await scan(deadline)).reason, "unknown-maintainer-handoff");
    cleared.created_at = null;
    assert.equal((await scan(deadline)).reason, "unknown-maintainer-handoff");
    assert.deepEqual(h.writes, []);
  });

  it("does not bind a removed proof label to an earlier interrupted assignment", async () => {
    const h = harness(handOff(snapshot(), DECISION, firstProof));
    h.state.pr.labels = ["stale"];
    h.state.timeline.push(
      statusEvent(DECISION, "2026-10-03T00:00:00Z", "unlabeled"),
      statusEvent(DECISION, "2026-10-04T00:00:00Z"),
      statusEvent(DECISION, "2026-10-05T00:00:00Z", "unlabeled"),
    );
    assert.equal(
      (await runStaleLifecycle(h.options)).decisions[0].reason,
      "unknown-maintainer-handoff",
    );
    assert.deepEqual(h.writes, []);
  });

  it("distinguishes verified, unpaired and unknown removed PR statuses", async () => {
    const seed = handOff(snapshot(), WAITING);
    seed.pr.labels = ["stale"];
    seed.timeline.push(statusEvent(WAITING, RECENT, "unlabeled"));
    const h = harness(seed);
    const scan = async () => (await runStaleLifecycle(h.options)).decisions[0];
    const marker = h.state.comments.at(-1);
    const original = marker.body;
    assert.equal((await scan()).eligibleAt, "2026-10-21T10:00:00.000Z");
    marker.body = original.replace(
      "handoff=waiting_on_maintainer hold=blocked",
      "hold=review_failed",
    );
    assert.equal((await scan()).action, "close");
    h.state.edits.push({
      nodeId: marker.node_id,
      editedAt: marker.created_at,
      editor: marker.user,
    });
    assert.equal((await scan()).reason, "unknown-maintainer-handoff");
    h.state.edits = [];
    marker.body = original.replaceAll(HEAD, "b".repeat(40));
    assert.equal((await scan()).reason, "unknown-maintainer-handoff");
    marker.body = original.replace(
      "handoff=waiting_on_maintainer",
      "handoff=needs_maintainer_proof_decision",
    );
    assert.equal((await scan()).reason, "unknown-maintainer-handoff");
    h.state.comments.pop();
    assert.equal((await scan()).reason, "unknown-maintainer-handoff");
    assert.deepEqual(h.writes, []);
  });

  function authorVerdict(returned, outgoing) {
    return [
      `<!-- clawsweeper-verdict:needs-changes item=10 sha=${HEAD} confidence=high updated_at=${OLD} reviewed_at=${returned} lease_owner=fixture lease_comment_id=88 source_revision=${"d".repeat(64)}${outgoing} -->`,
      `<!-- clawsweeper-review-state:needs-changes item=10 sha=${HEAD} v=1 -->`,
      `<!-- clawsweeper-review-version item=10 reviewed_at=${returned} sha=${HEAD} source_revision=${"d".repeat(64)} lease_owner=fixture lease_comment_id=88 v=1 -->`,
      "<!-- clawsweeper-review item=10 -->",
    ].join("\n");
  }

  const proofKind = "needs_maintainer_proof_decision";
  const firstProof = "2026-10-01T00:00:00.000Z";

  function reviewHistory(at, result = "blocked before merge.") {
    return [
      "<details>",
      "<!-- clawsweeper-review-history v=1 total=1 -->",
      `- reviewed ${at} sha ${HEAD} :: ${result} :: none`,
      "</details>",
      "",
    ].join("\n");
  }

  it("keeps the verified release behind later unpaired label removals", async () => {
    const seed = handOff(snapshot(), DECISION, firstProof);
    seed.pr.labels = ["stale"];
    const marker = seed.comments.at(-1);
    marker.created_at = marker.updated_at = RECENT;
    marker.body = authorVerdict(RECENT, ` handback=${proofKind} handoff_reviewed_at=${firstProof}`)
      .replace("verdict:needs-changes", "verdict:needs-human")
      .replace("state:needs-changes", "state:blocked")
      .replace(
        " -->\n<!-- clawsweeper-review-state:",
        " hold=blocked findings=1 -->\n<!-- clawsweeper-review-state:",
      );
    seed.timeline.push(statusEvent(DECISION, RECENT, "unlabeled"));
    const h = harness(seed);
    const scan = async (at) =>
      (await runStaleLifecycle({ ...h.options, now: () => at })).decisions[0];
    const due = Date.parse(RECENT) + 7 * DAY;
    assert.equal((await scan(NOW)).eligibleAt, new Date(due).toISOString());
    for (const [index, label] of [WAITING, DECISION].entries()) {
      h.state.timeline.push(
        statusEvent(label, new Date(NOW + index * DAY).toISOString()),
        statusEvent(label, new Date(NOW + (index + 0.5) * DAY).toISOString(), "unlabeled"),
      );
      assert.equal((await scan(due - 1)).eligibleAt, new Date(due).toISOString());
    }
    const edited = h.state.comments.at(-1);
    edited.created_at = firstProof;
    edited.body =
      reviewHistory(firstProof, "needs real behavior proof before merge.") + edited.body;
    h.state.edits.push({ nodeId: edited.node_id, editedAt: RECENT, editor: edited.user });
    assert.equal((await scan(due - 1)).eligibleAt, new Date(due).toISOString());
    const generic = edited.body;
    edited.body =
      reviewHistory(firstProof, "needs real behavior proof before merge.") +
      authorVerdict(RECENT, ` handback=${proofKind} handoff_reviewed_at=${firstProof}`);
    assert.equal((await scan(due)).reason, "unknown-maintainer-handoff");
    const repeated = h.state.timeline.splice(-2);
    assert.equal((await scan(due - 1)).eligibleAt, new Date(due).toISOString());
    edited.body = generic;
    h.state.timeline.push(...repeated);
    edited.updated_at = new Date(NOW + 2 * DAY).toISOString();
    assert.equal((await scan(due)).reason, "unknown-maintainer-handoff");
    edited.updated_at = RECENT;
    assert.equal((await scan(due)).action, "warn");
    h.state.comments.push(comment(2, noticeBody(h.state.pr), new Date(due).toISOString()));
    assert.equal((await scan(due + 7 * DAY - 1)).reason, "warning-grace");
    assert.equal((await scan(due + 7 * DAY)).action, "close");
  });

  it("reads an incoming proof decision alongside an outgoing ready assignment", async () => {
    const h = harness(handOff(snapshot(), DECISION, firstProof));
    h.state.timeline.unshift(
      statusEvent(READY, WARNING),
      statusEvent(READY, firstProof, "unlabeled"),
    );
    const marker = h.state.comments.at(-1);
    const body = marker.body.replace(
      " handoff=",
      ` handback=ready_for_maintainer_look handoff_reviewed_at=${WARNING} handoff=`,
    );
    const scan = () => runStaleLifecycle(h.options);
    marker.body = body;
    assert.partialDeepStrictEqual((await scan()).maintainerQueue[0], {
      task: "proof decision",
      since: firstProof,
    });
    const runs = h.state.workflowRuns;
    h.state.workflowRuns = [{ ...blockedCi(), created_at: "2026-09-30T00:00:00Z" }];
    assert.partialDeepStrictEqual((await scan()).maintainerQueue[0], {
      task: "authorize CI",
      since: new Date(WARNING).toISOString(),
    });
    const author = statusEvent("status: ⏳ waiting on author", "2026-07-31T00:00:00Z");
    h.state.timeline.unshift(author);
    h.state.pr.labels.push(author.label.name);
    assert.equal((await scan()).maintainerQueue[0]?.since, new Date(WARNING).toISOString());
    author.created_at = "2026-09-29T00:00:00Z";
    assert.equal((await scan()).maintainerQueue[0]?.since, "2026-09-30T00:00:00.000Z");
    h.state.pr.labels.pop();
    const cleared = statusEvent(author.label.name, "2026-09-29T12:00:00Z", "unlabeled");
    h.state.timeline.push(cleared);
    assert.equal((await scan()).maintainerQueue[0]?.since, "2026-09-30T00:00:00.000Z");
    h.state.timeline.pop();
    h.state.pr.labels.push(author.label.name);
    author.created_at = "2026-07-31T00:00:00Z";
    h.state.workflowRuns.unshift({
      ...h.state.workflowRuns[0],
      id: 901,
      created_at: RECENT,
      conclusion: "skipped",
    });
    assert.partialDeepStrictEqual((await scan()).maintainerQueue[0], {
      task: "proof decision",
      since: new Date(WARNING).toISOString(),
    });
    const removal = h.state.timeline.find(
      (entry) => entry.event === "unlabeled" && entry.label.name === READY,
    );
    removal.created_at = "2026-10-02T00:00:00Z";
    h.state.workflowRuns[0].created_at = "2026-09-30T12:00:00Z";
    assert.equal((await scan()).maintainerQueue[0]?.since, new Date(WARNING).toISOString());
    author.created_at = "2026-09-29T00:00:00Z";
    assert.equal((await scan()).maintainerQueue[0]?.since, firstProof);
    author.created_at = "2026-07-31T00:00:00Z";
    removal.created_at = firstProof;
    h.state.workflowRuns.shift();
    h.state.timeline.shift();
    h.state.pr.labels.pop();
    marker.body = body.replace(
      ` handback=ready_for_maintainer_look handoff_reviewed_at=${WARNING}`,
      "",
    );
    assert.equal((await scan()).maintainerQueue[0]?.since, "2026-09-30T00:00:00.000Z");
    h.state.workflowRuns = runs;
    for (const invalid of [
      body.replace(WARNING, RECENT),
      body.replace("lease_comment_id=77", "lease_comment_id=88"),
      body.replace("source_revision=c", "source_revision=d"),
      body.replace("handback=ready_for_maintainer_look ", ""),
    ]) {
      marker.body = invalid;
      assert.equal((await scan()).decisions[0].reason, "unknown-maintainer-handoff");
    }
  });

  it("retains a typed proof start on a new head without inheriting a generic block", async () => {
    const h = harness(handOff(snapshot(), DECISION, firstProof));
    h.state.timeline[0].created_at = "2026-09-01T00:00:00Z";
    h.state.comments.shift();
    h.state.workflowRuns[0].created_at = "2026-09-30T00:00:00Z";
    const marker = h.state.comments[0];
    const scan = async (at) =>
      (await runStaleLifecycle({ ...h.options, now: () => at })).maintainerQueue;
    const due = Date.parse(firstProof) + 7 * DAY;
    const initial = await scan(due);
    assert.equal(initial[0]?.since, firstProof);
    marker.updated_at = "2026-10-05T00:00:00.000Z";
    const confirmed = marker.body.replaceAll(firstProof, marker.updated_at);
    marker.body = reviewHistory(firstProof) + confirmed;
    assert.deepEqual(await scan(due), []);
    const typed = confirmed.replace(" hold=", ` handoff_since=${firstProof} hold=`);
    marker.body = reviewHistory(firstProof) + typed;
    assert.deepEqual(await scan(due - 1), []);
    assert.deepEqual(await scan(due), initial);
    marker.body = typed;
    assert.deepEqual(await scan(due), initial);
    marker.body = typed.replace(firstProof, RECENT);
    assert.equal(
      (await runStaleLifecycle(h.options)).decisions[0].reason,
      "unknown-maintainer-handoff",
    );
    marker.body = typed;
    const runs = h.state.workflowRuns;
    h.state.workflowRuns = [{ ...blockedCi(), created_at: "2026-10-04T00:00:00Z" }];
    const prior = requestedChanges("2026-09-30T12:00:00Z").reviews[0];
    h.state.reviews = [
      prior,
      { ...prior, id: 8, node_id: "review-8", submittedAt: "2026-10-06T00:00:00Z" },
    ];
    reviewerAccess(h, () => ({ user: { id: 5 }, permission: "write" }));
    assert.partialDeepStrictEqual((await scan(due))[0], {
      since: firstProof,
      task: "authorize CI",
    });
    prior.submittedAt = "2026-10-02T00:00:00Z";
    assert.deepEqual(await scan(due), []);
    h.state.reviews = [];
    h.state.workflowRuns = runs;
    h.state.timeline.push(statusEvent("status: ⏳ waiting on author", "2026-10-02T00:00:00Z"));
    assert.deepEqual(await scan(due), []);
    h.state.timeline.pop();
    h.state.timeline.push(
      statusEvent(DECISION, "2026-10-02T00:00:00Z", "unlabeled"),
      statusEvent(DECISION, "2026-10-03T00:00:00Z"),
    );
    assert.deepEqual(await scan(due), []);
    assert.equal((await scan(due + 2 * DAY))[0]?.since, "2026-10-03T00:00:00.000Z");
    assert.deepEqual(h.writes, []);
  });

  it("reads the rendered history only in support of a leased assignment date", async () => {
    const h = harness(handOff(snapshot(), DECISION, firstProof));
    h.state.timeline[0].created_at = "2026-09-01T00:00:00Z";
    const marker = h.state.comments.at(-1);
    marker.updated_at = "2026-10-12T00:00:00.000Z";
    const footer = marker.body
      .replaceAll(firstProof, marker.updated_at)
      .replace(" hold=blocked", ` handoff_since=${firstProof} hold=proof`);
    const proof = "needs real behavior proof before merge.";
    const history = [
      "<details>",
      "<!-- clawsweeper-review-history v=1 total=11 -->",
      ...Array.from({ length: 8 }, (_, index) => {
        const at = new Date(Date.parse(firstProof) + (index + 3) * DAY).toISOString();
        return `- reviewed ${at} sha ${HEAD} :: ${proof} :: none`;
      }),
      "</details>",
      "",
    ].join("\n");
    const scan = async () => (await runStaleLifecycle(h.options)).maintainerQueue;
    marker.body = history + footer;
    assert.equal((await scan())[0]?.since, firstProof);
    marker.body = history.replace(proof, "needs changes before merge.") + footer;
    assert.deepEqual(await scan(), []);
    marker.body = history + footer.replace(` handoff_since=${firstProof}`, "");
    assert.deepEqual(await scan(), []);
    marker.body = history + footer.replace(` handoff=${proofKind} handoff_since=${firstProof}`, "");
    assert.deepEqual(await scan(), []);
    h.state.pr.labels = [WAITING];
    h.state.timeline[0].label.name = WAITING;
    marker.body =
      history.replaceAll(proof, "ready, awaiting a maintainer decision.") +
      footer
        .replace(proofKind, "waiting_on_maintainer")
        .replace("hold=proof", "hold=maintainer_decision")
        .replace(" v=1 -->", " v=1 hold=maintainer_decision -->");
    assert.partialDeepStrictEqual((await scan())[0], {
      task: "maintainer decision",
      since: firstProof,
    });
    assert.deepEqual(h.writes, []);
  });

  it("keeps the uninterrupted proof reminder through a same-head confirmation", async () => {
    const h = harness(handOff(snapshot(), DECISION, firstProof));
    const scan = async () => (await runStaleLifecycle(h.options)).maintainerQueue;
    const before = await scan();
    assert.equal(before[0]?.since, firstProof);
    const marker = h.state.comments.at(-1);
    marker.updated_at = "2026-10-10T00:00:00Z";
    marker.body = reviewHistory(firstProof) + marker.body.replaceAll(firstProof, marker.updated_at);
    assert.deepEqual(await scan(), before);
    const original = marker.body;
    for (const interrupted of [
      original.replace(`sha ${HEAD}`, `sha ${"b".repeat(40)}`),
      original.replace("blocked before merge.", "needs changes before merge."),
    ]) {
      marker.body = interrupted;
      assert.deepEqual(await scan(), []);
    }
    marker.body = original;
    h.state.timeline[0].actor = human;
    assert.deepEqual(await scan(), []);
    assert.deepEqual(h.writes, []);
  });

  for (const [status, kind] of [
    [READY, "ready_for_maintainer_look"],
    [DECISION, proofKind],
    [WAITING, "waiting_on_maintainer"],
  ]) {
    it(`recognizes a published review before its label and an explicit author return: ${status}`, async () => {
      const start = "2026-09-01T00:00:00Z";
      const seed = handOff(snapshot(), status, start);
      const review = seed.comments.at(-1);
      seed.timeline[0].created_at = "2026-09-01T00:01:00Z";
      const returned = "2026-10-12T00:00:00Z";
      review.updated_at = returned;
      const outgoing = ` handback=${kind} handoff_reviewed_at=${start}`;
      review.body =
        reviewHistory(start, status === READY ? "passed." : "blocked before merge.") +
        authorVerdict(returned, outgoing);
      seed.pr.labels = ["stale"];
      seed.timeline.push(statusEvent(status, RECENT, "unlabeled"));
      const h = harness(seed);
      const scan = async (at) =>
        (await runStaleLifecycle({ ...h.options, now: () => at })).decisions[0];
      assert.equal((await scan(NOW)).eligibleAt, "2026-10-19T00:00:00.000Z");
      assert.equal((await scan(Date.parse(returned) + 7 * DAY)).action, "warn");
      const marker = h.state.comments.at(-1);
      marker.updated_at = new Date(NOW).toISOString();
      marker.body =
        reviewHistory(returned, "needs changes before merge.") +
        authorVerdict(marker.updated_at, outgoing);
      assert.equal((await scan(NOW)).eligibleAt, "2026-10-19T00:00:00.000Z");
      marker.body = authorVerdict(returned, outgoing)
        .replace("verdict:needs-changes", "verdict:needs-human")
        .replace("state:needs-changes", "state:blocked")
        .replace(outgoing, outgoing + " hold=proof findings=1");
      assert.equal((await scan(NOW)).eligibleAt, "2026-10-21T10:00:00.000Z");
      marker.body = review.body.replace(outgoing, "");
      if (status === READY) {
        assert.equal((await scan(NOW)).eligibleAt, "2026-10-19T00:00:00.000Z");
        marker.body =
          reviewHistory(start, "passed.").replace(
            "</details>",
            `- reviewed ${returned} sha ${HEAD} :: needs changes before merge. :: none
- reviewed 2026-10-13T00:00:00Z sha ${HEAD} :: blocked before merge. :: none
</details>`,
          ) + authorVerdict(marker.updated_at, "");
        assert.equal((await scan(NOW)).eligibleAt, "2026-10-19T00:00:00.000Z");
      } else {
        assert.equal((await scan(NOW)).reason, "unknown-maintainer-handoff");
        marker.body = review.body.replace(kind, "ready_for_maintainer_look");
        assert.equal((await scan(NOW)).reason, "unknown-maintainer-handoff");
      }
      marker.body = review.body
        .replace(outgoing, "")
        .replace(`sha ${HEAD} ::`, `sha ${"b".repeat(40)} ::`);
      assert.equal((await scan(NOW)).reason, "unknown-maintainer-handoff");
    });
  }

  function requestedChanges(at = RECENT, status = DECISION) {
    const seed = handOff(snapshot(), status);
    seed.reviews.push({
      id: 4,
      node_id: "review-4",
      author: { id: 5, login: "reviewer", __typename: "User" },
      state: "CHANGES_REQUESTED",
      commit: { oid: HEAD },
      submittedAt: at,
    });
    return seed;
  }

  function reviewerAccess(h, lookup) {
    const repos = h.options.github.rest.repos;
    const permission = repos.getCollaboratorPermissionLevel;
    repos.getCollaboratorPermissionLevel = async (params) =>
      params.username === "reviewer" ? { data: lookup() } : permission(params);
  }

  it("keeps a new proof handoff after automation removes the preceding ready status", async () => {
    const seed = requestedChanges();
    seed.timeline.unshift(statusEvent(READY, WARNING));
    seed.timeline.push(statusEvent(READY, "2026-09-01T00:00:01Z", "unlabeled"));
    const h = harness(seed);
    const held = await runStaleLifecycle(h.options);
    assert.equal(held.maintainerQueue[0]?.task, "proof decision");
    reviewerAccess(h, () => ({ user: { id: 5 }, permission: "write" }));
    assert.equal(
      (await runStaleLifecycle(h.options)).decisions[0].eligibleAt,
      "2026-10-21T10:00:00.000Z",
    );
  });

  it("honors a writer return between review publication and the delayed label", async () => {
    const h = harness(requestedChanges("2026-09-02T00:00:00Z"));
    reviewerAccess(h, () => ({ user: { id: 5 }, permission: "write" }));
    h.state.timeline[0].created_at = "2026-09-03T00:00:00Z";
    const due = Date.parse("2026-09-09T00:00:00Z");
    const scan = async (at) =>
      (await runStaleLifecycle({ ...h.options, now: () => at })).decisions[0];
    assert.equal((await scan(due - 1)).eligibleAt, new Date(due).toISOString());
    const approved = "2026-09-06T00:00:00Z";
    h.state.reviews.push({
      ...h.state.reviews[0],
      id: 7,
      node_id: "review-7",
      state: "APPROVED",
      submittedAt: approved,
    });
    assert.equal((await scan(due)).since, Date.parse(approved));
    h.state.reviews.pop();
    h.state.pr.labels = ["stale"];
    h.state.timeline.push(statusEvent(DECISION, "2026-09-04T00:00:00Z", "unlabeled"));
    assert.equal((await scan(due)).action, "warn");
  });

  it("keeps the newer proof return through delayed cleanup of the old ready label", async () => {
    const seed = handOff(snapshot(), DECISION, firstProof);
    seed.timeline.unshift(statusEvent(READY, WARNING));
    seed.reviews = requestedChanges("2026-09-01T00:00:00Z").reviews;
    seed.comments[0] = comment(1, noticeBody(seed.pr), "2026-09-10T00:00:00Z");
    const review = seed.comments.at(-1);
    review.body = review.body.replace(
      " handoff=",
      ` handback=ready_for_maintainer_look handoff_reviewed_at=${WARNING} handoff=`,
    );
    seed.pr.labels = ["stale", READY];
    seed.timeline.push(statusEvent(DECISION, RECENT, "unlabeled"));
    const h = harness(seed);
    reviewerAccess(h, () => ({ user: { id: 5 }, permission: "write" }));
    const scan = async (at) =>
      (await runStaleLifecycle({ ...h.options, now: () => at })).decisions[0];
    const due = Date.parse(RECENT) + 7 * DAY;
    assert.equal((await scan(NOW)).eligibleAt, new Date(due).toISOString());
    const current = h.state.comments.at(-1);
    const proof = current.body;
    const handedBack =
      reviewHistory(WARNING, "passed.") +
      authorVerdict(RECENT, ` handback=${proofKind} handoff_reviewed_at=${firstProof}`);
    current.body = handedBack;
    current.updated_at = RECENT;
    assert.equal((await scan(NOW)).eligibleAt, new Date(due).toISOString());
    const manual = structuredClone(h.state);
    manual.timeline[0].actor = human;
    manual.reviews = [];
    manual.comments.at(-1).body = authorVerdict(
      RECENT,
      ` handback=${proofKind} handoff_reviewed_at=${firstProof}`,
    );
    const held = harness(manual);
    const inspect = async (at) =>
      (await runStaleLifecycle({ ...held.options, now: () => at })).decisions[0];
    assert.equal((await inspect(due)).action, "preserve");
    held.state.comments.at(-1).body = handedBack;
    assert.equal((await inspect(due)).action, "preserve");
    held.state.comments.at(-1).body = manual.comments.at(-1).body;
    held.state.pr.labels.pop();
    held.state.timeline.push({
      ...statusEvent(READY, new Date(NOW).toISOString(), "unlabeled"),
      actor: human,
    });
    assert.equal((await inspect(due)).eligibleAt, new Date(NOW + 7 * DAY).toISOString());
    const readyRemoval = held.state.timeline.at(-1);
    const proofRemoval = held.state.timeline.at(-2);
    for (const cleanup of [new Date(NOW + DAY).toISOString(), RECENT]) {
      proofRemoval.created_at = cleanup;
      readyRemoval.actor = statusEvent(READY, RECENT).actor;
      assert.equal((await inspect(due)).reason, "unknown-maintainer-handoff");
      readyRemoval.actor = human;
      assert.equal((await inspect(due)).eligibleAt, new Date(NOW + 7 * DAY).toISOString());
    }
    current.body = proof;
    const writer = h.state.reviews.pop();
    assert.equal((await scan(NOW)).eligibleAt, new Date(due).toISOString());
    h.state.pr.labels.pop();
    h.state.timeline.push(statusEvent(READY, new Date(NOW).toISOString(), "unlabeled"));
    assert.equal((await scan(due - 1)).eligibleAt, new Date(due).toISOString());
    h.state.reviews.push(writer);
    assert.equal((await scan(due - 1)).eligibleAt, new Date(due).toISOString());
    current.body = handedBack;
    assert.equal((await scan(due - 1)).eligibleAt, new Date(due).toISOString());
    assert.equal((await scan(due)).action, "warn");
    h.state.comments.push(comment(2, noticeBody(h.state.pr), new Date(due).toISOString()));
    assert.equal((await scan(due + 7 * DAY - 1)).reason, "warning-grace");
    assert.equal((await scan(due + 7 * DAY)).action, "close");
  });

  it("uses the later verified return when proof starts before ready is handed back", async () => {
    const proofAt = "2026-09-07T00:00:00Z";
    const seed = handOff(snapshot(), DECISION, "2026-09-05T00:00:00Z");
    seed.timeline.unshift({ ...statusEvent(READY, "2026-09-01T00:00:00Z"), actor: human });
    seed.timeline.push(statusEvent("status: ⏳ waiting on author", "2026-09-06T00:00:00Z"));
    seed.pr.labels = ["stale", "status: ⏳ waiting on author"];
    const marker = seed.comments.at(-1);
    marker.updated_at = RECENT;
    marker.body =
      reviewHistory("2026-09-02T00:00:00Z", "passed.") +
      authorVerdict(RECENT, ` handback=${proofKind} handoff_reviewed_at=${proofAt}`);
    const due = Date.parse(RECENT) + 7 * DAY;
    for (const cleanup of ["2026-10-15T00:00:00Z", "2026-10-13T00:00:00Z"]) {
      const h = harness(seed);
      h.state.timeline.push(
        statusEvent(DECISION, RECENT, "unlabeled"),
        statusEvent(READY, cleanup, "unlabeled"),
      );
      const scan = async (at) =>
        (await runStaleLifecycle({ ...h.options, now: () => at })).decisions[0];
      assert.equal((await scan(due - 1)).eligibleAt, new Date(due).toISOString());
      assert.equal((await scan(due)).action, "warn");
      h.state.comments.push(comment(2, noticeBody(h.state.pr), new Date(due).toISOString()));
      assert.equal((await scan(due + 7 * DAY - 1)).reason, "warning-grace");
      assert.equal((await scan(due + 7 * DAY)).action, "close");
    }
  });

  it("only lets a verified repository writer release the current handoff", async () => {
    const h = harness(requestedChanges());
    const scan = async () => (await runStaleLifecycle(h.options)).decisions[0];
    for (const evidence of [
      { user: { id: 5 }, permission: "read" },
      { user: { id: 6 }, permission: "write" },
      { permission: "admin" },
    ]) {
      reviewerAccess(h, () => evidence);
      assert.equal((await scan()).reason, "maintainer-handoff");
    }
    reviewerAccess(h, () => {
      throw Object.assign(new Error("unknown"), { status: 403 });
    });
    assert.equal((await scan()).reason, "maintainer-handoff");
    reviewerAccess(h, () => ({ user: { id: 5 }, role_name: "maintain" }));
    assert.equal((await scan()).action, "unmark");
    h.state.pr.labels = [];
    h.state.timeline = [];
    reviewerAccess(h, () => ({ user: { id: 5 }, permission: "read" }));
    assert.equal((await scan()).eligibleAt, "2026-10-21T10:00:00.000Z");
  });

  it("uses each writer's latest decision on this head without counting comment-only reviews", async () => {
    const seed = requestedChanges("2026-09-03T00:00:00Z", READY);
    const h = harness(seed);
    reviewerAccess(h, () => ({ user: { id: 5 }, permission: "write" }));
    const decision = {
      ...seed.reviews[0],
      id: 6,
      node_id: "review-6",
      state: "APPROVED",
      submittedAt: "2026-09-05T00:00:00Z",
    };
    const scan = async () => (await runStaleLifecycle(h.options)).decisions[0];
    h.state.reviews.unshift(decision);
    assert.equal((await scan()).reason, "maintainer-handoff");
    decision.state = "COMMENTED";
    assert.equal((await scan()).action, "warn");
    decision.state = "DISMISSED";
    const dismissed = { review_id: String(decision.id), state: "approved" };
    h.state.timeline.push({
      event: "review_dismissed",
      actor: human,
      created_at: "2026-09-07T00:00:00Z",
      dismissed_review: dismissed,
    });
    assert.equal((await scan()).since, Date.parse(decision.submittedAt));
    dismissed.state = "commented";
    assert.equal((await scan()).action, "warn");
    dismissed.state = "approved";
    dismissed.review_id = "99";
    assert.equal((await scan()).reason, "maintainer-handoff");
    assert.notEqual((await scan()).since, Date.parse(decision.submittedAt));
    h.state.timeline.pop();
    decision.state = "APPROVED";
    decision.commit = { oid: "b".repeat(40) };
    assert.equal((await scan()).action, "warn");
    decision.commit = { oid: HEAD };
    decision.author = { ...decision.author, id: 6, login: "another" };
    assert.equal((await scan()).action, "warn");
    assert.deepEqual(h.writes, []);
  });

  it("keeps the original grace when automation clears an already returned PR", async () => {
    const seed = requestedChanges("2026-09-03T00:00:00Z");
    const posted = "2026-09-11T00:00:00Z";
    seed.comments[0] = comment(1, noticeBody(seed.pr), posted);
    const h = harness(seed);
    reviewerAccess(h, () => ({ user: { id: 5 }, permission: "write" }));
    const scan = async (at) =>
      (await runStaleLifecycle({ ...h.options, now: () => at })).decisions[0];
    const deadline = Date.parse(posted) + 7 * DAY;
    assert.equal((await scan(deadline - 1)).reason, "warning-grace");
    h.state.pr.labels = ["stale"];
    h.state.timeline.push(statusEvent(DECISION, "2026-09-12T00:00:00Z", "unlabeled"));
    assert.equal((await scan(deadline - 1)).reason, "warning-grace");
    assert.equal((await scan(deadline)).action, "close");
    const marker = h.state.comments.at(-1);
    marker.updated_at = "2026-09-12T00:00:00Z";
    const confirmation = (at) =>
      authorVerdict(marker.updated_at, ` handback=${proofKind} handoff_reviewed_at=${at}`);
    marker.body = confirmation("2026-09-01T00:00:00Z");
    assert.equal((await scan(deadline - 1)).reason, "warning-grace");
    assert.equal((await scan(deadline)).action, "close");
    h.state.pr.labels = [DECISION];
    const cleanup = h.state.timeline.pop();
    assert.equal((await scan(deadline)).action, "close");
    const reassigned = "2026-09-05T00:00:00Z";
    marker.body = reviewHistory(reassigned) + confirmation(reassigned);
    assert.equal((await scan(deadline)).eligibleAt, "2026-09-19T00:00:00.000Z");
    h.state.pr.labels = ["stale"];
    h.state.timeline.push(cleanup);
    assert.equal((await scan(deadline)).eligibleAt, "2026-09-19T00:00:00.000Z");
    h.state.timeline.push(
      statusEvent(DECISION, "2026-09-13T00:00:00Z"),
      statusEvent(DECISION, "2026-09-15T00:00:00Z", "unlabeled"),
    );
    assert.equal((await scan(deadline)).reason, "unknown-maintainer-handoff");
    const renewed = handOff(snapshot(), DECISION, "2026-09-13T00:00:00Z");
    marker.body = renewed.comments.at(-1).body;
    marker.updated_at = "2026-09-13T00:00:00Z";
    assert.equal((await scan(deadline)).eligibleAt, "2026-09-22T00:00:00.000Z");
  });

  it("keeps the new window when a force push returns to a previously reviewed SHA", async () => {
    const h = harness(requestedChanges("2026-09-03T00:00:00Z", READY));
    reviewerAccess(h, () => ({ user: { id: 5 }, permission: "write" }));
    h.state.timeline.push({ event: "head_ref_force_pushed", actor: bot, created_at: RECENT });
    const scan = async (at) =>
      (await runStaleLifecycle({ ...h.options, now: () => at })).decisions[0];
    assert.equal((await scan(NOW)).eligibleAt, "2026-10-21T10:00:00.000Z");
    assert.equal((await scan(Date.parse(RECENT) + 7 * DAY)).action, "warn");
    h.state.reviews = [];
    assert.equal((await scan(NOW)).reason, "unknown-maintainer-handoff");
    h.state.timeline.at(-1).commit_id = HEAD;
    assert.equal((await scan(NOW)).eligibleAt, "2026-10-21T10:00:00.000Z");
    const due = Date.parse(RECENT) + 7 * DAY;
    assert.equal((await scan(due)).action, "warn");
    h.state.comments.push(comment(2, noticeBody(h.state.pr), new Date(due).toISOString()));
    h.state.pr.labels = ["stale"];
    h.state.timeline.push(statusEvent(READY, new Date(due + DAY).toISOString(), "unlabeled"));
    assert.equal((await scan(due + 7 * DAY - 1)).reason, "warning-grace");
    assert.equal((await scan(due + 7 * DAY)).action, "close");
  });

  for (const status of [READY, DECISION]) {
    it(`does not turn reminder metadata into release authority for ${status} confirmation`, async () => {
      const h = harness(requestedChanges("2026-10-03T00:00:00Z", status));
      reviewerAccess(h, () => ({ user: { id: 5 }, permission: "write" }));
      const marker = h.state.comments.at(-1);
      marker.updated_at = "2026-10-12T00:00:00Z";
      marker.body =
        status === READY
          ? authorVerdict(marker.updated_at, ` handoff_since=${firstProof}`)
              .replace("verdict:needs-changes", "verdict:pass")
              .replace("state:needs-changes", "state:ready")
          : marker.body
              .replaceAll("2026-09-01T00:00:00Z", marker.updated_at)
              .replace(" hold=", ` handoff_since=${firstProof} hold=`);
      const scan = async (at) =>
        (await runStaleLifecycle({ ...h.options, now: () => at })).decisions[0];
      h.state.comments[0] = comment(1, noticeBody(h.state.pr), "2026-10-10T00:00:00Z");
      assert.equal((await scan(NOW)).reason, "maintainer-handoff");
      assert.equal((await scan(NOW)).since, Date.parse(marker.updated_at));
      assert.equal((await scan(Date.parse("2026-10-17T00:00:00Z"))).reason, "maintainer-handoff");
      const request = h.state.reviews[0];
      request.state = "DISMISSED";
      const resumed = "2026-10-10T00:00:00.000Z";
      h.state.timeline.push({
        event: "review_dismissed",
        actor: human,
        created_at: resumed,
        dismissed_review: { review_id: request.id, state: "changes_requested" },
      });
      const due = Date.parse(resumed) + 7 * DAY;
      const queue = async (at) =>
        (await runStaleLifecycle({ ...h.options, now: () => at })).maintainerQueue;
      assert.deepEqual(await queue(due - 1), []);
      assert.partialDeepStrictEqual((await queue(due))[0], { since: resumed, priority: "remind" });
      h.state.timeline.pop();
      request.state = "CHANGES_REQUESTED";
      h.state.reviews.push({
        ...request,
        id: 7,
        node_id: "review-7",
        state: "APPROVED",
        submittedAt: resumed,
      });
      assert.deepEqual(await queue(due - 1), []);
      assert.partialDeepStrictEqual((await queue(due))[0], { since: resumed, priority: "remind" });
      const fresh = Date.parse(marker.updated_at);
      h.state.reviews.at(-1).submittedAt = new Date(fresh + 9 * DAY).toISOString();
      assert.partialDeepStrictEqual((await queue(fresh + 10 * DAY))[0], {
        since: new Date(fresh).toISOString(),
        priority: "remind",
      });
      const original = marker.body;
      for (const other of ["blocked before merge.", "ready, awaiting a maintainer decision."]) {
        marker.body = reviewHistory("2026-10-04T00:00:00Z", other) + original;
        assert.equal((await scan(fresh + 10 * DAY)).since, fresh);
      }
      marker.body =
        reviewHistory(
          marker.updated_at,
          status === READY ? "passed." : "needs real behavior proof before merge.",
        ) + marker.body.replaceAll(marker.updated_at, "2026-10-20T00:00:00Z");
      marker.updated_at = "2026-10-20T00:00:00Z";
      assert.partialDeepStrictEqual((await queue(fresh + 10 * DAY))[0], {
        since: new Date(fresh).toISOString(),
        priority: "remind",
      });
      h.state.workflowRuns = [{ ...blockedCi(), created_at: "2026-10-14T00:00:00Z" }];
      assert.partialDeepStrictEqual((await queue(fresh + 10 * DAY))[0], {
        task: "authorize CI",
        since: new Date(fresh).toISOString(),
      });
      h.state.reviews.at(-1).state = "CHANGES_REQUESTED";
      assert.partialDeepStrictEqual((await queue(fresh + 10 * DAY))[0], {
        task: "authorize CI",
        since: new Date(fresh).toISOString(),
      });
      marker.body =
        reviewHistory(new Date(fresh).toISOString(), "blocked before merge.") +
        original.replaceAll("2026-10-12T00:00:00Z", marker.updated_at);
      assert.equal((await queue(fresh + 10 * DAY))[0]?.since, "2026-10-14T00:00:00.000Z");
      h.state.workflowRuns = [];
      marker.body = original;
      marker.updated_at = "2026-10-12T00:00:00Z";
      h.state.reviews = [];
      h.state.pr.labels = ["stale"];
      h.state.timeline.push(statusEvent(status, "2026-10-05T00:00:00Z", "unlabeled"));
      h.state.comments[0] = comment(1, noticeBody(h.state.pr), "2026-10-12T00:00:00Z");
      assert.equal(
        (await scan(Date.parse("2026-10-19T00:00:00Z") - 1)).reason,
        "unknown-maintainer-handoff",
      );
      assert.equal(
        (await scan(Date.parse("2026-10-19T00:00:00Z"))).reason,
        "unknown-maintainer-handoff",
      );
      assert.deepEqual(h.writes, []);
    });
  }

  it("reconstructs a dismissed writer request only during its verified interval", async () => {
    const seed = requestedChanges("2026-10-04T00:00:00Z", READY);
    const review = seed.reviews[0];
    review.state = "DISMISSED";
    seed.timeline.push({
      event: "review_dismissed",
      actor: human,
      created_at: "2026-10-10T00:00:00Z",
      dismissed_review: { review_id: String(review.id), state: "changes_requested" },
    });
    const start = "2026-10-06T00:00:00.000Z";
    seed.workflowRuns = [{ ...blockedCi(), created_at: start }];
    const h = harness(seed);
    reviewerAccess(h, () => ({ user: { id: 5 }, permission: "write" }));
    const scan = async (at) =>
      (await runStaleLifecycle({ ...h.options, now: () => at })).maintainerQueue;
    const due = Date.parse(start) + 7 * DAY;
    assert.deepEqual(await scan(due - 1), []);
    assert.partialDeepStrictEqual((await scan(due))[0], {
      task: "authorize CI",
      since: start,
      priority: "remind",
    });
    const dismissal = h.state.timeline.at(-1);
    dismissal.created_at = "2026-10-05T00:00:00Z";
    assert.equal((await scan(due))[0]?.since, "2026-10-05T00:00:00.000Z");
    dismissal.dismissed_review.review_id = 99;
    assert.equal((await scan(due))[0]?.since, "2026-09-01T00:00:00.000Z");
    dismissal.dismissed_review.review_id = review.id;
    dismissal.dismissed_review.state = "approved";
    assert.equal((await scan(due))[0]?.since, "2026-09-01T00:00:00.000Z");
    dismissal.dismissed_review.state = "changes_requested";
    h.state.workflowRuns = [];
    assert.equal((await runStaleLifecycle(h.options)).decisions[0].reason, "maintainer-handoff");
    assert.deepEqual(h.writes, []);
  });

  it("checks each outstanding writer return at the start of CI approval", async () => {
    const seed = requestedChanges("2026-10-02T00:00:00Z", READY);
    seed.workflowRuns = [{ ...blockedCi(), created_at: "2026-10-12T00:00:00Z" }];
    seed.reviews.unshift({
      ...seed.reviews[0],
      id: 6,
      node_id: "review-6",
      author: { id: 6, login: "later", __typename: "User" },
      submittedAt: RECENT,
    });
    const h = harness(seed);
    const repos = h.options.github.rest.repos;
    const original = repos.getCollaboratorPermissionLevel;
    const writers = new Map([
      ["reviewer", 5],
      ["later", 6],
    ]);
    repos.getCollaboratorPermissionLevel = async (params) =>
      writers.has(params.username)
        ? { data: { user: { id: writers.get(params.username) }, permission: "write" } }
        : original(params);
    const scan = async () => (await runStaleLifecycle(h.options)).maintainerQueue;
    assert.deepEqual(await scan(), []);
    h.state.reviews[0].author = h.state.reviews[1].author;
    assert.deepEqual(await scan(), []);
    const approval = {
      ...h.state.reviews[1],
      id: 7,
      node_id: "review-7",
      state: "APPROVED",
      submittedAt: "2026-10-13T00:00:00Z",
    };
    h.state.reviews.push(approval);
    assert.deepEqual(await scan(), []);
    approval.submittedAt = "2026-10-11T00:00:00Z";
    assert.deepEqual(await scan(), []);
    const firstReminder = Date.parse(approval.submittedAt) + 7 * DAY;
    const renewed = await runStaleLifecycle({ ...h.options, now: () => firstReminder });
    assert.partialDeepStrictEqual(renewed.maintainerQueue[0], {
      since: "2026-10-11T00:00:00.000Z",
      priority: "remind",
    });
    h.state.reviews.pop();
    h.state.reviews[0].author = { id: 6, login: "later", __typename: "User" };
    writers.delete("reviewer");
    assert.equal((await scan())[0]?.since, "2026-09-01T00:00:00.000Z");
  });

  it("keeps a mismatched active status unknown despite author or writer returns", async () => {
    const h = harness(requestedChanges(RECENT, READY));
    const author = "status: ⏳ waiting on author";
    h.state.pr.labels = [DECISION, author];
    h.state.timeline[0].label.name = DECISION;
    h.state.timeline.push(statusEvent(author, RECENT));
    const scan = async () => (await runStaleLifecycle(h.options)).decisions[0];
    assert.equal((await scan()).reason, "unknown-maintainer-handoff");
    h.state.pr.labels.pop();
    h.state.timeline.pop();
    reviewerAccess(h, () => ({ user: { id: 5 }, permission: "write" }));
    assert.equal((await scan()).reason, "unknown-maintainer-handoff");
  });

  it("keeps the first author label return before a later status and proof cleanup", async () => {
    const h = harness(handOff(snapshot(), DECISION, firstProof));
    const returned = "2026-10-02T00:00:00Z";
    const warning = "2026-10-09T00:00:00Z";
    const refreshed = "2026-10-04T00:00:00Z";
    h.state.comments[0] = comment(1, noticeBody(h.state.pr), warning);
    const marker = h.state.comments.at(-1);
    marker.updated_at = refreshed;
    marker.body = authorVerdict(
      refreshed,
      ` handback=${proofKind} handoff_reviewed_at=${firstProof}`,
    );
    h.state.pr.labels = ["stale", "status: 🛠️ actively grinding"];
    h.state.timeline.push(
      statusEvent("status: ⏳ waiting on author", returned),
      statusEvent(DECISION, "2026-10-12T00:00:00Z", "unlabeled"),
      statusEvent("status: 🛠️ actively grinding", "2026-10-13T00:00:00Z"),
    );
    const due = Date.parse(warning) + 7 * DAY;
    const scan = async (at) =>
      (await runStaleLifecycle({ ...h.options, now: () => at })).decisions[0];
    for (const retained of [false, true]) {
      if (retained) {
        h.state.pr.labels.push(DECISION);
        h.state.timeline = h.state.timeline.filter(
          (entry) => !(entry.event === "unlabeled" && entry.label.name === DECISION),
        );
      }
      assert.equal((await scan(due - 1)).reason, "warning-grace");
      assert.equal((await scan(due)).action, "close");
      const original = marker.body;
      marker.body = original
        .replace("verdict:needs-changes", "verdict:needs-human")
        .replace("state:needs-changes", "state:blocked")
        .replace(
          `handoff_reviewed_at=${firstProof} -->`,
          `handoff_reviewed_at=${firstProof} hold=review_failed findings=0 -->`,
        );
      assert.equal((await scan(due - 1)).reason, "warning-grace");
      assert.equal((await scan(due)).action, "close");
      marker.body = original;
    }
    assert.deepEqual(h.writes, []);
  });

  it("checks a later ready interval before reusing a proof handback", async () => {
    const h = harness(handOff(snapshot(), DECISION, firstProof));
    const marker = h.state.comments.at(-1);
    marker.updated_at = "2026-10-02T00:00:00Z";
    marker.body = authorVerdict(
      marker.updated_at,
      ` handback=${proofKind} handoff_reviewed_at=${firstProof}`,
    );
    h.state.comments[0] = comment(1, noticeBody(h.state.pr), "2026-10-09T00:00:00Z");
    const scan = async (at) =>
      (await runStaleLifecycle({ ...h.options, now: () => at })).decisions[0];
    const due = Date.parse("2026-10-16T00:00:00Z");
    assert.equal((await scan(due)).action, "close");
    const applied = statusEvent(READY, "2026-10-10T00:00:00Z");
    const removed = statusEvent(READY, RECENT, "unlabeled");
    h.state.timeline.push(applied, removed);
    for (const retained of [true, false]) {
      if (!retained) {
        h.state.pr.labels = ["stale"];
        h.state.timeline.push(statusEvent(DECISION, "2026-10-15T00:00:00Z", "unlabeled"));
      }
      applied.actor = removed.actor = { id: 79, type: "Bot" };
      assert.equal((await scan(due)).reason, "unknown-maintainer-handoff");
      applied.actor = removed.actor = human;
      assert.equal((await scan(due)).eligibleAt, "2026-10-21T10:00:00.000Z");
    }
    assert.deepEqual(h.writes, []);
  });

  it("checks unresolved decision intervals nested inside a ready wait", async () => {
    const h = harness(handOff(snapshot(), READY, firstProof));
    const marker = h.state.comments.at(-1);
    marker.updated_at = "2026-10-11T00:00:00Z";
    marker.body = marker.body.replace(firstProof, marker.updated_at);
    h.state.pr.labels = ["stale"];
    const released = "2026-10-12T00:00:00Z";
    h.state.timeline.push(statusEvent(READY, released, "unlabeled"));
    const due = Date.parse(released) + 7 * DAY;
    const scan = async () =>
      (await runStaleLifecycle({ ...h.options, now: () => due })).decisions[0];
    assert.equal((await scan()).action, "warn");
    for (const status of [DECISION, WAITING]) {
      h.state.timeline.splice(
        1,
        0,
        statusEvent(status, "2026-10-05T00:00:00Z"),
        statusEvent(status, "2026-10-10T00:00:00Z", "unlabeled"),
      );
      assert.equal((await scan()).reason, "unknown-maintainer-handoff");
      h.state.timeline.splice(1, 2);
    }
    assert.deepEqual(h.writes, []);
  });

  it("uses the later writer return after a person clears an independent ready hold", async () => {
    const h = harness(requestedChanges(RECENT, DECISION));
    h.state.timeline.push(
      { ...statusEvent(READY, "2026-10-05T00:00:00Z"), actor: human },
      { ...statusEvent(READY, "2026-10-10T00:00:00Z", "unlabeled"), actor: human },
    );
    const scan = async (at) =>
      (await runStaleLifecycle({ ...h.options, now: () => at })).decisions[0];
    assert.equal((await scan(NOW)).task, "proof decision");
    reviewerAccess(h, () => ({ user: { id: 5 }, permission: "write" }));
    const due = Date.parse(RECENT) + 7 * DAY;
    assert.equal((await scan(NOW)).eligibleAt, new Date(due).toISOString());
    h.state.pr.labels = ["stale"];
    h.state.timeline.push(statusEvent(DECISION, new Date(NOW).toISOString(), "unlabeled"));
    assert.equal((await scan(due - 1)).eligibleAt, new Date(due).toISOString());
    assert.equal((await scan(due)).action, "warn");
    assert.deepEqual(h.writes, []);
  });

  it("checks a manual ready hold removed inside a proof interval", async () => {
    const h = harness(handOff(snapshot(), DECISION, firstProof));
    const marker = h.state.comments.at(-1);
    marker.updated_at = "2026-10-12T00:00:00Z";
    marker.body = authorVerdict(
      marker.updated_at,
      ` handback=${proofKind} handoff_reviewed_at=${firstProof}`,
    );
    const applied = { ...statusEvent(READY, "2026-10-05T00:00:00Z"), actor: human };
    const removed = statusEvent(READY, "2026-10-10T00:00:00Z", "unlabeled");
    h.state.timeline.push(applied, removed);
    const due = Date.parse(marker.updated_at) + 7 * DAY;
    const scan = async () =>
      (await runStaleLifecycle({ ...h.options, now: () => due })).decisions[0];
    for (const retained of [true, false]) {
      if (!retained) {
        h.state.pr.labels = ["stale"];
        h.state.timeline.push(statusEvent(DECISION, "2026-10-13T00:00:00Z", "unlabeled"));
      }
      removed.actor = statusEvent(READY, RECENT).actor;
      assert.equal((await scan()).reason, "unknown-maintainer-handoff");
      removed.actor = human;
      assert.equal((await scan()).action, "warn");
    }
    applied.created_at = "2026-09-05T00:00:00Z";
    removed.created_at = "2026-09-10T00:00:00Z";
    removed.actor = statusEvent(READY, RECENT).actor;
    assert.equal((await scan()).action, "warn");
    assert.deepEqual(h.writes, []);
  });

  it("keeps the leased ready start beyond eight visible confirmations", async () => {
    const h = harness(handOff(snapshot(), READY, firstProof));
    const marker = h.state.comments.at(-1);
    marker.updated_at = "2026-10-12T00:00:00.000Z";
    const footer = marker.body.replace(firstProof, marker.updated_at);
    const pass = `<!-- clawsweeper-verdict:pass item=10 sha=${HEAD} confidence=high updated_at=${OLD} reviewed_at=${marker.updated_at} lease_owner=fixture lease_comment_id=77 source_revision=${"c".repeat(64)} handback=waiting_on_maintainer handoff_reviewed_at=${WARNING} handoff_since=${firstProof} -->`;
    const history = Array.from(
      { length: 8 },
      (_, i) =>
        `- reviewed ${new Date(Date.parse(firstProof) + (3 + i) * DAY).toISOString()} sha ${HEAD} :: passed. :: none`,
    );
    marker.body = [
      "<details>",
      "<!-- clawsweeper-review-history v=1 total=11 -->",
      ...history,
      "</details>",
      pass,
      footer,
    ].join("\n");
    const scan = async (at) =>
      (await runStaleLifecycle({ ...h.options, now: () => at })).maintainerQueue;
    assert.partialDeepStrictEqual((await scan(NOW))[0], {
      since: firstProof,
      task: "review",
      priority: "remind",
    });
    assert.equal((await scan(Date.parse(firstProof) + 14 * DAY))[0]?.priority, "escalate");
    const runs = h.state.workflowRuns;
    h.state.workflowRuns = [{ ...blockedCi(), created_at: "2026-10-10T00:00:00Z" }];
    h.state.reviews = requestedChanges(RECENT, READY).reviews;
    reviewerAccess(h, () => ({ user: { id: 5 }, permission: "write" }));
    assert.partialDeepStrictEqual((await scan(NOW))[0], {
      task: "authorize CI",
      since: firstProof,
    });
    h.state.reviews = [];
    h.state.workflowRuns = runs;
    h.state.timeline.push(
      statusEvent(READY, "2026-10-06T00:00:00Z", "unlabeled"),
      statusEvent(READY, "2026-10-07T00:00:00Z"),
    );
    assert.equal((await scan(NOW))[0]?.since, "2026-10-07T00:00:00.000Z");
    marker.body = marker.body.replace("lease_comment_id=77", "lease_comment_id=78");
    assert.deepEqual(await scan(NOW), []);
  });

  it("keeps the earlier visible ready assignment on the first publisher refresh", async () => {
    const h = harness(handOff(snapshot(), READY, firstProof));
    const marker = h.state.comments.at(-1);
    const prior = "2026-10-10T00:00:00.000Z";
    marker.updated_at = "2026-10-12T00:00:00.000Z";
    const pass = authorVerdict(marker.updated_at, ` handoff_since=${prior}`)
      .replace("verdict:needs-changes", "verdict:pass")
      .replace("state:needs-changes", "state:ready");
    marker.body =
      reviewHistory(firstProof, "passed.")
        .replace("total=1", "total=2")
        .replace("</details>", `- reviewed ${prior} sha ${HEAD} :: passed. :: none\n</details>`) +
      pass;
    const scan = async () => (await runStaleLifecycle(h.options)).maintainerQueue;
    assert.equal((await scan())[0]?.since, firstProof);
    h.state.workflowRuns = [{ ...blockedCi(), created_at: "2026-10-09T00:00:00Z" }];
    h.state.reviews = requestedChanges(RECENT, READY).reviews;
    reviewerAccess(h, () => ({ user: { id: 5 }, permission: "write" }));
    assert.partialDeepStrictEqual((await scan())[0], { task: "authorize CI", since: firstProof });
    const author = "status: ⏳ waiting on author";
    h.state.timeline.push(
      statusEvent(author, "2026-10-05T00:00:00Z"),
      statusEvent(author, "2026-10-06T00:00:00Z", "unlabeled"),
    );
    assert.deepEqual(await scan(), []);
    h.state.workflowRuns = [];
    h.state.reviews = [];
    assert.deepEqual(await scan(), []);
  });

  it("bounds a confirmed ready review by the uninterrupted label interval", async () => {
    const published = "2026-10-01T10:00:00.000Z";
    const labeled = "2026-10-01T10:01:00.000Z";
    const confirmed = "2026-10-05T10:00:00.000Z";
    const h = harness(handOff(snapshot(), READY, published));
    h.state.timeline[0].created_at = labeled;
    const marker = h.state.comments.at(-1);
    marker.updated_at = confirmed;
    marker.body = reviewHistory(published, "passed.") + marker.body.replace(published, confirmed);
    const scan = async (at) =>
      (await runStaleLifecycle({ ...h.options, now: () => at })).maintainerQueue;
    const due = Date.parse(labeled) + 7 * DAY;
    assert.deepEqual(await scan(due - 1), []);
    assert.partialDeepStrictEqual((await scan(due))[0], {
      since: labeled,
      task: "review",
      priority: "remind",
    });
    h.state.timeline.push({
      event: "head_ref_force_pushed",
      actor: bot,
      created_at: "2026-10-03T00:00:00Z",
      commit_id: HEAD,
    });
    assert.deepEqual(await scan(due), []);
    assert.equal((await scan(Date.parse(confirmed) + 7 * DAY))[0]?.since, confirmed);
    h.state.timeline.pop();
    const author = "status: ⏳ waiting on author";
    h.state.timeline.push(
      statusEvent(author, "2026-10-02T00:00:00Z"),
      statusEvent(author, "2026-10-03T00:00:00Z", "unlabeled"),
    );
    assert.deepEqual(await scan(due), []);
    assert.equal((await scan(Date.parse(confirmed) + 7 * DAY))[0]?.since, confirmed);
    h.state.timeline.splice(-2);
    h.state.timeline.unshift(statusEvent(READY, "2026-10-01T10:00:30Z", "unlabeled"));
    assert.deepEqual(await scan(due), []);
    h.state.timeline.shift();
    h.state.timeline[0].actor = human;
    assert.deepEqual(await scan(due), []);
    h.state.timeline[0].actor = statusEvent(READY, labeled).actor;
    h.state.pr.labels = ["stale"];
    h.state.timeline.push(statusEvent(READY, "2026-10-03T00:00:00Z", "unlabeled"));
    assert.equal(
      (await runStaleLifecycle({ ...h.options, now: () => Date.parse("2026-10-10T00:00:00Z") }))
        .decisions[0].action,
      "warn",
    );
  });

  it("dates an unchanged status from the first review of the new head across refreshes", async () => {
    const seed = handOff(snapshot(), READY);
    seed.workflowRuns[0].created_at = "2026-09-05T00:00:00Z";
    seed.comments.shift();
    const first = "2026-09-06T00:00:00.000Z";
    const review = seed.comments[0];
    review.body = review.body.replace("2026-09-01T00:00:00Z", first);
    review.updated_at = first;
    const h = harness(seed);
    const scan = async (at) =>
      (await runStaleLifecycle({ ...h.options, now: () => Date.parse(at) })).maintainerQueue;
    assert.deepEqual(await scan("2026-09-08T00:00:00Z"), []);
    const refresh = "2026-09-11T00:00:00Z";
    h.state.comments[0].updated_at = refresh;
    h.state.comments[0].body = [
      "<details>",
      "<summary>Review history (2 earlier review cycles)</summary>",
      "",
      "<!-- clawsweeper-review-history v=1 total=3 -->",
      `- reviewed 2026-09-01T00:00:00Z sha ${"b".repeat(40)} :: passed. :: none`,
      `- reviewed 2026-09-02T00:00:00Z sha ${HEAD} :: blocked before merge. :: none`,
      `- reviewed ${first} sha ${HEAD} :: passed. :: none`,
      "",
      "</details>",
      "",
      review.body.replace(first, refresh),
    ].join("\n");
    assert.deepEqual(await scan("2026-09-12T23:59:59Z"), []);
    assert.equal((await scan("2026-09-13T00:00:00Z"))[0]?.since, first);
    h.state.workflowRuns = [];
    assert.deepEqual(await scan("2026-09-12T23:59:59Z"), []);
    assert.equal((await scan("2026-09-13T00:00:00Z"))[0]?.since, first);
    h.state.reviews.push({
      id: 12,
      node_id: "review-12",
      author: { id: 5, __typename: "User" },
      state: "COMMENTED",
      commit: { oid: HEAD },
      submittedAt: "2026-09-10T00:00:00Z",
    });
    assert.equal((await scan("2026-09-13T00:00:00Z"))[0]?.since, first);
    h.state.workflowRuns = [{ ...blockedCi(), created_at: "2026-09-09T00:00:00Z" }];
    h.state.pr.labels = [];
    h.state.timeline.push(statusEvent(READY, refresh, "unlabeled"));
    assert.deepEqual(await scan("2026-09-12T23:59:59Z"), []);
    assert.equal((await scan("2026-09-13T00:00:00Z"))[0]?.since, first);
  });

  it("withholds closure if reviewer access is lost after the close comment", async () => {
    let permission = "write";
    const seed = requestedChanges("2026-09-03T00:00:00Z");
    seed.comments[0] = comment(1, noticeBody(seed.pr), "2026-09-16T00:00:00Z");
    const h = harness(seed, () => {
      permission = "read";
    });
    reviewerAccess(h, () => ({ user: { id: 5 }, permission }));
    await assert.rejects(
      runStaleLifecycle({ ...h.options, dryRun: false }),
      /changed-before-close: maintainer-handoff/,
    );
    assert.deepEqual(h.writes, ["close-comment"]);
  });

  it("returns work on a newer head", () => {
    const seed = handOff(snapshot(), DECISION);
    seed.pr.head.sha = "b".repeat(40);
    seed.workflowRuns[0].head_sha = seed.pr.head.sha;
    seed.workflowRuns[0].created_at = "2026-09-03T00:00:00Z";
    seed.comments[0] = comment(1, noticeBody(seed.pr), "2026-09-15T00:00:00Z");
    seed.timeline = [statusEvent(DECISION, "2026-09-22T00:00:00Z")];
    assert.equal(evaluateItem(seed, NOW).reason, "unknown-maintainer-handoff");
    seed.comments.shift();
    seed.workflowRuns[0].created_at = RECENT;
    assert.equal(evaluateItem(seed, NOW).reason, "unknown-maintainer-handoff");
    seed.workflowRuns[0].pull_requests = [{ number: seed.pr.number }];
    assert.equal(evaluateItem(seed, NOW).action, "unmark");
    assert.equal(evaluateItem(seed, NOW + 7 * DAY).action, "warn");
  });

  it("checks nested manual holds before dating a proof release from a later push witness", () => {
    const seed = handOff(snapshot(), DECISION, firstProof);
    seed.pr.labels = ["stale"];
    seed.pr.head.sha = "b".repeat(40);
    Object.assign(seed.workflowRuns[0], {
      head_sha: seed.pr.head.sha,
      created_at: RECENT,
      pull_requests: [{ number: seed.pr.number }],
    });
    seed.timeline.push(statusEvent(DECISION, "2026-10-12T00:00:00Z", "unlabeled"));
    const due = Date.parse(RECENT) + 7 * DAY;
    assert.equal(evaluateItem(seed, NOW).eligibleAt, new Date(due).toISOString());
    assert.equal(evaluateItem(seed, due).action, "warn");
    seed.timeline.splice(
      1,
      0,
      { ...statusEvent(READY, "2026-10-05T00:00:00Z"), actor: human },
      statusEvent(READY, "2026-10-10T00:00:00Z", "unlabeled"),
    );
    assert.equal(evaluateItem(seed, due).reason, "unknown-maintainer-handoff");
  });

  it("rejects a previous head assignment published after the label was removed", () => {
    const at = "2026-10-03T00:00:00Z";
    const seed = handOff(snapshot(), DECISION, at);
    seed.pr.labels = ["stale"];
    seed.timeline = [
      statusEvent(DECISION, firstProof),
      statusEvent(DECISION, "2026-10-02T00:00:00Z", "unlabeled"),
    ];
    const head = "b".repeat(40);
    seed.pr.head.sha = head;
    Object.assign(seed.workflowRuns[0], {
      head_sha: head,
      created_at: RECENT,
      pull_requests: [{ number: seed.pr.number }],
    });
    assert.equal(evaluateItem(seed, NOW).reason, "unknown-maintainer-handoff");
    const review = seed.comments.at(-1);
    review.updated_at = new Date(NOW).toISOString();
    review.body = authorVerdict(review.updated_at, "")
      .replaceAll(HEAD, head)
      .replace(
        " -->\n<!-- clawsweeper-review-state:",
        ` prior_head=${HEAD} prior_head_reviewed_at=${at} prior_handoff=${proofKind} -->\n<!-- clawsweeper-review-state:`,
      );
    assert.equal(evaluateItem(seed, NOW).reason, "unknown-maintainer-handoff");
    seed.timeline[1].created_at = "2026-10-04T00:00:00Z";
    assert.equal(evaluateItem(seed, NOW).eligibleAt, "2026-10-21T10:00:00.000Z");
  });

  it("keeps the verified new-head deadline when the old status is cleared", async () => {
    const h = harness(handOff(snapshot(), DECISION));
    h.state.pr.head.sha = "b".repeat(40);
    const run = h.state.workflowRuns[0];
    Object.assign(run, { head_sha: h.state.pr.head.sha, created_at: RECENT });
    h.state.workflowRuns.unshift({ ...run, id: run.id - 1, created_at: OLD });
    h.state.reviews.push({
      id: 17,
      node_id: "review-17",
      author: { id: 5, __typename: "User" },
      state: "COMMENTED",
      commit: { oid: h.state.pr.head.sha },
      submittedAt: "2026-10-13T00:00:00Z",
    });
    const scan = async (at) =>
      (await runStaleLifecycle({ ...h.options, now: () => at })).decisions[0];
    const deadline = Date.parse(RECENT) + 7 * DAY;
    assert.equal((await scan(NOW)).eligibleAt, new Date(deadline).toISOString());
    h.state.workflowRuns.push({ ...run, id: 890, created_at: "2026-09-08T00:00:00Z" });
    h.state.timeline.push({
      event: "head_ref_force_pushed",
      actor: bot,
      created_at: "2026-09-09T00:00:00Z",
      commit_id: HEAD,
    });
    assert.equal((await scan(NOW)).eligibleAt, new Date(deadline).toISOString());
    run.pull_requests = [{ number: 12 }];
    assert.equal((await scan(NOW)).reason, "unknown-maintainer-handoff");
    h.state.workflowRuns.pop();
    h.state.timeline.pop();
    run.pull_requests = [];
    h.state.timeline.push(
      statusEvent(DECISION, "2026-09-02T00:00:00Z", "unlabeled"),
      statusEvent(DECISION, "2026-09-03T00:00:00Z"),
    );
    assert.equal((await scan(NOW)).reason, "unknown-maintainer-handoff");
    h.state.timeline.splice(-2);
    h.state.pr.labels = ["stale"];
    h.state.timeline.push(statusEvent(DECISION, new Date(NOW).toISOString(), "unlabeled"));
    assert.equal((await scan(deadline - 1)).eligibleAt, new Date(deadline).toISOString());
    const review = h.state.comments.at(-1);
    const first = "2026-10-15T00:00:00Z";
    const current = h.state.pr.head.sha;
    const oldReview = reviewHistory(review.created_at);
    review.updated_at = first;
    const afterPush = (at) =>
      authorVerdict(at, "")
        .replaceAll(HEAD, current)
        .replace(
          " -->\n<!-- clawsweeper-review-state:",
          ` prior_head=${HEAD} prior_head_reviewed_at=${review.created_at} prior_handoff=${proofKind} -->
<!-- clawsweeper-review-state:`,
        );
    review.body = oldReview + authorVerdict(first, "").replaceAll(HEAD, current);
    assert.equal((await scan(deadline - 1)).reason, "unknown-maintainer-handoff");
    review.body = oldReview + afterPush(first);
    assert.equal((await scan(deadline - 1)).eligibleAt, new Date(deadline).toISOString());
    const restoredAt = "2026-10-17T12:00:00Z";
    h.state.timeline.push({
      event: "head_ref_force_pushed",
      actor: bot,
      created_at: "2026-10-16T00:00:00Z",
      commit_id: HEAD,
    });
    assert.equal((await scan(deadline)).reason, "unknown-maintainer-handoff");
    h.state.timeline.push({
      event: "head_ref_force_pushed",
      actor: bot,
      created_at: restoredAt,
      commit_id: current,
    });
    assert.equal((await scan(deadline)).eligibleAt, "2026-10-24T12:00:00.000Z");
    h.state.timeline.splice(-2);
    const runs = h.state.workflowRuns;
    h.state.workflowRuns = [];
    const pushed = {
      event: "head_ref_force_pushed",
      actor: bot,
      created_at: RECENT,
      commit_id: HEAD,
    };
    h.state.timeline.splice(1, 0, pushed);
    assert.equal((await scan(deadline - 1)).reason, "unknown-maintainer-handoff");
    pushed.commit_id = current;
    assert.equal((await scan(deadline - 1)).eligibleAt, new Date(deadline).toISOString());
    h.state.timeline.splice(1, 1);
    const pulls = h.options.github.rest.pulls;
    const list = pulls.list;
    pulls.list = async () => ({ data: [h.state.pr, { ...h.state.pr, number: 11 }] });
    const skip = {
      ...blockedCi(),
      head_sha: current,
      created_at: RECENT,
      conclusion: "skipped",
      run_attempt: 1,
    };
    h.state.workflowRuns = [skip];
    assert.equal((await scan(deadline)).reason, "unknown-maintainer-handoff");
    skip.pull_requests = [{ number: 10 }];
    assert.equal((await scan(deadline)).action, "warn");
    pulls.list = list;
    h.state.workflowRuns = runs;
    h.state.timeline.push(
      statusEvent(DECISION, "2026-09-02T00:00:00Z", "unlabeled"),
      statusEvent(DECISION, "2026-09-03T00:00:00Z"),
    );
    assert.equal((await scan(deadline - 1)).reason, "unknown-maintainer-handoff");
    h.state.timeline.splice(-2);
    const cleanup = h.state.timeline.pop();
    h.state.pr.labels.push(DECISION);
    assert.equal((await scan(deadline - 1)).eligibleAt, new Date(deadline).toISOString());
    h.state.pr.labels.pop();
    h.state.timeline.push(cleanup);
    review.updated_at = "2026-10-17T00:00:00Z";
    review.body =
      oldReview
        .replace("total=1", "total=2")
        .replace(
          "</details>",
          `- reviewed ${first} sha ${current} :: needs changes before merge. :: none\n</details>`,
        ) + afterPush(review.updated_at);
    assert.equal((await scan(deadline - 1)).eligibleAt, new Date(deadline).toISOString());
    review.updated_at = "2026-10-19T00:00:00Z";
    const confirmations = Array.from({ length: 8 }, (_, index) => {
      const at = new Date(Date.parse(first) + (index * DAY) / 2).toISOString();
      return `- reviewed ${at} sha ${current} :: needs changes before merge. :: none`;
    });
    review.body = [
      "<details>",
      "<!-- clawsweeper-review-history v=1 total=9 -->",
      ...confirmations,
      "</details>",
      authorVerdict(review.updated_at, "").replaceAll(HEAD, current),
    ].join("\n");
    const unbound = review.body;
    assert.equal((await scan(deadline)).reason, "unknown-maintainer-handoff");
    const retained = (previous, at) =>
      unbound.replace(
        " -->\n<!-- clawsweeper-review-state:",
        ` prior_head=${previous} prior_head_reviewed_at=${at} prior_handoff=${proofKind} -->\n<!-- clawsweeper-review-state:`,
      );
    for (const body of [
      retained(current, review.created_at),
      retained(HEAD, first),
      retained(HEAD, review.created_at).replace(` prior_handoff=${proofKind}`, ""),
      retained(HEAD, review.created_at).replace(
        `prior_handoff=${proofKind}`,
        "prior_handoff=ready_for_maintainer_look",
      ),
      retained(HEAD, review.created_at).replace("lease_comment_id=88", "lease_comment_id=89"),
    ]) {
      review.body = body;
      assert.equal((await scan(deadline)).reason, "unknown-maintainer-handoff");
    }
    review.body = retained(HEAD, review.created_at);
    assert.equal((await scan(deadline - 1)).eligibleAt, new Date(deadline).toISOString());
    assert.equal((await scan(deadline)).action, "warn");
    h.state.comments.push(comment(100, noticeBody(h.state.pr), new Date(deadline).toISOString()));
    assert.equal((await scan(deadline + 7 * DAY - 1)).reason, "warning-grace");
    assert.equal((await scan(deadline + 7 * DAY)).action, "close");
    h.state.comments.pop();
    run.head_branch = "different";
    assert.equal((await scan(deadline)).reason, "unknown-maintainer-handoff");
    h.state.pr.labels = [READY];
    h.state.timeline = h.state.timeline.filter((entry) => entry.event !== "unlabeled");
    for (const entry of h.state.timeline) {
      entry.label = { name: READY };
    }
    run.head_branch = h.state.pr.head.ref;
    assert.equal((await scan(deadline)).reason, "unknown-maintainer-handoff");
    review.body = unbound;
    assert.equal((await scan(deadline)).reason, "unknown-maintainer-handoff");
    assert.deepEqual(h.writes, []);
  });

  it("keeps review ownership through CI failures until the actual handoff release", () => {
    const pr = handOff(snapshot(), WAITING);
    pr.comments[0] = comment(1, noticeBody(pr.pr), "2026-09-16T00:00:00Z");
    assert.equal(evaluateItem(pr, NOW).reason, "maintainer-handoff");
    pr.checkRollup = "FAILURE";
    const check = { head_sha: HEAD, name: "optional", status: "completed", conclusion: "failure" };
    for (const completed_at of [RECENT, WARNING, null]) {
      pr.runs = [{ ...check, completed_at }];
      assert.equal(evaluateItem(pr, NOW).reason, "maintainer-handoff");
    }
    pr.statuses = [{ context: "other", state: "error", updated_at: RECENT }];
    assert.equal(evaluateItem(pr, NOW).reason, "maintainer-handoff");
    pr.pr.labels = ["stale"];
    pr.timeline.push(statusEvent(WAITING, RECENT, "unlabeled"));
    assert.equal(evaluateItem(pr, NOW).eligibleAt, "2026-10-21T10:00:00.000Z");
    assert.equal(evaluateItem(pr, NOW + 7 * DAY).action, "warn");
  });

  it("does not queue ordinary failures or a reporter request as maintainer work", () => {
    const pr = snapshot();
    pr.checkRollup = "FAILURE";
    pr.runs = [
      { head_sha: HEAD, status: "completed", conclusion: "failure", completed_at: RECENT },
    ];
    assert.equal(evaluateItem(pr, NOW).action, "close");
    const issue = handOff(issueSnapshot(), WAITING);
    issue.pr.labels.push("clawsweeper:needs-info");
    issue.timeline.push(statusEvent("clawsweeper:needs-info", RECENT));
    assert.equal(evaluateItem(issue, NOW).eligibleAt, "2026-10-21T10:00:00.000Z");
    const standalone = issueSnapshot();
    standalone.pr.labels = [WAITING];
    standalone.timeline.push(statusEvent(WAITING, WARNING));
    assert.equal(evaluateItem(standalone, NOW).action, "warn");
  });

  for (const clearReporter of [true, false]) {
    it(`keeps the reporter handback time through cleanup and audit, clear reporter first=${clearReporter}`, async () => {
      const seed = handOff(issueSnapshot({ bug: true }), WAITING, "2026-07-20T00:00:00Z");
      seed.pr.labels.push("clawsweeper:needs-info");
      seed.timeline.push(statusEvent("clawsweeper:needs-info", WARNING));
      const noticeAt = "2026-09-01T00:00:00Z";
      assert.equal(evaluateItem(seed, Date.parse(noticeAt)).action, "warn");
      seed.comments.push(comment(1, noticeBody(seed.pr), noticeAt));
      if (clearReporter) {
        seed.pr.labels = seed.pr.labels.filter((label) => label !== "clawsweeper:needs-info");
        seed.timeline.push(
          statusEvent("clawsweeper:needs-info", "2026-09-04T00:00:00Z", "unlabeled"),
        );
        assert.equal(evaluateItem(seed, NOW).action, "close");
      }
      seed.pr.labels = clearReporter ? ["bug"] : ["bug", "clawsweeper:needs-info"];
      seed.timeline.push(
        statusEvent(WAITING, "2026-09-07T00:00:00Z", "unlabeled"),
        statusEvent("clawsweeper:needs-product-decision", "2026-09-07T00:00:00Z", "unlabeled"),
      );
      const h = harness(seed);
      assert.equal((await runStaleLifecycle({ ...h.options, dryRun: false })).closed, 1);
      assert.equal(h.state.comments.at(-1).body, closeBody(seed.pr, 1, Date.parse(WARNING)));
      h.state.timeline.push({ event: "closed", created_at: h.state.pr.closed_at, actor: bot });
      h.options.github.rest.issues.listForRepo = async () => ({ data: [h.state.pr] });
      assert.deepEqual((await auditRecentBugClosures(h.options)).violations, []);
    });
  }

  it("preserves a continuous issue handoff through a same-second route swap in either order", () => {
    const old = "clawsweeper:needs-maintainer-review";
    const next = "clawsweeper:needs-product-decision";
    const seed = issueSnapshot();
    seed.pr.labels = [WAITING, next];
    const start = [statusEvent(WAITING, OLD), statusEvent(old, OLD)];
    const swap = [statusEvent(old, RECENT, "unlabeled"), statusEvent(next, RECENT)];
    for (const order of [swap, swap.toReversed()]) {
      seed.timeline = [...start, ...order];
      assert.partialDeepStrictEqual(evaluateItem(seed, NOW), {
        action: "preserve",
        task: "product decision",
        since: Date.parse(OLD),
      });
    }
    swap[0].created_at = WARNING;
    seed.timeline = [...start, ...swap];
    assert.equal(evaluateItem(seed, NOW).since, Date.parse(RECENT));
  });

  it("only a fresh complete routing transition renews a released issue handoff", () => {
    const seed = handOff(issueSnapshot(), WAITING, OLD);
    seed.timeline.push(
      statusEvent("clawsweeper:needs-live-repro", WARNING),
      statusEvent("clawsweeper:needs-live-repro", "2026-09-04T00:00:00Z", "unlabeled"),
    );
    assert.equal(evaluateItem(seed, NOW).action, "warn");
    seed.timeline.push(
      statusEvent(WAITING, "2026-09-07T00:00:00Z", "unlabeled"),
      statusEvent(WAITING, RECENT),
    );
    assert.equal(evaluateItem(seed, NOW).since, Date.parse(RECENT));
  });

  it("releases a renewed issue route without reviving the one returned to the reporter", () => {
    const seed = issueSnapshot();
    const old = "clawsweeper:needs-maintainer-review";
    const renewed = "clawsweeper:needs-product-decision";
    const ask = "clawsweeper:needs-info";
    seed.pr.labels = [WAITING, old, renewed];
    seed.timeline = [
      statusEvent(WAITING, OLD),
      statusEvent(old, OLD),
      statusEvent(ask, WARNING),
      statusEvent(ask, "2026-09-01T00:00:00Z", "unlabeled"),
      statusEvent(renewed, firstProof),
    ];
    assert.equal(evaluateItem(seed, NOW).task, "product decision");
    seed.pr.labels.pop();
    seed.timeline.push(statusEvent(renewed, RECENT, "unlabeled"));
    assert.equal(evaluateItem(seed, NOW).eligibleAt, "2026-10-21T10:00:00.000Z");
    assert.equal(evaluateItem(seed, Date.parse(RECENT) + 7 * DAY).action, "warn");
  });

  it("orders maintainer routing against reporter requests without guessing ties", () => {
    const issue = handOff(issueSnapshot(), WAITING);
    issue.pr.labels.push("clawsweeper:needs-info");
    const ask = statusEvent("clawsweeper:needs-info", WARNING);
    issue.timeline.unshift(ask);
    assert.equal(evaluateItem(issue, NOW).task, "product decision");
    ask.created_at = issue.timeline[1].created_at;
    assert.equal(evaluateItem(issue, NOW).reason, "unknown-maintainer-handoff");
    issue.pr.labels.pop();
    issue.timeline.push(statusEvent("clawsweeper:needs-info", firstProof, "unlabeled"));
    assert.equal(evaluateItem(issue, NOW).reason, "unknown-maintainer-handoff");
    const renewed = structuredClone(issue);
    renewed.timeline.push(
      statusEvent(WAITING, "2026-10-13T00:00:00Z", "unlabeled"),
      statusEvent(WAITING, RECENT),
    );
    assert.equal(evaluateItem(renewed, NOW).since, Date.parse(RECENT));
    issue.pr.labels = ["stale"];
    issue.timeline.push(
      statusEvent(WAITING, RECENT, "unlabeled"),
      statusEvent("clawsweeper:needs-product-decision", RECENT, "unlabeled"),
    );
    assert.equal(evaluateItem(issue, NOW).eligibleAt, "2026-10-21T10:00:00.000Z");
    issue.timeline.splice(-3);
    issue.pr.labels = [
      "stale",
      WAITING,
      "clawsweeper:needs-product-decision",
      "clawsweeper:needs-info",
    ];
    ask.created_at = RECENT;
    assert.equal(evaluateItem(issue, NOW).eligibleAt, "2026-10-21T10:00:00.000Z");
  });

  it("restarts only when a complete issue handoff ends, not on standalone label churn", () => {
    const seed = issueSnapshot();
    const route = "clawsweeper:needs-maintainer-review";
    seed.timeline = [statusEvent(WAITING, OLD), statusEvent(WAITING, RECENT, "unlabeled")];
    assert.equal(evaluateItem(seed, NOW).action, "warn");
    seed.timeline.splice(
      1,
      0,
      statusEvent(route, WARNING),
      statusEvent(route, "2026-10-13T00:00:00Z", "unlabeled"),
    );
    assert.equal(evaluateItem(seed, NOW).eligibleAt, "2026-10-20T00:00:00.000Z");
    seed.pr.labels = [WAITING, "clawsweeper:needs-info"];
    seed.timeline.pop();
    seed.timeline.push(statusEvent("clawsweeper:needs-info", RECENT));
    assert.equal(evaluateItem(seed, NOW).eligibleAt, "2026-10-20T00:00:00.000Z");
  });

  it("routes a week-old bug handoff before the normal 30-day inactivity scan", async () => {
    const at = new Date(NOW - 7 * DAY).toISOString();
    const seed = handOff(issueSnapshot({ bug: true }), WAITING, at);
    seed.pr.created_at = at;
    const h = harness(seed);
    h.options.github.rest.issues.listForRepo = async () => ({ data: [h.state.pr] });
    const result = await runStaleLifecycle({ ...h.options, targets: [], dryRun: false });
    assert.deepEqual(
      result.maintainerQueue.map((row) => row.task),
      ["product decision"],
    );
    assert.deepEqual(h.writes, []);
  });

  it("preserves a missing release date and gives a superseding author status full inactivity", () => {
    const seed = handOff(snapshot(), WAITING);
    seed.pr.labels = [];
    assert.equal(evaluateItem(seed, NOW).reason, "unknown-maintainer-handoff");
    seed.timeline.push(statusEvent(WAITING, null, "unlabeled"));
    assert.equal(evaluateItem(seed, NOW).reason, "unknown-maintainer-handoff");
    seed.timeline.pop();
    const author = "status: 📣 needs proof";
    seed.pr.labels = [WAITING, author];
    seed.timeline.push(statusEvent(author, "2026-09-04T00:00:00Z"));
    const review = seed.comments.at(-1);
    review.updated_at = "2026-09-10T00:00:00Z";
    review.body = review.body.replaceAll("reviewed_at=2026-09-01", "reviewed_at=2026-09-10");
    assert.equal(evaluateItem(seed, NOW).reason, "maintainer-handoff");
    seed.timeline.at(-1).created_at = RECENT;
    assert.equal(evaluateItem(seed, NOW).eligibleAt, "2026-10-21T10:00:00.000Z");
    assert.equal(evaluateItem(seed, NOW + 7 * DAY).action, "warn");
    seed.pr.labels = [WAITING];
    seed.timeline.push(statusEvent(author, "2026-10-15T00:00:00Z", "unlabeled"));
    assert.equal(evaluateItem(seed, NOW + 7 * DAY).action, "warn");
    review.body = review.body.replaceAll("reviewed_at=2026-09-10", "reviewed_at=2026-10-16");
    review.updated_at = "2026-10-16T00:00:00Z";
    assert.equal(evaluateItem(seed, NOW + 7 * DAY).reason, "maintainer-handoff");
  });

  it("requires the current PR source and latest CI workflow, not arbitrary pending checks", () => {
    const seed = snapshot();
    const run = { ...blockedCi(), pull_requests: [{ number: seed.pr.number }] };
    for (const path of [run.path, run.path + "@main", run.path + "@refs/heads/feature"]) {
      seed.workflowRuns = [{ ...run, path }];
      assert.equal(evaluateItem(seed, NOW).task, "authorize CI");
    }
    for (const change of [
      { path: ".github/workflows/other.yml@main" },
      { path: ".github/workflows/ci.yml.bak@main" },
      { head_sha: "b".repeat(40) },
      { head_branch: "another" },
      { head_repository: { id: 77 } },
      { pull_requests: [{ number: 11 }] },
      { event: "push" },
      { path: ".github/workflows/other.yml" },
      { conclusion: "failure" },
      { status: "queued", conclusion: null },
      { status: "waiting", conclusion: null },
    ]) {
      seed.workflowRuns = [{ ...run, ...change }];
      assert.equal(evaluateItem(seed, NOW).action, "close", JSON.stringify(change));
    }
    seed.workflowRuns = [{ ...run, id: 901, created_at: WARNING, conclusion: "failure" }, run];
    assert.equal(evaluateItem(seed, NOW).action, "close");
    seed.workflowRuns = [{ ...run, head_repository: null }];
    assert.equal(evaluateItem(seed, NOW).action, "preserve");
  });

  function forkRun(jobStart) {
    const h = harness();
    h.state.pr.base = { repo: { id: 88 } };
    const run = { ...blockedCi(), run_attempt: 2, updated_at: RECENT, conclusion: "failure" };
    const job = {
      run_id: run.id,
      run_attempt: 1,
      head_sha: HEAD,
      status: "completed",
      conclusion: "success",
      started_at: jobStart,
      steps: [{ status: "completed", conclusion: "success", started_at: jobStart }],
    };
    h.state.workflowRuns = [run];
    const reads = [];
    h.options.github.rest.actions.listJobsForWorkflowRunAttempt = async ({
      run_id,
      attempt_number,
    }) => {
      reads.push([run_id, attempt_number]);
      return { data: { jobs: [job], total_count: 1 } };
    };
    return { ...h, run, job, reads };
  }

  it("ages ordinary same-repository CI on a reused branch without attributing approval", async () => {
    const h = forkRun("2026-07-02T00:05:00Z");
    h.state.pr.base.repo.id = h.state.pr.head.repo.id;
    h.run.run_attempt = 1;
    h.options.github.rest.pulls.list = async () => ({
      data: [h.state.pr, { ...h.state.pr, number: 11, state: "closed" }],
    });
    const scan = async () => (await runStaleLifecycle(h.options)).decisions[0];
    assert.equal((await scan()).action, "close");
    const botSkip = {
      ...h.run,
      id: 905,
      conclusion: "skipped",
      actor: { id: 41898282, type: "Bot", login: "github-actions[bot]" },
      created_at: RECENT,
    };
    h.state.workflowRuns = [botSkip];
    assert.equal((await scan()).action, "close");
    h.state.workflowRuns.push(h.run);
    h.run.conclusion = "action_required";
    assert.equal((await scan()).reason, "unknown-ci-authorization");
    h.run.pull_requests = [{ number: 10 }];
    assert.equal((await scan()).task, "authorize CI");
    h.state.workflowRuns.shift();
    assert.equal((await scan()).task, "authorize CI");
    const skip = { ...h.run, id: 901, conclusion: "skipped", created_at: RECENT };
    h.state.workflowRuns.push(skip);
    const due = Date.parse(RECENT) + 7 * DAY;
    assert.equal((await scan()).eligibleAt, new Date(due).toISOString());
    h.state.workflowRuns.push({
      ...skip,
      id: 895,
      pull_requests: [],
      created_at: "2026-09-01T00:00:00Z",
    });
    assert.equal((await scan()).eligibleAt, new Date(due).toISOString());
    h.state.workflowRuns.push({
      ...skip,
      id: 902,
      conclusion: "failure",
      created_at: new Date(NOW).toISOString(),
    });
    assert.equal((await scan()).eligibleAt, new Date(due).toISOString());
    const at = async (instant) =>
      (await runStaleLifecycle({ ...h.options, now: () => instant })).decisions[0];
    assert.equal((await at(due)).action, "warn");
    h.state.comments.push(comment(2, noticeBody(h.state.pr), new Date(due).toISOString()));
    assert.equal((await at(due + 7 * DAY - 1)).reason, "warning-grace");
    assert.equal((await at(due + 7 * DAY)).action, "close");
    assert.deepEqual(h.reads, []);
  });

  it("waits for same-repository approval execution rather than queue creation", async () => {
    const h = forkRun(RECENT);
    h.state.pr.base.repo.id = h.state.pr.head.repo.id;
    Object.assign(h.run, {
      actor: { id: 41898282, type: "Bot", login: "github-actions[bot]" },
      pull_requests: [{ number: 10 }],
      run_attempt: 1,
      conclusion: "action_required",
    });
    const scan = async (at = NOW) =>
      (await runStaleLifecycle({ ...h.options, now: () => at })).decisions[0];
    assert.equal((await scan()).task, "authorize CI");
    h.run.conclusion = "failure";
    const due = Date.parse(RECENT) + 7 * DAY;
    assert.equal((await scan()).eligibleAt, new Date(due).toISOString());
    assert.equal((await scan(due)).action, "warn");
    const prior = { ...blockedCi(), id: 899, created_at: OLD };
    h.state.workflowRuns.push(prior);
    const pulls = h.options.github.rest.pulls;
    const listPulls = pulls.list;
    pulls.list = async () => ({
      data: [h.state.pr, { ...h.state.pr, number: 12, state: "closed" }],
    });
    assert.equal((await scan()).eligibleAt, new Date(due).toISOString());
    h.run.actor = human;
    assert.equal((await scan()).eligibleAt, new Date(due).toISOString());
    const jobs = h.options.github.rest.actions.listJobsForWorkflowRunAttempt;
    h.options.github.rest.actions.listJobsForWorkflowRunAttempt = async () => ({
      data: { jobs: [], total_count: 0 },
    });
    assert.equal((await scan()).reason, "unknown-ci-authorization");
    h.options.github.rest.actions.listJobsForWorkflowRunAttempt = jobs;
    prior.created_at = new Date(NOW).toISOString();
    assert.equal((await scan()).reason, "unknown-ci-authorization");
    h.state.workflowRuns.pop();
    pulls.list = listPulls;
    assert.equal((await scan()).action, "close");
    h.state.workflowRuns.unshift({
      ...h.run,
      id: 899,
      created_at: OLD,
      conclusion: "action_required",
    });
    Object.assign(h.run, { status: "queued", conclusion: null });
    const actions = h.options.github.rest.actions;
    const list = actions.listJobsForWorkflowRunAttempt;
    actions.listJobsForWorkflowRunAttempt = async () => ({ data: { jobs: [], total_count: 0 } });
    assert.equal((await scan()).reason, "unknown-ci-authorization");
    Object.assign(h.run, { status: "completed", conclusion: "failure" });
    const later = { ...h.run, id: 901, created_at: "2026-10-10T00:00:00Z" };
    h.state.workflowRuns.push(later);
    const empty = actions.listJobsForWorkflowRunAttempt;
    actions.listJobsForWorkflowRunAttempt = async (params) =>
      params.run_id === later.id
        ? { data: { jobs: [{ ...h.job, run_id: later.id }], total_count: 1 } }
        : empty();
    assert.equal((await scan()).eligibleAt, new Date(due).toISOString());
    h.state.workflowRuns[0].pull_requests = [];
    pulls.list = async () => ({
      data: [h.state.pr, { ...h.state.pr, number: 12, state: "closed" }],
    });
    assert.equal((await scan()).eligibleAt, new Date(due).toISOString());
    for (const conclusion of ["skipped", "cancelled"]) {
      h.run.conclusion = conclusion;
      assert.equal((await scan()).eligibleAt, new Date(due).toISOString());
    }
    h.run.conclusion = "failure";
    h.state.workflowRuns.push({ ...prior, id: 902 });
    assert.equal((await scan()).reason, "unknown-ci-authorization");
    h.state.workflowRuns.pop();
    later.pull_requests = [{ number: 12 }];
    assert.equal((await scan()).reason, "unknown-ci-authorization");
    h.state.workflowRuns[0].pull_requests = [{ number: 10 }];
    pulls.list = listPulls;
    assert.equal((await scan()).reason, "unknown-ci-authorization");
    later.pull_requests = [{ number: 10 }];
    actions.listJobsForWorkflowRunAttempt = list;
    assert.equal((await scan()).eligibleAt, new Date(due).toISOString());
    h.state.comments.push(comment(2, noticeBody(h.state.pr), new Date(due).toISOString()));
    assert.equal((await scan(due + 7 * DAY - 1)).reason, "warning-grace");
    assert.equal((await scan(due + 7 * DAY)).action, "close");
  });

  it("does not attribute unassociated runs to a shared fork head across base branches", async () => {
    const h = forkRun("2026-07-02T00:05:00Z");
    const other = {
      ...h.state.pr,
      number: 12,
      state: "closed",
      head: { ...h.state.pr.head, sha: "b".repeat(40) },
      base: { ref: "other" },
    };
    const pending = { ...blockedCi(), id: 899 };
    h.state.workflowRuns.push(pending);
    h.options.github.rest.pulls.list = async ({ head }) => {
      assert.equal(head, "fork-owner:feature");
      return { data: [h.state.pr, other] };
    };
    const scan = async () => (await runStaleLifecycle(h.options)).decisions[0];
    assert.equal((await scan()).reason, "unknown-ci-authorization");
    h.run.conclusion = "action_required";
    assert.equal((await scan()).reason, "unknown-ci-authorization");
    h.run.conclusion = "skipped";
    assert.equal((await scan()).reason, "unknown-ci-authorization");
    h.state.workflowRuns.pop();
    assert.equal((await scan()).reason, "unknown-ci-authorization");
    h.run.run_attempt = 1;
    assert.equal((await scan()).action, "close");
    h.state.workflowRuns.push(pending);
    h.run.pull_requests = [{ number: 12 }];
    pending.pull_requests = [{ number: 10 }];
    assert.equal((await scan()).task, "authorize CI");
    h.run.pull_requests = [];
    const queue = (await runStaleLifecycle(h.options)).maintainerQueue;
    assert.partialDeepStrictEqual(queue[0], {
      task: "authorize CI",
      since: new Date(pending.created_at).toISOString(),
    });
    for (const change of [
      { status: "queued", conclusion: null },
      { status: "in_progress", conclusion: null },
      { status: "completed", conclusion: "failure" },
      { status: "completed", conclusion: "cancelled" },
    ]) {
      Object.assign(h.run, change);
      assert.deepEqual((await runStaleLifecycle(h.options)).maintainerQueue, queue);
    }
    h.run.conclusion = "skipped";
    h.state.workflowRuns.unshift({
      ...h.run,
      id: 901,
      created_at: RECENT,
      pull_requests: [{ number: 10 }],
    });
    assert.equal((await scan()).eligibleAt, "2026-10-21T10:00:00.000Z");
    Object.assign(h.run, {
      created_at: "2026-10-14T11:00:00Z",
      status: "queued",
      conclusion: null,
    });
    assert.equal((await scan()).eligibleAt, "2026-10-21T10:00:00.000Z");
    h.run.status = "action_required";
    assert.equal((await scan()).reason, "unknown-ci-authorization");
    assert.deepEqual(h.reads, []);
    assert.deepEqual(h.writes, []);
  });

  it("does not mask an ambiguous fork approval behind queued or non-executing runs", async () => {
    const h = forkRun("2026-07-02T00:05:00Z");
    h.run.pull_requests = [{ number: 10 }];
    h.options.github.rest.pulls.list = async () => ({
      data: [h.state.pr, { ...h.state.pr, number: 12 }],
    });
    h.options.github.rest.actions.getWorkflowRunAttempt = async ({ run_id, attempt_number }) => {
      assert.deepEqual([run_id, attempt_number], [900, 1]);
      return { data: { ...h.run, run_attempt: 1 } };
    };
    const wait = { ...blockedCi(), id: 901, created_at: firstProof };
    const queued = { ...wait, id: 902, created_at: RECENT, status: "queued", conclusion: null };
    h.state.workflowRuns.push(wait, queued);
    const scan = async () => (await runStaleLifecycle(h.options)).decisions[0];
    assert.equal((await scan()).reason, "unknown-ci-authorization");
    wait.pull_requests = [{ number: 12 }];
    assert.equal((await scan()).action, "close");
    Object.assign(queued, { status: "completed", conclusion: "failure" });
    assert.equal((await scan()).reason, "unknown-ci-authorization");
    queued.pull_requests = [{ number: 12 }];
    assert.equal((await scan()).action, "close");
    Object.assign(queued, {
      status: "queued",
      conclusion: null,
      pull_requests: [],
      run_attempt: 2,
    });
    assert.equal((await scan()).reason, "unknown-ci-authorization");
    queued.run_attempt = 1;
    wait.pull_requests = [{ number: 10 }];
    assert.equal((await scan()).task, "authorize CI");
    h.state.workflowRuns.push({
      ...queued,
      id: 903,
      status: "completed",
      conclusion: "skipped",
      pull_requests: [{ number: 10 }],
    });
    assert.equal((await scan()).eligibleAt, "2026-10-21T10:00:00.000Z");
    wait.pull_requests = [];
    const replacement = h.state.workflowRuns.at(-1);
    const actions = h.options.github.rest.actions;
    const list = actions.listJobsForWorkflowRunAttempt;
    let jobs = [];
    actions.listJobsForWorkflowRunAttempt = async (params) =>
      params.run_id === replacement.id
        ? { data: { jobs, total_count: jobs.length } }
        : list(params);
    for (const conclusion of ["skipped", "cancelled"]) {
      replacement.conclusion = conclusion;
      assert.equal((await scan()).reason, "unknown-ci-authorization");
      h.state.workflowRuns.push({
        ...wait,
        id: 904,
        created_at: "2026-10-10T00:00:00Z",
        pull_requests: [{ number: 10 }],
      });
      assert.equal((await scan()).reason, "unknown-ci-authorization");
      h.state.workflowRuns.pop();
    }
    jobs = [
      {
        ...h.job,
        run_id: replacement.id,
        started_at: RECENT,
        steps: [{ ...h.job.steps[0], started_at: RECENT }],
      },
    ];
    replacement.conclusion = "failure";
    assert.equal((await scan()).eligibleAt, "2026-10-21T10:00:00.000Z");
    const next = {
      ...wait,
      id: 905,
      created_at: "2026-10-14T11:00:00Z",
      pull_requests: [{ number: 10 }],
    };
    h.state.workflowRuns.push(next, {
      ...next,
      id: 906,
      created_at: "2026-10-14T11:30:00Z",
      conclusion: "skipped",
    });
    assert.equal((await scan()).eligibleAt, "2026-10-21T11:30:00.000Z");
    assert.deepEqual(h.writes, []);
  });

  it("keeps an overdue review visible while a newer CI approval blocks it", async () => {
    const start = new Date(NOW - 10 * DAY).toISOString();
    const h = harness(handOff(snapshot(), READY, start));
    h.state.workflowRuns = [{ ...blockedCi(), created_at: new Date(NOW - DAY).toISOString() }];
    const result = await runStaleLifecycle(h.options);
    assert.equal(result.maintainerQueue.length, 1);
    assert.partialDeepStrictEqual(result.maintainerQueue[0], {
      task: "authorize CI",
      since: start,
      priority: "remind",
    });
    const review = h.state.comments.at(-1);
    const original = review.body;
    review.body = review.body.replace("state:ready", "state:needs-changes").replace(start, RECENT);
    review.updated_at = RECENT;
    assert.deepEqual((await runStaleLifecycle(h.options)).maintainerQueue, []);
    review.body = [
      "<details>",
      "<!-- clawsweeper-review-history v=1 total=1 -->",
      `- reviewed ${start} sha ${HEAD} :: passed. :: none`,
      "</details>",
      review.body,
    ].join("\n");
    assert.deepEqual((await runStaleLifecycle(h.options)).maintainerQueue, result.maintainerQueue);
    h.state.pr.labels = [];
    const end = statusEvent(READY, RECENT, "unlabeled");
    h.state.timeline.push(end);
    assert.deepEqual((await runStaleLifecycle(h.options)).maintainerQueue, result.maintainerQueue);
    h.state.timeline[0].actor = human;
    assert.deepEqual((await runStaleLifecycle(h.options)).maintainerQueue, []);
    h.state.timeline[0].actor = statusEvent(READY, start).actor;
    review.body = original;
    review.updated_at = start;
    const later = await runStaleLifecycle({ ...h.options, now: () => NOW + 4 * DAY });
    assert.equal(later.maintainerQueue[0]?.priority, "escalate");
    end.created_at = new Date(NOW - 2 * DAY).toISOString();
    assert.deepEqual((await runStaleLifecycle(h.options)).maintainerQueue, []);
    end.created_at = RECENT;
    h.state.comments.pop();
    assert.deepEqual((await runStaleLifecycle(h.options)).maintainerQueue, []);
  });

  it("keeps the proof label date when a later CI wait outlives the proof decision", async () => {
    const reviewed = "2026-10-01T10:00:00.000Z";
    const applied = "2026-10-01T10:01:00.000Z";
    const returned = "2026-10-08T10:00:00.000Z";
    const h = harness(handOff(snapshot(), DECISION, reviewed));
    h.state.timeline[0].created_at = applied;
    h.state.workflowRuns = [{ ...blockedCi(), created_at: "2026-10-06T00:00:00Z" }];
    const scan = async (at) =>
      (await runStaleLifecycle({ ...h.options, now: () => at })).maintainerQueue;
    const review = h.state.comments.at(-1);
    review.updated_at = returned;
    review.body = authorVerdict(returned, ` handback=${proofKind} handoff_reviewed_at=${reviewed}`);
    h.state.pr.labels = ["stale"];
    h.state.timeline.push(statusEvent(DECISION, returned, "unlabeled"));
    const due = Date.parse(applied) + 7 * DAY;
    assert.deepEqual(await scan(due - 1), []);
    const queue = await scan(due);
    assert.partialDeepStrictEqual(queue[0], {
      since: applied,
      task: "authorize CI",
      priority: "remind",
    });
    assert.deepEqual(await scan(due + DAY), queue);
    const typed = review.body;
    const cleanup = h.state.timeline.pop();
    h.state.pr.labels.push(DECISION);
    review.body = typed
      .replace("verdict:needs-changes", "verdict:needs-human")
      .replace("state:needs-changes", "state:blocked")
      .replace(
        `handoff_reviewed_at=${reviewed} -->`,
        `handoff_reviewed_at=${reviewed} hold=blocked findings=0 -->`,
      );
    assert.deepEqual(await scan(due + DAY), queue);
    review.body = review.body.replace(` handback=${proofKind} handoff_reviewed_at=${reviewed}`, "");
    assert.deepEqual(await scan(due + DAY), []);
    review.body = typed;
    h.state.pr.labels.pop();
    h.state.timeline.push(cleanup);
    h.state.timeline[0].actor = human;
    assert.deepEqual(await scan(due + DAY), []);
    h.state.timeline[0].created_at = firstProof;
    assert.equal((await scan(due + DAY))[0]?.since, reviewed);
    h.state.timeline[0] = statusEvent(DECISION, applied);
    h.state.timeline.unshift(statusEvent(DECISION, "2026-10-01T10:00:30Z", "unlabeled"));
    assert.deepEqual(await scan(due + DAY), []);
    h.state.timeline.shift();
    const confirmation = "2026-10-05T10:00:00.000Z";
    review.body = reviewHistory(reviewed) + review.body.replace(reviewed, confirmation);
    assert.deepEqual(await scan(due + DAY), queue);
    review.body = review.body.replace(
      "blocked before merge.",
      "needs real behavior proof before merge.",
    );
    assert.deepEqual(await scan(due + DAY), queue);
    review.body = review.body.replace(
      "needs real behavior proof before merge.",
      "needs changes before merge.",
    );
    assert.deepEqual(await scan(due + DAY), []);
    assert.deepEqual(h.writes, []);
  });

  it("starts a new CI reminder interval when a force push restores a SHA", async () => {
    const h = forkRun(RECENT);
    h.run.conclusion = "action_required";
    const recent = { ...blockedCi(), id: 901, created_at: RECENT };
    h.state.workflowRuns.push(recent);
    const scan = async (at) =>
      (await runStaleLifecycle({ ...h.options, now: () => at })).maintainerQueue;
    assert.equal((await scan(NOW))[0]?.priority, "escalate");
    h.state.timeline.push(
      {
        event: "head_ref_force_pushed",
        actor: bot,
        commit_id: "b".repeat(40),
        created_at: WARNING,
      },
      { event: "head_ref_force_pushed", actor: bot, commit_id: HEAD, created_at: firstProof },
    );
    assert.deepEqual(await scan(NOW), []);
    const start = Date.parse(RECENT);
    assert.partialDeepStrictEqual((await scan(start + 7 * DAY))[0], {
      since: new Date(start).toISOString(),
      priority: "remind",
      task: "authorize CI",
    });
    h.state.workflowRuns.pop();
    assert.deepEqual(await scan(start + 7 * DAY), []);
  });

  it("joins verified overlapping CI approvals without a review assignment", async () => {
    const h = forkRun(RECENT);
    h.run.created_at = new Date(NOW - 12 * DAY).toISOString();
    h.job.run_attempt = 2;
    const newer = { ...blockedCi(), id: 901, created_at: new Date(NOW - 3 * DAY).toISOString() };
    h.state.workflowRuns.push(newer);
    const actions = h.options.github.rest.actions;
    const list = actions.listJobsForWorkflowRunAttempt;
    actions.listJobsForWorkflowRunAttempt = async (params) =>
      params.attempt_number === 1 ? { data: { jobs: [], total_count: 0 } } : list(params);
    actions.getWorkflowRunAttempt = async ({ run_id, attempt_number }) => {
      assert.deepEqual([run_id, attempt_number], [h.run.id, 1]);
      return { data: { ...h.run, run_attempt: 1, conclusion: "action_required" } };
    };
    const scan = async () => (await runStaleLifecycle(h.options)).maintainerQueue;
    assert.partialDeepStrictEqual((await scan())[0], {
      task: "authorize CI",
      since: h.run.created_at,
    });
    h.job.started_at = new Date(NOW - 4 * DAY).toISOString();
    assert.deepEqual(await scan(), []);
  });

  it("keeps a continuous review reminder when an earlier CI approval ends first", async () => {
    const h = forkRun(RECENT);
    const start = new Date(NOW - 11 * DAY).toISOString();
    const review = new Date(NOW - DAY).toISOString();
    handOff(h.state, READY, review);
    h.run.created_at = start;
    h.run.conclusion = "action_required";
    const scan = async () => (await runStaleLifecycle(h.options)).maintainerQueue;
    assert.equal((await scan())[0]?.since, start);
    h.run.conclusion = "failure";
    h.job.run_attempt = 2;
    const actions = h.options.github.rest.actions;
    const list = actions.listJobsForWorkflowRunAttempt;
    actions.listJobsForWorkflowRunAttempt = async (params) =>
      params.attempt_number === 1 ? { data: { jobs: [], total_count: 0 } } : list(params);
    const first = { ...h.run, run_attempt: 1, conclusion: "action_required" };
    actions.getWorkflowRunAttempt = async ({ run_id, attempt_number }) => {
      assert.deepEqual([run_id, attempt_number], [900, 1]);
      return { data: first };
    };
    assert.partialDeepStrictEqual((await scan())[0], {
      task: "review",
      since: start,
      priority: "remind",
    });
    h.state.workflowRuns.push({ ...blockedCi(), id: 901, created_at: new Date(NOW).toISOString() });
    assert.partialDeepStrictEqual((await scan())[0], { task: "authorize CI", since: start });
    h.job.run_attempt = 1;
    h.run.run_attempt = 1;
    actions.listJobsForWorkflowRunAttempt = list;
    assert.equal((await scan())[0]?.since, start);
    h.state.workflowRuns.pop();
    assert.equal((await scan())[0]?.since, start);
    first.conclusion = "failure";
    assert.deepEqual(await scan(), []);
    first.conclusion = "cancelled";
    assert.deepEqual(await scan(), []);
    first.conclusion = "action_required";
    h.job.started_at = new Date(NOW - 2 * DAY).toISOString();
    assert.deepEqual(await scan(), []);
    first.conclusion = "failure";
    Object.assign(h.run, { created_at: RECENT, pull_requests: [{ number: 10 }] });
    h.job.started_at = RECENT;
    const earlier = { ...blockedCi(), id: 899, created_at: start, pull_requests: [{ number: 10 }] };
    h.state.workflowRuns.push(earlier);
    assert.partialDeepStrictEqual((await scan())[0], {
      task: "review",
      since: start,
      priority: "remind",
    });
    earlier.pull_requests = [];
    assert.equal((await scan())[0]?.since, start);
    const lookup = h.options.github.rest.pulls.list;
    h.options.github.rest.pulls.list = async () => ({
      data: [h.state.pr, { ...h.state.pr, number: 12 }],
    });
    assert.deepEqual(await scan(), []);
    h.options.github.rest.pulls.list = lookup;
    earlier.pull_requests = [{ number: 12 }];
    assert.deepEqual(await scan(), []);
    earlier.pull_requests = [{ number: 10 }];
    h.state.workflowRuns.push({
      ...earlier,
      id: 898,
      created_at: new Date(NOW - 2 * DAY).toISOString(),
      conclusion: "skipped",
    });
    assert.deepEqual(await scan(), []);
    const replacement = h.state.workflowRuns.at(-1);
    for (const conclusion of ["skipped", "cancelled", "failure"]) {
      replacement.conclusion = conclusion;
      replacement.created_at = new Date(NOW - 2 * DAY).toISOString();
      assert.deepEqual(await scan(), []);
      replacement.created_at = new Date(NOW - DAY / 2).toISOString();
      assert.equal((await scan())[0]?.since, start);
    }
    replacement.created_at = new Date(NOW - 2 * DAY).toISOString();
    const historicalJob = {
      ...h.job,
      run_id: replacement.id,
      started_at: new Date(NOW - DAY / 2).toISOString(),
    };
    actions.listJobsForWorkflowRunAttempt = async (params) =>
      params.run_id === replacement.id
        ? { data: { jobs: [historicalJob], total_count: 1 } }
        : list(params);
    assert.equal((await scan())[0]?.since, start);
    historicalJob.started_at = replacement.created_at;
    assert.deepEqual(await scan(), []);
    replacement.created_at = new Date(NOW - DAY / 2).toISOString();
    replacement.conclusion = "skipped";
    h.run.conclusion = "action_required";
    assert.partialDeepStrictEqual((await scan())[0], { since: start, task: "authorize CI" });
    h.state.pr.labels = ["stale"];
    h.state.timeline.push(statusEvent(READY, new Date(NOW).toISOString(), "unlabeled"));
    assert.partialDeepStrictEqual((await scan())[0], { since: start, task: "authorize CI" });
    h.state.workflowRuns.at(-1).created_at = new Date(NOW - 2 * DAY).toISOString();
    assert.deepEqual(await scan(), []);
  });

  it("bounds approval at a cancelled attempt before a later execution", async () => {
    const h = forkRun(RECENT);
    const start = new Date(NOW - 10 * DAY).toISOString();
    const cancelled = new Date(NOW - 2 * DAY).toISOString();
    const review = new Date(NOW - DAY).toISOString();
    Object.assign(h.run, { run_attempt: 3, created_at: start });
    h.job.run_attempt = 3;
    handOff(h.state, READY, review);
    const actions = h.options.github.rest.actions;
    const list = actions.listJobsForWorkflowRunAttempt;
    actions.listJobsForWorkflowRunAttempt = async (params) =>
      params.attempt_number < 3 ? { data: { jobs: [], total_count: 0 } } : list(params);
    actions.getWorkflowRunAttempt = async ({ attempt_number }) => ({
      data: {
        ...h.run,
        run_attempt: attempt_number,
        conclusion: attempt_number === 1 ? "action_required" : "cancelled",
        run_started_at: cancelled,
      },
    });
    const scan = async () => (await runStaleLifecycle(h.options)).maintainerQueue;
    assert.deepEqual(await scan(), []);
    const marker = h.state.comments.at(-1);
    const earlier = new Date(NOW - 3 * DAY).toISOString();
    marker.body = marker.body.replaceAll(review, earlier);
    marker.updated_at = earlier;
    h.state.timeline.at(-1).created_at = earlier;
    assert.equal((await scan())[0]?.since, start);
    h.state.pr.labels = ["stale"];
    h.state.timeline.push(statusEvent(READY, cancelled, "unlabeled"));
    const due = Date.parse(cancelled) + 7 * DAY;
    const decision = async (at) =>
      (await runStaleLifecycle({ ...h.options, now: () => at })).decisions[0];
    assert.equal((await decision(NOW)).eligibleAt, new Date(due).toISOString());
    h.state.comments.push(comment(2, noticeBody(h.state.pr), new Date(due).toISOString()));
    assert.equal((await decision(due + 7 * DAY - 1)).reason, "warning-grace");
    assert.equal((await decision(due + 7 * DAY)).action, "close");
    h.run.pull_requests = [{ number: 10 }];
    h.state.workflowRuns.push({ ...blockedCi(), id: 899, created_at: firstProof });
    h.options.github.rest.pulls.list = async () => ({
      data: [h.state.pr, { ...h.state.pr, number: 12 }],
    });
    const verifiedDue = Date.parse(RECENT) + 7 * DAY;
    assert.equal((await decision(due + 7 * DAY)).action, "warn");
    h.state.comments.pop();
    assert.equal((await decision(verifiedDue - 1)).eligibleAt, new Date(verifiedDue).toISOString());
    assert.equal((await decision(verifiedDue)).action, "warn");
    h.state.comments.push(comment(2, noticeBody(h.state.pr), new Date(verifiedDue).toISOString()));
    assert.equal((await decision(verifiedDue + 7 * DAY - 1)).reason, "warning-grace");
    assert.equal((await decision(verifiedDue + 7 * DAY)).action, "close");
    assert.deepEqual(h.writes, []);
  });

  it("finds the first executing attempt after approval and ignores later retries", async () => {
    const h = forkRun(RECENT);
    h.run.run_attempt = 1;
    h.run.conclusion = "action_required";
    const scan = async () => (await runStaleLifecycle(h.options)).decisions[0];
    assert.equal((await scan()).task, "authorize CI");
    assert.deepEqual(h.reads, []);
    const approval = { ...h.run };
    h.options.github.rest.actions.getWorkflowRunAttempt = async ({ run_id, attempt_number }) => {
      assert.deepEqual([run_id, attempt_number], [approval.id, 1]);
      return { data: approval };
    };
    const list = h.options.github.rest.actions.listJobsForWorkflowRunAttempt;
    h.options.github.rest.actions.listJobsForWorkflowRunAttempt = async (params) => {
      const response = await list(params);
      return params.attempt_number === 1 ? { data: { jobs: [], total_count: 0 } } : response;
    };
    Object.assign(h.run, { run_attempt: 2, conclusion: "failure" });
    Object.assign(h.job, { run_attempt: 2, conclusion: "failure" });
    assert.equal((await scan()).eligibleAt, "2026-10-21T10:00:00.000Z");
    Object.assign(h.run, { run_attempt: 3, updated_at: "2026-10-14T11:59:00Z" });
    assert.equal((await scan()).eligibleAt, "2026-10-21T10:00:00.000Z");
    assert.deepEqual(h.reads, [
      [900, 1],
      [900, 2],
      [900, 1],
      [900, 2],
    ]);
    assert.deepEqual(h.writes, []);
  });

  it("keeps a verified execution after a jobless failure and a terminal retry", async () => {
    const h = forkRun(RECENT);
    h.job.run_attempt = 2;
    const actions = h.options.github.rest.actions;
    const list = actions.listJobsForWorkflowRunAttempt;
    const empty = async () => ({ data: { jobs: [], total_count: 0 } });
    actions.listJobsForWorkflowRunAttempt = async (params) =>
      params.attempt_number === 2 ? list(params) : empty();
    actions.getWorkflowRunAttempt = async ({ run_id, attempt_number }) => {
      assert.equal(run_id, h.run.id);
      return { data: { ...h.run, run_attempt: attempt_number, conclusion: "failure" } };
    };
    const scan = async () => (await runStaleLifecycle(h.options)).decisions[0];
    assert.equal((await scan()).eligibleAt, "2026-10-21T10:00:00.000Z");
    h.run.run_attempt = 3;
    for (const conclusion of ["cancelled", "skipped"]) {
      h.run.conclusion = conclusion;
      assert.equal((await scan()).eligibleAt, "2026-10-21T10:00:00.000Z");
    }
    actions.listJobsForWorkflowRunAttempt = empty;
    assert.equal((await scan()).reason, "unknown-ci-authorization");
  });

  it("includes CI-only waits at one and two weeks without shortening maintainer inactivity", async () => {
    const h = forkRun(RECENT);
    const start = NOW - 7 * DAY;
    h.state.pr.created_at = new Date(start).toISOString();
    h.state.pr.labels = ["maintainer"];
    h.state.comments = [];
    Object.assign(h.run, { created_at: h.state.pr.created_at, conclusion: "action_required" });
    const scan = (at, targets) =>
      runStaleLifecycle({ ...h.options, targets, now: () => at, dryRun: false });
    for (const [at, priority] of [
      [NOW, "remind"],
      [NOW + 7 * DAY, "escalate"],
    ]) {
      const scheduled = await scan(at, []);
      assert.deepEqual(scheduled.maintainerQueue, (await scan(at, [10])).maintainerQueue);
      assert.equal(scheduled.maintainerQueue[0]?.priority, priority);
    }
    Object.assign(h.run, { conclusion: "skipped", run_attempt: 1 });
    assert.equal(
      (await scan(NOW, [])).decisions[0].eligibleAt,
      new Date(start + 30 * DAY).toISOString(),
    );
    assert.deepEqual(h.writes, []);
  });

  it("does not invalidate an expired warning when the same fork run is retried", async () => {
    const h = forkRun("2026-07-02T00:05:00Z");
    delete h.job.run_attempt;
    const scan = () => runStaleLifecycle({ ...h.options, dryRun: false });
    assert.equal((await scan()).closed, 1);
    assert.deepEqual(h.writes, ["close-comment", "close"]);
    assert.deepEqual(h.reads, [
      [900, 1],
      [900, 1],
      [900, 1],
    ]);
  });

  it("preserves a fork rerun when the first attempt lacks execution evidence", async () => {
    for (const change of [
      { run_id: 901 },
      { run_attempt: 2 },
      { head_sha: "b".repeat(40) },
      { steps: [] },
      { started_at: OLD },
    ]) {
      const h = forkRun("2026-07-02T00:05:00Z");
      Object.assign(h.job, change);
      const result = await runStaleLifecycle({ ...h.options, dryRun: false });
      assert.equal(result.decisions[0].reason, "unknown-ci-authorization");
      assert.deepEqual(h.writes, []);
    }
  });

  it("does not reuse old grace or move the release when skipped runs replace approval", async () => {
    const h = forkRun(null);
    h.run.conclusion = "action_required";
    const scan = async (at) =>
      (await runStaleLifecycle({ ...h.options, now: () => at })).decisions[0];
    assert.equal((await scan(NOW)).task, "authorize CI");
    const skip = { ...h.run, id: 901, run_attempt: 1, created_at: RECENT, conclusion: "skipped" };
    h.state.workflowRuns.unshift(skip);
    const deadline = Date.parse(RECENT) + 7 * DAY;
    assert.equal((await scan(NOW)).eligibleAt, new Date(deadline).toISOString());
    h.state.workflowRuns.push({ ...skip, id: 902, created_at: new Date(NOW).toISOString() });
    assert.equal((await scan(deadline - 1)).action, "unmark");
    assert.equal((await scan(deadline)).action, "warn");
    assert.deepEqual(h.reads, []);
    assert.deepEqual(h.writes, []);
  });

  it("carries an approval through empty fork failures to the first verified execution", async () => {
    const executed = "2026-10-12T00:00:00.000Z";
    const h = forkRun(executed);
    Object.assign(h.run, {
      run_attempt: 1,
      created_at: "2026-10-09T00:00:00Z",
      pull_requests: [{ number: 10 }],
    });
    const approval = { ...h.run, id: 897, created_at: firstProof, conclusion: "action_required" };
    const empty = { ...h.run, id: 898, created_at: "2026-10-05T00:00:00Z" };
    h.state.workflowRuns.push(approval, empty);
    handOff(h.state, READY, "2026-10-08T00:00:00Z");
    const actions = h.options.github.rest.actions;
    const list = actions.listJobsForWorkflowRunAttempt;
    let count = 0;
    actions.getWorkflowRunAttempt = async ({ run_id }) => ({
      data: h.state.workflowRuns.find((run) => run.id === run_id),
    });
    actions.listJobsForWorkflowRunAttempt = async (params) =>
      params.run_id === h.run.id ? list(params) : { data: { jobs: [], total_count: count } };
    const scan = async (at = NOW) => runStaleLifecycle({ ...h.options, now: () => at });
    const expected = { task: "review", since: firstProof, priority: "remind" };
    assert.partialDeepStrictEqual((await scan()).maintainerQueue[0], expected);
    h.state.workflowRuns.unshift({ ...empty, id: 899, created_at: "2026-10-06T00:00:00Z" });
    assert.partialDeepStrictEqual((await scan()).maintainerQueue[0], expected);
    h.run.conclusion = "action_required";
    assert.partialDeepStrictEqual((await scan()).maintainerQueue[0], {
      ...expected,
      task: "authorize CI",
    });
    h.run.conclusion = "failure";
    count = 1;
    assert.deepEqual((await scan()).maintainerQueue, []);
    count = 0;
    h.state.pr.labels = ["stale"];
    h.state.timeline.push(statusEvent(READY, "2026-10-10T00:00:00Z", "unlabeled"));
    const due = Date.parse(executed) + 7 * DAY;
    assert.equal((await scan(due - 1)).decisions[0].eligibleAt, new Date(due).toISOString());
    assert.equal((await scan(due)).decisions[0].action, "warn");
    assert.deepEqual(h.writes, []);
  });

  it("keeps the fork handback after a confirmed empty first-attempt failure, not a missing read", async () => {
    const h = forkRun(RECENT);
    Object.assign(h.run, { run_attempt: 1, pull_requests: [{ number: 10 }] });
    const earlier = { ...h.run, id: 899, created_at: OLD };
    h.state.workflowRuns.push(earlier);
    const actions = h.options.github.rest.actions;
    const list = actions.listJobsForWorkflowRunAttempt;
    let reportedJobs = 0;
    actions.listJobsForWorkflowRunAttempt = async (params) => {
      if (params.run_id !== earlier.id) {
        return list(params);
      }
      if (reportedJobs === null) {
        throw Object.assign(new Error("missing jobs"), { status: 404 });
      }
      return { data: { jobs: [], total_count: reportedJobs } };
    };
    const scan = async (at = NOW) =>
      (await runStaleLifecycle({ ...h.options, now: () => at })).decisions[0];
    const due = Date.parse(RECENT) + 7 * DAY;
    assert.equal((await scan()).eligibleAt, new Date(due).toISOString());
    assert.equal((await scan(due)).action, "warn");
    reportedJobs = 1;
    assert.equal((await scan(due)).reason, "unknown-ci-authorization");
    reportedJobs = null;
    assert.equal((await scan(due)).reason, "unknown-ci-authorization");
    earlier.pull_requests = [];
    h.options.github.rest.pulls.list = async () => ({
      data: [h.state.pr, { ...h.state.pr, number: 12 }],
    });
    assert.equal((await scan(due)).reason, "unknown-ci-authorization");
    reportedJobs = 0;
    assert.equal((await scan(due)).action, "warn");
    assert.deepEqual(h.writes, []);
  });

  it("uses the latest first execution when independent fork runs start out of order", async () => {
    const h = forkRun("2026-09-01T00:00:00Z");
    h.run.run_attempt = 1;
    const older = { ...h.run, id: 899, created_at: OLD };
    h.state.workflowRuns.push(older);
    h.state.comments.push(comment(2, noticeBody(h.state.pr), "2026-09-09T00:00:00Z"));
    const later = {
      ...h.job,
      run_id: older.id,
      started_at: RECENT,
      steps: [{ ...h.job.steps[0], started_at: RECENT }],
    };
    const actions = h.options.github.rest.actions;
    const list = actions.listJobsForWorkflowRunAttempt;
    actions.listJobsForWorkflowRunAttempt = async (params) =>
      params.run_id === older.id ? { data: { jobs: [later], total_count: 1 } } : list(params);
    const scan = async () => (await runStaleLifecycle(h.options)).decisions[0];
    assert.equal((await scan()).eligibleAt, "2026-10-21T10:00:00.000Z");
    const listPulls = h.options.github.rest.pulls.list;
    h.run.pull_requests = [{ number: 10 }];
    h.options.github.rest.pulls.list = async () => ({
      data: [h.state.pr, { ...h.state.pr, number: 12 }],
    });
    assert.equal((await scan()).reason, "unknown-ci-authorization");
    const jobList = actions.listJobsForWorkflowRunAttempt;
    const getAttempt = actions.getWorkflowRunAttempt;
    older.run_attempt = 3;
    later.run_attempt = 3;
    actions.listJobsForWorkflowRunAttempt = async (params) =>
      params.run_id === older.id && params.attempt_number < 3
        ? { data: { jobs: [], total_count: 0 } }
        : jobList(params);
    actions.getWorkflowRunAttempt = async ({ attempt_number }) => ({
      data: {
        ...older,
        run_attempt: attempt_number,
        run_started_at: WARNING,
        conclusion: attempt_number === 1 ? "action_required" : "cancelled",
      },
    });
    assert.equal((await scan()).reason, "unknown-ci-authorization");
    older.pull_requests = [{ number: 10 }];
    assert.equal((await scan()).action, "close");
    older.pull_requests = [];
    older.run_attempt = 1;
    later.run_attempt = 1;
    actions.listJobsForWorkflowRunAttempt = jobList;
    actions.getWorkflowRunAttempt = getAttempt;
    later.started_at = WARNING;
    later.steps[0].started_at = WARNING;
    assert.equal((await scan()).action, "close");
    later.steps = [];
    assert.equal((await scan()).reason, "unknown-ci-authorization");
    h.run.pull_requests = [];
    h.options.github.rest.pulls.list = listPulls;
    later.started_at = RECENT;
    assert.equal((await scan()).reason, "unknown-ci-authorization");
    actions.listJobsForWorkflowRunAttempt = async (params) => {
      if (params.run_id === older.id) {
        throw Object.assign(new Error("missing jobs"), { status: 404 });
      }
      return list(params);
    };
    assert.equal((await scan()).reason, "unknown-ci-authorization");
    older.pull_requests = [{ number: 11 }];
    assert.equal((await scan()).action, "close");
  });

  it("does not backdate a distinct fork run to an earlier approval release", async () => {
    const h = forkRun(RECENT);
    const previous = { ...blockedCi(), id: 898, pull_requests: [{ number: 10 }] };
    const skip = {
      ...previous,
      id: 899,
      created_at: "2026-09-01T00:00:00Z",
      conclusion: "skipped",
    };
    const next = h.run;
    Object.assign(next, { created_at: "2026-09-02T00:00:00Z", run_attempt: 1 });
    h.state.workflowRuns = [previous, skip];
    const scan = async () => (await runStaleLifecycle(h.options)).decisions[0];
    assert.equal((await scan()).action, "warn");
    h.state.comments.push(comment(2, noticeBody(h.state.pr), "2026-09-09T00:00:00Z"));
    h.state.workflowRuns.push(next);
    next.conclusion = "action_required";
    assert.equal((await scan()).task, "authorize CI");
    next.conclusion = "failure";
    assert.equal((await scan()).eligibleAt, "2026-10-21T10:00:00.000Z");
    next.run_attempt = 2;
    assert.equal((await scan()).eligibleAt, "2026-10-21T10:00:00.000Z");
    h.state.workflowRuns = [previous, next];
    h.job.run_attempt = 2;
    const actions = h.options.github.rest.actions;
    const list = actions.listJobsForWorkflowRunAttempt;
    actions.listJobsForWorkflowRunAttempt = async (params) =>
      params.attempt_number === 1 ? { data: { jobs: [], total_count: 0 } } : list(params);
    actions.getWorkflowRunAttempt = async ({ run_id, attempt_number }) => {
      assert.deepEqual([run_id, attempt_number], [next.id, 1]);
      return { data: { ...next, run_attempt: 1, conclusion: "cancelled" } };
    };
    assert.equal((await scan()).eligibleAt, "2026-10-21T10:00:00.000Z");
  });

  it("retains the failed fork execution deadline across later skips", async () => {
    const h = forkRun(RECENT);
    h.run.run_attempt = 1;
    h.run.conclusion = "action_required";
    const scan = async (at) =>
      (await runStaleLifecycle({ ...h.options, now: () => at })).decisions[0];
    assert.equal((await scan(NOW)).task, "authorize CI");
    h.run.conclusion = "failure";
    const deadline = Date.parse(RECENT) + 7 * DAY;
    assert.equal((await scan(NOW)).eligibleAt, new Date(deadline).toISOString());
    const skip = {
      ...h.run,
      id: 901,
      created_at: "2026-10-14T11:00:00Z",
      conclusion: "skipped",
      pull_requests: [{ number: 10 }],
    };
    h.state.workflowRuns.unshift(skip);
    assert.equal((await scan(NOW)).eligibleAt, new Date(deadline).toISOString());
    h.state.workflowRuns.push({ ...skip, id: 902, created_at: new Date(NOW).toISOString() });
    assert.equal((await scan(deadline - 1)).action, "unmark");
    assert.equal((await scan(deadline)).action, "warn");
    h.options.github.rest.pulls.list = async () => ({
      data: [h.state.pr, { ...h.state.pr, number: 12 }],
    });
    assert.equal((await scan(NOW)).reason, "unknown-ci-authorization");
    assert.deepEqual(h.writes, []);
  });

  it("dates execution from the job when only a cancelled step started", async () => {
    const h = forkRun(RECENT);
    Object.assign(h.run, { run_attempt: 1, conclusion: "cancelled" });
    h.job.conclusion = "cancelled";
    const step = h.job.steps[0];
    step.conclusion = "cancelled";
    const scan = async (at) =>
      (await runStaleLifecycle({ ...h.options, now: () => at })).decisions[0];
    assert.equal((await scan(NOW)).eligibleAt, "2026-10-21T10:00:00.000Z");
    assert.equal((await scan(Date.parse(RECENT) + 7 * DAY)).action, "warn");
    step.started_at = OLD;
    assert.equal((await scan(NOW)).reason, "unknown-ci-authorization");
    step.started_at = null;
    assert.equal((await scan(NOW)).action, "close");
  });

  it("ages a verified pre-execution cancellation without dropping an earlier approval release", async () => {
    const h = forkRun(null);
    Object.assign(h.run, { run_attempt: 1, conclusion: "cancelled", created_at: RECENT });
    const actions = h.options.github.rest.actions;
    const empty = async () => ({ data: { jobs: [], total_count: 0 } });
    actions.listJobsForWorkflowRunAttempt = empty;
    const scan = async (at) =>
      (await runStaleLifecycle({ ...h.options, now: () => at })).decisions[0];
    assert.equal((await scan(NOW)).action, "close");
    const pending = { ...blockedCi(), id: 899 };
    h.state.workflowRuns.push(pending);
    const due = Date.parse(RECENT) + 7 * DAY;
    assert.equal((await scan(NOW)).eligibleAt, new Date(due).toISOString());
    assert.equal((await scan(due)).action, "warn");
    h.state.workflowRuns.pop();
    Object.assign(h.run, {
      run_attempt: 2,
      created_at: pending.created_at,
      run_started_at: RECENT,
    });
    const first = { ...pending, id: h.run.id, run_attempt: 1 };
    const second = { ...h.run };
    actions.getWorkflowRunAttempt = async ({ run_id, attempt_number }) => {
      assert.equal(run_id, h.run.id);
      return { data: attempt_number === 1 ? first : second };
    };
    assert.equal((await scan(NOW)).eligibleAt, new Date(due).toISOString());
    h.run.conclusion = "skipped";
    assert.equal((await scan(NOW)).eligibleAt, new Date(due).toISOString());
    assert.equal((await scan(due)).action, "warn");
    first.conclusion = "skipped";
    assert.equal((await scan(NOW)).action, "close");
    first.conclusion = null;
    assert.equal((await scan(NOW)).reason, "unknown-ci-authorization");
    first.conclusion = "action_required";
    h.run.conclusion = "cancelled";
    Object.assign(h.run, { run_attempt: 3, run_started_at: "2026-10-15T00:00:00Z" });
    assert.equal((await scan(due)).action, "warn");
    h.state.comments.push(comment(2, noticeBody(h.state.pr), new Date(due).toISOString()));
    assert.equal((await scan(due + 7 * DAY - 1)).reason, "warning-grace");
    assert.equal((await scan(due + 7 * DAY)).action, "close");
    for (const field of ["run_started_at", "head_sha", "conclusion"]) {
      const saved = second[field];
      second[field] = null;
      assert.equal((await scan(NOW)).reason, "unknown-ci-authorization");
      second[field] = saved;
    }
    actions.listJobsForWorkflowRunAttempt = async () => {
      throw Object.assign(new Error("missing"), { status: 404 });
    };
    assert.equal((await scan(NOW)).reason, "unknown-ci-authorization");
    assert.deepEqual(h.writes, []);
  });

  it("leaves explicitly skipped fork CI on the normal stale path", async () => {
    const h = forkRun(null);
    h.state.pr.draft = true;
    Object.assign(h.run, { conclusion: "skipped", run_attempt: 1 });
    h.job.steps = [];
    const scan = async () => (await runStaleLifecycle(h.options)).decisions[0];
    assert.equal((await scan()).action, "close");
    h.state.comments = [];
    assert.equal((await scan()).action, "warn");
    assert.deepEqual(h.reads, []);
  });

  it("preserves missing attempt history without stopping the scan", async () => {
    const h = forkRun(OLD);
    h.options.github.rest.actions.listJobsForWorkflowRunAttempt = async () => {
      throw Object.assign(new Error("not found"), { status: 404 });
    };
    const next = harness(snapshot(11));
    const result = await runStaleLifecycle(batchHarness(h, next));
    assert.deepEqual(
      result.decisions.map(({ action }) => action),
      ["preserve", "close"],
    );
    assert.deepEqual(h.writes, []);
  });

  it("restarts inactivity when a fork run is authorized in place and fails", async () => {
    const h = forkRun(RECENT);
    Object.assign(h.run, { run_attempt: 1, conclusion: "action_required" });
    const scan = () => runStaleLifecycle({ ...h.options, targets: [], dryRun: false });
    assert.equal((await scan()).decisions[0].action, "preserve");
    assert.deepEqual(h.reads, []);
    Object.assign(h.run, { conclusion: "failure", updated_at: "2026-10-14T11:30:00Z" });
    assert.equal((await scan()).decisions[0].eligibleAt, "2026-10-21T10:00:00.000Z");
    assert.deepEqual(h.writes, ["unlabel"]);
  });

  for (const action of ["warn", "close"]) {
    it(`rechecks handoffs after posting a ${action} comment`, async () => {
      const h = harness(snapshot(), (state) => {
        state.workflowRuns = [blockedCi()];
      });
      if (action === "warn") {
        h.state.comments = [];
      }
      await assert.rejects(
        runStaleLifecycle({ ...h.options, dryRun: false }),
        /changed-.*maintainer/,
      );
      assert.deepEqual(h.writes, [action === "warn" ? "warning" : "close-comment"]);
    });
  }
});

describe("Barnacle unified lifecycle", () => {
  it("executes the pre-token tests with exactly the workflow sparse paths", async () => {
    if (process.env.BARNACLE_SPARSE_PROBE) {
      return;
    }
    const root = new URL("../../", import.meta.url);
    const workflow = await readFile(new URL(".github/workflows/stale.yml", root), "utf8");
    const paths = /sparse-checkout: \|\n((?: {12}[^\n]+\n)+)/
      .exec(workflow)?.[1]
      .trim()
      .split("\n")
      .map((path) => path.trim());
    assert.ok(paths?.length);
    const directory = await mkdtemp(join(tmpdir(), "barnacle-sparse-"));
    try {
      for (const path of paths) {
        const target = join(directory, path);
        await mkdir(join(target, ".."), { recursive: true });
        await cp(new URL(path, root), target, { recursive: true });
      }
      const testFiles = /run: node --test ([^\n]+)/.exec(workflow)?.[1].trim().split(/\s+/);
      assert.ok(testFiles?.length);
      const result = spawnSync(process.execPath, ["--test", ...testFiles], {
        cwd: directory,
        env: { ...process.env, BARNACLE_SPARSE_PROBE: "1" },
        encoding: "utf8",
        timeout: 30_000,
      });
      assert.equal(result.status, 0, `${result.error ?? ""}\n${result.stderr}\n${result.stdout}`);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("response snapshots omit commit/check permissions while retaining review history", async () => {
    const h = harness();
    const queries = [];
    const graphql = h.options.github.graphql;
    h.options.github.graphql = (query, variables) => {
      queries.push({ query, variables });
      return graphql(query, variables);
    };
    await snapshotOf(
      h.options.github,
      h.options.github,
      reader(h.options.github, h.options.github, h.options.context, 4500),
      10,
      "pull-request",
      false,
    );
    const meta = queries.find(({ query }) => query.includes("pullRequest(number:"));
    assert.match(meta.query, /reviews\(first:100/);
    assert.doesNotMatch(meta.query, /object\(oid:|statusCheckRollup|\$head/);
    assert.equal(Object.hasOwn(meta.variables, "head"), false);
    assert.ok(
      h.pages.every(({ endpoint }) => !["checks", "statuses", "workflow-runs"].includes(endpoint)),
    );
  });

  for (const bug of [false, true]) {
    it(`uses the server-created warning time despite client precision and posting delay, bug=${bug}`, async () => {
      const h = harness(issueSnapshot({ bug }));
      const createdAt = "2026-10-14T12:00:04Z";
      const create = h.options.github.rest.issues.createComment;
      h.options.github.rest.issues.createComment = async (params) => {
        await create(params);
        Object.assign(h.state.comments.at(-1), { created_at: createdAt, updated_at: createdAt });
        return { data: structuredClone(h.state.comments.at(-1)) };
      };
      await runStaleLifecycle({ ...h.options, now: () => NOW + 123, dryRun: false });
      const graceEnd = Date.parse(createdAt) + (bug ? 14 : 7) * 86_400_000;
      assert.match(
        h.state.comments[0].body,
        new RegExp(`${bug ? 14 : 7} days after this message was posted`),
      );
      assert.equal(evaluateItem(h.state, graceEnd - 1).reason, "warning-grace");
      assert.equal(evaluateItem(h.state, graceEnd).action, "close");
      await runStaleLifecycle({ ...h.options, now: () => graceEnd - 1, dryRun: false });
      assert.deepEqual(h.writes, ["warning", "label"]);
    });
  }

  for (const label of [
    "enhancement",
    "pinned",
    "clawsweeper:queueable-fix",
    "no-stale",
    "impact:security",
    "clawsweeper:needs-security-review",
  ]) {
    for (const kind of ["issue", "pull-request"]) {
      it(`preserves the literal ${kind} label contract: ${label}`, async () => {
        const seed = kind === "issue" ? issueSnapshot() : snapshot();
        seed.pr.labels = [{ name: label }];
        const h = harness(seed);
        const result = await runStaleLifecycle({ ...h.options, dryRun: false });
        if (kind === "pull-request" && label === "enhancement") {
          assert.equal(result.decisions[0].action, "close");
        } else {
          assert.equal(result.decisions[0].reason, "protected-label");
          assert.deepEqual(h.writes, []);
        }
      });
    }
  }

  for (const label of ["clawsweeper:source-repro", "clawsweeper:fix-shape-clear"]) {
    for (const [kind, inactiveDays, graceDays] of [
      ["issue", 7, 7],
      ["bug", 30, 14],
      ["pull-request", 7, 7],
    ]) {
      it(`${kind} review evidence ${label} retains inactivity and full notice grace`, async () => {
        const day = 86_400_000;
        const seed = kind === "pull-request" ? snapshot() : issueSnapshot({ bug: kind === "bug" });
        seed.pr.created_at = new Date(NOW - inactiveDays * day).toISOString();
        seed.pr.labels = [...(kind === "bug" ? [{ name: "bug" }] : []), { name: label }];
        seed.workflowRuns = seed.workflowRuns.map((run) => ({
          ...run,
          created_at: seed.pr.created_at,
        }));
        seed.comments = [];
        const h = harness(seed);
        let clock = NOW - 1;
        const create = h.options.github.rest.issues.createComment;
        h.options.github.rest.issues.createComment = async (params) => {
          await create(params);
          const receipt = h.state.comments.at(-1);
          receipt.created_at = receipt.updated_at = new Date(clock).toISOString();
          return { data: structuredClone(receipt) };
        };
        const run = () => runStaleLifecycle({ ...h.options, now: () => clock, dryRun: false });
        await run();
        assert.deepEqual(h.writes, []);
        clock = NOW;
        await run();
        const warning = structuredClone(h.state.comments[0]);
        assert.deepEqual(h.writes, ["warning", "label"]);
        clock = NOW + graceDays * day - 1;
        h.state.pr.updated_at = new Date(clock).toISOString();
        const reviewer = { id: 274271284, type: "Bot", login: "clawsweeper[bot]" };
        h.state.comments.push(
          comment(9000, "Automated review refreshed", h.state.pr.updated_at, reviewer),
        );
        h.state.timeline.push({
          event: "labeled",
          actor: reviewer,
          created_at: h.state.pr.updated_at,
        });
        const grace = await run();
        assert.equal(grace.decisions[0].reason, "warning-grace");
        assert.equal(grace.decisions[0].warning, warning.id);
        assert.deepEqual(h.state.comments[0], warning);
        assert.deepEqual(h.writes, ["warning", "label"]);
        clock++;
        const closed = await run();
        assert.equal(closed.closed, 1);
        assert.equal(h.state.pr.state, "closed");
        if (kind !== "pull-request") {
          assert.equal(h.state.pr.state_reason, "not_planned");
          assert.match(h.state.comments.at(-1).body, /not been confirmed fixed/);
        }
        assert.deepEqual(h.writes, ["warning", "label", "close-comment", "close"]);
      });
    }

    for (const kind of ["issue", "pull-request"]) {
      it(`includes ${kind} advisory-only ${label} in the normal scan`, async () => {
        const seed = kind === "issue" ? issueSnapshot() : snapshot();
        seed.pr.labels = [{ name: label }];
        seed.comments = [];
        const h = harness(seed);
        h.options.github.rest.issues.listForRepo = async () => ({ data: [h.state.pr] });
        const result = await runStaleLifecycle({ ...h.options, targets: [] });
        assert.equal(result.considered, 1);
        assert.equal(result.decisions[0].action, "warn");
        assert.deepEqual(h.writes, []);
      });

      for (const hold of ["none", "present", "arriving"]) {
        it(`${kind} reason response with ${label} respects a ${hold} explicit hold`, async () => {
          const seed = kind === "issue" ? issueSnapshot() : snapshot();
          seed.pr.title = "Fix a gateway delivery regression";
          seed.pr.body =
            "## What Problem This Solves\n\nA gateway reply was lost.\n\n## Evidence\n\nRegression coverage reproduces the lost reply.";
          seed.pr.labels = [{ name: label }, { name: "r: support" }];
          if (hold === "present") {
            seed.pr.labels.push({ name: "no-stale" });
          }
          seed.comments = [];
          const h = harness(seed);
          h.options.github.paginate = async () => [
            { filename: "src/gateway/delivery.ts", status: "modified" },
          ];
          let reads = 0;
          const list = h.options.github.rest.issues.listComments;
          h.options.github.rest.issues.listComments = async (params) => {
            const response = await list(params);
            if (++reads === 2 && hold === "arriving") {
              h.state.pr.labels.push({ name: "no-stale" });
            }
            return response;
          };
          await runBarnacleAutoResponse({
            github: h.options.github,
            context: {
              repo: h.options.context.repo,
              payload: {
                action: "labeled",
                label: { name: "r: support" },
                [kind === "issue" ? "issue" : "pull_request"]: seed.pr,
              },
            },
            expectedAppId: 2729701,
          });
          assert.deepEqual(h.writes, hold === "none" ? ["warning", "close"] : []);
          assert.equal(h.state.pr.state, hold === "none" ? "closed" : "open");
          if (hold === "arriving") {
            assert.equal(reads, 2);
          }
        });
      }
    }
  }

  for (const mutation of [
    "valid",
    "maintainer-valid",
    "routing-added-later",
    "routing-removed-later",
    "maintainer-early",
    "missing",
    "edited",
    "human-reply",
    "short-grace",
    "forged-app",
    "completed",
  ]) {
    it(`audits actual administrative bug closure receipts: ${mutation}`, async () => {
      const seed = issueSnapshot({ bug: true });
      if (mutation.startsWith("maintainer-")) {
        seed.pr.author_association = "OWNER";
      }
      seed.pr.state = "closed";
      seed.pr.state_reason = mutation === "completed" ? "completed" : "not_planned";
      seed.pr.closed_at = new Date(NOW).toISOString();
      const at =
        mutation === "maintainer-valid"
          ? "2026-07-31T00:00:00Z"
          : mutation === "maintainer-early"
            ? "2026-07-30T23:59:59Z"
            : mutation === "short-grace"
              ? new Date(NOW - 13 * 86_400_000).toISOString()
              : WARNING;
      seed.comments = [
        comment(1, noticeBody(seed.pr), at),
        comment(2, closeBody(seed.pr, 1, Date.parse(OLD)), RECENT),
      ];
      seed.timeline = [{ event: "closed", created_at: new Date(NOW).toISOString(), actor: bot }];
      if (mutation.startsWith("routing-")) {
        const added = mutation === "routing-added-later";
        for (const name of [WAITING, "clawsweeper:needs-product-decision"]) {
          if (added) {
            seed.pr.labels.push({ name });
          } else {
            seed.timeline.unshift(statusEvent(name, WARNING));
          }
          seed.timeline.push(
            statusEvent(name, new Date(NOW + 1000).toISOString(), added ? "labeled" : "unlabeled"),
          );
        }
      }
      if (mutation === "missing") {
        seed.comments.pop();
      }
      if (mutation === "edited") {
        seed.comments[0].updated_at = RECENT;
      }
      if (mutation === "human-reply") {
        seed.comments.push(comment(3, "still broken", RECENT, human));
      }
      if (mutation === "forged-app") {
        seed.comments[0].performed_via_github_app.id = 1;
      }
      const h = harness(seed);
      h.options.github.rest.issues.listForRepo = async () => ({ data: [h.state.pr] });
      const run = () => auditRecentBugClosures(h.options);
      if (["valid", "maintainer-valid", "routing-added-later"].includes(mutation)) {
        assert.deepEqual((await run()).violations, []);
      } else {
        await assert.rejects(run(), /Unauthenticated or premature/);
      }
      assert.deepEqual(h.writes, []);
    });
  }
  for (const label of ["invalid", "r: spam", "r: support"]) {
    for (const mutation of [
      "valid",
      ...(label === "r: support" ? ["legacy-support-valid", "legacy-support-forged-app"] : []),
      "missing",
      "forged-app",
      "edited",
      "edit-history",
      "cross-item",
      "unknown-rule",
      "wrong-reason",
      "wrong-close-actor",
      "future-receipt",
      "wrong-body",
      "human-receipt",
      "reopened",
      "missing-edit-history",
      "unknown-episode",
      "unstable",
    ]) {
      it(`audits the actual ${label} bug response closure: ${mutation}`, async () => {
        const seed = issueSnapshot({ bug: true });
        seed.pr.labels = [{ name: "bug" }, { name: label }];
        const h = harness(seed);
        await runBarnacleAutoResponse({
          github: h.options.github,
          context: {
            repo: h.options.context.repo,
            payload: { action: "labeled", label: { name: label }, issue: seed.pr },
          },
          expectedAppId: 2729701,
        });
        assert.equal(h.state.pr.state, "closed");
        assert.equal(h.state.comments.length, 1);
        assert.equal(h.state.pr.locked ?? false, label === "r: spam");
        const receipt = h.state.comments[0];
        if (mutation.startsWith("legacy-support-")) {
          receipt.body =
            "Please use [our support server](https://discord.gg/clawd) and ask in #help or #users-helping-users to resolve this, or follow the stuck FAQ at https://docs.openclaw.ai/help/faq-first-run#i-am-stuck-fastest-way-to-get-unstuck.\n\n" +
            "<!-- barnacle-response:v1 item=10 kind=issue head=none episode=initial rule=c889f01529d282b2a0193e96488bb308b182f0279d12720bdc45d2306010bdc7 -->\n";
        }
        if (mutation === "missing") {
          h.state.comments = [];
        }
        if (mutation === "forged-app" || mutation === "legacy-support-forged-app") {
          receipt.performed_via_github_app.id = 1;
        }
        if (mutation === "edited") {
          receipt.updated_at = RECENT;
        }
        if (mutation === "edit-history") {
          h.state.edits.push({
            nodeId: receipt.node_id,
            editedAt: receipt.created_at,
            editor: human,
          });
        }
        if (mutation === "cross-item") {
          receipt.body = receipt.body.replace("item=10 ", "item=999 ");
        }
        if (mutation === "unknown-rule") {
          receipt.body = receipt.body.replace(/rule=[a-f0-9]+/, `rule=${"0".repeat(64)}`);
        }
        if (mutation === "wrong-reason") {
          h.state.pr.state_reason = "completed";
        }
        if (mutation === "wrong-body") {
          receipt.body = `Unexpected preface\n${receipt.body}`;
        }
        if (mutation === "human-receipt") {
          receipt.user = human;
        }
        if (mutation === "reopened") {
          h.state.pr.state = "open";
        }
        if (mutation === "future-receipt") {
          receipt.created_at = receipt.updated_at = new Date(NOW + 1000).toISOString();
        }
        h.state.timeline = [
          { event: "closed", created_at: new Date(NOW).toISOString(), actor: bot },
        ];
        if (mutation === "wrong-close-actor") {
          h.state.timeline[0].actor = { id: 264559031, type: "Bot" };
        }
        if (mutation === "unknown-episode") {
          h.state.timeline.unshift({ event: "reopened", actor: human, created_at: RECENT });
        }
        if (mutation === "missing-edit-history") {
          const graphql = h.options.github.graphql;
          h.options.github.graphql = async (query, variables) =>
            variables.ids
              ? { rateLimit: { remaining: 5000, cost: 1 }, nodes: [null] }
              : graphql(query, variables);
        }
        if (mutation === "unstable") {
          const get = h.options.github.rest.issues.get;
          let reads = 0;
          h.options.github.rest.issues.get = async (...args) => {
            const result = await get(...args);
            if (++reads === 2) {
              result.data.title = "changed during observation";
            }
            return result;
          };
        }
        h.options.github.rest.issues.listForRepo = async () => ({ data: [h.state.pr] });
        const before = h.writes.slice();
        const run = () => auditRecentBugClosures(h.options);
        if (mutation === "valid" || mutation === "legacy-support-valid") {
          assert.deepEqual((await run()).violations, []);
        } else {
          await assert.rejects(run(), /Unauthenticated or premature/);
        }
        assert.deepEqual(h.writes, before);
      });
    }
  }
  it("binds response reuse and the bug audit to the same immutable reopen episode", async () => {
    const seed = issueSnapshot({ bug: true });
    seed.pr.labels = [{ name: "bug" }, { name: "invalid" }];
    const h = harness(seed);
    const options = {
      github: h.options.github,
      context: {
        repo: h.options.context.repo,
        payload: { action: "labeled", label: { name: "invalid" }, issue: seed.pr },
      },
      expectedAppId: 2729701,
    };
    await runBarnacleAutoResponse(options);
    const at = new Date(NOW).toISOString();
    h.state.timeline.push({ id: 500, event: "closed", actor: bot, created_at: at });
    h.state.timeline.push({ id: 501, event: "reopened", actor: human, created_at: at });
    h.state.pr.state = "open";
    const update = h.options.github.rest.issues.update;
    h.options.github.rest.issues.update = async () => {
      throw new Error("close unavailable");
    };
    await assert.rejects(runBarnacleAutoResponse(options), /close unavailable/);
    assert.equal(h.state.comments.length, 2);
    assert.match(h.state.comments[0].body, /episode=initial /);
    assert.match(h.state.comments[1].body, /episode=reopen-501 /);
    h.options.github.rest.issues.update = update;
    await runBarnacleAutoResponse(options);
    assert.equal(h.state.comments.length, 2);
    h.state.timeline.push({ id: 502, event: "closed", actor: bot, created_at: at });
    h.options.github.rest.issues.listForRepo = async () => ({ data: [h.state.pr] });
    assert.deepEqual((await auditRecentBugClosures(h.options)).violations, []);
    h.state.comments.pop();
    await assert.rejects(auditRecentBugClosures(h.options), /Unauthenticated or premature/);
  });
  it("withholds a response when the reopen episode has no immutable identity", async () => {
    const seed = issueSnapshot({ bug: true });
    seed.pr.labels = [{ name: "invalid" }];
    seed.timeline = [{ event: "reopened", created_at: RECENT, actor: human }];
    const h = harness(seed);
    await assert.rejects(
      runBarnacleAutoResponse({
        github: h.options.github,
        context: {
          repo: h.options.context.repo,
          payload: { action: "labeled", label: { name: "invalid" }, issue: seed.pr },
        },
        expectedAppId: 2729701,
      }),
      /Unknown Barnacle response episode/,
    );
    assert.deepEqual(h.writes, []);
  });
  for (const kind of ["issue", "pull-request"]) {
    for (const stage of ["preclose", "prelock"]) {
      for (const mutation of ["edit", "remove"]) {
        it(`withholds ${kind} ${stage} effects after response receipt ${mutation} during observation`, async () => {
          const seed = kind === "issue" ? issueSnapshot() : snapshot();
          seed.pr.labels = [{ name: "r: moltbook" }];
          const at = new Date(NOW).toISOString();
          seed.comments = [comment(1, "Maintainer response pending.", at, human)];
          const h = harness(seed);
          let armed = false;
          const method = stage === "preclose" ? "getComment" : "update";
          const original = h.options.github.rest.issues[method];
          h.options.github.rest.issues[method] = async (params) => {
            const result = await original(params);
            armed = true;
            return result;
          };
          const listComments = h.options.github.rest.issues.listComments;
          h.options.github.rest.issues.listComments = async (params) => {
            if (armed) {
              const receipt = h.state.comments.at(-1);
              if (mutation === "remove") {
                h.state.comments.pop();
              } else {
                h.state.edits.push({
                  nodeId: receipt.node_id,
                  editedAt: at,
                  editor: { id: human.id, __typename: "User" },
                });
              }
              armed = false;
              h.options.github.rest.issues.listComments = listComments;
            }
            return listComments(params);
          };
          await assert.rejects(
            runBarnacleAutoResponse({
              github: h.options.github,
              context: {
                repo: h.options.context.repo,
                payload: { action: "labeled", label: { name: "r: moltbook" }, issue: seed.pr },
              },
              expectedAppId: 2729701,
            }),
            /changed after notice|changed before lock/,
          );
          assert.deepEqual(h.writes, stage === "prelock" ? ["warning", "close"] : ["warning"]);
          assert.equal(h.state.pr.locked, undefined);
        });
      }
    }
    for (const stage of ["publication", "readback", "prelock"]) {
      it(`withholds ${kind} effects after a same-second reopen during response ${stage}`, async () => {
        const seed = kind === "issue" ? issueSnapshot() : snapshot();
        seed.pr.labels = [{ name: "r: moltbook" }];
        const at = new Date(NOW).toISOString();
        seed.comments = [comment(1, "Maintainer response pending.", at, human)];
        const h = harness(seed);
        const cycle = () => {
          h.state.timeline.push({ id: 500, event: "closed", actor: bot, created_at: at });
          h.state.timeline.push({ id: 501, event: "reopened", actor: human, created_at: at });
          if (stage === "prelock") {
            h.state.timeline.push({ id: 502, event: "closed", actor: bot, created_at: at });
          }
        };
        const method =
          stage === "publication"
            ? "createComment"
            : stage === "readback"
              ? "getComment"
              : "update";
        const original = h.options.github.rest.issues[method];
        h.options.github.rest.issues[method] = async (params) => {
          const result = await original(params);
          cycle();
          h.options.github.rest.issues[method] = original;
          return result;
        };
        await assert.rejects(
          runBarnacleAutoResponse({
            github: h.options.github,
            context: {
              repo: h.options.context.repo,
              payload: { action: "labeled", label: { name: "r: moltbook" }, issue: seed.pr },
            },
            expectedAppId: 2729701,
          }),
          /changed after notice|changed before lock/,
        );
        assert.deepEqual(h.writes, stage === "prelock" ? ["warning", "close"] : ["warning"]);
        assert.equal(h.state.pr.locked, undefined);
      });
    }
  }
  for (const kind of ["pull-request", "issue", "bug"]) {
    for (const assigned of [false, true]) {
      it(`${kind}, assigned=${assigned}: exact inactivity and full grace boundaries`, () => {
        const seed = kind === "pull-request" ? snapshot() : issueSnapshot({ bug: kind === "bug" });
        seed.pr.assignees = assigned ? [human] : [];
        seed.pr.labels = kind === "bug" ? [{ name: "bug" }] : [];
        seed.comments = [];
        seed.workflowRuns = seed.workflowRuns.map((run) => ({ ...run, created_at: OLD }));
        const policy = policyFor(seed.pr);
        assert.equal(policy.inactiveDays, kind === "bug" ? 30 : assigned ? 14 : 7);
        const eligible = Date.parse(OLD) + policy.inactiveDays * 86_400_000;
        assert.equal(evaluateItem(seed, eligible - 1).action, "preserve");
        assert.equal(evaluateItem(seed, eligible).action, "warn");
        const at = new Date(eligible).toISOString();
        seed.comments.push(comment(1, noticeBody(seed.pr), at));
        assert.equal(
          evaluateItem(seed, eligible + policy.graceDays * 86_400_000 - 1).reason,
          "warning-grace",
        );
        assert.equal(evaluateItem(seed, eligible + policy.graceDays * 86_400_000).action, "close");
      });
    }
  }

  for (const bug of [false, true]) {
    it(`legacy issue warning receives one fresh notice and full grace, bug=${bug}`, async () => {
      const seed = issueSnapshot({ bug });
      seed.comments = [comment(1, warningBody)];
      seed.pr.labels.push({ name: "stale" });
      const h = harness(seed);
      await runStaleLifecycle({ ...h.options, dryRun: false });
      await runStaleLifecycle({ ...h.options, dryRun: false });
      assert.deepEqual(h.writes, ["warning", "label"]);
      assert.equal(evaluateItem(h.state, NOW).reason, "warning-grace");
    });

    it(`issue human activity resets but bot churn does not, bug=${bug}`, async () => {
      const seed = issueSnapshot({ bug });
      seed.comments = [comment(1, noticeBody(seed.pr))];
      seed.comments.push(comment(2, "new review", RECENT));
      const h = harness(seed);
      const result = await runStaleLifecycle(h.options);
      assert.equal(result.decisions[0].action, "close");
      seed.comments.push(comment(3, "still reproduces", RECENT, human));
      assert.equal(evaluateItem(seed, NOW).action, "preserve");
      seed.pr.labels.push({ name: "stale" });
      assert.equal(evaluateItem(seed, NOW).action, "unmark");
    });

    it(`issue closure is administrative, verified and replay-safe, bug=${bug}`, async () => {
      const seed = issueSnapshot({ bug });
      seed.comments = [comment(1, noticeBody(seed.pr))];
      const h = harness(seed);
      const result = await runStaleLifecycle({ ...h.options, dryRun: false });
      assert.equal(result.closed, 1);
      assert.equal(h.state.pr.state_reason, "not_planned");
      assert.match(h.state.comments.at(-1).body, /not been confirmed fixed/);
      await runStaleLifecycle({ ...h.options, dryRun: false });
      assert.deepEqual(h.writes, ["close-comment", "close"]);
    });
  }

  for (const change of ["assignment", "bug", "body", "hold"]) {
    it(`changes after the notice invalidate issue closure: ${change}`, async () => {
      const seed = issueSnapshot();
      seed.comments = [comment(1, noticeBody(seed.pr))];
      const h = harness(seed, (state) => {
        if (change === "assignment") {
          state.pr.assignees = [human];
        }
        if (change === "bug") {
          state.pr.labels.push({ name: "bug" });
        }
        if (change === "hold") {
          state.pr.labels.push({ name: "no-stale" });
        }
        if (change === "body") {
          state.lastEditedAt = RECENT;
          state.edits.push({ nodeId: state.pr.node_id, editedAt: RECENT, editor: human });
        }
      });
      await assert.rejects(
        runStaleLifecycle({ ...h.options, dryRun: false }),
        /changed-before-close/,
      );
      assert.deepEqual(h.writes, ["close-comment"]);
    });
  }

  for (const edit of [false, true]) {
    it(`issue human activity on later history pages is complete, edit=${edit}`, async () => {
      const seed = issueSnapshot();
      seed.comments = Array.from({ length: 105 }, (_, id) => comment(id + 2, "bot review", OLD));
      seed.comments.push(comment(200, "still relevant", edit ? OLD : RECENT, human));
      if (edit) {
        seed.comments.at(-1).updated_at = RECENT;
        seed.edits.push({ nodeId: "comment-200", editedAt: RECENT, editor: human });
      }
      const h = harness(seed);
      const result = await runStaleLifecycle({ ...h.options, dryRun: false });
      assert.equal(result.closed, 0);
      assert.deepEqual(h.writes, []);
      assert.ok(h.pages.some((page) => page.endpoint === "comments" && page.page === 2));
    });
  }

  for (const label of [
    "bad-barnacle",
    "no-stale",
    "P0",
    "P1",
    BOUNDARY_LABEL,
    "security",
    "impact:security",
    "clawsweeper:needs-security-review",
  ]) {
    for (const kind of ["issue", "pull-request"]) {
      it(`fresh ${kind} ${label} suppresses every Barnacle effect despite stale payload`, async () => {
        const seed = kind === "issue" ? issueSnapshot() : snapshot();
        seed.pr.labels = [{ name: label }, { name: "trigger-response" }, { name: "invalid" }];
        const h = harness(seed);
        const context = {
          repo: h.options.context.repo,
          payload: {
            action: "labeled",
            label: { name: "invalid" },
            [kind === "issue" ? "issue" : "pull_request"]: {
              ...seed.pr,
              labels: [{ name: "invalid" }],
            },
          },
        };
        await runBarnacleAutoResponse({
          github: h.options.github,
          context,
          expectedAppId: 2729701,
        });
        assert.deepEqual(h.writes, []);
      });
    }
  }

  for (const kind of ["issue", "pull-request"]) {
    for (const surface of ["closure", "reply"]) {
      for (const change of [
        "none",
        "no-stale",
        "bad-barnacle",
        "reason-label",
        "body",
        "ownership",
        ...(kind === "pull-request" ? ["head"] : []),
      ]) {
        it(`${kind} ${surface} publication re-admits after page two: ${change}`, async () => {
          const seed = kind === "issue" ? issueSnapshot() : snapshot();
          seed.pr.title = "Fix a gateway delivery regression";
          seed.pr.body =
            "## What Problem This Solves\n\nA gateway reply was lost.\n\n## Evidence\n\nRegression coverage reproduces the lost reply.";
          seed.pr.labels = [{ name: "r: moltbook" }];
          seed.comments = Array.from({ length: 101 }, (_, id) =>
            comment(id + 1, "Automated review note", OLD),
          );
          const h = harness(seed);
          h.options.github.paginate = async () => [
            { filename: "src/gateway/delivery.ts", status: "modified" },
            { filename: "test/gateway-delivery.test.ts", status: "modified" },
          ];
          const permission = h.options.github.rest.repos.getCollaboratorPermissionLevel;
          h.options.github.rest.repos.getCollaboratorPermissionLevel = async (params) =>
            params.username === "new-owner"
              ? { data: { permission: "write", role_name: "write" } }
              : permission(params);
          let lookup = 0;
          let changed = false;
          const list = h.options.github.rest.issues.listComments;
          h.options.github.rest.issues.listComments = async (params) => {
            if (params.page === 1) {
              lookup++;
            }
            const result = await list(params);
            if (params.page === 2 && lookup === (surface === "reply" ? 1 : 2)) {
              changed = true;
              if (["no-stale", "bad-barnacle"].includes(change)) {
                h.state.pr.labels.push({ name: change });
              } else if (change === "reason-label") {
                h.state.pr.labels = [];
              } else if (change === "body") {
                h.state.pr.body += "\nNew human context.";
              } else if (change === "head") {
                h.state.pr.head.sha = "b".repeat(40);
              } else if (change === "ownership") {
                h.state.pr.assignees = [{ id: 456, login: "new-owner", type: "User" }];
              }
            }
            return result;
          };
          const payload = {
            action: "labeled",
            label: { name: "r: moltbook" },
            [kind === "issue" ? "issue" : "pull_request"]: seed.pr,
            ...(surface === "reply" ? { comment: { id: 500, body: "moltbook", user: human } } : {}),
          };
          const options = {
            github: h.options.github,
            context: { repo: h.options.context.repo, payload },
            expectedAppId: 2729701,
          };
          let failure;
          try {
            await runBarnacleAutoResponse(options);
          } catch (error) {
            failure = error;
          }
          assert.equal(changed, true);
          if (change === "none") {
            assert.equal(failure, undefined);
            assert.deepEqual(
              h.writes,
              surface === "reply" ? ["warning"] : ["warning", "close", "lock"],
            );
            await runBarnacleAutoResponse(options);
            assert.equal(h.state.comments.length, 102);
            assert.equal(h.writes.filter((write) => write === "warning").length, 1);
          } else {
            assert.deepEqual(h.writes, []);
            assert.equal(h.state.comments.length, 101);
            assert.equal(h.state.pr.state, "open");
            assert.equal(h.state.pr.locked, undefined);
            if (failure) {
              assert.match(failure.message, /changed during response admission/);
            }
          }
        });
      }
    }
  }

  for (const failure of ["accepted-comment", "readback", "hold"]) {
    it(`response ${failure} never closes unverified and reconciles a receipt`, async () => {
      const seed = issueSnapshot();
      seed.pr.labels = [{ name: "invalid" }];
      const h = harness(seed);
      const create = h.options.github.rest.issues.createComment;
      const read = h.options.github.rest.issues.getComment;
      if (failure === "accepted-comment") {
        h.options.github.rest.issues.createComment = async (params) => {
          await create(params);
          throw new Error("connection lost");
        };
      }
      if (failure === "readback") {
        h.options.github.rest.issues.getComment = async (params) => {
          const result = await read(params);
          result.data.body = "mismatch";
          return result;
        };
      }
      if (failure === "hold") {
        h.options.github.rest.issues.createComment = async (params) => {
          const result = await create(params);
          h.state.pr.labels.push({ name: "no-stale" });
          return result;
        };
      }
      const options = {
        github: h.options.github,
        context: {
          repo: h.options.context.repo,
          payload: { action: "labeled", label: { name: "invalid" }, issue: seed.pr },
        },
        expectedAppId: 2729701,
      };
      await assert.rejects(
        runBarnacleAutoResponse(options),
        /connection lost|readback mismatch|changed/,
      );
      assert.equal(h.state.pr.state, "open");
      if (failure !== "hold") {
        h.options.github.rest.issues.createComment = create;
        h.options.github.rest.issues.getComment = read;
        await runBarnacleAutoResponse(options);
        assert.equal(h.state.pr.state, "closed");
        assert.equal(h.state.comments.length, 1);
      }
    });
  }
});

describe("Barnacle PR inactivity", () => {
  for (const event of [
    "renamed",
    "reopened",
    "convert_to_draft",
    "ready_for_review",
    "review_requested",
    "review_dismissed",
    "assigned",
    "unassigned",
    "labeled",
    "unlabeled",
    "base_ref_changed",
  ]) {
    for (const actor of [human, bot]) {
      it(`attributes REST ${event} activity to ${actor.type}`, () => {
        const seed = snapshot();
        seed.timeline = [{ id: 901, event, actor, created_at: RECENT }];
        assert.equal(evaluateItem(seed, NOW).action, actor === human ? "unmark" : "close");
      });
    }
  }

  for (const [oldUser, oldApp, newUser, newApp] of [
    [257215752, 2729701, 264559031, 2971289],
    [264559031, 2971289, 257215752, 2729701],
  ]) {
    it(`reuses an authenticated close receipt across app failover ${oldApp} to ${newApp}`, async () => {
      const seed = snapshot();
      seed.comments.push({
        ...comment(99, closeMessage, RECENT),
        user: { id: oldUser, type: "Bot" },
        performed_via_github_app: { id: oldApp },
      });
      const h = harness(seed);
      h.options.github.rest.issues.get = async () => ({ data: { closed_by: { id: newUser } } });
      const result = await runStaleLifecycle({
        ...h.options,
        expectedAppId: newApp,
        dryRun: false,
      });
      assert.equal(result.closed, 1);
      assert.deepEqual(h.writes, ["close"]);
    });
  }

  it("rejects an unexpected app on a newly posted close receipt", async () => {
    const h = harness();
    await assert.rejects(
      runStaleLifecycle({ ...h.options, expectedAppId: 2971289, dryRun: false }),
      /Close comment readback mismatch/,
    );
    assert.deepEqual(h.writes, ["close-comment"]);
  });

  for (const user of [human, bot]) {
    it(`never reuses an unauthenticated ${user.type} close receipt`, () => {
      const seed = snapshot();
      seed.comments.push({
        ...comment(99, closeMessage, OLD, user),
        performed_via_github_app: { id: 1 },
      });
      assert.equal(evaluateItem(seed, NOW).closeComment, undefined);
    });
  }

  it("rejects human copies and mismatched app identities as warning authority", () => {
    for (const copied of [human, bot]) {
      const seed = snapshot();
      seed.workflowRuns = [];
      seed.comments = [comment(8, noticeBody(seed.pr), "2026-10-06T12:00:00Z", copied)];
      seed.comments[0].performed_via_github_app = copied === bot ? { id: 123 } : null;
      assert.equal(evaluateItem(seed, NOW).action, "preserve");
    }
    const seed = snapshot();
    seed.comments.push(comment(9, closeMessage, RECENT, human));
    assert.equal(evaluateItem(seed, NOW).action, "unmark");
  });

  for (const missing of ["repo", "branch"]) {
    it(`rejects a legacy witness missing source ${missing}`, () => {
      const seed = snapshot();
      seed.comments = [comment(1, warningBody)];
      if (missing === "repo") {
        delete seed.pr.head.repo.id;
        delete seed.workflowRuns[0].head_repository.id;
      } else {
        delete seed.pr.head.ref;
        delete seed.workflowRuns[0].head_branch;
      }
      assert.equal(evaluateItem(seed, NOW).reason, "unknown-head-timing");
    });
  }

  it("requires aggregate success for a product job but accepts a true gate independently", () => {
    const seed = snapshot();
    seed.runs = [
      { head_sha: HEAD, name: "build-artifacts", status: "completed", conclusion: "success" },
    ];
    assert.equal(evaluateItem(seed, NOW).action, "close");
    seed.checkRollup = "SUCCESS";
    assert.equal(evaluateItem(seed, NOW).reason, "executed-ci-proof");
    seed.checkRollup = "FAILURE";
    seed.runs.push({
      head_sha: HEAD,
      name: "openclaw/ci-gate",
      status: "completed",
      conclusion: "success",
    });
    assert.equal(evaluateItem(seed, NOW).reason, "executed-ci-proof");
    seed.checkRollup = "SUCCESS";
    seed.runs = [{ head_sha: HEAD, name: "metadata", status: "completed", conclusion: "success" }];
    assert.equal(evaluateItem(seed, NOW).action, "close");
  });

  it("routes all mutations to Barnacle and GraphQL/checks/statuses only to the checks reader", async () => {
    for (const action of ["close", "warn", "unmark"]) {
      const seed = snapshot();
      if (action === "warn") {
        seed.comments = [];
      }
      if (action === "unmark") {
        seed.comments.push(comment(999, "response", RECENT, human));
      }
      const h = harness(seed);
      const app = h.options.github;
      const writer = { rest: { issues: { ...app.rest.issues }, pulls: { ...app.rest.pulls } } };
      const checks = {
        rest: {
          checks: app.rest.checks,
          rateLimit: app.rest.rateLimit,
          repos: { listCommitStatusesForRef: app.rest.repos.listCommitStatusesForRef },
        },
        graphql: app.graphql,
      };
      const denied = async () => {
        throw new Error("wrong client");
      };
      for (const method of ["createComment", "addLabels", "removeLabel"]) {
        app.rest.issues[method] = denied;
      }
      app.rest.pulls.update = denied;
      app.rest.checks = { listForRef: denied };
      app.rest.repos.listCommitStatusesForRef = denied;
      app.graphql = denied;
      await runStaleLifecycle({
        ...h.options,
        checksGithub: checks,
        mutationGithub: writer,
        dryRun: false,
      });
      assert.deepEqual(
        h.writes,
        action === "close"
          ? ["close-comment", "close"]
          : action === "warn"
            ? ["warning", "label"]
            : ["unlabel"],
      );
    }
  });

  it("reserves terminal reads before effects at the shared 4500-request boundary", async () => {
    const h = harness();
    const states = new Map(
      Array.from({ length: 404 }, (_, index) => [index + 1, snapshot(index + 1).pr]),
    );
    let active;
    h.options.github.rest.pulls.get = async ({ pull_number }) => {
      active = pull_number;
      return { data: structuredClone(states.get(pull_number)) };
    };
    h.options.github.rest.pulls.update = async ({ pull_number }) => {
      h.writes.push("close");
      const pr = states.get(pull_number);
      pr.state = "closed";
      return { data: structuredClone(pr) };
    };
    h.options.github.rest.checks.listForRef = async () => ({
      data: {
        check_runs:
          active < 404
            ? [
                {
                  head_sha: HEAD,
                  name: "openclaw/ci-gate",
                  status: "completed",
                  conclusion: "success",
                },
              ]
            : [],
      },
    });
    h.options.github.rest.issues.listComments = async ({ issue_number, page }) => {
      const comments =
        issue_number === 1
          ? Array.from({ length: 700 }, (_, id) => comment(id + 1, warningBody))
          : h.state.comments.map((entry) => commentForItem(entry, 10, issue_number));
      return { data: structuredClone(comments.slice((page - 1) * 100, page * 100)) };
    };
    const result = await runStaleLifecycle({
      ...h.options,
      targets: [...states.keys()],
      dryRun: false,
    });
    assert.equal(result.exhausted, true);
    assert.equal(result.considered, 403);
    assert.equal(result.closed, 0);
    assert.equal(
      result.requests,
      4491,
      "reserve rejects effects before the final read would exceed 4500",
    );
    assert.deepEqual(h.writes, []);
    const retry = await runStaleLifecycle({ ...h.options, targets: [404], dryRun: false });
    assert.equal(retry.closed, 1);
    assert.deepEqual(h.writes, ["close-comment", "close"]);
  });

  it("reports a confirmed close when terminal verification fails instead of forgetting it", async () => {
    const h = harness();
    const logs = [];
    h.options.core.info = (line) => logs.push(line);
    h.options.github.rest.issues.get = async () => {
      throw new Error("read unavailable");
    };
    await assert.rejects(
      runStaleLifecycle({ ...h.options, dryRun: false }),
      /Unfinished PR mutation.*"closed":true/,
    );
    assert.ok(
      logs.some((line) => line.includes('"closed":1') && line.includes('"unfinished":true')),
    );
    assert.deepEqual(h.writes, ["close-comment", "close"]);
  });

  it("stops on actual token quota with no effects and no silent credential substitution", async () => {
    const h = harness();
    let calls = 0;
    h.options.github.rest.rateLimit.get = async () => ({
      data: {
        resources: {
          core: { remaining: ++calls === 1 ? 15000 : 12, reset: 1800000000 },
          graphql: { remaining: 1000, reset: 1800000000 },
        },
      },
    });
    const result = await runStaleLifecycle({ ...h.options, dryRun: false });
    assert.equal(result.exhausted, true);
    assert.equal(result.closed, 0);
    assert.deepEqual(h.writes, []);
    await assert.rejects(
      runStaleLifecycle({ ...h.options, mutationGithub: undefined, dryRun: false }),
      /Explicit app reader/,
    );
  });

  it("keeps the generic issue backfill inside the remaining shared cap", async () => {
    const h = harness();
    const result = await runStaleLifecycle({ ...h.options, dryRun: false, maxClosures: 2 });
    assert.equal(result.remainingClosures, 1);
    const yaml = await readFile(
      new URL("../../.github/workflows/stale.yml", import.meta.url),
      "utf8",
    );
    assert.match(yaml, /runStaleLifecycle/);
    assert.doesNotMatch(yaml, /actions\/stale|backfill-stale-closures:/);
    const zero = await runStaleLifecycle({ ...h.options, maxClosures: 0 });
    assert.equal(zero.remainingClosures, 0);
  });
  it("closes an expired lost-label warning despite later bot comment and rating churn", async () => {
    const seed = snapshot();
    assert.ok(
      Date.parse(seed.pr.updated_at) > NOW - 7 * 86_400_000,
      "old raw updated_at close gate rejects this fixture",
    );
    seed.pr.labels = [];
    seed.comments.push(
      comment(2, "review refreshed", RECENT, { id: 274271284, type: "Bot", login: "reviewer" }),
    );
    const h = harness(seed);
    const dry = await runStaleLifecycle(h.options);
    assert.partialDeepStrictEqual(dry.decisions[0], {
      action: "close",
      reason: "expired-warning",
      witness: "warning-head",
    });
    assert.deepEqual(h.writes, []);
    const live = await runStaleLifecycle({ ...h.options, dryRun: false });
    assert.equal(live.closed, 1);
    assert.deepEqual(h.writes, ["close-comment", "close"]);
    assert.equal(
      h.state.comments.at(-1)?.body,
      "Closing due to inactivity.\nIf you believe this PR should be revived, post in #clawtributors on Discord to talk to a maintainer.\nThat channel is the escape hatch for high-quality PRs that get auto-closed.\n",
    );
  });

  for (const kind of [
    "comment",
    "comment-edit",
    "review",
    "inline-edit",
    "body-edit",
    "force-push",
  ]) {
    it(`returns recent ${kind} activity to the seven-day inactivity gate`, () => {
      const seed = snapshot();
      if (kind.startsWith("comment")) {
        seed.comments.push(comment(2, "response", kind === "comment" ? RECENT : OLD, human));
      }
      if (kind === "review") {
        seed.reviews.push({
          id: 3,
          author: { __typename: "User" },
          submittedAt: RECENT,
        });
      }
      if (kind === "inline-edit") {
        seed.reviewComments.push({ ...comment(4, "inline", OLD, human), updated_at: RECENT });
      }
      if (["comment-edit", "inline-edit", "body-edit"].includes(kind)) {
        seed.edits.push({ editedAt: RECENT, editor: human });
      }
      if (kind === "force-push") {
        seed.timeline.push({
          event: "head_ref_force_pushed",
          created_at: RECENT,
          actor: { ...human, type: "Bot" },
        });
      }
      assert.partialDeepStrictEqual(evaluateItem(seed, NOW), {
        action: "unmark",
        reason: "human-or-head-activity",
        eligibleAt: "2026-10-21T10:00:00.000Z",
      });
    });
  }

  for (const hasWarning of [false, true]) {
    it(`waits seven idle days after an ordinary push, prior warning=${hasWarning}`, () => {
      const seed = snapshot();
      seed.comments = hasWarning
        ? [comment(1, `${warningBody}\n\n<!-- barnacle-stale-pr:v1 head=${"b".repeat(40)} -->`)]
        : [];
      seed.workflowRuns[0].created_at = RECENT;
      assert.partialDeepStrictEqual(evaluateItem(seed, NOW), {
        action: "unmark",
        eligibleAt: "2026-10-21T10:00:00.000Z",
      });
      assert.equal(evaluateItem(seed, Date.parse("2026-10-28T10:00:00Z")).action, "warn");
    });
  }

  it("does not accept unrelated SHA existence or embedded historical review dates", () => {
    const seed = snapshot();
    seed.workflowRuns[0].head_repository.id = 99;
    seed.comments = [comment(1, warningBody)];
    assert.partialDeepStrictEqual(evaluateItem(seed, NOW), {
      action: "preserve",
      reason: "unknown-head-timing",
    });
    seed.comments = [];
    assert.partialDeepStrictEqual(evaluateItem(seed, NOW), {
      action: "preserve",
      reason: "unknown-head-timing",
    });
  });

  for (const boundary of [false, true]) {
    it(`warns and closes an inactive PR after full grace ${boundary ? "with" : "without"} the security-boundary label`, async () => {
      const seed = snapshot();
      seed.comments = [];
      seed.pr.labels = boundary ? [{ name: BOUNDARY_LABEL }] : [];
      const h = harness(seed);
      const scan = (at) =>
        runStaleLifecycle({ ...h.options, targets: [], now: () => at, dryRun: false });

      await scan(NOW);
      assert.deepEqual(h.writes, ["warning", "label"]);
      assert.ok(
        h.state.comments[0].body.includes(
          `<!-- barnacle-stale:v2 item=10 kind=pull-request lane=unassigned head=${HEAD} -->`,
        ),
      );
      const graceEnd = NOW + 7 * 86_400_000;
      const grace = await scan(graceEnd - 1);
      assert.equal(grace.decisions[0].reason, "warning-grace");
      assert.deepEqual(h.writes, ["warning", "label"]);
      assert.equal((await scan(graceEnd)).closed, 1);
      assert.deepEqual(h.writes, ["warning", "label", "close-comment", "close"]);
    });
  }

  it("preserves an issue with the security-boundary merge-risk label", async () => {
    const seed = issueSnapshot();
    seed.pr.labels = [{ name: BOUNDARY_LABEL }];
    const h = harness(seed);
    const result = await runStaleLifecycle({ ...h.options, dryRun: false });
    assert.equal(result.decisions[0].reason, "protected-label");
    assert.deepEqual(h.writes, []);
  });

  it("retains a saturated PR's warning, continues the scan, and does not warn twice", async () => {
    const seed = snapshot();
    seed.comments = [];
    seed.pr.labels = Array.from({ length: 100 }, (_, i) => ({ name: `label-${i}` }));
    const h = harness(seed);
    const logs = [];
    h.options.github.rest.issues.addLabels = async () => {
      h.writes.push("label");
      throw Object.assign(new Error("Validation Failed. Issues cannot have more than 100 labels"), {
        status: 422,
      });
    };
    const options = {
      ...h.options,
      targets: [10, 11],
      dryRun: false,
      core: { info: (line) => logs.push(line), warning() {} },
    };
    const first = await runStaleLifecycle(options);
    assert.equal(first.considered, 2);
    assert.equal(first.unfinished, false);
    assert.partialDeepStrictEqual(first.decisions[0], {
      number: 10,
      action: "warn",
      reason: "label-capacity",
      commentId: 200,
    });
    assert.ok(logs.some((line) => line.includes('"reason":"label-capacity"')));
    assert.equal(h.state.comments.length, 1);
    assert.deepEqual(h.state.pr.labels, seed.pr.labels);
    await runStaleLifecycle(options);
    assert.deepEqual(h.writes, ["warning", "label"]);
  });

  it("still fails for other label validation errors", async () => {
    const seed = snapshot();
    seed.comments = [];
    const h = harness(seed);
    h.options.github.rest.issues.addLabels = async () => {
      throw Object.assign(new Error("Validation Failed: invalid label"), { status: 422 });
    };
    await assert.rejects(
      runStaleLifecycle({ ...h.options, dryRun: false }),
      /Unfinished PR mutation.*invalid label/,
    );
  });

  for (const witness of ["review", "workflow-run"]) {
    it(`retains an eight-day bound warning despite a recent bot ${witness}`, () => {
      const seed = snapshot();
      seed.comments = [comment(1, noticeBody(seed.pr), "2026-10-06T12:00:00Z")];
      seed.workflowRuns = [];
      if (witness === "review") {
        seed.reviews.push({ id: 3, author: bot, commit_id: HEAD, submittedAt: RECENT });
      } else {
        seed.workflowRuns = [{ ...snapshot().workflowRuns[0], created_at: RECENT }];
      }
      assert.partialDeepStrictEqual(evaluateItem(seed, NOW), {
        action: "close",
        reason: "expired-warning",
        witness: "warning-head",
      });
      seed.timeline.push({ event: "head_ref_force_pushed", actor: bot, created_at: RECENT });
      assert.equal(evaluateItem(seed, NOW).action, "unmark");
      seed.timeline = [];
      seed.comments.push(comment(2, "working on it", RECENT, human));
      assert.equal(evaluateItem(seed, NOW).action, "unmark");
    });
  }

  it("does not use an edited warning as a head witness", () => {
    const seed = snapshot();
    seed.comments[0].body = noticeBody(seed.pr);
    seed.comments[0].updated_at = RECENT;
    seed.workflowRuns = [];
    assert.partialDeepStrictEqual(evaluateItem(seed, NOW), {
      action: "preserve",
      reason: "unknown-head-timing",
    });
  });

  it("closes at seven days plus one millisecond with only a bound warning and new bot review", () => {
    const seed = snapshot();
    seed.comments = [
      comment(1, noticeBody(seed.pr), new Date(NOW - 7 * 86_400_000 - 1).toISOString()),
    ];
    seed.workflowRuns = [];
    seed.reviews = [{ id: 3, author: bot, commit_id: HEAD, submittedAt: RECENT }];
    assert.equal(evaluateItem(seed, NOW).action, "close");
  });

  for (const kind of ["reply", "force-push"]) {
    it(`counts a real ${kind} in the warning's timestamp second`, () => {
      const seed = snapshot();
      const at = "2026-10-10T12:00:00Z";
      seed.comments = [comment(1, noticeBody(seed.pr), at)];
      seed.workflowRuns = [];
      if (kind === "reply") {
        seed.comments.push(comment(2, "responding", at, human));
      } else {
        seed.timeline.push({ event: "head_ref_force_pushed", created_at: at, actor: bot });
      }
      assert.partialDeepStrictEqual(evaluateItem(seed, NOW), {
        action: "unmark",
        reason: "human-or-head-activity",
        eligibleAt: "2026-10-17T12:00:00.000Z",
      });
    });
  }

  for (const editor of [bot, human]) {
    it(`rejects a bound warning edited by ${editor.type} within its creation second`, async () => {
      const seed = snapshot();
      seed.workflowRuns = [];
      seed.comments[0].body = noticeBody(seed.pr);
      seed.edits.push({ nodeId: "comment-1", commentId: 1, editedAt: WARNING, editor });
      const h = harness(seed);
      const result = await runStaleLifecycle(h.options);
      assert.partialDeepStrictEqual(result.decisions[0], {
        action: "preserve",
        reason: "unknown-head-timing",
      });
    });
  }

  for (const surface of ["body", "comment", "review", "inline"]) {
    for (const humanEdit of [false, true]) {
      it(`attributes ${surface} edits to actual editors, human edit=${humanEdit}`, async () => {
        const seed = snapshot();
        let nodeId;
        if (surface === "body") {
          nodeId = seed.pr.node_id;
          seed.lastEditedAt = RECENT;
        } else if (surface === "review") {
          nodeId = "review-3";
          seed.reviews.push({
            id: 3,
            node_id: nodeId,
            author: humanEdit ? bot : human,
            submittedAt: OLD,
            lastEditedAt: RECENT,
            commit: { oid: HEAD },
          });
        } else {
          const content = {
            ...comment(3, "old content", OLD, humanEdit ? bot : human),
            updated_at: RECENT,
          };
          nodeId = content.node_id;
          (surface === "comment" ? seed.comments : seed.reviewComments).push(content);
        }
        if (humanEdit) {
          seed.edits.push({ nodeId, editedAt: "2026-10-13T10:00:00Z", editor: human });
        }
        seed.edits.push({ nodeId, editedAt: RECENT, editor: bot });
        const h = harness(seed);
        const result = await runStaleLifecycle(h.options);
        assert.equal(result.decisions[0].action, humanEdit ? "unmark" : "close");
        assert.equal(
          h.pages.filter((page) => page.endpoint === "edits" && page.id === nodeId).length,
          1,
        );
        assert.deepEqual(h.writes, []);
      });
    }
  }

  it("paginates all edits and retains a human edit behind newer bot edits", async () => {
    const seed = snapshot();
    seed.comments.push({ ...comment(3, "review", OLD), updated_at: RECENT });
    seed.edits = [
      { nodeId: "comment-3", editedAt: "2026-10-13T10:00:00Z", editor: human },
      ...Array.from({ length: 100 }, () => ({
        nodeId: "comment-3",
        editedAt: RECENT,
        editor: bot,
      })),
    ];
    const h = harness(seed);
    const result = await runStaleLifecycle(h.options);
    assert.equal(result.decisions[0].action, "unmark");
    assert.ok(h.pages.some((page) => page.endpoint === "edits" && page.start === 100));
  });

  for (const missing of ["editor", "node", "page", "latest", "duplicate"]) {
    it(`preserves missing ${missing} edit evidence`, async () => {
      const seed = snapshot();
      seed.lastEditedAt = RECENT;
      seed.edits.push({ nodeId: seed.pr.node_id, editedAt: RECENT, editor: bot });
      const h = harness(seed);
      const graphql = h.options.github.graphql;
      h.options.github.graphql = async (query, variables) => {
        const result = await graphql(query, variables);
        if (result.nodes) {
          if (missing === "node") {
            result.nodes[0] = null;
          }
          if (missing === "editor") {
            result.nodes[0].userContentEdits.nodes[0].editor = null;
          }
          if (missing === "page") {
            result.nodes[0].userContentEdits.pageInfo.endCursor = null;
          }
          if (missing === "page") {
            result.nodes[0].userContentEdits.pageInfo.hasNextPage = true;
          }
          if (missing === "latest") {
            result.nodes[0].lastEditedAt = "2026-10-14T11:00:00Z";
          }
          if (missing === "duplicate") {
            result.nodes[0].userContentEdits.nodes.push(result.nodes[0].userContentEdits.nodes[0]);
            result.nodes[0].userContentEdits.totalCount++;
          }
        }
        return result;
      };
      const result = await runStaleLifecycle({ ...h.options, dryRun: false });
      assert.equal(result.decisions[0].action, "preserve");
      assert.match(result.decisions[0].reason, /edit/);
      assert.equal(result.unfinished, false);
      assert.deepEqual(h.writes, []);
    });
  }

  it("assigned PRs use fourteen days of human inactivity, not creation age", () => {
    const seed = snapshot();
    seed.comments = [comment(2, "still working", RECENT, human)];
    seed.pr.assignees = [human];
    assert.equal(evaluateItem(seed, NOW).action, "unmark");
    seed.pr.labels = [];
    seed.comments = [];
    assert.equal(evaluateItem(seed, NOW).action, "warn");
    seed.ownershipProtection = "maintainer-ownership";
    assert.equal(evaluateItem(seed, NOW).action, "warn");
    seed.ownershipProtection = "unknown-ownership";
    assert.equal(evaluateItem(seed, NOW).action, "preserve");
  });

  for (const signal of ["author", "label", "assignee"]) {
    for (const kind of ["issue", "pull-request", "bug"]) {
      it(`maintainer ${signal} ${kind}: warns at 30 days and waits for full grace`, async () => {
        const seed = kind === "pull-request" ? snapshot() : issueSnapshot({ bug: kind === "bug" });
        seed.pr.labels = kind === "bug" ? [{ name: "bug" }] : [];
        const day = 86_400_000;
        const start = NOW - 30 * day;
        seed.pr.created_at = new Date(start).toISOString();
        for (const run of seed.workflowRuns) {
          run.created_at = seed.pr.created_at;
        }
        if (signal === "assignee") {
          seed.pr.assignees = [{ id: 456, login: "maintainer", type: "User" }];
        }
        seed.comments = [comment(1, noticeBody(seed.pr), new Date(start + 15 * day).toISOString())];
        if (signal === "author") {
          seed.pr.author_association = "MEMBER";
        }
        if (signal === "label") {
          seed.pr.labels.push({ name: "maintainer" });
        }
        const h = harness(seed);
        h.options.github.rest.repos.getCollaboratorPermissionLevel = async ({ username }) => ({
          data: { permission: username === "maintainer" ? "write" : "read" },
        });
        const run = (at) => runStaleLifecycle({ ...h.options, dryRun: false, now: () => at });
        await run(NOW - 1);
        assert.deepEqual(h.writes, []);
        await run(NOW);
        assert.deepEqual(h.writes, ["warning", "label"]);
        assert.match(h.state.comments.at(-1).body, /30 days/);
        assert.match(h.state.comments.at(-1).body, /14 days after this message/);
        const closeAt = NOW + 14 * day;
        await run(closeAt - 1);
        assert.deepEqual(h.writes, ["warning", "label"]);
        await run(closeAt);
        assert.deepEqual(h.writes, ["warning", "label", "close-comment", "close"]);
      });
    }
  }

  it("preserves unresolved assignees after a maintainer match", async () => {
    const seed = snapshot();
    seed.pr.assignees = [{ id: 456, login: "unknown", type: "User" }];
    const h = harness(seed);
    h.options.github.rest.repos.getCollaboratorPermissionLevel = async ({ username }) => {
      if (username === "unknown") {
        throw Object.assign(new Error("missing"), { status: 404 });
      }
      return { data: { permission: "write" } };
    };
    const result = await runStaleLifecycle({ ...h.options, dryRun: false });
    assert.equal(result.decisions[0].reason, "unknown-ownership");
    assert.deepEqual(h.writes, []);
  });

  it("keeps maintainer exemptions for non-stale responses", () => {
    const { pr } = snapshot();
    pr.author_association = "OWNER";
    assert.equal(cheapProtection(pr), "maintainer-author");
    pr.labels.push({ name: "maintainer" });
    assert.equal(cheapProtection(pr), "protected-label");
  });

  for (const name of [
    "security",
    "P1",
    "P0",
    "no-stale",
    "bad-barnacle",
    "status: 👀 ready for maintainer look",
  ]) {
    it(`preserves ${name}`, () => {
      const seed = snapshot();
      seed.pr.labels.push({ name });
      assert.partialDeepStrictEqual(evaluateItem(seed, NOW), {
        action: "preserve",
        reason: "protected-label",
      });
    });
  }

  it("finds an older exact-head required gate on the second latest-check page", async () => {
    const seed = snapshot();
    seed.runs = Array.from({ length: 100 }, (_, id) => ({
      id,
      head_sha: HEAD,
      name: "metadata",
      status: "completed",
      conclusion: "failure",
    }));
    seed.runs.push({
      head_sha: HEAD,
      name: "openclaw/ci-gate",
      status: "completed",
      conclusion: "success",
    });
    const h = harness(seed);
    const result = await runStaleLifecycle({ ...h.options, dryRun: false });
    assert.equal(result.decisions[0].reason, "executed-ci-proof");
    assert.deepEqual(h.writes, []);
    assert.ok(h.pages.some((item) => isDeepStrictEqual(item, { endpoint: "checks", page: 2 })));
  });

  it("does not mistake successful metadata or skipped product jobs for proof", () => {
    const seed = snapshot();
    seed.runs = [
      { head_sha: HEAD, name: "plan", status: "completed", conclusion: "success" },
      { head_sha: HEAD, name: "tests", status: "completed", conclusion: "skipped" },
    ];
    assert.equal(evaluateItem(seed, NOW).action, "close");
  });

  for (const name of [
    "CI gate",
    "ci-gate",
    "checks-node-core",
    "check",
    "build-smoke",
    "build-artifacts",
  ]) {
    it(`preserves executed historical ${name} proof`, () => {
      const seed = snapshot();
      seed.checkRollup = "SUCCESS";
      seed.runs = [{ head_sha: HEAD, name, status: "completed", conclusion: "success" }];
      assert.equal(evaluateItem(seed, NOW).reason, "executed-ci-proof");
    });
  }

  it("uses the latest status for each named context", () => {
    const seed = snapshot();
    seed.statuses = [
      { context: "openclaw/ci-gate", state: "failure" },
      { context: "openclaw/ci-gate", state: "success" },
    ];
    assert.equal(evaluateItem(seed, NOW).action, "close");
    seed.statuses.reverse();
    assert.equal(evaluateItem(seed, NOW).reason, "executed-ci-proof");
  });

  it("distinguishes trusted security markers from ordinary blocked verdicts", () => {
    const seed = snapshot();
    seed.pr.labels.push({ name: BOUNDARY_LABEL });
    const review = {
      ...comment(
        8,
        `<!-- clawsweeper-verdict:needs-human item=10 sha=${HEAD} -->\n<!-- clawsweeper-review-state:blocked item=10 sha=${HEAD} -->`,
        OLD,
        { id: 274271284, type: "Bot", login: "reviewer" },
      ),
      performed_via_github_app: { id: 3306130 },
    };
    seed.comments.push(review);
    assert.equal(evaluateItem(seed, NOW).action, "close");
    review.body += `\n<!-- clawsweeper-security:security-sensitive item=10 sha=${HEAD} confidence=high -->`;
    assert.equal(evaluateItem(seed, NOW).reason, "security-review-required");
    review.body = review.body.replace(
      `security-sensitive item=10 sha=${HEAD}`,
      `security-sensitive item=10 sha=${"b".repeat(40)}`,
    );
    assert.equal(evaluateItem(seed, NOW).reason, "unknown-security-head");
    review.body = review.body.replace("security-sensitive item=10", "security-sensitive item=11");
    assert.equal(evaluateItem(seed, NOW).action, "close");
    review.body = "<!-- clawsweeper-security:security-sensitive -->";
    assert.equal(evaluateItem(seed, NOW).reason, "unknown-security-marker");
  });

  for (const kind of ["human", "head", "assignment"]) {
    it(`revalidates a ${kind} race after posting the close comment`, async () => {
      const seed = snapshot();
      seed.pr.labels.push({ name: BOUNDARY_LABEL });
      const h = harness(seed, (state) => {
        if (kind === "human") {
          state.comments.push(comment(999, "working on this", RECENT, human));
        }
        if (kind === "head") {
          state.pr.head.sha = "b".repeat(40);
        }
        if (kind === "assignment") {
          state.pr.assignees = [human];
          state.timeline.push({ event: "assigned", actor: human, created_at: RECENT });
        }
      });
      await assert.rejects(
        runStaleLifecycle({ ...h.options, dryRun: false }),
        /Unfinished PR mutation.*"commentId":200.*changed-before-close/,
      );
      assert.deepEqual(h.writes, ["close-comment"]);
    });
  }

  for (const kind of ["pull-request", "issue", "bug"]) {
    for (const mutation of ["remove", "body-edit", "history-edit", "replace"]) {
      it(`revalidates the selected ${kind} inactivity receipt after final observation ${mutation}`, async () => {
        const seed = kind === "pull-request" ? snapshot() : issueSnapshot({ bug: kind === "bug" });
        seed.comments = [comment(1, noticeBody(seed.pr))];
        const h = harness(seed);
        let armed = false;
        const getComment = h.options.github.rest.issues.getComment;
        h.options.github.rest.issues.getComment = async (params) => {
          const result = await getComment(params);
          armed = true;
          return result;
        };
        const listComments = h.options.github.rest.issues.listComments;
        h.options.github.rest.issues.listComments = async (params) => {
          if (armed) {
            const receipt = h.state.comments.at(-1);
            if (mutation === "remove") {
              h.state.comments.pop();
            } else if (mutation === "replace") {
              Object.assign(receipt, { id: 999, node_id: "comment-999" });
            } else if (mutation === "body-edit") {
              receipt.body = "Edited by automation.";
            } else {
              h.state.edits.push({
                nodeId: receipt.node_id,
                editedAt: receipt.created_at,
                editor: bot,
              });
            }
            h.options.github.rest.issues.listComments = listComments;
          }
          return listComments(params);
        };
        await assert.rejects(
          runStaleLifecycle({ ...h.options, dryRun: false }),
          /Unfinished PR mutation.*"commentId":200.*changed-before-close/,
        );
        assert.deepEqual(h.writes, ["close-comment"]);
        assert.equal(h.state.pr.state, "open");
        await runStaleLifecycle({ ...h.options, dryRun: false });
        assert.deepEqual(
          h.writes,
          mutation === "replace"
            ? ["close-comment", "close"]
            : ["close-comment", "close-comment", "close"],
        );
      });
    }
  }

  it("preserves incomplete filtered workflow history", async () => {
    const h = harness();
    h.options.github.rest.actions.listWorkflowRunsForRepo = async () => ({
      data: { workflow_runs: [], total_count: 1001 },
    });
    const result = await runStaleLifecycle({ ...h.options, dryRun: false });
    assert.equal(result.decisions[0].reason, "incomplete-workflow-history");
    assert.deepEqual(h.writes, []);
  });

  it("reuses a verified interrupted closure comment without duplicating it", async () => {
    const seed = snapshot();
    seed.comments.push(comment(99, closeMessage, RECENT));
    const h = harness(seed);
    await runStaleLifecycle({ ...h.options, dryRun: false });
    assert.deepEqual(h.writes, ["close"]);
  });

  for (const editor of [bot, human]) {
    it(`counts actual ${editor.type} edits to an exact-body reused close receipt`, async () => {
      const seed = snapshot();
      seed.comments.push(comment(99, closeMessage, RECENT));
      seed.edits.push({ nodeId: "comment-99", editedAt: RECENT, editor });
      const h = harness(seed);
      await runStaleLifecycle({ ...h.options, dryRun: false });
      assert.deepEqual(h.writes, editor === human ? ["unlabel"] : ["close-comment", "close"]);
    });
  }

  it("retains a new receipt when a human edits it within its creation second", async () => {
    const h = harness(snapshot(), (state) => {
      const receipt = state.comments.at(-1);
      state.edits.push({ nodeId: receipt.node_id, editedAt: receipt.created_at, editor: human });
    });
    await assert.rejects(
      runStaleLifecycle({ ...h.options, dryRun: false }),
      /Unfinished PR mutation.*"commentId":200.*changed-before-close/,
    );
    assert.deepEqual(h.writes, ["close-comment"]);
  });

  for (const hold of ["security", "no-stale"]) {
    it(`honors ${hold} arriving on a security-boundary PR after the close comment`, async () => {
      const seed = snapshot();
      seed.pr.labels.push({ name: BOUNDARY_LABEL });
      const h = harness(seed, (state) => state.pr.labels.push({ name: hold }));
      await assert.rejects(
        runStaleLifecycle({ ...h.options, dryRun: false }),
        /Unfinished PR mutation.*"commentId":200.*changed-before-close/,
      );
      assert.deepEqual(h.writes, ["close-comment"]);
    });
  }

  for (const { effect, seedFor, completed, interrupted } of [
    {
      effect: "warning",
      seedFor: issueSnapshot,
      completed: ["warning", "label"],
      interrupted: ["warning"],
    },
    {
      effect: "close",
      seedFor: snapshot,
      completed: ["close-comment", "close"],
      interrupted: ["close-comment"],
    },
  ]) {
    it(`completes a ${effect} when its own comment timestamp arrives late`, async () => {
      const h = harness(seedFor());
      delayOwnCommentTimestamp(h);
      const result = await runStaleLifecycle({ ...h.options, dryRun: false });
      assert.equal(result.unfinished, false);
      assert.deepEqual(h.writes, completed);
    });

    for (const { change, duringObservation, reason } of [
      {
        change: "a same-second human reply",
        duringObservation: replyDuringObservation,
        reason: "human-or-head-activity",
      },
      {
        change: "a same-second milestone change",
        duringObservation: (state) => {
          state.pr.milestone = { id: 1 };
        },
        reason: "changed-during-observation",
      },
      {
        change: "a later update",
        duringObservation: (state) => {
          state.pr.updated_at = new Date(NOW + 2000).toISOString();
        },
        reason: "changed-during-observation",
      },
      {
        change: "an update while checking again",
        duringObservation: (state, observation) => {
          if (observation === 2) {
            state.pr.updated_at = new Date(NOW + 2000).toISOString();
          }
        },
        reason: "changed-during-observation",
      },
    ]) {
      it(`withholds a ${effect} when ${change} coincides with its delayed comment timestamp`, async () => {
        const h = harness(seedFor());
        delayOwnCommentTimestamp(h, duringObservation);
        await assert.rejects(
          runStaleLifecycle({ ...h.options, dryRun: false }),
          new RegExp(`Unfinished PR mutation.*"commentId":200.*: ${reason}`),
        );
        assert.deepEqual(h.writes, interrupted);
      });
    }
  }

  for (const replied of [false, true]) {
    it(`handles a delayed response comment timestamp, human reply=${replied}`, async () => {
      const seed = issueSnapshot();
      seed.pr.labels = [{ name: "invalid" }];
      const h = harness(seed);
      delayOwnCommentTimestamp(h, replied ? replyDuringObservation : undefined);
      const run = runBarnacleAutoResponse({
        github: h.options.github,
        context: {
          repo: h.options.context.repo,
          payload: { action: "labeled", label: { name: "invalid" }, issue: seed.pr },
        },
        expectedAppId: 2729701,
      });
      if (replied) {
        await assert.rejects(run, /changed after notice/);
      } else {
        await run;
      }
      assert.deepEqual(h.writes, replied ? ["warning"] : ["warning", "close"]);
    });
  }

  it("keeps post-warning receipts and checkpoints before an unfinished target", async () => {
    const dir = await mkdtemp(join(tmpdir(), "stale-pr-test-"));
    try {
      const seed = snapshot(11);
      seed.comments = [];
      const h = harness(seed, (state) =>
        state.comments.push(comment(999, "author response", new Date(NOW).toISOString(), human)),
      );
      const cursorPath = join(dir, "cursor");
      const logs = [];
      const outputs = [];
      h.options.core.setOutput = (...output) => outputs.push(output);
      h.options.core.info = (line) => logs.push(line);
      h.options.github.rest.pulls.list = async () => ({
        data: [snapshot(10).pr, seed.pr, snapshot(12).pr],
      });
      let active;
      h.options.github.rest.pulls.get = async ({ pull_number }) => {
        active = pull_number;
        return { data: { ...structuredClone(h.state.pr), number: pull_number } };
      };
      h.options.github.rest.checks.listForRef = async () => ({
        data: {
          check_runs:
            active === 10
              ? [
                  {
                    head_sha: HEAD,
                    name: "openclaw/ci-gate",
                    status: "completed",
                    conclusion: "success",
                  },
                ]
              : [],
        },
      });
      h.options.core.error = (line) => logs.push(line);
      await assert.rejects(
        runStaleLifecycle({
          ...h.options,
          targets: [],
          dryRun: false,
          cursorPath,
        }),
        /Unfinished PR mutation.*"commentId":200.*changed-after-warning/,
      );
      assert.deepEqual(h.writes, ["warning"]);
      assert.deepEqual(JSON.parse(await readFile(cursorPath, "utf8")), { lastNumber: 10 });
      assert.ok(logs.some((line) => line.includes('"number":10')));
      assert.ok(logs.some((line) => line.includes('"commentId":200')));
      assert.ok(logs.some((line) => line.includes('"unfinished":true')));
      assert.deepEqual(outputs, [["checkpoint-written", "true"]]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("retains earlier confirmed closes when a later close comment hits a race", async () => {
    const dir = await mkdtemp(join(tmpdir(), "stale-pr-test-"));
    try {
      const first = harness(snapshot(10));
      const second = harness(snapshot(11), (state) => state.pr.labels.push({ name: "security" }));
      const logs = [];
      const cursorPath = join(dir, "cursor");
      await assert.rejects(
        runStaleLifecycle({
          ...batchHarness(first, second),
          cursorPath,
          core: { info: (line) => logs.push(line) },
        }),
        /Unfinished PR mutation.*"number":11.*"commentId":200/,
      );
      assert.deepEqual(first.writes, ["close-comment", "close"]);
      assert.deepEqual(second.writes, ["close-comment"]);
      assert.deepEqual(JSON.parse(await readFile(cursorPath, "utf8")), { lastNumber: 10 });
      assert.ok(
        logs.some((line) => line.includes('"closed":1') && line.includes('"unfinished":true')),
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  for (const stage of [
    "first-read",
    "comment-readback",
    "close-readback",
    "later-read",
    "later-pre-mutation-read",
    "later-evaluation",
  ]) {
    it(`finalizes known effects after ${stage} failure`, async () => {
      const dir = await mkdtemp(join(tmpdir(), "stale-pr-test-"));
      try {
        const first = harness(snapshot(10));
        const second = harness(snapshot(11));
        const failure = new Error(`injected ${stage}`);
        if (stage === "first-read") {
          first.options.github.rest.pulls.get = async () => {
            throw failure;
          };
        }
        if (stage === "comment-readback") {
          first.options.github.rest.issues.getComment = async () => {
            throw failure;
          };
        }
        if (stage === "close-readback") {
          first.options.github.rest.issues.get = async () => {
            throw failure;
          };
        }
        if (stage === "later-read") {
          second.options.github.rest.pulls.get = async () => {
            throw failure;
          };
        }
        if (stage === "later-pre-mutation-read") {
          const read = second.options.github.rest.pulls.get;
          let reads = 0;
          second.options.github.rest.pulls.get = async (...args) => {
            if (++reads === 2) {
              throw failure;
            }
            return read(...args);
          };
        }
        if (stage === "later-evaluation") {
          second.options.github.rest.pulls.get = async () => ({
            data: { ...structuredClone(second.state.pr), labels: [null] },
          });
        }
        const logs = [];
        const outputs = [];
        const cursorPath = join(dir, "cursor");
        await assert.rejects(
          runStaleLifecycle({
            ...batchHarness(first, second),
            cursorPath,
            core: { info: (line) => logs.push(line), setOutput: (...args) => outputs.push(args) },
          }),
          stage === "later-evaluation" ? TypeError : new RegExp(`injected ${stage}`),
        );
        const summary = JSON.parse(
          logs
            .find((line) => line.startsWith("Stale issue/PR scan "))
            .slice("Stale issue/PR scan ".length),
        );
        assert.equal(
          summary.closed,
          stage === "close-readback" || stage.startsWith("later") ? 1 : 0,
        );
        assert.equal(summary.unfinished, true);
        assert.equal(summary.failedTarget, stage.startsWith("later") ? 11 : 10);
        assert.equal(summary.next, stage.startsWith("later") ? 10 : null);
        assert.deepEqual(second.writes, []);
        assert.deepEqual(
          first.writes,
          stage === "first-read"
            ? []
            : stage === "comment-readback"
              ? ["close-comment"]
              : ["close-comment", "close"],
        );
        if (stage.startsWith("later")) {
          assert.deepEqual(JSON.parse(await readFile(cursorPath, "utf8")), { lastNumber: 10 });
          assert.deepEqual(outputs, [["checkpoint-written", "true"]]);
        } else {
          assert.deepEqual(outputs, []);
          await assert.rejects(readFile(cursorPath), { code: "ENOENT" });
        }
        if (["comment-readback", "close-readback"].includes(stage)) {
          assert.ok(summary.failures[0].includes('"commentId":200'));
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  }

  for (const alsoReadFailure of [false, true]) {
    it(`reports confirmed closes when checkpoint persistence fails${alsoReadFailure ? " after a read error" : ""}`, async () => {
      const dir = await mkdtemp(join(tmpdir(), "stale-pr-test-"));
      try {
        const cursorPath = join(dir, "cursor");
        const first = harness(snapshot(10));
        const second = harness(snapshot(11));
        const close = first.options.github.rest.pulls.update;
        first.options.github.rest.pulls.update = async (params) => {
          const response = await close(params);
          await mkdir(cursorPath);
          return response;
        };
        const original = new Error("later target unavailable");
        if (alsoReadFailure) {
          second.options.github.rest.pulls.get = async () => {
            throw original;
          };
        }
        const logs = [];
        const outputs = [];
        const options = batchHarness(first, second);
        let caught;
        try {
          await runStaleLifecycle({
            ...options,
            detailLimit: alsoReadFailure ? 2 : 1,
            cursorPath,
            core: { info: (line) => logs.push(line), setOutput: (...args) => outputs.push(args) },
          });
        } catch (error) {
          caught = error;
        }
        assert.ok(caught);
        if (alsoReadFailure) {
          assert.ok(caught instanceof AggregateError);
          assert.equal(caught.cause, original);
          assert.equal(caught.errors[0], original);
          assert.equal(caught.errors[1].code, "EISDIR");
        } else {
          assert.equal(caught.code, "EISDIR");
        }
        const summary = JSON.parse(
          logs
            .find((line) => line.startsWith("Stale issue/PR scan "))
            .slice("Stale issue/PR scan ".length),
        );
        assert.equal(summary.closed, 1);
        assert.equal(summary.next, 10);
        assert.equal(summary.unfinished, true);
        assert.equal(summary.checkpointWritten, false);
        assert.equal(summary.failures.length, alsoReadFailure ? 2 : 1);
        assert.deepEqual(outputs, []);
        assert.deepEqual(first.writes, ["close-comment", "close"]);
        assert.deepEqual(second.writes, []);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  }

  it("honors an explicit zero closure cap", async () => {
    const h = harness();
    await runStaleLifecycle({ ...h.options, dryRun: false, maxClosures: 0 });
    assert.deepEqual(h.writes, []);
  });

  it("persists only an evaluator-produced checkpoint after failure, never on cancellation", async () => {
    const yaml = await readFile(
      new URL("../../.github/workflows/stale.yml", import.meta.url),
      "utf8",
    );
    for (const marker of [
      "- uses: actions/cache/save@",
      "- name: Verify issue/PR scan checkpoint persistence",
    ]) {
      const condition = yaml
        .slice(yaml.indexOf(marker))
        .split("\n")
        .find((line) => line.includes("if:"));
      assert.match(condition, /!cancelled\(\)/);
      assert.match(condition, /steps\.evaluate\.outputs\.checkpoint-written == 'true'/);
      assert.match(condition, /inputs\.dry_run == false/);
      assert.match(condition, /inputs\.item_numbers == ''/);
    }
    const h = harness();
    const outputs = [];
    h.options.core.setOutput = (...output) => outputs.push(output);
    await runStaleLifecycle(h.options);
    await runStaleLifecycle({ ...h.options, dryRun: false });
    assert.deepEqual(outputs, [], "dry and exact routes cannot publish a broad checkpoint");
    h.state.pr.state = "open";
    h.options.github.rest.pulls.get = async () => {
      throw new Error("reader unavailable");
    };
    await assert.rejects(
      runStaleLifecycle({ ...h.options, targets: [], dryRun: false }),
      /reader unavailable/,
    );
    assert.deepEqual(outputs, [], "setup/read failure cannot claim a newly written checkpoint");
  });

  it("paginates human comments and inline edits beyond the first page", async () => {
    const seed = snapshot();
    seed.comments.push(...Array.from({ length: 100 }, (_, id) => comment(id + 2, "bot work", OLD)));
    seed.comments.push(comment(102, "author response", RECENT, human));
    seed.reviewComments = Array.from({ length: 100 }, (_, id) =>
      comment(id + 200, "bot review", OLD),
    );
    seed.reviewComments.push(comment(301, "edited response", RECENT, human));
    const h = harness(seed);
    const result = await runStaleLifecycle({ ...h.options, dryRun: false });
    assert.equal(result.closed, 0);
    assert.deepEqual(h.writes, ["unlabel"]);
    assert.ok(h.pages.some((item) => item.endpoint === "comments" && item.page === 2));
    assert.ok(h.pages.some((item) => item.endpoint === "review-comments" && item.page === 2));
  });

  it("does not classify a User as automation from its login", () => {
    const seed = snapshot();
    seed.comments.push(
      comment(2, "response", RECENT, { id: 999, type: "User", login: "clawsweeper" }),
    );
    assert.equal(evaluateItem(seed, NOW).action, "unmark");
  });

  it("advances live checkpoints across its own closures and resets at the end", async () => {
    const dir = await mkdtemp(join(tmpdir(), "stale-pr-test-"));
    try {
      const cursorPath = join(dir, "cursor");
      const h = harness();
      const pulls = [10, 11, 12].map((number) => snapshot(number).pr);
      h.options.github.rest.pulls.list = async ({ page }) => ({
        data: page === 1 ? structuredClone(pulls.filter((pr) => pr.state === "open")) : [],
      });
      h.options.github.rest.pulls.get = async ({ pull_number }) => ({
        data: structuredClone(pulls.find((pr) => pr.number === pull_number)),
      });
      h.options.github.rest.pulls.update = async ({ pull_number }) => {
        pulls.find((pr) => pr.number === pull_number).state = "closed";
        return { data: structuredClone(pulls.find((pr) => pr.number === pull_number)) };
      };
      for (const number of [10, 11, 12]) {
        const result = await runStaleLifecycle({
          ...h.options,
          targets: [],
          dryRun: false,
          detailLimit: 1,
          cursorPath,
        });
        assert.equal(result.decisions[0].number, number);
        assert.equal(result.closed, 1);
      }
      assert.deepEqual(JSON.parse(await readFile(cursorPath, "utf8")), { lastNumber: null });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("follows repository issue cursors beyond the numeric offset limit without duplicate decisions", async () => {
    const seed = snapshot(11000);
    delete seed.pr.head;
    const h = harness(seed);
    let calls = 0;
    const cursor = (page) => `cursor:${page}+=`;
    h.options.github.rest.issues.listForRepo = async ({ after, page, ...params }) => {
      const current = ++calls;
      assert.deepEqual(params, {
        owner: "example",
        repo: "project",
        state: "open",
        sort: "created",
        direction: "asc",
        per_page: 100,
      });
      if (page && current === 100) {
        throw Object.assign(new Error("Pagination with the page parameter is not supported"), {
          status: 422,
        });
      }
      if (!page) {
        assert.equal(after, current === 1 ? undefined : cursor(current));
      }
      const data = Array.from({ length: 100 }, (_, index) => ({
        number: 100 * (current - 1) + index + 1,
        created_at: RECENT,
      }));
      if (current === 2 || current === 105) {
        data[99] = seed.pr;
      }
      if (current === 3) {
        data[99] = { ...seed.pr, number: 300, pull_request: {} };
      }
      const afterNext = encodeURIComponent(cursor(current + 1));
      const link = `<https://api.github.com/repositories/1/issues?after=${afterNext}&page=${current + 1}>; rel="next"`;
      return { data, headers: { link: current < 105 ? link : undefined } };
    };
    const result = await runStaleLifecycle({ ...h.options, targets: [], dryRun: true });
    assert.equal(calls, 105);
    assert.equal(result.metadataRequests, 105);
    assert.equal(result.totalOpen, 10498);
    assert.deepEqual(
      result.decisions.map(({ number }) => number),
      [11000],
    );
    assert.deepEqual(h.writes, []);
  });

  it("follows numbered REST links for the closed-issue audit when no cursor is supplied", async () => {
    const h = harness();
    const positions = [];
    h.options.github.rest.issues.listForRepo = async ({ page, ...params }) => {
      positions.push(page);
      assert.deepEqual(params, {
        owner: "example",
        repo: "project",
        state: "closed",
        labels: "bug",
        since: "2026-10-12T12:00:00.000Z",
        sort: "updated",
        direction: "desc",
        per_page: 100,
      });
      return {
        data: [{ number: positions.length, pull_request: {} }],
        headers: {
          link:
            positions.length === 1
              ? '<https://api.github.com/repositories/1/issues?page=2>; rel="next"'
              : '<https://api.github.com/repositories/1/issues?page=1>; rel="prev"',
        },
      };
    };
    assert.deepEqual(await auditRecentBugClosures(h.options), { inspected: 2, violations: [] });
    assert.deepEqual(positions, [undefined, "2"]);
    assert.deepEqual(h.writes, []);
  });

  /** @type {[string, RegExp | { code: string }, number][]} */
  const discoveryFailures = [
    ["HTTP", /injected failure/, 2],
    ["quota", { code: "STALE_PR_BUDGET" }, 1],
    ["cycle", /pagination repeated a position/, 2],
    ["shared ceiling", /pagination incomplete after 198 pages/, 198],
    ["numeric ceiling", /pagination incomplete after 100 pages/, 100],
  ];
  for (const [failure, expected, expectedCalls] of discoveryFailures) {
    it(`keeps the checkpoint intact when repository issue discovery hits ${failure}`, async () => {
      const dir = await mkdtemp(join(tmpdir(), "stale-pr-test-"));
      try {
        const cursorPath = join(dir, "cursor");
        const original = '{ "lastNumber": 7 }\n';
        await writeFile(cursorPath, original);
        const h = harness();
        const outputs = [];
        h.options.core.setOutput = (...args) => outputs.push(args);
        h.options.github.rest.pulls.list = async ({ page }) => ({
          data: page === 1 ? Array(100).fill(h.state.pr) : [],
        });
        let calls = 0;
        h.options.github.rest.issues.listForRepo = async () => {
          calls++;
          if (failure === "HTTP" && calls === 2) {
            throw new Error("injected failure");
          }
          const position =
            failure === "numeric ceiling"
              ? `page=${calls + 1}`
              : `after=${failure === "cycle" ? 1 : calls}`;
          return {
            data: [],
            headers: {
              link: `<https://api.github.com/repositories/1/issues?${position}>; rel="next"`,
              ...(failure === "quota" ? { "x-ratelimit-remaining": "10" } : {}),
            },
          };
        };
        await assert.rejects(
          runStaleLifecycle({
            ...h.options,
            includeIssues: true,
            targets: [],
            dryRun: false,
            cursorPath,
          }),
          expected,
        );
        assert.equal(calls, expectedCalls);
        assert.equal(await readFile(cursorPath, "utf8"), original);
        assert.deepEqual(outputs, []);
        assert.deepEqual(h.writes, []);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  }

  it("resumes by identity after earlier closures and resets a completed cycle", async () => {
    const first = Array.from({ length: 205 }, (_, index) => ({ number: index + 1 }));
    const a = selectScanSlice(first, null, 100);
    assert.equal(a.next, 100);
    const changed = first.filter((item) => item.number > 100);
    changed.push({ number: 206 });
    const b = selectScanSlice(changed, a.next, 100);
    assert.equal(b.selected[0].number, 101);
    assert.equal(b.next, 200);
    const c = selectScanSlice(changed, b.next, 100);
    assert.deepEqual(
      c.selected.map((item) => item.number),
      [201, 202, 203, 204, 205, 206],
    );
    assert.equal(c.next, null);
    assert.equal(selectScanSlice([{ number: 3 }, ...changed], c.next, 100).selected[0].number, 3);
    const dir = await mkdtemp(join(tmpdir(), "stale-pr-test-"));
    try {
      const cursorPath = join(dir, "cursor");
      await writeFile(cursorPath, '{"lastNumber":123}\n');
      const h = harness();
      await runStaleLifecycle({ ...h.options, cursorPath });
      assert.equal(await readFile(cursorPath, "utf8"), '{"lastNumber":123}\n');
      await runStaleLifecycle({ ...h.options, dryRun: false, cursorPath });
      assert.equal(await readFile(cursorPath, "utf8"), '{"lastNumber":123}\n');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

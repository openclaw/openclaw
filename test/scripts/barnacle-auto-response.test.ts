import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  candidateLabels,
  classifyPullRequestCandidateLabels,
  managedLabelSpecs,
  runBarnacleAutoResponse,
} from "../../scripts/github/barnacle-auto-response.mjs";
const PROOF_SUFFICIENT_LABEL = "proof: sufficient";
const clawSweeperProofSuppliedLabel = "proof: supplied";
const blankTemplateBody = readFileSync(
  new URL("../../.github/pull_request_template.md", import.meta.url),
  "utf8",
);

function pr(title: string, body = blankTemplateBody) {
  return { title, body };
}

function file(filename: string, status = "modified", previousFilename?: string) {
  return {
    filename,
    status,
    ...(previousFilename ? { previous_filename: previousFilename } : {}),
  };
}

const repo = { owner: "openclaw", repo: "openclaw" };
const broadFiles = () => [
  file("ui/src/app.ts"),
  file("src/gateway/server.ts"),
  file("extensions/slack/src/index.ts"),
  file("docs/plugins/community.md"),
];
const labelEvent = (name: string, login = "maintainer", type = "User") => ({
  action: "labeled",
  label: { name },
  sender: { login, type },
});
const addedSkills = (...paths: string[]) => paths.map((path) => file(`skills/${path}`, "added"));

function barnacleContext(
  pullRequest: Record<string, unknown>,
  labels: string[] = [],
  options: Record<string, unknown> = {},
) {
  return {
    repo,
    payload: {
      action: options.action ?? "opened",
      label: options.label,
      sender: options.sender,
      pull_request: {
        number: 123,
        title: "Cleanup plugin docs",
        body: blankTemplateBody,
        author_association: "CONTRIBUTOR",
        user: { login: "contributor" },
        labels: labels.map((name) => ({ name })),
        ...pullRequest,
      },
    },
  };
}

function barnacleIssueContext(
  issue: Record<string, unknown>,
  labels: string[] = [],
  options: Record<string, unknown> = {},
) {
  const { payload } = barnacleContext(issue, labels, options);
  const { pull_request, ...event } = payload;
  return {
    repo,
    payload: {
      ...event,
      issue: {
        ...pull_request,
        number: 456,
        title: "OpenClaw issue",
        body: "",
        ...issue,
      },
      comment: options.comment,
    },
  };
}

function barnacleGithub(
  files: ReturnType<typeof file>[],
  options: {
    maintainerLogins?: string[];
    removeLabelNotFound?: string[];
  } = {},
  context?: ReturnType<typeof barnacleContext> | ReturnType<typeof barnacleIssueContext>,
) {
  const maintainerLogins = new Set(
    (options.maintainerLogins ?? []).map((login) => login.toLowerCase()),
  );
  const removeLabelNotFound = new Set(options.removeLabelNotFound ?? []);
  const calls = {
    addLabels: [] as Array<{ issue_number: number; labels: string[] }>,
    createComment: [] as Array<{ issue_number: number; body: string }>,
    lock: [] as Array<{ issue_number: number; lock_reason?: string }>,
    removeLabel: [] as Array<{ issue_number: number; name: string }>,
    update: [] as Array<{ issue_number: number; state?: string }>,
  };
  const payload: Record<string, any> = context?.payload ?? {};
  const target = payload.issue ?? payload.pull_request ?? {};
  const state: Record<string, any> = {
    state: "open",
    locked: false,
    assignees: [],
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    ...structuredClone(target),
    node_id: "item",
    user: { id: 123, type: "User", ...target.user },
    ...(payload.pull_request
      ? { head: { sha: "a".repeat(40), ref: "feature", repo: { id: 55 } }, pull_request: {} }
      : {}),
  };
  const comments: Record<string, any>[] = [];
  const data = (value: unknown) => ({ data: structuredClone(value) });
  const github = {
    paginate: async () => files,
    rest: {
      issues: {
        get: async () => data(state),
        listComments: async () => data(comments),
        listEventsForTimeline: async () => data([]),
        getComment: async ({ comment_id }: { comment_id: number }) =>
          data(comments.find((comment) => comment.id === comment_id)),
        addLabels: async (params: { issue_number: number; labels: string[] }) => {
          calls.addLabels.push(params);
          state.labels.push(...params.labels.map((name) => ({ name })));
          return data(state.labels);
        },
        createComment: async (params: { issue_number: number; body: string }) => {
          calls.createComment.push(params);
          const comment = {
            ...params,
            id: comments.length + 1,
            node_id: `comment-${comments.length + 1}`,
            user: { id: 257215752, type: "Bot" },
            performed_via_github_app: { id: 2729701 },
            created_at: "2026-10-19T00:00:00Z",
            updated_at: "2026-10-19T00:00:00Z",
          };
          comments.push(comment);
          return data(comment);
        },
        createLabel: async () => undefined,
        getLabel: async (params: { name: string }) => ({
          data: {
            color:
              managedLabelSpecs[params.name as keyof typeof managedLabelSpecs]?.color ?? "C5DEF5",
            description:
              managedLabelSpecs[params.name as keyof typeof managedLabelSpecs]?.description ?? "",
          },
        }),
        lock: async (params: { issue_number: number; lock_reason?: string }) => {
          calls.lock.push(params);
          state.locked = true;
          return data(state);
        },
        removeLabel: async (params: { issue_number: number; name: string }) => {
          calls.removeLabel.push(params);
          state.labels = state.labels.filter(
            (label: { name: string }) => label.name !== params.name,
          );
          if (removeLabelNotFound.has(params.name)) {
            throw Object.assign(new Error("not found"), { status: 404 });
          }
        },
        update: async (params: { issue_number: number; state?: string; state_reason?: string }) => {
          calls.update.push(params);
          Object.assign(state, params, { closed_by: { id: 257215752 } });
          return data(state);
        },
        updateLabel: async () => undefined,
      },
      pulls: {
        listFiles: async () => files,
        get: async () => data(state),
        listReviewComments: async () => data([]),
      },
      repos: {
        getCollaboratorPermissionLevel: async () => ({
          data: { permission: "read", role_name: "read" },
        }),
      },
      teams: {
        getMembershipForUserInOrg: async ({ username }: { username: string }) => {
          if (maintainerLogins.has(username.toLowerCase())) {
            return { data: { state: "active" } };
          }
          throw Object.assign(new Error("not found"), { status: 404 });
        },
      },
    },
  };
  Object.assign(github, {
    graphql: async (_query: string, variables: { ids?: string[]; head?: string }) => ({
      rateLimit: { remaining: 5000, cost: 1 },
      ...(variables.ids
        ? {
            nodes: variables.ids.map((id) => ({
              id,
              lastEditedAt: null,
              userContentEdits: {
                totalCount: 0,
                nodes: [],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            })),
          }
        : {
            repository: {
              issue: { id: "item", lastEditedAt: null },
              pullRequest: {
                id: "item",
                lastEditedAt: null,
                reviews: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
              },
            },
          }),
    }),
  });
  return { calls, github, state };
}

function expectedIssueUpdate(issue_number: number, state: string) {
  return { ...repo, issue_number, state, state_reason: "not_planned" };
}

function expectedRemoveLabel(issue_number: number, name: string) {
  return { ...repo, issue_number, name };
}

function expectedAddLabels(issue_number: number, labels: string[]) {
  return { ...repo, issue_number, labels };
}

function labeledContext(label: string, login?: string, type?: string) {
  return barnacleContext({}, [label], labelEvent(label, login, type));
}

function expectClosed(calls: Awaited<ReturnType<typeof runBarnacle>>, issue: number, text: string) {
  expect(calls.createComment).toEqual([
    expect.objectContaining({ issue_number: issue, body: expect.stringContaining(text) }),
  ]);
  expect(calls.update).toStrictEqual([expectedIssueUpdate(issue, "closed")]);
}

function expectNoActions(
  calls: Awaited<ReturnType<typeof runBarnacle>>,
  keys: Array<keyof typeof calls>,
) {
  for (const key of keys) {
    expect(calls[key]).toStrictEqual([]);
  }
}

async function runBarnacle(
  context: ReturnType<typeof barnacleContext> | ReturnType<typeof barnacleIssueContext>,
  files: Parameters<typeof barnacleGithub>[0],
  options?: Parameters<typeof barnacleGithub>[1],
) {
  const { calls, github } = barnacleGithub(files, options, context);
  await runBarnacleAutoResponse({
    github,
    context,
    expectedAppId: 2729701,
    core: { info: () => undefined },
  });
  return calls;
}

describe("barnacle-auto-response", () => {
  it("does not treat template boilerplate as behavior evidence for test-only churn", () => {
    const labels = classifyPullRequestCandidateLabels(pr("Add test coverage"), [
      file("src/gateway/foo.test.ts"),
    ]);
    expect(labels).toEqual([candidateLabels.testOnlyNoBug]);
  });

  it("keeps issue links in headings as context for test-only changes", () => {
    const labels = classifyPullRequestCandidateLabels(pr("Add test coverage", "## Related #123"), [
      file("src/gateway/foo.test.ts"),
    ]);
    expect(labels).toEqual([]);
  });

  it("classifies only changes confined to newly added ordinary skill roots for the ClawHub close", () => {
    for (const files of [
      [file("src/skills/loading/plugin-skills.test.ts")],
      [file("src/skills/workspace.ts")],
      [file("skills/weather/SKILL.md")],
      [file("custodian-skills/weather/SKILL.md", "added")],
      [file("skills/weather/SKILL.md", "added"), file("src/skills/workspace.ts")],
      [
        file("skills/weather/SKILL.md", "added"),
        file("skills/weather/runtime.ts", "renamed", "src/skills/runtime.ts"),
      ],
    ]) {
      expect(
        classifyPullRequestCandidateLabels(pr("Fix linked skill behavior", "Fixes #127931"), files),
      ).not.toContain("r: skill");
    }
    for (const files of [
      addedSkills("weather-helper/SKILL.md", "weather-helper/references/usage.md"),
      addedSkills("Group/Weather-Helper/skill.md", "Group/Weather-Helper/scripts/check.mjs"),
      addedSkills(
        "weather-helper/SKILL.md",
        "weather-helper/README.md",
        "group/calendar-helper/SKILL.md",
        "group/calendar-helper/assets/icon.svg",
      ),
    ]) {
      expect(classifyPullRequestCandidateLabels(pr("Add weather helper skill"), files)).toContain(
        "r: skill",
      );
    }
  });

  it("removes a stale automated skill close label from a mixed skill and core PR", async () => {
    const calls = await runBarnacle(
      barnacleContext(
        {
          title: "Add a skill and fix Windows symlink typing",
          body: "Fixes #127931",
        },
        ["r: skill"],
        labelEvent("r: skill", "openclaw-barnacle[bot]", "Bot"),
      ),
      [
        file("skills/weather-helper/SKILL.md", "added"),
        file("src/skills/loading/plugin-skills.test.ts"),
      ],
    );
    expect(calls.removeLabel).toContainEqual(expectedRemoveLabel(123, "r: skill"));
    expectNoActions(calls, ["createComment", "update"]);
  });

  it("does not duplicate the close for its own skill label event", async () => {
    const calls = await runBarnacle(labeledContext("r: skill", "openclaw-barnacle[bot]", "Bot"), [
      file("skills/weather-helper/SKILL.md", "added"),
    ]);
    expectNoActions(calls, ["createComment", "update"]);
  });

  it("honors a maintainer-applied skill close label", async () => {
    const calls = await runBarnacle(labeledContext("r: skill"), [file("src/skills/workspace.ts")], {
      maintainerLogins: ["maintainer"],
    });
    expect(calls.removeLabel).not.toContainEqual(expectedRemoveLabel(123, "r: skill"));
    expect(calls.createComment).toHaveLength(1);
    expect(calls.update).toStrictEqual([expectedIssueUpdate(123, "closed")]);
  });

  it("suppresses dirty-candidate when the PR has concrete behavior context", () => {
    const body = [
      "- Problem: gateway crashes when plugin metadata is missing",
      "- Why it matters: users lose the running session",
      "- What changed: add a guard around metadata loading",
    ].join("\n");
    const labels = classifyPullRequestCandidateLabels(pr("Fix gateway crash", body), broadFiles());
    expect(labels).not.toContain(candidateLabels.dirtyCandidate);
  });

  it("leaves stale Barnacle labels alone on maintainer-authored PRs", async () => {
    const calls = await runBarnacle(
      barnacleContext(
        {
          author_association: "OWNER",
          user: { login: "maintainer" },
        },
        [candidateLabels.dirtyCandidate, "r: too-many-prs"],
      ),
      broadFiles(),
    );
    expectNoActions(calls, ["addLabels", "createComment", "removeLabel", "update"]);
  });

  const pings = "@openclaw/maintainer testflight";
  const teamMembers = ["alice", "bob", "carol"];
  it.each([
    [
      "three maintainers",
      "@alice @bob @carol",
      "User",
      "reader",
      teamMembers,
      ["spam-ping", "https://openclaw.ai/discord?from=github-openclaw-maintainer-warning"],
    ],
    ["combined reply", pings, "User", "reader", [], ["spam-ping", "Not available"]],
    ["bot comment", pings, "Bot", "automation", [], []],
    ["maintainer comment", "testflight", "User", "maintainer", ["maintainer"], []],
  ] satisfies Array<[string, string, string, string, string[], string[]]>)(
    "preserves Barnacle comment actions for %s",
    async (_name, body, type, author, maintainers, messages) => {
      const calls = await runBarnacle(
        barnacleIssueContext({}, [], {
          action: "created",
          comment: { body, user: { login: author, type } },
        }),
        [],
        { maintainerLogins: maintainers },
      );
      expect(calls.createComment).toHaveLength(messages.length ? 1 : 0);
      for (const message of messages) {
        expect(calls.createComment[0]?.body).toContain(message);
      }
      expectNoActions(calls, ["addLabels", "removeLabel", "update", "lock"]);
    },
  );

  it("does not close automation PRs for the active PR limit", async () => {
    for (const [ref, login] of [
      ["clawsweeper/openclaw-openclaw-73880", "app/openclaw-clawsweeper"],
      ["clownfish/ghcrawl-156993-autonomous-smoke", "app/openclaw-clownfish"],
    ]) {
      for (const head of [{ head: { ref } }, { headRefName: ref }]) {
        const calls = await runBarnacle(
          barnacleContext({ ...head, user: { login } }, ["r: too-many-prs"]),
          [],
        );
        expect(calls.removeLabel).toStrictEqual([expectedRemoveLabel(123, "r: too-many-prs")]);
        expect(
          calls.createComment.every((call) => !call.body.includes("more than 20 active PRs")),
        ).toBe(true);
        expect(calls.update).toStrictEqual([]);
      }
    }
  });

  it.each([
    ...["current", "outdated", "missing"].map((definition) => ({
      change: `a concurrent size label (repository label definition: ${definition})`,
      definition,
      updates: [{ labels: [{ name: "gateway" }, { name: "size: XS" }] }],
      expected: [expectedAddLabels(123, [candidateLabels.needsPrContext])],
    })),
    {
      change: "the author filling in the PR body",
      definition: "current",
      updates: [{ body: prContextBody("pnpm test passed.") }],
      expected: [],
    },
    {
      change: "a second change during reassessment",
      definition: "current",
      updates: [{ title: "Fix gateway status" }, { title: "Fix gateway status again" }],
      expected: [],
    },
  ])("recomputes candidate labels at most once after $change", async (scenario) => {
    const { definition, updates, expected } = scenario;
    const context = barnacleContext({ title: "Fix status", body: "Fixes #100" }, ["gateway"]);
    const files = [file("src/gateway/server.ts")];
    const { calls, github, state } = barnacleGithub(files, {}, context);
    const issues = github.rest.issues;
    const name = candidateLabels.needsPrContext;
    const original = issues.getLabel;
    const getLabel = vi.spyOn(issues, "getLabel").mockImplementation(async (params) => {
      if (params.name !== name || definition === "current") {
        return original(params);
      }
      if (definition === "missing") {
        throw Object.assign(new Error("not found"), { status: 404 });
      }
      const { data } = await original(params);
      return { data: { ...data, description: "outdated" } };
    });
    const updateLabel = vi.spyOn(issues, "updateLabel");
    const createLabel = vi.spyOn(issues, "createLabel");
    let reads = 0;
    github.paginate = async () => {
      Object.assign(state, updates[reads++]);
      return files;
    };
    await runBarnacleAutoResponse({ github, context, expectedAppId: 2729701, core: { info() {} } });
    expect(reads).toBe(2);
    expect(getLabel).toHaveBeenCalledTimes(Object.keys(managedLabelSpecs).length);
    const repair = [[{ ...repo, name, ...managedLabelSpecs[name] }]];
    expect(updateLabel.mock.calls).toStrictEqual(definition === "outdated" ? repair : []);
    expect(createLabel.mock.calls).toStrictEqual(definition === "missing" ? repair : []);
    expect(calls.addLabels).toStrictEqual(expected);
    expectNoActions(calls, ["removeLabel", "createComment", "update", "lock"]);
  });

  it("preserves an app-authored PR on unconfirmed label removal and resumes from live state", async () => {
    const context = barnacleContext(
      {
        user: {
          login: "renovate[bot]",
          type: "Bot",
        },
      },
      ["r: too-many-prs"],
    );
    const { calls, github } = barnacleGithub(
      [file("README.md")],
      { removeLabelNotFound: ["r: too-many-prs"] },
      context,
    );
    const run = () =>
      runBarnacleAutoResponse({ github, context, expectedAppId: 2729701, core: { info() {} } });
    await expect(run()).rejects.toThrow("Barnacle target changed during response admission");
    expectNoActions(calls, ["addLabels", "createComment", "update", "lock"]);
    await run();
    expect(calls.removeLabel).toStrictEqual([expectedRemoveLabel(123, "r: too-many-prs")]);
    expect(calls.addLabels).toHaveLength(1);
    expectNoActions(calls, ["createComment", "update", "lock"]);
  });

  it("adds candidate labels with a GitHub Actions context repo getter", async () => {
    class ActionsContext {
      payload = barnacleContext({}).payload;

      get repo() {
        return repo;
      }
    }

    const calls = await runBarnacle(new ActionsContext(), broadFiles());
    expect(calls.addLabels).toStrictEqual([
      expectedAddLabels(123, [candidateLabels.refactorOnly, candidateLabels.dirtyCandidate]),
    ]);
    expectNoActions(calls, ["createComment", "update"]);
  });

  it.each([
    ["empty", ""],
    ["untouched template", blankTemplateBody],
    ["plain prose", "The window keeps its position when a message arrives."],
    [
      "nested headings",
      "## Evidence\n\nChecked scrolling.\n\n### How It Was Tested\n\n<!-- prompt -->",
    ],
  ])("ignores PR formatting on an ordinary change (%s)", async (_, body) => {
    const calls = await runBarnacle(barnacleContext({ title: "Keep the chat position", body }), [
      file("src/gateway/server.ts"),
    ]);
    expectNoActions(calls, ["addLabels", "removeLabel", "createComment", "update"]);
  });

  it.each([
    "Running maintenance deleted my active session.",
    "- [x] Running maintenance deleted my active session.",
    "## What Problem This Solves\n### Running maintenance deleted my active session.\n## Evidence\n### Restarting now preserves the session.",
    "## What Problem This Solves\n\nRunning maintenance deleted my active session.\n\n## Evidence\n\nReproduced locally.",
  ])("keeps a session fix out of cleanup-only triage with %s", async (body) => {
    const calls = await runBarnacle(
      barnacleContext({ title: "refactor: preserve active sessions during cleanup", body }),
      [file("src/gateway/server.ts")],
    );
    expectNoActions(calls, ["addLabels", "createComment", "update"]);
  });

  it.each([
    "Installed plugins disappeared after restarting the gateway.",
    "- [x] Installed plugins disappeared after restarting the gateway.",
    "## What Problem This Solves\n\nInstalled plugins disappeared after restarting the gateway.\n\n## Evidence\n\nRestarted twice and both plugins loaded.",
  ])("does not close a core loader repair as a plugin submission: %s", async (body) => {
    const calls = await runBarnacle(
      barnacleContext(
        { title: "fix: load third-party plugins after restart", body },
        [candidateLabels.externalPluginCandidate, "trigger-response"],
        labelEvent("trigger-response"),
      ),
      [file("src/plugins/loader.ts"), file("extensions/example/openclaw.plugin.json", "added")],
    );
    expectNoActions(calls, ["addLabels", "createComment", "update"]);
  });

  it("reserves plugin routing for changes confined to new plugin directories", () => {
    const change = pr("Load third-party plugins after restart", "Installed plugins disappeared.");
    expect(classifyPullRequestCandidateLabels(change, [file("src/plugins/loader.ts")])).toEqual([]);
    const manifest = file("extensions/example/openclaw.plugin.json", "added");
    const pkg = file("extensions/example/package.json", "added");
    expect(classifyPullRequestCandidateLabels(change, [manifest])).toEqual([]);
    expect(
      classifyPullRequestCandidateLabels(change, [
        manifest,
        pkg,
        file("extensions/example/runtime-api.ts", "modified"),
      ]),
    ).toEqual([]);
    expect(
      classifyPullRequestCandidateLabels(change, [
        manifest,
        pkg,
        file("extensions/example/index.ts", "added"),
      ]),
    ).toEqual([candidateLabels.externalPluginCandidate]);
    expect(
      classifyPullRequestCandidateLabels(change, [
        manifest,
        pkg,
        file("extensions/example/loader.ts", "renamed", "src/plugins/loader.ts"),
      ]),
    ).toEqual([]);
  });

  it("retires old template labels without closing the PR or changing review labels", async () => {
    const retired = ["triage: blank-template", "triage: needs-pr-context"];
    const calls = await runBarnacle(
      barnacleContext(
        { title: "Keep the chat position", body: "" },
        [...retired, clawSweeperProofSuppliedLabel, PROOF_SUFFICIENT_LABEL, "proof: override"],
        labelEvent("triage: needs-pr-context"),
      ),
      [file("src/gateway/server.ts")],
    );
    expect(calls.removeLabel).toEqual(retired.map((label) => expectedRemoveLabel(123, label)));
    expectNoActions(calls, ["addLabels", "createComment", "update"]);
  });

  it("does not let Barnacle veto ClawSweeper's sufficient proof label add", async () => {
    const calls = await runBarnacle(
      labeledContext(PROOF_SUFFICIENT_LABEL, "openclaw-clawsweeper[bot]", "Bot"),
      [file("src/gateway/server.ts")],
    );
    expectNoActions(calls, ["removeLabel", "addLabels", "update"]);
  });

  it("actions manually applied candidate labels", async () => {
    const calls = await runBarnacle(labeledContext(candidateLabels.externalPluginCandidate), [
      file("extensions/example/openclaw.plugin.json"),
    ]);
    expectClosed(calls, 123, "ClawHub");
  });

  it("routes support replies through the registered placement without changing support guidance", async () => {
    const calls = await runBarnacle(labeledContext("r: support"), []);
    expectClosed(calls, 123, "https://openclaw.ai/discord?from=github-openclaw-support-reply");
    expect(calls.createComment[0]?.body).toContain("ask in #help or #users-helping-users");
    expect(calls.createComment[0]?.body).toContain(
      "https://docs.openclaw.ai/help/faq-first-run#i-am-stuck-fastest-way-to-get-unstuck",
    );
  });

  it("closes manually labeled BlueBubbles requests with imsg migration guidance", async () => {
    const calls = await runBarnacle(
      barnacleIssueContext({}, ["r: bluebubbles"], labelEvent("r: bluebubbles")),
      [],
    );
    expectClosed(calls, 456, "/channels/imessage");
  });

  it("keeps bot-applied candidate labels passive", async () => {
    const calls = await runBarnacle(
      labeledContext(candidateLabels.externalPluginCandidate, "openclaw-bot[bot]", "Bot"),
      [file("extensions/example/openclaw.plugin.json")],
    );
    expectNoActions(calls, ["createComment", "update"]);
  });

  it("actions existing candidate labels when a maintainer adds trigger-response", async () => {
    const calls = await runBarnacle(
      barnacleContext(
        { title: "Add test coverage" },
        [candidateLabels.testOnlyNoBug, "trigger-response"],
        labelEvent("trigger-response"),
      ),
      [file("src/gateway/foo.test.ts")],
    );
    expect(calls.removeLabel).toStrictEqual([expectedRemoveLabel(123, "trigger-response")]);
    expectClosed(calls, 123, "only changes tests without a linked bug");
  });
});

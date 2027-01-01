import { expect, it } from "vitest";
import { revalidatePublishedSecurityClearance } from "../../scripts/github/guard-review.mjs";

const head = "a".repeat(40);
const baseSha = "b".repeat(40);
const ciFailure = "CI must complete successfully; review updates automatically";
const mergedPull = { state: "closed", merged: true, maintainer_can_modify: false };
const securityVeto = { description: "PR #7: A maintainer must approve the current PR revision" };
const ciProjections: [string, string][] = [
  ["failure", ciFailure],
  ["success", "CI and applicable security review requirements passed"],
  ["pending", "Waiting for CI; review updates automatically"],
];
const publisher = {
  url: "https://github.com/openclaw/openclaw/actions/runs/100",
  startedAt: "2026-09-27T12:00:00Z",
  completedAt: "2026-09-27T12:01:00Z",
};

function fixture(needsApproval = false, projectionState = "failure", projection = ciFailure) {
  const pullRequest = {
    number: 7,
    state: "open",
    merged: false,
    draft: false,
    maintainer_can_modify: true,
    created_at: "2026-09-01T00:00:00Z",
    user: { id: 1, login: "contributor", type: "User" },
    head: { sha: head },
    base: { ref: "main", sha: baseSha },
    changed_files: 1,
    commits: 1,
  };
  const state = {
    commitAuthorId: 1,
    currentPull: structuredClone(pullRequest),
    role: needsApproval ? "admin" : "write",
    afterPermission: () => {},
  };
  const notice = (marker: string) => ({
    user: { login: "github-actions[bot]", type: "Bot" },
    body: `${marker}\n<!-- openclaw:approval-request ${JSON.stringify({ head, base: "main", requestedAt: "2026-09-27T11:00:00Z" })} -->`,
    updated_at: "2026-09-27T11:00:00Z",
  });
  const approval = {
    user: { id: 2, login: "maintainer", type: "User" },
    body: "/allow-dependencies-change\n/allow-security-sensitive-change\n/allow-schema-floor-change",
    created_at: "2026-09-27T11:30:00Z",
    updated_at: "2026-09-27T11:30:00Z",
    html_url: "https://github.com/openclaw/openclaw/pull/7#issuecomment-11",
  };
  const comments: Array<ReturnType<typeof notice> | typeof approval> = needsApproval
    ? [
        notice("<!-- openclaw:dependency-graph-guard -->"),
        notice("<!-- openclaw:security-sensitive-guard -->"),
        notice("<!-- openclaw:schema-floor-guard -->"),
        approval,
      ]
    : [];
  const status = (id: number, context: string, description: string, result = "success") => ({
    id,
    context,
    state: result,
    description: `PR #7: ${description}`,
    creator: { login: "github-actions[bot]", type: "Bot" },
    target_url: publisher.url,
    created_at: id === 3 ? "2026-09-27T12:00:40Z" : "2026-09-27T12:00:20Z",
    updated_at: id === 3 ? "2026-09-27T12:00:40Z" : "2026-09-27T12:00:20Z",
  });
  const dependency = status(
    1,
    "openclaw/dependency-review",
    needsApproval
      ? "Dependency review requirements satisfied."
      : "No dependency changes require review.",
  );
  const sensitive = status(
    2,
    "openclaw/security-sensitive-review",
    needsApproval ? "Sensitive changes have maintainer authority" : "No sensitive product changes",
  );
  const combined = status(3, "openclaw/ci-gate", projection, projectionState);
  const schemaFloor = status(
    4,
    "openclaw/schema-floor-review",
    needsApproval
      ? "Another maintainer approved the schema change"
      : "No schema floor change requires review",
  );
  const statuses = [dependency, sensitive, combined, schemaFloor];
  const prefix = "/repos/openclaw/openclaw";
  const pullPath = `${prefix}/pulls/7`;
  const issuePath = `${prefix}/issues/7`;
  const routes: Record<string, () => unknown> = {
    [pullPath]: () => state.currentPull,
    [`${prefix}/compare/${baseSha}...${head}?per_page=1&page=2`]: () => ({
      base_commit: { sha: baseSha },
      merge_base_commit: { sha: baseSha },
      status: "ahead",
    }),
    [`${prefix}/collaborators/contributor/permission`]: () => ({ role_name: "write" }),
    [`${prefix}/contents/pnpm-lock.yaml?ref=${baseSha}`]: () => {
      throw Object.assign(new Error("No base lockfile"), { status: 404 });
    },
    [`${prefix}/collaborators/maintainer/permission`]: () => {
      state.afterPermission();
      return { role_name: state.role };
    },
  };
  const review = {
    owner: "openclaw",
    repo: "openclaw",
    pullRequest,
    pullPath,
    issuePath,
    membershipApi: {
      async request(path: string) {
        expect(path).toMatch(
          /^\/orgs\/openclaw\/teams\/openclaw-secops\/memberships\/(?:contributor|maintainer)$/u,
        );
        throw Object.assign(new Error("Not a SecOps member"), { status: 404 });
      },
    },
    api: {
      async graphql() {
        const person = { email: "a@example.com", user: { databaseId: state.commitAuthorId } };
        const commit = {
          abbreviatedOid: "aaaaaaa",
          authors: { totalCount: 1, nodes: [person] },
          committer: person,
        };
        const commits = {
          totalCount: 1,
          pageInfo: { hasNextPage: false },
          nodes: [{ commit }],
        };
        return { repository: { pullRequest: { headRefOid: head, commits } } };
      },
      async request(path: string, options?: unknown) {
        expect(options, "Admission must not publish").toBeUndefined();
        return routes[path]?.() ?? Promise.reject(new Error(`Unexpected request: ${path}`));
      },
      async paginate(path: string) {
        if (path === `${issuePath}/comments`) {
          return comments;
        }
        return routes[path]?.() ?? Promise.reject(new Error(`Unexpected pagination: ${path}`));
      },
    },
  };
  return {
    state,
    routes,
    statuses,
    dependency,
    combined,
    comments,
    approval,
    targets: { approval, state, pull: state.currentPull, head: state.currentPull.head },
    run: () => revalidatePublishedSecurityClearance(review, statuses, publisher),
  };
}

it("preserves newest valid approval selection for published-clearance revalidation", async () => {
  const f = fixture(true);
  const url = "https://example.test/newer-approval";
  f.comments.push({
    ...f.approval,
    html_url: url,
    created_at: "2026-09-27T11:45:00Z",
    updated_at: "2026-09-27T11:45:00Z",
  });
  const result = await f.run();
  expect(result.approvals).toMatchObject([
    { context: "openclaw/dependency-review", url },
    { context: "openclaw/security-sensitive-review", url },
    { context: "openclaw/schema-floor-review", url },
  ]);
});

type Targets = ReturnType<typeof fixture>["targets"];
type Mutation = [string, keyof Targets, Partial<Targets[keyof Targets]>, string?, boolean?];
type Projection = [string, string, boolean];
type StatusPatch = Partial<ReturnType<typeof fixture>["combined"]>;

it.each([
  `/refresh-security-review ${head}`,
  `/refresh-security-review ${head}\n/allow-dependencies-change\n/allow-security-sensitive-change`,
])("never treats refresh comment %j as approval", async (body) => {
  const f = fixture(true);
  f.approval.body = body;
  await expect(f.run()).rejects.toThrow("approval is no longer current");
});

it.each<Projection>(
  ciProjections.flatMap<Projection>(([state, description]) => [
    [state, description, false],
    [state, description, true],
  ]),
)("revalidates %s (%s), approval=%s", async (state, description, required) => {
  const f = fixture(required, state, description);
  await expect(f.run()).resolves.toEqual({
    combinedStatusId: 3,
    guardStatusIds: [1, 2, 4],
    approvals: required
      ? [
          "openclaw/dependency-review",
          "openclaw/security-sensitive-review",
          "openclaw/schema-floor-review",
        ].map((context) => ({
          context,
          kind: "comment",
          login: "maintainer",
          role: "admin",
          sha: head,
          url: f.approval.html_url,
        }))
      : [],
  });
  if (required) {
    f.comments.pop();
    await expect(f.run()).rejects.toThrow("approval is no longer current");
  }
});

it.each<Mutation>([
  ["edited", "approval", { updated_at: "2026-09-27T11:31:00Z" }],
  ["revoked", "approval", { body: "Approval withdrawn" }],
  ["role lost", "state", { role: "write" }],
  ["a commit author's", "state", { commitAuthorId: 2 }],
  ["head", "head", { sha: "d".repeat(40) }, "Superseded", true],
  ["merged", "pull", mergedPull, "eligibility changed", true],
])("refuses %s approval authority", async (_name, target, patch, error, duringRead) => {
  const f = fixture(true);
  const mutate = () => {
    Object.assign(f.targets[target], patch);
  };
  if (duringRead) {
    f.state.afterPermission = mutate;
  } else {
    mutate();
  }
  await expect(f.run()).rejects.toThrow(error ?? "approval is no longer current");
});

it.each<[string, "dependency" | "combined", StatusPatch, ("missing" | "duplicate")?]>([
  ["missing guard", "dependency", {}, "missing"],
  ["failed guard", "dependency", { state: "failure" }],
  ["pending guard", "dependency", { state: "pending" }],
  ["duplicate guard", "dependency", {}, "duplicate"],
  ["stale guard", "dependency", { created_at: "2026-09-27T11:59:00Z" }],
  ["unknown decision", "dependency", { description: "PR #7: Someone approved" }],
  ["later decision", "dependency", { updated_at: "2026-09-27T12:00:50Z" }],
  ["foreign publisher", "combined", { target_url: publisher.url + "1" }],
  ["foreign creator", "combined", { creator: { login: "another-bot", type: "Bot" } }],
  ["stale projection", "combined", { created_at: "2026-09-27T11:59:00Z" }],
  ["foreign PR", "combined", { description: `PR #8: ${ciFailure}` }],
  ["security veto", "combined", securityVeto],
  [
    "security pending",
    "combined",
    { state: "pending", description: "PR #7: CI and security review have not completed" },
  ],
])("refuses %s evidence", async (_name, target, patch, count) => {
  const f = fixture();
  Object.assign(f[target], patch);
  if (count === "missing") {
    f.statuses.shift();
  } else if (count === "duplicate") {
    f.statuses.push({ ...f.dependency, id: 4 });
  }
  await expect(f.run()).rejects.toThrow(/Published security clearance/);
});

it.each(["maintain", "write"])(
  "revalidates release alignment for a %s author without workflow caches",
  async (role) => {
    const f = fixture();
    f.dependency.description = "PR #7: Dependency review requirements satisfied.";
    f.routes["/repos/openclaw/openclaw/collaborators/contributor/permission"] = () => ({
      role_name: role,
    });
    f.routes["/repos/openclaw/openclaw/pulls/7/files"] = () => [{ filename: "package.json" }];
    for (const [ref, version] of [
      [baseSha, "2026.11.4"],
      [head, "2026.11.5"],
    ]) {
      f.routes[`/repos/openclaw/openclaw/contents/package.json?ref=${ref}`] = () => ({
        type: "file",
        encoding: "base64",
        content: Buffer.from(JSON.stringify({ version })).toString("base64"),
      });
    }
    if (role === "maintain") {
      await expect(f.run()).resolves.toMatchObject({
        approvals: [
          {
            context: "openclaw/dependency-review",
            kind: "author",
            login: "contributor",
            role,
            sha: head,
          },
        ],
      });
      f.routes["/repos/openclaw/openclaw/pulls/7/files"] = () => [];
      await expect(f.run()).rejects.toThrow("complete changed-file list");
    } else {
      await expect(f.run()).rejects.toThrow("approval is no longer current");
    }
  },
);

it("revalidates Maintain dependency updates from the pinned diff without workflow analysis", async () => {
  const f = fixture();
  f.dependency.description = "PR #7: Dependency review requirements satisfied.";
  f.routes["/repos/openclaw/openclaw/collaborators/contributor/permission"] = () => ({
    role_name: "maintain",
  });
  f.routes["/repos/openclaw/openclaw/pulls/7/files"] = () => [{ filename: "package.json" }];
  const manifest = (dependencies: Record<string, string>) => ({
    type: "file",
    encoding: "base64",
    content: Buffer.from(JSON.stringify({ dependencies })).toString("base64"),
  });
  f.routes[`/repos/openclaw/openclaw/contents/package.json?ref=${baseSha}`] = () =>
    manifest({ example: "1.2.3" });
  f.routes[`/repos/openclaw/openclaw/contents/package.json?ref=${head}`] = () =>
    manifest({ example: "2.0.0" });
  await expect(f.run()).resolves.toMatchObject({
    approvals: [
      { context: "openclaw/dependency-review", kind: "author", role: "maintain", sha: head },
    ],
  });
  f.routes[`/repos/openclaw/openclaw/contents/package.json?ref=${head}`] = () =>
    manifest({ example: "2.0.0", added: "1.0.0" });
  await expect(f.run()).rejects.toThrow("approval is no longer current");
});

it.each([
  { before: "1.0.0", after: "2.0.0" },
  { before: "workspace:*", after: "workspace:*" },
  { before: "1.0.0", after: "2.0.0", added: true },
])(
  "revalidates Maintain dependency reuse ($before to $after, added=$added) without workflow analysis",
  async ({ before, after, added }) => {
    const f = fixture();
    f.dependency.description = "PR #7: Dependency review requirements satisfied.";
    f.routes["/repos/openclaw/openclaw/collaborators/contributor/permission"] = () => ({
      role_name: "maintain",
    });
    f.routes["/repos/openclaw/openclaw/pulls/7/files"] = () => [
      { filename: "package.json", status: added ? "added" : "modified" },
    ];
    const content = (value: object) => ({
      type: "file",
      encoding: "base64",
      content: Buffer.from(JSON.stringify(value)).toString("base64"),
    });
    const prefix = "/repos/openclaw/openclaw/contents";
    f.routes[`${prefix}/package.json?ref=${baseSha}`] = () => {
      if (added) {
        throw Object.assign(new Error("No base manifest"), { status: 404 });
      }
      return content({});
    };
    f.routes[`${prefix}/package.json?ref=${head}`] = () =>
      content({
        ...(added ? { name: "test-runtime", version: "1.0.0", private: true } : {}),
        dependencies: { example: after },
      });
    f.routes[`${prefix}/pnpm-lock.yaml?ref=${baseSha}`] = () =>
      content({ importers: { ui: { devDependencies: { example: { specifier: before } } } } });
    f.routes[`${prefix}/ui/package.json?ref=${baseSha}`] = () =>
      content({ devDependencies: { example: before } });
    await expect(f.run()).resolves.toMatchObject({
      approvals: [
        { context: "openclaw/dependency-review", kind: "author", role: "maintain", sha: head },
      ],
    });
    f.routes[`${prefix}/ui/package.json?ref=${baseSha}`] = () => content({});
    await expect(f.run()).rejects.toThrow("approval is no longer current");
  },
);

it.each([
  { name: "@openclaw/beam-clean-linux-x64", version: "0.3.2", added: false },
  { name: "cleaner", version: "npm:@openclaw/beam-clean-linux-x64@^0.3.2", added: true },
])(
  "revalidates new controlled-scope dependency $name, added=$added",
  async ({ name, version, added }) => {
    const f = fixture();
    f.dependency.description = "PR #7: Dependency review requirements satisfied.";
    const permissionPath = "/repos/openclaw/openclaw/collaborators/contributor/permission";
    f.routes[permissionPath] = () => ({ role_name: "maintain" });
    f.routes["/repos/openclaw/openclaw/pulls/7/files"] = () => [
      { filename: "package.json", status: added ? "added" : "modified" },
    ];
    const content = (value: object) => ({
      type: "file",
      encoding: "base64",
      content: Buffer.from(JSON.stringify(value)).toString("base64"),
    });
    f.routes[`/repos/openclaw/openclaw/contents/package.json?ref=${baseSha}`] = () => {
      if (added) {
        throw Object.assign(new Error("No base manifest"), { status: 404 });
      }
      return content({});
    };
    f.routes[`/repos/openclaw/openclaw/contents/package.json?ref=${head}`] = () =>
      content({
        ...(added ? { name: "runtime", version: "1.0.0" } : {}),
        optionalDependencies: { [name]: version },
      });
    await expect(f.run()).resolves.toMatchObject({
      approvals: [
        { context: "openclaw/dependency-review", kind: "author", role: "maintain", sha: head },
      ],
    });
    f.routes[permissionPath] = () => ({ role_name: "write" });
    await expect(f.run()).rejects.toThrow("approval is no longer current");
  },
);

it.each(["registration", "patch file"])(
  "revalidates Maintain patch changes (%s) without workflow analysis",
  async (change) => {
    const f = fixture();
    f.dependency.description = "PR #7: Dependency review requirements satisfied.";
    f.routes["/repos/openclaw/openclaw/collaborators/contributor/permission"] = () => ({
      role_name: "maintain",
    });
    f.routes["/repos/openclaw/openclaw/pulls/7/files"] = () => [
      {
        filename: change === "registration" ? "pnpm-workspace.yaml" : "patches/a.patch",
        status: "modified",
      },
    ];
    const workspace = (value: object) => ({
      type: "file",
      content: Buffer.from(JSON.stringify(value)).toString("base64"),
    });
    f.routes[`/repos/openclaw/openclaw/contents/pnpm-workspace.yaml?ref=${baseSha}`] = () =>
      workspace({
        minimumReleaseAge: 10080,
        patchedDependencies: { "example@1": "patches/a.patch" },
      });
    f.routes[`/repos/openclaw/openclaw/contents/pnpm-workspace.yaml?ref=${head}`] = () =>
      workspace({
        minimumReleaseAge: 10080,
        patchedDependencies: { "example@2": "patches/a.patch" },
      });
    await expect(f.run()).resolves.toMatchObject({
      approvals: [
        { context: "openclaw/dependency-review", kind: "author", role: "maintain", sha: head },
      ],
    });
    f.routes["/repos/openclaw/openclaw/pulls/7/files"] = () => [
      { filename: "pnpm-workspace.yaml", status: "modified" },
    ];
    f.routes[`/repos/openclaw/openclaw/contents/pnpm-workspace.yaml?ref=${head}`] = () =>
      workspace({ minimumReleaseAge: 0 });
    await expect(f.run()).rejects.toThrow("approval is no longer current");
  },
);

it("revalidates Maintain override version updates without workflow analysis", async () => {
  const f = fixture();
  f.dependency.description = "PR #7: Dependency review requirements satisfied.";
  f.routes["/repos/openclaw/openclaw/collaborators/contributor/permission"] = () => ({
    role_name: "maintain",
  });
  f.routes["/repos/openclaw/openclaw/pulls/7/files"] = () => [
    { filename: "pnpm-workspace.yaml", status: "modified" },
  ];
  const workspace = (version: string) => ({
    type: "file",
    content: Buffer.from(JSON.stringify({ overrides: { "parent@1>example": version } })).toString(
      "base64",
    ),
  });
  f.routes[`/repos/openclaw/openclaw/contents/pnpm-workspace.yaml?ref=${baseSha}`] = () =>
    workspace("1");
  f.routes[`/repos/openclaw/openclaw/contents/pnpm-workspace.yaml?ref=${head}`] = () =>
    workspace("2");
  await expect(f.run()).resolves.toMatchObject({
    approvals: [
      { context: "openclaw/dependency-review", kind: "author", role: "maintain", sha: head },
    ],
  });
  f.routes[`/repos/openclaw/openclaw/contents/pnpm-workspace.yaml?ref=${head}`] = () =>
    workspace("npm:replacement@2");
  await expect(f.run()).rejects.toThrow("approval is no longer current");
});

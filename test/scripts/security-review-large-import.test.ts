import { expect, it, vi } from "vitest";
import { reviewDependencyChanges } from "../../scripts/github/dependency-guard.mjs";
import { openGuard, securityReviewContracts } from "../../scripts/github/guard-review.mjs";
import { loadSecurityReviewPolicy } from "../../scripts/github/security-review-policy.mjs";

const base = "a".repeat(40);
const head = "b".repeat(40);
const repo = {
  id: 1304656643,
  full_name: "AshleyHollis/openclaw",
  fork: true,
  private: false,
  owner: { id: 6480970, type: "User", login: "AshleyHollis" },
};
const previous = "src/gateway/origin-check.ts";
const moved = "archive/file\twith\nspace";
const additions = Array.from({ length: 3000 }, (_, i) => "docs/" + i);

// Only the transport is simulated: both actual guards consume the same snapshot.
const transport = vi.hoisted(() => ({ git: vi.fn() }));
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFileSync: transport.git,
}));

function fixture(lockfileMove = false, removalOnly = false) {
  const pullRequest = {
    number: 13,
    state: "open",
    draft: false,
    changed_files: lockfileMove ? 3003 : 3001,
    base: { repo: structuredClone(repo), sha: base, ref: "main" },
    head: { repo: structuredClone(repo), sha: head, ref: "release" },
  };
  const current = structuredClone(pullRequest);
  const pullPath = "/repos/AshleyHollis/openclaw/pulls/13";
  const state = { mergeBase: base, tip: base, moved, inventory: previous };
  const review = {
    owner: "AshleyHollis",
    repo: "openclaw",
    pullPath,
    issuePath: "/repos/AshleyHollis/openclaw/issues/13",
    pullRequest,
    async readIssueNotices() {
      return { comments: [], labelNames: new Set(["dependencies-changed"]) };
    },
    api: {
      async request(path: string, options?: { method?: string }) {
        if (
          options?.method === "POST" &&
          (path.endsWith("/statuses/" + head) || path.endsWith("/comments"))
        )
          return {};
        if (path === pullPath) return current;
        if (path.endsWith("/git/ref/heads/main"))
          return { object: { type: "commit", sha: state.tip } };
        if (path.includes("/compare/"))
          return { base_commit: { sha: base }, merge_base_commit: { sha: state.mergeBase } };
        throw new Error("unexpected request: " + path);
      },
      async paginate(path: string) {
        if (path.endsWith("/comments")) return [];
        if (path.endsWith("/statuses"))
          return [
            {
              context: securityReviewContracts.dependency.context,
              creator: { login: "github-actions[bot]", type: "Bot" },
              description: "PR #13: pending",
            },
          ];
        if (path.includes("/dependency-graph/compare/")) {
          return removalOnly ? [{ change_type: "removed" }] : [];
        }
        if (!path.endsWith("/files")) throw new Error("unexpected page: " + path);
        return additions.map((filename) => ({ filename, status: "added" }));
      },
    },
  };
  transport.git.mockImplementation(
    (_bin: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
      if (options.env.GITHUB_TOKEN || options.env.GIT_DIR) throw new Error("inherited environment");
      if (args.includes("init") || args.includes("fetch")) return Buffer.alloc(0);
      if (args.includes("rev-parse")) return Buffer.from(args.at(-1)?.split("^")[0] + " \n");
      if (!args.includes("diff-tree")) throw new Error("unexpected Git operation");
      const rename = args.includes("--no-renames")
        ? ["D", state.inventory, "A", moved]
        : ["R100", previous, state.moved];
      if (lockfileMove) {
        // The capped view sees two changes, but exhaustive detection pairs them.
        if (args.includes("-l0")) rename.push("R079", "pnpm-lock.yaml", "archive/old.txt");
        else rename.push("D", "pnpm-lock.yaml", "A", "archive/old.txt");
      }
      return Buffer.from([...additions.flatMap((name) => ["A", name]), ...rename, ""].join("\0"));
    },
  );
  return {
    review,
    current,
    state,
    read: () => openGuard(securityReviewContracts.sensitive, review),
  };
}

it("keeps both names of a protected move beyond GitHub's file cap for both guards", async () => {
  const { review, read } = fixture();
  const sensitive = await read();
  const dependency = await openGuard(securityReviewContracts.dependency, review);
  const policy = loadSecurityReviewPolicy();
  expect(policy.collectSecuritySensitiveChanges(sensitive?.files ?? [])).toContainEqual(
    expect.objectContaining({ path: previous }),
  );
  for (const guard of [sensitive, dependency]) {
    expect(guard?.files).toHaveLength(3001);
    expect(guard?.files).toContainEqual({
      filename: moved,
      previous_filename: previous,
      status: "renamed",
    });
  }
});

it.each([true, false])(
  "blocks removal clearance or automatic cleanup of a moved lockfile (removals: %s)",
  async (removals) => {
    const { review } = fixture(true, removals);
    expect(await reviewDependencyChanges(review, "prepare")).toBe(false);
  },
);

it("rejects a reported count inconsistent with both complete inventories", async () => {
  const { review, current, read } = fixture(true);
  review.pullRequest.changed_files = current.changed_files = 3004;
  await expect(read()).rejects.toThrow(/complete changed-file list/);
});

it("keeps ordinary PRs on the API and rejects incomplete lists on other repositories", async () => {
  const { review, current, read } = fixture();
  review.pullRequest.changed_files = current.changed_files = 3000;
  expect((await read())?.files).toHaveLength(3000);
  const other = fixture();
  other.review.owner = "openclaw";
  other.review.pullRequest.base.repo.id = other.current.base.repo.id = 1;
  await expect(other.read()).rejects.toThrow(/complete changed-file list/);
});

it.each([
  "unpaired",
  "duplicate",
  "behind",
  "stale tip",
  "moved base",
  "foreign head",
  "detached",
  "owner changed",
])("rejects %s without returning partial data", async (reason) => {
  const { review, current, state, read } = fixture();
  switch (reason) {
    case "unpaired":
      state.inventory = "other";
      break;
    case "duplicate":
      state.moved = "docs/0";
      break;
    case "behind":
      state.mergeBase = "c".repeat(40);
      break;
    case "stale tip":
      state.tip = "c".repeat(40);
      break;
    case "moved base":
      current.base.sha = "c".repeat(40);
      break;
    case "foreign head":
      review.pullRequest.head.repo.id = current.head.repo.id = 2;
      break;
    case "detached":
      review.pullRequest.base.repo.fork = current.base.repo.fork = false;
      break;
    case "owner changed":
      current.base.repo.owner.id = 1;
      break;
  }
  await expect(read()).rejects.toThrow();
});

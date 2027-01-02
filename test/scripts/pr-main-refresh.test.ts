import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import {
  createMainRefreshFixture,
  describePosix,
  useMainRefreshFixture,
} from "./pr-main-refresh.test-support.js";

const fixture = useMainRefreshFixture();
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

describePosix("native PR main refresh boundaries", () => {
  it("preserves guarded Git backend delegation without reentering fixture instrumentation", () => {
    const originalPath = process.env.PATH;
    const configuredGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
    const root = tempDirs.make("openclaw-pr-git-backend-");
    const bin = join(root, "bin");
    const observations = join(root, "backend.log");
    mkdirSync(bin);
    writeFileSync(observations, "");
    writeFileSync(
      join(bin, "git"),
      `#!${process.execPath}
import { spawnSync } from 'node:child_process';
import { accessSync, appendFileSync, constants, realpathSync } from 'node:fs';
import { delimiter, join } from 'node:path';
const observations = ${JSON.stringify(observations)};
const depth = Number(process.env.PR_FIXTURE_GIT_DEPTH ?? '0');
if (depth >= 4) {
  appendFileSync(observations, 'recursion\\n');
  console.error('bounded fixture Git recursion');
  process.exit(86);
}
const self = realpathSync(process.argv[1]);
const backend = ${JSON.stringify(configuredGit)};
const candidate = (process.env.PATH ?? '').split(delimiter)
  .map(directory => join(directory || '.', 'git'))
  .find(file => {
    try {
      accessSync(file, constants.X_OK);
      return realpathSync(file) !== self;
    } catch {
      return false;
    }
  });
if (!candidate) throw new Error('Missing fixture Git backend');
const guardedBackend = realpathSync(candidate) === realpathSync(backend);
appendFileSync(observations, guardedBackend ? 'backend\\n' : 'interception\\n');
const result = spawnSync(candidate, process.argv.slice(2), {
  env: {
    ...process.env,
    PATH: guardedBackend
      ? (process.env.PATH ?? '').split(delimiter)
          .filter(directory => directory !== ${JSON.stringify(bin)}).join(delimiter)
      : process.env.PATH,
    PR_FIXTURE_GIT_DEPTH: String(depth + 1),
  },
  stdio: 'inherit',
});
process.exit(result.status ?? 1);
`,
      { mode: 0o755 },
    );
    vi.stubEnv("PATH", `${bin}${delimiter}${originalPath ?? ""}`);
    try {
      const f = createMainRefreshFixture(tempDirs.make("openclaw-pr-main-refresh-"));
      const result = f.run("review-checkout-main");
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(f.git(f.worktree, "rev-parse", "HEAD")).toBe(f.main);
      expect(f.events().some((event) => event.kind === "main-fetch")).toBe(true);
      expect(f.env.PATH?.split(delimiter)).not.toContain(dirname(f.realGit));
      const calls = readFileSync(observations, "utf8").trim().split("\n");
      expect(calls.length).toBeGreaterThan(0);
      expect(calls.every((call) => call === "backend")).toBe(true);
    } finally {
      vi.stubEnv("PATH", originalPath);
    }
  });

  it("reuses the exact local PR commit without fetching or changing checkpoints", () => {
    const f = fixture();
    const destination = "refs/heads/pr-42";
    f.git(f.canonical, "update-ref", destination, f.head);
    f.git(f.canonical, "config", "branch.pr-42.remote", "origin");
    f.git(f.canonical, "config", "branch.pr-42.merge", "refs/heads/topic");
    const config = readFileSync(join(f.canonical, ".git", "config"), "utf8");
    const reflog = f.git(f.canonical, "reflog", "show", "--format=%H", destination);
    const checkpoint = f.git(f.worktree, "rev-parse", "--git-path", "FETCH_HEAD");
    writeFileSync(checkpoint, "unrelated private main checkpoint\n");
    const shallow = join(f.canonical, ".git", "shallow");
    writeFileSync(shallow, `${f.head}\n`);
    f.configure({ failPrFetch: true });
    const result = f.shell(`cd .worktrees/pr-42\nfetch_pr_head 42 ${f.head} ${destination}`);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(f.git(f.canonical, "rev-parse", destination)).toBe(f.head);
    expect(readFileSync(checkpoint, "utf8")).toBe("unrelated private main checkpoint\n");
    expect(readFileSync(join(f.canonical, ".git", "config"), "utf8")).toBe(config);
    expect(f.git(f.canonical, "reflog", "show", "--format=%H", destination)).toBe(reflog);
    expect(readFileSync(shallow, "utf8")).toBe(`${f.head}\n`);
    expect(f.git(f.canonical, "rev-parse", "--is-shallow-repository")).toBe("true");
    expect(f.events().filter((event) => event.args?.includes("fetch"))).toEqual([]);
  });

  it.each([
    "complete",
    "missing-blob",
    "main-merge",
    "unverified-merge",
    "branch-in-use",
    "rebasing",
    "concurrent-writer",
  ] as const)("acquires an exact locally published PR head (%s)", (scenario) => {
    const f = fixture();
    const destination = "refs/heads/pr-42";
    f.git(f.canonical, "update-ref", destination, f.head);
    f.git(f.worktree, "checkout", "--detach", f.head);
    writeFileSync(join(f.worktree, "published.txt"), "locally published bytes\n");
    f.git(f.worktree, "add", "published.txt");
    const tree = f.git(f.worktree, "write-tree");
    const head = f.git(
      f.worktree,
      "commit-tree",
      tree,
      "-p",
      f.head,
      ...(scenario.endsWith("merge") ? ["-p", f.main] : []),
      "-m",
      "test: publish the prepared commit",
    );
    f.git(f.worktree, "checkout", "--detach", head);
    f.git(f.worktree, "push", "origin", "HEAD:refs/heads/topic");
    const observation = { ...f.metadata, headRefOid: head };
    if (scenario === "missing-blob") {
      const blob = f.git(f.worktree, "rev-parse", "HEAD:published.txt");
      renameSync(
        join(f.canonical, ".git", "objects", blob.slice(0, 2), blob.slice(2)),
        join(f.root, "withheld-published-blob"),
      );
    }
    const inUse = scenario === "branch-in-use" || scenario === "rebasing";
    if (inUse) {
      f.git(f.canonical, "checkout", "pr-42");
      if (scenario === "rebasing") {
        expect(() => f.git(f.canonical, "rebase", f.movedMain)).toThrow();
      }
    }
    const competingUpdate =
      scenario === "concurrent-writer"
        ? `pr_git() {
  case "$1" in update-ref|branch) command git update-ref ${destination} ${f.movedMain} || return 1 ;; esac
  command git "$@"
}
`
        : "";
    f.configure({ metadata: observation, failPrFetch: !inUse });
    const result = f.shell(
      `${competingUpdate}cd .worktrees/pr-42\nPR_MAIN_SHA=${scenario === "main-merge" ? f.main : ""}\nfetch_pr_head 42 ${head} ${destination} '${JSON.stringify(observation)}' ${f.head}`,
    );
    const needsFetch = scenario === "missing-blob" || scenario === "unverified-merge" || inUse;
    const concurrentWriter = scenario === "concurrent-writer";
    expect(result.status, result.stdout + result.stderr).toBe(
      needsFetch || concurrentWriter ? 1 : 0,
    );
    if (inUse) {
      expect(result.stderr).toContain("refusing to fetch into branch");
    }
    expect(f.git(f.canonical, "rev-parse", destination)).toBe(
      concurrentWriter ? f.movedMain : needsFetch ? f.head : head,
    );
    expect(f.events().filter((event) => event.args?.includes("fetch"))).toHaveLength(
      needsFetch ? 1 : 0,
    );
  });

  it.each([
    { dangling: false, fail: false },
    { dangling: false, fail: true },
    { dangling: true, fail: false },
  ])("fetches a missing immutable head (dangling=$dangling, fail=$fail)", ({ dangling, fail }) => {
    const f = fixture();
    const remoteHead = f.git(
      dangling ? f.canonical : f.origin,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit-tree",
      `${f.head}^{tree}`,
      "-p",
      f.head,
      "-m",
      "test: remote-only PR head",
    );
    if (dangling) {
      f.git(f.canonical, "push", "origin", `${remoteHead}:refs/heads/topic`);
      f.git(f.canonical, "update-ref", "refs/heads/pr-42", remoteHead);
      renameSync(
        join(f.canonical, ".git", "objects", remoteHead.slice(0, 2), remoteHead.slice(2)),
        join(f.root, "withheld-head-object"),
      );
    } else {
      f.git(f.origin, "update-ref", "refs/heads/topic", remoteHead);
      f.git(f.canonical, "update-ref", "refs/heads/pr-42", f.head);
    }
    expect(() => f.git(f.canonical, "cat-file", "-e", `${remoteHead}^{commit}`)).toThrow();
    f.configure({ metadata: { ...f.metadata, headRefOid: remoteHead }, failPrFetch: fail });
    const result = f.shell(`cd .worktrees/pr-42\nfetch_pr_head 42 ${remoteHead} refs/heads/pr-42`);
    if (fail) {
      expect(result.status, result.stdout + result.stderr).not.toBe(0);
      expect(result.stderr).toContain("injected prepare handoff failure");
    } else {
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(f.git(f.canonical, "cat-file", "-t", remoteHead)).toBe("commit");
    }
    expect(f.git(f.canonical, "rev-parse", "refs/heads/pr-42")).toBe(fail ? f.head : remoteHead);
    expect(f.events().filter((event) => event.args?.includes("fetch"))).toHaveLength(1);
  });

  it.each([
    "moved",
    "symbolic",
    "fetch.hideRefs",
    "transfer.hideRefs",
    "no destination",
    "unsupported local-only probe",
  ])("retains canonical fetching for %s refs", (state) => {
    const f = fixture();
    f.git(f.canonical, "update-ref", "refs/heads/pr-42", state === "moved" ? f.main : f.head);
    if (state === "symbolic") {
      f.git(f.canonical, "symbolic-ref", "refs/heads/pr-42", "refs/heads/topic");
    }
    if (state.endsWith(".hideRefs")) {
      f.git(f.canonical, "config", state, "refs/heads/pr-42");
    }
    f.configure({ failPrFetch: true, unsupportedNoLazy: state === "unsupported local-only probe" });
    const destination = state === "no destination" ? "" : "refs/heads/pr-42";
    const result = f.shell(`cd .worktrees/pr-42\nfetch_pr_head 42 ${f.head} ${destination}`);
    expect(result.status, result.stdout + result.stderr).not.toBe(0);
    expect(result.stderr).toContain("injected prepare handoff failure");
    expect(f.events().filter((event) => event.args?.includes("fetch"))).toHaveLength(1);
  });

  it.each([false, true])("preserves Git's active-branch refusal (rebase=%s)", (rebasing) => {
    const f = fixture();
    f.git(f.worktree, "checkout", "-B", "pr-42", f.head);
    if (rebasing) {
      expect(() => f.git(f.worktree, "rebase", f.movedMain)).toThrow();
    }
    const before = f.git(f.worktree, "status", "--porcelain");
    const result = f.shell(`cd .worktrees/pr-42\nfetch_pr_head 42 ${f.head} refs/heads/pr-42`);
    expect(result.status, result.stdout + result.stderr).not.toBe(0);
    expect(result.stderr).toContain("cannot force update the branch");
    expect(f.git(f.canonical, "rev-parse", "refs/heads/pr-42")).toBe(f.head);
    expect(f.git(f.worktree, "status", "--porcelain")).toBe(before);
    expect(f.events().filter((event) => event.args?.includes("fetch"))).toEqual([]);
  });

  it.each(["review-init", "merge-verify"])(
    "%s acquires the authenticated head despite a stale pull ref",
    (command) => {
      const f = fixture();
      if (command === "merge-verify") {
        f.seedPreparedMerge();
      }
      f.git(f.origin, "update-ref", "refs/pull/42/head", f.main);
      const result = f.run(command);
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(f.git(f.worktree, "rev-parse", "refs/heads/pr-42")).toBe(f.head);
      expect(f.git(f.origin, "rev-parse", "refs/pull/42/head")).toBe(f.main);
      expect(f.git(f.origin, "rev-parse", "refs/heads/topic")).toBe(f.head);
      expect(f.git(f.worktree, "status", "--porcelain")).toBe("");
      expect(f.events().filter((event) => event.kind === "unexpected-push")).toEqual([]);
      if (command === "review-init") {
        const mode = readFileSync(join(f.local, "review-mode.env"), "utf8");
        expect(mode).toContain("REVIEW_PR_NUMBER=42\n");
        expect(mode).toContain(`REVIEW_BASELINE_SHA=${f.main}\n`);
      }
    },
  );

  it("acquires the same head when its fresh owner observation adds a profile name", () => {
    const f = fixture();
    const owner = { id: "U_fixture", login: "fixture", is_bot: false };
    const before = { ...f.metadata, headRepositoryOwner: owner };
    const after = {
      ...f.metadata,
      headRepositoryOwner: {
        ...owner,
        node_id: owner.id,
        type: "User",
        name: "Profile Name",
      },
    };
    f.configure({ metadata: after });
    const metadata = readFileSync(join(f.local, "pr-meta.json"));
    const result = f.shell(
      `cd .worktrees/pr-42\nfetch_pr_head 42 ${f.head} refs/heads/pr-42 '${JSON.stringify(before)}'`,
    );
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(f.git(f.canonical, "rev-parse", "refs/heads/pr-42")).toBe(f.head);
    expect(readFileSync(join(f.local, "pr-meta.json"))).toEqual(metadata);
  });

  it.each([
    { command: "prepare-init", boundary: "oid" },
    { command: "prepare-init", boundary: "branch" },
    { command: "prepare-init", boundary: "repository" },
    { command: "merge-verify", boundary: "oid" },
  ] as const)(
    "rejects PR $boundary drift during $command acquisition without changing preparation stamps",
    ({ command, boundary }) => {
      const f = fixture();
      if (command === "merge-verify") {
        f.seedPreparedMerge();
      }
      const prepContext = join(f.local, "prep-context.env");
      const beforePrepContext = existsSync(prepContext)
        ? readFileSync(prepContext, "utf8")
        : undefined;
      f.configure({ prIdentityDriftAfterAcquisition: boundary });
      const result = f.run(command);
      expect(result.status, result.stdout + result.stderr).not.toBe(0);
      expect(result.stdout + result.stderr).toContain("PR head changed");
      if (command === "merge-verify") {
        expect(result.stderr).toContain("PR head changed during acquisition");
        expect(
          f.events().filter((event) => event.args?.includes(`+${f.head}:refs/heads/pr-42`)),
        ).toEqual([]);
      }
      expect(existsSync(prepContext) ? readFileSync(prepContext, "utf8") : undefined).toBe(
        beforePrepContext,
      );
      expect(f.git(f.worktree, "rev-parse", "HEAD")).toBe(f.head);
      expect(f.git(f.worktree, "status", "--porcelain")).toBe("");
      expect(f.events().filter((event) => event.kind === "unexpected-push")).toEqual([]);
    },
  );

  it("refuses a non-SHA PR source before fetching or replacing its local ref", () => {
    const f = fixture();
    f.git(f.canonical, "branch", "pr-42", f.head);
    f.configure({ metadata: { ...f.metadata, headRefOid: "refs/heads/main" } });
    const result = f.run("review-init");
    expect(result.status, result.stdout + result.stderr).not.toBe(0);
    expect(result.stderr).toContain("Invalid PR identity for #42");
    expect(result.stderr).toContain("complete base/head OIDs and refs");
    expect(f.git(f.worktree, "rev-parse", "refs/heads/pr-42")).toBe(f.head);
    expect(existsSync(join(f.local, "review-context.env"))).toBe(false);
  });
});

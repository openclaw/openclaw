import { execFileSync, spawn } from "node:child_process";
import {
  closeSync,
  constants,
  createReadStream,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { copyTreeCloseOnExec } from "../helpers/close-on-exec-copy.js";
import { cleanupTempDirs, useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { assertFixtureProcessGroupStopped } from "./exited-descendant-reaper.test-support.js";
import { createMainRefreshFixture } from "./pr-main-refresh.test-support.js";
import type { validReview } from "./pr-review-artifact-fixture.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const setupSnapshots = useAutoCleanupTempDirTracker(afterAll);
const restoredRoots = new Set<string>();
afterEach(() => cleanupTempDirs(restoredRoots));
const describePosix = process.platform === "win32" ? describe.skip : describe;
let completedSetup:
  | {
      fixture: ReturnType<typeof createMainRefreshFixture>;
      snapshot: string;
      env: NodeJS.ProcessEnv;
    }
  | undefined;

function fixture() {
  if (!completedSetup) {
    const f = createMainRefreshFixture(tempDirs.make("openclaw-pr-main-refresh-"));
    const snapshot = setupSnapshots.make("openclaw-pr-main-refresh-setup-");
    copyTreeCloseOnExec(f.root, snapshot);
    completedSetup = { fixture: f, snapshot, env: { ...f.env } };
    return f;
  }
  const { fixture: f, snapshot, env } = completedSetup;
  rmSync(f.root, { recursive: true, force: true });
  copyTreeCloseOnExec(snapshot, f.root);
  restoredRoots.add(f.root);
  for (const key of Object.keys(f.env)) {
    delete f.env[key];
  }
  Object.assign(f.env, env);
  return f;
}

function recoverFixtureLock(f: ReturnType<typeof fixture>, oid: string) {
  const pgid = Number(/^pgid=(\d+)$/m.exec(f.git(f.canonical, "cat-file", "blob", oid))?.[1]);
  expect(pgid).toBeGreaterThan(1);
  assertFixtureProcessGroupStopped(pgid);
  const result = f.run(["lock-recover", "42", oid, "--confirmed-no-running-tools"]);
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(
    f.git(
      f.canonical,
      "for-each-ref",
      "--format=%(refname)",
      "refs/openclaw/pr-operation-locks/42",
    ),
  ).toBe("");
}

function expectWorkflowBinding(f: ReturnType<typeof fixture>, source: string) {
  const ref = "refs/openclaw/pr-workflow-bindings/42";
  const binding = f.git(f.canonical, "rev-parse", ref);
  expect(JSON.parse(f.git(f.canonical, "show", `${ref}:binding.json`))).toEqual({
    version: 1,
    repository: realpathSync(f.origin),
    owner: realpathSync(join(f.canonical, ".git")),
    pr: "42",
    source,
  });
  expect(f.git(f.canonical, "rev-parse", `${binding}^`)).toBe(source);
  expect(
    f.git(
      f.canonical,
      "for-each-ref",
      "--format=%(refname)",
      "refs/openclaw/pr-workflow-qualification",
    ),
  ).toBe("");
  return binding;
}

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

  it.each(["detached", "pr-42", "pr-42-prep"])(
    "prepares directly from the reviewed head (%s) without visiting main",
    (branch) => {
      const f = fixture();
      f.git(f.canonical, "branch", "temp/pr-42", f.sameTreeHead);
      if (branch !== "detached") {
        f.git(f.worktree, "checkout", "-B", branch, f.head);
      }
      writeFileSync(join(f.canonical, "src/subject.ts"), "unrelated shared-checkout work\n");
      const sharedDiff = f.git(f.canonical, "diff", "HEAD");
      const review = readFileSync(join(f.local, "review.md"), "utf8");
      const result = f.run("prepare-init", "bash", f.worktree);
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(f.git(f.worktree, "branch", "--show-current")).toBe("pr-42-prep");
      expect(f.git(f.worktree, "rev-parse", "HEAD")).toBe(f.head);
      expect(f.git(f.worktree, "status", "--porcelain")).toBe("");
      expect(f.git(f.canonical, "rev-parse", "temp/pr-42")).toBe(f.sameTreeHead);
      expect(f.git(f.canonical, "diff", "HEAD")).toBe(sharedDiff);
      expect(readFileSync(join(f.local, "review.md"), "utf8")).toBe(review);
      expect(existsSync(join(f.local, "review-transition.json"))).toBe(false);
      const checkouts = f.events().filter((e) => e.args?.[0] === "checkout");
      expect(checkouts.length).toBeGreaterThan(0);
      expect(checkouts.every((e) => e.args?.at(-1) === f.head)).toBe(true);
      expect(f.events().filter((e) => e.kind === "main-fetch")).toHaveLength(1);
      expect(
        f
          .events()
          .some(
            (event) =>
              event.kind === "gh" &&
              event.args?.some((arg) => /\/(?:files|check-runs|status)\?/.test(arg)),
          ),
      ).toBe(false);
    },
  );

  it.each(["ready", "correction"])("reuses admitted worktree entry for %s preparation", (mode) => {
    const f = fixture();
    const reviewPath = join(f.local, "review.json");
    if (mode === "correction") {
      const review = JSON.parse(readFileSync(reviewPath, "utf8")) as ReturnType<typeof validReview>;
      review.recommendation = "NEEDS WORK";
      review.findings = [
        {
          id: "F1",
          severity: "IMPORTANT",
          title: "Fixture defect",
          area: "src/subject.ts",
          fix: "Repair fixture",
        },
      ];
      writeFileSync(reviewPath, JSON.stringify(review));
    }
    const incomingReview = readFileSync(reviewPath, "utf8");
    const result = f.shell(
      [
        "eval \"$(declare -f enter_worktree | sed '1s/enter_worktree/observed_enter_worktree/')\"",
        "entries=0",
        'enter_worktree() { entries=$((entries + 1)); observed_enter_worktree "$@"; }',
        `prepare_init 42 "" ${mode}`,
        'printf "worktree-entries=%s\\n" "$entries"',
      ].join("\n"),
      { supervised: true },
    );
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("worktree-entries=1\n");
    expect(f.git(f.worktree, "branch", "--show-current")).toBe("pr-42-prep");
    expect(f.git(f.worktree, "rev-parse", "HEAD")).toBe(f.head);
    expect(readFileSync(reviewPath, "utf8")).toBe(incomingReview);
    expect(readFileSync(join(f.local, "prep-context.env"), "utf8")).toContain(
      `PREP_REVIEW_MODE=${mode}\n`,
    );
    expect(f.events().filter((event) => event.kind === "main-fetch")).toHaveLength(1);
  });

  it.each(["staged", "unstaged", "untracked", "unmerged"])(
    "refuses same-head preparation with %s foreign state",
    (state) => {
      const f = fixture();
      if (state === "unmerged") {
        expect(() => f.git(f.worktree, "merge", f.movedMain)).toThrow();
      } else {
        const path = state === "untracked" ? "foreign.txt" : "src/subject.ts";
        writeFileSync(join(f.worktree, path), "foreign data\n");
        if (state === "staged") {
          f.git(f.worktree, "add", path);
        }
      }
      const before = [
        f.git(f.worktree, "rev-parse", "HEAD"),
        f.git(f.worktree, "ls-files", "--stage"),
        f.git(f.worktree, "status", "--porcelain"),
        f.git(f.worktree, "diff", "HEAD"),
      ];
      const result = f.run("prepare-init");
      expect(result.status, result.stdout + result.stderr).not.toBe(0);
      expect(result.stderr).toContain("foreign state blocks a new transition");
      expect([
        f.git(f.worktree, "rev-parse", "HEAD"),
        f.git(f.worktree, "ls-files", "--stage"),
        f.git(f.worktree, "status", "--porcelain"),
        f.git(f.worktree, "diff", "HEAD"),
      ]).toEqual(before);
      expect(existsSync(join(f.local, "prep-context.env"))).toBe(false);
      expect(existsSync(join(f.local, "review-transition.json"))).toBe(false);
      expect(f.git(f.canonical, "rev-parse", "HEAD")).toBe(f.main);
    },
  );

  it.each(["detach", "fetch"])("recovers preparation after failed %s handoff", (failure) => {
    const f = fixture();
    f.git(f.worktree, "checkout", "-B", "pr-42", f.head);
    if (failure === "fetch") {
      f.git(f.canonical, "symbolic-ref", "refs/heads/pr-42", "refs/heads/topic");
    }
    f.configure({ failDetach: failure === "detach", failPrFetch: failure === "fetch" });
    const failed = f.run("prepare-init");
    expect(failed.status, failed.stdout + failed.stderr).not.toBe(0);
    expect(failed.stderr).toContain("injected prepare handoff failure");
    expect(f.git(f.worktree, "rev-parse", "HEAD")).toBe(f.head);
    expect(f.git(f.worktree, "status", "--porcelain")).toBe("");
    expect(existsSync(join(f.local, "prep-context.env"))).toBe(false);
    const journal = join(f.local, "review-transition.json");
    expect(existsSync(journal)).toBe(failure === "detach");
    if (failure === "detach") {
      expect(JSON.parse(readFileSync(journal, "utf8"))).toEqual({
        version: 1,
        pr: 42,
        source: f.head,
        target: f.head,
        mode: "detached",
        branch: null,
      });
    }
    expect(failed.stderr).toContain("Released the operation lock for PR #42");
    expect(f.git(f.canonical, "for-each-ref", "refs/openclaw/pr-operation-locks")).toBe("");
    f.configure({ failDetach: false, failPrFetch: false });
    const result = f.run("prepare-init");
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(f.git(f.worktree, "branch", "--show-current")).toBe("pr-42-prep");
    expect(f.git(f.worktree, "rev-parse", "HEAD")).toBe(f.head);
    expect(existsSync(journal)).toBe(false);
  });

  it("finishes an older main transition before rejecting a stale PR-head review", () => {
    const f = fixture();
    const journal = join(f.local, "review-transition.json");
    writeFileSync(
      journal,
      JSON.stringify({
        version: 1,
        pr: 42,
        source: f.head,
        target: f.main,
        mode: "detached",
        branch: null,
      }),
    );
    f.git(
      f.worktree,
      "restore",
      `--source=${f.main}`,
      "--staged",
      "--worktree",
      "--",
      "src/subject.ts",
    );
    const result = f.run("prepare-init");
    expect(result.status, result.stdout + result.stderr).not.toBe(0);
    expect(result.stdout).toContain("expected HEAD at PR_HEAD_SHA");
    expect(f.git(f.worktree, "rev-parse", "HEAD")).toBe(f.main);
    expect(f.git(f.worktree, "status", "--porcelain")).toBe("");
    expect(existsSync(journal)).toBe(false);
    expect(existsSync(join(f.local, "prep-context.env"))).toBe(false);
  });

  it("completes supervised prepare with three fresh checkpoints and exact stamps", () => {
    const f = fixture();
    f.env.OPENCLAW_PR_PHASE_TIMINGS = "1";
    f.env.LC_ALL = "C";
    const result = f.run("prepare-run");
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("prepare-run complete for PR #42");
    expect(result.stdout).toContain("Remote branch already at local prep HEAD; skipping push.");
    expect(result.stderr).toMatch(/^openclaw-pr-timing phase=operation-lock seconds=\d+\.\d{3}$/m);
    expect(f.events().filter((e) => e.kind === "main-fetch")).toHaveLength(3);
    const stamp = readFileSync(join(f.local, "prep.env"), "utf8");
    expect(stamp).toContain(`PREP_HEAD_SHA=${f.head}\n`);
    expect(stamp).toContain(`LOCAL_PREP_HEAD_SHA=${f.head}\n`);
    expect(stamp).toContain(`PREP_MAINLINE_BASE_SHA=${f.main}\n`);
    expect(stamp).toContain("PREP_REPLACED_HOSTED_ANCESTRY=false\n");
    expect(stamp).toContain("PREP_AUTHOR_ACCESS=maintainer\n");
    expect(readFileSync(join(f.local, "prep-context.env"), "utf8")).toContain(
      "PR_AUTHOR_ACCESS_AT_PREP=maintainer\n",
    );
    expect(
      f.git(f.canonical, "for-each-ref", "--format=%(refname)", "refs/openclaw/pr-operation-locks"),
    ).toBe("");
    expect(f.git(f.canonical, "rev-parse", "HEAD")).toBe(f.main);
    expect(f.events().filter((e) => e.kind === "unexpected-push")).toEqual([]);
  });

  it("retires prior publication evidence only after a fresh reviewed preparation", () => {
    const f = fixture();
    const firstPrepare = f.run("prepare-run");
    expect(firstPrepare.status, firstPrepare.stdout + firstPrepare.stderr).toBe(0);
    f.git(f.worktree, "commit", "--allow-empty", "-qm", "reviewed fixup");
    const published = f.git(f.worktree, "rev-parse", "HEAD");
    const gitShim = join(f.root, "bin", "git");
    const realGit = f.realGit;
    const updateMetadata = [
      'const fs = require("node:fs")',
      "const file = process.argv[1]",
      'const control = JSON.parse(fs.readFileSync(file, "utf8"))',
      "control.metadata.headRefOid = process.argv[2]",
      "fs.writeFileSync(file, JSON.stringify(control))",
    ].join(";");
    writeFileSync(
      gitShim,
      `#!/bin/sh
if [ "$1" = push ] && [ "$2" = "--force-with-lease=refs/heads/topic:${f.head}" ] && [ "$4" = "${published}:refs/heads/topic" ]; then
  "${realGit}" "$@" || exit "$?"
  "${realGit}" -C "${f.origin}" update-ref refs/pull/42/head "${published}" || exit "$?"
  "${process.execPath}" -e '${updateMetadata}' "${join(f.root, "control.json")}" "${published}"
  exit "$?"
fi
${readFileSync(gitShim, "utf8")}
`,
    );
    f.env.OPENCLAW_PR_PUSH_MODE = "git";
    f.env.OPENCLAW_ALLOW_UNSIGNED_GIT_PUSH = "1";
    const firstPublish = f.run("prepare-sync-head");
    expect(firstPublish.status, firstPublish.stdout + firstPublish.stderr).toBe(0);
    expect(f.git(f.origin, "rev-parse", "refs/heads/topic")).toBe(published);
    const artifacts = [
      "prep-context.env",
      "prep.env",
      "gates.env",
      "prepare-push-result.env",
      "prepare-sync-result.env",
      "prep.md",
    ];
    const priorEvidence = artifacts.map(
      (name) => [name, readFileSync(join(f.local, name), "utf8")] as const,
    );
    expect(readFileSync(join(f.local, "prep.env"), "utf8")).toContain(
      `PR_HEAD_SHA_BEFORE=${f.head}\n`,
    );

    f.git(f.worktree, "commit", "--allow-empty", "-qm", "new contribution to review");
    const reviewed = f.git(f.worktree, "rev-parse", "HEAD");
    f.git(
      f.worktree,
      "push",
      "origin",
      `${reviewed}:refs/heads/topic`,
      `${reviewed}:refs/pull/42/head`,
    );
    f.configure({ metadata: { ...f.metadata, headRefOid: reviewed } });
    for (const command of ["review-init", "review-checkout-pr"]) {
      const result = f.run(command);
      expect(result.status, result.stdout + result.stderr).toBe(0);
    }
    for (const name of ["review.md", "review.json"]) {
      const path = join(f.local, name);
      writeFileSync(path, readFileSync(path, "utf8").replaceAll(f.head, reviewed));
    }
    const nextPrepare = f.run("prepare-run");
    expect(nextPrepare.status, nextPrepare.stdout + nextPrepare.stderr).toBe(0);
    expect(readFileSync(join(f.local, "prep-context.env"), "utf8")).toContain(
      `PR_HEAD_SHA_BEFORE=${reviewed}\n`,
    );
    expect(readFileSync(join(f.local, "prep.env"), "utf8")).toContain(
      `PREP_HEAD_SHA=${reviewed}\n`,
    );
    const retained = readdirSync(f.local).filter((name) => name.startsWith("prep-evidence."));
    expect(retained).toHaveLength(1);
    for (const directory of retained) {
      for (const [name, contents] of priorEvidence) {
        expect(readFileSync(join(f.local, directory, name), "utf8")).toBe(contents);
      }
    }
    const sync = f.run("prepare-sync-head");
    expect(sync.status, sync.stdout + sync.stderr).toBe(0);
    expect(f.git(f.origin, "rev-parse", "refs/heads/topic")).toBe(reviewed);
    expect(f.events().filter((e) => e.kind === "unexpected-push")).toEqual([]);
  });

  it("completes supervised merge with two checkpoints and releases its exact lock after cleanup", () => {
    const f = fixture();
    f.seedPreparedMerge();
    const before = f.events().length;
    const result = f.run("merge-run");
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("merge-run complete for PR #42");
    const landed = f.git(f.origin, "rev-parse", "refs/heads/main");
    expect(
      JSON.parse(f.git(f.canonical, "show", "refs/openclaw/pr-merge-outcomes/42:outcome.json")),
    ).toMatchObject({ phase: "complete", head: f.head, main: f.main, landed });
    expect(f.git(f.canonical, "rev-parse", `${landed}^{tree}`)).toBe(
      f.git(f.canonical, "rev-parse", `${f.head}^{tree}`),
    );
    expect(f.events().filter((e) => e.kind === "leased-cleanup")).toHaveLength(1);
    expect(f.events().filter((e) => e.kind === "unexpected-push")).toEqual([]);
    expect(
      f
        .events()
        .slice(before)
        .filter((e) => e.kind === "main-fetch"),
    ).toHaveLength(2);
    expect(existsSync(f.worktree)).toBe(false);
    expect(
      f.git(f.canonical, "for-each-ref", "--format=%(refname)", "refs/openclaw/pr-operation-locks"),
    ).toBe("");
    const outcome = f.git(f.canonical, "rev-parse", "refs/openclaw/pr-merge-outcomes/42");
    f.git(f.canonical, "update-ref", "-d", "refs/remotes/origin/main");
    for (const command of [
      ["merge-run", "42"],
      ["merge-complete", "42", outcome, "--confirmed-operator-completion"],
    ]) {
      const resumed = f.run(command);
      expect(resumed.status, resumed.stdout + resumed.stderr).toBe(0);
      expect(resumed.stdout).toContain("already complete for PR #42; no side effects.");
      expect(f.git(f.canonical, "rev-parse", "refs/openclaw/pr-merge-outcomes/42")).toBe(outcome);
      expect(existsSync(f.worktree)).toBe(false);
      for (const ref of [
        "pr-workflow-bindings",
        "pr-workflow-qualification",
        "pr-operation-locks",
      ]) {
        expect(f.git(f.canonical, "for-each-ref", `refs/openclaw/${ref}`)).toBe("");
      }
    }
    expect(f.events().filter((e) => e.kind === "leased-cleanup")).toHaveLength(1);
    expect(f.events().filter((e) => e.kind === "unexpected-push")).toEqual([]);
  });
  it.each([2, 3])(
    "releases the drained operation lock when checkpoint %s fails after preparation mutated state",
    (checkpoint) => {
      const f = fixture();
      f.configure({ failFetchAt: checkpoint });
      const result = f.run("prepare-run");
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("Released the operation lock for PR #42 after exit code 1");
      expect(existsSync(join(f.local, "prep-context.env"))).toBe(true);
      expect(existsSync(join(f.local, "gates.env"))).toBe(checkpoint === 3);
      expect(existsSync(join(f.local, "prep.env"))).toBe(false);
      expect(f.events().filter((e) => e.kind === "main-fetch")).toHaveLength(checkpoint);
      expect(f.git(f.canonical, "for-each-ref", "refs/openclaw/pr-operation-locks")).toBe("");
    },
  );

  it("refreshes gate and publication snapshots when a newly reviewed head rebuilds preparation", () => {
    const f = fixture();
    const prepare = f.run("prepare-run");
    expect(prepare.status, prepare.stdout + prepare.stderr).toBe(0);
    f.configure({ metadata: { ...f.metadata, headRefOid: f.sameTreeHead } });
    f.git(
      f.canonical,
      "push",
      "origin",
      `${f.sameTreeHead}:refs/heads/topic`,
      `${f.sameTreeHead}:refs/pull/42/head`,
    );
    f.git(f.worktree, "fetch", "origin", "refs/pull/42/head:refs/heads/pr-42");
    for (const artifact of ["pr-meta.env", "pr-meta.json", "review.json", "review.md"]) {
      const path = join(f.local, artifact);
      writeFileSync(path, readFileSync(path, "utf8").replaceAll(f.head, f.sameTreeHead));
    }
    const before = f.events().length;
    const result = f.run("prepare-push");
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("rerunning prepare gates before push");
    expect(
      f
        .events()
        .slice(before)
        .filter((e) => e.kind === "main-fetch"),
    ).toHaveLength(3);
    expect(readFileSync(join(f.local, "gates.env"), "utf8")).toContain(
      `HOSTED_GATES_TARGET_HEAD_SHA=${f.sameTreeHead}\n`,
    );
    expect(readFileSync(join(f.local, "prep.env"), "utf8")).toContain(
      `PREP_HEAD_SHA=${f.sameTreeHead}\n`,
    );
  });
  it("keeps nested preparation coherent and refreshes after hosted gates", () => {
    const f = fixture();
    f.configure({ moveAfterFirstFetch: true, moveAtGate: true });
    const result = f.run("prepare-run", "bash", f.worktree);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    const events = f.events();
    expect(events.filter((e) => e.kind === "fetched").map((e) => e.sha)).toEqual([
      f.main,
      f.movedMain,
      f.gateMain,
    ]);
    const gateCheckpoint = events.findIndex((e) => e.kind === "fetched" && e.sha === f.movedMain);
    const hostedGate = events.findIndex((e) => e.kind === "hosted-gate");
    expect(hostedGate).toBeGreaterThan(gateCheckpoint);
    const gateDecisions = events
      .slice(gateCheckpoint + 1, hostedGate)
      .filter((e) => e.kind === "git-decision")
      .map((e) => e.args);
    const gateBase = f.git(f.worktree, "merge-base", f.movedMain, f.head);
    expect(gateBase).toBe(f.main);
    expect(gateDecisions).toContainEqual(["merge-base", f.movedMain, f.head]);
    expect(gateDecisions).toContainEqual(["diff", "--name-only", gateBase, f.head]);
    const publicationCheckpoint = events.findIndex(
      (e) => e.kind === "fetched" && e.sha === f.gateMain,
    );
    expect(publicationCheckpoint).toBeGreaterThan(hostedGate);
    expect(
      events
        .slice(publicationCheckpoint + 1)
        .filter((e) => e.kind === "git-decision")
        .map((e) => e.args),
    ).toContainEqual(["merge-base", f.head, f.gateMain]);
    expect(f.git(f.worktree, "rev-parse", "HEAD")).toBe(f.head);
  });

  it("keeps hosted membership on the gate snapshot when the API base advances only in the remote", () => {
    const f = fixture();
    const remoteOnlyBase = f.git(
      f.origin,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit-tree",
      `${f.main}^{tree}`,
      "-p",
      f.main,
      "-m",
      "test: remote-only main advancement",
    );
    f.configure({ remoteOnlyBase });
    const result = f.run("prepare-run");
    const events = f.events();
    const baseRead = events.findIndex((e) => e.kind === "remote-only-base");
    expect(events[baseRead]).toEqual({
      kind: "remote-only-base",
      sha: remoteOnlyBase,
      localObject: false,
    });
    expect(
      events
        .slice(0, baseRead)
        .filter((e) => e.kind === "fetched")
        .map((e) => e.sha),
    ).toEqual([f.main, f.main]);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(events.filter((e) => e.kind === "fetched").map((e) => e.sha)).toEqual([
      f.main,
      f.main,
      remoteOnlyBase,
    ]);
    expect(readFileSync(join(f.local, "prep.env"), "utf8")).toContain(`PREP_HEAD_SHA=${f.head}\n`);
  });

  it.each(["review-checkout-main", "prepare-init"])(
    "%s preserves private FETCH_HEAD despite shared-ref writes and worktree origin/refmap overrides",
    (command) => {
      const f = fixture();
      const sharedFetchHead = join(f.canonical, ".git", "FETCH_HEAD");
      const readSharedFetchHead = () =>
        existsSync(sharedFetchHead) ? readFileSync(sharedFetchHead, "utf8") : null;
      const beforeSharedFetchHead = readSharedFetchHead();
      f.git(f.canonical, "remote", "set-url", "origin", "../origin.git");
      f.git(f.worktree, "config", "--worktree", "remote.origin.url", join(f.root, "wrong-origin"));
      f.git(
        f.worktree,
        "config",
        "--worktree",
        "remote.origin.fetch",
        "+refs/heads/movement:refs/remotes/origin/main",
      );
      f.git(f.canonical, "update-ref", "refs/heads/origin/main", f.movedMain);
      f.configure({ moveSharedAfterFetch: true });
      const result = f.run(command);
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(f.git(f.worktree, "rev-parse", "HEAD")).toBe(
        command === "prepare-init" ? f.head : f.main,
      );
      expect(f.git(f.worktree, "rev-parse", "FETCH_HEAD")).toBe(f.main);
      expect(readSharedFetchHead()).toBe(beforeSharedFetchHead);
      expect(f.events().filter((e) => e.kind === "fetched")).toEqual([
        { kind: "fetched", sha: f.main, shared: f.movedMain },
      ]);
      expect(f.git(f.canonical, "rev-parse", "refs/remotes/origin/main")).toBe(f.movedMain);
    },
  );

  it.each([
    { filter: "blob:none", smallIncluded: false, largeIncluded: false },
    { filter: "blob:limit=64", smallIncluded: true, largeIncluded: false },
    { filter: undefined, smallIncluded: true, largeIncluded: true },
  ])(
    "retains canonical fetch filtering ($filter) without changing Git config or shared checkpoints",
    ({ filter, smallIncluded, largeIncluded }) => {
      const f = createMainRefreshFixture(tempDirs.make("openclaw-pr-main-filter-"), {
        partialCloneFilter: filter,
      });
      symlinkSync(f.origin, join(f.root, "origin=filter.git"));
      f.git(f.canonical, "remote", "set-url", "origin", "../origin=filter.git");
      if (!filter) {
        f.git(f.canonical, "config", "remote.origin.promisor", "false");
        f.git(f.canonical, "config", "remote.origin.partialclonefilter", "blob:none");
      }
      f.git(f.worktree, "config", "--worktree", "remote.origin.url", join(f.root, "wrong-origin"));
      f.git(
        f.worktree,
        "config",
        "--worktree",
        "remote.origin.promisor",
        filter ? "false" : "true",
      );
      f.git(
        f.worktree,
        "config",
        "--worktree",
        "remote.origin.partialclonefilter",
        "blob:limit=1m",
      );
      f.git(
        f.worktree,
        "config",
        "--worktree",
        "remote.origin.fetch",
        "+refs/heads/topic:refs/remotes/origin/main",
      );
      const commonConfig = join(f.canonical, ".git", "config");
      const worktreeConfig = join(
        f.git(f.worktree, "rev-parse", "--absolute-git-dir"),
        "config.worktree",
      );
      const beforeConfig = [commonConfig, worktreeConfig].map((path) => readFileSync(path, "utf8"));
      const sharedFetchHead = join(f.canonical, ".git", "FETCH_HEAD");
      writeFileSync(sharedFetchHead, "unrelated shared checkpoint\n");
      const author = join(f.root, "author");
      f.git(f.origin, "worktree", "add", "--detach", author, f.main);
      f.git(author, "config", "user.name", "OpenClaw Test");
      f.git(author, "config", "user.email", "test@example.invalid");
      const localObjects = () =>
        f
          .git(f.canonical, "cat-file", "--batch-all-objects", "--batch-check=%(objectname)")
          .split("\n");
      let privateMain = "";
      let largeBlob = "";
      for (const phase of ["bootstrap", "main", "pr"]) {
        f.git(author, "checkout", "--detach", phase === "pr" ? f.head : f.main);
        writeFileSync(join(author, "small.txt"), `${phase}\n`);
        writeFileSync(join(author, "large.txt"), `${phase}\n`.repeat(1024));
        f.git(author, "add", "small.txt", "large.txt");
        f.git(author, "commit", "-qm", `test: remote ${phase} objects`);
        const head = f.git(author, "rev-parse", "HEAD");
        const smallBlob = f.git(author, "rev-parse", "HEAD:small.txt");
        largeBlob = f.git(author, "rev-parse", "HEAD:large.txt");
        f.git(
          f.origin,
          "update-ref",
          phase === "pr" ? "refs/heads/topic" : "refs/heads/main",
          head,
        );
        if (phase === "pr") {
          f.configure({ metadata: { ...f.metadata, headRefOid: head } });
        }
        const beforeObjects = localObjects();
        expect(beforeObjects).not.toContain(smallBlob);
        expect(beforeObjects).not.toContain(largeBlob);
        const command =
          phase === "bootstrap"
            ? "fetch_canonical_main refs/heads/temp/pr-42"
            : phase === "main"
              ? "cd .worktrees/pr-42\nrefresh_main_snapshot"
              : `cd .worktrees/pr-42\nfetch_pr_head 42 ${head} refs/heads/pr-42`;
        const result = f.shell(command);
        expect(result.status, result.stdout + result.stderr).toBe(0);
        if (phase === "pr") {
          f.configure({ failPrFetch: true });
          const reused = f.shell(command);
          expect(reused.status, reused.stdout + reused.stderr).toBe(0);
          f.configure({ failPrFetch: false });
        }
        const afterObjects = localObjects();
        expect(afterObjects.includes(smallBlob), `${phase} small blob`).toBe(smallIncluded);
        expect(afterObjects.includes(largeBlob), `${phase} large blob`).toBe(largeIncluded);
        if (phase === "main") {
          privateMain = head;
        } else {
          expect(
            f.git(
              f.canonical,
              "rev-parse",
              phase === "bootstrap" ? "refs/heads/temp/pr-42" : "refs/heads/pr-42",
            ),
          ).toBe(head);
        }
        if (privateMain) {
          expect(f.git(f.worktree, "rev-parse", "FETCH_HEAD")).toBe(privateMain);
        }
        expect(f.git(f.canonical, "rev-parse", "refs/remotes/origin/main")).toBe(f.main);
        expect(readFileSync(sharedFetchHead, "utf8")).toBe("unrelated shared checkpoint\n");
        expect([commonConfig, worktreeConfig].map((path) => readFileSync(path, "utf8"))).toEqual(
          beforeConfig,
        );
      }
      f.git(
        f.canonical,
        "fetch",
        "--no-auto-maintenance",
        "--no-tags",
        "--no-write-fetch-head",
        "../origin=filter.git",
        largeBlob,
      );
      expect(localObjects()).toContain(largeBlob);
    },
  );

  it("rejects unsupported local-only Git before acquiring a merge commit", () => {
    const f = fixture();
    f.configure({ unsupportedNoLazy: true });
    const before = f.events().length;
    const result = f.shell(
      `cd .worktrees/pr-42\nMERGE_REPO_URL=https://github.com/fixture/repo merge_outcome_require_commit ${f.main} main`,
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("requires Git with --no-lazy-fetch support");
    expect(
      f
        .events()
        .slice(before)
        .filter((event) => event.args?.some((arg) => arg === "cat-file" || arg === "fetch")),
    ).toEqual([]);
  });

  it("fetches pinned authoritative commits as promisor packs without a promisor history walk", () => {
    const f = createMainRefreshFixture(tempDirs.make("openclaw-pr-authoritative-filter-"), {
      partialCloneFilter: "blob:none",
    });
    const authority = join(f.root, "authority.git");
    f.git(f.root, "clone", "--bare", f.origin, authority);
    f.git(authority, "config", "uploadpack.allowFilter", "true");
    const author = join(f.root, "author");
    f.git(authority, "worktree", "add", "--detach", author, f.main);
    f.git(author, "config", "user.name", "OpenClaw Test");
    f.git(author, "config", "user.email", "test@example.invalid");
    writeFileSync(join(author, "authoritative.txt"), "authoritative\n");
    f.git(author, "add", "authoritative.txt");
    f.git(author, "commit", "-qm", "test: authoritative main");
    const commit = f.git(author, "rev-parse", "HEAD");
    const blob = f.git(author, "rev-parse", "HEAD:authoritative.txt");
    expect(() => f.git(f.origin, "cat-file", "-e", commit)).toThrow();
    const url = "https://github.com/authority/repo";
    f.git(f.canonical, "config", `url.${authority}.insteadOf`, url);

    const commonConfig = join(f.canonical, ".git", "config");
    const beforeConfig = readFileSync(commonConfig, "utf8");
    const sharedFetchHead = join(f.canonical, ".git", "FETCH_HEAD");
    writeFileSync(sharedFetchHead, "unrelated shared checkpoint\n");
    const trace = join(f.root, "git-trace");
    const result = f.shell(
      `cd .worktrees/pr-42\nMERGE_REPO_URL=${url} GIT_TRACE=${trace} merge_outcome_require_commit ${commit} main`,
    );
    expect(result.status, result.stdout + result.stderr).toBe(0);

    expect(readFileSync(trace, "utf8")).not.toContain("--exclude-promisor-objects");
    const objects = f.git(
      f.canonical,
      "cat-file",
      "--batch-all-objects",
      "--batch-check=%(objectname)",
    );
    expect(objects).toContain(commit);
    expect(objects).not.toContain(blob);
    expect(f.git(f.canonical, "rev-parse", "refs/remotes/origin/main")).toBe(f.main);
    expect(readFileSync(sharedFetchHead, "utf8")).toBe("unrelated shared checkpoint\n");
    expect(readFileSync(commonConfig, "utf8")).toBe(beforeConfig);
  });

  it.each(["baseline", "checked-out candidate"])(
    "sets up a review from %s without repeating entry or replacing same-head artifacts",
    (start) => {
      const f = fixture();
      f.git(f.canonical, "update-ref", "refs/heads/pr-42", f.head);
      if (start === "checked-out candidate") {
        f.git(f.worktree, "checkout", "-B", "pr-42", f.head);
      } else {
        f.git(f.worktree, "checkout", "--detach", f.main);
      }
      const reviewPath = join(f.local, "review.json");
      const existingReview = readFileSync(reviewPath, "utf8");

      const setup = f.run("review-setup");
      expect(setup.status, setup.stdout + setup.stderr).toBe(0);
      expect(f.git(f.worktree, "rev-parse", "HEAD")).toBe(f.head);
      expect(f.git(f.worktree, "branch", "--show-current")).toBe("");
      expect(readFileSync(join(f.local, "review-mode.env"), "utf8")).toContain("REVIEW_MODE=pr");
      expect(readFileSync(reviewPath, "utf8")).toBe(existingReview);
      expect(existsSync(join(f.local, "review-transition.json"))).toBe(false);
      expect(f.events().filter((event) => event.kind === "main-fetch")).toHaveLength(1);
      const commands = f.events().filter((event) => event.kind === "git-runtime");
      expect(commands.filter((event) => event.args?.includes("fetch"))).toHaveLength(1);
      const checkouts = commands.filter((event) => event.args?.[0] === "checkout");
      expect(checkouts).toHaveLength(1);
      expect(checkouts[0]?.args?.at(-1)).toBe(f.head);
    },
  );

  it.each(["canonical", "exported", "linked", "linked-exported"] as const)(
    "sets up a qualified existing review through the %s wrapper without matching packages",
    (route) => {
      const f = fixture();
      const exported = route === "exported" || route === "linked-exported";
      const from = route === "linked" || route === "linked-exported" ? f.worktree : f.canonical;
      rmSync(join(f.canonical, "node_modules"), { recursive: true, force: true });
      const stalePackage = join(f.canonical, "node_modules/@openclaw/fs-safe/package.json");
      const staleManifest = '{"name":"@openclaw/fs-safe","version":"0.0.0"}\n';
      if (exported) {
        mkdirSync(dirname(stalePackage), { recursive: true });
        writeFileSync(stalePackage, staleManifest);
        const wrapper = join(f.canonical, "scripts", "pr");
        if (route === "linked-exported") {
          rmSync(wrapper);
        } else {
          writeFileSync(wrapper, `${readFileSync(wrapper, "utf8")}\n# Local wrapper drift.\n`);
          f.git(f.canonical, "add", "scripts/pr");
          f.git(f.canonical, "commit", "-m", "test: park wrapper off the workflow anchor");
        }
      }
      f.enableReviewTests();
      const reviewPath = join(f.local, "review.json");
      const before = readFileSync(reviewPath, "utf8");

      f.env.OPENCLAW_PR_PHASE_TIMINGS = "1";
      f.env.LC_ALL = "C";
      const setup = f.run(["review-setup", "42", "--existing-only"], "bash", from);

      expect(setup.status, setup.stdout + setup.stderr).toBe(0);
      expect(setup.stderr).toMatch(/^openclaw-pr-timing phase=review-setup seconds=\d+\.\d{3}$/m);
      expect(f.git(f.canonical, "for-each-ref", "refs/openclaw/pr-operation-locks")).toBe("");
      expect(setup.stderr.includes("running wrapper code materialized")).toBe(exported);
      if (route === "linked") {
        expect(setup.stderr).toContain("running the canonical checkout's wrapper");
      }
      const firstFileLookup = f
        .events()
        .find(
          (event) =>
            event.kind === "gh" &&
            event.args?.includes("repos/fixture/repo/pulls/42/files?per_page=100"),
        );
      expect(firstFileLookup?.cwd).toBe(realpathSync(f.canonical));
      expect(f.git(f.worktree, "rev-parse", "HEAD")).toBe(f.head);
      expect(readFileSync(reviewPath, "utf8")).toBe(before);
      expect(f.events().filter((event) => event.kind === "pnpm")).toEqual([]);
      if (exported) {
        expect(readFileSync(stalePackage, "utf8")).toBe(staleManifest);
      } else {
        expect(existsSync(join(f.canonical, "node_modules"))).toBe(false);
      }
      expect(existsSync(join(f.root, "home", ".cache/openclaw/pr-dependencies/v3"))).toBe(false);
    },
  );

  it("refuses an older selected workflow before using the caller's existing-only capability", () => {
    const f = fixture();
    const legacy = join(f.root, "legacy-wrapper");
    f.git(f.canonical, "worktree", "add", "--detach", legacy, f.main);
    const wrapper = join(legacy, "scripts", "pr");
    writeFileSync(
      wrapper,
      readFileSync(wrapper, "utf8").replace("# PR_REVIEW_SETUP_EXISTING_ONLY_V1\n", ""),
    );
    f.git(legacy, "add", "scripts/pr");
    f.git(legacy, "commit", "-m", "test: remove existing-only capability from selected wrapper");
    const prior = f.git(legacy, "rev-parse", "HEAD");
    f.git(legacy, "push", "origin", `${prior}:refs/heads/main`);
    f.git(f.canonical, "update-ref", "refs/remotes/origin/main", prior);

    const setup = f.run(["--dev-wrapper", "review-setup", "42", "--existing-only"]);

    expect(setup.status).toBe(1);
    expect(setup.stderr).toContain("The selected PR workflow does not support");
    expect(f.git(f.canonical, "for-each-ref", "refs/openclaw/pr-workflow-bindings")).toBe("");
    expect(f.events().filter((event) => event.kind === "main-fetch")).toEqual([]);
  });

  it("refuses existing-only review without provisioning or binding a missing checkout", () => {
    const f = createMainRefreshFixture(tempDirs.make("openclaw-pr-existing-only-missing-"), {
      precreateWorktree: false,
    });

    const setup = f.run(["review-setup", "42", "--existing-only"]);

    expect(setup.status).toBe(1);
    expect(setup.stderr).toContain(
      "Existing-only review setup requires a registered PR #42 worktree",
    );
    expect(existsSync(f.worktree)).toBe(false);
    expect(f.git(f.canonical, "for-each-ref", "refs/openclaw/pr-workflow-bindings")).toBe("");
    expect(f.git(f.canonical, "for-each-ref", "refs/heads/temp/pr-42")).toBe("");
    expect(f.events().filter((event) => event.kind === "main-fetch")).toEqual([]);
  });

  it("does not provision when the qualified review worktree moves before checkout", () => {
    const f = fixture();
    const before = readFileSync(join(f.local, "review.json"), "utf8");
    f.configure({ moveReviewWorktreeOnMetadata: true });

    const setup = f.run(["review-setup", "42", "--existing-only"]);

    expect(setup.status).toBe(1);
    expect(setup.stderr).toContain("could not verify that the PR #42 checkout remained unchanged");
    expect(existsSync(f.worktree)).toBe(false);
    expect(readFileSync(join(f.root, "moved-review", ".local", "review.json"), "utf8")).toBe(
      before,
    );
    expect(f.git(f.canonical, "for-each-ref", "refs/heads/temp/pr-42")).toBe("");
    expect(f.events().filter((event) => event.kind === "main-fetch")).toEqual([]);
  });

  it("refuses warm review checkout when the locked presence check fails", () => {
    const f = fixture();
    const reviewPath = join(f.local, "review.json");
    const before = readFileSync(reviewPath, "utf8");
    const probe = join(f.root, "present-probe");
    f.env.FIXTURE_JQ = execFileSync("which", ["jq"], { encoding: "utf8" }).trim();
    f.env.FIXTURE_PRESENT_PROBE = probe;
    writeFileSync(
      join(f.root, "bin", "jq"),
      `#!/bin/sh
if [ "$#" -eq 2 ] && [ "$1" = -e ] && [ "$2" = .present ]; then
  if [ -f "$FIXTURE_PRESENT_PROBE" ]; then
    echo refused >> "$FIXTURE_PRESENT_PROBE"
    exit 2
  fi
  echo checked > "$FIXTURE_PRESENT_PROBE"
fi
exec "$FIXTURE_JQ" "$@"
`,
      { mode: 0o755 },
    );

    const setup = f.run(["review-setup", "42", "--existing-only"]);

    expect(readFileSync(probe, "utf8")).toBe("checked\nrefused\n");
    expect(setup.status).toBe(1);
    expect(setup.stderr).toContain("could not verify that the PR #42 checkout remained unchanged");
    expect(setup.stdout).not.toContain("Removing exact stale PR worktree");
    expect(f.events().filter((event) => event.kind === "main-fetch")).toEqual([]);
    expect(f.git(f.canonical, "for-each-ref", "refs/heads/temp/pr-42")).toBe("");
    expect(f.git(f.worktree, "rev-parse", "HEAD")).toBe(f.head);
    expect(readFileSync(reviewPath, "utf8")).toBe(before);
    expectWorkflowBinding(f, f.main);
  });

  it("refuses to stamp a candidate that changes during review setup checkout", () => {
    const f = fixture();
    const reviewPath = join(f.local, "review.json");
    const metaPath = join(f.local, "pr-meta.json");
    const existingReview = readFileSync(reviewPath, "utf8");
    const existingMetadata = readFileSync(metaPath, "utf8");
    f.configure({ prHeadDriftsAfterCheckout: true });

    const setup = f.run("review-setup");
    expect(setup.status).toBe(1);
    expect(setup.stdout + setup.stderr).toContain("PR head changed while collecting file metadata");
    expect(readFileSync(reviewPath, "utf8")).toBe(existingReview);
    expect(readFileSync(metaPath, "utf8")).toBe(existingMetadata);
  });

  it("records the selected baseline and candidate without losing fresh private main checkpoints", () => {
    const f = fixture();
    f.enableReviewTests();
    expect(f.run("review-checkout-main").status).toBe(0);
    f.git(f.origin, "update-ref", "refs/heads/main", f.movedMain);
    const result = f.run(["review-tests", "42", "src/subject.test.ts"]);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("review tests passed and were observed in output");
    expect(f.git(f.worktree, "rev-parse", "HEAD")).toBe(f.main);
    expect(f.git(f.worktree, "rev-parse", "FETCH_HEAD")).toBe(f.movedMain);
    const stampPath = join(f.local, "review-tests.env");
    const baselineProof = readFileSync(stampPath, "utf8");
    for (const field of [
      "REVIEW_TEST_PR_NUMBER=42",
      `REVIEW_TEST_BASELINE_SHA=${f.main}`,
      `REVIEW_TEST_MAIN_CHECKPOINT_SHA=${f.movedMain}`,
      `REVIEW_TEST_CANDIDATE_SHA=${f.head}`,
      `REVIEW_TEST_HEAD_SHA=${f.main}`,
      "REVIEW_TEST_MODE=main",
    ]) {
      expect(baselineProof).toContain(`${field}\n`);
    }

    const checkout = f.run("review-checkout-pr");
    expect(checkout.status, checkout.stdout + checkout.stderr).toBe(0);
    expect(readFileSync(stampPath, "utf8")).toBe(baselineProof);
    expect(readFileSync(join(f.local, "review-mode.env"), "utf8")).not.toContain(
      "REVIEW_BASELINE_SHA=",
    );
    const candidate = f.run(["review-tests", "42", "src/subject.test.ts"]);
    expect(candidate.status, candidate.stdout + candidate.stderr).toBe(0);
    const candidateProof = readFileSync(stampPath, "utf8");
    for (const field of [
      "REVIEW_TEST_PR_NUMBER=42",
      `REVIEW_TEST_MAIN_CHECKPOINT_SHA=${f.movedMain}`,
      `REVIEW_TEST_CANDIDATE_SHA=${f.head}`,
      `REVIEW_TEST_HEAD_SHA=${f.head}`,
      "REVIEW_TEST_MODE=pr",
    ]) {
      expect(candidateProof).toContain(`${field}\n`);
    }
    expect(candidateProof).not.toContain("REVIEW_TEST_BASELINE_SHA=");
    expect(
      f.events().filter((event) => event.kind === "pnpm" && event.args?.[0] === "test"),
    ).toEqual([
      { kind: "pnpm", args: ["test", "--", "src/subject.test.ts"] },
      { kind: "pnpm", args: ["test", "--", "src/subject.test.ts"] },
    ]);
  });

  it.each(["missing", "malformed", "inherited", "wrong-pr", "noncommit", "head-mismatch"])(
    "rejects a %s main-baseline receipt before package commands or evidence writes",
    (fault) => {
      const f = fixture();
      f.enableReviewTests();
      expect(f.shell("review_checkout_main 42").status).toBe(0);
      const modePath = join(f.local, "review-mode.env");
      let mode = readFileSync(modePath, "utf8");
      if (fault === "missing" || fault === "inherited") {
        mode = mode.replace(/^REVIEW_(PR_NUMBER|BASELINE_SHA)=.*\n/gm, "");
        if (fault === "inherited") {
          f.env.REVIEW_PR_NUMBER = "42";
          f.env.REVIEW_BASELINE_SHA = f.main;
        }
      } else if (fault === "wrong-pr") {
        mode = mode.replace("REVIEW_PR_NUMBER=42", "REVIEW_PR_NUMBER=43");
      } else {
        const baseline =
          fault === "malformed"
            ? "not-a-commit"
            : fault === "noncommit"
              ? f.git(f.worktree, "rev-parse", `${f.main}^{tree}`)
              : f.movedMain;
        mode = mode.replace(f.main, baseline);
      }
      writeFileSync(modePath, mode);
      const stampPath = join(f.local, "review-tests.env");
      writeFileSync(stampPath, "previous test evidence\n");
      const result = f.run(["review-tests", "42", "src/subject.test.ts"]);
      expect(result.status, result.stdout + result.stderr).not.toBe(0);
      expect(result.stdout).toContain(
        fault === "head-mismatch"
          ? "expected HEAD at recorded main baseline"
          : "invalid main-baseline receipt",
      );
      expect(f.events().filter((event) => event.kind === "pnpm")).toEqual([]);
      expect(readFileSync(stampPath, "utf8")).toBe("previous test evidence\n");
      expect(f.git(f.worktree, "rev-parse", "HEAD")).toBe(f.main);
    },
  );

  it.each(
    (["main", "pr"] as const).flatMap((mode) =>
      ["missing", "malformed", "inherited", "mismatched", "noncommit"].map((fault) => ({
        mode,
        fault,
      })),
    ),
  )("rejects $fault candidate identity in $mode test mode", ({ mode, fault }) => {
    const f = fixture();
    f.enableReviewTests();
    if (mode === "main") {
      expect(f.shell("review_checkout_main 42").status).toBe(0);
    }
    const metaPath = join(f.local, "pr-meta.env");
    let meta = readFileSync(metaPath, "utf8");
    if (fault === "missing" || fault === "inherited") {
      meta = meta.replace(/^PR_HEAD_SHA=.*\n/m, "");
      if (fault === "inherited") {
        f.env.PR_HEAD_SHA = f.head;
      }
    } else if (fault === "malformed") {
      meta = meta.replace(f.head, "not-a-commit");
    } else {
      const candidate =
        fault === "noncommit" ? f.git(f.worktree, "rev-parse", `${f.head}^{tree}`) : f.sameTreeHead;
      writeFileSync(
        join(f.local, "pr-meta.json"),
        JSON.stringify({ ...f.metadata, headRefOid: candidate }),
      );
      if (fault === "noncommit") {
        meta = meta.replace(f.head, candidate);
      }
    }
    writeFileSync(metaPath, meta);
    const result = f.run(["review-tests", "42", "src/subject.test.ts"]);
    expect(result.status, result.stdout + result.stderr).not.toBe(0);
    expect(result.stdout).toContain("invalid or mismatched candidate identity");
    expect(f.events().filter((event) => event.kind === "pnpm")).toEqual([]);
    expect(existsSync(join(f.local, "review-tests.env"))).toBe(false);
  });

  it("does not inherit a missing review mode", () => {
    const f = fixture();
    f.enableReviewTests();
    writeFileSync(join(f.local, "review-mode.env"), "REVIEW_MODE_SET_AT=2026-01-01T00:00:00Z\n");
    f.env.REVIEW_MODE = "pr";
    const result = f.run(["review-tests", "42", "src/subject.test.ts"]);
    expect(result.status, result.stdout + result.stderr).not.toBe(0);
    expect(result.stdout).toContain("unknown review mode");
    expect(f.events().filter((event) => event.kind === "pnpm")).toEqual([]);
    expect(existsSync(join(f.local, "review-tests.env"))).toBe(false);
  });

  it.each([
    { command: "review_checkout_main", field: "REVIEW_MODE" },
    { command: "review_checkout_pr", field: "REVIEW_MODE" },
    { command: "review_tests", field: "REVIEW_TESTS_AT" },
    { command: "review_tests", field: "REVIEW_TEST_BASELINE_SHA" },
  ])("propagates $field write failure from $command under an OR-list", ({ command, field }) => {
    const f = fixture();
    if (command === "review_tests") {
      f.enableReviewTests();
      expect(f.shell("review_checkout_main 42").status).toBe(0);
    }
    const result = f.shell(`
printf() {
  if [ "\${2:-}" = ${field} ]; then
    echo 'injected review receipt write failure' >&2
    return 73
  fi
  builtin printf "$@"
}
${command} 42${command === "review_tests" ? " src/subject.test.ts" : ""} || exit 1
echo UNEXPECTED_SUCCESS
`);
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stderr).toContain("injected review receipt write failure");
    expect(result.stdout).not.toContain("review mode set to");
    expect(result.stdout).not.toContain("review tests passed and were observed in output");
    expect(result.stdout).not.toContain("UNEXPECTED_SUCCESS");
  });

  it("preserves foreign checkout-hook changes when cold review initialization requests a reset", () => {
    const f = fixture();
    f.git(f.canonical, "worktree", "remove", "--force", f.worktree);
    const hooks = join(f.canonical, ".git", "hooks");
    writeFileSync(
      join(hooks, "post-checkout"),
      "#!/bin/sh\nprintf 'foreign checkout-hook change\\n' > src/subject.ts\n",
      { mode: 0o755 },
    );
    f.git(f.canonical, "config", "core.hooksPath", hooks);
    const result = f.run("review-init");
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stderr).toContain("foreign state blocks a new transition");
    expect(f.git(f.worktree, "status", "--short")).toBe("M src/subject.ts");
    expect(readFileSync(join(f.worktree, "src/subject.ts"), "utf8")).toBe(
      "foreign checkout-hook change\n",
    );
    expect(f.git(f.canonical, "status", "--short")).toBe("");
  });

  it("uses the private checkpoint after an uninterrupted cold bootstrap while main moves", () => {
    const f = fixture();
    f.git(f.canonical, "worktree", "remove", "--force", f.worktree);
    f.git(f.canonical, "checkout", "--detach", f.head);
    f.git(f.canonical, "update-ref", "-d", "refs/remotes/origin/main");
    f.configure({ moveAfterFirstFetch: true });
    f.env.OPENCLAW_PR_PHASE_TIMINGS = "1";
    f.env.LC_ALL = "C";
    const result = f.run("review-checkout-main");
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).not.toContain("openclaw-pr-timing");
    const phases = Array.from(
      result.stderr.matchAll(/^openclaw-pr-timing phase=(\S+) seconds=\d+\.\d{3}$/gm),
      ([, phase]) => phase,
    ).filter((phase): phase is string => phase !== undefined);
    const expected = [
      "workflow-selection",
      "dependency-collection",
      "operation-lock",
      "github-auth",
      "workflow-qualification",
      "review-checkout-main",
    ];
    expect([...new Set(phases)].filter((phase) => expected.includes(phase))).toEqual(expected);
    expect(
      f
        .events()
        .filter((e) => e.kind === "fetched")
        .map((e) => e.sha),
    ).toEqual([f.main, f.movedMain, f.movedMain]);
    expect(f.git(f.worktree, "rev-parse", "HEAD")).toBe(f.movedMain);
    expect(f.git(f.worktree, "status", "--porcelain")).toBe("");
    expect(f.git(f.canonical, "rev-parse", "HEAD")).toBe(f.head);
    expect(existsSync(join(f.local, "pr-meta.env"))).toBe(false);
    const mode = readFileSync(join(f.local, "review-mode.env"), "utf8");
    expect(mode).toContain("REVIEW_PR_NUMBER=42\n");
    expect(mode).toContain(`REVIEW_BASELINE_SHA=${f.movedMain}\n`);
    expectWorkflowBinding(f, f.main);
    expect(f.git(f.canonical, "for-each-ref", "refs/remotes/origin/main")).toBe("");
  });

  it.each([
    { phase: "qualification", fetchNumber: 1 },
    { phase: "bootstrap", fetchNumber: 2 },
    { phase: "private", fetchNumber: 3 },
  ])(
    "provisions without a local main anchor and retries cold $phase fetch failure",
    ({ fetchNumber }) => {
      const f = fixture();
      f.git(f.canonical, "worktree", "remove", "--force", f.worktree);
      f.git(f.canonical, "update-ref", "-d", "refs/remotes/origin/main");
      f.configure({ failFetchAt: fetchNumber });
      const failed = f.run("review-checkout-main");
      const diagnostic = `stdout:\n${failed.stdout.slice(-4000)}\nstderr:\n${failed.stderr.slice(-4000)}`;
      expect(failed.status, diagnostic).not.toBe(0);
      expect(failed.stderr, diagnostic).toContain("fatal: injected main fetch failure");
      expect(existsSync(f.worktree), diagnostic).toBe(fetchNumber === 3);
      const admitted = fetchNumber > 1 ? expectWorkflowBinding(f, f.main) : undefined;
      if (fetchNumber === 3) {
        f.assertPrivateHandoffVerified();
        expect(f.git(f.worktree, "symbolic-ref", "HEAD")).toBe("refs/heads/temp/pr-42");
        expect(f.git(f.canonical, "rev-parse", "refs/heads/temp/pr-42")).toBe(f.main);
        expect(f.git(f.worktree, "write-tree")).toBe(
          f.git(f.canonical, "rev-parse", `${f.main}^{tree}`),
        );
        expect(f.git(f.worktree, "status", "--porcelain")).toBe("");
      }
      expect(failed.stderr).toContain("Released the operation lock for PR #42");
      expect(f.git(f.canonical, "for-each-ref", "refs/openclaw/pr-operation-locks")).toBe("");
      f.configure({ failFetchAt: 0 });
      const result = f.run("review-checkout-main");
      expect(result.status, result.stdout + result.stderr).toBe(0);
      f.assertPrivateHandoffVerified();
      expect(f.git(f.worktree, "rev-parse", "HEAD")).toBe(f.main);
      expect(f.git(f.canonical, "rev-parse", "HEAD")).toBe(f.main);
      const binding = expectWorkflowBinding(f, f.main);
      if (admitted) {
        expect(binding).toBe(admitted);
      }
    },
  );

  it("qualifies an existing cold worktree without replacing it and reuses its binding", () => {
    const f = fixture();
    const gitDir = f.git(f.worktree, "rev-parse", "--absolute-git-dir");
    const identities = () =>
      [f.worktree, gitDir].map((path) => {
        const { dev, ino } = statSync(path);
        return { dev, ino };
      });
    const original = identities();
    const before = f.git(f.worktree, "write-tree");
    f.git(f.canonical, "update-ref", "-d", "refs/remotes/origin/main");
    f.configure({ failFetchAt: 1 });
    const failed = f.run("review-checkout-main");
    expect(failed.status, failed.stdout + failed.stderr).not.toBe(0);
    expect(failed.stderr).toContain("fatal: injected main fetch failure");
    expect(identities()).toEqual(original);
    expect(f.git(f.worktree, "write-tree")).toBe(before);
    expect(f.git(f.worktree, "rev-parse", "HEAD")).toBe(f.head);
    expect(f.git(f.canonical, "for-each-ref", "refs/openclaw/pr-workflow-bindings")).toBe("");
    f.configure({ failFetchAt: 0 });
    f.env.OPENCLAW_PR_PHASE_TIMINGS = "1";
    f.env.LC_ALL = "C";
    const first = f.run("review-checkout-main");
    expect(first.status, first.stdout + first.stderr).toBe(0);
    for (const phase of ["git-fetch", "git-restore", "git-checkout"]) {
      expect(first.stderr).toContain(`openclaw-pr-timing phase=${phase} seconds=`);
    }
    expect(first.stdout).not.toContain("openclaw-pr-timing");
    const binding = expectWorkflowBinding(f, f.main);
    const second = f.run("review-checkout-main");
    expect(second.status, second.stdout + second.stderr).toBe(0);
    expect(expectWorkflowBinding(f, f.main)).toBe(binding);
    expect(f.git(f.worktree, "rev-parse", "--absolute-git-dir")).toBe(gitDir);
    expect(identities()).toEqual(original);
    expect(f.git(f.worktree, "rev-parse", "HEAD")).toBe(f.main);
    expect(f.git(f.worktree, "status", "--porcelain")).toBe("");
  });

  it("refuses cold admission when the canonical wrapper differs from fetched main", () => {
    const f = fixture();
    const review = join(f.canonical, "scripts/pr-lib/review.sh");
    writeFileSync(review, `${readFileSync(review, "utf8")}\n# Unadmitted canonical change.\n`);
    f.git(f.canonical, "add", "scripts/pr-lib/review.sh");
    f.git(f.canonical, "commit", "-m", "test: unadmitted workflow change");
    f.git(f.canonical, "update-ref", "-d", "refs/remotes/origin/main");
    const before = f.git(f.worktree, "write-tree");
    const result = f.run("review-checkout-main");
    expect(result.status, result.stdout + result.stderr).not.toBe(0);
    expect(result.stderr).toContain(
      "Cold workflow source differs from the running canonical wrapper",
    );
    expect(f.events().filter((e) => e.kind === "main-fetch")).toHaveLength(1);
    expect(f.git(f.worktree, "write-tree")).toBe(before);
    expect(f.git(f.worktree, "rev-parse", "HEAD")).toBe(f.head);
    expect(f.git(f.canonical, "for-each-ref", "refs/openclaw/pr-workflow-bindings")).toBe("");
    expect(
      f.git(
        f.canonical,
        "for-each-ref",
        "--format=%(objectname)",
        "refs/openclaw/pr-workflow-qualification/42",
      ),
    ).toBe(f.main);
  });

  it("rejects a later uninjected provisioner despite an earlier valid receipt", () => {
    const f = fixture();
    f.git(f.canonical, "worktree", "remove", "--force", f.worktree);
    const first = f.run("review-checkout-main");
    expect(first.status, first.stdout + first.stderr).toBe(0);
    f.assertPrivateHandoffVerified();

    f.git(f.canonical, "worktree", "remove", "--force", f.worktree);
    const nodeOptions = f.env.NODE_OPTIONS;
    delete f.env.NODE_OPTIONS;
    try {
      const second = f.run("review-checkout-main");
      expect(second.status, second.stdout + second.stderr).not.toBe(0);
      expect(second.stderr).toContain("Missing private handoff preload");
      expect(existsSync(f.worktree)).toBe(false);
      expect(() => f.assertPrivateHandoffVerified()).toThrow(
        "not every launched provisioner received its private store",
      );
    } finally {
      f.env.NODE_OPTIONS = nodeOptions;
    }
    expect(f.git(f.canonical, "for-each-ref", "refs/openclaw/pr-operation-locks")).toBe("");
  });

  it("invalidates the previous snapshot when the same operation provisions a new worktree", () => {
    const f = fixture();
    f.configure({ moveAfterFirstFetch: true });
    const result = f.shell(
      `
acquire_pr_operation_lock 42
enter_worktree 42 false
printf 'first=%s\\n' "$PR_MAIN_SHA"
cd "$(repo_root)"
git worktree remove --force .worktrees/pr-42
enter_worktree 42 false
printf 'replacement=%s\\n' "$PR_MAIN_SHA"
`,
      { supervised: true },
    );
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain(`first=${f.main}\n`);
    expect(result.stdout).toContain(`replacement=${f.movedMain}\n`);
    expect(
      f
        .events()
        .filter((e) => e.kind === "fetched")
        .map((e) => e.sha),
    ).toEqual([f.main, f.movedMain, f.movedMain]);
    expect(f.git(f.worktree, "rev-parse", "HEAD")).toBe(f.movedMain);
    expect(
      f.git(f.canonical, "for-each-ref", "--format=%(refname)", "refs/openclaw/pr-operation-locks"),
    ).toBe("");
  });

  it.each([
    { phase: "qualification", fetchNumber: 1 },
    { phase: "bootstrap", fetchNumber: 2 },
    { phase: "private", fetchNumber: 3 },
  ])(
    "recovers cold $phase fetch interruption through the native exact owner",
    async ({ fetchNumber }) => {
      const f = fixture();
      f.git(f.canonical, "worktree", "remove", "--force", f.worktree);
      f.git(f.canonical, "checkout", "--detach", f.head);
      f.git(f.canonical, "update-ref", "-d", "refs/remotes/origin/main");
      f.git(f.canonical, "update-ref", "refs/heads/origin/main", f.head);
      const readyPath = join(f.root, "fetch-ready.fifo");
      const holdPath = join(f.root, "fetch-hold.fifo");
      execFileSync("mkfifo", [readyPath, holdPath]);
      f.env.OPENCLAW_TEST_FETCH_READY = readyPath;
      f.env.OPENCLAW_TEST_FETCH_HOLD = holdPath;
      writeFileSync(
        join(f.root, "hold-upload-pack"),
        `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\t%s\\n' "$$" "$(ps -o pgid= -p "$$")" > "$OPENCLAW_TEST_FETCH_READY"
read -r release < "$OPENCLAW_TEST_FETCH_HOLD"
`,
        { mode: 0o755 },
      );
      f.configure({ pauseFetchAt: fetchNumber });
      const reader = createReadStream(readyPath, { encoding: "utf8" });
      const ready = new Promise<string>((resolve, reject) => {
        let data = "";
        reader.on("data", (chunk) => {
          data += chunk.toString();
          const newline = data.indexOf("\n");
          if (newline >= 0) {
            resolve(data.slice(0, newline));
          }
        });
        reader.once("error", reject);
      });
      const controller = spawn(
        "bash",
        [join(f.canonical, "scripts/pr"), "review-checkout-main", "42"],
        {
          cwd: f.canonical,
          env: f.env,
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let stdout = "",
        stderr = "";
      controller.stdout.on("data", (chunk) => {
        stdout += chunk;
      });
      controller.stderr.on("data", (chunk) => {
        stderr += chunk;
      });
      const exited = new Promise<number | null>((resolve, reject) => {
        controller.once("error", reject);
        controller.once("close", resolve);
      });
      const lockRef = "refs/openclaw/pr-operation-locks/42";
      const ownerFields = (oid: string) =>
        Object.fromEntries(
          f
            .git(f.canonical, "cat-file", "blob", oid)
            .split("\n")
            .map((line) => line.split("=")),
        );
      try {
        const handshake = await Promise.race([
          ready,
          exited.then((code) => {
            throw new Error(`Exited before fetch readiness: ${code}\n${stdout}${stderr}`);
          }),
        ]);
        const [uploadPid, uploadPgid] = handshake.split("\t").map(Number);
        const owner = f.git(f.canonical, "rev-parse", lockRef);
        const fields = ownerFields(owner);
        expect(uploadPid).toBeGreaterThan(1);
        expect(Number(fields.supervisor_pid)).toBe(controller.pid);
        expect(Number(fields.pgid)).toBe(uploadPgid);
        const initializedTree = existsSync(f.worktree)
          ? f.git(f.worktree, "write-tree")
          : undefined;
        const indexExists =
          existsSync(f.worktree) &&
          existsSync(join(f.git(f.worktree, "rev-parse", "--absolute-git-dir"), "index"));
        f.git(f.origin, "update-ref", "refs/heads/main", f.movedMain);
        controller.kill("SIGTERM");
        expect(await exited, stdout + stderr).toBe(143);
        expect(f.git(f.canonical, "rev-parse", lockRef)).toBe(owner);
        expect(stderr).toContain(`lock-recover 42 ${owner} --confirmed-no-running-tools`);
        recoverFixtureLock(f, owner);
        f.configure({ pauseFetchAt: 0 });
        const retry = f.run("review-checkout-main");
        const retryOwner = f.git(f.canonical, "for-each-ref", "--format=%(objectname)", lockRef);
        if (retryOwner) {
          recoverFixtureLock(f, retryOwner);
        }
        expect(retry.status, retry.stdout + retry.stderr).toBe(0);
        expect(initializedTree).toBe(
          fetchNumber < 3 ? undefined : f.git(f.canonical, "rev-parse", `${f.main}^{tree}`),
        );
        expect(indexExists).toBe(fetchNumber === 3);
        expect(f.git(f.worktree, "rev-parse", "HEAD")).toBe(f.movedMain);
        expect(f.git(f.worktree, "status", "--porcelain")).toBe("");
        expect(f.git(f.canonical, "rev-parse", "HEAD")).toBe(f.head);
      } finally {
        if (controller.exitCode === null && controller.signalCode === null) {
          controller.kill("SIGTERM");
        }
        await exited;
        const fd = openSync(readyPath, constants.O_RDWR);
        writeSync(fd, "\n");
        closeSync(fd);
        reader.destroy();
      }
    },
  );

  it.each(["metadata", "fetched", "branch"] as const)(
    "rejects changed exact PR identity at %s before preparation stamps",
    (boundary) => {
      const f = fixture();
      expect(f.git(f.canonical, "rev-parse", `${f.head}^{tree}`)).toBe(
        f.git(f.canonical, "rev-parse", `${f.sameTreeHead}^{tree}`),
      );
      if (boundary === "metadata") {
        f.configure({ metadata: { ...f.metadata, headRefOid: f.sameTreeHead } });
      }
      if (boundary === "branch") {
        f.configure({ metadata: { ...f.metadata, headRefName: "renamed" } });
      }
      if (boundary === "fetched") {
        f.configure({ wrongPrAcquisition: true });
      }
      const result = f.run("prepare-run");
      expect(result.status, result.stdout + result.stderr).not.toBe(0);
      expect(result.stdout + result.stderr).toContain(
        boundary === "branch" ? "PR head branch changed" : "PR head changed",
      );
      expect(existsSync(join(f.local, "prep-context.env"))).toBe(false);
      expect(existsSync(join(f.local, "prep.env"))).toBe(false);
      expect(f.git(f.worktree, "rev-parse", "HEAD")).toBe(f.head);
      expect(f.git(f.worktree, "status", "--porcelain")).toBe("");
      expect(f.events().some((e) => e.kind === "hosted-gate")).toBe(false);
    },
  );

  it.each([false, true])(
    "refreshes after CI and required checks with strict drift=%s",
    (strict) => {
      const f = fixture();
      f.seedPreparedMerge();
      writeFileSync(join(f.local, "gates.env"), "GATES_MODE=full\n");
      f.configure({ moveAtCi: true });
      if (strict) {
        f.env.OPENCLAW_PR_STRICT_DRIFT = "1";
      }
      const before = f.events().length;
      const result = f.run("merge-verify");
      expect(result.status, result.stdout + result.stderr).toBe(strict ? 1 : 0);
      expect(result.stdout).toContain(
        strict
          ? "Merge verify failed: mainline drift is relevant to this PR. Integrate the latest origin/main into the PR branch, push it, then review and prepare the new head for PR #42."
          : "WARNING — mainline drift",
      );
      const events = f.events().slice(before);
      expect(events.filter((e) => e.kind === "fetched").map((e) => e.sha)).toEqual([
        f.main,
        f.movedMain,
      ]);
      const checks = events.findIndex((e) => e.kind === "required-checks");
      expect(events.findIndex((e) => e.kind === "ci-completed")).toBeLessThan(checks);
      expect(events.findLastIndex((e) => e.kind === "main-fetch")).toBeGreaterThan(checks);
    },
  );

  it.each([
    {
      name: "exact punctuation and case overlaps",
      preparedPaths: ["src/A-file.ts", "src/a_file.ts", "src/Mixed.Case.ts"],
      mainPaths: ["src/A-file.ts", "src/a_file.ts", "src/Mixed.Case.ts"],
      overlaps: ["src/A-file.ts", "src/Mixed.Case.ts", "src/a_file.ts"],
    },
    {
      name: "case-only nonmatches",
      preparedPaths: ["src/Case-file.ts"],
      mainPaths: ["src/case-file.ts"],
      overlaps: [],
    },
  ])(
    "evaluates $name in C locale without changing its caller",
    ({ preparedPaths, mainPaths, overlaps }) => {
      const f = fixture();
      const commitPaths = (base: string, paths: string[], label: string) => {
        f.git(f.canonical, "checkout", "--detach", base);
        for (const path of paths) {
          writeFileSync(join(f.canonical, path), `${label}\n`);
        }
        f.git(f.canonical, "add", "--", ...paths);
        f.git(f.canonical, "commit", "-qm", label);
        return f.git(f.canonical, "rev-parse", "HEAD");
      };
      const preparedHead = commitPaths(f.head, preparedPaths, "test: prepared paths");
      const incomingMain = commitPaths(f.main, mainPaths, "test: incoming paths");
      f.git(
        f.canonical,
        "push",
        "origin",
        `${preparedHead}:refs/heads/topic`,
        `${preparedHead}:refs/pull/42/head`,
        `${incomingMain}:refs/heads/main`,
      );
      f.git(f.canonical, "checkout", "--detach", f.main);
      f.git(f.worktree, "checkout", "--detach", preparedHead);
      f.configure({ metadata: { ...f.metadata, headRefOid: preparedHead } });
      for (const artifact of ["pr-meta.json", "pr-meta.env", "review.json", "review.md"]) {
        const path = join(f.local, artifact);
        writeFileSync(path, readFileSync(path, "utf8").replaceAll(f.head, preparedHead));
      }
      const prepared = f.run("prepare-run");
      expect(prepared.status, prepared.stdout + prepared.stderr).toBe(0);
      const trace = join(f.root, "drift-locales.log");
      f.env.LC_ALL = "en_US.UTF-8";
      f.env.DRIFT_LOCALE_TRACE = trace;
      for (const command of ["sort", "comm"]) {
        const realCommand = `DRIFT_REAL_${command.toUpperCase()}`;
        f.env[realCommand] = execFileSync("which", [command], { encoding: "utf8" }).trim();
        writeFileSync(
          join(f.root, "bin", command),
          `#!/bin/sh
if [ "\${DRIFT_LOCALE_PROBE:-}" = 1 ]; then
printf '%s\\t%s\\n' '${command}' "\${LC_ALL:-}" >> "$DRIFT_LOCALE_TRACE"
fi
LC_ALL=C exec "$${realCommand}" "$@"
`,
          { mode: 0o755 },
        );
      }
      const result = f.shell(`
eval "$(declare -f mainline_drift_requires_sync | sed '1s/mainline_drift_requires_sync/evaluate_actual_drift/')"
mainline_drift_requires_sync() {
  local DRIFT_LOCALE_PROBE=1
  export DRIFT_LOCALE_PROBE
  evaluate_actual_drift "$@"
}
merge_verify 42 '{"replacementHead":"","autoMergeRequested":false,"observation":null,"qualifiedRefusal":false}' || exit 1
printf 'caller-locale=%s\\n' "$LC_ALL"
`);
      const output = result.stdout + result.stderr;
      expect(result.status, output).toBe(0);
      expect(output).toContain("caller-locale=en_US.UTF-8\n");
      expect(output).not.toContain("Mainline files touching merge-critical infrastructure");
      if (overlaps.length > 0) {
        expect(output).toContain(
          `Mainline files overlapping prepared files (${overlaps.length}):\n${overlaps.map((path) => `  - ${path}`).join("\n")}\n`,
        );
        expect(output).toContain("WARNING — mainline drift");
      } else {
        expect(output).not.toContain("Mainline files overlapping prepared files");
        expect(output).toContain("because behind-main drift is unrelated");
      }
      expect(existsSync(join(f.local, "merge-output.log"))).toBe(false);
      expect(f.events().some((event) => event.kind === "gh" && event.args?.includes("merge"))).toBe(
        false,
      );
      expect(
        f.git(
          f.canonical,
          "for-each-ref",
          "--format=%(refname)",
          "refs/openclaw/pr-merge-outcomes/42",
        ),
      ).toBe("");
      expect(f.git(f.origin, "rev-parse", "refs/heads/main")).toBe(incomingMain);
      expect(readFileSync(trace, "utf8").trim().split("\n")).toEqual([
        "sort\tC",
        "sort\tC",
        "comm\tC",
      ]);
    },
  );

  it.each([
    { name: "main rename", renamedSide: "main", source: "src/rename-source.ts", critical: false },
    {
      name: "prepared rename",
      renamedSide: "prepared",
      source: "src/rename-source.ts",
      critical: false,
    },
    {
      name: "renamed critical source",
      renamedSide: "main",
      source: "scripts/rename-source.ts",
      critical: true,
    },
  ])("detects relevant drift from the old path of a $name", ({ renamedSide, source, critical }) => {
    const f = fixture();
    f.git(f.canonical, "config", "diff.renames", "true");
    f.git(f.canonical, "checkout", "--detach", f.main);
    writeFileSync(join(f.canonical, source), "export const source = true;\n");
    f.git(f.canonical, "add", "--", source);
    f.git(f.canonical, "commit", "-qm", "test: rename source");
    const base = f.git(f.canonical, "rev-parse", "HEAD");
    f.git(f.canonical, "mv", source, "src/rename-target.ts");
    f.git(f.canonical, "commit", "-qm", "test: rename path");
    const renamed = f.git(f.canonical, "rev-parse", "HEAD");
    f.git(f.canonical, "checkout", "--detach", base);
    const editedPath = critical ? "src/unrelated.ts" : source;
    writeFileSync(join(f.canonical, editedPath), "export const source = false;\n");
    f.git(f.canonical, "add", "--", editedPath);
    f.git(f.canonical, "commit", "-qm", "test: edit path");
    const edited = f.git(f.canonical, "rev-parse", "HEAD");
    const main = renamedSide === "main" ? renamed : edited;
    const prepared = renamedSide === "prepared" ? renamed : edited;

    const result = f.shell(`mainline_drift_requires_sync ${base} ${prepared} ${main}`);

    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain(
      critical
        ? "Mainline files touching merge-critical infrastructure (1):"
        : "Mainline files overlapping prepared files (1):",
    );
    expect(result.stdout).toContain(`  - ${source}\n`);
  });

  it("counts each drift list once and limits each preview to twelve paths", () => {
    const f = fixture();
    f.git(f.canonical, "checkout", "--detach", f.movedMain);
    const paths = Array.from({ length: 13 }, (_, i) => `scripts/drift-${10 + i}.sh`);
    for (const path of paths) {
      writeFileSync(join(f.canonical, path), "");
    }
    f.git(f.canonical, "add", "--", ...paths);
    f.git(f.canonical, "commit", "-qm", "test: drift across scripts");

    const result = f.shell(`
wc() { printf x >>drift-counts; command wc "$@"; }
mainline_drift_requires_sync ${f.main} ${f.head} HEAD
`);

    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout.trimEnd().split("\n")).toEqual([
      "Mainline files overlapping prepared files (1):",
      "  - src/subject.ts",
      "Mainline files touching merge-critical infrastructure (13):",
      ...paths.slice(0, 12).map((path) => `  - ${path}`),
      "  ... +1 more",
      "Mainline drift relevance: relevant input changes found.",
    ]);
    expect(readFileSync(join(f.canonical, "drift-counts"))).toHaveLength(3);
  });

  it.each([
    [
      "commit read",
      'pr_git() { if [ "${DRIFT_FAULT_ACTIVE:-}" = 1 ] && [ "$1" = cat-file ]; then return 1; fi; command git "$@"; }',
    ],
    [
      "scratch allocation",
      'mktemp() { [ "${DRIFT_FAULT_ACTIVE:-}" != 1 ] || return 1; command mktemp "$@"; }',
    ],
    [
      "mainline diff",
      'pr_git() { if [ "${DRIFT_FAULT_ACTIVE:-}" = 1 ] && [ "$1" = diff ] && [[ "$4" = *"$PR_MAIN_SHA" ]]; then return 1; fi; command git "$@"; }',
    ],
    [
      "prepared diff",
      'pr_git() { if [ "${DRIFT_FAULT_ACTIVE:-}" = 1 ] && [ "$1" = diff ] && [[ "$4" = *"$PREP_HEAD_SHA" ]]; then return 1; fi; command git "$@"; }',
    ],
    [
      "overlap read",
      'comm() { [ "${DRIFT_FAULT_ACTIVE:-}" != 1 ] || return 1; command comm "$@"; }',
    ],
    [
      "critical file write",
      'is_mainline_drift_critical_path_for_merge() { rm -f "$critical_file"; mkdir "$critical_file"; return 0; }',
    ],
    ["path read", 'read() { [ "${DRIFT_FAULT_ACTIVE:-}" != 1 ] || return 1; builtin read "$@"; }'],
    ["count read", 'wc() { [ "${DRIFT_FAULT_ACTIVE:-}" != 1 ] || return 1; command wc "$@"; }'],
    [
      "diagnostic read",
      'sed() { if [ "${DRIFT_FAULT_ACTIVE:-}" = 1 ] && [ "$1" = -n ]; then return 1; fi; command sed "$@"; }',
    ],
  ])("rejects drift %s failure before merge intent or dispatch", (faultName, fault) => {
    const f = fixture();
    f.seedPreparedMerge();
    f.configure({ moveAtChecks: true });
    if (faultName === "commit read") {
      f.env.OPENCLAW_PR_STRICT_DRIFT = "1";
    }
    const result = f.shell(`
eval "$(declare -f mainline_drift_requires_sync | sed '1s/mainline_drift_requires_sync/evaluate_actual_drift/')"
mainline_drift_requires_sync() {
  local DRIFT_FAULT_ACTIVE=1
  evaluate_actual_drift "$@"
}
${fault}
# Stop an unfixed verifier before it could create even a synthetic merge intent.
prepare_squash_merge_body() { echo UNEXPECTED_AFTER_VERIFY >&2; return 99; }
merge_run 42 || exit 1
`);
    const output = result.stdout + result.stderr;
    expect(result.status, output).toBe(1);
    expect(result.stderr, output).toContain("unable to evaluate mainline drift");
    expect(output).not.toContain("UNEXPECTED_AFTER_VERIFY");
    expect(output).not.toContain("because behind-main drift is unrelated");
    expect(existsSync(join(f.local, "merge-output.log"))).toBe(false);
    expect(
      f.events().some((e) => e.kind === "gh" && e.args?.[0] === "pr" && e.args[1] === "merge"),
    ).toBe(false);
    expect(
      f.git(
        f.canonical,
        "for-each-ref",
        "--format=%(refname)",
        "refs/openclaw/pr-merge-outcomes/42",
      ),
    ).toBe("");
    expect(f.git(f.origin, "rev-parse", "refs/heads/main")).toBe(f.movedMain);
    expect(readdirSync(f.root).filter((name) => name.startsWith("openclaw-pr-drift."))).toEqual([]);
  });

  it.each([false, true])("retains successful unrelated drift results (files=%s)", (hasFiles) => {
    const f = fixture();
    const result = f.shell(
      `PR_MAIN_SHA=${hasFiles ? f.movedMain : f.main}
if mainline_drift_requires_sync ${f.main} ${f.main}; then
  exit 99
else
  test "$?" -eq 1
fi`,
    );
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain(hasFiles ? "no overlap" : "no mainline changes");
    expect(readdirSync(f.root).filter((name) => name.startsWith("openclaw-pr-drift."))).toEqual([]);
  });

  it("rejects a moved prepared branch without consuming CI proof", () => {
    const f = fixture();
    f.seedPreparedMerge();
    const stamp = readFileSync(join(f.local, "prep.env"), "utf8");
    f.git(f.worktree, "update-ref", "refs/heads/pr-42-prep", f.sameTreeHead);
    const result = f.run("merge-verify");
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("Local prep branch moved after prepare-push");
    expect(readFileSync(join(f.local, "prep.env"), "utf8")).toBe(stamp);
    expect(f.events().some((e) => e.kind === "ci-completed")).toBe(false);
  });

  it("invalidates a previous snapshot when the next checkpoint fails", () => {
    const f = fixture();
    f.configure({ failFetchAt: 2 });
    const result = f.shell(
      'enter_worktree 42 false\nif refresh_main_snapshot; then exit 99; fi\nprintf "snapshot=%s\\n" "$PR_MAIN_SHA"',
    );
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("snapshot=\n");
    expect(f.events().filter((e) => e.kind === "fetched")).toHaveLength(1);
  });

  it("stops native merge when both writer quotas are exhausted before fetch or dispatch and releases its lock", () => {
    const f = fixture();
    f.configure({ writerRateLimited: true });
    const result = f.run("merge-run");
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stderr).toContain("GitHub API request failed (resource=graphql)");
    expect(result.stderr).toContain("original response: HTTP 403");
    expect(result.stderr).toContain("resource=graphql; remaining=0; limit=unknown; reset=unknown");
    expect(result.stderr).not.toContain("Supplemental quota probe");
    expect(f.events().some((e) => e.kind === "main-fetch")).toBe(false);
    const ghCalls = f.events().filter((e) => e.kind === "gh");
    expect(ghCalls.some((e) => e.args?.includes("merge"))).toBe(false);
    expect(ghCalls.some((e) => e.args?.[0] === "workflow")).toBe(false);
    expect(f.git(f.origin, "rev-parse", "refs/heads/main")).toBe(f.main);
    expect(f.git(f.canonical, "for-each-ref", "--format=%(refname)", "refs/openclaw")).toBe("");
  });

  it.each([
    { command: "enter_worktree 42 false", failAuth: false },
    { command: "review_guard 42", failAuth: false },
    { command: "review_validate_artifacts 42", failAuth: false },
    { command: "review_validate_artifacts 42", failAuth: true },
  ])(
    "propagates failed refresh through $command in an OR-list (auth=$failAuth)",
    ({ command, failAuth }) => {
      const f = fixture();
      f.configure({ failFetch: !failAuth, failAuth });
      const result = f.shell(`${command} || exit 1\necho UNEXPECTED_SUCCESS`);
      expect(result.stderr).toContain(
        failAuth ? "GitHub API preflight failed" : "injected main fetch failure",
      );
      if (failAuth) {
        expect(result.status).toBe(1);
        expect(f.events().some((e) => e.kind === "main-fetch")).toBe(false);
      } else {
        expect(result.status, result.stdout + result.stderr).not.toBe(0);
      }
      expect(result.stdout).not.toContain("UNEXPECTED_SUCCESS");
      expect(result.stdout).not.toContain("review artifacts validated");
      expect(existsSync(join(f.local, "prep.env"))).toBe(false);
    },
  );
});

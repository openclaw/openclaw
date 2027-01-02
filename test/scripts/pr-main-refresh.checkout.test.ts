import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import {
  createMainRefreshFixture,
  describePosix,
  expectWorkflowBinding,
  useMainRefreshFixture,
} from "./pr-main-refresh.test-support.js";

const fixture = useMainRefreshFixture();
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

describePosix("native PR main refresh boundaries", () => {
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
});

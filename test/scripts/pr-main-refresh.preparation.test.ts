import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { describePosix, useMainRefreshFixture } from "./pr-main-refresh.test-support.js";
import type { validReview } from "./pr-review-artifact-fixture.js";

const fixture = useMainRefreshFixture();

describePosix("native PR main refresh boundaries", () => {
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
});

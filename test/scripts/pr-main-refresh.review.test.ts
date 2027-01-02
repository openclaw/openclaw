import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { describePosix, useMainRefreshFixture } from "./pr-main-refresh.test-support.js";

const fixture = useMainRefreshFixture();

describePosix("native PR main refresh boundaries", () => {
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
});

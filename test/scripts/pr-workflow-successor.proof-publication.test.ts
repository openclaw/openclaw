import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { proofFixture } from "./pr-workflow-successor-proof.test-support.js";
import {
  advanceSuccessorMain,
  bindingRef,
  describePosix,
  expectExit,
  verifyPublishedMerge,
} from "./pr-workflow-successor.test-support.js";

describePosix("maintainer acceptance of pending proof", () => {
  it("admits an exact published correction without recording pending proof as passed", () => {
    const f = proofFixture();
    expectExit(f.run("prepare-publish-for-proof"), 0);
    f.git(f.repo, "commit", "--allow-empty", "-qm", "test: newer canonical workflow");
    expect(f.git(f.repo, "rev-parse", "main")).not.toBe(f.source);
    const original = f.snapshot(["correction-review.json", "prepare-push-result.env"]);
    const acceptance = {
      version: 1,
      kind: "maintainer-accepted-pending-proof",
      headSha: f.head,
      treeOid: f.tree,
      reviewOid: f.reviewOid(),
      findings: [
        { id: "I1", reason: "The maintainer accepted the risk of unavailable Mac capacity." },
      ],
    };
    const name = "pending-proof-acceptance.json";
    const accept = (value: typeof acceptance) => f.writeLocal(name, JSON.stringify(value));
    const gates = () => f.run("prepare-gates", [], { OPENCLAW_PR_GATES_REMOTE: "github" });

    accept(acceptance);
    expectExit(gates(), 0);
    const stamp = f.readLocal("gates.env").toString();
    expect(stamp).toContain(`HOSTED_GATES_TARGET_HEAD_SHA=${f.head}\n`);
    expect(stamp).not.toMatch(/VERIFIED|PASSED|FULL_GATES|REMOTE_GATES/u);
    expectExit(f.run("prepare-push"), 0);
    expect(f.git(f.repo, "rev-parse", bindingRef)).toBe(f.binding);
    expect(f.readLocal("prep.env").toString()).toContain(`PREP_HEAD_SHA=${f.head}\n`);
    const failedCi = verifyPublishedMerge(f, f.head, "fail");
    expectExit(failedCi, 1);
    expect(failedCi.stdout + failedCi.stderr).toMatch(/required.*check.*fail|failed.*required/iu);
    const admitted = verifyPublishedMerge(f, f.head);
    expectExit(admitted, 0);
    expect(admitted.stdout).toContain("merge-verify passed");
    expect(f.readLocal("merge-check-target").toString()).toBe(`${f.head}\n`);
    expect(f.git(f.repo, "rev-parse", "topic")).toBe(f.head);
    f.expectSnapshot(original);
    for (const invalid of [
      { ...acceptance, headSha: f.incoming },
      { ...acceptance, treeOid: f.incoming },
      { ...acceptance, reviewOid: f.incoming },
      { ...acceptance, findings: [] },
      {
        ...acceptance,
        findings: [...acceptance.findings, { id: "extra", reason: "Not in review." }],
      },
      { ...acceptance, findings: [{ id: "I1", reason: "  " }] },
    ]) {
      accept(invalid);
      const refused = verifyPublishedMerge(f, f.head);
      expectExit(refused, 1);
      expect(refused.stderr).toContain("Pending proof acceptance");
    }
    unlinkSync(f.local(name));
    const missing = verifyPublishedMerge(f, f.head);
    expectExit(missing, 1);
    expect(missing.stderr).toContain("needs an independent READY review");

    f.review.findings[0].severity = "BLOCKER";
    f.writeReview();
    accept({ ...acceptance, reviewOid: f.reviewOid() });
    const blocker = verifyPublishedMerge(f, f.head);
    expectExit(blocker, 1);
    expect(blocker.stderr).toContain("BLOCKER findings remain blocking");
    expect(f.readLocal("gates.env").toString()).toBe(stamp);
  });
});

describePosix("pending-proof correction publication", () => {
  it("retains the reviewed proof workflow when main advanced before invocation", () => {
    const f = proofFixture(true);
    f.review.tests.result = "fail";
    f.review.tests.ran = ["Package behavior fixture failed before its first request."];
    f.review.tests.gaps = ["Exact package proof remains unavailable; the failure is unattributed."];
    f.writeReview();
    const before = f.snapshot([
      "review.json",
      "correction-review.json",
      "correction-incoming-review.json",
    ]);
    f.expectAbsent("gates.env");
    const previousArchives = new Set(readdirSync(join(f.worktree, ".local")));
    const advanced = f.advanceMain("Unrelated main advance");
    expect(f.git(f.repo, "rev-parse", `${advanced}^{tree}`)).not.toBe(
      f.git(f.repo, "rev-parse", `${f.current}^{tree}`),
    );
    f.git(f.repo, "reset", "--hard", f.current);
    const { fetched, extra } = advanceSuccessorMain(f, advanced, "initial");
    const result = f.run("prepare-workflow-successor", [...f.args(), "--for-proof"], extra);
    expectExit(result, 0);
    expect(readFileSync(fetched, "utf8").trim()).toBe(advanced);
    expect(JSON.parse(f.git(f.repo, "show", `${bindingRef}:binding.json`))).toMatchObject({
      predecessor: f.binding,
      source: f.current,
      continuation: {
        head: f.head,
        tree: f.tree,
        hostedHead: f.hosted,
        review: f.reviewOid(),
      },
    });
    f.expectSnapshot(before);
    expect(JSON.parse(f.readLocal("correction-review.json").toString())).toMatchObject({
      recommendation: "NEEDS WORK",
      tests: {
        result: "fail",
        ran: ["Package behavior fixture failed before its first request."],
        gaps: ["Exact package proof remains unavailable; the failure is unattributed."],
      },
      correction: { resolvedFindings: [{ id: "I1", resolution: "" }] },
    });
    expect(f.prepGit("rev-parse", "HEAD")).toBe(f.head);
    expect(f.prepGit("rev-parse", "HEAD^{tree}")).toBe(f.tree);
    expect(f.prepGit("status", "--porcelain", "--untracked-files=no")).toBe("");
    f.expectAbsent("gates.env", "prepare-push-result.env", "pending-proof-acceptance.json");
    const archives = readdirSync(join(f.worktree, ".local")).filter(
      (name) => name.startsWith("prep-evidence.") && !previousArchives.has(name),
    );
    expect(archives).toHaveLength(1);
    expect(readFileSync(f.local(`${archives[0]}/correction-review.json`))).toEqual(
      before["correction-review.json"],
    );
  });

  it("permits a resolved historical BLOCKER while preserving the current proof finding", () => {
    const f = proofFixture(false, false, true);
    const before = f.snapshot([
      "review.json",
      "correction-review.json",
      "correction-incoming-review.json",
    ]);
    expectExit(f.run("prepare-publish-for-proof"), 0);
    f.expectSnapshot(before);
    expect(f.git(f.repo, "rev-parse", "topic")).toBe(f.head);
    f.expectAbsent("prep.env", "gates.env");
    expect(f.readLocal("prepare-push-result.env").toString()).toContain(
      "PUSH_PENDING_FINDINGS=R2\n",
    );
  });
  it.each([false, true])(
    "publishes only the exact signed OID, baseline/successor=%s",
    (successor) => {
      const f = proofFixture(successor, successor);
      const before = f.snapshot([
        "review.json",
        "correction-review.json",
        "correction-incoming-review.json",
      ]);
      if (successor) {
        expectExit(f.run("prepare-workflow-successor", [...f.args(), "--for-proof"]), 0);
        expect(JSON.parse(f.git(f.repo, "show", `${bindingRef}:binding.json`))).toMatchObject({
          predecessor: f.binding,
          source: f.current,
          continuation: { head: f.head, tree: f.tree, review: f.reviewOid() },
        });
      }
      expectExit(f.run("prepare-publish-for-proof"), 0);
      expect(f.git(f.repo, "rev-parse", "topic")).toBe(f.head);
      f.prepGit("verify-commit", f.head);
      f.expectSnapshot(before);
      f.expectAbsent("prep.env", "gates.env");
      const receipt = f.readLocal("prepare-push-result.env").toString();
      expect(receipt).toContain(`PUSH_PREP_HEAD_SHA=${f.head}\n`);
      expect(receipt).toContain(`PUSH_REVIEW_OID=${f.reviewOid()}\n`);
      expect(receipt).toContain("PUSH_PURPOSE=proof\n");
      expect(receipt).toContain("PUSH_PENDING_FINDINGS=I1\n");
      expectExit(f.run("prepare-publish-for-proof"), 0);
      expect(f.readLocal("prepare-push-result.env").toString()).toBe(receipt);
      expectExit(
        spawnSync(
          process.platform === "darwin" ? "/bin/bash" : "bash",
          [
            "-c",
            'source "$1"; write_gates_env_stamp 42 true false github_pending "" "" "$2" "" "" "" ""',
            "fixture-gates",
            join(f.repo, "scripts/pr-lib/gates.sh"),
            f.head,
          ],
          { cwd: f.worktree, env: f.env, encoding: "utf8" },
        ),
        0,
      );
      f.writeLocal(
        "prep.env",
        `PR_NUMBER=42\nPR_HEAD=topic\nPR_HEAD_SHA_BEFORE=${f.incoming}\nPREP_HEAD_SHA=${f.head}\nLOCAL_PREP_HEAD_SHA=${f.head}\n`,
      );
      for (const command of [
        "prepare-gates",
        "prepare-push",
        "prepare-sync-head",
        "merge-verify",
      ]) {
        const denied = f.run(command);
        expect(denied.status, denied.stdout + denied.stderr).not.toBe(0);
        expect(denied.stdout + denied.stderr).toContain("READY");
        expect(f.git(f.repo, "rev-parse", "topic")).toBe(f.head);
      }
      f.expectSnapshot(before);
      f.review.recommendation = "READY FOR /prepare-pr";
      f.review.findings = [];
      f.review.correction.resolvedFindings[0].resolution =
        "Exact package proof completed and independently reviewed.";
      delete f.review.correction.proofPublication;
      f.writeReview();
      expectExit(f.run("prepare-gates"), 0);
      expectExit(f.run("prepare-push"), 0);
      expect(f.readLocal("prepare-push-result.env").toString()).toBe(receipt);
      expect(f.readLocal("prep.env").toString()).toContain(`PREP_HEAD_SHA=${f.head}\n`);
      expect(f.git(f.repo, "rev-parse", "topic")).toBe(f.head);
    },
  );
});

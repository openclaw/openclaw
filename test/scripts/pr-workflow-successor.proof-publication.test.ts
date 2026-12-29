import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createBaselineFixture, reuseBaselineFixture } from "./pr-baseline-native.test-support.js";
import {
  advanceSuccessorMain,
  bindingRef,
  describePosix,
  expectExit,
  gitFault,
  lockRef,
  verifyPublishedMerge,
} from "./pr-workflow-successor.test-support.js";

const proofBaseFixture = reuseBaselineFixture((root) => createBaselineFixture(root, 1));
const refreshedProofBaseFixture = reuseBaselineFixture((root) => {
  const f = createBaselineFixture(root, 1);
  f.pass("prepare-baseline-refresh", f.manifest(f.advanceMain("proof baseline")));
  f.approve();
  return f;
});
const blockerProofBaseFixture = reuseBaselineFixture((root) =>
  createBaselineFixture(root, 1, "BLOCKER"),
);

function proofFixture(successor = false, baseline = false, resolvedBlocker = false) {
  const f = resolvedBlocker
    ? blockerProofBaseFixture()
    : baseline
      ? refreshedProofBaseFixture()
      : proofBaseFixture();
  const binding = f.git(f.repo, "rev-parse", bindingRef);
  const source = JSON.parse(f.git(f.repo, "show", `${binding}:binding.json`)).source as string;
  const head = f.prepGit("rev-parse", "HEAD");
  const tree = f.prepGit("rev-parse", "HEAD^{tree}");
  let current = source;
  if (successor) {
    writeFileSync(join(f.repo, "workflow-version"), "proof publication owner\n");
    f.git(f.repo, "add", "workflow-version");
    f.git(f.repo, "commit", "-qm", "fix: proof publication fixture");
    current = f.git(f.repo, "rev-parse", "HEAD");
    f.git(f.repo, "config", `url.${f.repo}.insteadOf`, "https://github.com/openclaw/openclaw.git");
    f.git(f.repo, "remote", "set-url", "origin", "https://github.com/openclaw/openclaw.git");
    f.git(f.repo, "fetch", "-q", "origin", "main");
  }
  f.git(
    f.repo,
    "config",
    "--add",
    `url.${f.repo}.insteadOf`,
    "https://github.com/fixture/repo.git",
  );
  const review = JSON.parse(f.readLocal("correction-review.json").toString());
  review.recommendation = "NEEDS WORK";
  review.findings = [
    {
      id: resolvedBlocker ? "R2" : "I1",
      severity: "IMPORTANT",
      title: "Package proof is pending",
      area: "docs/fix-0.md",
      fix: "Observe the exact candidate through its published package.",
    },
  ];
  review.correction.resolvedFindings[0].resolution = resolvedBlocker
    ? "The blocking source defect was corrected and independently reviewed."
    : "";
  review.correction.proofPublication = {
    version: 1,
    kind: "published-candidate-proof",
    headSha: head,
    treeOid: tree,
    workflowSource: current,
    workflowBinding: binding,
    expectedHostedHead: f.incoming,
    pendingFindings: [
      {
        id: resolvedBlocker ? "R2" : "I1",
        evidence: "Retain a successful exact-package behavior receipt.",
      },
    ],
  };
  const writeReview = () => f.writeLocal("correction-review.json", JSON.stringify(review));
  writeReview();
  const reviewOid = () =>
    f.prepGit("hash-object", "--no-filters", f.local("correction-review.json"));
  const args = () =>
    Object.entries({
      "--expected-binding": binding,
      "--from-workflow": source,
      "--to-workflow": current,
      "--expected-head": head,
      "--expected-tree": tree,
      "--expected-review": reviewOid(),
      "--expected-hosted-head": f.incoming,
    }).flat();
  return {
    ...f,
    binding,
    source,
    current,
    head,
    tree,
    hosted: f.incoming,
    review,
    reviewOid,
    writeReview,
    args,
  };
}

function observePushes(f: ReturnType<typeof proofFixture>) {
  const backend = spawnSync("sh", ["-c", "command -v git"], { env: f.env, encoding: "utf8" });
  expectExit(backend, 0);
  const git = join(f.root, "observe-push");
  writeFileSync(
    git,
    `#!/bin/sh
set -eu
if [ ! -f "$0.pushes" ]; then : >> "$0.pushes"; fi
for arg do
  if [ "$arg" = push ]; then
    echo push >> "$0.pushes"
    break
  fi
done
exec "$FIXTURE_GIT" "$@"
`,
    { mode: 0o700 },
  );
  return {
    env: { OPENCLAW_PR_GIT: git, FIXTURE_GIT: backend.stdout.trim() },
    attempts: () => readFileSync(git + ".pushes", "utf8"),
  };
}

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

  it.each(["ordinary receipt", "revised evidence", "pending finding"] as const)(
    "refreshes proof authority for an already published %s",
    (change) => {
      const f = proofFixture();
      expectExit(f.run("prepare-publish-for-proof"), 0);
      const original = f.readLocal("prepare-push-result.env").toString();
      const transport = original.replace(/^PUSH_(PURPOSE|REVIEW_OID|PENDING_FINDINGS)=.*\n/gm, "");
      if (change === "ordinary receipt") {
        f.writeLocal("prepare-push-result.env", transport);
      } else if (change === "revised evidence") {
        f.review.correction.proofPublication.pendingFindings[0].evidence +=
          " Include the operator-visible result.";
      } else {
        f.review.findings.push({ ...f.review.findings[0], id: "R2" });
        f.review.correction.proofPublication.pendingFindings.push({
          id: "R2",
          evidence: "Retain the separate package-bound observation.",
        });
      }
      f.writeReview();
      const review = f.readLocal("correction-review.json");
      const retainedReceipt = f.readLocal("prepare-push-result.env");
      if (change === "revised evidence") {
        f.review.correction.proofPublication.pendingFindings = [];
        f.writeReview();
        expectExit(f.run("prepare-publish-for-proof"), 1);
        expect(f.readLocal("prepare-push-result.env")).toEqual(retainedReceipt);
        f.writeLocal("correction-review.json", review);
        const mutation = join(f.root, "receipt-mutation");
        const marker = join(f.root, "receipt-mutation-reached");
        writeFileSync(
          mutation,
          `#!/usr/bin/env node
const fs=require('node:fs'),cp=require('node:child_process'),args=process.argv.slice(2);
if(args.includes('graphql')&&!fs.existsSync(${JSON.stringify(marker)})) {
 fs.appendFileSync(${JSON.stringify(f.local("prepare-push-result.env"))},'\\n');
 fs.writeFileSync(${JSON.stringify(marker)},'reached');
}
const result=cp.spawnSync(${JSON.stringify(f.env.OPENCLAW_GH_BIN)},args,{stdio:'inherit'});
process.exit(result.status??1);
`,
          { mode: 0o700 },
        );
        const refused = f.run("prepare-publish-for-proof", [], { OPENCLAW_GH_BIN: mutation });
        expectExit(refused, 1);
        expect(refused.stdout + refused.stderr).toContain("Correction review authority changed");
        expect(readFileSync(marker, "utf8")).toBe("reached");
        expect(f.readLocal("prepare-push-result.env").toString()).toBe(
          `${retainedReceipt.toString()}\n`,
        );
        f.writeLocal("prepare-push-result.env", retainedReceipt);
      }
      const realGit = spawnSync("sh", ["-c", "command -v git"], {
        env: f.env,
        encoding: "utf8",
      }).stdout.trim();
      const proxy = join(f.root, "no-publication");
      writeFileSync(
        proxy,
        `#!/usr/bin/env node
const fs=require('node:fs'),cp=require('node:child_process'),args=process.argv.slice(2);
if(args.includes('push')) { fs.writeFileSync(${JSON.stringify(join(f.root, "unexpected-push"))},'push'); process.exit(74); }
const result=cp.spawnSync(${JSON.stringify(realGit)},args,{stdio:'inherit'});
process.exit(result.status??1);
`,
        { mode: 0o700 },
      );
      const result = f.run("prepare-publish-for-proof", [], { OPENCLAW_PR_GIT: proxy });
      expectExit(result, 0);
      expect(result.stdout).toContain("Remote branch already at local prep HEAD; skipping push.");
      expect(existsSync(join(f.root, "unexpected-push"))).toBe(false);
      expect(f.git(f.repo, "rev-parse", "topic")).toBe(f.head);
      expect(f.readLocal("correction-review.json")).toEqual(review);
      const receipt = f.readLocal("prepare-push-result.env").toString();
      expect(receipt.replace(/^PUSH_(PURPOSE|REVIEW_OID|PENDING_FINDINGS)=.*\n/gm, "")).toBe(
        transport,
      );
      expect(receipt).toContain("PUSH_PURPOSE=proof\n");
      expect(receipt).toContain(`PUSH_REVIEW_OID=${f.reviewOid()}\n`);
      expect(receipt).toContain(
        `PUSH_PENDING_FINDINGS=${change === "pending finding" ? "I1,R2" : "I1"}\n`,
      );
      f.expectAbsent("prep.env", "gates.env");
    },
  );

  it.each([
    "head",
    "tree",
    "workflow",
    "binding",
    "lease",
    "missing",
    "extra",
    "duplicate",
    "blocker",
    "hidden-incoming-blocker",
    "unlisted",
    "resolved-proof",
    "unvalidated",
    "incoming-review",
    "baseline",
    "branch",
  ])("refuses %s proof authority before publication", (fault) => {
    const f = proofFixture(false, fault === "baseline", fault === "hidden-incoming-blocker");
    const proof = f.review.correction.proofPublication;
    if (fault === "head") {
      proof.headSha = f.incoming;
    }
    if (fault === "tree") {
      proof.treeOid = f.incoming;
    }
    if (fault === "workflow") {
      proof.workflowSource = f.incoming;
    }
    if (fault === "binding") {
      proof.workflowBinding = f.incoming;
    }
    if (fault === "lease") {
      proof.expectedHostedHead = f.current;
    }
    if (fault === "missing") {
      proof.pendingFindings = [];
    }
    if (fault === "extra") {
      proof.pendingFindings.push({ id: "I2", evidence: "Unknown finding." });
    }
    if (fault === "duplicate") {
      proof.pendingFindings.push(proof.pendingFindings[0]);
    }
    if (fault === "blocker") {
      f.review.findings[0].severity = "BLOCKER";
    }
    if (fault === "hidden-incoming-blocker") {
      f.review.correction.resolvedFindings[0].resolution = "";
      f.review.findings[0].id = "I1";
      proof.pendingFindings[0].id = "I1";
    }
    if (fault === "unlisted") {
      f.review.findings.push({ ...f.review.findings[0], id: "I2" });
    }
    if (fault === "resolved-proof") {
      f.review.correction.resolvedFindings[0].resolution = "Contradicts the pending proof.";
    }
    if (fault === "unvalidated") {
      f.review.issueValidation.performed = false;
    }
    if (fault === "incoming-review") {
      f.writeLocal(
        "correction-incoming-review.json",
        f.readLocal("correction-incoming-review.json").toString() + "\n",
      );
    }
    if (fault === "baseline") {
      f.writeLocal("prepare-baseline.json", f.readLocal("prepare-baseline.json").toString() + "\n");
    }
    if (fault === "branch") {
      f.prepGit("switch", "-qc", "different-preparation-owner");
    }
    f.writeReview();
    const result = f.run("prepare-publish-for-proof");
    expect(result.status, result.stdout + result.stderr).not.toBe(0);
    expect(f.git(f.repo, "rev-parse", "topic")).toBe(f.incoming);
    f.expectAbsent("prepare-push-result.env", "prep.env", "gates.env");
  });

  it.each([
    "auto",
    "queue",
    "unknown",
    "unknown-queue",
    "hosted-branch",
    "hosted-repository",
    "outcome",
    "capture",
    "graphql",
    "unsigned",
    "unsigned-commit",
    "alias",
  ])("refuses %s landing or transport authority without changing it", (fault) => {
    const f = proofFixture();
    const extra: NodeJS.ProcessEnv = {};
    if (["auto", "queue", "unknown", "unknown-queue"].includes(fault)) {
      mkdirSync(join(f.repo, ".local"), { recursive: true });
      const live: Record<string, unknown> = {
        id: "PR_fixture",
        number: 42,
        url: "https://github.com/fixture/repo/pull/42",
        state: "OPEN",
        headRefOid: f.incoming,
        baseRefName: "main",
        isDraft: false,
        mergeCommit: null,
        autoMergeRequest: fault === "auto" ? { mergeMethod: "SQUASH" } : null,
        isInMergeQueue: fault === "queue",
        isMergeQueueEnabled: false,
        mergeable: "MERGEABLE",
        mergeStateStatus: "CLEAN",
      };
      if (fault === "unknown") {
        delete live.autoMergeRequest;
      }
      if (fault === "unknown-queue") {
        delete live.isInMergeQueue;
      }
      writeFileSync(join(f.repo, ".local", "merge-live.json"), JSON.stringify(live));
    }
    if (fault === "hosted-branch" || fault === "hosted-repository") {
      mkdirSync(join(f.repo, ".local"), { recursive: true });
      writeFileSync(
        join(f.repo, ".local", "live.json"),
        JSON.stringify({
          head: {
            ref: fault === "hosted-branch" ? "other-topic" : "topic",
            sha: f.incoming,
            repo: {
              id: 1,
              node_id: "R_fixture",
              full_name: fault === "hosted-repository" ? "other/repo" : "fixture/repo",
              name: "repo",
              html_url: "https://github.com/fixture/repo",
              owner: { login: "fixture" },
            },
          },
        }),
      );
    }
    if (fault === "outcome") {
      f.git(f.repo, "update-ref", "refs/openclaw/pr-merge-outcomes/42", f.head);
    }
    if (fault === "capture") {
      f.writeLocal("merge-output.log", "retained merge attempt\n");
    }
    if (fault === "graphql") {
      extra.OPENCLAW_PR_PUSH_MODE = "graphql";
    }
    if (fault === "unsigned") {
      extra.OPENCLAW_ALLOW_UNSIGNED_GIT_PUSH = "1";
    }
    if (fault === "unsigned-commit") {
      f.prepGit(
        "-c",
        "commit.gpgsign=false",
        "commit",
        "--allow-empty",
        "-qm",
        "Unsigned correction",
      );
      f.review.pr.headSha = f.prepGit("rev-parse", "HEAD");
      f.review.simplification.head = f.review.pr.headSha;
      f.review.correction.proofPublication.headSha = f.review.pr.headSha;
      f.writeReview();
    }
    let hosted = f.incoming;
    if (fault === "alias") {
      hosted = f.prepGit("commit-tree", "-S", f.tree, "-p", f.incoming, "-m", "Same-tree alias");
      f.git(f.repo, "update-ref", "refs/heads/topic", hosted);
    }
    const result = f.run("prepare-publish-for-proof", [], extra);
    expect(result.status, result.stdout + result.stderr).not.toBe(0);
    expect(f.git(f.repo, "rev-parse", "topic")).toBe(hosted);
    f.expectAbsent("prepare-push-result.env", "prep.env", "gates.env");
    if (fault === "outcome") {
      expect(f.git(f.repo, "rev-parse", "refs/openclaw/pr-merge-outcomes/42")).toBe(f.head);
    }
    if (fault === "capture") {
      expect(f.readLocal("merge-output.log").toString()).toContain("retained merge attempt");
    }
  });

  it.each(["permission", "lost response"])(
    "retains a %s without alternate publication",
    (fault) => {
      const f = proofFixture();
      const realGit = spawnSync("sh", ["-c", "command -v git"], {
        env: f.env,
        encoding: "utf8",
      }).stdout.trim();
      const proxy = join(f.root, "push-fault");
      writeFileSync(
        proxy,
        `#!/usr/bin/env python3
import os,subprocess,sys
args=sys.argv[1:]
if 'push' in args:
 open(${JSON.stringify(join(f.root, "push-attempts"))},'a').write('push\\n')
 ${fault === "lost response" ? `subprocess.run([${JSON.stringify(realGit)},*args],check=True)` : "pass"}
 sys.stderr.write(${JSON.stringify(fault === "permission" ? "permission denied 403\n" : "response lost after accepted push\n")})
 sys.exit(74)
os.execv(${JSON.stringify(realGit)},[${JSON.stringify(realGit)},*args])
`,
        { mode: 0o700 },
      );
      const result = f.run("prepare-publish-for-proof", [], { OPENCLAW_PR_GIT: proxy });
      expect(result.status, result.stdout + result.stderr).not.toBe(0);
      expect(result.stdout + result.stderr).not.toContain("trying GraphQL");
      expect(readFileSync(join(f.root, "push-attempts"), "utf8")).toBe("push\n");
      f.expectAbsent("prepare-push-result.env", "prep.env", "gates.env");
      const observed = f.git(f.repo, "rev-parse", "topic");
      expect(observed).toBe(fault === "permission" ? f.incoming : f.head);
      if (fault === "lost response") {
        expectExit(f.run("prepare-publish-for-proof", [], { OPENCLAW_PR_GIT: proxy }), 0);
        expect(readFileSync(join(f.root, "push-attempts"), "utf8")).toBe("push\n");
        expect(f.readLocal("prepare-push-result.env").toString()).toContain("PUSH_PURPOSE=proof\n");
      }
    },
  );

  it.each(
    ["review", "branch", "binding", "lock", "outcome", "capture"].flatMap((fault) =>
      [false, true].map((published) => ({ fault, published })),
    ),
  )(
    "refuses $fault mutation during the hosted read, published=$published",
    ({ fault, published }) => {
      const f = proofFixture();
      const hosted = published ? f.head : f.incoming;
      const review = f.readLocal("correction-review.json").toString();
      const outcomeRef = "refs/openclaw/pr-merge-outcomes/42";
      const pushes = observePushes(f);
      const gh = join(f.root, "observe-hosted");
      writeFileSync(
        gh,
        String.raw`#!/bin/sh
set -eu
if [ "$1" != api ] || [ "$2" != graphql ] || [ -f "$0.observed" ]; then
  exec "$FIXTURE_GH" "$@"
fi
response=$("$FIXTURE_GH" "$@")
observed=$(git -C "$FIXTURE_REPO" rev-parse refs/heads/topic)
if [ "$observed" = "$FIXTURE_HEAD" ]; then
  cd "$FIXTURE_PREP"
  replacement=
  case "$FIXTURE_FAULT" in
    review) printf '\n' >> .local/correction-review.json ;;
    branch) git switch -qc replacement-preparation ;;
    binding)
      tree=$(git rev-parse "$FIXTURE_BINDING^{tree}")
      replacement=$(git commit-tree "$tree" -p "$FIXTURE_SOURCE" -m 'Replacement binding')
      git update-ref --no-deref "$BINDING_REF" "$replacement" "$FIXTURE_BINDING" ;;
    lock)
      owner=$(git rev-parse "$LOCK_REF")
      git cat-file blob "$owner" > "$0.owner"
      sed 's/^token=.*/token=11111111-2222-4333-8444-555555555555/' "$0.owner" > "$0.next"
      replacement=$(git hash-object -w "$0.next")
      git update-ref --no-deref "$LOCK_REF" "$replacement" "$owner" ;;
    outcome) git update-ref "$OUTCOME_REF" HEAD "" ;;
    capture) : > .local/merge-output.log ;;
    *) exit 99 ;;
  esac
  printf '%s %s %s\n' "$FIXTURE_FAULT" "$observed" "$replacement" > "$0.observed"
fi
printf '%s\n' "$response"
`,
        { mode: 0o700 },
      );
      const result = f.run("prepare-publish-for-proof", [], {
        ...pushes.env,
        OPENCLAW_GH_BIN: gh,
        FIXTURE_GH: f.env.OPENCLAW_GH_BIN,
        FIXTURE_PREP: f.worktree,
        FIXTURE_HEAD: hosted,
        FIXTURE_FAULT: fault,
        FIXTURE_BINDING: f.binding,
        FIXTURE_SOURCE: f.source,
        BINDING_REF: bindingRef,
        LOCK_REF: lockRef,
        OUTCOME_REF: outcomeRef,
      });
      expect(result.error).toBeUndefined();
      expect(result.signal).toBeNull();
      expectExit(result, 1);
      const [injected, observed, replacement] = readFileSync(gh + ".observed", "utf8")
        .trim()
        .split(" ");
      expect(injected).toBe(fault);
      expect(observed).toBe(hosted);
      expect(pushes.attempts()).toBe(published ? "push\n" : "");
      expect(f.git(f.repo, "rev-parse", "refs/heads/topic")).toBe(hosted);
      f.expectAbsent("prepare-push-result.env", "prep.env", "gates.env");
      if (fault === "review") {
        expect(result.stderr).toContain("Correction review authority changed");
        expect(f.readLocal("correction-review.json").toString()).toBe(review + "\n");
      } else if (fault === "branch") {
        expect(f.git(f.repo, "for-each-ref", "--format=%(refname)", lockRef)).toBe("");
        expect(f.prepGit("branch", "--show-current")).toBe("replacement-preparation");
        expect(f.prepGit("rev-parse", "HEAD")).toBe(f.head);
      } else if (fault === "binding") {
        expect(result.stderr).toContain("Workflow binding changed before proof publication");
        expect(replacement).not.toBe(f.binding);
        expect(f.git(f.repo, "rev-parse", bindingRef)).toBe(replacement);
      } else if (fault === "lock") {
        expect(result.stderr).toContain("Operation custody changed before proof publication");
        const owner = readFileSync(gh + ".owner", "utf8").trim();
        expect(owner).toMatch(/^version=3\nstate=active\n/u);
        const active = f.git(f.repo, "cat-file", "blob", lockRef);
        expect(active).not.toBe(owner);
        expect(active).toBe(
          owner.replace(/^token=.*$/mu, "token=11111111-2222-4333-8444-555555555555"),
        );
        expect(f.git(f.repo, "rev-parse", lockRef)).toBe(replacement);
      } else if (fault === "outcome") {
        expect(result.stderr).toContain("corrupt or mismatched retained record");
        expect(f.git(f.repo, "rev-parse", outcomeRef)).toBe(f.head);
      } else {
        expect(result.stderr).toContain("Retained merge evidence must be reconciled");
        expect(f.readLocal("merge-output.log")).toHaveLength(0);
      }
    },
  );

  it.each(
    [false, true].flatMap((baseline) => [false, true].map((signed) => ({ baseline, signed }))),
  )(
    "reconciles an externally published correction range, baseline=$baseline, signed=$signed",
    ({ baseline, signed }) => {
      const f = proofFixture(false, baseline);
      expect(existsSync(f.local("prepare-baseline.json"))).toBe(baseline);
      if (baseline) {
        expect(f.readLocal("prep-context.env").toString()).toContain(
          `PREP_BASELINE_REFRESH_HEAD=${f.head}\n`,
        );
      }
      f.prepGit(
        "commit",
        "--allow-empty",
        signed ? "-S" : "--no-gpg-sign",
        "-qm",
        "First correction",
      );
      f.prepGit("commit", "--allow-empty", "-S", "-qm", "Final correction");
      const head = f.prepGit("rev-parse", "HEAD");
      f.prepGit("verify-commit", head);
      expect(f.prepGit("log", "-1", "--format=%G?", "HEAD^")).toBe(signed ? "G" : "N");
      f.review.pr.headSha = head;
      f.review.simplification.head = head;
      f.review.correction.proofPublication.headSha = head;
      f.writeReview();
      const before = f.snapshot([
        "review.json",
        "correction-review.json",
        "correction-incoming-review.json",
      ]);
      const reviewOid = f.reviewOid();
      f.git(f.repo, "update-ref", "refs/heads/topic", head, f.incoming);
      f.expectAbsent("prepare-push-result.env");
      const pushes = observePushes(f);

      const result = f.run("prepare-publish-for-proof", [], pushes.env);
      expect(result.error).toBeUndefined();
      expect(result.signal).toBeNull();
      expectExit(result, signed ? 0 : 1);
      expect(pushes.attempts()).toBe("");
      expect(f.git(f.repo, "rev-parse", "refs/heads/topic")).toBe(head);
      f.expectSnapshot(before);
      f.expectAbsent("prep.env", "gates.env");
      if (!signed) {
        expect(result.stderr).toContain(
          "Proof publication requires a signed correction range from the reviewed hosted head.",
        );
        expect(result.stderr).toContain(
          "its process group and every notification-pipe holder exited.",
        );
        f.expectAbsent("prepare-push-result.env");
        return;
      }
      expect(result.stdout).toContain("Remote branch already at local prep HEAD; skipping push.");
      const receipt = f.readLocal("prepare-push-result.env").toString().trimEnd().split("\n");
      expect(receipt.toSorted()).toEqual(
        [
          `PUSH_PREP_HEAD_SHA=${head}`,
          `PUSH_LOCAL_PREP_HEAD_SHA=${head}`,
          `PUSHED_FROM_SHA=${f.incoming}`,
          "PUSH_REPLACED_HOSTED_ANCESTRY=false",
          `PR_HEAD_SHA_AFTER_PUSH=${head}`,
          "PUSH_PURPOSE=proof",
          `PUSH_REVIEW_OID=${reviewOid}`,
          "PUSH_PENDING_FINDINGS=I1",
        ].toSorted(),
      );
    },
  );

  it.each(["before CAS", "after CAS", "lock race"] as const)(
    "preserves pending proof through successor %s",
    (phase) => {
      const f = proofFixture(true);
      const before = f.snapshot([
        "review.json",
        "correction-review.json",
        "correction-incoming-review.json",
      ]);
      const result = f.run(
        "prepare-workflow-successor",
        [...f.args(), "--for-proof"],
        gitFault(f, phase),
      );
      expect(result.error).toBeUndefined();
      expect(result.signal).toBeNull();
      expectExit(result, 1);
      expect(result.stderr).toContain(
        "its process group and every notification-pipe holder exited.",
      );
      const reached = readFileSync(join(f.root, "fault-reached"), "utf8");
      if (phase === "lock race") {
        const trace = JSON.parse(reached);
        expect(trace.transactionExit).toBeGreaterThan(0);
        expect(trace.replacement).not.toBe(trace.admitted);
        expect(f.git(f.repo, "rev-parse", lockRef)).toBe(trace.replacement);
      } else {
        expect(reached).toBe(phase);
        expect(result.stderr).toMatch(/^Git read failed$/m);
        expect(f.git(f.repo, "for-each-ref", "--format=%(refname)", lockRef)).toBe("");
      }
      f.expectSnapshot(before);
      expect(f.git(f.repo, "rev-parse", "topic")).toBe(f.incoming);
      const next = f.git(f.repo, "rev-parse", bindingRef);
      if (phase === "after CAS") {
        expect(JSON.parse(f.git(f.repo, "show", `${next}:binding.json`))).toMatchObject({
          predecessor: f.binding,
          source: f.current,
        });
      } else {
        expect(next).toBe(f.binding);
      }
      f.expectAbsent("prepare-push-result.env", "prep.env", "gates.env");
    },
  );
});

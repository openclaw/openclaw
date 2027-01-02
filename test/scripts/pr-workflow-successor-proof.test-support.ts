import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createBaselineFixture, reuseBaselineFixture } from "./pr-baseline-native.test-support.js";
import { bindingRef } from "./pr-workflow-successor.test-support.js";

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

export function proofFixture(successor = false, baseline = false, resolvedBlocker = false) {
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

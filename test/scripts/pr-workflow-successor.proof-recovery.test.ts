import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { proofFixture } from "./pr-workflow-successor-proof.test-support.js";
import {
  bindingRef,
  describePosix,
  expectExit,
  gitFault,
  lockRef,
} from "./pr-workflow-successor.test-support.js";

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

describePosix("pending-proof correction publication", () => {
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

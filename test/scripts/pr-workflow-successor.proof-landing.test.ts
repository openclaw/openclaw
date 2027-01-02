import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { proofFixture } from "./pr-workflow-successor-proof.test-support.js";
import { describePosix, expectExit } from "./pr-workflow-successor.test-support.js";

describePosix("pending-proof correction publication", () => {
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
});

import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createBaselineFixture, reuseBaselineFixture } from "./pr-baseline-native.test-support.js";
import { reviewBase, reviewSuccessor } from "./pr-workflow-successor-selection.test-support.js";
import {
  bindingRef,
  describePosix,
  expectExit,
  gitFault,
  lockRef,
} from "./pr-workflow-successor.test-support.js";

const readyFixture = reuseBaselineFixture((root) => {
  const f = createBaselineFixture(root, 1, "IMPORTANT", undefined, "ready");
  const base = reviewBase(f, f.publish());
  writeFileSync(join(f.repo, "workflow-version"), "READY successor fixture\n");
  f.git(f.repo, "add", "workflow-version");
  f.git(f.repo, "commit", "-qm", "fix: READY workflow fixture");
  const successor = reviewSuccessor(f, base, "--ready-review");
  const files = f.snapshot([
    "prep-context.env",
    "pr-meta.json",
    "pr-meta.env",
    "review-mode.env",
    "review.json",
    "prep.env",
    "prepare-push-result.env",
  ]);
  return { ...f, ...base, ...successor, files };
});

describePosix("ordinary READY workflow succession", () => {
  it("upgrades the READY workflow across an owner profile-name change without rewriting evidence", () => {
    const f = readyFixture();
    mkdirSync(join(f.repo, ".local"), { recursive: true });
    writeFileSync(
      join(f.repo, ".local", "live.json"),
      JSON.stringify({
        head: {
          ref: "topic",
          sha: f.head,
          repo: {
            id: 1,
            node_id: "R_fixture",
            full_name: "fixture/repo",
            name: "repo",
            html_url: "https://github.com/fixture/repo",
            owner: { login: "fixture", name: "Profile Name" },
          },
        },
      }),
    );
    const result = f.run("prepare-workflow-successor", f.args);
    expectExit(result, 0);
    f.expectSnapshot(f.files);
    expect(f.prepGit("rev-parse", "HEAD")).toBe(f.head);
    expect(f.git(f.repo, "rev-parse", "topic")).toBe(f.head);
    f.prepGit("verify-commit", f.head);
    f.expectAbsent("gates.env", "correction-review.json");
    const archive = readdirSync(join(f.worktree, ".local")).find(
      (name) =>
        name.startsWith("prep-evidence.") && existsSync(f.local(`${name}/ready-review-snapshot`)),
    )!;
    for (const [name, bytes] of Object.entries(f.files)) {
      expect(readFileSync(f.local(`${archive}/${name}`))).toEqual(bytes);
    }
    expect(readFileSync(f.local(`${archive}/ready-review-snapshot`), "utf8")).toContain(
      ".local/correction-review.json absent",
    );
    const record = JSON.parse(f.git(f.repo, "show", `${bindingRef}:binding.json`));
    expect(record).toMatchObject({
      version: 3,
      predecessor: f.binding,
      source: f.current,
      continuation: {
        reviewKind: "ready",
        head: f.head,
        tree: f.tree,
        hostedHead: f.head,
        review: f.review,
      },
    });
    const reachable = new Set(
      f
        .git(f.repo, "rev-list", "--objects", bindingRef)
        .split("\n")
        .map((line) => line.split(" ")[0]),
    );
    for (const name of Object.keys(f.files)) {
      expect(reachable, name).toContain(f.prepGit("hash-object", "--no-filters", f.local(name)));
    }
    expectExit(f.run("prepare-gates"), 0);
    f.expectSnapshot(f.files);
    expect(f.prepGit("rev-parse", "HEAD")).toBe(f.head);
    expect(f.readLocal("gates.env").toString()).toContain("GATES_MODE=github_pending");
    expect(f.readLocal("gates.env").toString()).not.toMatch(
      /VERIFIED|PASSED|FULL_GATES|REMOTE_GATES/u,
    );
  });

  it.each(["implicit", "proof", "duplicate", "admin"])(
    "refuses the %s selector without effects",
    (fault) => {
      const f = readyFixture();
      const args =
        fault === "implicit"
          ? f.args.slice(0, -1)
          : [
              ...f.args,
              fault === "proof"
                ? "--for-proof"
                : fault === "admin"
                  ? "--current-workflow"
                  : "--ready-review",
            ];
      const gate = f.readLocal("gates.env");
      expect(f.run("prepare-workflow-successor", args).status).not.toBe(0);
      expect(f.git(f.repo, "rev-parse", bindingRef)).toBe(f.binding);
      f.expectSnapshot(f.files);
      expect(f.readLocal("gates.env")).toEqual(gate);
    },
  );

  it.each([
    "preparation head",
    "metadata head",
    "review head",
    "review verdict",
    "review mode",
    "correction",
    "pending proof",
    "symlink",
    "unsigned",
    "hosted alias",
    "completed alias",
  ])("refuses changed READY %s authority", (fault) => {
    const f = readyFixture();
    const args = [...f.args];
    if (fault === "preparation head") {
      f.writeLocal(
        "prep-context.env",
        f.readLocal("prep-context.env").toString().replace(f.head, f.source),
      );
    }
    if (fault === "metadata head") {
      f.writeLocal("pr-meta.env", f.readLocal("pr-meta.env").toString().replace(f.head, f.source));
    }
    if (fault === "review head" || fault === "review verdict") {
      const review = JSON.parse(f.readLocal("review.json").toString());
      if (fault === "review head") {
        review.pr.headSha = f.source;
      } else {
        review.recommendation = "NEEDS WORK";
      }
      f.writeLocal("review.json", JSON.stringify(review));
      args[args.indexOf("--expected-review") + 1] = f.prepGit(
        "hash-object",
        "--no-filters",
        f.local("review.json"),
      );
    }
    if (fault === "review mode") {
      f.writeLocal("review-mode.env", "REVIEW_MODE=main\n");
    }
    if (fault === "correction") {
      f.writeLocal("correction-review.json", "{}\n");
    }
    if (fault === "pending proof") {
      f.writeLocal("pending-proof-acceptance.json", "{}\n");
    }
    if (fault === "symlink") {
      unlinkSync(f.local("review.json"));
      symlinkSync(f.local("pr-meta.json"), f.local("review.json"));
    }
    if (fault === "unsigned") {
      f.prepGit("-c", "commit.gpgsign=false", "commit", "--amend", "--no-edit");
      const unsigned = f.prepGit("rev-parse", "HEAD");
      f.git(f.repo, "update-ref", "refs/heads/topic", unsigned);
      for (const name of Object.keys(f.files)) {
        f.writeLocal(name, f.readLocal(name).toString().replaceAll(f.head, unsigned));
      }
      args[args.indexOf("--expected-head") + 1] = unsigned;
      args[args.indexOf("--expected-hosted-head") + 1] = unsigned;
      args[args.indexOf("--expected-review") + 1] = f.prepGit(
        "hash-object",
        "--no-filters",
        f.local("review.json"),
      );
    }
    if (fault === "hosted alias") {
      args[args.indexOf("--expected-hosted-head") + 1] = f.source;
    }
    if (fault === "completed alias") {
      const alias = f.prepGit(
        "commit-tree",
        "-S",
        f.tree,
        "-p",
        f.head,
        "-m",
        "Same-tree completed alias",
      );
      f.writeLocal(
        "prep.env",
        f
          .readLocal("prep.env")
          .toString()
          .replace(`LOCAL_PREP_HEAD_SHA=${f.head}`, `LOCAL_PREP_HEAD_SHA=${alias}`),
      );
    }
    const gate = f.readLocal("gates.env");
    const result = f.run("prepare-workflow-successor", args);
    expect(result.status, result.stdout + result.stderr).not.toBe(0);
    expect(f.git(f.repo, "rev-parse", bindingRef)).toBe(f.binding);
    expect(f.readLocal("gates.env")).toEqual(gate);
    expect(f.git(f.repo, "rev-parse", "topic")).toBe(
      fault === "unsigned" ? f.prepGit("rev-parse", "HEAD") : f.head,
    );
  });

  it.each(["auto", "queue", "unknown", "closed", "changed head"])(
    "refuses a live %s observation without treating missing authority as absence",
    (fault) => {
      const f = readyFixture();
      const live: Record<string, unknown> = {
        id: "PR_fixture",
        number: 42,
        url: "https://github.com/fixture/repo/pull/42",
        state: "OPEN",
        headRefOid: f.head,
        baseRefName: "main",
        isDraft: false,
        mergeCommit: null,
        autoMergeRequest: null,
        isInMergeQueue: false,
        isMergeQueueEnabled: false,
        mergeable: "MERGEABLE",
        mergeStateStatus: "CLEAN",
      };
      if (fault === "auto") {
        live.autoMergeRequest = { mergeMethod: "SQUASH" };
      }
      if (fault === "queue") {
        live.isInMergeQueue = true;
      }
      if (fault === "unknown") {
        delete live.isInMergeQueue;
      }
      if (fault === "closed") {
        live.state = "CLOSED";
      }
      if (fault === "changed head") {
        live.headRefOid = f.source;
      }
      mkdirSync(join(f.repo, ".local"), { recursive: true });
      writeFileSync(join(f.repo, ".local/merge-live.json"), JSON.stringify(live));
      const gate = f.readLocal("gates.env");
      const result = f.run("prepare-workflow-successor", f.args);
      expect(result.status, result.stdout + result.stderr).not.toBe(0);
      expect(f.git(f.repo, "rev-parse", bindingRef)).toBe(f.binding);
      expect(f.readLocal("gates.env")).toEqual(gate);
      f.expectSnapshot(f.files);
    },
  );

  it.each(["archive", "before CAS", "after CAS", "lock race"] as const)(
    "retains source and fails closed on %s interruption",
    (phase) => {
      const f = readyFixture();
      const gate = f.readLocal("gates.env");
      const previousArchives = new Set(readdirSync(join(f.worktree, ".local")));
      if (phase === "archive") {
        writeFileSync(
          join(f.root, "bin/cp"),
          `#!/bin/sh
if [ "$#" -eq 3 ] && [ "$1" = -p ] && [ "$2" = .local/pr-meta.json ]; then
  case "$3" in
    .local/prep-evidence.*/)
      echo 'fixture READY metadata archive interruption' >&2
      exit 74 ;;
  esac
fi
command -p cp "$@"
`,
          { mode: 0o700 },
        );
      }
      const extra = phase === "archive" ? {} : gitFault(f, phase);
      const result = f.run("prepare-workflow-successor", f.args, extra);
      expectExit(result, 1);
      if (phase === "archive") {
        expect(result.stderr).toContain("fixture READY metadata archive interruption");
        expect(f.readLocal("gates.env")).toEqual(gate);
      } else {
        const reached = readFileSync(join(f.root, "fault-reached"), "utf8");
        if (phase === "lock race") {
          const trace = JSON.parse(reached);
          expect(trace.transactionExit).toBeGreaterThan(0);
          expect(trace.replacement).not.toBe(trace.admitted);
          expect(f.git(f.repo, "rev-parse", lockRef)).toBe(trace.replacement);
        } else {
          expect(reached).toBe(phase);
        }
        f.expectAbsent("gates.env");
      }
      const archives = readdirSync(join(f.worktree, ".local")).filter(
        (name) => name.startsWith("prep-evidence.") && !previousArchives.has(name),
      );
      expect(archives).toHaveLength(1);
      expect(f.readLocal(`${archives[0]}/gates.env`)).toEqual(gate);
      const expectRetained = () => {
        f.expectSnapshot(f.files);
        expect(f.prepGit("rev-parse", "HEAD")).toBe(f.head);
        expect(f.git(f.repo, "rev-parse", "topic")).toBe(f.head);
      };
      expectRetained();
      const next = f.git(f.repo, "rev-parse", bindingRef);
      if (phase !== "after CAS") {
        expect(next).toBe(f.binding);
        return;
      }
      expect(next).not.toBe(f.binding);
      expect(JSON.parse(f.git(f.repo, "show", `${next}:binding.json`))).toMatchObject({
        version: 3,
        predecessor: f.binding,
        source: f.current,
        continuation: {
          reviewKind: "ready",
          head: f.head,
          tree: f.tree,
          hostedHead: f.head,
          review: f.review,
        },
      });
      const retry = f.run("prepare-workflow-successor", f.args);
      expectExit(retry, 1);
      expect(retry.stderr).toContain("Workflow successor identity changed");
      expect(f.git(f.repo, "rev-parse", bindingRef)).toBe(next);
      f.expectAbsent("gates.env");
      expectRetained();
    },
  );
});

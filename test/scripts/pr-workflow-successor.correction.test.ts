import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { fixture } from "./pr-workflow-successor-selection.test-support.js";
import {
  bindingRef,
  describePosix,
  expectExit,
  gitFault,
  lockRef,
  verifyPublishedMerge,
} from "./pr-workflow-successor.test-support.js";

describePosix("correction-only workflow succession", () => {
  it.each([false, true])(
    "preserves signed correction and alias authority, baseline=%s",
    (baseline) => {
      const f = fixture(baseline);
      const previousArchives = new Set(readdirSync(join(f.worktree, ".local")));
      expectExit(f.transition(), 0);
      f.unchanged();
      f.expectAbsent("gates.env", "prepare-push-result.env", "prepare-sync-result.env");
      const next = f.git(f.repo, "rev-parse", bindingRef);
      const record = JSON.parse(f.git(f.repo, "show", `${next}:binding.json`));
      expect(record).toMatchObject({
        version: 2,
        predecessor: f.binding,
        source: f.current,
        continuation: { head: f.head, tree: f.tree, hostedHead: f.hosted, review: f.review },
      });
      expect(f.git(f.repo, "rev-parse", `${next}^@`).split("\n")).toEqual([
        f.binding,
        f.current,
        f.head,
        f.hosted,
      ]);
      const archives = readdirSync(join(f.worktree, ".local")).filter(
        (name) => name.startsWith("prep-evidence.") && !previousArchives.has(name),
      );
      expect(archives).toHaveLength(1);
      for (const name of previousArchives) {
        if (name.startsWith("prep-evidence.")) {
          expect(existsSync(f.local(name))).toBe(true);
        }
      }
      const [archive] = archives;
      expect(readFileSync(f.local(`${archive}/gates.env`)).equals(f.originalGate)).toBe(true);
      expect(readFileSync(f.local(`${archive}/prep.env`)).equals(f.readLocal("prep.env"))).toBe(
        true,
      );
      for (const command of ["prepare-push", "prepare-sync-head", "merge-verify"]) {
        const denied = f.run(command);
        expect(denied.status, denied.stdout + denied.stderr).not.toBe(0);
        expect(denied.stdout + denied.stderr).toContain("gates.env");
        expect(f.git(f.repo, "rev-parse", "topic")).toBe(f.hosted);
      }
      f.unchanged();
      expectExit(f.run("prepare-gates"), 0);
      f.unchanged();
      const gates = f.readLocal("gates.env").toString();
      expect(gates).toContain(`HOSTED_GATES_TARGET_HEAD_SHA=${f.hosted}\n`);
      expect(gates).not.toMatch(/VERIFIED|PASSED|FULL_GATES|REMOTE_GATES/u);
      expectExit(f.run("prepare-push"), 0);
      expect(f.git(f.repo, "rev-parse", "topic")).toBe(f.hosted);
      expect(f.prepGit("rev-parse", "HEAD")).toBe(f.head);
      expect(f.prepGit("hash-object", "--no-filters", f.local("correction-review.json"))).toBe(
        f.review,
      );
      expect(f.readLocal("prep.env").toString()).toContain(`LOCAL_PREP_HEAD_SHA=${f.head}\n`);
      expect(f.readLocal("prep.env").toString()).toContain(`PREP_HEAD_SHA=${f.hosted}\n`);
      expect(f.git(f.repo, "rev-parse", bindingRef)).toBe(next);
      expectExit(verifyPublishedMerge(f, f.hosted), 0);
      expect(f.readLocal("merge-check-target").toString()).toBe(`${f.hosted}\n`);
      console.info("successor authority proof", {
        outcome: "allowed",
        baseline,
        predecessor: f.binding,
        successor: next,
        local: f.head,
        hosted: f.hosted,
        gateTarget: f.hosted,
        mergeChecksTarget: f.readLocal("merge-check-target").toString().trim(),
      });
    },
  );

  it("refuses the final binding write after admitted operation ownership is replaced", () => {
    const f = fixture();
    const previousArchives = new Set(readdirSync(join(f.worktree, ".local")));
    const result = f.transition(gitFault(f, "lock race"));
    const trace = JSON.parse(readFileSync(join(f.root, "fault-reached"), "utf8"));
    expect(trace.transactionExit).not.toBe(0);
    expect(result.status, result.stdout + result.stderr).not.toBe(0);
    expect(trace.replacement).not.toBe(trace.admitted);
    expect(f.git(f.repo, "rev-parse", lockRef)).toBe(trace.replacement);
    expect(f.git(f.repo, "rev-parse", bindingRef)).toBe(f.binding);
    f.unchanged();
    f.expectAbsent("gates.env");
    const archives = readdirSync(join(f.worktree, ".local")).filter(
      (name) => name.startsWith("prep-evidence.") && !previousArchives.has(name),
    );
    expect(archives).toHaveLength(1);
    expect(readFileSync(f.local(`${archives[0]}/gates.env`)).equals(f.originalGate)).toBe(true);
    expect(readFileSync(f.local(`${archives[0]}/prep.env`)).equals(f.readLocal("prep.env"))).toBe(
      true,
    );
    console.info("successor authority proof", {
      outcome: "replaced-lock-refused",
      ...trace,
      wrapperExit: result.status,
      retainedBinding: f.git(f.repo, "rev-parse", bindingRef),
      retainedLock: f.git(f.repo, "rev-parse", lockRef),
    });
  });

  it.each([
    "binding",
    "from",
    "to",
    "head",
    "tree",
    "review",
    "hosted",
    "mode",
    "capture",
    "pending",
    "lock",
  ])("refuses %s drift before retiring qualification", (fault) => {
    const f = fixture();
    const overrides: Parameters<typeof f.args>[0] = {};
    const key = (
      {
        binding: "--expected-binding",
        from: "--from-workflow",
        to: "--to-workflow",
        head: "--expected-head",
        tree: "--expected-tree",
        review: "--expected-review",
        hosted: "--expected-hosted-head",
      } as Record<string, string>
    )[fault];
    if (key) {
      Object.assign(overrides, { [key]: f.incoming });
    }
    if (fault === "mode") {
      f.writeLocal(
        "prep-context.env",
        f
          .readLocal("prep-context.env")
          .toString()
          .replace("PREP_REVIEW_MODE=correction", "PREP_REVIEW_MODE=ready"),
      );
    }
    if (fault === "capture") {
      f.writeLocal("merge-output.log", "");
    }
    if (fault === "pending") {
      f.writeLocal("gates.env", "PENDING_CRABBOX_RUN_ID=123\n");
    }
    if (fault === "lock") {
      f.git(f.repo, "update-ref", lockRef, f.head);
    }
    const gate = f.readLocal("gates.env");
    const result = f.run("prepare-workflow-successor", f.args(overrides));
    expect(result.status, result.stdout + result.stderr).not.toBe(0);
    expect(f.git(f.repo, "rev-parse", bindingRef)).toBe(f.binding);
    expect(f.readLocal("gates.env").equals(gate)).toBe(true);
    expect(f.prepGit("rev-parse", "HEAD")).toBe(f.head);
  });

  it.each(["before invalidation", "before CAS", "after CAS", "race"] as const)(
    "retains authority through %s interruption",
    (phase) => {
      const f = fixture();
      let extra: NodeJS.ProcessEnv;
      if (phase === "before invalidation") {
        const realRm = spawnSync("sh", ["-c", "command -v rm"], {
          env: f.env,
          encoding: "utf8",
        }).stdout.trim();
        writeFileSync(
          join(f.root, "bin/rm"),
          `#!/bin/sh\nif [ "$1" = .local/gates.env ]; then exit 74; fi\nexec '${realRm}' "$@"\n`,
          { mode: 0o700 },
        );
        extra = {};
      } else {
        extra = gitFault(f, phase);
      }
      const result = f.transition(extra);
      expect(result.status, result.stdout + result.stderr).not.toBe(0);
      if (phase !== "before invalidation") {
        expect(readFileSync(join(f.root, "fault-reached"), "utf8")).toBe(phase);
      }
      f.unchanged();
      expect(existsSync(f.local("gates.env"))).toBe(phase === "before invalidation");
      const next = f.git(f.repo, "rev-parse", bindingRef);
      if (phase === "after CAS") {
        expect(JSON.parse(f.git(f.repo, "show", `${next}:binding.json`))).toMatchObject({
          predecessor: f.binding,
          source: f.current,
        });
      } else {
        expect(next).toBe(phase === "race" ? f.head : f.binding);
      }
      expect(
        readdirSync(join(f.worktree, ".local")).some((name) => name.startsWith("prep-evidence.")),
      ).toBe(true);
    },
  );

  it("rejects generic/current-workflow switches and duplicate selectors at the actual entrypoint", () => {
    const f = fixture();
    for (const args of [
      f.args().slice(0, -1),
      [...f.args(), "--current-workflow"],
      [...f.args().slice(0, -2), "--expected-head", f.head],
    ]) {
      expectExit(f.run("prepare-workflow-successor", args), 2);
    }
    expect(f.git(f.repo, "rev-parse", bindingRef)).toBe(f.binding);
    f.unchanged();
  });
});

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { configureMerge, expectExit } from "./pr-merge-assertions.test-support.js";
import { createMergeOutcomeFixtureHarness } from "./pr-merge-outcome.test-support.js";

const { fixture, describePosix, gitEnv, outcomeRef, scripts } = createMergeOutcomeFixtureHarness();

describePosix("persisted native v2 retention", () => {
  it("loads the exact v2026.12.10 fork receipt and its predecessor offline", () => {
    const f = fixture();
    const receipt = "18c9bf28063dc9c21c3f98b9eb9c936056ef4db9";
    const options = { cwd: f.repo, env: { ...gitEnv, GIT_NO_LAZY_FETCH: "1" } };
    const archive = readFileSync(
      new URL("../fixtures/pr-merge-retention-compat/v2026.12.10.objects", import.meta.url),
      "utf8",
    );
    const ids = new Set<string>();
    for (const record of archive.split(/(?=^@@ )/m)) {
      const [header, type, oid] = /^@@ (blob|tree|commit) ([0-9a-f]{40})\n/.exec(record) ?? [];
      if (!header || !type || !oid) {
        throw new Error("Invalid archived Git object header");
      }
      const args =
        type === "tree" ? ["mktree", "--missing"] : ["hash-object", "-w", "-t", type, "--stdin"];
      const actual = execFileSync("git", args, {
        ...options,
        input: record.slice(header.length),
        encoding: "utf8",
      }).trim();
      expect(actual).toBe(oid);
      expect(f.git(["cat-file", "-t", oid])).toBe(type);
      ids.add(oid);
    }
    expect(ids.size).toBe(16);
    f.git(["update-ref", outcomeRef, receipt, "0".repeat(40)]);
    const loaded = execFileSync(
      "bash",
      [
        "-c",
        'set -euo pipefail; source "$1/pr-lib/operation-lock.sh"; source "$1/pr-lib/merge-outcome.sh"; merge_outcome_load_local 123; printf "%s\\n" "$MERGE_OUTCOME_OID" "$MERGE_OUTCOME_RECORD"',
        "load-release-receipt",
        scripts,
      ],
      { ...options, encoding: "utf8" },
    )
      .trim()
      .split("\n");
    expect(loaded[0]).toBe(receipt);
    expect(JSON.parse(loaded[1]!)).toMatchObject({
      version: 2,
      phase: "merged",
      previous: "ed70ba06d6e04bff5bc6478cb519271d3cef2517",
      retention: { remote: { protection: { kind: "auto-delete-disabled" } } },
    });
  });

  it("resumes a delayed fork completion without redispatch or cleanup", () => {
    const f = fixture();
    const fork = f.fork();
    f.bindWorkflow();
    configureMerge(f, {
      retentionForkRepository: {
        ...f.state().retentionForkRepository,
        delete_branch_on_merge: false,
      },
      issueCommentsErrorAt: 1,
    });
    expectExit(f.retain(), 1);
    const receipt = f.git(["rev-parse", outcomeRef]);
    const { retention, landed } = f.record();
    expect(f.record()).toMatchObject({
      version: 2,
      phase: "merged",
      retention: { remote: { protection: { kind: "auto-delete-disabled" } } },
    });
    expect(f.state()).toMatchObject({ mutations: 1, posts: 0 });

    f.traceGit();
    expectExit(f.complete(receipt));
    const final = f.git(["rev-parse", outcomeRef]);
    expect(f.record()).toMatchObject({ version: 2, phase: "retained", landed, retention });
    expect(f.git(["merge-base", "--is-ancestor", receipt, final])).toBe("");
    expectExit(f.complete(final));
    expect(f.git(["rev-parse", outcomeRef])).toBe(final);
    expect(f.git(["rev-parse", retention.binding.ref])).toBe(retention.binding.oid);
    expect(f.git(["-C", f.worktree, "rev-parse", "HEAD"])).toBe(f.head);
    expect(f.git(["--git-dir=" + fork, "rev-parse", "refs/heads/topic"])).toBe(f.head);
    expect(f.state()).toMatchObject({ mutations: 1, posts: 1 });
    const commands = f.trace().filter(({ event }) => event === "start");
    expect(commands.length).toBeGreaterThan(0);
    expect(commands.filter(({ argv }) => argv?.includes("push"))).toEqual([]);
  });
});

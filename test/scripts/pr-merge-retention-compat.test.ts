import { statSync } from "node:fs";
import { expect, it } from "vitest";
import { configureMerge, expectExit, observeMerged } from "./pr-merge-assertions.test-support.js";
import { createMergeOutcomeFixtureHarness } from "./pr-merge-outcome.test-support.js";

const { fixture, describePosix, outcomeRef } = createMergeOutcomeFixtureHarness();
const bindingRef = "refs/openclaw/pr-workflow-bindings/123";

// Captured from the native writer at 82a6d2b4; rebind only its Git objects and worktree inode.
function persistJournalFrom82a6d2b4(f: ReturnType<typeof fixture>, landed: string) {
  const binding = f.git(["rev-parse", bindingRef]);
  const { dev, ino } = statSync(f.worktree, { bigint: true });
  const intent = {
    version: 2,
    repo: {
      id: "R_kgDOQb6kRw",
      nameWithOwner: "fixture/repo",
      url: "https://github.com/fixture/repo",
    },
    pr: 123,
    prId: "fixture-pr",
    base: "main",
    head: f.head,
    localHead: f.head,
    main: f.base,
    method: "squash",
    route: "immediate",
    attempt: "3b1b6a0e-e33a-46a8-bd65-99e4f8f1f107",
    phase: "intent",
    accepted: false,
    landed: null,
    retention: {
      remote: {
        repository: { id: 222, nameWithOwner: "fork/repo", url: "https://github.com/fork/repo" },
        ref: "refs/heads/topic",
        head: f.head,
        protection: { kind: "auto-delete-disabled" },
      },
      localRefs: { "pr-123": f.head, "pr-123-prep": f.head, "temp/pr-123": null },
      nativeHead: f.head,
      nativeTree: f.git(["rev-parse", `${f.head}^{tree}`]),
      nativeIdentity: `${dev}:${ino}`,
      binding: { ref: bindingRef, oid: binding },
    },
    previous: null,
  };
  const persist = (phase: "intent" | "merged", accepted: boolean, previous: string | null) => {
    const merged = phase === "merged" ? landed : null;
    const record = { ...intent, phase, accepted, landed: merged, previous };
    const blob = f.git(["hash-object", "-w", "--stdin"], JSON.stringify(record) + "\n");
    const tree = f.git(["mktree"], `100644 blob ${blob}\toutcome.json\n`);
    const parents = [binding, f.base, f.head, ...(merged ? [merged] : [])].toSorted();
    return f.commit(tree, previous ? [...parents, previous] : parents, "Native PR merge outcome\n");
  };
  const initial = persist("intent", false, null);
  const accepted = persist("intent", true, initial);
  const receipt = persist("merged", true, accepted);
  f.git(["update-ref", outcomeRef, receipt, "0".repeat(40)]);
  return { receipt, retention: intent.retention };
}

describePosix("persisted native v2 retention", () => {
  it("completes the 82a6d2b4 fork receipt and rechecks it without dispatch or cleanup", () => {
    const f = fixture();
    const fork = f.fork();
    f.bindWorkflow();
    expectExit(f.verify());
    const landed = f.commit(f.git(["rev-parse", `${f.head}^{tree}`]), [f.base], "Squash PR #123\n");
    f.git(["push", "-q", "origin", `${landed}:refs/heads/main`]);
    configureMerge(f, {
      retentionForkRepository: {
        ...f.state().retentionForkRepository,
        delete_branch_on_merge: false,
      },
    });
    observeMerged(f, landed);
    const { receipt, retention } = persistJournalFrom82a6d2b4(f, landed);
    f.traceGit();
    expectExit(f.complete(receipt));
    const final = f.git(["rev-parse", outcomeRef]);
    expect(f.record()).toMatchObject({ version: 2, phase: "retained", landed, retention });
    expect(f.git(["merge-base", "--is-ancestor", receipt, final])).toBe("");
    expectExit(f.complete(final));
    expect(f.git(["rev-parse", outcomeRef])).toBe(final);
    expect(f.git(["rev-parse", bindingRef])).toBe(retention.binding.oid);
    expect(f.git(["-C", f.worktree, "rev-parse", "HEAD"])).toBe(f.head);
    expect(f.git(["--git-dir=" + fork, "rev-parse", "refs/heads/topic"])).toBe(f.head);
    expect(f.state()).toMatchObject({ posts: 1, mutations: 0 });
    const commands = f.trace().filter(({ event }) => event === "start");
    expect(commands.length).toBeGreaterThan(0);
    expect(commands.filter(({ argv }) => argv?.includes("push"))).toEqual([]);
  });
});

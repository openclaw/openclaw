import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { describePosix, useMainRefreshFixture } from "./pr-main-refresh.test-support.js";

const fixture = useMainRefreshFixture();

describePosix("native PR main refresh boundaries", () => {
  it("completes supervised prepare with three fresh checkpoints and exact stamps", () => {
    const f = fixture();
    f.env.OPENCLAW_PR_PHASE_TIMINGS = "1";
    f.env.LC_ALL = "C";
    const result = f.run("prepare-run");
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("prepare-run complete for PR #42");
    expect(result.stdout).toContain("Remote branch already at local prep HEAD; skipping push.");
    expect(result.stderr).toMatch(/^openclaw-pr-timing phase=operation-lock seconds=\d+\.\d{3}$/m);
    expect(f.events().filter((e) => e.kind === "main-fetch")).toHaveLength(3);
    const stamp = readFileSync(join(f.local, "prep.env"), "utf8");
    expect(stamp).toContain(`PREP_HEAD_SHA=${f.head}\n`);
    expect(stamp).toContain(`LOCAL_PREP_HEAD_SHA=${f.head}\n`);
    expect(stamp).toContain(`PREP_MAINLINE_BASE_SHA=${f.main}\n`);
    expect(stamp).toContain("PREP_REPLACED_HOSTED_ANCESTRY=false\n");
    expect(stamp).toContain("PREP_AUTHOR_ACCESS=maintainer\n");
    expect(readFileSync(join(f.local, "prep-context.env"), "utf8")).toContain(
      "PR_AUTHOR_ACCESS_AT_PREP=maintainer\n",
    );
    expect(
      f.git(f.canonical, "for-each-ref", "--format=%(refname)", "refs/openclaw/pr-operation-locks"),
    ).toBe("");
    expect(f.git(f.canonical, "rev-parse", "HEAD")).toBe(f.main);
    expect(f.events().filter((e) => e.kind === "unexpected-push")).toEqual([]);
  });

  it("retires prior publication evidence only after a fresh reviewed preparation", () => {
    const f = fixture();
    const firstPrepare = f.run("prepare-run");
    expect(firstPrepare.status, firstPrepare.stdout + firstPrepare.stderr).toBe(0);
    f.git(f.worktree, "commit", "--allow-empty", "-qm", "reviewed fixup");
    const published = f.git(f.worktree, "rev-parse", "HEAD");
    const gitShim = join(f.root, "bin", "git");
    const realGit = f.realGit;
    const updateMetadata = [
      'const fs = require("node:fs")',
      "const file = process.argv[1]",
      'const control = JSON.parse(fs.readFileSync(file, "utf8"))',
      "control.metadata.headRefOid = process.argv[2]",
      "fs.writeFileSync(file, JSON.stringify(control))",
    ].join(";");
    writeFileSync(
      gitShim,
      `#!/bin/sh
if [ "$1" = push ] && [ "$2" = "--force-with-lease=refs/heads/topic:${f.head}" ] && [ "$4" = "${published}:refs/heads/topic" ]; then
  "${realGit}" "$@" || exit "$?"
  "${realGit}" -C "${f.origin}" update-ref refs/pull/42/head "${published}" || exit "$?"
  "${process.execPath}" -e '${updateMetadata}' "${join(f.root, "control.json")}" "${published}"
  exit "$?"
fi
${readFileSync(gitShim, "utf8")}
`,
    );
    f.env.OPENCLAW_PR_PUSH_MODE = "git";
    f.env.OPENCLAW_ALLOW_UNSIGNED_GIT_PUSH = "1";
    const firstPublish = f.run("prepare-sync-head");
    expect(firstPublish.status, firstPublish.stdout + firstPublish.stderr).toBe(0);
    expect(f.git(f.origin, "rev-parse", "refs/heads/topic")).toBe(published);
    const artifacts = [
      "prep-context.env",
      "prep.env",
      "gates.env",
      "prepare-push-result.env",
      "prepare-sync-result.env",
      "prep.md",
    ];
    const priorEvidence = artifacts.map(
      (name) => [name, readFileSync(join(f.local, name), "utf8")] as const,
    );
    expect(readFileSync(join(f.local, "prep.env"), "utf8")).toContain(
      `PR_HEAD_SHA_BEFORE=${f.head}\n`,
    );

    f.git(f.worktree, "commit", "--allow-empty", "-qm", "new contribution to review");
    const reviewed = f.git(f.worktree, "rev-parse", "HEAD");
    f.git(
      f.worktree,
      "push",
      "origin",
      `${reviewed}:refs/heads/topic`,
      `${reviewed}:refs/pull/42/head`,
    );
    f.configure({ metadata: { ...f.metadata, headRefOid: reviewed } });
    for (const command of ["review-init", "review-checkout-pr"]) {
      const result = f.run(command);
      expect(result.status, result.stdout + result.stderr).toBe(0);
    }
    for (const name of ["review.md", "review.json"]) {
      const path = join(f.local, name);
      writeFileSync(path, readFileSync(path, "utf8").replaceAll(f.head, reviewed));
    }
    const nextPrepare = f.run("prepare-run");
    expect(nextPrepare.status, nextPrepare.stdout + nextPrepare.stderr).toBe(0);
    expect(readFileSync(join(f.local, "prep-context.env"), "utf8")).toContain(
      `PR_HEAD_SHA_BEFORE=${reviewed}\n`,
    );
    expect(readFileSync(join(f.local, "prep.env"), "utf8")).toContain(
      `PREP_HEAD_SHA=${reviewed}\n`,
    );
    const retained = readdirSync(f.local).filter((name) => name.startsWith("prep-evidence."));
    expect(retained).toHaveLength(1);
    for (const directory of retained) {
      for (const [name, contents] of priorEvidence) {
        expect(readFileSync(join(f.local, directory, name), "utf8")).toBe(contents);
      }
    }
    const sync = f.run("prepare-sync-head");
    expect(sync.status, sync.stdout + sync.stderr).toBe(0);
    expect(f.git(f.origin, "rev-parse", "refs/heads/topic")).toBe(reviewed);
    expect(f.events().filter((e) => e.kind === "unexpected-push")).toEqual([]);
  });

  it("completes supervised merge with two checkpoints and releases its exact lock after cleanup", () => {
    const f = fixture();
    f.seedPreparedMerge();
    const before = f.events().length;
    const result = f.run("merge-run");
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("merge-run complete for PR #42");
    const landed = f.git(f.origin, "rev-parse", "refs/heads/main");
    expect(
      JSON.parse(f.git(f.canonical, "show", "refs/openclaw/pr-merge-outcomes/42:outcome.json")),
    ).toMatchObject({ phase: "complete", head: f.head, main: f.main, landed });
    expect(f.git(f.canonical, "rev-parse", `${landed}^{tree}`)).toBe(
      f.git(f.canonical, "rev-parse", `${f.head}^{tree}`),
    );
    expect(f.events().filter((e) => e.kind === "leased-cleanup")).toHaveLength(1);
    expect(f.events().filter((e) => e.kind === "unexpected-push")).toEqual([]);
    expect(
      f
        .events()
        .slice(before)
        .filter((e) => e.kind === "main-fetch"),
    ).toHaveLength(2);
    expect(existsSync(f.worktree)).toBe(false);
    expect(
      f.git(f.canonical, "for-each-ref", "--format=%(refname)", "refs/openclaw/pr-operation-locks"),
    ).toBe("");
    const outcome = f.git(f.canonical, "rev-parse", "refs/openclaw/pr-merge-outcomes/42");
    f.git(f.canonical, "update-ref", "-d", "refs/remotes/origin/main");
    for (const command of [
      ["merge-run", "42"],
      ["merge-complete", "42", outcome, "--confirmed-operator-completion"],
    ]) {
      const resumed = f.run(command);
      expect(resumed.status, resumed.stdout + resumed.stderr).toBe(0);
      expect(resumed.stdout).toContain("already complete for PR #42; no side effects.");
      expect(f.git(f.canonical, "rev-parse", "refs/openclaw/pr-merge-outcomes/42")).toBe(outcome);
      expect(existsSync(f.worktree)).toBe(false);
      for (const ref of [
        "pr-workflow-bindings",
        "pr-workflow-qualification",
        "pr-operation-locks",
      ]) {
        expect(f.git(f.canonical, "for-each-ref", `refs/openclaw/${ref}`)).toBe("");
      }
    }
    expect(f.events().filter((e) => e.kind === "leased-cleanup")).toHaveLength(1);
    expect(f.events().filter((e) => e.kind === "unexpected-push")).toEqual([]);
  });
  it.each([2, 3])(
    "releases the drained operation lock when checkpoint %s fails after preparation mutated state",
    (checkpoint) => {
      const f = fixture();
      f.configure({ failFetchAt: checkpoint });
      const result = f.run("prepare-run");
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("Released the operation lock for PR #42 after exit code 1");
      expect(existsSync(join(f.local, "prep-context.env"))).toBe(true);
      expect(existsSync(join(f.local, "gates.env"))).toBe(checkpoint === 3);
      expect(existsSync(join(f.local, "prep.env"))).toBe(false);
      expect(f.events().filter((e) => e.kind === "main-fetch")).toHaveLength(checkpoint);
      expect(f.git(f.canonical, "for-each-ref", "refs/openclaw/pr-operation-locks")).toBe("");
    },
  );

  it("refreshes gate and publication snapshots when a newly reviewed head rebuilds preparation", () => {
    const f = fixture();
    const prepare = f.run("prepare-run");
    expect(prepare.status, prepare.stdout + prepare.stderr).toBe(0);
    f.configure({ metadata: { ...f.metadata, headRefOid: f.sameTreeHead } });
    f.git(
      f.canonical,
      "push",
      "origin",
      `${f.sameTreeHead}:refs/heads/topic`,
      `${f.sameTreeHead}:refs/pull/42/head`,
    );
    f.git(f.worktree, "fetch", "origin", "refs/pull/42/head:refs/heads/pr-42");
    for (const artifact of ["pr-meta.env", "pr-meta.json", "review.json", "review.md"]) {
      const path = join(f.local, artifact);
      writeFileSync(path, readFileSync(path, "utf8").replaceAll(f.head, f.sameTreeHead));
    }
    const before = f.events().length;
    const result = f.run("prepare-push");
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("rerunning prepare gates before push");
    expect(
      f
        .events()
        .slice(before)
        .filter((e) => e.kind === "main-fetch"),
    ).toHaveLength(3);
    expect(readFileSync(join(f.local, "gates.env"), "utf8")).toContain(
      `HOSTED_GATES_TARGET_HEAD_SHA=${f.sameTreeHead}\n`,
    );
    expect(readFileSync(join(f.local, "prep.env"), "utf8")).toContain(
      `PREP_HEAD_SHA=${f.sameTreeHead}\n`,
    );
  });
  it("keeps nested preparation coherent and refreshes after hosted gates", () => {
    const f = fixture();
    f.configure({ moveAfterFirstFetch: true, moveAtGate: true });
    const result = f.run("prepare-run", "bash", f.worktree);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    const events = f.events();
    expect(events.filter((e) => e.kind === "fetched").map((e) => e.sha)).toEqual([
      f.main,
      f.movedMain,
      f.gateMain,
    ]);
    const gateCheckpoint = events.findIndex((e) => e.kind === "fetched" && e.sha === f.movedMain);
    const hostedGate = events.findIndex((e) => e.kind === "hosted-gate");
    expect(hostedGate).toBeGreaterThan(gateCheckpoint);
    const gateDecisions = events
      .slice(gateCheckpoint + 1, hostedGate)
      .filter((e) => e.kind === "git-decision")
      .map((e) => e.args);
    const gateBase = f.git(f.worktree, "merge-base", f.movedMain, f.head);
    expect(gateBase).toBe(f.main);
    expect(gateDecisions).toContainEqual(["merge-base", f.movedMain, f.head]);
    expect(gateDecisions).toContainEqual(["diff", "--name-only", gateBase, f.head]);
    const publicationCheckpoint = events.findIndex(
      (e) => e.kind === "fetched" && e.sha === f.gateMain,
    );
    expect(publicationCheckpoint).toBeGreaterThan(hostedGate);
    expect(
      events
        .slice(publicationCheckpoint + 1)
        .filter((e) => e.kind === "git-decision")
        .map((e) => e.args),
    ).toContainEqual(["merge-base", f.head, f.gateMain]);
    expect(f.git(f.worktree, "rev-parse", "HEAD")).toBe(f.head);
  });

  it("keeps hosted membership on the gate snapshot when the API base advances only in the remote", () => {
    const f = fixture();
    const remoteOnlyBase = f.git(
      f.origin,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit-tree",
      `${f.main}^{tree}`,
      "-p",
      f.main,
      "-m",
      "test: remote-only main advancement",
    );
    f.configure({ remoteOnlyBase });
    const result = f.run("prepare-run");
    const events = f.events();
    const baseRead = events.findIndex((e) => e.kind === "remote-only-base");
    expect(events[baseRead]).toEqual({
      kind: "remote-only-base",
      sha: remoteOnlyBase,
      localObject: false,
    });
    expect(
      events
        .slice(0, baseRead)
        .filter((e) => e.kind === "fetched")
        .map((e) => e.sha),
    ).toEqual([f.main, f.main]);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(events.filter((e) => e.kind === "fetched").map((e) => e.sha)).toEqual([
      f.main,
      f.main,
      remoteOnlyBase,
    ]);
    expect(readFileSync(join(f.local, "prep.env"), "utf8")).toContain(`PREP_HEAD_SHA=${f.head}\n`);
  });
});

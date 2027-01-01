import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { listDirectoryTreeStrictSync } from "../../src/infra/directory-walk.js";
import {
  configureMerge,
  expectAncestors,
  expectCapturedFiles,
  expectExit,
  expectRetained,
} from "./pr-merge-assertions.test-support.js";
import { createMergeOutcomeFixtureHarness } from "./pr-merge-outcome.test-support.js";
import { createPriorCiCandidateFactory } from "./pr-merge-prior-ci.test-support.js";
import {
  copyPrWrapperSources,
  createIndependentPrFixtureEnv,
  linkPrWrapperDependencies,
} from "./pr-wrapper.test-support.js";

const { fixture, reuseCompletedSetup, outcomeRef, describePosix } =
  createMergeOutcomeFixtureHarness();
const bindingRef = "refs/openclaw/pr-workflow-bindings/123";
const wrapper = readFileSync("scripts/pr", "utf8");
const gitOwner = wrapper.slice(
  wrapper.indexOf("pr_batch_wrapper_git() {"),
  wrapper.indexOf("\nEOF_WRAPPER_GIT\n}") + "\nEOF_WRAPPER_GIT\n}".length,
);

function sourceCommit(
  f: ReturnType<typeof fixture>,
  parent: string,
  directory: string,
  current: boolean,
  originalCleanup?: string,
) {
  copyPrWrapperSources(directory);
  writeFileSync(join(directory, "owner.txt"), f.git(["show", `${parent}:owner.txt`]) + "\n");
  if (!current) {
    const outcome = join(directory, "scripts/pr-lib/merge-outcome.sh");
    writeFileSync(
      outcome,
      readFileSync(outcome, "utf8")
        .replace(
          /^merge_outcome_require_cleanup_absent\(\) \{[\s\S]*?^}$/m,
          (cleanup) => originalCleanup ?? cleanup,
        )
        .replace(",.workflowAdmission.binding,.workflowAdmission.from,.workflowAdmission.to", "")
        .replace('select($prior | has("forkDispatchRefusal") | not) | ', "")
        .replaceAll("workflowRetirement", "unknownFutureWorkflowRetirement")
        .replace(
          "for workflow_kind in Admission Retirement; do",
          "for workflow_kind in Admission; do",
        ),
    );
  }
  if (current) {
    const path = join(directory, "scripts/pr-lib/review.sh");
    writeFileSync(path, readFileSync(path, "utf8") + "\n# Current canonical workflow fixture.\n");
  }
  const index = join(f.root, "source.index");
  const run = (args: string[], input?: string) => {
    const result = spawnSync("git", ["-C", f.repo, ...args], {
      env: { ...createIndependentPrFixtureEnv(), GIT_INDEX_FILE: index },
      input,
      encoding: "utf8",
    });
    expect(result.status, result.stderr).toBe(0);
    return result.stdout.trim();
  };
  run(["read-tree", parent]);
  const paths = listDirectoryTreeStrictSync(directory)
    .map((walkEntry) => walkEntry.dirent)
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name).slice(directory.length + 1));
  const blobs = run(
    ["hash-object", "-w", "--stdin-paths"],
    paths.map((path) => JSON.stringify(join(directory, path))).join("\n") + "\n",
  ).split("\n");
  run(
    ["update-index", "--index-info"],
    paths.map((path, position) => `100644 ${blobs[position]}\t${path}\n`).join(""),
  );
  linkPrWrapperDependencies(directory);
  return f.commit(
    run(["write-tree"]),
    [parent],
    current ? "Current workflow\n" : "Retained workflow\n",
  );
}

function useOfficialOrigin(f: ReturnType<typeof fixture>) {
  f.git([
    "config",
    "--add",
    `url.file://${f.remote}.insteadOf`,
    "https://github.com/openclaw/openclaw",
  ]);
  f.git(["remote", "set-url", "origin", "https://github.com/openclaw/openclaw"]);
}

const baseModified =
  '{"data":{"mergePullRequest":null},"errors":[{"type":"UNPROCESSABLE","path":["mergePullRequest"],"locations":[{"line":1,"column":58}],"message":"Base branch was modified. Review and try the merge again."}]}gh: Base branch was modified. Review and try the merge again.\n';

const rejectedGraphql = reuseCompletedSetup(() => {
  const f = fixture();
  const original = join(f.root, "retained-source");
  const source = sourceCommit(f, f.base, original, false);
  f.git(["push", "-q", "origin", source + ":refs/heads/main"]);
  f.workflowSource(source, original);
  f.fork();
  f.bindWorkflow();
  configureMerge(f, {
    mode: "graphql-refusal",
    refusalCapture: baseModified,
    retentionForkRepository: {
      ...f.state().retentionForkRepository,
      permissions: { push: false, admin: false, maintain: false },
    },
  });
  expectExit(f.retain(), 1);
  const outcome = f.git(["rev-parse", outcomeRef]);
  const binding = f.git(["rev-parse", bindingRef]);
  const record = f.record();
  expect(f.captures()).toEqual([["merge-output." + record.attempt + ".log", baseModified]]);
  const directory = join(f.root, "selected-source");
  const current = sourceCommit(f, source, directory, true);
  f.git(["push", "-q", "origin", current + ":refs/heads/main"]);
  f.git(["fetch", "-q", "origin", "main"]);
  f.workflowSource(source, directory);
  configureMerge(f, { mode: "success" });
  useOfficialOrigin(f);
  return { f, outcome, binding, source, current, record };
});

const cancelled = reuseCompletedSetup((confirmed = true, replace = true) => {
  const f = fixture();
  const retainedDirectory = join(f.root, "retained-source");
  const source = sourceCommit(f, f.base, retainedDirectory, false);
  f.git(["push", "-q", "origin", `${source}:refs/heads/main`]);
  f.workflowSource(source, retainedDirectory);
  f.bindWorkflow();
  configureMerge(f, { mode: "pending", pr: { mergeStateStatus: "BLOCKED" } });
  expectExit(f.run(true), 0);
  const original = f.git(["rev-parse", outcomeRef]);
  if (confirmed) {
    expectExit(f.cancel(original), 0);
  }
  const outcome = f.git(["rev-parse", outcomeRef]);
  const binding = f.git(["rev-parse", bindingRef]);
  const replacement = replace ? f.replacePreparedHead() : f.head;
  const main = f.git(["--git-dir=" + f.remote, "rev-parse", "main"]);
  const directory = join(f.root, "selected-source");
  const current = sourceCommit(f, main, directory, true);
  f.git(["push", "-q", "origin", `${current}:refs/heads/main`]);
  f.git(["fetch", "-q", "origin", "main"]);
  f.workflowSource(source, directory);
  configureMerge(f, { mode: "success", pr: { mergeStateStatus: "CLEAN" } });
  useOfficialOrigin(f);
  return { f, outcome, binding, replacement, original, source, directory, retainedDirectory };
});

function selection(
  setup: ReturnType<typeof cancelled>,
  outcome = setup.outcome,
  head = setup.replacement,
) {
  const { f } = setup;
  const shell = join(f.root, "select.sh");
  writeFileSync(
    shell,
    `${gitOwner}\npr_batch_wrapper_git workflow-recovery-select "$1" 123 "$2" "$3"\n`,
  );
  return spawnSync("bash", [shell, f.repo, outcome, head], {
    env: { ...createIndependentPrFixtureEnv(), GIT_EXEC: "git" },
    encoding: "utf8",
  });
}

const { preExistingCandidate, artifactBuildCandidate } = createPriorCiCandidateFactory(fixture);
const firstAdmission = reuseCompletedSetup(() => {
  const f = artifactBuildCandidate();
  const retainedDirectory = join(f.root, "retained-source");
  const source = sourceCommit(f, f.base, retainedDirectory, false);
  const directory = join(f.root, "selected-source");
  const current = sourceCommit(f, source, directory, true);
  f.git(["push", "-q", "origin", `${current}:refs/heads/main`]);
  f.git(["fetch", "-q", "origin", "main"]);
  f.workflowSource(source, directory);
  f.bindWorkflow();
  f.useScripts(join(directory, "scripts"));
  useOfficialOrigin(f);
  configureMerge(f, { comment: "lost" });
  const bind = join(f.root, "bind.sh");
  writeFileSync(bind, `${gitOwner}\npr_batch_wrapper_git workflow-admit "$1" 123 "$2" ""\n`);
  const bound = spawnSync("bash", [bind, f.repo, source], {
    env: { ...createIndependentPrFixtureEnv(), GIT_EXEC: "git", GIT_ALLOW_PROTOCOL: "file" },
    encoding: "utf8",
  });
  expect(bound.status, bound.stderr).toBe(0);
  return { f, source, current, retainedDirectory, directory };
});

function runCurrent(
  f: ReturnType<typeof fixture>,
  { outcome = "", head = "", cancel = false, admin = "", retain = false } = {},
) {
  return (retain ? f.retain : f.run)(
    false,
    f.repo,
    "squash",
    outcome,
    head,
    "",
    "",
    "",
    cancel,
    "",
    false,
    admin,
    Boolean(admin),
    "",
    "",
    true,
  );
}

function nativeEntrypoint(f: ReturnType<typeof fixture>) {
  mkdirSync(join(f.repo, "scripts"), { recursive: true });
  writeFileSync(join(f.repo, "scripts/pr"), wrapper);
  return (args: string[]) =>
    spawnSync("bash", [join(f.repo, "scripts/pr"), ...args], {
      cwd: f.repo,
      env: {
        ...createIndependentPrFixtureEnv(),
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_ALLOW_PROTOCOL: "file",
      },
      encoding: "utf8",
    });
}

function historicalSuccessor(f: ReturnType<typeof fixture>, source: string) {
  const record = {
    version: 1,
    repository: realpathSync(f.remote),
    owner: realpathSync(join(f.repo, ".git")),
    pr: "123",
    source: f.base,
  };
  const commit = (value: object, parents: string[], extra = "") => {
    const blob = f.git(["hash-object", "-w", "--stdin"], JSON.stringify(value));
    const tree = f.git(["mktree"], `100644 blob ${blob}\tbinding.json\n${extra}`);
    return f.commit(tree, parents, "Retained workflow fixture\n");
  };
  const previous = commit(record, [f.base]);
  const review = f.git(["hash-object", "-w", "--stdin"], "retained review\n");
  const snapshot = f.git(
    ["hash-object", "-w", "--stdin"],
    `.local/correction-review.json ${review}`,
  );
  const binding = commit(
    {
      ...record,
      version: 2,
      source,
      predecessor: previous,
      continuation: {
        head: f.head,
        hostedHead: f.head,
        tree: f.git(["rev-parse", `${f.head}^{tree}`]),
        review,
        snapshot,
      },
    },
    [previous, source, f.head],
    `100644 blob ${snapshot}\treview-snapshot\n`,
  );
  f.git(["update-ref", bindingRef, binding]);
  return binding;
}

describePosix("current-main first admission with a retained workflow", () => {
  it("reconciles admission provenance that references a historical successor binding", () => {
    const { f, source, current } = firstAdmission();
    const binding = historicalSuccessor(f, source);
    expectExit(runCurrent(f, { admin: f.path }), 1);
    expect(f.record()).toMatchObject({ workflowAdmission: { binding, from: source, to: current } });
    f.recover();
    expectExit(f.run(), 0);
    expectAncestors(f, [binding, source, current], outcomeRef);
    expect(f.state()).toMatchObject({ mutations: 1, posts: 1 });
  });
  it("native entrypoint accepts only the explicit first-admission shape and fences an existing outcome", () => {
    const { f } = firstAdmission();
    const binding = f.git(["rev-parse", bindingRef]);
    const rejected = f.git(["hash-object", "-w", "--stdin"], "rejected");
    f.git(["update-ref", outcomeRef, rejected]);
    const invoke = nativeEntrypoint(f);
    const args = [
      "merge-run",
      "123",
      "--current-workflow",
      "--admin-evidence",
      f.path,
      "--confirmed-operator-admin",
    ];
    const result = invoke(args);
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain("first admission requires no retained outcome");
    for (const invalid of [
      args.slice(0, -1),
      [...args, "--auto-merge"],
      [...args, "--current-workflow"],
      [...args, "--replacement-head", f.head],
    ]) {
      const refused = invoke(invalid);
      expect(refused.status, refused.stderr).toBe(2);
      expect(refused.stderr).toContain("--current-workflow requires");
    }
    expect(f.git(["rev-parse", bindingRef])).toBe(binding);
    expect(f.git(["rev-parse", outcomeRef])).toBe(rejected);
    expect(f.state().mutations).toBe(0);
  });

  it("retains the original binding through lost acknowledgment, reconciliation, and completion", () => {
    const { f, source, current, retainedDirectory, directory } = firstAdmission();
    expectExit(runCurrent(f, { admin: f.path }), 1);
    const binding = f.git(["rev-parse", bindingRef]);
    const admission = { binding, from: source, to: current };
    expect(f.record()).toMatchObject({ phase: "commenting", workflowAdmission: admission });
    expect(f.record()).not.toHaveProperty("workflowRecovery");
    expect(f.record()).not.toHaveProperty("recovery");
    expectAncestors(f, [binding, source, current], outcomeRef);
    f.recover();
    f.useScripts(join(retainedDirectory, "scripts"));
    expectExit(f.run(), 0);
    expect(f.record()).toMatchObject({ phase: "commented", workflowAdmission: admission });
    expect(f.state()).toMatchObject({ mutations: 1, posts: 1 });
    expect(f.git(["rev-parse", bindingRef])).toBe(binding);
    f.git(["worktree", "remove", "--force", f.worktree]);
    f.git(["branch", "-D", "pr-123-prep", "pr-123", "topic"]);
    f.git(["push", "-q", "origin", ":refs/heads/topic"]);
    expectExit(f.complete(f.git(["rev-parse", outcomeRef])), 0);
    expect(f.record()).toMatchObject({ phase: "complete", workflowAdmission: admission });
    f.useScripts(join(directory, "scripts"));
    expectExit(f.run(), 0);
    expectAncestors(f, [binding, source, current], outcomeRef);
    expect(f.state()).toMatchObject({ mutations: 1, posts: 1 });
  });

  it.each(["outcome", "symbolic outcome", "capture", "head", "source", "binding"])(
    "refuses first-admission %s drift before dispatch",
    (fault) => {
      const { f, source, current } = firstAdmission();
      if (fault === "capture") {
        writeFileSync(join(f.worktree, ".local/merge-output.log"), "");
      } else if (fault === "outcome") {
        f.git(["update-ref", outcomeRef, f.git(["hash-object", "-w", "--stdin"], "rejected")]);
      } else if (fault === "symbolic outcome") {
        f.git(["symbolic-ref", outcomeRef, "refs/heads/main"]);
      } else if (fault === "head") {
        configureMerge(f, { pr: { headRefOid: f.base } });
      } else {
        const hook = join(f.root, "after-hold.sh");
        const command =
          fault === "source"
            ? `git --git-dir='${f.remote}' update-ref refs/heads/main '${source}' '${current}'`
            : `git -C '${f.repo}' update-ref '${bindingRef}' '${source}'`;
        writeFileSync(hook, command + "\n");
        f.workflowAfterHold(hook);
      }
      const result = runCurrent(f, { admin: f.path });
      expectExit(result, 1);
      expect(result.output).toMatch(/retained outcome|merge output|head|workflow|binding/i);
      expect(f.state()).toMatchObject({ mutations: 0, posts: 0 });
    },
  );
});

const releaseCleanupV20261210 = String.raw`merge_outcome_require_cleanup_absent() {
  local pr="$1" root worktrees branch ref_status=0
  root=$(repo_root) || return 1
  worktrees=$(pr_git worktree list --porcelain) || return 1
  if [ -e "$root/.worktrees/pr-$pr" ] || [ -L "$root/.worktrees/pr-$pr" ] ||
    printf '%s\n' "$worktrees" | grep -Fxq "worktree $root/.worktrees/pr-$pr"; then
    echo "Completion requires the native worktree to be absent; inspect its ownership before cleanup." >&2
    return 1
  fi
  merge_outcome_head_branch "$pr" || return 1
  for branch in "temp/pr-$pr" "pr-$pr" "pr-$pr-prep"; do
    ref_status=0
    pr_git show-ref --verify --quiet "refs/heads/$branch" || ref_status=$?
    [ "$ref_status" -eq 1 ] || { echo "Completion requires local branch $branch to be absent; no deletion attempted." >&2; return 1; }
  done
  ref_status=0
  pr_remote_branch_sha "https://$MERGE_REPO_HOST/$MERGE_HEAD_REPO.git" "$MERGE_HEAD_REF" >/dev/null || ref_status=$?
  [ "$ref_status" -eq 2 ] || { echo "Completion requires authoritative remote branch absence; no deletion attempted." >&2; return 1; }
}`;

const rejectedAdmin = reuseCompletedSetup((fromFork = false, writer = "release") => {
  const f = preExistingCandidate();
  const fork = fromFork ? f.fork() : undefined;
  if (fork) {
    const state = f.state();
    state.retentionForkRepository.delete_branch_on_merge = false;
    Object.assign(state.priorCi.sourceRepository, state.retentionForkRepository);
    f.save(state);
  }
  const retainedDirectory = join(f.root, "retained-source");
  const source = sourceCommit(
    f,
    f.base,
    retainedDirectory,
    writer === "compatible",
    writer === "release" ? releaseCleanupV20261210 : undefined,
  );
  f.git(["push", "-q", "origin", `${source}:refs/heads/main`]);
  f.workflowSource(source, retainedDirectory);
  f.bindWorkflow();
  f.useScripts(join(retainedDirectory, "scripts"));
  const refusal = readFileSync("test/fixtures/pr-admin-base-modified-405.txt", "utf8");
  configureMerge(f, { restMergeRefusal: refusal });
  expectExit(f.adminPriorCi(f.path), 1);
  const outcome = f.git(["rev-parse", outcomeRef]);
  expect(f.record()).toMatchObject({ route: "admin", accepted: false, phase: "intent" });
  f.recover();
  const binding = f.git(["rev-parse", bindingRef]);
  const directory = join(f.root, "selected-source");
  const current = sourceCommit(f, source, directory, true);
  f.git(["push", "-q", "origin", `${current}:refs/heads/main`]);
  f.git(["fetch", "-q", "origin", "main"]);
  f.workflowSource(source, directory);
  f.useScripts(join(directory, "scripts"));
  useOfficialOrigin(f);
  configureMerge(f, { restMergeRefusal: "", comment: "lost" });
  return { f, outcome, binding, source, current, fork, retainedDirectory };
});

describePosix("current-workflow selection handoff", () => {
  it("restores execution controls with the completed setup", () => {
    const setup = firstAdmission();
    setup.f.workflowAfterHold(join(setup.f.root, "removed-hook.sh"));
    setup.f.useScripts(join(setup.f.root, "removed-scripts"));
    setup.f.workflowSource(setup.f.base, join(setup.f.root, "removed-source"));

    const { f, source, current } = firstAdmission();
    const binding = f.git(["rev-parse", bindingRef]);
    expectExit(runCurrent(f, { admin: f.path }), 1);
    expect(f.record()).toMatchObject({
      phase: "commenting",
      workflowAdmission: { binding, from: source, to: current },
    });
    expect(f.git(["rev-parse", bindingRef])).toBe(binding);
  });

  it.each(["admission", "recovery"] as const)(
    "qualifies fresh main after a same-closure fetch during %s handoff",
    (mode) => {
      const setup = mode === "admission" ? firstAdmission() : rejectedAdmin();
      const { f, source, current } = setup;
      const outcome = "outcome" in setup ? setup.outcome : "";
      const binding = f.git(["rev-parse", bindingRef]);
      const advanced = f.commit(
        f.git(["rev-parse", `${current}^{tree}`]),
        [current],
        "Unrelated main advance\n",
      );
      f.git(["push", "-q", "origin", `${advanced}:refs/heads/next-main`]);
      const hook = join(f.root, "after-hold.sh");
      writeFileSync(
        hook,
        `git --git-dir='${f.remote}' update-ref refs/heads/main '${advanced}' '${current}'\n` +
          `git -C '${f.repo}' fetch -q origin main\n`,
      );
      f.workflowAfterHold(hook);

      expectExit(runCurrent(f, { outcome, admin: f.path }), 1);
      expect(f.record()).toMatchObject({
        phase: "commenting",
        [mode === "admission" ? "workflowAdmission" : "workflowRecovery"]: {
          binding,
          from: source,
          to: advanced,
        },
      });
      expect(f.git(["rev-parse", bindingRef])).toBe(binding);
      expectAncestors(f, [binding, source, advanced], outcomeRef);
    },
  );

  it.each(["symbolic", "missing", "unreadable", "divergent"] as const)(
    "refuses %s canonical tracking introduced after selection",
    (fault) => {
      const { f, current } = firstAdmission();
      const binding = f.git(["rev-parse", bindingRef]);
      const tracking = "refs/remotes/origin/main";
      let command: string;
      if (fault === "symbolic") {
        command = `git -C '${f.repo}' symbolic-ref '${tracking}' refs/heads/main`;
      } else if (fault === "missing") {
        command = `git -C '${f.repo}' update-ref -d '${tracking}' '${current}'`;
      } else if (fault === "unreadable") {
        const path = f.git(["rev-parse", "--path-format=absolute", "--git-path", tracking]);
        command = `printf 'invalid ref\\n' > '${path}'`;
      } else {
        const divergent = f.commit(
          f.git(["rev-parse", `${f.base}^{tree}`]),
          [f.base],
          "Divergent main\n",
        );
        command = `git -C '${f.repo}' update-ref '${tracking}' '${divergent}' '${current}'`;
      }
      const hook = join(f.root, "after-hold.sh");
      writeFileSync(hook, command + "\n");
      f.workflowAfterHold(hook);
      const result = runCurrent(f, { admin: f.path });
      expectExit(result, 1);
      expect(result.output).toMatch(/workflow anchor|Git read failed/);
      expect(f.git(["rev-parse", bindingRef])).toBe(binding);
      expect(f.git(["for-each-ref", "--format=%(refname)", outcomeRef])).toBe("");
      expect(f.state()).toMatchObject({ mutations: 0, posts: 0 });
    },
  );
});

describePosix("current-main recovery of a retained workflow", () => {
  it("completes an interrupted same-head fork admin recovery without redispatch", () => {
    const { f, source, current, retainedDirectory } = firstAdmission();
    const binding = f.git(["rev-parse", bindingRef]);
    const fork = f.fork();
    const state = f.state();
    state.retentionForkRepository.delete_branch_on_merge = false;
    Object.assign(state.priorCi.sourceRepository, state.retentionForkRepository);
    state.forkMetadataAtIntent = { delete_branch_on_merge: true };
    f.save(state);
    const stopped = expectExit(runCurrent(f, { admin: f.path }), 1);
    const refusal = f.git(["rev-parse", outcomeRef]);
    expect(stopped.output).toContain(
      `merge-recover 123 ${refusal} --confirmed-operator-recovery --admin-evidence <path> --confirmed-operator-admin --current-workflow`,
    );
    const refused = f.record();
    expect(refused).toMatchObject({
      accepted: false,
      forkDispatchRefusal: { gate: "fork-protection" },
    });
    expect(f.state()).toMatchObject({ mutations: 0, posts: 0 });

    const restored = f.state();
    restored.retentionForkRepository.delete_branch_on_merge = false;
    restored.retentionSourceRepository!.delete_branch_on_merge = false;
    f.save(restored);
    const interrupted = expectExit(runCurrent(f, { outcome: refusal, admin: f.path }), 1);
    const receipt = f.git(["rev-parse", outcomeRef]);
    const accepted = f.record();
    expect(accepted, interrupted.output).toMatchObject({
      phase: "commenting",
      route: "admin",
      accepted: true,
      head: f.head,
      landed: f.state().pr.mergeCommit?.oid,
    });
    expect(f.git(["rev-parse", bindingRef])).toBe(binding);
    const captures = f.captures();
    expect(captures.map(([name]) => name)).toContain(`merge-output.${accepted.attempt}.log`);
    f.recover();
    f.useScripts(join(retainedDirectory, "scripts"));
    f.workflowSource(source, retainedDirectory);
    expectExit(f.run());
    expect(f.record()).toMatchObject({ phase: "commented", landed: accepted.landed });
    f.git(["worktree", "remove", "--force", f.worktree]);
    f.git(["branch", "-D", "pr-123-prep", "pr-123"]);
    expectExit(f.complete(f.git(["rev-parse", outcomeRef])));
    expect(f.record()).toMatchObject({
      phase: "complete",
      landed: accepted.landed,
      priorCiAdmin: accepted.priorCiAdmin,
      forkRefusalRecovery: accepted.forkRefusalRecovery,
    });
    expect(accepted.forkRefusalRecovery).toMatchObject({
      outcome: refusal,
      attempt: refused.attempt,
      workflow: { binding, from: source, to: current },
    });
    expectAncestors(
      f,
      [refused.forkDispatchRefusal.intent, refusal, binding, source, current, receipt],
      outcomeRef,
    );
    expectCapturedFiles(f, captures, outcomeRef);
    expect(JSON.parse(f.git(["show", `${receipt}:outcome.json`]))).toEqual(accepted);
    expect(f.state()).toMatchObject({ mutations: 1, posts: 1 });
    for (const remote of [f.remote, fork]) {
      expect(f.git(["--git-dir=" + remote, "rev-parse", "refs/heads/topic"])).toBe(f.head);
    }
  });

  it.each([false, true])(
    "retains current-workflow retirement through concurrent merge=%s",
    (merged) => {
      const { f, outcome, binding, source, directory, retainedDirectory } = cancelled(false, false);
      const current = f.git(["--git-dir=" + f.remote, "rev-parse", "main"]);
      const captures = f.captures();
      configureMerge(f, { cancellation: merged ? "merged" : "success" });
      f.useScripts(join(directory, "scripts"));
      const cancel = (oid: string) => runCurrent(f, { outcome: oid, cancel: true });
      expectExit(cancel(outcome), 0);
      expect(f.record()).toMatchObject({
        phase: merged ? "merged" : "intent",
        accepted: true,
        workflowRetirement: { binding, from: source, to: current },
      });
      expect(f.record()).not.toHaveProperty("recovery");
      expect(f.record()).not.toHaveProperty("workflowRecovery");
      expect(f.git(["rev-parse", bindingRef])).toBe(binding);
      const retired = f.git(["rev-parse", outcomeRef]);
      if (merged) {
        f.git(["worktree", "remove", "--force", f.worktree]);
        f.git(["branch", "-D", "pr-123-prep", "pr-123", "topic"]);
        f.git(["push", "-q", "origin", ":refs/heads/topic"]);
        f.useScripts(join(retainedDirectory, "scripts"));
        f.workflowSource(source, retainedDirectory);
        expectExit(f.complete(retired), 0);
        expect(f.record()).toMatchObject({ phase: "complete" });
        expect(f.git(["for-each-ref", "--format=%(refname)", bindingRef])).toBe("");
      } else {
        expect(f.record()).toMatchObject({ cancellation: { outcome, state: "confirmed" } });
        expectExit(cancel(retired), 0);
        expect(f.git(["rev-parse", outcomeRef])).toBe(retired);
      }
      expectAncestors(f, [outcome, binding, source, current], outcomeRef);
      expectCapturedFiles(f, captures, outcomeRef);
      expect(f.state()).toMatchObject({ mutations: 1, cancellations: 1, posts: merged ? 1 : 0 });
    },
  );

  it("reconciles recovery provenance that references a historical successor binding", () => {
    const { f, outcome, source, current } = rejectedAdmin();
    const binding = historicalSuccessor(f, source);
    expectExit(runCurrent(f, { outcome, admin: f.path }), 1);
    expect(f.record()).toMatchObject({ workflowRecovery: { binding, from: source, to: current } });
    f.recover();
    expectExit(f.run(), 0);
    expectAncestors(f, [binding, source, current], outcomeRef);
    expect(f.state()).toMatchObject({ mutations: 2, posts: 1 });
  });

  it("native entrypoint fences admin and cancellation shapes before execution", () => {
    const { f, outcome, binding } = rejectedAdmin();
    const before = f.state();
    const invoke = nativeEntrypoint(f);
    const args = [
      "merge-recover",
      "123",
      "a".repeat(40),
      "--confirmed-operator-recovery",
      "--admin-evidence",
      f.path,
      "--confirmed-operator-admin",
      "--current-workflow",
    ];
    const selected = invoke(args);
    expect(selected.status, selected.stderr).toBe(1);
    expect(selected.stderr).toContain("Current workflow recovery outcome changed");
    const replacement = invoke([
      ...args.slice(0, 2),
      outcome,
      ...args.slice(3),
      "--replacement-head",
      f.head,
    ]);
    expect(replacement.status).toBe(1);
    expect(replacement.stderr).toContain(
      "Current workflow recovery requires nonqueue auto retirement, confirmed cancelled auto replacement",
    );
    const unconfirmed = invoke(args.filter((arg) => arg !== "--confirmed-operator-admin"));
    expect(unconfirmed.status).toBe(2);
    expect(unconfirmed.stderr).toContain("--current-workflow requires confirmed merge-recover");
    for (const options of [
      ["--current-workflow", "--cancel-auto"],
      ["--cancel-auto", "--current-workflow"],
      ["--retain-resources", "--current-workflow", "--body-file", "body.md"],
    ]) {
      const result = invoke([...args.slice(0, 4), ...options]);
      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toContain("Current workflow recovery outcome changed");
    }
    for (const extra of [
      ["--cancel-auto"],
      ["--retain-resources"],
      ["--current-workflow"],
      ["--replacement-head", f.head],
      ["--admin-evidence", "proof.json", "--confirmed-operator-admin"],
      ["--body-file", "body.md"],
      ["--auto-merge"],
      ["--observed-head", f.head],
      ["--merged-head", f.head],
    ]) {
      const result = invoke([...args.slice(0, 4), "--current-workflow", "--cancel-auto", ...extra]);
      expect(result.status, result.stderr).toBe(2);
      expect(result.stderr).toContain("--current-workflow requires");
    }
    expect(f.git(["rev-parse", outcomeRef])).toBe(outcome);
    expect(f.git(["rev-parse", bindingRef])).toBe(binding);
    expect(f.state()).toEqual(before);
  });

  it("recovers a retained GraphQL base change only on explicit current workflow selection", () => {
    const { f, outcome, binding, source, current, record } = rejectedGraphql();
    const captures = f.captures();
    expectExit(f.run(false, f.repo, "squash", outcome), 1);
    expectRetained(f, outcome, captures);
    configureMerge(f, { comment: "lost" });
    expectExit(runCurrent(f, { outcome, retain: true }), 1);
    expect(f.record().phase).toBe("commenting");
    const interrupted = f.git(["rev-parse", outcomeRef]);
    expectExit(runCurrent(f, { outcome: interrupted, retain: true }));
    expect(f.record()).toMatchObject({
      version: 2,
      phase: "retained",
      head: f.head,
      retention: record.retention,
      workflowRecovery: { binding, from: source, to: current },
      recovery: {
        outcome,
        attempt: record.attempt,
        providerRejection: { kind: "github-base-modified-graphql" },
      },
    });
    expect(f.git(["rev-parse", bindingRef])).toBe(binding);
    expectAncestors(f, [outcome, binding, source, current], outcomeRef);
    expectCapturedFiles(f, captures, outcomeRef);
    expectExit(runCurrent(f, { outcome: f.git(["rev-parse", outcomeRef]), retain: true }));
    expect(f.state().graphqlMergePayloads).toHaveLength(2);
    expect(f.state().posts).toBe(1);
  });

  it.each(["ambiguous", "head drift", "merged", "wrong outcome", "check rerun"])(
    "refuses retained GraphQL recovery after %s",
    (fault) => {
      const { f, outcome, record } = rejectedGraphql();
      if (fault === "ambiguous") {
        writeFileSync(
          join(f.worktree, ".local", "merge-output." + record.attempt + ".log"),
          baseModified + "gateway timeout",
        );
      } else if (fault === "check rerun") {
        configureMerge(f, { duringChecks: { rerun: true } });
      } else if (fault === "head drift") {
        configureMerge(f, { pr: { headRefOid: f.base } });
      } else if (fault === "merged") {
        configureMerge(f, { pr: { state: "MERGED", mergeCommit: { oid: f.base } } });
      }
      const captures = f.captures();
      expectExit(
        runCurrent(f, { outcome: fault === "wrong outcome" ? f.head : outcome, retain: true }),
        1,
      );
      expectRetained(f, outcome, captures);
      expect(f.state().mutations).toBe(1);
    },
  );

  it("explicitly selects current workflow for qualified same-head admin rejection recovery", () => {
    const { f, outcome, binding, source, current } = rejectedAdmin();
    const captures = f.captures();
    const recovered = runCurrent(f, { outcome, admin: f.path });
    expectExit(recovered, 1);
    expect(f.record(), recovered.output).toMatchObject({
      phase: "commenting",
      head: f.head,
      accepted: true,
      workflowRecovery: { binding, from: source, to: current },
      recovery: { outcome, providerRejection: { kind: "github-base-modified-405" } },
    });
    expect(f.record().recovery).not.toHaveProperty("replacementHead");
    expect(f.git(["rev-parse", bindingRef])).toBe(binding);
    expectAncestors(f, [outcome, binding, source, current], outcomeRef);
    expectCapturedFiles(f, captures, outcomeRef);
  });

  it("prints the current-workflow recovery command only for an exact fork 405", () => {
    const { f } = firstAdmission();
    f.fork();
    const state = f.state();
    state.retentionForkRepository.delete_branch_on_merge = false;
    Object.assign(state.priorCi.sourceRepository, state.retentionForkRepository);
    state.restMergeRefusal = readFileSync("test/fixtures/pr-admin-base-modified-405.txt", "utf8");
    f.save(state);
    const stopped = expectExit(runCurrent(f, { admin: f.path }), 1);
    const oid = f.git(["rev-parse", outcomeRef]);
    const command = `merge-recover 123 ${oid} --confirmed-operator-recovery --admin-evidence <path> --confirmed-operator-admin --current-workflow`;
    expect(stopped.output).toContain("GitHub rejected the fork admin request");
    expect(stopped.output).toContain(command);
    expect(stopped.output).not.toContain("Native fork admin check refused before dispatch");
    writeFileSync(join(f.worktree, `.local/merge-output.${f.record().attempt}.log`), "HTTP 405\n");
    const uncertain = expectExit(f.run(), 1);
    expect(uncertain.output).toContain("prior dispatch unresolved");
    expect(uncertain.output).not.toContain(command);
    expect(f.git(["rev-parse", outcomeRef])).toBe(oid);
    expect(f.state()).toMatchObject({ mutations: 1, posts: 0 });
  });

  it("retains a qualified fork HTTP 405 when the bound reader requires remote branch absence", () => {
    const { f, outcome, binding, fork } = rejectedAdmin(true);
    const captures = f.captures();
    expect(captures).toEqual([
      [
        `merge-output.${f.record().attempt}.log`,
        readFileSync("test/fixtures/pr-admin-base-modified-405.txt", "utf8"),
      ],
    ]);
    expect(f.state()).toMatchObject({ mutations: 1, posts: 0 });
    const result = expectExit(runCurrent(f, { outcome, admin: f.path }), 1);
    expect(f.state()).toMatchObject({ mutations: 1, posts: 0, pr: { state: "OPEN" } });
    expect(result.output).toContain(
      "cannot qualify the original bound workflow to complete with the contributor fork intact",
    );
    expectRetained(f, outcome, captures);
    expect(f.git(["rev-parse", bindingRef])).toBe(binding);
    for (const remote of [f.remote, fork]) {
      expect(f.git(["--git-dir=" + remote, "rev-parse", "refs/heads/topic"])).toBe(f.head);
    }
  });

  it("retains a fork 405 before a writer that requires a refused attempt capture can strand it", () => {
    const { f, outcome, binding } = rejectedAdmin(true, "capture-required");
    const captures = f.captures();
    configureMerge(f, { forkMetadataAtIntent: { delete_branch_on_merge: true } });
    const result = expectExit(runCurrent(f, { outcome, admin: f.path }), 1);
    expect(result.output).toContain("settle a refused recovery without a new request capture");
    expectRetained(f, outcome, captures);
    expect(f.git(["rev-parse", bindingRef])).toBe(binding);
    expect(f.state()).toMatchObject({ mutations: 1, posts: 0, pr: { state: "OPEN" } });
  });

  it("retains a cancelled auto request before a fork replacement with an unqualified bound writer", () => {
    const { f: prepared, binding, outcome, replacement, directory } = cancelled(true, false);
    const current = prepared.git(["rev-parse", "refs/remotes/origin/main"]);
    const f = preExistingCandidate(undefined, { ...prepared, head: replacement, base: current });
    f.fork();
    const state = f.state();
    state.retentionForkRepository.delete_branch_on_merge = false;
    Object.assign(state.priorCi.sourceRepository, state.retentionForkRepository);
    f.save(state);
    f.useScripts(join(directory, "scripts"));
    const captures = f.captures();
    const result = expectExit(runCurrent(f, { outcome, head: replacement, admin: f.path }), 1);
    expect(result.output).toContain("settle a refused recovery without a new request capture");
    expectRetained(f, outcome, captures);
    expectCapturedFiles(f, captures, outcomeRef);
    expect(f.record()).toMatchObject({
      route: "auto",
      accepted: true,
      cancellation: { state: "confirmed" },
    });
    expect(f.git(["rev-parse", bindingRef])).toBe(binding);
    expect(f.state()).toMatchObject({ mutations: 1, cancellations: 1, posts: 0 });
  });

  it("settles an externally merged, refused fork 405 recovery through the compatible bound writer", () => {
    const { f, outcome, binding, source, current, retainedDirectory } = rejectedAdmin(
      true,
      "compatible",
    );
    const captures = f.captures();
    configureMerge(f, { forkMetadataAtIntent: { delete_branch_on_merge: true } });
    const result = expectExit(runCurrent(f, { outcome, admin: f.path }), 1);
    const refused = f.git(["rev-parse", outcomeRef]);
    expect(f.record(), result.output).toMatchObject({
      accepted: false,
      forkDispatchRefusal: { gate: "fork-protection" },
      workflowRecovery: { binding, from: source, to: current },
      recovery: { outcome, providerRejection: { kind: "github-base-modified-405" } },
    });
    const intent = f.record().forkDispatchRefusal.intent;
    const landed = f.commit(f.git(["merge-tree", "--write-tree", current, f.head]), [current]);
    f.git(["push", "-q", "origin", `${landed}:refs/heads/main`]);
    configureMerge(f, { pr: { state: "MERGED", mergeCommit: { oid: landed } } });
    f.recover();
    f.useScripts(join(retainedDirectory, "scripts"));
    f.workflowSource(source, retainedDirectory);
    expectExit(f.run());
    expect(f.record()).toMatchObject({ phase: "merged", landed, accepted: false });
    expect(f.captures()).toEqual(captures);
    expectCapturedFiles(f, captures, outcomeRef);
    expect(f.git(["ls-tree", "--name-only", outcomeRef]).split("\n")).toEqual([
      ...captures.map(([name]) => name),
      "outcome.json",
    ]);
    expectAncestors(f, [binding, source, current, outcome, intent, refused], outcomeRef);
    expect(f.state()).toMatchObject({ mutations: 1, posts: 0 });
  });

  it.each(["capture", "head", "admin", "security"])(
    "current workflow cannot bypass same-head admin recovery %s validation",
    (fault) => {
      const { f, outcome, binding } = rejectedAdmin();
      if (fault === "capture") {
        writeFileSync(
          join(f.worktree, ".local", `merge-output.${f.record().attempt}.log`),
          "HTTP 405\n",
        );
      } else {
        const state = f.state();
        if (fault === "head") {
          state.pr.headRefOid = f.base;
        }
        if (fault === "admin") {
          state.priorCi.membership = "member";
        }
        if (fault === "security") {
          state.priorCi.security.fault = "failed-guard";
        }
        f.save(state);
      }
      const result = runCurrent(f, { outcome, admin: f.path });
      expectExit(result, 1);
      expect(result.output).not.toMatch(/current workflow recovery requires/i);
      expect(result.output).toMatch(
        fault === "capture"
          ? /complete exact GitHub base-modified HTTP 405 rejection/
          : fault === "head"
            ? /head|prepared/i
            : fault === "admin"
              ? /writer must be an active organization admin/
              : /security|guard/i,
      );
      expect(f.git(["rev-parse", outcomeRef])).toBe(outcome);
      expect(f.git(["rev-parse", bindingRef])).toBe(binding);
      expect(f.state().pr.mergeCommit).toBeNull();
    },
  );

  it("retains the binding and cancelled history through real recovery and ordinary reconciliation", () => {
    const setup = cancelled();
    const { f, outcome, binding, replacement, original, source, directory } = setup;
    const captures = f.captures();
    const main = f.git(["--git-dir=" + f.remote, "rev-parse", "main"]);
    const selected = selection(setup);
    expectExit({ ...selected, output: selected.stdout + selected.stderr }, 0);
    expect(selected.stdout.trim()).toBe(`${binding}\t${main}`);
    configureMerge(f, { comment: "lost" });
    f.useScripts(join(directory, "scripts"));
    const recovery = runCurrent(f, { outcome, head: replacement });
    expectExit(recovery, 1);
    const successor = f.git(["rev-parse", outcomeRef]);
    expect(f.record(), recovery.output).toMatchObject({
      phase: "commenting",
      head: replacement,
      recovery: { outcome, replacementHead: replacement },
      workflowRecovery: { binding, from: source, to: main },
    });
    expect(f.git(["rev-parse", bindingRef])).toBe(binding);
    expectAncestors(f, [original, outcome, binding, source, main], outcomeRef);
    expectCapturedFiles(f, captures, outcomeRef);
    f.recover();
    expectExit(f.run(), 0);
    expect(f.record()).toMatchObject({ phase: "commented" });
    expect(f.state()).toMatchObject({ mutations: 2, cancellations: 1, posts: 1 });
    expect(f.git(["rev-parse", bindingRef])).toBe(binding);
    expect(f.git(["merge-base", "--is-ancestor", successor, outcomeRef])).toBe("");
  });

  it.each(["source", "outcome", "head"])(
    "refuses late %s drift without another dispatch",
    (fault) => {
      const { f, outcome, binding, replacement, original } = cancelled();
      const hook = join(f.root, "after-hold.sh");
      let commands: string;
      if (fault === "source") {
        const main = f.git(["--git-dir=" + f.remote, "rev-parse", "main"]);
        const changed = sourceCommit(f, main, join(f.root, "changed-source"), false);
        f.git(["push", "-q", "origin", `${changed}:refs/heads/next-main`]);
        commands = `git --git-dir='${f.remote}' update-ref refs/heads/main '${changed}'\n`;
      } else if (fault === "outcome") {
        commands = `git -C '${f.repo}' update-ref '${outcomeRef}' '${original}' '${outcome}'\n`;
      } else {
        const script = join(f.root, "change-provider.cjs");
        writeFileSync(
          script,
          `const fs=require('node:fs'); const p=${JSON.stringify(join(f.root, "server.json"))}; const s=JSON.parse(fs.readFileSync(p)); s.pr.headRefOid=${JSON.stringify(f.base)}; fs.writeFileSync(p,JSON.stringify(s));\n`,
        );
        commands = `node '${script}'\n`;
      }
      writeFileSync(hook, commands);
      f.workflowAfterHold(hook);
      const result = runCurrent(f, { outcome, head: replacement });
      expectExit(result, 1);
      expect(result.output).toMatch(
        fault === "source"
          ? /Current main workflow changed/
          : fault === "outcome"
            ? /outcome changed/
            : /head|prepared/i,
      );
      expect(f.git(["rev-parse", bindingRef])).toBe(binding);
      expect(f.git(["rev-parse", outcomeRef])).toBe(fault === "outcome" ? original : outcome);
      expect(f.state()).toMatchObject({ mutations: 1, posts: 0 });
    },
  );

  it.each([
    ["stale outcome", "Current workflow recovery outcome changed"],
    ["unselected head", "confirmed cancelled auto replacement"],
    ["symbolic main", "Refusing symbolic or unreadable current workflow anchor"],
    ["foreign origin", "Current workflow recovery requires official current main"],
    ["unconfirmed cancellation", "confirmed cancelled auto replacement"],
  ])("refuses %s before source admission", (fault, reason) => {
    const unconfirmed = fault === "unconfirmed cancellation";
    const setup = unconfirmed ? cancelled(false) : cancelled();
    const { f, outcome, binding, original, replacement } = setup;
    if (fault === "symbolic main") {
      f.git(["symbolic-ref", "refs/remotes/origin/main", "refs/heads/main"]);
    } else if (fault === "foreign origin") {
      f.git(["remote", "set-url", "origin", f.remote]);
    }
    const result = selection(
      setup,
      fault === "stale outcome" ? original : outcome,
      fault === "unselected head" ? "" : replacement,
    );
    expect(result.error).toBeUndefined();
    expect(result.signal).toBeNull();
    expect(result.status, result.stderr).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(reason);
    expect(f.git(["rev-parse", outcomeRef])).toBe(outcome);
    expect(f.git(["rev-parse", bindingRef])).toBe(binding);
    expect(f.state()).toMatchObject({ mutations: 1, cancellations: unconfirmed ? 0 : 1, posts: 0 });
  });

  it.each([
    ["merge-run", "123", "--current-workflow"],
    ["unknown", "123", "--current-workflow"],
    ["merge-recover", "123", "a".repeat(40), "--current-workflow"],
    [
      "merge-recover",
      "123",
      "a".repeat(40),
      "--confirmed-operator-recovery",
      "--body-file",
      "--current-workflow",
      "--replacement-head",
      "b".repeat(40),
    ],
  ])("rejects unsupported current-workflow invocation %j", (...args) => {
    const result = spawnSync("bash", ["scripts/pr", ...args], {
      env: createIndependentPrFixtureEnv(),
      encoding: "utf8",
    });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("--current-workflow requires confirmed merge-recover");
  });
});

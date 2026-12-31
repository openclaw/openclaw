import { existsSync, lstatSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { configureMerge, expectExit, observeMerged } from "./pr-merge-assertions.test-support.js";
import { createMergeOutcomeFixtureHarness } from "./pr-merge-outcome.test-support.js";

const { fixture, suiteFixture, reconciledMergeAfterCleanup, outcomeRef, lockRef, describePosix } =
  createMergeOutcomeFixtureHarness();

const noPush = { push: false, admin: false, maintain: false };

function sourceDeletes(f: ReturnType<typeof fixture>) {
  const commands = f.trace().filter((event) => event.event === "start" && event.argv);
  expect(commands.length).toBeGreaterThan(0);
  return commands.flatMap(({ argv }) =>
    argv?.includes("push") &&
    (argv.includes("--delete") || argv.includes("-d") || argv.some((arg) => /^:[^:]/u.test(arg)))
      ? [argv]
      : [],
  );
}

describePosix("native merge resource retention", () => {
  it.each(["applied-merged", "applied-open"])(
    "reconciles a lost merge response (%s) without redispatch",
    (mode) => {
      const f = fixture();
      f.bindWorkflow();
      configureMerge(f, { mode });
      expectExit(f.retain(), mode === "applied-open" ? 1 : 0);
      expect(
        f
          .captures()
          .map(([, body]) => body)
          .join("\n"),
      ).toContain("502 Bad Gateway");
      if (mode === "applied-open") {
        expectExit(f.run(), 1);
        expect(f.record().phase).toBe("intent");
        expect(f.state()).toMatchObject({ mutations: 1, posts: 0 });
        observeMerged(f, f.git(["--git-dir=" + f.remote, "rev-parse", "main"]));
      }
      expectExit(f.run());
      expect(f.record().phase).toBe("retained");
      expect(f.state()).toMatchObject({ mutations: 1, posts: 1 });
      expect(existsSync(f.worktree)).toBe(true);
      expect(f.git(["--git-dir=" + f.remote, "rev-parse", "topic"])).toBe(f.head);
    },
  );

  it.each(["checkout", "local-ref", "binding"])(
    "refuses retained completion after %s changes",
    (resource) => {
      const f = fixture();
      f.bindWorkflow();
      configureMerge(f, { mode: "applied-open" });
      expectExit(f.retain(), 1);
      const ref =
        resource === "binding"
          ? "refs/openclaw/pr-workflow-bindings/123"
          : resource === "checkout"
            ? "refs/heads/pr-123-prep"
            : "refs/heads/pr-123";
      const old = f.git(["rev-parse", ref]);
      const changed = f.commit(
        f.git(["rev-parse", `${old}^{tree}`]),
        [resource === "binding" ? f.git(["rev-parse", `${old}^`]) : old],
        "Changed retained resource\n",
      );
      f.git(["update-ref", ref, changed, old]);
      observeMerged(f, f.git(["--git-dir=" + f.remote, "rev-parse", "main"]));
      const result = f.run();
      expectExit(result, 1);
      expect(result.output).toContain("retained resources or deletion policy changed");
      expect(f.record().phase).not.toBe("retained");
      expect(f.git(["rev-parse", ref])).toBe(changed);
      expect(f.state()).toMatchObject({ mutations: 1, posts: 0 });
      expect(existsSync(f.worktree)).toBe(true);
      expect(f.git(["--git-dir=" + f.remote, "rev-parse", "topic"])).toBe(f.head);
    },
  );

  it("merges once and retains the original branch, checkout and binding on completion", () => {
    const f = fixture();
    f.bindWorkflow();
    expectExit(f.retain());
    expect(f.record()).toMatchObject({ version: 2, phase: "retained", head: f.head });
    expect(f.state().comments[0]?.body).toMatch(/^Merged via squash\.\n/);
    expect(existsSync(f.worktree)).toBe(true);
    expect(f.git(["rev-parse", "pr-123-prep"])).toBe(f.head);
    expect(f.git(["--git-dir=" + f.remote, "rev-parse", "topic"])).toBe(f.head);
    const bindingRef = "refs/openclaw/pr-workflow-bindings/123";
    const binding = f.git(["rev-parse", bindingRef]);
    expectExit(f.run());
    expectExit(f.run(false, f.repo, "squash", f.git(["rev-parse", outcomeRef])));
    const retained = f.git(["rev-parse", outcomeRef]);
    expectExit(f.complete(retained));
    expectExit(f.complete(retained));
    configureMerge(f, { retentionAutoDelete: true });
    expect(expectExit(f.complete(retained), 1).output).toContain("head-branch deletion protection");
    expect(f.git(["rev-parse", outcomeRef])).toBe(retained);
    expect(f.git(["rev-parse", bindingRef])).toBe(binding);
    expect(f.state()).toMatchObject({ posts: 1, mutations: 1 });
  });

  it.each(["admin", "explicit-admin", "auto", "queue"])(
    "refuses %s retention before intent or dispatch",
    (route) => {
      const f = fixture();
      f.bindWorkflow();
      if (route === "admin") {
        configureMerge(f, { admin: true, gates: "fail" });
      }
      if (route === "queue") {
        configureMerge(f, { pr: { isMergeQueueEnabled: true } });
      }
      const result =
        route === "explicit-admin"
          ? f.retain(
              false,
              f.repo,
              "squash",
              "",
              "",
              "",
              "",
              "",
              false,
              "",
              false,
              "unused.json",
              true,
            )
          : f.retain(route === "auto");
      expectExit(result, 1);
      expect(result.output).toContain("retention requires ordinary immediate");
      expect(f.git(["for-each-ref", "--format=%(refname)", outcomeRef])).toBe("");
      expect(f.state()).toMatchObject({ mutations: 0, posts: 0 });
    },
  );

  it.each(["unprotected", "bypass", "ruleset-bypass", "unknown-bypass"])(
    "refuses %s deletion authority before dispatch",
    (policy) => {
      const f = fixture();
      f.bindWorkflow();
      configureMerge(f, {
        retentionAutoDelete: true,
        retentionProtected: policy !== "unprotected",
        retentionRuleset: policy === "ruleset-bypass" || policy === "unknown-bypass",
        retentionUnknownBypass: policy === "unknown-bypass",
        retentionBypass: policy === "bypass" || policy === "ruleset-bypass",
      });
      expectExit(f.retain(), 1);
      expect(f.git(["for-each-ref", "--format=%(refname)", outcomeRef])).toBe("");
      expect(f.state().mutations).toBe(0);
    },
  );

  it.each(["missing", "null", "string", "http", "identity"])(
    "refuses %s writer repository metadata before dispatch",
    (fault) => {
      const f = fixture();
      configureMerge(f, { retentionMetadataFault: fault });
      const result = f.rest(["retention", JSON.stringify(f.state().repo), "123", f.head]);
      expectExit(result, 65);
      expect(result.output).toContain(
        fault === "http" || fault === "identity"
          ? "canonical base repository identity changed"
          : "retention auto-deletion policy unavailable",
      );
      expect(f.state()).toMatchObject({ mutations: 0, posts: 0 });
    },
  );

  it.each(["foreign", "http"])("refuses %s writer ruleset evidence before dispatch", (fault) => {
    const f = fixture();
    configureMerge(f, {
      retentionAutoDelete: true,
      retentionProtected: true,
      retentionRuleset: true,
      retentionRulesetFault: fault,
    });
    const result = f.rest(["retention", JSON.stringify(f.state().repo), "123", f.head]);
    expectExit(result, 65);
    expect(result.output).toContain("retention deletion ruleset enforcement or bypass authority");
    expect(f.state()).toMatchObject({ mutations: 0, posts: 0 });
  });

  it.each([false, true])("accepts effective exact-branch protection (ruleset=%s)", (ruleset) => {
    const f = fixture();
    f.bindWorkflow();
    configureMerge(f, {
      retentionAutoDelete: true,
      retentionProtected: true,
      retentionRuleset: ruleset,
    });
    expectExit(f.retain());
    expect(f.record()).toMatchObject({
      version: 2,
      phase: "retained",
      retention: { remote: { protection: { kind: ruleset ? "ruleset" : "classic" } } },
    });
    const retained = f.git(["rev-parse", outcomeRef]);
    configureMerge(f, { retentionBypass: true });
    const refused = expectExit(f.complete(retained), 1);
    expect(refused.output).toContain(
      ruleset
        ? "ruleset enforcement or bypass authority uncertain"
        : "enforced no-deletion branch protection",
    );
    expect(f.git(["rev-parse", outcomeRef])).toBe(retained);
    expect(f.state()).toMatchObject({ mutations: 1, posts: 1 });
  });

  let sharedRetained: ReturnType<typeof fixture> | undefined;

  function withRetainedFixture(check: (f: ReturnType<typeof fixture>, outcome: string) => void) {
    const f = sharedRetained ?? suiteFixture();
    if (!sharedRetained) {
      f.bindWorkflow();
      expectExit(f.retain());
    }
    sharedRetained = undefined;
    const state = f.state();
    const { dev, ino } = lstatSync(f.worktree);
    const gitDir = () => f.git(["-C", f.worktree, "rev-parse", "--absolute-git-dir"]);
    const originalGitDir = gitDir();
    expect(f.record()).toMatchObject({
      version: 2,
      phase: "retained",
      head: f.head,
      retention: { nativeIdentity: `${dev}:${ino}` },
    });
    const outcome = f.git(["rev-parse", outcomeRef]);
    const bindingRef = "refs/openclaw/pr-workflow-bindings/123";
    const binding = f.git(["rev-parse", bindingRef]);
    try {
      check(f, outcome);
      expect(f.git(["for-each-ref", "--format=%(refname)", lockRef])).toBe("");
      expect(f.state()).toMatchObject({ mutations: 1, posts: 1 });
      expect(lstatSync(f.worktree)).toMatchObject({ dev, ino });
      expect(gitDir()).toBe(originalGitDir);
      expect(f.git(["worktree", "list", "--porcelain", "-z"]).split("\0\0")).toContain(
        `worktree ${f.worktree}\0HEAD ${f.head}\0branch refs/heads/pr-123-prep`,
      );
      expect(f.git(["rev-parse", outcomeRef])).toBe(outcome);
      expect(f.git(["rev-parse", bindingRef])).toBe(binding);
      expect(f.git(["rev-parse", "pr-123-prep"])).toBe(f.head);
      expect(f.git(["--git-dir=" + f.remote, "rev-parse", "topic"])).toBe(f.head);
    } finally {
      f.save(state);
    }
    sharedRetained = f;
  }

  it.each(["gc", "stale", "finalized"] as const)(
    "refuses native %s cleanup even without capture files",
    (entry) => {
      withRetainedFixture((f) => {
        const captures = f.captures();
        const config = join(f.repo, ".git/config");
        const original = entry === "finalized" ? readFileSync(config) : undefined;
        const held = f.worktree + "-held";
        try {
          for (const [name] of captures) {
            renameSync(join(f.worktree, ".local", name), join(f.root, name));
          }
          if (entry === "stale") {
            renameSync(f.worktree, held);
          } else if (entry === "finalized") {
            f.git(["config", "--unset-all", `url.file://${f.remote}.insteadOf`]);
            f.git(["remote", "set-url", "origin", "https://github.com/fixture/repo.git"]);
          }
          const result = expectExit(f.maintenance(entry), 1);
          expect(result.output).toContain(
            entry === "finalized"
              ? "unresolved native merge/completion"
              : "explicit merge resource retention",
          );
          expect(existsSync(entry === "stale" ? held : f.worktree)).toBe(true);
        } finally {
          if (entry === "stale" && existsSync(held)) {
            renameSync(held, f.worktree);
          }
          if (original) {
            writeFileSync(config, original);
          }
          for (const [name] of captures) {
            renameSync(join(f.root, name), join(f.worktree, ".local", name));
          }
        }
      });
    },
  );

  it("reconciles a lost completion comment response without a second POST", () => {
    const f = fixture();
    f.bindWorkflow();
    configureMerge(f, { comment: "lost" });
    expectExit(f.retain(), 1);
    expect(f.record().phase).toBe("commenting");
    configureMerge(f, { comment: "success" });
    expectExit(f.run());
    expect(f.record().phase).toBe("retained");
    expect(f.state()).toMatchObject({ posts: 1, mutations: 1 });
  });

  it("retains an unexpected queued acknowledgement unresolved without redispatch", () => {
    const f = fixture();
    f.bindWorkflow();
    configureMerge(f, { restPolicy: "supported", asyncMergeStatus: "enqueued" });
    expectExit(f.retain(), 1);
    expectExit(f.run(), 1);
    expect(f.record()).toMatchObject({ version: 2, phase: "intent", accepted: true });
    expect(f.state().mutations).toBe(1);
  });

  it.each(["absent", "advanced"])(
    "does not recreate a branch that becomes %s after merge",
    (cleanup) => {
      const f = fixture();
      f.bindWorkflow();
      configureMerge(f, { cleanup });
      expectExit(f.retain(), 1);
      expect(f.record().phase).toBe("commented");
      expectExit(f.run(), 1);
      expect(f.state()).toMatchObject({ posts: 1, mutations: 1 });
      expect(existsSync(f.worktree)).toBe(true);
    },
  );

  it("rejects switching a cleanup intent into retention", () => {
    const f = fixture();
    f.bindWorkflow();
    configureMerge(f, { asyncMergeStatus: "pending" });
    expectExit(f.run());
    expectExit(f.retain(), 1);
    expect(f.record().version).toBe(1);
    expect(f.state().mutations).toBe(1);
  });

  it("checks deletion policy in the fork head repository rather than the base", () => {
    const f = fixture();
    f.fork();
    const repository = f.state().retentionForkRepository;
    configureMerge(f, { retentionForkRepository: { ...repository, delete_branch_on_merge: true } });
    const args = ["retention", JSON.stringify(f.state().repo), "123", f.head];
    const refused = f.rest(args);
    expectExit(refused, 65);
    expect(refused.output).toContain("head-branch deletion protection");
    configureMerge(f, {
      retentionForkRepository: { ...repository, delete_branch_on_merge: false },
    });
    const admitted = f.rest(args);
    expectExit(admitted);
    expect(JSON.parse(admitted.stdout)).toMatchObject({
      repository: { id: 222, nameWithOwner: "fork/repo" },
      head: f.head,
    });
    expect(f.state().mutations).toBe(0);
  });

  it("hands off interrupted fork retention completion without changing the original writer proof", () => {
    const f = fixture();
    const fork = f.fork();
    f.bindWorkflow();
    f.traceGit();
    const { retentionForkRepository, operator } = f.state();
    configureMerge(f, {
      comment: "lost",
      retentionForkRepository: { ...retentionForkRepository, permissions: noPush },
    });
    expectExit(f.retain(), 1);
    expect(f.record()).toMatchObject({
      version: 2,
      phase: "commenting",
      retention: {
        remote: {
          repository: { id: 222, nameWithOwner: "fork/repo", url: "https://github.com/fork/repo" },
          ref: "refs/heads/topic",
          head: f.head,
          protection: { kind: "fork-writer-no-push", writer: operator },
        },
      },
    });
    const receipt = f.git(["rev-parse", outcomeRef]);
    const retention = f.record().retention;
    configureMerge(f, {
      operator: "another-operator",
      retentionForkRepository: { ...retentionForkRepository, permissions: { push: true } },
    });
    const remote = "--git-dir=" + fork;
    const ref = "refs/heads/topic";
    f.git([remote, "update-ref", ref, f.base, f.head]);
    expect(expectExit(f.complete(receipt), 1).output).toContain(
      "retention repository or branch changed",
    );
    expect(f.git([remote, "rev-parse", ref])).toBe(f.base);
    expect(f.git(["rev-parse", outcomeRef])).toBe(receipt);
    f.git([remote, "update-ref", ref, f.head, f.base]);
    expectExit(f.complete(receipt));
    expect(f.record().phase).toBe("retained");
    expect(f.record().retention).toEqual(retention);
    const retained = f.git(["rev-parse", outcomeRef]);
    expectExit(f.complete(retained));
    expect(f.git(["rev-parse", outcomeRef])).toBe(retained);
    expect(f.state()).toMatchObject({ posts: 1, mutations: 1 });
    expect(f.git(["--git-dir=" + fork, "rev-parse", "refs/heads/topic"])).toBe(f.head);
    expect(existsSync(f.worktree)).toBe(true);
    expect(sourceDeletes(f)).toEqual([]);
  });

  it("refuses a writer grant on the unpublished candidate and allows fresh explicit retention", () => {
    const f = fixture();
    const fork = f.fork();
    f.bindWorkflow();
    f.traceGit();
    const { retentionForkRepository, retentionSourceRepository, operator } = f.state();
    const readOnly = { ...retentionForkRepository, permissions: noPush };
    const writable = { permissions: { ...noPush, push: true } };
    configureMerge(f, { retentionForkRepository: readOnly, forkMetadataAtCandidate: writable });
    expectExit(f.retain(), 1);
    expect(f.state()).toMatchObject({
      forkMetadataAtCandidate: null,
      retentionForkRepository: writable,
      posts: 0,
      mutations: 0,
      pr: { state: "OPEN", mergeCommit: null },
    });
    expect(f.git(["--git-dir=" + f.remote, "rev-parse", "refs/heads/main"])).toBe(f.base);
    expect(f.captures()).toEqual([]);
    expect(f.git(["for-each-ref", "--format=%(refname)", outcomeRef])).toBe("");
    const bindingRef = "refs/openclaw/pr-workflow-bindings/123";
    const binding = f.git(["rev-parse", bindingRef]);
    const expectResources = () => {
      expect(f.git(["-C", f.worktree, "rev-parse", "HEAD"])).toBe(f.head);
      expect(f.git(["rev-parse", "refs/heads/pr-123-prep"])).toBe(f.head);
      expect(f.git(["rev-parse", bindingRef])).toBe(binding);
      for (const remote of [fork, f.remote]) {
        expect(f.git(["--git-dir=" + remote, "rev-parse", "refs/heads/topic"])).toBe(f.head);
      }
      expect(sourceDeletes(f)).toEqual([]);
    };
    expectResources();

    configureMerge(f, { retentionForkRepository: readOnly, retentionSourceRepository });
    expectExit(f.retain());
    const landed = f.git(["--git-dir=" + f.remote, "rev-parse", "refs/heads/main"]);
    expect(f.git(["rev-parse", landed + "^"])).toBe(f.base);
    expect(f.record()).toMatchObject({
      version: 2,
      phase: "retained",
      head: f.head,
      landed,
      retention: { remote: { protection: { kind: "fork-writer-no-push", writer: operator } } },
    });
    expect(f.state()).toMatchObject({ posts: 1, mutations: 1 });
    expectResources();
  });

  it("refuses a default fork with unknown deletion policy before recording intent", () => {
    const f = fixture();
    const fork = f.fork();
    f.traceGit();
    const result = expectExit(f.run(), 1);
    expect(result.output).toContain(
      "cannot verify the merge writer has no write access to the fork",
    );
    expect(f.git(["for-each-ref", "--format=%(refname)", outcomeRef])).toBe("");
    expect(f.state()).toMatchObject({ posts: 0, mutations: 0 });
    expect(f.git(["--git-dir=" + fork, "rev-parse", "refs/heads/topic"])).toBe(f.head);
    expect(existsSync(f.worktree)).toBe(true);
    expect(sourceDeletes(f)).toEqual([]);
  });

  it("completes a legacy receipt without requiring the contributor branch to be absent", () => {
    const f = reconciledMergeAfterCleanup();
    expect(f.record()).toMatchObject({ version: 1, phase: "merged" });
    const fork = f.fork();
    f.traceGit();
    const receipt = f.git(["rev-parse", outcomeRef]);
    const metadata = f.state().retentionForkRepository;
    configureMerge(f, { retentionForkRepository: { ...metadata, node_id: "R_different" } });
    expectExit(f.complete(receipt), 1);
    expect(f.git(["rev-parse", outcomeRef])).toBe(receipt);
    expect(f.state()).toMatchObject({ posts: 0, mutations: 1 });
    configureMerge(f, { retentionForkRepository: metadata });
    expectExit(f.complete(receipt));
    expect(f.record().phase).toBe("complete");
    expect(f.state()).toMatchObject({ posts: 1, mutations: 1 });
    expect(f.git(["--git-dir=" + fork, "rev-parse", "refs/heads/topic"])).toBe(f.head);
    expect(sourceDeletes(f)).toEqual([]);
  });

  it("does not issue a deletion when ownership becomes ambiguous after the completion comment", () => {
    const f = fixture();
    const fork = f.fork();
    const { retentionForkRepository: source, repoAuthority: base } = f.state();
    configureMerge(f, {
      retentionSourceRepository: null,
      retentionSourceAfterComment: { ...source, node_id: base.node_id },
    });
    f.traceGit();
    const result = expectExit(f.run());
    expect(result.output).toContain("completion pending");
    expect(f.record().phase).toBe("commented");
    expect(f.state()).toMatchObject({ posts: 1, mutations: 1 });
    for (const remote of [f.remote, fork]) {
      expect(f.git(["--git-dir=" + remote, "rev-parse", "refs/heads/topic"])).toBe(f.head);
    }
    expect(sourceDeletes(f)).toEqual([]);
  });

  it.each(["admission", "completion comment"])(
    "does not delete either same-SHA branch when the PR ref changes during %s",
    (boundary) => {
      const f = fixture();
      const other = "other-topic";
      const remote = "--git-dir=" + f.remote;
      f.git([remote, "update-ref", `refs/heads/${other}`, f.head]);
      f.traceGit();
      if (boundary === "admission") {
        configureMerge(f, { observations: [{ pr: { headRefName: other } }] });
        const result = expectExit(f.run(), 1);
        expect(result.output).toContain("acquired same-repository PR head");
        expect(f.git(["for-each-ref", "--format=%(refname)", outcomeRef])).toBe("");
        expect(f.state()).toMatchObject({ mutations: 0, posts: 0 });
      } else {
        configureMerge(f, { headRefNameAfterComment: other });
        const result = expectExit(f.run());
        expect(result.output).toContain("completion pending");
        expect(f.record().phase).toBe("commented");
        expect(f.state()).toMatchObject({ mutations: 1, posts: 1 });
      }
      expect(f.state().pr.headRefName).toBe(other);
      for (const branch of ["topic", other]) {
        expect(f.git([remote, "rev-parse", `refs/heads/${branch}`])).toBe(f.head);
      }
      expect(sourceDeletes(f)).toEqual([]);
    },
  );

  it("still deletes the exact same-repository head with its lease", () => {
    const f = fixture();
    f.traceGit();
    expectExit(f.run());
    expect(f.record().phase).toBe("complete");
    const deletions = sourceDeletes(f);
    expect(deletions).toHaveLength(1);
    expect(deletions[0]).toContain(`--force-with-lease=refs/heads/topic:${f.head}`);
    expect(f.git(["--git-dir=" + f.remote, "for-each-ref", "refs/heads/topic"])).toBe("");
  });

  it("requires direct writer evidence, not a pooled reader or a malformed policy", () => {
    const f = fixture();
    f.fork();
    const repository = f.state().retentionForkRepository;
    const args = ["retention", JSON.stringify(f.state().repo), "123", f.head];
    const invalid = [
      {},
      { permissions: { push: false } },
      { permissions: { ...noPush, push: true } },
      { permissions: { ...noPush, admin: true } },
      { permissions: { ...noPush, maintain: true } },
      { permissions: { ...noPush, push: "false" } },
      { permissions: noPush, delete_branch_on_merge: true },
      { permissions: noPush, delete_branch_on_merge: null },
      { permissions: noPush, delete_branch_on_merge: "false" },
    ];
    for (const evidence of invalid) {
      configureMerge(f, {
        retentionForkRepository: { ...repository, ...evidence },
        retentionForkPooledPermissions: noPush,
      });
      expectExit(f.rest(args), 65);
    }
    configureMerge(f, {
      retentionSourceRepository: null,
      retentionAutoDelete: undefined,
      repoAuthority: { ...f.state().repoAuthority, permissions: noPush },
    });
    expectExit(f.rest(args), 65);
    expect(f.state()).toMatchObject({ posts: 0, mutations: 0 });
  });

  it("rejects inconsistent PR, base, head and independently fetched fork identities", () => {
    const f = fixture();
    f.fork();
    const { repo, repoAuthority: base, pr, retentionForkRepository: fork } = f.state();
    const args = ["retention", JSON.stringify(repo), "123", f.head];
    const source = { ...fork };
    const metadata = { ...fork, delete_branch_on_merge: false };
    configureMerge(f, { retentionForkRepository: metadata });
    expectExit(f.rest(args));
    const changes = [
      { pr: { number: 124 } },
      { pr: { id: "" } },
      { pr: { url: repo.url + "/pull/124" } },
      { pr: { headRefOid: f.base } },
      { retentionBaseRepository: { ...base, node_id: "R_otherBase" } },
      { retentionBaseRepository: { ...base, id: undefined } },
      { retentionBaseRepository: { ...base, id: 333 } },
      { retentionBaseRepository: { ...base, full_name: "fork/repo" } },
      { retentionBaseRepository: { ...base, html_url: fork.html_url } },
      { retentionSourceRepository: { ...source, id: base.id } },
      { retentionSourceRepository: { ...source, node_id: base.node_id } },
      {
        retentionSourceRepository: {
          ...source,
          full_name: base.full_name,
          html_url: base.html_url,
        },
      },
      { retentionSourceRepository: { ...source, node_id: undefined } },
      { retentionSourceRepository: { ...source, fork: false } },
      { retentionForkRepository: { ...metadata, fork: undefined } },
      { retentionForkRepository: { ...metadata, id: 333 } },
      { retentionForkRepository: { ...metadata, node_id: "R_otherFork" } },
      { retentionForkRepository: { ...metadata, full_name: base.full_name } },
      { retentionForkRepository: { ...metadata, html_url: base.html_url } },
    ];
    const unexpected = [];
    for (const change of changes) {
      configureMerge(f, {
        retentionBaseRepository: null,
        retentionSourceRepository: source,
        retentionForkRepository: metadata,
        ...change,
        pr: { ...pr, ...change.pr },
      });
      const result = f.rest(args);
      if (result.status !== 65) {
        unexpected.push({ change, status: result.status, output: result.output });
      }
    }
    expect(unexpected).toEqual([]);
    expect(f.state()).toMatchObject({ posts: 0, mutations: 0 });
  });

  it.each(["metadata", "phase", "unknown"])(
    "refuses corrupt v2 %s without cleanup or redispatch",
    (fault) => {
      withRetainedFixture((f, previous) => {
        const record = f.record();
        record.previous = previous;
        if (fault === "metadata") {
          record.retention.localRefs["pr-123-prep"] = f.base;
        } else if (fault === "phase") {
          record.phase = "complete";
        } else {
          record.allowCleanup = true;
        }
        const blob = f.git(["hash-object", "-w", "--stdin"], JSON.stringify(record));
        const entries = f
          .git(["ls-tree", previous])
          .split("\n")
          .filter((entry) => !entry.endsWith("\toutcome.json"));
        const tree = f.git(
          ["mktree"],
          [...entries, `100644 blob ${blob}\toutcome.json`, ""].join("\n"),
        );
        const parents = f.git(["show", "-s", "--format=%P", previous]).split(" ");
        const corrupt = f.commit(tree, [...parents, previous]);
        f.git(["update-ref", outcomeRef, corrupt, previous]);
        try {
          const result = expectExit(f.run(), 1);
          expect(result.output).toContain(
            fault === "metadata"
              ? "retention metadata or phase changed"
              : "corrupt or mismatched retained record",
          );
        } finally {
          f.git(["update-ref", outcomeRef, previous, corrupt]);
        }
      });
    },
  );
});

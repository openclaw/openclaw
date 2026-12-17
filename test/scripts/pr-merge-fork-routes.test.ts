import { existsSync } from "node:fs";
import { expect, it } from "vitest";
import {
  configureMerge,
  expectExit,
  expectGraphqlSquash,
} from "./pr-merge-assertions.test-support.js";
import { createMergeOutcomeFixtureHarness } from "./pr-merge-outcome.test-support.js";
import { landingSnapshotQuery } from "./pr-merge-snapshot.test-support.js";

const { describePosix, fixture, outcomeRef } = createMergeOutcomeFixtureHarness();
const sourceRef = "refs/heads/topic";
const bindingRef = "refs/openclaw/pr-workflow-bindings/123";

function expectLocalRetirement(f: ReturnType<typeof fixture>) {
  expect(existsSync(f.worktree)).toBe(false);
  expect(
    f.git([
      "for-each-ref",
      "--format=%(refname)",
      "refs/heads/pr-123",
      "refs/heads/pr-123-prep",
      bindingRef,
    ]),
  ).toBe("");
}

function forkFixture(metadata: Record<string, unknown>) {
  const f = fixture();
  const fork = f.fork();
  configureMerge(f, {
    retentionForkRepository: { ...f.state().retentionForkRepository, ...metadata },
  });
  f.traceGit();
  const assertNoDeletion = (forkHead = f.head) => {
    expect(f.git(["--git-dir=" + fork, "for-each-ref", "--format=%(objectname)", sourceRef])).toBe(
      forkHead,
    );
    expect(f.git(["--git-dir=" + f.remote, "rev-parse", sourceRef])).toBe(f.head);
    const trace = f.trace();
    const state = f.state();
    if (state.posts > 0) {
      expect(state.firstCommentTraceLines).not.toBeNull();
      expect(
        trace
          .slice(state.firstCommentTraceLines!)
          .filter(({ event, argv }) => event === "start" && argv?.includes("push")),
      ).toEqual([]);
    }
    const commands = trace.filter(({ event, argv }) => event === "start" && argv);
    expect(commands.length).toBeGreaterThan(0);
    expect(
      commands.filter(
        ({ argv }) =>
          argv?.includes("push") &&
          argv.some(
            (arg) =>
              arg === "--delete" ||
              arg === "-d" ||
              /^:[^:]/u.test(arg) ||
              arg.includes("github.com/fork/repo") ||
              arg.includes(fork),
          ),
      ),
    ).toEqual([]);
    expect(
      f
        .state()
        .calls.filter(
          (args) =>
            args.includes("--delete-branch") ||
            args.includes("DELETE") ||
            (args.some((arg) => /^repos\/[^/]+\/[^/]+\/git\/refs?(?:[/?]|$)/u.test(arg)) &&
              args.some((arg) => ["POST", "PATCH", "PUT"].includes(arg))),
        ),
    ).toEqual([]);
  };
  return { f, fork, assertNoDeletion };
}

describePosix("default fork landing", () => {
  it.each(["auto", "queue"])(
    "admits a head-pinned %s request without claiming completion",
    (route) => {
      const { f, assertNoDeletion } = forkFixture({ delete_branch_on_merge: false });
      const auto = route === "auto";
      configureMerge(f, {
        mode: "pending",
        pr: { isMergeQueueEnabled: !auto, mergeStateStatus: auto ? "BEHIND" : "BLOCKED" },
      });
      expect(expectExit(f.run(auto)).output).toContain("AUTO/QUEUE PENDING");
      expect(f.record()).toMatchObject({ version: 1, route, head: f.head, landed: null });
      const calls = f.state().calls.filter((args) => args[1] === "pr" && args[2] === "merge");
      expect(calls).toHaveLength(1);
      const request = calls[0]!;
      expect(request[request.indexOf("--match-head-commit") + 1]).toBe(f.head);
      expect(request.includes("--auto")).toBe(auto);
      expect(f.state()).toMatchObject({ mutations: 1, posts: 0 });
      expect(existsSync(f.worktree)).toBe(true);
      assertNoDeletion();
    },
  );

  it("completes a merge commit protected from deletion on the fork and retires only local resources", () => {
    const { f, assertNoDeletion } = forkFixture({ delete_branch_on_merge: true });
    f.bindWorkflow();
    configureMerge(f, { retentionProtected: true });
    expectExit(f.run(false, f.repo, "merge"));
    const landed = f.git(["--git-dir=" + f.remote, "rev-parse", "refs/heads/main"]);
    expect(f.git(["show", "-s", "--format=%P", landed])).toBe(`${f.base} ${f.head}`);
    expect(f.record()).toMatchObject({
      version: 1,
      route: "immediate",
      method: "merge",
      phase: "complete",
      head: f.head,
      landed,
    });
    const state = f.state();
    expect(state).toMatchObject({ mutations: 1, posts: 1 });
    expect(
      state.calls.some((call) => call.includes("repos/fork/repo/branches/topic/protection")),
    ).toBe(true);
    expectLocalRetirement(f);
    assertNoDeletion();
  });

  it.each(["advanced", "absent"])(
    "completes inline when the contributor branch becomes %s after merge",
    (cleanup) => {
      const { f, fork, assertNoDeletion } = forkFixture({ delete_branch_on_merge: false });
      f.bindWorkflow();
      configureMerge(f, { cleanup });
      const result = expectExit(f.run());
      const state = f.state();
      const landed = f.git(["--git-dir=" + f.remote, "rev-parse", "refs/heads/main"]);
      expect(state).toMatchObject({
        mutations: 1,
        posts: 1,
        pr: { state: "MERGED", mergeCommit: { oid: landed } },
      });
      if (cleanup === "advanced") {
        expect(f.git(["--git-dir=" + fork, "rev-parse", state.cleanupHead + "^"])).toBe(f.head);
      }
      assertNoDeletion(cleanup === "advanced" ? state.cleanupHead : "");
      expect(f.record(), result.output).toMatchObject({
        version: 1,
        phase: "complete",
        head: f.head,
        landed,
      });
      expectLocalRetirement(f);
      const comment = state.calls.findIndex((args) =>
        args.some((arg) => arg.startsWith("body=") && arg.includes("<!-- openclaw-merge:")),
      );
      expect(comment).toBeGreaterThan(-1);
      const forkBranch = "repos/fork/repo/branches/topic";
      expect(state.calls.slice(0, comment).flat()).toContain(forkBranch);
      const afterComment = state.calls.slice(comment + 1).flat();
      expect(afterComment).not.toContain(forkBranch);
      expect(
        afterComment.filter((arg) => /^repos\/[^/]+\/[^/]+\/git\/refs?(?:[/?]|$)/u.test(arg)),
      ).toEqual([]);
    },
  );

  it.each(["repository", "ref"])(
    "finishes delayed completion only for the admitted fork %s after merge",
    (changed) => {
      const { f, fork, assertNoDeletion } = forkFixture({ delete_branch_on_merge: false });
      const restoreUnboundEnvironment = f.checkpointExecutionEnvironment();
      f.bindWorkflow();
      const { retentionSourceRepository, retentionForkRepository, pr } = f.state();
      const cleanup = changed === "repository" ? "advanced" : "absent";
      configureMerge(f, { cleanup });
      if (changed === "repository") {
        const replacement = {
          ...retentionForkRepository,
          id: 333,
          node_id: "R_replacedFork",
        };
        configureMerge(f, {
          retentionSourceAfterComment: replacement,
          retentionForkAfterComment: replacement,
        });
      } else {
        f.git(["--git-dir=" + fork, "update-ref", "refs/heads/other-topic", f.head]);
        configureMerge(f, { headRefNameAfterComment: "other-topic" });
      }
      const result = expectExit(f.run());
      expect(f.record(), result.output).toMatchObject({
        version: 1,
        phase: "commented",
        head: f.head,
        admittedFork: {
          repository: {
            id: retentionForkRepository.id,
            nameWithOwner: retentionForkRepository.full_name,
            url: retentionForkRepository.html_url,
          },
          repositoryNodeId: retentionForkRepository.node_id,
          ref: sourceRef,
          head: f.head,
        },
      });
      const binding = f.git(["rev-parse", bindingRef]);
      const receipt = f.git(["rev-parse", outcomeRef]);
      const pending = f.state();
      expect(pending).toMatchObject({ mutations: 1, posts: 1 });
      const forkHead = cleanup === "advanced" ? pending.cleanupHead : "";
      if (cleanup === "advanced") {
        expect(f.git(["--git-dir=" + fork, "rev-parse", forkHead + "^"])).toBe(f.head);
      }
      const traceStart = f.trace().length;
      const expectPending = () => {
        const refusal = expectExit(f.complete(receipt), 1);
        expect(refusal.output).toContain("original contributor fork");
        expect(f.git(["rev-parse", outcomeRef])).toBe(receipt);
        expect(f.git(["rev-parse", bindingRef])).toBe(binding);
        expect(f.state()).toMatchObject({ mutations: 1, posts: 1 });
      };
      expectPending();
      if (changed === "repository") {
        configureMerge(f, { retentionSourceRepository: pending.repoAuthority });
        expectPending();
      }

      configureMerge(f, {
        retentionSourceRepository,
        retentionForkRepository,
        pr: { headRefName: pr.headRefName },
      });
      expectExit(f.complete(receipt));
      const final = f.git(["rev-parse", outcomeRef]);
      expect(f.record()).toMatchObject({
        phase: "complete",
        head: f.head,
        landed: pending.pr.mergeCommit?.oid,
      });
      expectLocalRetirement(f);
      restoreUnboundEnvironment();
      expectExit(f.complete(final));
      expect(f.git(["rev-parse", outcomeRef])).toBe(final);
      expectLocalRetirement(f);
      const state = f.state();
      expect(state).toMatchObject({ mutations: 1, posts: 1 });
      expect(
        state.calls
          .slice(pending.calls.length)
          .flat()
          .filter((arg) => /^repos\/fork\/repo\/(?:branches|git\/refs?)(?:[/?]|$)/u.test(arg)),
      ).toEqual([]);
      expect(
        f
          .trace()
          .slice(traceStart)
          .filter(
            ({ event, argv }) =>
              event === "start" &&
              argv?.some((arg) => arg.includes(fork) || arg.includes("github.com/fork/repo")),
          ),
      ).toEqual([]);
      assertNoDeletion(forkHead);
    },
  );

  it("checks fork ownership once per delayed completion boundary and refuses a changed fork", () => {
    const { f, assertNoDeletion } = forkFixture({ delete_branch_on_merge: false });
    f.bindWorkflow();
    configureMerge(f, { mode: "applied-open" });
    expectExit(f.run(), 1);
    f.recover();
    const landed = f.git(["--git-dir=" + f.remote, "rev-parse", "main"]);
    configureMerge(f, { pr: { state: "MERGED", mergeCommit: { oid: landed } } });
    expectExit(f.run());
    expect(f.record()).toMatchObject({ phase: "merged", head: f.head, landed });
    f.git(["worktree", "remove", "--force", f.worktree]);
    f.git(["branch", "-D", "pr-123-prep", "pr-123"]);

    const { retentionSourceRepository, retentionForkRepository } = f.state();
    const replacement = { ...retentionForkRepository, id: 333 };
    configureMerge(f, {
      retentionSourceAfterComment: replacement,
      retentionForkAfterComment: replacement,
    });
    const binding = f.git(["rev-parse", bindingRef]);
    const finish = (code: number) => {
      const start = f.state().calls.length;
      const result = expectExit(f.complete(f.git(["rev-parse", outcomeRef])), code);
      const calls = f.state().calls.slice(start);
      const marker = calls.findIndex((args) => args.some((arg) => arg.includes("/comments")));
      expect(marker).toBeGreaterThan(-1);
      const ownershipReads = (segment: typeof calls) =>
        segment.filter((args) => args.includes("repos/fork/repo"));
      expect(ownershipReads(calls.slice(0, marker))).not.toHaveLength(0);
      expect(ownershipReads(calls.slice(marker + 1))).not.toHaveLength(0);
      return result;
    };
    expect(finish(1).output).toContain("original contributor fork");
    expect(f.record().phase).toBe("commented");
    expect(f.git(["rev-parse", bindingRef])).toBe(binding);
    configureMerge(f, { retentionSourceRepository, retentionForkRepository });
    finish(0);
    expect(f.record().phase).toBe("complete");
    expect(f.state()).toMatchObject({ mutations: 1, posts: 1 });
    expectLocalRetirement(f);
    assertNoDeletion();
  });

  it("keeps explicit v2 retention pending without restoring a moved fork branch", () => {
    const { f, fork, assertNoDeletion } = forkFixture({ delete_branch_on_merge: false });
    f.bindWorkflow();
    configureMerge(f, { cleanup: "advanced" });
    expectExit(f.retain(), 1);
    expect(f.record()).toMatchObject({
      version: 2,
      phase: "commented",
      retention: { remote: { ref: sourceRef, head: f.head } },
    });
    expectExit(f.run(), 1);
    expect(existsSync(f.worktree)).toBe(true);
    const state = f.state();
    expect(state).toMatchObject({ mutations: 1, posts: 1 });
    expect(f.git(["--git-dir=" + fork, "rev-parse", state.cleanupHead + "^"])).toBe(f.head);
    assertNoDeletion(state.cleanupHead);
  });

  it("refuses a stale fork branch SHA even when the same-name base branch matches", () => {
    const { f, fork, assertNoDeletion } = forkFixture({ delete_branch_on_merge: false });
    f.git(["--git-dir=" + fork, "update-ref", sourceRef, f.base, f.head]);
    expect(expectExit(f.run(), 1).output).toContain("repository or branch changed");
    expect(f.git(["for-each-ref", "--format=%(refname)", outcomeRef])).toBe("");
    expect(f.state()).toMatchObject({ mutations: 0, posts: 0 });
    assertNoDeletion(f.base);
  });

  it.each([
    { fault: "repository binding", change: { id: 333, node_id: "R_replacedFork" } },
    { fault: "deletion policy", change: { delete_branch_on_merge: true } },
  ])(
    "refuses $fault drift on the unpublished candidate and allows a fresh landing",
    ({ change }) => {
      const { f, assertNoDeletion } = forkFixture({ delete_branch_on_merge: false });
      f.bindWorkflow();
      const { retentionForkRepository, retentionSourceRepository } = f.state();
      configureMerge(f, { forkMetadataAtCandidate: change, retentionProtected: true });
      expectExit(f.run(), 1);
      expect(f.state()).toMatchObject({
        forkMetadataAtCandidate: null,
        retentionForkRepository: change,
        mutations: 0,
        posts: 0,
        pr: { state: "OPEN", mergeCommit: null },
      });
      expect(f.git(["--git-dir=" + f.remote, "rev-parse", "refs/heads/main"])).toBe(f.base);
      expect(f.captures()).toEqual([]);
      expect(f.git(["for-each-ref", "--format=%(refname)", outcomeRef])).toBe("");
      assertNoDeletion();

      configureMerge(f, { retentionForkRepository, retentionSourceRepository });
      expectExit(f.run());
      const landed = f.git(["--git-dir=" + f.remote, "rev-parse", "refs/heads/main"]);
      expect(f.git(["rev-parse", landed + "^"])).toBe(f.base);
      expect(f.record()).toMatchObject({ version: 1, phase: "complete", head: f.head, landed });
      expect(f.state()).toMatchObject({ mutations: 1, posts: 1 });
      expectLocalRetirement(f);
      assertNoDeletion();
    },
  );

  it("does not retry a published fork intent after a crash even when no capture exists", () => {
    const { f, assertNoDeletion } = forkFixture({ delete_branch_on_merge: false });
    configureMerge(f, { crash: "intent" });
    expect(f.run().status).not.toBe(0);
    const published = f.git(["rev-parse", outcomeRef]);
    expect(f.record()).toMatchObject({
      version: 1,
      phase: "intent",
      accepted: false,
      head: f.head,
    });
    expect(f.captures()).toEqual([]);
    f.recover();
    configureMerge(f, { crash: "" });
    expect(expectExit(f.run(), 1).output).toContain("prior dispatch unresolved");
    expect(f.git(["rev-parse", outcomeRef])).toBe(published);
    expect(f.state()).toMatchObject({ mutations: 0, posts: 0 });
    assertNoDeletion();
  });

  it.each(["immediate", "auto"])(
    "does not use writer-only no-push evidence for default %s landing",
    (route) => {
      const { f, assertNoDeletion } = forkFixture({
        permissions: { admin: false, maintain: false, push: false },
      });
      if (route === "auto") {
        configureMerge(f, { pr: { mergeStateStatus: "BEHIND" } });
      }
      const result = expectExit(f.run(route === "auto"), 1);
      expect(result.output).toContain("writer-specific");
      expect(f.git(["for-each-ref", "--format=%(refname)", outcomeRef])).toBe("");
      expect(f.state()).toMatchObject({ mutations: 0, posts: 0, asyncPolls: 0 });
      expect(existsSync(f.worktree)).toBe(true);
      assertNoDeletion();
    },
  );
});

describePosix("hosted fork retention transport", () => {
  const writerLogin = ["direct", "api", "--hostname", "github.com", "user", "--include"];

  const bypassable = {
    id: 42,
    source: "fork/repo",
    current_user_can_bypass: "always",
    bypass_actors: [{ actor_type: "RepositoryRole", actor_id: 5, bypass_mode: "always" }],
  };
  const enforced = {
    id: 43,
    source: "fork/repo",
    current_user_can_bypass: "never",
    bypass_actors: [],
  };

  function hostedFork() {
    const result = forkFixture({
      permissions: { admin: false, maintain: false, push: false },
    });
    result.f.bindWorkflow();
    configureMerge(result.f, { restPolicy: "supported", asyncMergeStatus: "pending" });
    return result;
  }

  it("qualifies GraphQL and submits one synchronous squash bound to the actual no-push writer", () => {
    const { f, assertNoDeletion } = hostedFork();
    expectExit(f.retain());
    const state = f.state();
    const record = f.record();
    expect(record).toMatchObject({
      version: 2,
      phase: "retained",
      route: "immediate",
      head: f.head,
      retention: {
        remote: { protection: { kind: "fork-writer-no-push", writer: state.operator } },
      },
    });
    expect(record).not.toHaveProperty("asyncMerge");
    expect(record).not.toHaveProperty("transport");
    expectGraphqlSquash(f, state.mergeBody);
    expect(state.mergeBody).toContain(state.previewBody);
    expect(state).toMatchObject({ mutations: 1, posts: 1, asyncPolls: 0, restMergePayload: null });
    const mutation = state.calls.findIndex(
      (call) => call.includes("graphql") && call.includes("--input"),
    );
    expect(state.calls[mutation]?.[0]).toBe("direct");
    const admission = state.calls.slice(0, mutation);
    const checks = admission.findIndex(
      (call) => call[1] === "pr" && call[2] === "checks" && call.includes("--required"),
    );
    const preview = admission.findIndex((call) =>
      call.some((arg) => arg.includes("viewerMergeBodyText")),
    );
    const observation = admission.findIndex((call) => call.includes(landingSnapshotQuery));
    expect(checks).toBeGreaterThanOrEqual(0);
    expect(preview).toBeGreaterThan(checks);
    expect(observation).toBeGreaterThan(preview);
    const finalObservation = admission.findLastIndex((call) => call.includes(landingSnapshotQuery));
    expect(finalObservation).toBeGreaterThan(observation);
    expect(admission.slice(finalObservation + 1)).toContainEqual(writerLogin);
    expect(
      admission.some(
        (call) =>
          call[0] === "direct" && call.includes("repos/fork/repo") && call.includes("--include"),
      ),
    ).toBe(true);
    expect(existsSync(f.worktree)).toBe(true);
    expect(f.git(["rev-parse", "pr-123", "pr-123-prep"])).toBe(`${f.head}\n${f.head}`);
    expect(f.git(["rev-parse", bindingRef])).toBe(record.retention.binding.oid);
    assertNoDeletion();
  });

  it.each([
    {
      fault: "unavailable direct writer login",
      changes: { writerLoginUnavailable: true },
      observed: { calls: expect.arrayContaining([writerLogin]) },
    },
    ...[
      { fault: "only a bypassable deletion ruleset", policies: [bypassable], classicBypass: true },
      {
        fault: "unknown ruleset bypass status despite classic protection",
        policies: [{ ...bypassable, current_user_can_bypass: "unknown" }],
        classicBypass: false,
      },
      {
        fault: "malformed ruleset bypass actors despite classic protection",
        policies: [{ ...enforced, bypass_actors: null }],
        classicBypass: false,
      },
      {
        fault: "foreign deletion authority despite classic protection",
        policies: [{ ...enforced, source: "fixture/repo" }],
        classicBypass: false,
      },
    ].map(({ fault, policies, classicBypass }) => ({
      fault,
      changes: {
        retentionProtected: true,
        retentionRulesetPolicies: policies,
        retentionBypass: classicBypass,
        writerLoginUnavailable: true,
      },
      observed: {
        calls: expect.arrayContaining([
          expect.arrayContaining(["repos/fork/repo/rules/branches/topic?per_page=100"]),
        ]),
      },
    })),
    {
      fault: "quota at checks",
      changes: { quotaAt: "checks" },
      observed: { quotaTriggered: true },
    },
    {
      fault: "quota at final observation",
      changes: { quotaAt: "observe", quotaAfterObservations: 1 },
      observed: { quotaTriggered: true, observationReads: 1 },
    },
    {
      fault: "unavailable preview",
      changes: { unavailable: true },
      observed: {
        calls: expect.arrayContaining([
          expect.arrayContaining([expect.stringContaining("viewerMergeBodyText")]),
        ]),
      },
    },
    {
      fault: "writer changed during checks",
      changes: { duringChecks: { operator: "different-writer" } },
      observed: { operator: "different-writer" },
    },
    {
      fault: "writer gained push",
      changes: {
        forkMetadataAtCandidate: { permissions: { admin: false, maintain: false, push: true } },
      },
      observed: { forkMetadataAtCandidate: null },
    },
  ])(
    "refuses $fault without publishing an intent or using an async fallback",
    ({ changes, observed }) => {
      const { f, assertNoDeletion } = hostedFork();
      configureMerge(f, changes);
      expectExit(f.retain(), 1);
      expect(f.state()).toMatchObject({
        ...observed,
        mutations: 0,
        posts: 0,
        asyncPolls: 0,
        graphqlMergePayloads: [],
        restMergePayload: null,
      });
      expect(f.git(["for-each-ref", "--format=%(refname)", outcomeRef])).toBe("");
      expect(f.captures()).toEqual([]);
      assertNoDeletion();
    },
  );

  it.each([
    {
      proof: "classic protection",
      policies: [],
      classicBypass: false,
      protection: { kind: "classic" },
    },
    {
      proof: "classic protection after a bypassable ruleset",
      policies: [bypassable],
      classicBypass: false,
      protection: { kind: "classic" },
    },
    {
      proof: "an enforced ruleset after a bypassable ruleset",
      policies: [bypassable, enforced],
      classicBypass: true,
      protection: { kind: "ruleset", ruleset: 43 },
    },
  ])(
    "retains with $proof in one pinned REST request without writer login or GraphQL preview",
    ({ policies, classicBypass, protection }) => {
      const { f, assertNoDeletion } = hostedFork();
      configureMerge(f, {
        retentionProtected: true,
        retentionRulesetPolicies: policies,
        retentionBypass: classicBypass,
        writerLoginUnavailable: true,
        unavailable: true,
        asyncMergeStatus: "",
      });
      expectExit(f.retain());
      expect(f.record()).toMatchObject({
        version: 2,
        phase: "retained",
        transport: "rest",
        head: f.head,
        retention: {
          remote: {
            repository: {
              id: 222,
              nameWithOwner: "fork/repo",
              url: "https://github.com/fork/repo",
            },
            ref: sourceRef,
            head: f.head,
            protection,
          },
        },
      });
      expectExit(f.retain());
      const state = f.state();
      expect(state).toMatchObject({
        mutations: 1,
        posts: 1,
        graphqlMergePayloads: [],
        restMergePayload: {
          sha: f.head,
          merge_method: "squash",
          merge_action: "direct_merge",
          bypass_rules: false,
        },
      });
      expect(
        state.calls.filter(
          (call) =>
            call.includes("PUT") && call.includes("repos/fixture/repo/pulls/123/merge-async"),
        ),
      ).toHaveLength(1);
      expect(state.calls.flat().some((arg) => arg.includes("viewerMergeBodyText"))).toBe(false);
      expect(state.calls).not.toContainEqual(writerLogin);
      assertNoDeletion();
    },
  );

  it("hands off confirmed fork retention when the next maintainer cannot see ruleset bypass actors", () => {
    const { f, fork, assertNoDeletion } = forkFixture({ delete_branch_on_merge: true });
    f.bindWorkflow();
    const { operator } = f.state();
    const successor = {
      operator: "another-operator",
      retentionRulesetPolicies: [{ ...enforced, bypass_actors: undefined }],
    };
    configureMerge(f, { ...successor, retentionProtected: true });
    expect(expectExit(f.retain(), 1).output).toContain(
      "ruleset enforcement or bypass authority uncertain",
    );
    expect(f.git(["for-each-ref", "--format=%(refname)", outcomeRef])).toBe("");
    expect(f.state()).toMatchObject({ mutations: 0, posts: 0 });

    configureMerge(f, { operator, retentionRulesetPolicies: [enforced], comment: "lost" });
    expectExit(f.retain(), 1);
    const receipt = f.git(["rev-parse", outcomeRef]);
    const { retention } = f.record();
    expect(f.record()).toMatchObject({
      version: 2,
      phase: "commenting",
      landed: f.git(["--git-dir=" + f.remote, "rev-parse", "main"]),
      retention: {
        remote: {
          ref: sourceRef,
          head: f.head,
          protection: { kind: "ruleset", ruleset: enforced.id },
        },
      },
    });
    expect(f.state()).toMatchObject({ pr: { state: "MERGED" }, mutations: 1, posts: 1 });

    configureMerge(f, successor);
    const remote = "--git-dir=" + fork;
    f.git([remote, "update-ref", sourceRef, f.base, f.head]);
    expect(expectExit(f.complete(receipt), 1).output).toContain(
      "retention repository or branch changed",
    );
    expect(f.git(["rev-parse", outcomeRef])).toBe(receipt);
    assertNoDeletion(f.base);

    f.git([remote, "update-ref", sourceRef, f.head, f.base]);
    expectExit(f.complete(receipt));
    expect(f.record().phase).toBe("retained");
    expect(f.record().retention).toEqual(retention);
    expect(f.git(["-C", f.worktree, "rev-parse", "HEAD"])).toBe(f.head);
    expect(f.git(["rev-parse", "pr-123", "pr-123-prep"])).toBe(`${f.head}\n${f.head}`);
    expect(f.git(["rev-parse", bindingRef])).toBe(retention.binding.oid);
    expect(f.state()).toMatchObject({ mutations: 1, posts: 1 });
    assertNoDeletion();
  });

  it.each([
    {
      proof: "a later enforced deletion ruleset",
      policies: [bypassable, enforced],
      classicBypass: true,
    },
    {
      proof: "classic protection after a bypassable ruleset",
      policies: [bypassable],
      classicBypass: false,
    },
    {
      proof: "writer evidence omitted by the pool",
      policies: [{ ...enforced, pooledBypass: null }],
      classicBypass: true,
    },
  ])("completes ordinary fork landing with $proof", ({ policies, classicBypass }) => {
    const { f, assertNoDeletion } = forkFixture({ delete_branch_on_merge: true });
    configureMerge(f, {
      retentionProtected: true,
      retentionRulesetPolicies: policies,
      retentionBypass: classicBypass,
    });
    expectExit(f.run());
    expect(f.record()).toMatchObject({
      version: 1,
      phase: "complete",
      head: f.head,
      route: "immediate",
    });
    expect(f.state()).toMatchObject({ mutations: 1, posts: 1 });
    assertNoDeletion();
  });

  it.each(["missing", "invalid"])(
    "refuses ordinary fork landing with %s writer bypass evidence",
    (fault) => {
      const { f, assertNoDeletion } = forkFixture({ delete_branch_on_merge: true });
      configureMerge(f, {
        retentionProtected: true,
        retentionRulesetPolicies: [
          {
            id: enforced.id,
            source: enforced.source,
            bypass_actors: [],
            pooledBypass: "never",
            ...(fault === "invalid" ? { current_user_can_bypass: "unknown" } : {}),
          },
        ],
      });
      expect(expectExit(f.run(), 1).output).toContain(
        "ruleset enforcement or bypass authority uncertain",
      );
      expect(f.git(["for-each-ref", "--format=%(refname)", outcomeRef])).toBe("");
      expect(f.state()).toMatchObject({ mutations: 0, posts: 0 });
      assertNoDeletion();
    },
  );

  it.each(["default fork", "explicit same-repository"])(
    "refuses a bypassable ruleset without eligible alternative proof for %s landing",
    (route) => {
      const fork = route === "default fork" ? hostedFork() : undefined;
      const f = fork?.f ?? fixture();
      if (!fork) {
        f.bindWorkflow();
      }
      configureMerge(f, {
        retentionAutoDelete: true,
        retentionProtected: true,
        retentionRulesetPolicies: [{ ...bypassable, source: fork ? "fork/repo" : "fixture/repo" }],
        retentionBypass: Boolean(fork),
      });
      expectExit(fork ? f.run() : f.retain(), 1);
      const state = f.state();
      expect(state.calls.flat()).toContain(
        fork ? "repos/fork/repo/rulesets/42" : "repos/fixture/repo/rulesets/42",
      );
      expect(state).toMatchObject({ mutations: 0, posts: 0 });
      expect(f.git(["for-each-ref", "--format=%(refname)", outcomeRef])).toBe("");
      fork?.assertNoDeletion();
    },
  );

  it("retains actor-independent protection through GraphQL when REST policy is unsupported", () => {
    const { f, assertNoDeletion } = hostedFork();
    configureMerge(f, {
      retentionProtected: true,
      writerLoginUnavailable: true,
      restPolicy: "unsupported",
    });
    expectExit(f.retain());
    expect(f.record()).toMatchObject({
      version: 2,
      phase: "retained",
      head: f.head,
      retention: { remote: { protection: { kind: "classic" } } },
    });
    expectExit(f.retain());
    const state = f.state();
    expectGraphqlSquash(f, state.mergeBody);
    expect(state).toMatchObject({ mutations: 1, posts: 1, asyncPolls: 0, restMergePayload: null });
    expect(state.calls).not.toContainEqual(writerLogin);
    assertNoDeletion();
  });
});

describePosix("fork deletion protection with an omitted setting", () => {
  it.each(["auto", "queue"])("admits the protected fork on the default %s route", (route) => {
    const { f, assertNoDeletion } = forkFixture({
      permissions: { admin: false, maintain: false, push: route !== "queue" },
    });
    configureMerge(f, {
      retentionProtected: true,
      mode: "pending",
      pr: {
        isMergeQueueEnabled: route === "queue",
        mergeStateStatus: route === "queue" ? "BLOCKED" : "BEHIND",
      },
    });
    expectExit(f.run(route === "auto"));
    expect(f.record()).toMatchObject({ version: 1, route, head: f.head });
    const state = f.state();
    expect(state.mutations).toBe(1);
    expect(
      state.calls.some((call) => call.includes("repos/fork/repo/branches/topic/protection")),
    ).toBe(true);
    assertNoDeletion();
  });

  it("rejects bypassable protection and rules from a different repository", () => {
    const { f } = forkFixture({ permissions: { admin: false, maintain: false, push: true } });
    const args = ["retention", JSON.stringify(f.state().repo), "123", f.head];
    configureMerge(f, { retentionProtected: true, retentionBypass: true });
    expect(expectExit(f.rest(args), 65).output).toContain("enforced no-deletion branch protection");
    configureMerge(f, { retentionBypass: false, retentionRuleset: true });
    expect(expectExit(f.rest(args), 65).output).toContain("deletion ruleset authority unsupported");
  });

  it("uses a read-only writer only for explicit synchronous retention on a branch without enforced deletion protection", () => {
    const { f, assertNoDeletion } = forkFixture({
      permissions: { admin: false, maintain: false, push: false },
    });
    f.bindWorkflow();
    configureMerge(f, { retentionProtected: true, retentionBypass: true });
    expectExit(f.run(), 1);
    expect(f.git(["for-each-ref", "--format=%(refname)", outcomeRef])).toBe("");
    expect(f.state()).toMatchObject({ mutations: 0, posts: 0 });
    expectExit(f.retain());
    expect(f.record()).toMatchObject({
      version: 2,
      phase: "retained",
      retention: {
        remote: { protection: { kind: "fork-writer-no-push", writer: f.state().operator } },
      },
    });
    expect(f.state()).toMatchObject({ mutations: 1, posts: 1 });
    assertNoDeletion();
  });

  it("keeps the unprotected fork's no-push proof independent of permissioned rule reads", () => {
    const { f } = forkFixture({ permissions: { admin: false, maintain: false, push: false } });
    const result = expectExit(f.rest(["retention", JSON.stringify(f.state().repo), "123", f.head]));
    expect(JSON.parse(result.stdout).protection).toEqual({
      kind: "fork-writer-no-push",
      writer: f.state().operator,
    });
    expect(
      f
        .state()
        .calls.flat()
        .filter((arg) => arg.includes("/rules/branches/") || arg.endsWith("/protection")),
    ).toEqual([]);
  });
});

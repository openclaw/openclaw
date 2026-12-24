import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { insertRegistryWorktree } from "../agents/worktrees/registry.js";
import { loadTranscriptEvents } from "../config/sessions/session-accessor.js";
import { appendGitConfig, gitMaintenanceEnvironment } from "../infra/git-maintenance-env.js";
import * as hostMemory from "../infra/host-memory.js";
import * as loggingConfig from "../logging/config.js";
import { withPluginRuntimePluginScope } from "../plugins/runtime/gateway-request-scope.js";
import { githubPublicationReceipts } from "../state/github-publication-receipts.js";
import { holdNextReply } from "../state/github-publication.worker.test-support.js";
import { closeOpenClawAgentDatabasesAsync } from "../state/openclaw-agent-db.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import { closeStateDatabaseForTest } from "../test-utils/database-cleanup.js";
import { createPersonalPublicationFixture } from "./github-personal-publication.test-support.js";
import { publicationPullRequestResponse } from "./github-publication-git.test-support.js";
import {
  BRANCH,
  NEW_HEAD,
  OLD_HEAD,
  SESSION_ID,
  SESSION_KEY,
  publicationRequest,
  WORKSPACE_TREE,
  commandCalls,
  commandResult,
  overrideCommands as overrideSharedCommands,
  commands,
  createSystemGitHubPublicationRequesterFixture,
  createTestGitHubPublicationCoordinator as createGitHubPublicationCoordinator,
  createTestGitHubPublicationRuntime as createGitHubPublicationRuntime,
  githubPublicationTestMocks,
  installGitHubPublicationTestHarness,
  persistClaimPublicationWorkspace,
  persistPublicationTestSession,
  publicationTranscriptMessages,
  publicationWorktree,
  registryPublicationWorktree,
  root,
  seedLocalPublication,
} from "./github-publication.test-support.js";
import {
  REQUEST,
  seedActivePlacement,
} from "./worker-environments/placement-dispatch-test-fixtures.js";
import { createWorkerSessionPlacementStore } from "./worker-environments/placement-store.js";
import { seedAttachedPlacementEnvironment } from "./worker-environments/placement-test-fixtures.js";

const mocks = githubPublicationTestMocks();
const PULL_URL = "https://github.com/openclaw/openclaw/pull/125200";
const POST_PULL =
  "gh api --hostname github.com --method POST repos/openclaw/openclaw/pulls --input -";
const SHOW_HEAD = "git show -s --no-show-signature --format=%H%n%T%n%P%n%B HEAD";
const repository = {
  checkoutRoot: "/repo/worktree",
  repoRoot: "/repo",
  originUrl: "git@github.com:openclaw/openclaw.git",
  fingerprint: "fingerprint-1",
};
const openDatabase = () => openOpenClawStateDatabase({ env: { OPENCLAW_STATE_DIR: root } });
const coordinatorFor = (database: ReturnType<typeof openDatabase>) =>
  createGitHubPublicationCoordinator({
    placements: createWorkerSessionPlacementStore({ database }),
  });
const publish = (idempotencyKey: string) =>
  createGitHubPublicationCoordinator().requestForSessionV2(publicationRequest(idempotencyKey));
const commandMatches = (...args: string[]) =>
  commands.filter((argv) => args.every((arg) => argv.includes(arg)));
const commandMatchesAny = (...args: string[]) =>
  commands.filter((argv) => args.some((arg) => argv.includes(arg)));
const githubPosts = () => commandMatches("POST").filter(([program]) => program === "gh");
const pullLookup = (command: string) => command.includes("repos/openclaw/openclaw/pulls?head=");

function overrideCommands(
  reply: (
    command: string,
    argv: string[],
    input?: string,
  ) => ReturnType<typeof commandResult> | undefined,
  record = false,
) {
  overrideSharedCommands((argv, input) => {
    const result = reply(argv.join(" "), argv, input);
    if (result && record) {
      commands.push(argv);
      commandCalls.push({ argv, input });
    }
    return result;
  });
}

async function workerClaim(environmentId: string, suffix: string) {
  const database = openDatabase();
  const placements = createWorkerSessionPlacementStore({ database });
  seedAttachedPlacementEnvironment(database, {
    environmentId,
    sessionId: REQUEST.sessionId,
    ownerEpoch: 2,
  });
  const active = await seedActivePlacement(placements, { environmentId, ownerEpoch: 2 });
  const claim = await placements.claimTurn({
    sessionId: active.sessionId,
    sessionKey: active.sessionKey,
    agentId: active.agentId,
    claimId: `claim-${suffix}`,
    runId: `run-${suffix}`,
    owner: { kind: "worker", environmentId, ownerEpoch: 2 },
  });
  return { database, placements, claim };
}

async function loadSessionRuntime() {
  const { resolveCanonicalSessionEntryFromStoreKeys } = await import("./session-utils.js");
  const { resolveGatewaySessionStoreTargetInWorker } =
    await import("./session-utils-store-worker.js");
  return { resolveCanonicalSessionEntryFromStoreKeys, resolveGatewaySessionStoreTargetInWorker };
}

const publishedResult = (requestId: string) => ({
  publisher: { source: "system-configured", accountId: 42, login: "roboclaw-bot" },
  requestId,
  status: "published",
  url: PULL_URL,
  repository: "openclaw/openclaw",
  branch: BRANCH,
  headCommit: NEW_HEAD,
});

const workerTranscript = ({ agentId, sessionId, sessionKey } = REQUEST) =>
  loadTranscriptEvents({ agentId, sessionId, sessionKey });

describe("Gateway GitHub publication", () => {
  installGitHubPublicationTestHarness();
  it("rejects retired publication methods and warns once for each replacement", async () => {
    const { coordinator, action } = await createPersonalPublicationFixture();
    const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    try {
      withPluginRuntimePluginScope({ pluginId: "publication-compat-diagnostic" }, () => {
        for (let attempt = 0; attempt < 2; attempt += 1) {
          expect(() => coordinator.deferOrphanedRequests()).toThrow(
            "Use deferOrphanedRequestsAsync and await completion.",
          );
          expect(() => coordinator.read("absent")).toThrow("Use readAsync and await completion.");
          expect(() => coordinator.personalStatus(action, action, "absent", undefined)).toThrow(
            "Use personalStatusAsync and await completion.",
          );
        }
      });
      expect(warning).toHaveBeenCalledTimes(3);
      for (const method of ["deferOrphanedRequests", "read", "personalStatus"]) {
        expect(warning).toHaveBeenCalledWith(
          `Plugin publication-compat-diagnostic: ${method} is deprecated; use ${method}Async instead. This method no longer performs publication work; use its replacement. Final compatibility day: 2026-12-31. Removal ships in the first January 2027 stable release; no SDK major is required.`,
          { code: "DEP_PLUGIN_SDK", type: "DeprecationWarning" },
        );
      }
    } finally {
      warning.mockRestore();
    }
  });

  it("does not create publication state when reading an absent receipt", async () => {
    const database = openOpenClawStateDatabase();
    database.db.exec("DROP TABLE IF EXISTS github_publication_requests");
    const coordinator = coordinatorFor(database);
    expect(await coordinator.readAsync("absent")).toBeUndefined();
    expect(
      database.db
        .prepare("SELECT name FROM sqlite_master WHERE name = ?")
        .get("github_publication_requests"),
    ).toBeUndefined();
  });

  it("publishes through exact HTTPS and replays the durable terminal result", async () => {
    await persistPublicationTestSession();
    const { requester } = await createSystemGitHubPublicationRequesterFixture();
    const database = openDatabase();
    const coordinator = coordinatorFor(database);
    const request = publicationRequest("publish-1", { title: "Publish the reconciled fix" });

    const first = await coordinator.requestForSessionV2({ ...request, requester });
    expect(first).toEqual(publishedResult(expect.any(String)));
    expect(commands.some((argv) => argv.includes("https://github.com/openclaw/openclaw.git"))).toBe(
      true,
    );
    expect(commands.some((argv) => argv.some((arg) => arg.includes("roboclaw-token")))).toBe(false);
    for (const argv of commandMatchesAny("read-tree", "add", "reset")) {
      expect(argv).toContain("core.fsmonitor=false");
    }
    const push = commands.find((argv) => argv.includes("push"));
    expect(push?.[0]).toBe("git");
    expect(push).toEqual(
      expect.arrayContaining([
        "--no-follow-tags",
        "--recurse-submodules=no",
        "credential.helper=!gh auth git-credential",
        `${NEW_HEAD}:refs/heads/${BRANCH}`,
      ]),
    );
    expect(push).not.toContain(`HEAD:refs/heads/${BRANCH}`);
    const post = commandCalls.find(({ argv }) => argv.includes("POST"));
    expect(post?.argv).toEqual(POST_PULL.split(" "));
    expect(JSON.parse(post?.input ?? "null")).toEqual({
      title: "Publish the reconciled fix",
      body: `Published from an OpenClaw session.\n\n## Worked on by\n\n- @alice\n\n<!-- openclaw-publication:${first.requestId} -->`,
      head: `openclaw:${BRANCH}`,
      base: "main",
      draft: false,
    });
    for (const [, options] of mocks.runCommand.mock.calls) {
      expect(options?.preparedEnv ?? options?.env).toMatchObject(
        appendGitConfig(gitMaintenanceEnvironment(), [["core.hooksPath", os.devNull]]),
      );
    }
    const persisted = database.db
      .prepare("SELECT * FROM github_publication_requests WHERE session_id = ?")
      .get(SESSION_ID);
    expect(JSON.stringify(persisted)).not.toMatch(/GH_CONFIG_DIR|token/);

    const commandCount = commands.length;
    await closeStateDatabaseForTest();
    const reopened = openDatabase();
    const afterRestart = coordinatorFor(reopened);
    const resumed = await createSystemGitHubPublicationRequesterFixture();
    await expect(
      afterRestart.requestForSessionV2({ ...request, requester: resumed.requester }),
    ).resolves.toEqual(first);
    expect(commands).toHaveLength(commandCount);
  });

  it.each(["own head", "fork head"] as const)(
    "reuses the open pull request for the %s branch",
    async (scenario) => {
      const fork = scenario === "fork head";
      const resultUrl = "https://github.com/openclaw/openclaw/pull/125201";
      if (fork) {
        mocks.resolveRepository.mockResolvedValue({
          ...repository,
          originUrl: "git@github.com:roboclaw-bot/openclaw.git",
        });
      }
      overrideCommands((command) => {
        if (
          fork &&
          command.startsWith("gh api --hostname github.com repos/roboclaw-bot/openclaw --jq")
        ) {
          return commandResult(
            '{"fork":true,"default_branch":"main","parent":{"name":"openclaw","default_branch":"main","owner":{"login":"openclaw"}}}\n',
          );
        }
        if (command.includes("repos/openclaw/openclaw/pulls?head=")) {
          return commandResult(JSON.stringify([{ html_url: resultUrl, state: "open" }]));
        }
        return undefined;
      }, true);
      const result = await publish(scenario);
      expect(result).toMatchObject({
        status: "published",
        repository: "openclaw/openclaw",
        url: resultUrl,
      });
      expect(commandMatchesAny("POST")).toEqual([]);
      const owner = fork ? "roboclaw-bot" : "openclaw";
      expect(
        commands.some((argv) =>
          argv.some(
            (arg) =>
              arg.includes(`head=${owner}%3Aopenclaw%2Fpublication`) && arg.includes("state=open"),
          ),
        ),
      ).toBe(true);
    },
  );

  it("rejects an effective clean filter before snapshotting workspace content", async () => {
    overrideCommands((_command, argv) => {
      if (argv.includes("ls-files") && !argv.includes("--unmerged")) {
        return commandResult(`${"f".repeat(40)}\n`);
      }
      if (argv.includes("cat-file") && argv.includes("blob")) {
        return commandResult("*.bin filter=lfs\n");
      }
      return undefined;
    });
    await expect(publish("active-clean-filter")).resolves.toMatchObject({
      status: "failed",
      nextAction: expect.stringContaining("unsupported Git clean filter"),
    });
    expect(commands.some((argv) => argv.includes("commit-tree"))).toBe(false);
  });

  it("rejects a redirected checkout before mutating the worktree", async () => {
    mocks.resolveRepository.mockResolvedValue({
      ...repository,
      checkoutRoot: "/tmp/other-checkout",
    });
    expect(await publish("redirected-checkout")).toMatchObject({
      status: "failed",
      code: "workspace_changed",
    });
    expect(commandMatches("commit-tree")).toHaveLength(0);
    expect(commandMatches("push")).toHaveLength(0);
  });

  it("records one bounded, redacted Git push failure line without custom logging configuration", async () => {
    const database = openDatabase();
    const coordinator = coordinatorFor(database);
    seedLocalPublication(database, {
      requestId: "publication-fetch-redaction",
      status: "publishing",
    });
    const logging = vi.spyOn(loggingConfig, "readLoggingConfig").mockReturnValue(undefined);
    const token = `ghp_${"x".repeat(36)}`;
    const diagnostic = [
      "\u001b[31mfatal: Authentication failed\u001b[0m",
      "https://example.test/repo?unknown=fixture-query#fixture-fragment",
      "https://user:fi'xture@example.test/repo",
      `https://example.test/${"x".repeat(4_096)}?unknown=fixture-long-query#fixture-long-fragment`,
      "Authorization: Bearer fixture-bearer",
      `GH_TOKEN=${token}`,
      "password=fixture-secret",
      "é".repeat(2_048),
    ].join("\n");
    overrideCommands((_command, argv) =>
      argv.includes("push")
        ? {
            ...commandResult("fixture-private-stdout", 1),
            termination: "exit",
            stderr: Buffer.from(diagnostic),
          }
        : undefined,
    );
    try {
      await coordinator.resumeSessionRequests();
      const failed = await coordinator.readAsync("publication-fetch-redaction");
      expect(failed).toMatchObject({ status: "failed" });
      const message = failed && "nextAction" in failed ? (failed.nextAction ?? "") : "";
      expect(message).toContain("fatal: Authentication failed");
      expect(message).not.toMatch(
        /fixture-(?:password|query|fragment|long-query|long-fragment|bearer|secret|private-stdout)|example\.test/u,
      );
      expect(message).not.toContain(token);
      expect(message).not.toContain("\u001b");
      expect(message).not.toContain("\n");
      expect(Buffer.byteLength(message)).toBeLessThanOrEqual(1_024);
      expect(githubPosts()).toEqual([]);
    } finally {
      logging.mockRestore();
    }
  });

  it("keeps a current receipt retryable while its checkout is unavailable", async () => {
    const database = openDatabase();
    const coordinator = coordinatorFor(database);
    seedLocalPublication(database, {
      requestId: "missing-current-checkout",
      status: "publishing",
      headCommit: null,
      createdAtMs: Date.now(),
    });
    const checkout = path.join(root, "synthetic-worktree");
    await fs.rmdir(checkout);

    await expect(coordinator.resumeSessionRequests()).rejects.toThrow("checkout is unavailable");
    expect(await coordinator.readAsync("missing-current-checkout")).toMatchObject({
      status: "publishing",
    });
    expect(commandMatchesAny("commit-tree", "update-ref", "push", "POST")).toEqual([]);

    await fs.mkdir(checkout);
    await coordinator.resumeSessionRequests();
    expect(await coordinator.readAsync("missing-current-checkout")).toMatchObject({
      status: "published",
    });
  });

  it.each([true, false])(
    "settles a stale receipt for a replaced worktree (checkout=%s)",
    async (checkoutExists) => {
      const database = openDatabase();
      const coordinator = coordinatorFor(database);
      seedLocalPublication(database, { requestId: "stale-worktree", status: "publishing" });
      database.db
        .prepare("UPDATE github_publication_requests SET worktree_id = ? WHERE request_id = ?")
        .run("worktree-2", "stale-worktree");
      await insertRegistryWorktree(process.env, {
        ...registryPublicationWorktree({
          ...publicationWorktree(),
          id: "worktree-2",
          path: "/repo/other-worktree",
        }),
        name: "other",
      });
      if (!checkoutExists) {
        await fs.rmdir(path.join(root, "synthetic-other-worktree"));
      }

      await coordinator.resumeSessionRequests();

      expect(await coordinator.readAsync("stale-worktree")).toMatchObject({ status: "failed" });
      expect(commandMatchesAny("commit-tree", "update-ref", "push", "POST")).toEqual([]);
    },
  );

  it.for(["settled", "pending"] as const)(
    "singleflights concurrent coordinators with %s duplicate admission before any Git or GitHub mutation",
    async (admission, { signal }) => {
      const repositoryEntered = createDeferred();
      const { promise: repositoryReady, resolve: releaseRepository } = createDeferred();
      mocks.resolveRepository.mockImplementationOnce(async () => {
        repositoryEntered.resolve();
        await repositoryReady;
        return { ...repository };
      });
      const database = openDatabase();
      const placements = createWorkerSessionPlacementStore({ database });
      const first = createGitHubPublicationCoordinator({ placements });
      const second = createGitHubPublicationCoordinator({ placements });
      const request = publicationRequest("publication-concurrent", { title: "Publish once" });

      const requests = [first.requestForSessionV2(request)];
      let duplicateReply: ReturnType<typeof holdNextReply> | undefined;
      let stopObserving: (() => void) | undefined;
      try {
        await withinTest(Promise.race([repositoryEntered.promise, ...requests]), signal);
        const duplicateSettled = createDeferred();
        let duplicateOperation: string | undefined;
        stopObserving = githubPublicationReceipts.subscribeFacts((change) => {
          if (change.kind === "pending") {
            duplicateOperation = change.operationId;
          } else if (change.kind === "settled" && change.operationId === duplicateOperation) {
            duplicateSettled.resolve();
          }
        });
        duplicateReply = holdNextReply("githubPublications.insert");
        requests.push(second.requestForSessionV2(request));
        await withinTest(Promise.race([duplicateReply.ready, ...requests]), signal);
        expect(mocks.resolveRepository).toHaveBeenCalledOnce();
        if (admission === "settled") {
          duplicateReply.release();
          await withinTest(duplicateSettled.promise, signal);
        }
        releaseRepository();
        duplicateReply.release();
        await expect(Promise.all(requests)).resolves.toEqual([
          expect.objectContaining({ status: "published" }),
          expect.objectContaining({ status: "published" }),
        ]);
      } finally {
        releaseRepository();
        duplicateReply?.release();
        await Promise.allSettled(requests);
        stopObserving?.();
      }

      expect(mocks.resolveRepository).toHaveBeenCalledOnce();
      expect(commandMatches("commit-tree")).toHaveLength(1);
      expect(commandMatches("push")).toHaveLength(1);
      expect(githubPosts()).toHaveLength(1);
    },
  );

  it.each([
    { phase: "commit", remoteInitiallyPublished: false, pullRequestExists: false },
    { phase: "empty marker", remoteInitiallyPublished: false, pullRequestExists: false },
    { phase: "pull request", remoteInitiallyPublished: true, pullRequestExists: true },
  ])(
    "validates prepared credit when resuming after $phase",
    async ({ phase, remoteInitiallyPublished, pullRequestExists }) => {
      const database = openDatabase();
      const requestId = `publication-after-${phase.replaceAll(" ", "-")}`;
      seedLocalPublication(database, { requestId, status: "publishing" });
      await closeStateDatabaseForTest();

      let remotePublished = remoteInitiallyPublished;
      const message =
        "Resume the publication\n\nCo-authored-by: alice <7+alice@users.noreply.github.com>\n" +
        (phase === "empty marker"
          ? "Signed-off-by: roboclaw-bot <42+roboclaw-bot@users.noreply.github.com>\n"
          : "") +
        `OpenClaw-Publication: ${requestId}\n`;
      overrideCommands((command, argv) => {
        if (command === "git rev-parse --verify HEAD^{commit}") {
          return commandResult(`${NEW_HEAD}\n`);
        }
        if (command === `git rev-parse ${OLD_HEAD}^{tree}`) {
          return commandResult(WORKSPACE_TREE);
        }
        if (command === SHOW_HEAD) {
          return commandResult(`${NEW_HEAD}\n${WORKSPACE_TREE}\n${OLD_HEAD}\n${message}`);
        }
        if (argv.includes("log") && argv.includes("--format=%B")) {
          return commandResult(message);
        }
        if (argv.includes("cat-file") && argv.includes("commit")) {
          return commandResult(`tree ${WORKSPACE_TREE}\nparent ${OLD_HEAD}\n\n${message}`);
        }
        if (argv.includes(`${NEW_HEAD}^{tree}`)) {
          return commandResult(`${WORKSPACE_TREE}\n`);
        }
        if (argv.includes(`repos/openclaw/openclaw/git/commits/${NEW_HEAD}`)) {
          if (!remotePublished) {
            return commandResult("", 1);
          }
          return commandResult(
            JSON.stringify({
              sha: NEW_HEAD,
              tree: { sha: WORKSPACE_TREE },
              parents: [{ sha: OLD_HEAD }],
              message,
            }),
          );
        }

        if (
          command.startsWith(
            "git -c credential.helper= -c credential.helper=!gh auth git-credential ls-remote",
          )
        ) {
          return commandResult(remotePublished ? `${NEW_HEAD}\trefs/heads/${BRANCH}\n` : "");
        }
        if (argv.includes("push")) {
          remotePublished = true;
          return commandResult();
        }
        if (pullLookup(command)) {
          return commandResult(
            pullRequestExists
              ? JSON.stringify([
                  publicationPullRequestResponse({
                    url: PULL_URL,
                    state: "open",
                    userId: 42,
                    headRef: BRANCH,
                    headSha: NEW_HEAD,
                    baseRef: "main",
                    body: "",
                  }),
                ])
              : "[]\n",
          );
        }
        return undefined;
      }, true);
      const reopened = openDatabase();
      const resumed = coordinatorFor(reopened);

      await resumed.resumeSessionRequests();

      expect(await resumed.readAsync(requestId)).toEqual(publishedResult(requestId));
      expect(commandMatches("commit-tree")).toHaveLength(0);
      expect(commandMatches("--force")).toHaveLength(0);
      expect(commandMatches("push")).toHaveLength(remoteInitiallyPublished ? 0 : 1);
      expect(githubPosts()).toHaveLength(pullRequestExists ? 0 : 1);
      const commandCount = commands.length;
      await resumed.resumeSessionRequests();
      expect(commands).toHaveLength(commandCount);
    },
  );

  it("reports an in-run publication notice into the requesting run", async () => {
    using _ = vi.spyOn(hostMemory, "isMemoryPressureHigh").mockReturnValue(false);
    await persistPublicationTestSession();
    const runtime = createGitHubPublicationRuntime({
      placements: createWorkerSessionPlacementStore({ database: openDatabase() }),
      loadSessionRuntime,
      warn: (message) => {
        throw new Error(message);
      },
    });

    const result = await runtime.coordinator.requestForSessionV2(
      publicationRequest("publish-during-run", { expectedRunId: "run-publishing" }),
    );
    expect(result.status).toBe("published");
    await runtime.reconcilePublications();

    const events = await loadTranscriptEvents({
      agentId: "main",
      sessionId: SESSION_ID,
      sessionKey: SESSION_KEY,
    });
    expect(publicationTranscriptMessages(events, result.requestId)).toEqual([
      expect.objectContaining({
        message: expect.objectContaining({
          __openclaw: expect.objectContaining({ runId: "run-publishing" }),
        }),
      }),
    ]);
    expect(await runtime.coordinator.listUnreportedResultsAsync()).toEqual([]);
  });

  it("projects an accepted worker publication exactly once across transcript-report restart", async () => {
    using _ = vi.spyOn(hostMemory, "isMemoryPressureHigh").mockReturnValue(false);
    const { placements, claim } = await workerClaim(
      "environment-publication",
      "publication-integration",
    );
    await persistClaimPublicationWorkspace();
    const warnings: string[] = [];
    const runtime = createGitHubPublicationRuntime({
      placements,
      loadSessionRuntime,
      warn: (message) => warnings.push(message),
    });
    const requested = await runtime.coordinator.requestForClaimV2({
      claim,
      sessionKey: REQUEST.sessionKey,
      agentId: REQUEST.agentId,
      idempotencyKey: "accepted-workspace-publication",
      title: "Publish the accepted workspace",
    });
    await placements.markWorkspaceResultPending(claim);
    await runtime.prepareAcceptedWorkspacePublication(claim);
    await placements.acceptWorkspaceResult(claim);
    const publicationCallsBeforeHandoff = commandCalls.length;
    await runtime.publishAcceptedWorkspace(claim);
    expect(commandCalls).toHaveLength(publicationCallsBeforeHandoff);
    expect(await runtime.coordinator.readAsync(requested.requestId)).toMatchObject({
      status: "requested",
    });
    await runtime.reconcilePublications();
    expect(commandCalls).toHaveLength(publicationCallsBeforeHandoff);
    await placements.completeWorkspaceResultAndReleaseTurn(claim);
    vi.spyOn(runtime.coordinator, "resumeSessionRequests").mockRejectedValueOnce(
      new Error("transient publication failure"),
    );
    await runtime.reconcilePublications();
    expect(await runtime.coordinator.readAsync(requested.requestId)).toMatchObject({
      status: "requested",
    });
    expect(warnings).toEqual([expect.stringContaining("GitHub publication recovery deferred")]);
    warnings.length = 0;
    vi.spyOn(runtime.coordinator, "markReportedAsync").mockImplementationOnce(() => {
      throw new Error("Gateway stopped after transcript append");
    });

    await runtime.reconcilePublications();
    expect(warnings).toEqual([
      expect.stringContaining("GitHub publication result reporting deferred"),
    ]);
    expect(await runtime.coordinator.readAsync(requested.requestId)).toMatchObject({
      status: "published",
    });
    expect(await runtime.coordinator.listUnreportedResultsAsync()).toHaveLength(1);
    let events = await workerTranscript();
    expect(publicationTranscriptMessages(events, requested.requestId)).toHaveLength(1);

    await closeOpenClawAgentDatabasesAsync();
    await closeOpenClawStateDatabaseAsync();
    closeOpenClawStateDatabaseForTest();
    const reopened = openDatabase();
    const restarted = createGitHubPublicationRuntime({
      placements: createWorkerSessionPlacementStore({ database: reopened }),
      loadSessionRuntime,
      warn: (message) => warnings.push(message),
    });
    await restarted.reconcilePublications();
    await restarted.reconcilePublications();

    events = await workerTranscript();
    expect(publicationTranscriptMessages(events, requested.requestId)).toHaveLength(1);
    expect(await restarted.coordinator.listUnreportedResultsAsync()).toEqual([]);
    expect(warnings).toHaveLength(1);
  });
});

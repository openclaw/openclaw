import { afterEach, expect, it, vi } from "vitest";
import { createDeferredCore } from "../shared/deferred.js";
import { preparePersonalGitHubSessionReceiptDeletion } from "../state/github-personal-publication-lifecycle.js";
import { encodeGitHubPublicationRequester } from "../state/github-publication-requester.js";
import {
  openOpenClawStateDatabase,
  runOpenClawStateWriteTransaction,
} from "../state/openclaw-state-db.js";
import { getSessionRepositoryWorkspaceStore } from "../state/session-repository-workspaces.js";
import {
  createPersonalPublicationFixture,
  personalPublicationAccount,
  expectPersonalPublicationReplay,
} from "./github-personal-publication.test-support.js";
import { GitHubPublicationRecoveryPendingError } from "./github-publication-failure.js";
import { claimRepositoryGitHubPublicationAsync } from "./github-publication-store-async.js";
import {
  claimRepositoryGitHubPublicationFixture,
  insertRepositoryGitHubPublicationFixture,
} from "./github-publication-store.test-support.js";
import {
  NEW_HEAD,
  SESSION_ID,
  SESSION_KEY,
  createTestGitHubPublicationCoordinator,
  githubPublicationTestMocks,
  installGitHubPublicationTestHarness,
} from "./github-publication.test-support.js";
import { listRepositoryGitHubPublicationsInDatabase } from "./github-repository-publication-read.worker.js";
import {
  readRepositoryGitHubPublicationInDatabase,
  reopenRepositoryGitHubPublicationInDatabase,
} from "./github-repository-publication-store.worker.js";
import { captureCheckpoint } from "./github-repository-publication-workspace.js";
import {
  createRepositoryPublicationFixture,
  observeRepositoryCommands,
  repositoryPublicationTestUrl as url,
} from "./github-repository-publication.test-support.js";
import {
  repositoryReceipt,
  sharedRepositoryWorkspace,
} from "./github-shared-publication.test-support.js";
import {
  REQUEST,
  seedActivePlacement,
} from "./worker-environments/placement-dispatch-test-fixtures.js";
import { seedAttachedPlacementEnvironment } from "./worker-environments/placement-test-fixtures.js";
import { bindRepositoryDiskForTest } from "./worker-environments/repository-disk-authority.test-support.js";
import { createWorkerEnvironmentStore } from "./worker-environments/store.js";

const readReceipt = (requestId: string) =>
  readRepositoryGitHubPublicationInDatabase(openOpenClawStateDatabase().db, requestId);
const listReceipts = (
  filter: Parameters<typeof listRepositoryGitHubPublicationsInDatabase>[1] = {},
) => listRepositoryGitHubPublicationsInDatabase(openOpenClawStateDatabase().db, filter);

const mocks = githubPublicationTestMocks();
const checkpoint = vi.hoisted(() => vi.fn());
// mock-isolation: Synthetic checkpoints isolate publication from real repository and session state.
vi.mock("./worker-environments/session-repository-checkpoints.js", () => ({
  withSessionRepositoryPublicationCheckpoint: (...args: unknown[]) => checkpoint(...args),
}));
const repositoryFixture = createRepositoryPublicationFixture.bind(undefined, checkpoint);

function assertPublicationAuthority(current: boolean) {
  if (!current) {
    throw new Error("Publication authority closed");
  }
}

async function sourceFixture(source: "shared" | "personal", initialCheckpoint = true) {
  const f = await repositoryFixture(undefined, undefined, {}, initialCheckpoint);
  const person = source === "personal" ? await createPersonalPublicationFixture() : undefined;
  if (person) {
    f.runtime.accountId = personalPublicationAccount.accountId;
  }
  const coordinator = person?.coordinator ?? f.coordinator;
  return {
    f,
    person,
    coordinator,
    publish: (key: string, options: Parameters<typeof f.publish>[1] = {}) =>
      person
        ? coordinator.requestPersonalForSessionV2(
            {
              sessionKey: SESSION_KEY,
              idempotencyKey: key,
              selection: {
                source: "personal",
                generation: person.generation,
                account: personalPublicationAccount,
              },
            },
            person.action,
          )
        : f.publish(key, options),
  };
}

async function claimWorker(
  f: Awaited<ReturnType<typeof repositoryFixture>>,
  environmentId: string,
  executionMode: "worker-turn" | "remote-exec" = "worker-turn",
) {
  const owner = { environmentId, ownerEpoch: 7 };
  seedAttachedPlacementEnvironment(openOpenClawStateDatabase(), {
    ...owner,
    sessionId: REQUEST.sessionId,
  });
  await seedActivePlacement(f.placements, { ...owner, executionMode });
  const input: Parameters<typeof f.placements.claimTurn>[0] = {
    sessionId: REQUEST.sessionId,
    sessionKey: REQUEST.sessionKey,
    agentId: REQUEST.agentId,
    claimId: environmentId + "-claim",
    runId: environmentId + "-run",
    owner: { kind: executionMode === "remote-exec" ? "local" : "worker", ...owner },
  };
  return { input, claim: await f.placements.claimTurn(input) };
}

function expectUnreported(
  coordinator: ReturnType<typeof createTestGitHubPublicationCoordinator>,
  requestId: string,
) {
  return expect(coordinator.listUnreportedResultsAsync()).resolves.toMatchObject([
    { result: { requestId, status: "failed", code: "unavailable" } },
  ]);
}

function claimReceipt(
  row: Parameters<typeof claimRepositoryGitHubPublicationAsync>[0],
  executionId: string,
) {
  return claimRepositoryGitHubPublicationAsync(row, executionId, {
    assertCustody: () => {},
    assertAction: () => {},
    prepareSource: async () => {
      throw new Error("Unexpected source acquisition");
    },
  });
}

installGitHubPublicationTestHarness();
afterEach(() => vi.unstubAllGlobals());

it("preserves a pinned publication but refuses new publication from a disk repository mirror", async () => {
  const f = await repositoryFixture();
  const published = await f.publish("before-disk-binding");
  const row = readReceipt(published.requestId)!;
  expect(row.checkpoint_ref).toBe(f.first.ref);
  await bindRepositoryDiskForTest(f.workspace, SESSION_ID);
  const selected = await captureCheckpoint(
    row,
    () => {},
    async (facts) => facts,
    {
      assertCustody() {},
      assertAction() {},
      prepareSource: async () => {
        throw new Error("Unexpected source acquisition");
      },
    },
  );
  expect(selected).toMatchObject({
    checkpoint_ref: f.first.ref,
    workspace_tree: f.first.workspaceTree,
  });
  const effects = [...f.runtime.effects];
  await expect(f.publish("after-disk-binding")).rejects.toThrow("requires a fresh snapshot");
  expect(f.runtime.effects).toEqual(effects);
});

it.each(["shared", "personal"] as const)(
  "retains the accepted %s PR response after publication authority closes",
  async (source) => {
    const { f, person, coordinator, publish } = await sourceFixture(source);
    let current = true;
    observeRepositoryCommands((args) => {
      if (args.includes("repos/owner/repository/pulls") && args.includes("POST")) {
        current = false;
        if (person) {
          person.runtime.live = false;
        }
      }
    });
    const request = () =>
      publish("accepted-before-close", {
        assertCurrent: () => assertPublicationAuthority(current),
      });
    const published = await request();
    expect(published).toMatchObject({ status: "published", url });
    expect(readReceipt(published.requestId)).toMatchObject({
      status: "published",
      pull_request_url: url,
      head_commit: f.runtime.head,
    });
    const commandCount = mocks.runCommand.mock.calls.length;
    await coordinator.resumeSessionRequests();
    current = true;
    if (person) {
      person.runtime.live = true;
    }
    expect(await request()).toEqual(published);
    expect(mocks.runCommand.mock.calls).toHaveLength(commandCount);
    expect(f.runtime.effects).toEqual(["push", "pull_request"]);
  },
);

it("replays only the original personal selection and content without new repository publication work", async () => {
  const f = await repositoryFixture();
  const person = await createPersonalPublicationFixture();
  f.runtime.accountId = personalPublicationAccount.accountId;
  await expectPersonalPublicationReplay(person, (requestId) => ({
    receipt: readReceipt(requestId),
    commandCount: mocks.runCommand.mock.calls.length,
    effects: [...f.runtime.effects],
  }));
});

it("keeps an agent-prepared repository PR pending until its person confirms", async () => {
  const { f, person, coordinator, publish } = await sourceFixture("personal");
  person!.action.requireConfirmation = true;
  const prepared = await publish("prepared-for-button");
  expect(prepared.status).toBe("needs_confirmation");
  expect(f.runtime.effects).toEqual([]);
  await coordinator.resumeSessionRequests();
  expect(f.runtime.effects).toEqual([]);
  const source = await coordinator.preparePersonalStatus(prepared.requestId);
  using _ = { [Symbol.dispose]: () => source?.release() };
  const pending = await coordinator.personalStatusAsync(
    person!.action,
    person!.action,
    prepared.requestId,
    source,
  );
  const result = await coordinator.confirmPersonalV2(
    {
      sessionKey: SESSION_KEY,
      requestId: prepared.requestId,
      requestDigest: pending.confirmation!.requestDigest,
      generation: person!.generation,
      account: personalPublicationAccount,
    },
    person!.action,
  );
  expect(result.status).toBe("published");
  expect(f.runtime.effects).toEqual(["push", "pull_request"]);
});

it.each(["shared", "personal"] as const)(
  "records unavailable %s publication without losing its accepted recovery checkpoint",
  async (source) => {
    const { f, person: personal, coordinator, publish } = await sourceFixture(source);
    const retained = await getSessionRepositoryWorkspaceStore().get(f.workspace.workspaceId);
    checkpoint.mockImplementation(async (_request, use) => await use({}));
    const request = () => publish("no-publication-snapshot");
    const result = await request();
    expect(result).toMatchObject({
      status: "failed",
      code: "unavailable",
      nextAction: expect.stringContaining("Git clean filters"),
    });
    expect(readReceipt(result.requestId)).toMatchObject({
      status: "failed",
      error_code: "unavailable",
      checkpoint_ref: null,
      last_effect: null,
      owner_profile_id: personal?.owner ?? null,
    });
    expect(await getSessionRepositoryWorkspaceStore().get(f.workspace.workspaceId)).toEqual(
      retained,
    );
    expect(await request()).toEqual(result);
    await coordinator.resumeSessionRequests();
    expect(checkpoint).toHaveBeenCalledOnce();
    await expectUnreported(coordinator, result.requestId);
    expect(f.runtime.effects).toEqual([]);
  },
);

it("cannot record publication unavailability after its accepted checkpoint changes", async () => {
  const f = await repositoryFixture();
  checkpoint.mockImplementationOnce(async (_request, use) => {
    await f.capture("new accepted edit\n", "replacement-checkpoint");
    return await use({});
  });
  await expect(f.publish("changed-unavailable")).rejects.toThrow("checkpoint changed");
  expect(listReceipts()).toMatchObject([
    { status: "requested", error_code: null, last_effect: null },
  ]);
  expect(f.runtime.effects).toEqual([]);
});

it.each(["topic", "refs/tags/release", { kind: "commit" }] as const)(
  "publishes unchanged pinned %s ahead of the base branch",
  async (ref) => {
    const f = await repositoryFixture(
      ref,
      undefined,
      { "base.txt": "base\n" },
      true,
      (base, tree, git) => {
        git(["read-tree", tree]);
        const blob = git(["hash-object", "-w", "--stdin"], "source change\n");
        git(["update-index", "--add", "--cacheinfo", `100644,${blob},topic.txt`]);
        return git(["commit-tree", git(["write-tree"]), "-p", base], "topic source\n");
      },
    );
    await f.capture(null, "unchanged-pinned-source");
    f.remoteGit(["update-ref", "refs/heads/main", `${f.baseCommit}^`]);
    const result = await f.publish("related-ref");
    expect(result.status).toBe("published");
    expect(f.runtime.pr?.baseRef).toBe("main");
    expect(readReceipt(result.requestId)?.workspace_tree).toBe(f.baseTree);
    expect(f.remoteGit(["rev-parse", `${f.runtime.head}^`])).toBe(f.baseCommit);
  },
);

it("rejects a missing common ancestor before changing references", async () => {
  const f = await repositoryFixture();
  const unrelated = f.git(["commit-tree", f.git(["mktree"], "")], "unrelated\n");
  f.git(["push", "-q", "-f", f.remote, `${unrelated}:refs/heads/main`]);
  expect(await f.publish("unrelated-ref")).toMatchObject({
    status: "failed",
    code: "workspace_changed",
  });
  expect(f.runtime.head).toBeNull();
  expect(f.runtime.effects).toEqual([]);
});

it("continues an unchanged published tree and publishes a complete revert to the PR base", async () => {
  const f = await repositoryFixture();
  expect((await f.publish("before-revert")).status).toBe("published");
  const previousHead = f.runtime.head;
  expect(await f.publish("unchanged-prior-head")).toMatchObject({ status: "published", url });
  expect(f.runtime.head).toBe(previousHead);
  expect(f.runtime.effects).toEqual(["push", "pull_request"]);
  await f.capture(null, "complete-revert");
  const reverted = await f.publish("complete-revert");
  expect(reverted).toMatchObject({ status: "published", url });
  expect(readReceipt(reverted.requestId)).toMatchObject({
    workspace_tree: f.baseTree,
    previous_head_commit: previousHead,
    source_head_commit: f.baseCommit,
  });
  expect(f.remoteGit(["rev-parse", `${f.runtime.head}^`])).toBe(previousHead);
  expect(f.runtime.effects).toEqual(["push", "pull_request", "push"]);
  const foreign = f.git(["commit-tree", f.baseTree, "-p", f.baseCommit], "foreign\n");
  f.runtime.head = foreign;
  await f.capture("after foreign push\n", "after-foreign");
  const commandsBefore = mocks.runCommand.mock.calls.length;
  const refused = await f.publish("foreign-head-after-revert");
  expect(refused).toMatchObject({ status: "failed", code: "push_rejected" });
  expect(refused.status === "failed" && refused.nextAction).not.toContain("\n");
  expect(f.runtime.head).toBe(foreign);
  expect(
    mocks.runCommand.mock.calls.slice(commandsBefore).some(([args]) => args.includes("POST")),
  ).toBe(false);
});

it("keeps upstream content an earlier publisher merged into the session branch", async () => {
  const f = await repositoryFixture();
  const first = await f.publish("before-integration");
  expect(first.status).toBe("published");
  const accepted = f.runtime.head!;
  f.git(["fetch", "-q", f.remote, accepted]);
  const upstream = f.git(["hash-object", "-w", "--stdin"], "upstream change\n");
  f.git(["read-tree", f.git(["rev-parse", `${accepted}^{tree}`])]);
  f.git(["update-index", "--add", "--cacheinfo", `100644,${upstream},upstream.txt`]);
  const integrated = f.git(
    ["commit-tree", f.git(["write-tree"]), "-p", accepted, "-p", f.baseCommit],
    "integrated\n",
  );
  f.runtime.head = integrated;
  openOpenClawStateDatabase()
    .db.prepare(
      "UPDATE github_repository_publication_requests SET pushed_head_commit = ?, head_commit = ? WHERE request_id = ?",
    )
    .run(integrated, integrated, first.requestId);
  await f.capture("after integration\n", "after-integration");
  expect((await f.publish("after-integration")).status).toBe("published");
  expect(f.remoteGit(["rev-parse", `${f.runtime.head}^`])).toBe(integrated);
  expect(f.remoteGit(["show", `${f.runtime.head}:upstream.txt`])).toBe("upstream change");
  expect(f.remoteGit(["show", `${f.runtime.head}:counter.txt`])).toBe("after integration");
  await f.capture("second continuation\n", "second-continuation");
  expect((await f.publish("second-continuation")).status).toBe("published");
  expect(f.remoteGit(["show", `${f.runtime.head}:upstream.txt`])).toBe("upstream change");
  expect(f.remoteGit(["show", `${f.runtime.head}:counter.txt`])).toBe("second continuation");
});

it("completes a publication whose push landed but lost its response", async () => {
  const f = await repositoryFixture();
  f.runtime.losePushResponse = true;
  const result = await f.publish("lost-push-response");
  expect(result).toMatchObject({ status: "published", url: f.runtime.pr?.url });
  expect(f.runtime.effects).toEqual(["push", "pull_request"]);
  expect(readReceipt(result.requestId)).toMatchObject({
    head_commit: f.runtime.head,
    pushed_head_commit: f.runtime.head,
  });
});

it("starts a deleted session branch again from the base", async () => {
  const f = await repositoryFixture();
  await f.publish("before-delete");
  f.runtime.head = null;
  f.runtime.pr!.state = "closed";
  await f.capture("next accepted change\n", "after-delete");
  expect((await f.publish("after-delete")).status).toBe("published");
  expect(f.remoteGit(["rev-parse", `${f.runtime.head}^`])).toBe(f.baseCommit);
  expect(f.runtime.effects).toEqual(["push", "pull_request", "push", "pull_request"]);
});

it("extends its recorded pushed head after the earlier PR was closed before confirmation", async () => {
  const f = await repositoryFixture();
  f.runtime.closePullRequest = true;
  const failed = await f.publish("closed-before-confirmation");
  expect(failed).toMatchObject({ status: "failed", code: "github_rejected" });
  const pushedHead = f.runtime.head;
  expect(pushedHead).not.toBeNull();
  expect(readReceipt(failed.requestId)?.pushed_head_commit).toBe(pushedHead);
  f.runtime.closePullRequest = false;
  await f.capture("accepted after closed PR\n", "after-closed-pr");
  const fresh = await f.publish("fresh-after-closed-pr");
  expect(fresh.status).toBe("published");
  expect(readReceipt(fresh.requestId)?.previous_head_commit).toBe(pushedHead);
  expect(f.remoteGit(["rev-parse", `${f.runtime.head}^`])).toBe(pushedHead);
  expect(f.runtime.effects).toEqual(["push", "pull_request", "push", "pull_request"]);
});

it.each([
  { failure: "unattached disk", old: false },
  { failure: "capture tunnel", old: true },
])("settles $failure recovery once for a receipt with old=$old", async ({ failure, old }) => {
  const f = await repositoryFixture(undefined, undefined, {}, false);
  const first = await f.publish("capture-failure");
  expect(first.status).toBe("requested");
  const original = readReceipt(first.requestId)!;
  await f.capture("initialized disk contents\n", "disk-base");
  const workspace = (await getSessionRepositoryWorkspaceStore().get(f.workspace.workspaceId))!;
  const repository = await bindRepositoryDiskForTest(workspace, SESSION_ID);
  const placement = (await f.placements.getAsync(SESSION_ID))!;
  if (failure === "unattached disk") {
    const source = {
      generation: placement.generation,
      environmentId: placement.environmentId!,
      ownerEpoch: placement.activeOwnerEpoch!,
    };
    const { placement: draining } = await f.placements.beginPlacementMove({
      sessionId: SESSION_ID,
      source,
      target: { kind: "gateway" },
    });
    const reconciling = await f.placements.startReconcile({
      sessionId: SESSION_ID,
      ...source,
      expectedGeneration: draining.generation,
    });
    await f.placements.transition({
      sessionId: SESSION_ID,
      from: "reconciling",
      to: "reclaimed",
      expectedGeneration: reconciling.generation,
    });
  } else {
    seedAttachedPlacementEnvironment(openOpenClawStateDatabase(), {
      sessionId: SESSION_ID,
      environmentId: placement.environmentId!,
      ownerEpoch: placement.activeOwnerEpoch!,
      nodeDeviceId: "capture-node",
    });
  }
  const environments = await createWorkerEnvironmentStore({
    database: openOpenClawStateDatabase(),
  });
  const startTunnel = vi.fn(async () => {
    throw new Error("Synthetic capture tunnel failure");
  });
  const coordinator = createTestGitHubPublicationCoordinator({
    placements: f.placements,
    environments: {
      get: (id) => {
        const environment = environments.get(id);
        return (
          environment && {
            ...environment,
            desktopAvailable: false,
            desktopApps: [],
            tunnelStatus: "connected",
          }
        );
      },
      startTunnel,
      ensureRetainedRunning: async () => {},
    },
  });
  await expect(coordinator.resumeSessionRequests()).resolves.toBeUndefined();
  expect(readReceipt(first.requestId)).toMatchObject({
    request_id: original.request_id,
    request_digest: original.request_digest,
    requester_authority_json: original.requester_authority_json,
    workspace_id: repository.workspaceId,
    branch: original.branch,
    repository: original.repository,
    status: "failed",
    error_code: "unavailable",
    checkpoint_ref: null,
    last_effect: null,
  });
  await expectUnreported(coordinator, first.requestId);
  expect(await getSessionRepositoryWorkspaceStore().get(repository.workspaceId)).toEqual(
    repository,
  );
  expect(startTunnel).toHaveBeenCalledTimes(old ? 1 : 0);
  expect(checkpoint).not.toHaveBeenCalled();
  expect(f.runtime.effects).toEqual([]);
  await coordinator.resumeSessionRequests();
  expect(startTunnel).toHaveBeenCalledTimes(old ? 1 : 0);
});

it("keeps waiting for the first accepted checkpoint across recovery sweeps", async () => {
  const f = await repositoryFixture(undefined, undefined, {}, false);
  const first = await f.publish("waiting-for-checkpoint");
  expect(first.status).toBe("requested");
  const coordinator = createTestGitHubPublicationCoordinator({ placements: f.placements });
  for (let sweep = 0; sweep < 3; sweep += 1) {
    await coordinator.resumeSessionRequests();
  }
  expect(readReceipt(first.requestId)).toMatchObject({ status: "requested", checkpoint_ref: null });
  expect(f.runtime.effects).toEqual([]);
  await f.capture("first accepted checkpoint\n", "ready");
  await coordinator.resumeSessionRequests();
  expect(await coordinator.readAsync(first.requestId)).toMatchObject({
    status: "published",
    url,
  });
});

it.each(["archive", "reset"] as const)(
  "retires a pending receipt after %s and continues a later session's publication",
  async (kind) => {
    const stale = await repositoryFixture(undefined, undefined, {}, false);
    const first = await stale.publish("stale-before-recovery");
    expect(first.status).toBe("requested");
    const retained = await claimReceipt(readReceipt(first.requestId)!, "retained-execution");
    await stale.closeSession(kind);
    if (kind === "reset") {
      await expect(stale.publish("stale-before-recovery")).rejects.toThrow(
        "session lifecycle changed",
      );
    }
    await stale.coordinator.resumeSessionRequests();
    expect(readReceipt(first.requestId)).toMatchObject({
      status: "failed",
      error_code: "session_changed",
      execution_id: null,
    });
    await expect(retained.recordPush(stale.baseCommit)).rejects.toThrow();
    expect(stale.runtime.effects).toEqual([]);
    const valid = await repositoryFixture(
      undefined,
      { sessionId: "valid-later-session", sessionKey: "agent:main:valid-later" },
      {},
      false,
    );
    const second = await valid.publish("valid-after-stale");
    expect(second.status).toBe("requested");
    await valid.capture("valid later change\n", "valid-later");
    await valid.coordinator.resumeSessionRequests();
    expect(readReceipt(second.requestId)?.status).toBe("published");
    expect(valid.runtime.effects).toEqual(["push", "pull_request"]);
  },
);

it.each(["pending result", "reservation", "active claim", "identity mismatch"] as const)(
  "continues later publications when the first session has a %s and reports hard failures",
  async (blocker) => {
    const blocked = await repositoryFixture(undefined, REQUEST, {}, false);
    const first = await blocked.publish("blocked-first");
    expect(first.status).toBe("requested");
    await blocked.capture("blocked change\n", "blocked");
    const released = createDeferredCore();
    let held: Promise<void> | undefined;
    try {
      if (blocker === "pending result") {
        const { claim: pendingClaim } = await claimWorker(
          blocked,
          "pending-publication-worker",
          "remote-exec",
        );
        await blocked.placements.markWorkspaceResultPending(pendingClaim);
        expect(await blocked.placements.clearLocalTurnClaimsAfterRestartAsync()).toBe(1);
        expect(blocked.placements.get(REQUEST.sessionId)?.turnClaim).toBeNull();
        expect(await blocked.placements.listPendingWorkspaceResultsAsync()).toHaveLength(1);
      } else if (blocker === "active claim") {
        await claimWorker(blocked, "active-publication-worker");
      } else if (blocker === "reservation") {
        const entered = createDeferredCore();
        held = blocked.placements.withWorkspaceExclusion(REQUEST.sessionId, async () => {
          entered.resolve();
          await released.promise;
        });
        void held.catch(entered.reject);
        await entered.promise;
      } else {
        await blocked.placements.startDispatch({ ...REQUEST, agentId: "different-agent" });
      }
      const valid = await repositoryFixture(
        undefined,
        { sessionId: "valid-after-blocked", sessionKey: "agent:main:valid-after-blocked" },
        {},
        false,
      );
      const second = await valid.publish("valid-after-blocked");
      expect(second.status).toBe("requested");
      await valid.capture("valid change\n", "valid");
      expect(listReceipts({ pending: true }).map((row) => row.request_id)).toEqual([
        first.requestId,
        second.requestId,
      ]);
      const coordinator = createTestGitHubPublicationCoordinator({ placements: valid.placements });
      if (blocker === "identity mismatch") {
        await expect(coordinator.resumeSessionRequests()).rejects.toThrow(
          "placement identity changed",
        );
      } else {
        await coordinator.resumeSessionRequests();
      }
      expect(readReceipt(first.requestId)?.status).toBe("requested");
      expect(readReceipt(second.requestId)?.status).toBe("published");
      expect(blocked.runtime.effects).toEqual([]);
      expect(valid.runtime.effects).toEqual(["push", "pull_request"]);
    } finally {
      released.resolve();
      await held;
    }
  },
);

it.each([
  { executionMode: "worker-turn", publication: "available" },
  { executionMode: "remote-exec", publication: "available" },
  { executionMode: "worker-turn", publication: "unavailable" },
  { executionMode: "remote-exec", publication: "unavailable" },
] as const)(
  "settles the accepted checkpoint for an in-turn $executionMode request with publication $publication",
  async ({ executionMode, publication }) => {
    const f = await repositoryFixture(undefined, REQUEST);
    const { claim } = await claimWorker(f, "in-turn-worker", executionMode);
    const requested = await f.publish("in-turn-" + executionMode, { expectedRunId: claim.runId });
    expect(requested.status).toBe("requested");
    expect(readReceipt(requested.requestId)).toMatchObject({
      claim_id: claim.claimId,
      run_id: claim.runId,
      environment_id: "in-turn-worker",
      owner_epoch: 7,
      placement_generation: claim.placementGeneration,
      checkpoint_ref: null,
    });
    expect(f.runtime.effects).toEqual([]);
    const accepted = await f.capture("completed turn change\n", "in-turn-completed");
    if (publication === "unavailable") {
      checkpoint.mockImplementation(async (_request, use) => await use({}));
    }
    await f.placements.markWorkspaceResultPending(claim);
    await f.coordinator.prepareClaimWorkspace(claim);
    await f.placements.acceptWorkspaceResult(claim);
    await f.placements.completeWorkspaceResultAndReleaseTurn(claim);
    if (publication === "unavailable") {
      await f.coordinator.resumeSessionRequests();
      expect(readReceipt(requested.requestId)).toMatchObject({
        status: "failed",
        error_code: "unavailable",
        last_effect: null,
      });
      await expectUnreported(f.coordinator, requested.requestId);
      expect(f.runtime.effects).toEqual([]);
      return;
    }
    await f.coordinator.resumeSessionRequests();
    expect(readReceipt(requested.requestId)).toMatchObject({ status: "published" });
    expect(accepted.sha).not.toBe(f.first.sha);
    expect(f.remoteGit(["show", `${f.runtime.head}:counter.txt`])).toBe("completed turn change");
    expect(f.runtime.effects).toEqual(["push", "pull_request"]);
  },
);

it.each([null, "worker-turn", "remote-exec"] as const)(
  "rejects a stale supplied run ID with %s placement while preserving direct session requests",
  async (executionMode) => {
    const f = await repositoryFixture(undefined, REQUEST);
    if (executionMode) {
      await claimWorker(f, "run-scoped-worker", executionMode);
    }
    await expect(f.publish("stale-supplied-run", { expectedRunId: "stale-run" })).rejects.toThrow(
      "run identity changed",
    );
    expect(listReceipts()).toEqual([]);
    expect(mocks.prepareIdentity).not.toHaveBeenCalled();
    expect(f.runtime.effects).toEqual([]);
    const direct = await f.publish("stale-supplied-run");
    expect(direct.status).toBe(executionMode ? "requested" : "published");
    expect(readReceipt(direct.requestId)?.claim_id).toBeNull();
  },
);

it("does not treat a pure Gateway-local claim as a repository worker owner", async () => {
  const f = await repositoryFixture();
  const claim = await f.placements.claimTurn({
    sessionId: SESSION_ID,
    sessionKey: SESSION_KEY,
    agentId: "main",
    claimId: "gateway-local",
    runId: "gateway-local-run",
    owner: { kind: "local" },
  });
  await expect(f.publish("gateway-local", { expectedRunId: claim.runId })).rejects.toThrow(
    "session moved",
  );
  expect(mocks.prepareIdentity).not.toHaveBeenCalled();
  expect(listReceipts()).toEqual([]);
});

it.each(["mismatched environment", "replaced claim"] as const)(
  "rejects a remote-exec publication with a %s before recording an intent",
  async (mismatch) => {
    const f = await repositoryFixture(undefined, REQUEST);
    const { input, claim } = await claimWorker(f, "owned-worker", "remote-exec");
    if (mismatch === "replaced claim") {
      const prepare = mocks.prepareIdentity.getMockImplementation()!;
      mocks.prepareIdentity.mockImplementationOnce(async (...args) => {
        const identity = await prepare(...args);
        await f.placements.releaseTurn(claim);
        await f.placements.claimTurn({
          ...input,
          claimId: "replacement-claim",
          runId: "replacement-run",
        });
        return identity;
      });
    }
    await expect(
      f.coordinator.requestForClaimV2({
        claim:
          mismatch === "mismatched environment"
            ? { ...claim, owner: { ...claim.owner, environmentId: "other-worker" } }
            : claim,
        sessionKey: REQUEST.sessionKey,
        agentId: REQUEST.agentId,
        idempotencyKey: "closed-remote-owner",
      }),
    ).rejects.toThrow("session moved");
    expect(listReceipts()).toEqual([]);
    expect(f.runtime.effects).toEqual([]);
  },
);

it.each(["placement_generation", "environment_id", "owner_epoch"] as const)(
  "does not bind, process, or defer a request whose %s belongs to a different claim",
  async (column) => {
    const f = await repositoryFixture(undefined, REQUEST);
    const { claim } = await claimWorker(f, "publication-worker");
    const accepted = await f.coordinator.requestForClaimV2({
      claim,
      sessionKey: REQUEST.sessionKey,
      agentId: REQUEST.agentId,
      idempotencyKey: "different-claim",
    });
    const db = openOpenClawStateDatabase().db;
    db.prepare(
      "UPDATE github_repository_publication_requests SET " + column + " = ? WHERE request_id = ?",
    ).run(column === "environment_id" ? "different-worker" : 999, accepted.requestId);
    await f.coordinator.prepareClaimWorkspace(claim);
    expect(readReceipt(accepted.requestId)?.checkpoint_ref).toBeNull();
    await f.coordinator.resumeSessionRequests();
    await f.coordinator.deferClaimPreparationAsync(claim);
    expect(readReceipt(accepted.requestId)?.claim_id).toBe(claim.claimId);
    await expect(f.coordinator.deferOrphanedRequestsAsync()).resolves.toBeUndefined();
    expect(readReceipt(accepted.requestId)?.claim_id).toBeNull();
    expect(f.runtime.effects).toEqual([]);
  },
);

it.each(["shared", "personal"] as const)(
  "fences a retained %s execution when its session receipts are deleted",
  async (source) => {
    const { publish } = await sourceFixture(source);
    observeRepositoryCommands((args) => {
      if (args.includes("push")) {
        throw new GitHubPublicationRecoveryPendingError("Gateway stopping");
      }
    });
    await publish(`delete-${source}`).catch(() => undefined);
    const row = listReceipts({ pending: true })[0]!;
    const execution = await claimReceipt(row, "current-instance");
    const deleteReceipts = await preparePersonalGitHubSessionReceiptDeletion({
      agentId: "main",
      generations: [
        {
          sessionKey: SESSION_KEY,
          sessionId: row.session_id,
          lifecycleRevision: row.session_lifecycle_revision,
        },
      ],
    });
    await deleteReceipts();
    await expect(execution.recordPush("e".repeat(40))).rejects.toThrow();
  },
);

it("reopens a failed request after a later request published the same checkpoint", async () => {
  const workspace = await sharedRepositoryWorkspace();
  const requester_authority_json = encodeGitHubPublicationRequester({
    version: 1,
    actor: { kind: "system" },
    scopes: ["operator.write"],
    grant: null,
  });
  const failed = insertRepositoryGitHubPublicationFixture(
    repositoryReceipt(workspace, {
      requester_authority_json,
      status: "failed",
      error_code: "push_rejected",
      next_action: "Retry the publication.",
    }),
    () => {},
  );
  const later = insertRepositoryGitHubPublicationFixture(
    repositoryReceipt(workspace, {
      request_id: "later-request",
      idempotency_key: "later-key",
      requester_authority_json,
      source_index_tree: null,
      created_at_ms: failed.created_at_ms + 1,
      updated_at_ms: failed.created_at_ms + 1,
    }),
    () => {},
  );
  const execution = claimRepositoryGitHubPublicationFixture(later, "instance", {
    assertCustody() {},
    assertCurrent() {},
  });
  execution.recordPush(NEW_HEAD);
  execution.complete({
    requestId: later.request_id,
    status: "published",
    url: "https://github.com/owner/repository/pull/3",
    repository: "owner/repository",
    branch: later.branch,
    headCommit: NEW_HEAD,
  });

  const reopened = runOpenClawStateWriteTransaction((database) =>
    reopenRepositoryGitHubPublicationInDatabase(database, failed, () => {}),
  );
  expect(reopened).toMatchObject({ status: "requested", error_code: null, next_action: null });
});

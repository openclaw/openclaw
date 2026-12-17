import "../test-utils/prepare-compiled-subprocesses.js";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { observeHostDataSql } from "../../test/helpers/sqlite-statement-execution-counter.js";
import { publishSubagentRunChanges } from "../agents/subagents/registry/subagent-registry-publication.js";
import { deleteRegistryWorktree, insertRegistryWorktree } from "../agents/worktrees/registry.js";
import { setRuntimeConfigSnapshot } from "../config/config.js";
import { getRuntimeConfig } from "../config/io.js";
import {
  loadSessionEntryReadOnly,
  replaceSessionEntrySync,
  upsertSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import { memorySessionActorOwners } from "../config/sessions/session-actor-memory-owner.js";
import { readSessionActorStorageResult } from "../config/sessions/session-actor-storage-result.js";
import { bumpAgentRunIndexVersion } from "../infra/agent-run-registry-state.js";
import { onSessionLifecycleEvent } from "../sessions/session-lifecycle-events.js";
import { createDeferredCore } from "../shared/deferred.js";
import type {
  GitHubContinuationCandidatesInput,
  GitHubPublicationRow,
} from "../state/github-publication-read.types.js";
import { encodeGitHubPublicationRequester } from "../state/github-publication-requester.js";
import { closeOpenClawAgentDatabasesAsync } from "../state/openclaw-agent-db.js";
import { resolveIncognitoOpenClawAgentSqlitePath } from "../state/openclaw-agent-db.paths.js";
import * as stateReads from "../state/openclaw-state-db-readonly.js";
import {
  closeOpenClawStateDatabaseAsync,
  openOpenClawStateDatabase,
  runOpenClawStateWriteTransaction,
} from "../state/openclaw-state-db.js";
import { closeStateDatabaseForTest } from "../test-utils/database-cleanup.js";
import { admitGitHubPublicationRequester } from "./github-publication-requester.js";
import * as publicationSource from "./github-publication-source.js";
import {
  readGitHubContinuationCandidatesAsync,
  readGitHubPublicationRequestAsync,
} from "./github-publication-store-async.js";
import {
  claimGitHubPublicationExecutionFixture,
  createGitHubPublicationExecutionStoreFixture,
  claimRepositoryGitHubPublicationFixture,
  insertRepositoryGitHubPublicationFixture,
  readRepositoryGitHubPublicationFixture,
} from "./github-publication-store.test-support.js";
import { reportGitHubPublicationTranscript } from "./github-publication-transcript.js";
import {
  BRANCH,
  createSystemGitHubPublicationRequesterFixture,
  NEW_HEAD,
  OLD_HEAD,
  SESSION_KEY,
  githubPublicationTestMocks,
  installGitHubPublicationTestHarness,
  persistPublicationTestSession,
  publicationRequest,
  publicationWorktree,
  registryPublicationWorktree,
  root,
} from "./github-publication.test-support.js";
import {
  insertSharedWorktreeReceipt,
  repositoryReceipt,
  sharedPublicationCoordinator,
  sharedPublicationSession as session,
  sharedRepositoryWorkspace,
} from "./github-shared-publication.test-support.js";

installGitHubPublicationTestHarness();
afterEach(async () => {
  vi.restoreAllMocks();
  await closeOpenClawAgentDatabasesAsync();
  await closeStateDatabaseForTest();
});
const mocks = githubPublicationTestMocks();
const url = "https://github.com/owner/repository/pull/12";

function observeSql() {
  const sql = observeHostDataSql();
  return { ...sql, [Symbol.dispose]: sql.restore };
}

function observeEvents() {
  const observer = vi.fn();
  return Object.assign(observer, { [Symbol.dispose]: onSessionLifecycleEvent(observer) });
}

function insertRepositoryReceipt(
  workspace: Parameters<typeof repositoryReceipt>[0],
  overrides?: Parameters<typeof repositoryReceipt>[1],
) {
  return insertRepositoryGitHubPublicationFixture(
    repositoryReceipt(workspace, overrides),
    () => {},
  );
}

function holdObservation(onRead: (count: number) => void = () => {}) {
  const entered = createDeferredCore();
  const release = createDeferredCore();
  const execute = stateReads.executeExistingOpenClawStateRead;
  const held = vi
    .spyOn(stateReads, "executeExistingOpenClawStateRead")
    .mockImplementation(async (...args) => {
      const result = await execute(...args);
      if (args[1].type === "githubPublications.sharedObservation") {
        entered.resolve();
        onRead(held.mock.calls.length);
        await release.promise;
      }
      return result;
    });
  return { entered, release, held };
}

async function afterObservationRead<T>(read: () => Promise<T>, change: () => void) {
  const { entered, release, held } = holdObservation();
  const pending = read();
  try {
    const reachedRead = await Promise.race([
      entered.promise.then(() => true),
      pending.then(
        () => false,
        () => false,
      ),
    ]);
    if (!reachedRead) {
      throw new Error("Observation completed before the worker read was held");
    }
    change();
    release.resolve();
    return await pending;
  } finally {
    release.resolve();
    await pending.catch(() => {});
    held.mockRestore();
  }
}

function publishWorktree(row: GitHubPublicationRow) {
  const claimed = claimGitHubPublicationExecutionFixture(row.request_id, "fixture-instance");
  return createGitHubPublicationExecutionStoreFixture("fixture-instance").complete(claimed, {
    requestId: row.request_id,
    status: "published",
    repository: "owner/repository",
    url,
    branch: row.branch,
    headCommit: NEW_HEAD,
  });
}
function patchLoadedSession(sessionKey: string, patch: Record<string, unknown>) {
  const original = mocks.loadSession.getMockImplementation()!;
  mocks.loadSession.mockImplementation((key: string, options: unknown) => {
    const loaded = original(key, options);
    return key === sessionKey ? { ...loaded, entry: { ...loaded.entry, ...patch } } : loaded;
  });
}
function changeSession(patch: Record<string, unknown>) {
  replaceSessionEntrySync(
    { agentId: "main", sessionKey: SESSION_KEY },
    { ...mocks.loadSession(SESSION_KEY).entry, ...patch },
  );
  patchLoadedSession(SESSION_KEY, patch);
}
function prohibitPublicationWork() {
  for (const mock of [mocks.prepareIdentity, mocks.refreshIdentity, mocks.runCommand]) {
    mock.mockClear().mockImplementation(() => {
      throw new Error("A status read must not publish or inspect credentials");
    });
  }
}

function expectNoPublicationWork() {
  for (const mock of [mocks.prepareIdentity, mocks.refreshIdentity, mocks.runCommand]) {
    expect(mock).not.toHaveBeenCalled();
  }
}

async function expectSessionIsolation(
  coordinator: ReturnType<typeof sharedPublicationCoordinator>,
  requestId: string,
) {
  const location = { agentId: "main", sessionKey: "agent:main:dashboard:other" };
  replaceSessionEntrySync(location, { ...mocks.loadSession(SESSION_KEY).entry });
  expect(await coordinator.sharedStatus({ ...session, ...location }, requestId)).toBeUndefined();
  await expect(
    coordinator.sharedStatus({ ...session, agentId: "other" }, requestId),
  ).rejects.toThrow("GitHub publication session lifecycle changed.");
}

async function createPrivatePublicationSession(sessionKey: string) {
  const location = {
    agentId: "main",
    path: resolveIncognitoOpenClawAgentSqlitePath({
      agentId: "main",
      env: { OPENCLAW_STATE_DIR: root },
    }),
  };
  const owner = memorySessionActorOwners.get(location);
  const actor = await owner.acquire(
    { database: owner.identity, sessionKey },
    { assertCurrent() {}, assertReadable() {} },
  );
  try {
    readSessionActorStorageResult(
      await actor.storage!.mutate(
        {
          type: "session.entry.create",
          input: { entry: { ...mocks.loadSession(SESSION_KEY).entry, updatedAt: Date.now() } },
        },
        { assertCurrent() {}, authorize() {} },
      ),
    );
  } finally {
    await actor.release();
  }
  return { owner, location };
}

describe("shared continuation candidate discovery", () => {
  const requester = encodeGitHubPublicationRequester({
    version: 1,
    actor: { kind: "operator", profileId: "verified-alias" },
    scopes: [],
    grant: {
      pluginId: "retired-plugin",
      grantId: "11111111-1111-4111-8111-111111111111",
      aliasBindingIds: [],
    },
  });
  const foreignRequester = encodeGitHubPublicationRequester({
    version: 1,
    actor: { kind: "operator", profileId: "foreign-profile" },
    scopes: ["operator.admin"],
    grant: null,
  });
  const source = {
    ...session,
    sessionId: "historical-source",
    sessionKey: "agent:main:historical-source",
    lifecycleRevision: "historical-lifecycle",
  };
  const input: GitHubContinuationCandidatesInput = {
    agentId: "main",
    repository: "owner/repository",
    pullRequestUrl: url,
    publisher: {
      source: "system-configured",
      profileId: "fixture-profile",
      account: { accountId: 42, login: "fixture-bot" },
    },
    verifiedProfileIds: ["current-profile", "verified-alias"],
  };

  function insertCandidate(
    kind: "worktree" | "repository",
    requestId: string,
    requesterJson: string | null = requester,
    createdAtMs = 1_000,
  ) {
    if (kind === "repository") {
      return insertRepositoryReceipt(
        { workspaceId: "retired-workspace", branch: BRANCH },
        {
          request_id: requestId,
          idempotency_key: requestId,
          session_key: source.sessionKey,
          session_id: source.sessionId,
          session_lifecycle_revision: source.lifecycleRevision,
          requester_authority_json: requesterJson,
          created_at_ms: createdAtMs,
          status: "published",
          head_commit: NEW_HEAD,
          pull_request_url: url,
        },
      );
    }
    const row = publishWorktree(
      insertSharedWorktreeReceipt(requestId, { session: source, createdAtMs }),
    );
    runOpenClawStateWriteTransaction(({ db }) =>
      db
        .prepare(
          "UPDATE github_publication_session_lifecycles SET requester_authority_json = ? WHERE publication_kind = 'shared' AND request_id = ?",
        )
        .run(requesterJson, requestId),
    );
    return row;
  }

  it.each(["worktree", "repository"] as const)(
    "returns compact %s candidates without requiring source liveness or recovering an old grant",
    async (kind) => {
      insertCandidate(kind, "historical");
      prohibitPublicationWork();
      using observer = observeEvents();
      using sql = observeSql();
      const candidates = await readGitHubContinuationCandidatesAsync({
        ...input,
        repository: input.repository.toUpperCase(),
        pullRequestUrl: input.pullRequestUrl.toUpperCase(),
        publisher: { ...input.publisher, account: { accountId: 42, login: "FIXTURE-BOT" } },
      });
      expect(candidates).toEqual({
        candidates: [
          {
            kind,
            lifecycleRevision: source.lifecycleRevision,
            requesterProfileId: "verified-alias",
            receipt: {
              request_id: "historical",
              agent_id: source.agentId,
              session_key: source.sessionKey,
              session_id: source.sessionId,
              repository: input.repository,
              branch: BRANCH,
              base_branch: kind === "worktree" ? null : "main",
              head_commit: NEW_HEAD,
              pull_request_url: url,
              identity_source: "system-configured",
              identity_profile_id: "fixture-profile",
              identity_account_id: 42,
              identity_login: "fixture-bot",
              created_at_ms: 1_000,
              ...(kind === "worktree"
                ? { worktree_id: "worktree-1", repository_fingerprint: "fingerprint-1" }
                : { workspace_id: "retired-workspace", push_repository: input.repository }),
            },
          },
        ],
      });
      expect(observer).not.toHaveBeenCalled();
      expectNoPublicationWork();
      expect(
        sql.queries.filter((query) =>
          /\b(?:github_publication_requests|github_repository_publication_requests|github_publication_session_lifecycles)\b/.test(
            query,
          ),
        ),
      ).toEqual([]);
    },
  );

  it.each(["worktree", "repository"] as const)(
    "does not disclose candidates for a foreign or invalid %s requester",
    async (kind) => {
      const invalid = [
        foreignRequester,
        null,
        "{",
        JSON.stringify({ version: 1, actor: { kind: "operator", profileId: "verified-alias" } }),
        JSON.stringify({ version: 1, actor: { kind: "system" }, scopes: [], grant: null }),
        JSON.stringify({
          version: 1,
          actor: { kind: "operator", profileId: "verified-alias", untrusted: true },
          scopes: [],
          grant: null,
        }),
      ];
      for (const [index, json] of invalid.entries()) {
        const requestId = "unowned-" + index;
        insertCandidate(kind, requestId, json);
        expect(await readGitHubContinuationCandidatesAsync(input)).toEqual({ candidates: [] });
      }
      expect(await readGitHubContinuationCandidatesAsync(input)).toEqual({ candidates: [] });
    },
  );

  it.each(["worktree", "repository"] as const)(
    "isolates %s candidates by admitted agent, exact target, and every publisher field",
    async (kind) => {
      insertCandidate(kind, "target");
      const mismatches: GitHubContinuationCandidatesInput[] = [
        { ...input, agentId: "other" },
        { ...input, repository: "other/repository" },
        { ...input, pullRequestUrl: url + "0" },
        { ...input, publisher: { ...input.publisher, source: "agent-override" } },
        { ...input, publisher: { ...input.publisher, profileId: undefined } },
        {
          ...input,
          publisher: { ...input.publisher, account: { accountId: 43, login: "fixture-bot" } },
        },
        {
          ...input,
          publisher: { ...input.publisher, account: { accountId: 42, login: "other" } },
        },
      ];
      for (const mismatch of mismatches) {
        expect(await readGitHubContinuationCandidatesAsync(mismatch)).toEqual({ candidates: [] });
      }
      expect(
        await readGitHubContinuationCandidatesAsync({
          ...input,
          verifiedProfileIds: ["current-profile"],
        }),
      ).toEqual({ candidates: [] });
    },
  );

  it("advances across foreign rows and merges both receipt families without skipping candidates", async () => {
    for (let index = 0; index < 140; index += 1) {
      insertCandidate(
        index % 2 === 0 ? "worktree" : "repository",
        "history-" + index.toString().padStart(3, "0"),
        index < 64 ? foreignRequester : requester,
        Math.floor(index / 10),
      );
    }
    const first = await readGitHubContinuationCandidatesAsync(input);
    expect(first).toEqual({
      candidates: [],
      next: { createdAtMs: 6, requestId: "history-063" },
    });
    const second = await readGitHubContinuationCandidatesAsync({ ...input, after: first.next });
    expect(second.next).toEqual({ createdAtMs: 12, requestId: "history-127" });
    const last = await readGitHubContinuationCandidatesAsync({ ...input, after: second.next });
    expect(last.next).toBeUndefined();
    expect(
      [...second.candidates, ...last.candidates].map(({ receipt }) => receipt.request_id),
    ).toEqual(
      Array.from(
        { length: 76 },
        (_, index) => "history-" + (index + 64).toString().padStart(3, "0"),
      ),
    );
  });

  it.each(["row", "table"] as const)(
    "does not invent requester identity or initialize a missing lifecycle %s",
    async (missing) => {
      insertCandidate("worktree", "missing-binding");
      const database = openOpenClawStateDatabase();
      if (missing === "table") {
        database.db.exec("DROP TABLE github_publication_session_lifecycles");
      } else {
        database.db
          .prepare("DELETE FROM github_publication_session_lifecycles WHERE request_id = ?")
          .run("missing-binding");
      }
      await closeOpenClawStateDatabaseAsync();
      const bytes = await fs.readFile(database.path);
      expect(await readGitHubContinuationCandidatesAsync(input)).toEqual({ candidates: [] });
      expect(await fs.readFile(database.path)).toEqual(bytes);
    },
  );

  it.each(["worktree", "repository"] as const)(
    "surfaces a corrupt %s receipt instead of treating it as ownership evidence",
    async (kind) => {
      insertCandidate(kind, "corrupt-candidate");
      const table =
        kind === "worktree"
          ? "github_publication_requests"
          : "github_repository_publication_requests";
      openOpenClawStateDatabase()
        .db.prepare("UPDATE " + table + " SET request_digest = 'invalid' WHERE request_id = ?")
        .run("corrupt-candidate");
      await expect(readGitHubContinuationCandidatesAsync(input)).rejects.toThrow(
        /receipt is corrupt/,
      );
    },
  );

  it("does not skip a second receipt family sharing the page-boundary key", async () => {
    for (let index = 0; index < 63; index += 1) {
      insertCandidate("worktree", "prefix-" + index, foreignRequester, index);
    }
    insertCandidate("worktree", "shared-key", requester, 63);
    insertCandidate("repository", "shared-key", requester, 63);
    const first = await readGitHubContinuationCandidatesAsync(input);
    expect(first.candidates.map(({ kind }) => kind)).toEqual(["worktree", "repository"]);
    expect(first.next).toEqual({ createdAtMs: 63, requestId: "shared-key" });
    expect(await readGitHubContinuationCandidatesAsync({ ...input, after: first.next })).toEqual({
      candidates: [],
    });
  });

  it("returns a same-human publication even when another human published earlier", async () => {
    insertCandidate("worktree", "earlier-other-human", foreignRequester, 1);
    insertCandidate("worktree", "later-same-human", requester, 2);
    const result = await readGitHubContinuationCandidatesAsync(input);
    expect(result.candidates.map(({ receipt }) => receipt.request_id)).toEqual([
      "later-same-human",
    ]);
  });

  it("excludes personal and unpublished repository receipts", async () => {
    const workspace = { workspaceId: "retired-workspace", branch: BRANCH };
    insertRepositoryReceipt(workspace, {
      request_id: "unpublished",
      idempotency_key: "unpublished",
      requester_authority_json: requester,
      pull_request_url: url,
      head_commit: NEW_HEAD,
    });
    insertRepositoryReceipt(workspace, {
      request_id: "personal",
      idempotency_key: "personal",
      owner_profile_id: "current-profile",
      connection_generation: "22222222-2222-4222-8222-222222222222",
      identity_source: "personal",
      status: "published",
      pull_request_url: url,
      head_commit: NEW_HEAD,
    });
    expect(await readGitHubContinuationCandidatesAsync(input)).toEqual({ candidates: [] });
    expect(
      await readGitHubContinuationCandidatesAsync({
        ...input,
        publisher: { ...input.publisher, source: "personal" },
      }),
    ).toEqual({ candidates: [] });
  });

  it("does not create missing receipt tables or a missing database", async () => {
    const database = openOpenClawStateDatabase();
    const schema = () =>
      database.db.prepare("SELECT name, sql FROM sqlite_schema ORDER BY name").all();
    const before = schema();
    expect(await readGitHubContinuationCandidatesAsync(input)).toEqual({ candidates: [] });
    expect(schema()).toEqual(before);
    const missingRoot = path.join(root, "candidate-store-not-created");
    vi.stubEnv("OPENCLAW_STATE_DIR", missingRoot);
    expect(await readGitHubContinuationCandidatesAsync(input)).toEqual({ candidates: [] });
    await expect(fs.stat(missingRoot)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("captures only the secret-free publisher tuple and the admitted profile aliases before yielding", async () => {
    insertCandidate("worktree", "captured");
    const observed = vi.spyOn(stateReads, "executeExistingOpenClawStateRead");
    const mutable = {
      ...input,
      verifiedProfileIds: ["verified-alias"],
      publisher: {
        ...input.publisher,
        account: { ...input.publisher.account },
        env: { GITHUB_TOKEN: "fixture-secret" },
      },
    };
    const pending = readGitHubContinuationCandidatesAsync(mutable);
    mutable.verifiedProfileIds.splice(0);
    mutable.publisher.account.login = "different";
    expect(await pending).toMatchObject({ candidates: [{ receipt: { request_id: "captured" } }] });
    expect(observed.mock.calls[0]?.[1]).toMatchObject({
      type: "githubPublications.continuationCandidates",
      input: { publisher: input.publisher, verifiedProfileIds: ["verified-alias"] },
    });
    expect(JSON.stringify(observed.mock.calls)).not.toContain("fixture-secret");
  });
});

describe("shared worktree receipt observation", () => {
  it.each(["worktree", "repository"] as const)(
    "discovers a %s task's receipt from its parent across restart without rebinding that parent",
    async (kind) => {
      await persistPublicationTestSession();
      const workspace = kind === "repository" ? await sharedRepositoryWorkspace() : undefined;
      const parent = { agentId: "main", sessionKey: "agent:main:dashboard:publication-parent" };
      const origin = {
        ...parent,
        sessionId: "publication-parent",
        lifecycleRevision: "parent-generation",
        runId: "parent-publication-run",
      };
      await upsertSessionEntryCore(parent, {
        sessionId: origin.sessionId,
        lifecycleRevision: origin.lifecycleRevision,
        updatedAt: 1,
      });
      mocks.persistedSessionKeys.add(parent.sessionKey);
      const sourceEntry = loadSessionEntryReadOnly(session)!;
      const sourceIdentity = {
        ...session,
        lifecycleRevision: sourceEntry.lifecycleRevision ?? null,
      };
      await upsertSessionEntryCore(session, {
        ...sourceEntry,
        parentSessionKey: parent.sessionKey,
      });
      const original = await createSystemGitHubPublicationRequesterFixture(parent);
      onTestFinished(original.release);
      const transferred = await admitGitHubPublicationRequester(
        { agentId: session.agentId, sessionKey: session.sessionKey },
        {
          transfer: original.requester,
          origin,
          getCommittedRuntimeConfig: getRuntimeConfig,
        },
      );
      onTestFinished(transferred.release);
      const requestId = `parent-${kind}-receipt`;
      if (workspace) {
        insertRepositoryReceipt(workspace, {
          request_id: requestId,
          status: "published",
          head_commit: NEW_HEAD,
          pull_request_url: url,
          session_lifecycle_revision: sourceIdentity.lifecycleRevision,
          requester_authority_json: encodeGitHubPublicationRequester(
            transferred.requester.snapshot,
          ),
        });
      } else {
        publishWorktree(
          insertSharedWorktreeReceipt(requestId, {
            requester: transferred.requester,
            session: sourceIdentity,
          }),
        );
      }
      transferred.release();
      original.release();
      prohibitPublicationWork();
      const restarted = sharedPublicationCoordinator();
      expect((await restarted.sharedStatus(origin, requestId))?.result).toMatchObject({
        requestId,
        status: "published",
      });
      expect((await restarted.latestPublishedShared(origin, undefined))?.result.requestId).toBe(
        requestId,
      );
      expect((await restarted.latestShared(origin))?.result.requestId).toBe(requestId);
      expect(await restarted.listUnreportedResultsAsync()).toContainEqual(
        expect.objectContaining({ origin, result: expect.objectContaining({ requestId }) }),
      );
      expect(loadSessionEntryReadOnly(parent)?.worktree).toBeUndefined();
      await upsertSessionEntryCore(parent, {
        sessionId: origin.sessionId,
        lifecycleRevision: "reset-generation",
        updatedAt: 2,
      });
      const resetParent = { ...origin, lifecycleRevision: "reset-generation" };
      expect(await restarted.sharedStatus(resetParent, requestId)).toBeUndefined();
      expect(await restarted.latestShared(resetParent)).toBeNull();
      expectNoPublicationWork();
    },
  );

  it.each(["memory", "closed-memory", "draft"] as const)(
    "publishes private %s without host session reads; closed admission rejects",
    async (mode) => {
      const privateKey = `agent:main:dashboard:${mode === "draft" ? "private" : "incognito"}-publication-execute`;
      const key = mode === "draft" ? "private-publication" : "memory-publication";
      const memory =
        mode === "draft" ? undefined : await createPrivatePublicationSession(privateKey);
      if (mode === "draft") {
        patchLoadedSession(privateKey, { visibility: "draft" });
        await persistPublicationTestSession(privateKey);
      }
      if (mode === "closed-memory" && memory) {
        const bind = publicationSource.bindGitHubPublicationSource;
        vi.spyOn(publicationSource, "bindGitHubPublicationSource").mockImplementation(
          (capability) => {
            const binding = bind(capability);
            return {
              ...binding,
              createAdmission(operation) {
                const admission = binding.createAdmission(operation);
                admission.admission.observeRequests((request) => {
                  if (request.stage === "prepare") {
                    memory.owner.closeSession(privateKey);
                  }
                });
                return admission;
              },
            };
          },
        );
      }
      try {
        if (memory) {
          await deleteRegistryWorktree(process.env, "worktree-1");
          await insertRegistryWorktree(process.env, {
            ...registryPublicationWorktree(publicationWorktree(privateKey)),
            createdAt: 1,
            lastActiveAt: 1,
          });
        }
        const coordinator = mode === "draft" ? sharedPublicationCoordinator() : undefined;
        using sql = observeSql();
        const publication = (coordinator ?? sharedPublicationCoordinator()).requestForSessionV2(
          publicationRequest(key, { sessionKey: privateKey }),
        );
        if (mode === "closed-memory") {
          await expect(publication).rejects.toThrow(/session|source|requester/i);
          expect(
            await readGitHubPublicationRequestAsync({
              sessionId: session.sessionId,
              idempotencyKey: key,
            }),
          ).toBeUndefined();
        } else {
          expect(await publication).toMatchObject({ status: "published", headCommit: NEW_HEAD });
        }
        expect(sql.queries.filter((query) => /\bsession_nodes\b/.test(query))).toEqual([]);
      } finally {
        if (memory) {
          memorySessionActorOwners.closeDatabase(memory.location);
        }
      }
    },
  );
  it("observes memory-only private receipts and refuses disclosure after session close", async () => {
    const privateSession = {
      ...session,
      sessionKey: "agent:main:dashboard:incognito-publication-receipt",
    };
    const { owner, location } = await createPrivatePublicationSession(privateSession.sessionKey);
    try {
      const row = insertSharedWorktreeReceipt("private-receipt", { session: privateSession });
      publishWorktree(row);
      const coordinator = sharedPublicationCoordinator();
      const observe = () => coordinator.sharedStatus(privateSession, row.request_id);
      {
        using sql = observeSql();
        expect((await observe())?.result).toMatchObject({
          requestId: row.request_id,
          status: "published",
        });
        expect(sql.queries).toEqual([]);
      }
      await expect(
        afterObservationRead(observe, () => owner.closeSession(privateSession.sessionKey)),
      ).rejects.toThrow(/session.*changed/i);
    } finally {
      memorySessionActorOwners.closeDatabase(location);
    }
  });

  it("borrows prepared session custody for receipt reads and rejects its release", async () => {
    const { prepareGitHubPublicationSession } =
      await import("./github-publication-availability.js");
    await persistPublicationTestSession();
    using selected = await prepareGitHubPublicationSession(SESSION_KEY, { agentId: "main" });
    const identity = {
      ...session,
      lifecycleRevision: selected.readCurrent().entry!.lifecycleRevision ?? null,
    };
    const coordinator = sharedPublicationCoordinator();
    const observe = () =>
      coordinator.latestShared(identity, undefined, () => selected.readCurrent());
    expect(await observe()).toBeNull();
    selected.release();
    await expect(observe()).rejects.toThrow("session lifecycle changed");
  });

  it("shares a reconnect burst's pending observation and invalidates it on publication", async () => {
    const { prepareGitHubPublicationSession } =
      await import("./github-publication-availability.js");
    await persistPublicationTestSession();
    using selected = await prepareGitHubPublicationSession(SESSION_KEY, { agentId: "main" });
    const identity = {
      ...session,
      lifecycleRevision: selected.readCurrent().entry!.lifecycleRevision ?? null,
    };
    const coordinator = sharedPublicationCoordinator();
    const freshEntered = createDeferredCore();
    const retiredEntered = createDeferredCore();
    const { entered, release, held } = holdObservation((count) => {
      if (count === 2) {
        freshEntered.resolve();
      } else if (count === 3) {
        retiredEntered.resolve();
      }
    });
    const observe = () =>
      coordinator.latestShared(identity, undefined, () => selected.readCurrent());
    const burst = Promise.allSettled(Array.from({ length: 150 }, observe));
    let fresh: ReturnType<typeof observe> | undefined;
    let retired: ReturnType<typeof observe> | undefined;
    try {
      await entered.promise;
      expect(held).toHaveBeenCalledTimes(1);
      insertSharedWorktreeReceipt("new-publication", { session: identity });
      fresh = observe();
      await freshEntered.promise;
      expect(held).toHaveBeenCalledTimes(2);
      await deleteRegistryWorktree(process.env, "worktree-1");
      retired = observe();
      await retiredEntered.promise;
      expect(held).toHaveBeenCalledTimes(3);
      release.resolve();
      expect(await burst).toEqual(
        Array.from({ length: 150 }, () => ({ status: "fulfilled", value: null })),
      );
      expect((await fresh)?.result.requestId).toBe("new-publication");
      expect(await retired).toBeNull();
      await observe();
      expect(held).toHaveBeenCalledTimes(4);
    } finally {
      release.resolve();
      await burst;
      await fresh?.catch(() => {});
      await retired?.catch(() => {});
    }
  });

  it("publishes on the first attempt across an unrelated run-list refresh", async () => {
    const bind = publicationSource.bindGitHubPublicationSource;
    vi.spyOn(publicationSource, "bindGitHubPublicationSource").mockImplementationOnce((...args) => {
      const bound = bind(...args);
      bumpAgentRunIndexVersion();
      bumpAgentRunIndexVersion("unrelated-run", session);
      publishSubagentRunChanges();
      return bound;
    });
    await expect(
      sharedPublicationCoordinator().requestForSessionV2(publicationRequest("run-list-refresh")),
    ).resolves.toMatchObject({ status: "published", headCommit: NEW_HEAD });
  });

  it("rehydrates a real publication from immutable receipts without Git, credentials, replay, or events", async () => {
    const coordinator = sharedPublicationCoordinator();
    const published = await coordinator.requestForSessionV2(publicationRequest("accepted"));
    expect(published.status).toBe("published");
    prohibitPublicationWork();
    using observer = observeEvents();
    using sql = observeSql();
    const expected = { result: published, confirmation: null };
    expect(await coordinator.sharedStatus(session, published.requestId)).toEqual(expected);
    expect(await coordinator.latestShared(session)).toEqual(expected);
    expect(await coordinator.latestShared(session, "accepted")).toEqual(expected);
    expect(observer).not.toHaveBeenCalled();
    expectNoPublicationWork();
    expect(
      sql.queries.filter((query) =>
        /\b(?:github_publication_requests|github_repository_publication_requests|github_publication_session_lifecycles|session_repository_workspaces|worktrees)\b/.test(
          query,
        ),
      ),
    ).toEqual([]);
  });

  it.each(["latest", "pending", "terminal"] as const)(
    "revalidates workspace selection after the worker read for %s",
    async (mode) => {
      mocks.persistedSessionKeys.add(SESSION_KEY);
      const coordinator = sharedPublicationCoordinator();
      const row = insertSharedWorktreeReceipt("held-selection");
      if (mode !== "pending") {
        publishWorktree(row);
      }
      const request = afterObservationRead(
        () =>
          mode === "latest"
            ? coordinator.latestShared(session)
            : coordinator.sharedStatus(session, row.request_id),
        () =>
          changeSession({
            worktree: {
              id: "replacement-worktree",
              branch: "replacement-branch",
              repoRoot: "/replacement",
            },
          }),
      );
      if (mode === "terminal") {
        await expect(request).resolves.toMatchObject({
          result: { requestId: row.request_id, status: "published" },
        });
      } else {
        await expect(request).rejects.toThrow(/session.*changed/i);
      }
    },
  );

  it.each([
    { missing: "table", status: "published" },
    { missing: "row", status: "failed" },
  ] as const)(
    "keeps legacy $status receipts as history with no lifecycle $missing",
    async ({ missing, status }) => {
      const coordinator = sharedPublicationCoordinator();
      const row = insertSharedWorktreeReceipt("legacy", { createdAtMs: 2_000 });
      if (status === "published") {
        publishWorktree(row);
      } else {
        const claimed = claimGitHubPublicationExecutionFixture(row.request_id, "fixture-instance");
        createGitHubPublicationExecutionStoreFixture("fixture-instance").complete(claimed, {
          requestId: row.request_id,
          status: "failed",
          code: "github_rejected",
          message: "GitHub rejected the publication.",
          nextAction: "Inspect GitHub before starting a new publication.",
        });
      }
      const database = openOpenClawStateDatabase();
      if (missing === "table") {
        database.db.exec("DROP TABLE github_publication_session_lifecycles");
      } else {
        database.db
          .prepare("DELETE FROM github_publication_session_lifecycles WHERE request_id = ?")
          .run(row.request_id);
      }
      const databasePath = database.path;
      await closeOpenClawStateDatabaseAsync();
      const bytes = await fs.readFile(databasePath);
      const files = await fs.readdir(path.dirname(databasePath));
      prohibitPublicationWork();
      {
        using observer = observeEvents();
        expect(await coordinator.latestShared(session)).toBeNull();
        expect(await coordinator.latestShared(session, row.idempotency_key)).toBeNull();
        expect((await coordinator.sharedStatus(session, row.request_id))?.result).toMatchObject({
          requestId: row.request_id,
          status,
        });
        expect(await fs.readFile(databasePath)).toEqual(bytes);
        expect(
          (await fs.readdir(path.dirname(databasePath))).filter(
            (name) =>
              name !== `${path.basename(databasePath)}-wal` &&
              name !== `${path.basename(databasePath)}-shm`,
          ),
        ).toEqual(files);
        expect(observer).not.toHaveBeenCalled();
        expectNoPublicationWork();
      }
      const db = openOpenClawStateDatabase().db;
      db.prepare("UPDATE worktrees SET owner_id = ? WHERE id = ?").run(
        "retired-owner",
        "worktree-1",
      );
      expect(await coordinator.latestShared(session)).toBeNull();
      db.prepare("UPDATE worktrees SET owner_id = ? WHERE id = ?").run(SESSION_KEY, "worktree-1");
      publishWorktree(insertSharedWorktreeReceipt("current", { createdAtMs: 1_000 }));
      expect((await coordinator.latestShared(session))?.result.requestId).toBe("current");
      const reporting = sharedPublicationCoordinator();
      const reports = await reporting.listUnreportedResultsAsync();
      expect(reports.map((report) => report.result.requestId).toSorted()).toEqual([
        "current",
        "legacy",
      ]);
      const legacy = reports.find((report) => report.result.requestId === "legacy")!;
      const loadRuntime = vi.fn(async () => {
        throw new Error("A missing lifecycle must fail before transcript access");
      });
      await expect(
        reportGitHubPublicationTranscript(loadRuntime, reporting, legacy),
      ).rejects.toThrow("GitHub publication transcript lifecycle is unavailable.");
      expect(loadRuntime).not.toHaveBeenCalled();
      expect(
        db
          .prepare(
            "SELECT request_id FROM github_publication_session_lifecycles WHERE request_id = ?",
          )
          .get(row.request_id),
      ).toBeUndefined();
    },
  );

  it.each([
    { worktreeId: "previous-workspace" },
    { branch: "previous-branch" },
    { repositoryFingerprint: "previous-repository" },
  ])("never discovers an old workspace as current: %j", async (scope) => {
    const coordinator = sharedPublicationCoordinator();
    const old = publishWorktree(insertSharedWorktreeReceipt("old", scope));
    expect(await coordinator.latestShared(session)).toBeNull();
    expect(await coordinator.latestShared(session, "old")).toBeNull();
    expect((await coordinator.sharedStatus(session, old.request_id))?.result).toMatchObject({
      status: "published",
      headCommit: NEW_HEAD,
    });
  });

  it("separates current lifecycle discovery from explicit terminal history and never returns a stale pending receipt", async () => {
    const coordinator = sharedPublicationCoordinator();
    publishWorktree(insertSharedWorktreeReceipt("terminal"));
    insertSharedWorktreeReceipt("pending");
    changeSession({ lifecycleRevision: "after-reset" });
    const current = { ...session, lifecycleRevision: "after-reset" };
    expect(await coordinator.latestShared(current)).toBeNull();
    expect(await coordinator.sharedStatus(current, "pending")).toBeUndefined();
    expect((await coordinator.sharedStatus(current, "terminal"))?.result).toMatchObject({
      status: "published",
      headCommit: NEW_HEAD,
    });
    changeSession({ sessionId: "new-incarnation" });
    const next = { ...current, sessionId: "new-incarnation" };
    expect(await coordinator.latestShared(next)).toBeNull();
    expect((await coordinator.sharedStatus(next, "terminal"))?.result.status).toBe("published");
    changeSession({ archivedAt: 123 });
    expect(await coordinator.latestShared(next)).toBeNull();
    expect((await coordinator.sharedStatus(next, "terminal"))?.result.status).toBe("published");
  });

  it("does not reveal receipts to other logical sessions or agents", async () => {
    const coordinator = sharedPublicationCoordinator();
    publishWorktree(insertSharedWorktreeReceipt("private-to-session"));
    await expectSessionIsolation(coordinator, "private-to-session");
    changeSession({ sessionId: "rotated-before-read" });
    await expect(coordinator.latestShared(session)).rejects.toThrow(/session.*changed/i);
  });

  it.each(["binding", "table", "digest", "publisher"])(
    "surfaces unavailable or corrupt %s evidence, not discovery null",
    async (corruption) => {
      const coordinator = sharedPublicationCoordinator();
      insertSharedWorktreeReceipt("corrupt");
      const db = openOpenClawStateDatabase().db;
      if (corruption === "table") {
        db.exec("DROP TABLE github_publication_session_lifecycles");
      } else if (corruption === "binding") {
        db.prepare("DELETE FROM github_publication_session_lifecycles WHERE request_id = ?").run(
          "corrupt",
        );
      } else if (corruption === "digest") {
        db.prepare(
          "UPDATE github_publication_requests SET request_digest = 'bad' WHERE request_id = ?",
        ).run("corrupt");
      } else {
        db.prepare(
          "UPDATE github_publication_requests SET identity_login = '' WHERE request_id = ?",
        ).run("corrupt");
      }
      const error = corruption === "table" ? /binding.*unavailable/ : /unavailable|corrupt/;
      await expect(coordinator.latestShared(session)).rejects.toThrow(error);
      await expect(coordinator.sharedStatus(session, "corrupt")).rejects.toThrow(error);
      if (corruption === "table") {
        expect(
          db
            .prepare("SELECT name FROM sqlite_schema WHERE name = ?")
            .get("github_publication_session_lifecycles"),
        ).toBeUndefined();
      }
    },
  );

  it("does not initialize missing receipt or lifecycle tables, or a missing state database", async () => {
    const coordinator = sharedPublicationCoordinator();
    const database = openOpenClawStateDatabase();
    const schema = () =>
      database.db.prepare("SELECT name, sql FROM sqlite_schema ORDER BY name").all();
    const before = schema();
    expect(await coordinator.latestShared(session)).toBeNull();
    expect(await coordinator.sharedStatus(session, "absent")).toBeUndefined();
    expect(schema()).toEqual(before);
    const { loadGatewaySessionEntryReadOnlyInWorker } = await vi.importActual<
      typeof import("./session-utils-store-worker.js")
    >("./session-utils-store-worker.js");
    const cfg = getRuntimeConfig();
    const loaded = await loadGatewaySessionEntryReadOnlyInWorker({
      cfg,
      key: SESSION_KEY,
      agentId: "main",
      readOnly: true,
    });
    setRuntimeConfigSnapshot({
      ...cfg,
      session: {
        ...cfg.session,
        store: loaded.storePath,
      },
    });
    const missingRoot = path.join(root, "never-opened");
    vi.stubEnv("OPENCLAW_STATE_DIR", missingRoot);
    expect(await coordinator.latestShared(session)).toBeNull();
    expect(await coordinator.sharedStatus(session, "absent")).toBeUndefined();
    await expect(fs.stat(missingRoot)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("searches past a full page of valid stale receipts without choosing one as current", async () => {
    const coordinator = sharedPublicationCoordinator();
    insertSharedWorktreeReceipt("current", { createdAtMs: 0 });
    runOpenClawStateWriteTransaction(() => {
      for (let index = 0; index < 70; index += 1) {
        insertSharedWorktreeReceipt("old-" + index.toString().padStart(3, "0"), {
          createdAtMs: 1,
          session: { ...session, lifecycleRevision: "retired" },
        });
      }
    });
    expect((await coordinator.latestShared(session))?.result.requestId).toBe("current");
    expect(await coordinator.latestShared(session, "old-000")).toBeNull();
  });

  it("does not turn an unreadable existing database into discovery null", async () => {
    const coordinator = sharedPublicationCoordinator();
    const databasePath = openOpenClawStateDatabase().path;
    const unavailableRoot = path.join(root, "unreadable");
    await fs.mkdir(path.join(unavailableRoot, path.relative(root, databasePath)), {
      recursive: true,
    });
    vi.stubEnv("OPENCLAW_STATE_DIR", unavailableRoot);
    await expect(coordinator.latestShared(session)).rejects.toThrow();
  });
});

describe("shared repository receipt observation", () => {
  it("reads a durable publishing receipt after a new coordinator starts without confirmation, replay, or credential work", async () => {
    const workspace = await sharedRepositoryWorkspace();
    const row = insertRepositoryReceipt(workspace);
    const execution = claimRepositoryGitHubPublicationFixture(row, "old-instance", {
      assertCustody: () => {},
      assertCurrent: () => {},
    });
    execution.recordPush(OLD_HEAD);
    const coordinator = sharedPublicationCoordinator();
    const before = readRepositoryGitHubPublicationFixture(row.request_id);
    prohibitPublicationWork();
    using observer = observeEvents();
    expect(await coordinator.latestShared(session)).toMatchObject({
      confirmation: null,
      result: {
        requestId: row.request_id,
        status: "publishing",
      },
    });
    expect(await coordinator.sharedStatus(session, row.request_id)).toEqual(
      await coordinator.latestShared(session, row.idempotency_key),
    );
    expect(readRepositoryGitHubPublicationFixture(row.request_id)).toEqual(before);
    expect(observer).not.toHaveBeenCalled();
    expectNoPublicationWork();
  });

  it("discovers terminal outcomes by creation order and recovers exact older invocations", async () => {
    const workspace = await sharedRepositoryWorkspace();
    const coordinator = sharedPublicationCoordinator();
    const older = insertRepositoryReceipt(workspace, {
      request_id: "older",
      idempotency_key: "older-key",
      created_at_ms: 1,
    });
    for (const requestId of ["new-a", "new-z"]) {
      insertRepositoryReceipt(workspace, {
        request_id: requestId,
        idempotency_key: requestId,
        created_at_ms: 2,
        status: "failed",
        error_code: "push_rejected",
        next_action: "Inspect the existing GitHub branch.",
      });
    }
    const execution = claimRepositoryGitHubPublicationFixture(older, "instance", {
      assertCustody: () => {},
      assertCurrent: () => {},
    });
    execution.complete({
      requestId: older.request_id,
      status: "published",
      url,
      repository: "owner/repository",
      branch: older.branch,
      headCommit: OLD_HEAD,
    });
    await coordinator.markReportedAsync(older.request_id);
    expect((await coordinator.latestShared(session))?.result).toMatchObject({
      requestId: "new-z",
      status: "failed",
    });
    expect((await coordinator.latestShared(session, older.idempotency_key))?.result).toMatchObject({
      requestId: "older",
      status: "published",
      headCommit: OLD_HEAD,
    });
    expect(await coordinator.latestShared(session, "absent")).toBeNull();
  });

  it.each([
    { session_id: "old-incarnation" },
    { session_lifecycle_revision: "old-lifecycle" },
    { workspace_id: "old-workspace" },
    { branch: "old-branch" },
  ])("does not discover stale repository scope: %j", async (scope) => {
    const workspace = await sharedRepositoryWorkspace();
    const coordinator = sharedPublicationCoordinator();
    const row = insertRepositoryReceipt(workspace, scope);
    expect(await coordinator.latestShared(session)).toBeNull();
    expect(await coordinator.latestShared(session, row.idempotency_key)).toBeNull();
    expect(await coordinator.sharedStatus(session, row.request_id)).toBeUndefined();
  });

  it("keeps repository history precedence while discovering the current worktree after a workspace-kind change", async () => {
    publishWorktree(insertSharedWorktreeReceipt("repository-request"));
    const workspace = await sharedRepositoryWorkspace();
    const coordinator = sharedPublicationCoordinator();
    const row = insertRepositoryReceipt(workspace, {
      status: "published",
      head_commit: OLD_HEAD,
      pull_request_url: url,
    });
    expect((await coordinator.latestShared(session))?.result).toMatchObject({
      status: "published",
      headCommit: OLD_HEAD,
    });
    changeSession({
      repositoryWorkspaceId: undefined,
      worktree: { id: "worktree-1", branch: BRANCH, repoRoot: "/repo" },
    });
    expect((await coordinator.latestShared(session))?.result).toMatchObject({
      status: "published",
      headCommit: NEW_HEAD,
    });
    expect((await coordinator.sharedStatus(session, row.request_id))?.result).toMatchObject({
      status: "published",
      headCommit: OLD_HEAD,
      url,
    });
    await expectSessionIsolation(coordinator, row.request_id);
  });

  it("qualifies the workspace only for shared receipts and excludes corrupt personal rows", async () => {
    const workspace = await sharedRepositoryWorkspace();
    const coordinator = sharedPublicationCoordinator();
    const row = insertRepositoryReceipt(workspace, {
      owner_profile_id: "private-person",
      connection_generation: "private-generation",
      identity_source: "personal",
    });
    openOpenClawStateDatabase()
      .db.prepare(
        "UPDATE github_repository_publication_requests SET request_digest = 'corrupt-private-digest' WHERE request_id = ?",
      )
      .run(row.request_id);
    openOpenClawStateDatabase()
      .db.prepare("UPDATE session_repository_workspaces SET session_key = ? WHERE workspace_id = ?")
      .run("other-session", workspace.workspaceId);
    expect(await coordinator.sharedStatus(session, row.request_id)).toBeUndefined();
    expect(await coordinator.latestShared(session)).toBeNull();
    expect(await coordinator.latestShared(session, row.idempotency_key)).toBeNull();
    expect(await coordinator.latestShared(session, "absent")).toBeNull();
    insertRepositoryReceipt(workspace, { request_id: "shared", idempotency_key: "shared" });
    await expect(coordinator.latestShared(session)).rejects.toThrow(/owner.*unavailable/);
  });

  it("surfaces shared receipt corruption before filtering by branch", async () => {
    const workspace = await sharedRepositoryWorkspace();
    const coordinator = sharedPublicationCoordinator();
    const row = insertRepositoryReceipt(workspace);
    openOpenClawStateDatabase()
      .db.prepare(
        "UPDATE github_repository_publication_requests SET branch = 'changed outside owner' WHERE request_id = ?",
      )
      .run(row.request_id);
    await expect(coordinator.latestShared(session)).rejects.toThrow(/corrupt/);
    await expect(coordinator.sharedStatus(session, row.request_id)).rejects.toThrow(/corrupt/);
  });
  it("searches past retired repository history to select the current lifecycle", async () => {
    const workspace = await sharedRepositoryWorkspace();
    const coordinator = sharedPublicationCoordinator();
    insertRepositoryReceipt(workspace, {
      request_id: "current",
      idempotency_key: "current",
      created_at_ms: 0,
    });
    runOpenClawStateWriteTransaction(() => {
      for (let index = 0; index < 70; index += 1) {
        const id = "old-" + index.toString().padStart(3, "0");
        insertRepositoryReceipt(workspace, {
          request_id: id,
          idempotency_key: id,
          created_at_ms: 1,
          session_lifecycle_revision: "retired",
        });
      }
    });
    expect((await coordinator.latestShared(session))?.result.requestId).toBe("current");
  });
});

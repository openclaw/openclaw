import "../../test-utils/prepare-compiled-subprocesses.js";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, afterEach, beforeAll, expect, it, onTestFinished, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../../test/helpers/promise.js";
import {
  isSessionEntryDataSql,
  observeHostDataSql,
} from "../../../test/helpers/sqlite-statement-execution-counter.js";
import * as repositoryPaths from "../../agents/worktrees/repository-paths.js";
import { ManagedWorktreeService } from "../../agents/worktrees/service.js";
import { initializeManagedWorktreeTestRepository } from "../../agents/worktrees/service.test-support.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../../config/io.js";
import {
  loadSessionEntry,
  patchSessionEntryCore,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import { captureMemoryExactSessionReader } from "../../config/sessions/session-accessor.memory-exact-read.js";
import { memorySessionActorOwners } from "../../config/sessions/session-actor-memory-owner.js";
import type { InternalSessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveIncognitoOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import { createOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { createDirectChatContext } from "../server-chat.agent-events.test-helpers.js";
import { gatewayConnect } from "../server/client-fixtures.test-support.js";
import { projectPreparedSessionWorkspace } from "../session-lifecycle-preparation.js";
import {
  captureSessionSetupRepository,
  sessionWorktreeSetupRequest,
  type SessionWorktreeSetupRequest,
} from "../session-worktree-preparation.js";
import { prepareSessionWorkspaceForRun } from "./session-create-project.js";

let state: Awaited<ReturnType<typeof createOpenClawTestState>>;
let storePath: string;
let workspace: string;
let cfg: OpenClawConfig;
let worktrees: ManagedWorktreeService;

beforeAll(async () => {
  state = await createOpenClawTestState({ layout: "state-only", prefix: "workspace-actor-" });
  workspace = await initializeManagedWorktreeTestRepository(state.root);
  cfg = { agents: { entries: { main: { workspace } } } };
  setRuntimeConfigSnapshot(cfg);
  storePath = resolveIncognitoOpenClawAgentSqlitePath({ agentId: "main", env: state.env });
  worktrees = new ManagedWorktreeService({ env: state.env });
});
afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  memorySessionActorOwners.closeDatabase({ agentId: "main", path: storePath });
  clearRuntimeConfigSnapshot();
  await state?.cleanup();
});

async function createPendingSession(name: string) {
  const sessionKey = `agent:main:dashboard:incognito-workspace-${name}`;
  const entry: InternalSessionEntry = {
    sessionId: name,
    updatedAt: Date.now(),
    incognito: true,
    pendingWorktree: { workspace, name, baseRef: "main", titleSource: name },
  };
  onTestFinished(async () => {
    const record = await worktrees.findLiveByOwner("session", sessionKey);
    if (record) {
      await worktrees.remove({ id: record.id, reason: "test-cleanup", allowSnapshotLoss: true });
    }
  });
  const target = { sessionKey, storePath };
  await replaceSessionEntry(target, entry);
  return {
    entry,
    target,
    read: () => loadSessionEntry(target),
    findWorktree: () => worktrees.findLiveByOwner("session", sessionKey),
    prepare: (setup?: SessionWorktreeSetupRequest) =>
      prepareSessionWorkspaceForRun({
        ...target,
        setup,
        entry,
        cfg,
        agentId: "main",
        runId: `run-${name}`,
        context: createDirectChatContext({ getRuntimeConfig: () => cfg }),
        signal: new AbortController().signal,
        assertCurrent() {},
      }),
  };
}

it("materializes and commits an unbound first-turn worktree without host session SQL", async () => {
  const session = await createPendingSession("first-turn");
  const checkout = vi.spyOn(ManagedWorktreeService.prototype, "createWithOutcome");
  const sql = observeHostDataSql();
  await session.prepare();
  expect(checkout).toHaveBeenCalledWith(expect.objectContaining({ runSetupScript: false }));
  const saved = session.read();
  assert(saved?.worktree);
  const record = await session.findWorktree();
  assert(record);
  expect(record).toMatchObject({ id: saved.worktree.id, name: "first-turn", baseRef: "main" });
  expect(saved).toMatchObject({
    sessionId: session.entry.sessionId,
    sessionRoot: record.path,
    spawnedCwd: record.path,
    worktree: { repoRoot: workspace },
  });
  expect(saved.pendingWorktree).toBeUndefined();
  expect(session.entry.worktree).toEqual(saved.worktree);
  expect(await readFile(path.join(record.path, "README.md"), "utf8")).toBe("base\n");
  expect(sql.queries.filter(isSessionEntryDataSql)).toEqual([]);
});

it("retries only the same pending preparation under the original operator", async () => {
  const session = await createPendingSession("pending-retry");
  const target = { ...session.target, agentId: "main" };
  const request = (connId: string) =>
    sessionWorktreeSetupRequest({
      client: { connId, connect: gatewayConnect(["operator.admin"], { id: "cli", mode: "cli" }) },
      runId: "run-pending-retry",
      authority: undefined,
      getCurrentConfig: () => cfg,
    });
  const setup = request("original");
  assert(setup);
  const entry = session.entry;
  entry.lifecycleRevision = "original";
  const { pendingWorktree } = projectPreparedSessionWorkspace(undefined, {
    entry,
    pendingWorktree: entry.pendingWorktree,
    setupDatabaseIdentity: captureMemoryExactSessionReader(target)?.source?.databaseIdentity,
    preparedLifecycle: {
      worktreeSetupSource: setup.sourceFor(target, await captureSessionSetupRepository(workspace)),
    },
  });
  assert(pendingWorktree?.setupConsent);
  await replaceSessionEntry(target, { ...entry, pendingWorktree });
  const checkout = vi
    .spyOn(ManagedWorktreeService.prototype, "createWithOutcome")
    .mockRejectedValue(new Error("test checkout interrupted"));
  const attempt = async (consent: SessionWorktreeSetupRequest, allowed: boolean) => {
    checkout.mockClear();
    await expect(session.prepare(consent)).rejects.toThrow("test checkout interrupted");
    expect(checkout).toHaveBeenCalledWith(expect.objectContaining({ runSetupScript: allowed }));
  };
  await attempt(setup, true);
  await attempt(setup, true);
  const pinned = session.read()?.pendingWorktree;
  assert(pinned?.baseCommit);
  await attempt(request("other"), false);
  for (const changes of [
    { setupConsent: undefined },
    { setupConsent: "invalid" },
    { name: "another" },
    { baseCommit: "a".repeat(40) },
    { source: { kind: "project" as const, id: "replacement" } },
  ]) {
    await replaceSessionEntry(target, { ...entry, pendingWorktree: { ...pinned, ...changes } });
    await attempt(setup, false);
  }
  const original = { ...entry, pendingWorktree: pinned };
  for (const change of [{ lifecycleRevision: "new" }, { sessionId: "replacement" }]) {
    Object.assign(entry, { lifecycleRevision: "original", ...change });
    await replaceSessionEntry(target, { ...entry, pendingWorktree: pinned });
    await attempt(setup, false);
  }
  memorySessionActorOwners.closeDatabase({ agentId: "main", path: storePath });
  Object.assign(entry, original);
  await replaceSessionEntry(target, original);
  await attempt(setup, false);
});

it.each(["session", "lifecycle", "intent"] as const)(
  "refuses a changed %s after resolving the repository and before workspace allocation",
  async (change) => {
    const session = await createPendingSession(`changed-${change}`);
    const pendingWorktree = session.entry.pendingWorktree;
    assert(pendingWorktree);
    const entered = createDeferred();
    const resume = createDeferred();
    const resolveRepository = repositoryPaths.resolveRepository;
    vi.spyOn(repositoryPaths, "resolveRepository").mockImplementationOnce(async (...args) => {
      const resolved = await resolveRepository(...args);
      entered.resolve();
      await resume.promise;
      return resolved;
    });
    const pending = session.prepare();
    const settled = pending.catch((error: unknown) => error);
    try {
      await awaitGateBeforeSettlement(entered.promise, pending, "repository was not resolved");
      if (change === "session") {
        await replaceSessionEntry(session.target, { ...session.entry, sessionId: "replacement" });
      } else {
        await patchSessionEntryCore(session.target, () =>
          change === "lifecycle"
            ? { lifecycleRevision: "replacement" }
            : { pendingWorktree: { ...pendingWorktree, name: "replacement" } },
        );
      }
    } finally {
      resume.resolve();
      await settled;
    }
    expect(await settled).toMatchObject({ message: expect.stringMatching(/changed|current/i) });
    const saved = session.read();
    expect(saved?.sessionId).toBe(change === "session" ? "replacement" : session.entry.sessionId);
    expect(saved?.worktree).toBeUndefined();
    expect(saved?.pendingWorktree?.name).toBe(
      change === "intent" ? "replacement" : `changed-${change}`,
    );
    expect(await session.findWorktree()).toBeUndefined();
  },
);

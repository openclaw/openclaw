import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import path from "node:path";
import type { Worker } from "node:worker_threads";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { observeHostDataSql } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import {
  deleteSessionEntryRows,
  writeSessionEntry,
} from "../../config/sessions/session-accessor.sqlite-entry-store.js";
import {
  replaceSessionEntry,
  replaceSessionEntrySync,
} from "../../config/sessions/session-accessor.sqlite-entry.js";
import { replaceTranscriptEventsSync } from "../../config/sessions/session-accessor.sqlite-transcript-write.test-support.js";
import { memorySessionActorOwners } from "../../config/sessions/session-actor-memory-owner.js";
import { readSessionEntriesFromStoreInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveSessionCommunicationPolicy } from "../../sessions/communication-policy.js";
import { sessionChanges } from "../../sessions/session-row-changes.js";
import { closeOpenClawAgentDatabaseByPathAsync } from "../../state/openclaw-agent-db-lifecycle.js";
import {
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "../../state/openclaw-agent-db.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import { makeCronJob } from "../delivery.test-helpers.js";
import { createCronRunContinuationSession } from "./run-session-state.js";
import { resolveCronRunSessionKeys } from "./session-key.js";
import { loadCronSessionEntryLatest, prepareCronSession } from "./session.js";

let state: OpenClawTestState;
beforeAll(async () => {
  state = await createOpenClawTestState({ scenario: "minimal" });
});
afterAll(async () => {
  await state.cleanup();
});

const observed = vi.hoisted(() => ({ dispatch: undefined as (() => void) | undefined }));
vi.mock("node:worker_threads", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:worker_threads")>();
  return {
    ...actual,
    Worker: class extends actual.Worker {
      override postMessage(...args: Parameters<Worker["postMessage"]>): void {
        if (asOptionalRecord(asOptionalRecord(args[0])?.input)?.kind === "session-exact-entries") {
          observed.dispatch?.();
        }
        super.postMessage(...args);
      }
    },
  };
});
afterEach(() => {
  observed.dispatch = undefined;
  memorySessionActorOwners.reset();
});

async function withoutHostSql<T>(run: () => Promise<T>) {
  const observer = observeHostDataSql();
  try {
    const result = await run();
    expect(observer.queries).toEqual([]);
    return result;
  } finally {
    observer.restore();
  }
}

function readInput(sessionKey: string, storePath: string, guarded = true) {
  return {
    agentId: "main",
    env: { ...state.env },
    storePath,
    sessionKeys: [sessionKey, `${sessionKey}-missing`],
    lifecycleSessionKey: guarded ? sessionKey : undefined,
    projection: "full" as const,
  };
}

it.each<{
  name: string;
  agentId: string;
  current?: boolean;
  operator?: boolean;
  owner?: SessionEntry["communication"];
  target?: SessionEntry["communication"];
  defaults?: SessionEntry["communication"];
  expected?: SessionEntry["communication"];
}>([
  {
    name: "same-agent isolated owner",
    agentId: "main",
    owner: { send: "ask", receive: "never" },
    expected: { send: "ask", receive: "never" },
  },
  {
    name: "cross-agent isolated owner",
    agentId: "worker",
    owner: { send: "never", receive: "ask" },
    expected: { send: "never", receive: "ask" },
  },
  {
    name: "stricter current automation override",
    agentId: "main",
    current: true,
    owner: { send: "ask", receive: "always" },
    target: { send: "never", receive: "ask" },
    expected: { send: "never", receive: "ask" },
  },
  {
    name: "stricter configured defaults",
    agentId: "worker",
    owner: { send: "always", receive: "ask" },
    defaults: { send: "ask", receive: "never" },
  },
  { name: "unconfigured owner", agentId: "main" },
  {
    name: "linked operator job",
    agentId: "main",
    operator: true,
    owner: { send: "ask", receive: "never" },
    expected: { send: "ask", receive: "never" },
  },
])("preserves communication settings for $name", async (testCase) => {
  const { agentId, owner, target, defaults, expected } = testCase;
  const ownerKey = `agent:main:conversation:${testCase.name}`;
  const sessionKey = `agent:${agentId}:cron:${testCase.name}`;
  replaceSessionEntrySync(
    { agentId: "main", env: state.env, sessionKey: ownerKey },
    {
      sessionId: "owner",
      updatedAt: 1,
      communication: owner,
      permissionMode: testCase.operator ? "read-only" : undefined,
    },
  );
  if (target) {
    replaceSessionEntrySync(
      { agentId, env: state.env, sessionKey },
      { sessionId: "previous-run", updatedAt: 1, communication: target },
    );
  }
  const cfg: OpenClawConfig = { session: { communication: defaults } };
  const keys = resolveCronRunSessionKeys({
    cfg,
    agentId,
    job: makeCronJob({
      id: testCase.name,
      sessionTarget: testCase.current ? "current" : "isolated",
      sessionKey: testCase.current || testCase.operator ? ownerKey : undefined,
      sourceConversation: testCase.operator
        ? { sessionKey: ownerKey, sessionId: "owner" }
        : undefined,
      scheduledToolPolicy: testCase.operator
        ? { version: 1, mode: "trusted" }
        : {
            version: 1,
            mode: "account",
            ownerSessionKey: ownerKey,
            ownerAccountId: "default",
          },
    }),
  });
  const { sessionEntry } = await withoutHostSql(() =>
    prepareCronSession({
      cfg,
      agentId,
      ...keys,
      sessionKey: keys.agentSessionKey,
      nowMs: 2,
      forceNew: true,
    }),
  );
  expect(resolveSessionCommunicationPolicy({ config: cfg, entry: sessionEntry })).toEqual(
    expected ?? defaults ?? { send: "always", receive: "always" },
  );
  expect(sessionEntry.communication).toEqual(expected);
  if (testCase.operator) {
    expect(sessionEntry.permissionMode).toBeUndefined();
  }
});

it("prepares a missing start timestamp from the bounded transcript header without host SQLite", async () => {
  const sessionKey = "agent:main:cron:header";
  const scope = { agentId: "main", env: state.env, sessionKey, sessionId: "header-session" };
  const now = Date.now();
  replaceSessionEntrySync(scope, { sessionId: scope.sessionId, updatedAt: now });
  replaceTranscriptEventsSync(scope, [
    {
      type: "session",
      version: 3,
      id: scope.sessionId,
      timestamp: new Date(now - 60_000).toISOString(),
    },
  ]);
  const prepared = await withoutHostSql(() =>
    prepareCronSession({
      cfg: { session: { reset: { mode: "none" } } },
      agentId: "main",
      sessionKey,
      nowMs: now,
    }),
  );
  expect(prepared).toMatchObject({
    sessionEntry: { sessionStartedAt: now - 60_000 },
    isNewSession: false,
  });
});

it("captures store ownership before dispatch without host SQLite", async () => {
  const storePath = state.path("shared.sqlite");
  const sessionKey = "agent:main:cron:custom";
  const entry = {
    sessionId: "custom-session",
    updatedAt: 1,
    sessionStartedAt: 1,
    skillsSnapshot: { prompt: "complete saved prompt", skills: [] },
    lastRunId: "synthetic-retained-run",
  };
  replaceSessionEntrySync({ agentId: "main", env: state.env, storePath, sessionKey }, entry);
  const input = readInput(sessionKey, storePath, false);
  observed.dispatch = () => {
    observed.dispatch = undefined;
    input.storePath = state.path("replacement.sqlite");
    input.env.OPENCLAW_STATE_DIR = state.path("replacement-state");
    input.sessionKeys[0] = "agent:main:cron:other";
  };
  const result = await withoutHostSql(() => readSessionEntriesFromStoreInWorker(input));
  expect(result.entries).toEqual([{ sessionKey, entry: expect.objectContaining(entry) }]);
  expect(fs.existsSync(input.storePath)).toBe(false);
});

it.each(["incognito", "internal-effects"] as const)(
  "keeps %s rows hidden from cron preparation",
  async (kind) => {
    const sessionKey =
      kind === "incognito"
        ? "agent:main:dashboard:incognito-cron"
        : "agent:main:internal-session-effects:hidden";
    const storePath = path.join(state.sessionsDir(), "sessions.json");
    if (kind === "incognito") {
      await replaceSessionEntry(
        { agentId: "main", env: state.env, storePath, sessionKey },
        { sessionId: "process-held", updatedAt: 1 },
      );
    } else {
      const database = openOpenClawAgentDatabase({ agentId: "main", env: state.env });
      writeSessionEntry(database, sessionKey, { sessionId: "hidden-session", updatedAt: 1 });
    }
    const prepared = await prepareCronSession({ cfg: {}, agentId: "main", sessionKey, nowMs: 2 });
    expect(prepared.initialSessionEntry).toBeUndefined();
    expect(prepared.store).toEqual({});
    if (kind === "incognito") {
      expect((await loadCronSessionEntryLatest(storePath, sessionKey))?.sessionId).toBe(
        "process-held",
      );
    }
  },
);

it.each(["revoked", "redirected"])("rejects a %s read at dispatch", async (interruption) => {
  const database = openOpenClawAgentDatabase({ agentId: "main", env: state.env });
  const sessionKey = `agent:main:cron:${interruption}`;
  writeSessionEntry(database, sessionKey, { sessionId: "original-source", updatedAt: 1 });
  sessionChanges.invalidate({ sessionKey, storePath: database.path, factsInvalidated: true });
  let storePath = database.path;
  let closing: Promise<boolean> | undefined;
  if (interruption === "revoked") {
    const runExternalClose = AsyncLocalStorage.snapshot();
    observed.dispatch = () => {
      observed.dispatch = undefined;
      closing = runExternalClose(() =>
        closeOpenClawAgentDatabaseByPathAsync(database.path, "main"),
      );
    };
  } else {
    const replacementRoot = state.path("replacement-root");
    const replacement = openOpenClawAgentDatabase({
      agentId: "main",
      env: state.env,
      path: path.join(replacementRoot, "agents", "main", "agent", "openclaw-agent.sqlite"),
    });
    writeSessionEntry(replacement, sessionKey, { sessionId: "replacement-source", updatedAt: 1 });
    const alias = state.path("alias-full");
    fs.symlinkSync(state.stateDir, alias, "junction");
    storePath = path.join(alias, "agents", "main", "agent", "openclaw-agent.sqlite");
    observed.dispatch = () => {
      observed.dispatch = undefined;
      fs.unlinkSync(alias);
      fs.symlinkSync(replacementRoot, alias, "junction");
    };
  }
  await expect(
    readSessionEntriesFromStoreInWorker(readInput(sessionKey, storePath)),
  ).rejects.toThrow(interruption === "revoked" ? /revoked/ : /outside captured discovery custody/);
  if (interruption === "revoked") {
    expect(closing).toBeDefined();
    await closing;
    expect(fs.existsSync(database.path)).toBe(true);
  }
});

it("reclaims eligible ready cron run rows with tightened policy, rejects invalid ones, and avoids recreating deleted rows", async () => {
  const resumeId = "resume-target";
  const rev = "rev-1";
  const now = Date.now();
  const baseKey = "agent:main:cron:resume-valid";
  const runKey = `${baseKey}:run:${resumeId}`;
  replaceSessionEntrySync(
    { agentId: "main", env: state.env, sessionKey: baseKey },
    {
      sessionId: "base-sess",
      updatedAt: 50,
      label: "Renamed",
      permissionMode: "read-only",
      communication: { send: "ask", receive: "never" },
    },
  );
  const database = openOpenClawAgentDatabase({ agentId: "main", env: state.env });
  for (const basePersisted of [false, true] as const) {
    replaceSessionEntrySync(
      { agentId: "main", env: state.env, sessionKey: runKey },
      {
        sessionId: resumeId,
        updatedAt: 100,
        lifecycleRevision: rev,
        permissionMode: "workspace",
        communication: { send: "never", receive: "ask" },
        cliSessionBindings: { "claude-cli": { sessionId: "cli-1" } },
        cronRunContinuation: { lifecycleRevision: rev, phase: "ready", basePersisted },
      },
    );
    const prepared = await withoutHostSql(() =>
      prepareCronSession({
        cfg: { session: { reset: { mode: "none" } } },
        agentId: "main",
        sessionKey: baseKey,
        nowMs: now,
        forceNew: true,
        resumeSessionId: resumeId,
      }),
    );
    expect(prepared.isNewSession).toBe(false);
    expect(prepared.sessionEntry).toMatchObject({
      sessionId: resumeId,
      lifecycleRevision: rev,
      label: "Renamed",
      permissionMode: "read-only",
      cliSessionBindings: { "claude-cli": { sessionId: "cli-1" } },
      communication: { send: "never", receive: "never" },
    });
    expect(prepared.sessionEntry.cronRunContinuation).toBeUndefined();
    const continuation = createCronRunContinuationSession({
      cronSession: { ...prepared, lifecycleRevision: rev },
      runSessionKey: runKey,
      sandbox: "required",
    });
    await continuation.initialize();
    expect(await loadCronSessionEntryLatest(database.path, runKey)).toMatchObject({
      sessionId: resumeId,
      permissionMode: "read-only",
      sandbox: "required",
      cronRunContinuation: { lifecycleRevision: rev, phase: "running" },
    });
  }

  replaceSessionEntrySync(
    { agentId: "main", env: state.env, sessionKey: runKey },
    {
      sessionId: resumeId,
      updatedAt: 100,
      lifecycleRevision: rev,
      cronRunContinuation: { lifecycleRevision: rev, phase: "ready", basePersisted: false },
    },
  );
  const racePrepared = await withoutHostSql(() =>
    prepareCronSession({
      cfg: { session: { reset: { mode: "none" } } },
      agentId: "main",
      sessionKey: baseKey,
      nowMs: now,
      forceNew: true,
      resumeSessionId: resumeId,
    }),
  );
  runOpenClawAgentWriteTransaction((db) => deleteSessionEntryRows(db, runKey), {
    agentId: "main",
    env: state.env,
  });
  sessionChanges.invalidate({
    sessionKey: runKey,
    storePath: database.path,
    factsInvalidated: true,
  });
  await expect(
    createCronRunContinuationSession({
      cronSession: { ...racePrepared, lifecycleRevision: rev },
      runSessionKey: runKey,
    }).initialize(),
  ).rejects.toThrow();
  expect(await loadCronSessionEntryLatest(database.path, runKey)).toBeUndefined();

  const invalid: Array<[string, Record<string, unknown> | undefined]> = [
    ["missing", undefined],
    [
      "archived",
      {
        sessionId: resumeId,
        updatedAt: 1,
        archivedAt: 2,
        cronRunContinuation: { lifecycleRevision: rev, phase: "ready", basePersisted: false },
      },
    ],
    [
      "running",
      {
        sessionId: resumeId,
        updatedAt: 1,
        cronRunContinuation: { lifecycleRevision: rev, phase: "running", basePersisted: false },
      },
    ],
    [
      "continuing",
      {
        sessionId: resumeId,
        updatedAt: 1,
        cronRunContinuation: { lifecycleRevision: rev, phase: "continuing", basePersisted: false },
      },
    ],
    [
      "owned",
      {
        sessionId: resumeId,
        updatedAt: 1,
        cronRunContinuation: {
          lifecycleRevision: rev,
          phase: "ready",
          basePersisted: false,
          ownerRunId: "other",
        },
      },
    ],
    [
      "mismatched",
      {
        sessionId: "wrong-id",
        updatedAt: 1,
        cronRunContinuation: { lifecycleRevision: rev, phase: "ready", basePersisted: false },
      },
    ],
  ];
  for (const [label, row] of invalid) {
    const key = `agent:main:cron:resume-invalid-${label}`;
    if (row) {
      replaceSessionEntrySync(
        { agentId: "main", env: state.env, sessionKey: `${key}:run:${resumeId}` },
        row as never,
      );
    }
    const input = {
      cfg: { session: { reset: { mode: "none" as const } } },
      agentId: "main",
      sessionKey: key,
      nowMs: now,
      forceNew: true,
      resumeSessionId: resumeId,
    };
    await expect(prepareCronSession({ ...input, requireResume: true }), label).rejects.toThrow(
      "The interrupted automation session is unavailable",
    );
    const fresh = await prepareCronSession(input);
    expect(fresh.isNewSession, label).toBe(true);
    expect(fresh.sessionEntry.sessionId, label).not.toBe(resumeId);
  }
});

it("resumes an interrupted cron run with the authority it left off with", async () => {
  const resumeId = "resume-authority";
  const rev = "rev-authority";
  const baseKey = "agent:main:cron:resume-authority";
  const runKey = `${baseKey}:run:${resumeId}`;
  const toolPolicy = {
    inheritedToolPolicyVersion: 1 as const,
    inheritedToolPolicySource: "sender" as const,
    inheritedToolAllow: ["read", "exec"],
    inheritedToolDeny: ["gateway"],
    delegatedToolPolicy: {
      requesterSessionKey: "agent:main:main",
      targetAgentId: "main",
      deny: ["gateway"],
      requesterDeny: ["gateway"],
    },
  };
  replaceSessionEntrySync(
    { agentId: "main", env: state.env, sessionKey: baseKey },
    { sessionId: "base-authority", updatedAt: 50, thinkingLevel: "high" },
  );
  replaceSessionEntrySync(
    { agentId: "main", env: state.env, sessionKey: runKey },
    {
      sessionId: resumeId,
      updatedAt: 100,
      lifecycleRevision: rev,
      thinkingLevel: "high",
      permissionMode: "read-only",
      sandbox: "required",
      elevatedLevel: "full",
      sendPolicy: "allow",
      spawnedCwd: "/elsewhere",
      ...toolPolicy,
      cronRunContinuation: { lifecycleRevision: rev, phase: "ready", basePersisted: false },
    },
  );
  const prepared = await withoutHostSql(() =>
    prepareCronSession({
      cfg: { session: { reset: { mode: "none" } } },
      agentId: "main",
      sessionKey: baseKey,
      nowMs: Date.now(),
      forceNew: true,
      resumeSessionId: resumeId,
      requireResume: true,
    }),
  );
  expect(prepared.isNewSession).toBe(false);
  expect(prepared.sessionEntry).toMatchObject({
    sessionId: resumeId,
    lifecycleRevision: rev,
    thinkingLevel: "high",
    permissionMode: "read-only",
    sandbox: "required",
    ...toolPolicy,
  });
  expect(prepared.sessionEntry.elevatedLevel).toBeUndefined();
  expect(prepared.sessionEntry.sendPolicy).toBeUndefined();
  expect(prepared.sessionEntry.spawnedCwd).toBeUndefined();
});

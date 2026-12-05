import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import {
  replaceSessionEntry,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import { memorySessionActorOwners } from "../../config/sessions/session-actor-memory-owner.js";
import * as sessionReaders from "../../config/sessions/session-transcript-worker-runtime.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { resolveIncognitoOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { cleanupSessionStateForTest } from "../../test-utils/session-state-cleanup.js";
import {
  resolveSandboxRuntimeStatusesInWorker,
  withSandboxRuntimeStatusInWorker,
} from "./runtime-status.js";

afterEach(() => {
  vi.restoreAllMocks();
  memorySessionActorOwners.reset();
});

it("applies the run session's own-row grant in the batch read as in the singular read", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const cfg: OpenClawConfig = { agents: { defaults: { sandbox: { mode: "off" } } } };
    setRuntimeConfigSnapshot(cfg);
    const sessionKey = "agent:main:main";
    await upsertSessionEntryCore(
      { agentId: "main", sessionKey, env: state.env },
      {
        sessionId: "main-session",
        updatedAt: 1,
        sandbox: "required",
        createdActor: { type: "human", source: "profile", id: "guest" },
      },
    );
    // A direct message sharing the main session classifies under this rowless peer key.
    const request = {
      cfg,
      agentId: "main",
      sessionKey,
      classificationSessionKey: "agent:main:telegram:default:direct:guest-peer",
    };
    const source = { env: state.env, cwd: state.workspaceDir, assertCurrent() {} };
    const single = await withSandboxRuntimeStatusInWorker(request, source, async (s) => s);
    const [batch] = await resolveSandboxRuntimeStatusesInWorker([request], source);
    expect(single).toMatchObject({
      sandboxed: true,
      sandboxRequired: true,
      isolationSubject: { kind: "profile", profileId: "guest" },
    });
    expect(batch).toEqual(single);
  });
});

it("classifies native-read rows in the batch read as in the singular read", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const cfg: OpenClawConfig = { agents: { defaults: { sandbox: { mode: "all" } } } };
    setRuntimeConfigSnapshot(cfg);
    const storePath = resolveIncognitoOpenClawAgentSqlitePath({ agentId: "main", env: state.env });
    const present = "agent:main:dashboard:incognito-present";
    await replaceSessionEntry(
      { agentId: "main", sessionKey: present, storePath, env: state.env },
      { sessionId: "present", updatedAt: 1, incognito: true, sandboxMode: "off" },
    );
    const requests = [
      // Incognito store path with a memory owner.
      { cfg: { ...cfg, session: { store: storePath } }, agentId: "main", sessionKey: present },
      // Incognito key whose memory owner was never created.
      { cfg, agentId: "main", sessionKey: "agent:main:dashboard:incognito-absent" },
    ];
    const source = { env: state.env, cwd: state.workspaceDir, assertCurrent() {} };
    const single = await Promise.all(
      requests.map((request) => withSandboxRuntimeStatusInWorker(request, source, async (s) => s)),
    );
    const batch = await resolveSandboxRuntimeStatusesInWorker(requests, source);
    expect(single).toMatchObject([{ sandboxed: false }, { sandboxed: true }]);
    expect(batch).toEqual(single);
  });
});

it("reads every durable row after every store is admitted, next to an incognito row", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const config = (store: string): OpenClawConfig => ({
      session: { store },
      agents: { defaults: { sandbox: { mode: "all" } } },
    });
    const firstStore = state.statePath("batch-first.sqlite");
    const secondStore = state.statePath("batch-second.sqlite");
    const incognitoStore = resolveIncognitoOpenClawAgentSqlitePath({
      agentId: "main",
      env: state.env,
    });
    const incognitoKey = "agent:main:dashboard:incognito-batch";
    const durable = [
      { storePath: firstStore, sessionKey: "agent:main:batch-first" },
      { storePath: secondStore, sessionKey: "agent:main:batch-second" },
    ];
    for (const { storePath, sessionKey } of durable) {
      await upsertSessionEntryCore(
        { agentId: "main", sessionKey, storePath, env: state.env },
        { sessionId: sessionKey, updatedAt: 1, sandboxMode: "off" },
      );
    }
    // Settle setup owners before observing reads, including their WAL maintenance.
    await cleanupSessionStateForTest({ stateDir: state.stateDir, rootPath: state.root });
    await replaceSessionEntry(
      { agentId: "main", sessionKey: incognitoKey, storePath: incognitoStore, env: state.env },
      { sessionId: "incognito", updatedAt: 1, incognito: true, sandboxMode: "off" },
    );
    const entered = createDeferredCore();
    const resume = createDeferredCore();
    const admit = sessionReaders.withSessionHistoryWorkerDatabase;
    let delayed = false;
    vi.spyOn(sessionReaders, "withSessionHistoryWorkerDatabase").mockImplementation(
      async (options, consume, lane) => {
        if (!delayed && options.path === secondStore) {
          delayed = true;
          entered.resolve();
          await resume.promise;
        }
        return admit(options, consume, lane);
      },
    );
    const statuses = resolveSandboxRuntimeStatusesInWorker(
      [
        { cfg: config(firstStore), agentId: "main", sessionKey: durable[0]!.sessionKey },
        { cfg: config(incognitoStore), agentId: "main", sessionKey: incognitoKey },
        { cfg: config(secondStore), agentId: "main", sessionKey: durable[1]!.sessionKey },
      ],
      { env: state.env, assertCurrent() {} },
    );
    await entered.promise;
    // The first store's row changes while the second store's admission waits.
    const foreign = new DatabaseSync(firstStore);
    try {
      const update = foreign
        .prepare(
          "UPDATE session_nodes SET entry_json = json_remove(entry_json, '$.sandboxMode') WHERE session_key = ?",
        )
        .run(durable[0]!.sessionKey);
      expect(update.changes).toBe(1);
    } finally {
      foreign.close();
    }
    resume.resolve();
    await expect(statuses).resolves.toMatchObject([
      { sandboxed: true },
      { sandboxed: false },
      { sandboxed: false },
    ]);
  });
});

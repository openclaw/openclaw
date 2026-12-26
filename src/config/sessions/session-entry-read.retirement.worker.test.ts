import { expect, vi } from "vitest";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../../test/helpers/promise.js";
import { sessionChanges } from "../../sessions/session-row-changes.js";
import { resolveOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import { runOpenClawAgentWriteAdmission } from "../../state/openclaw-agent-write-admission.js";
import { writeSessionEntry } from "./session-accessor.sqlite-entry-store.js";
import { test } from "./session-entry-fixture.test-support.js";
import {
  readSessionEntriesFromStoreInWorker,
  withSessionEntriesFromStoresInWorker,
} from "./session-entry-read-runtime.js";
import { SessionTranscriptProjectionUnavailableError } from "./session-transcript-projection-error.js";
import {
  sessionStoreLane,
  withSessionHistoryWorkerReadCandidates,
} from "./session-transcript-worker-resources.js";

test.for(["refusal", "eviction"] as const)(
  "settles ordered exact-entry %s without waiting on the following writer",
  async (settlement, { store }) => {
    const { database, options, sessionKey, input: readInput } = store;
    const entry = { sessionId: "ordered-retirement-session", updatedAt: 1 };
    writeSessionEntry(database, sessionKey, entry);
    sessionChanges.invalidate({ sessionKey, storePath: database.path, factsInvalidated: true });
    let following: Promise<string> | undefined;
    let reads = 0;
    using mocks = new DisposableStack();
    const { pool } = sessionStoreLane;
    const run = pool.run.bind(pool);
    mocks.use(vi.spyOn(pool, "canCloseNativeResources").mockReturnValue(false));
    mocks.use(
      vi.spyOn(pool, "run").mockImplementation(async (input, controls) => {
        const request = typeof input === "function" ? await input() : input;
        if (request.kind !== "session-exact-entries") {
          return run(request, controls);
        }
        reads += 1;
        if (settlement === "eviction") {
          await run(request, controls);
        }
        return settlement === "refusal"
          ? { ok: false, error: { kind: "projection", sessionId: entry.sessionId } }
          : {
              ok: true,
              value: {
                kind: "session-exact-entries",
                entries: [{ sessionKey, entry }],
                lifecycleTimestamps: {},
              },
              closedHistoryDatabase: request.database,
            };
      }),
    );
    const consume = vi.fn();
    const reading = withSessionEntriesFromStoresInWorker(
      [{ ...readInput, projection: "list" }],
      ([read]) => {
        consume();
        return read!.result.entries[0]?.entry;
      },
      {
        ordered: true,
        onReadAdmitted: () => {
          following = runOpenClawAgentWriteAdmission(options, () => "following writer");
        },
      },
    );
    try {
      const outcome = await reading.catch((error: unknown) => error);
      if (settlement === "refusal") {
        expect(outcome).toBeInstanceOf(SessionTranscriptProjectionUnavailableError);
        expect(consume).not.toHaveBeenCalled();
      } else {
        expect(outcome).toEqual(entry);
        expect(consume).toHaveBeenCalledOnce();
      }
      expect(reads).toBe(1);
      await expect(following).resolves.toBe("following writer");
    } finally {
      await Promise.allSettled([reading, following]);
    }
  },
);

test.skipIf(sessionStoreLane.pool.getSnapshot().maxWorkers < 2)(
  "reuses store workers after missing-store eviction during inventory discovery",
  async ({ state, signal, skip }) => {
    const { env } = state;
    const agentId = "empty";
    const storePath = resolveOpenClawAgentSqlitePath({ agentId, env });
    const lookup = () =>
      readSessionEntriesFromStoreInWorker({
        agentId,
        storePath,
        env,
        sessionKeys: ["agent:empty:main"],
      });
    const { pool } = sessionStoreLane;
    expect((await lookup()).entries).toEqual([]);
    if (!pool.canCloseNativeResources()) {
      skip("This runtime requires retirement to close native readers");
    }
    const admitted = createDeferred();
    const release = createDeferred();
    const run = pool.run.bind(pool);
    using dispatch = vi.spyOn(pool, "run");
    dispatch.mockImplementationOnce((prepare, options) =>
      run(async () => {
        const request = typeof prepare === "function" ? await prepare() : prepare;
        expect(request.kind).toBe("session-target-inventory");
        admitted.resolve();
        await release.promise;
        return request;
      }, options),
    );
    const rotate = pool.rotate.bind(pool);
    using retirement = vi.spyOn(pool, "rotate").mockImplementation(() => {
      release.resolve();
      return rotate();
    });
    using close = vi.spyOn(pool, "closeResources");
    const discovery = withSessionHistoryWorkerReadCandidates(
      [],
      (owner) =>
        owner.readTargetInventory({
          config: {},
          env,
          selection: "known-owners",
          agentIds: [],
          paths: new Map(),
          registeredDatabases: [],
        }),
      sessionStoreLane,
    );
    try {
      await awaitGateBeforeSettlement(admitted.promise, discovery, "Discovery did not start");
      expect((await withinTest(lookup(), signal)).entries).toEqual([]);
      expect(retirement).not.toHaveBeenCalled();
      expect(close).toHaveBeenCalledWith(JSON.stringify([{ path: storePath }]));
    } finally {
      release.resolve();
      await discovery;
    }
    const created = pool.getSnapshot().workersCreated;
    expect((await lookup()).entries).toEqual([]);
    expect(pool.getSnapshot().workersCreated).toBe(created);
  },
);

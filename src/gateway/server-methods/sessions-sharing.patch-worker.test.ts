import { Worker } from "node:worker_threads";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, expect, it, vi } from "vitest";
import { captureRuntimeConfigAsyncReader } from "../../config/io.runtime.js";
import { deleteSessionEntryRows } from "../../config/sessions/session-accessor.sqlite-entry-store.js";
import {
  loadSessionEntry,
  replaceSessionEntrySync,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.sqlite-entry.js";
import * as entryPatch from "../../config/sessions/session-entry-patch.js";
import { readSessionMembersInWorker } from "../../config/sessions/session-sharing-store.js";
import * as admission from "../../infra/sqlite-worker-operation-admission.js";
import { sqliteWorkerOwnerProbe } from "../../infra/sqlite-worker-owner-probe.test-support.js";
import * as lifecycle from "../../sessions/session-controller.lifecycle.js";
import {
  closeOpenClawAgentDatabasesAsync,
  runOpenClawAgentWriteTransaction,
} from "../../state/openclaw-agent-db.js";
import { observeMainThreadSql } from "../../test-utils/main-thread-sql-spies.test-support.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { getSessionRowProjection } from "../session-row-projection-access.js";
import { resolveSessionMutationAuthorization } from "../session-sharing.js";
import { initializeSessionReadContext } from "./sessions-read-cache.test-support.js";
import { sessionSharingHandlers } from "./sessions-sharing.js";
import { identifiedClient, sessionSharingTestContext } from "./sessions-sharing.test-support.js";
import type { RespondFn } from "./types.js";

afterEach(() => vi.restoreAllMocks());

type PatchAction = "visibility" | "publicShare";

function withFixture(run: (value: Awaited<ReturnType<typeof fixture>>) => Promise<void>) {
  return withOpenClawTestState({ scenario: "minimal" }, async () => run(await fixture()));
}

async function fixture() {
  await captureRuntimeConfigAsyncReader()();
  const scope = { agentId: "main", sessionKey: "agent:main:sharing-patch-worker" };
  const sessionId = "sharing-patch-worker";
  await upsertSessionEntryCore(scope, {
    sessionId,
    updatedAt: 1,
    createdActor: { type: "human", source: "profile", id: "owner" },
  });
  await closeOpenClawAgentDatabasesAsync();
  const client = identifiedClient("owner");
  const context = sessionSharingTestContext(vi.fn());
  await initializeSessionReadContext(context);
  return {
    scope,
    sessionId,
    client,
    context,
    async call(
      action: PatchAction,
      patch: Record<string, unknown> = action === "visibility"
        ? { visibility: "draft" }
        : { enabled: true },
      respond = vi.fn<RespondFn>(),
    ) {
      const method = `session.${action}.set` as const;
      const params = {
        ...scope,
        ...(method === "session.publicShare.set" ? { expectedSessionId: sessionId } : {}),
        ...patch,
      };
      await getSessionRowProjection(context)!.prepareSelection();
      const { authorization, error } = resolveSessionMutationAuthorization({
        client,
        context,
        method,
        requestParams: params,
      });
      expect(error).toBeNull();
      await sessionSharingHandlers[method]!({
        req: { type: "req", id: "sharing-patch", method, params },
        params,
        client,
        context,
        isWebchatConnect: () => true,
        sessionMutationAuthorization: authorization,
        respond,
      });
      return respond;
    },
  };
}

it("publishes sharing changes without caller-thread SQLite", () =>
  withFixture(async (f) => {
    const sql = observeMainThreadSql();
    try {
      for (const visibility of ["draft", "shared"]) {
        const response = await f.call("visibility", { visibility });
        const expected = { ok: true, sessionKey: f.scope.sessionKey, visibility };
        expect(response).toHaveBeenCalledWith(true, expected, undefined);
        expect((await readSessionMembersInWorker(f.scope)).entry?.visibility).toBe(visibility);
      }
      for (const enabled of [true, true, false]) {
        const response = await f.call("publicShare", { enabled });
        expect(response.mock.calls[0]?.[0]).toBe(true);
        const stored = (await readSessionMembersInWorker(f.scope)).entry?.publicShare;
        expect(stored).toEqual(
          enabled
            ? expect.objectContaining({ sessionId: f.sessionId, id: expect.any(String) })
            : undefined,
        );
      }
      sql.expectIdle();
    } finally {
      sql.restore();
    }
  }));

it("rolls back session.visibility.set when sharing is disabled at the worker commit grant", () =>
  withFixture(async (f) => {
    const before = await readSessionMembersInWorker(f.scope);
    let reachedCommit = false;
    sqliteWorkerOwnerProbe.admission(admission, (request, grant, admit) => {
      if (
        request.stage === "commit" &&
        isRecord(request.facts) &&
        isRecord(request.facts.publication) &&
        request.facts.publication.kind === "session-entry-patch-committed"
      ) {
        reachedCommit = true;
        f.context.getRuntimeConfig().session = { sharing: { drafts: false } };
      }
      admit(request, grant);
    });
    await expect(f.call("visibility")).rejects.toThrow();
    expect(reachedCommit).toBe(true);
    expect(await readSessionMembersInWorker(f.scope)).toEqual(before);
    expect(f.context.broadcast).not.toHaveBeenCalled();
  }));

it("keeps the chat locked when its worker dies at the commit grant", () =>
  withFixture(async (f) => {
    await readSessionMembersInWorker(f.scope);
    let stopWriter: (() => Promise<number>) | undefined;
    // oxlint-disable-next-line typescript/unbound-method -- The spy calls it with the original worker.
    const post = Worker.prototype.postMessage;
    vi.spyOn(Worker.prototype, "postMessage").mockImplementation(function (
      this: Worker,
      message: unknown,
      transfer,
    ) {
      if (isRecord(message) && message.operationAdmission) {
        stopWriter = () => this.terminate();
      }
      return post.call(this, message, transfer);
    });
    const stopped: Promise<number>[] = [];
    sqliteWorkerOwnerProbe.admission(admission, (request, grant, admit) => {
      if (
        request.stage === "commit" &&
        isRecord(request.facts) &&
        isRecord(request.facts.publication) &&
        request.facts.publication.kind === "session-entry-patch-committed"
      ) {
        stopped.push(stopWriter!());
      }
      admit(request, grant);
    });
    await expect(f.call("visibility")).rejects.toMatchObject({ code: "outcome-unknown" });
    expect(stopped).toHaveLength(1);
    await Promise.all(stopped);
    await expect(f.call("visibility", { visibility: "shared" })).rejects.toThrow(
      "Session access facts are unavailable",
    );
  }));

it.each(["revoked grant", "deleted row", "replaced generation"] as const)(
  "withholds a committed public-share token if %s authority is revoked during lifecycle cleanup",
  (revoked) =>
    withFixture(async (f) => {
      await readSessionMembersInWorker(f.scope);
      const run = lifecycle.runSessionMutation;
      let acknowledgedShareId: string | undefined;
      vi.spyOn(lifecycle, "runSessionMutation").mockImplementationOnce(async (params) => {
        const result = await run(params);
        const committed = (await readSessionMembersInWorker(f.scope)).entry?.publicShare;
        expect(committed?.sessionId).toBe(f.sessionId);
        acknowledgedShareId = committed?.id;
        if (revoked === "deleted row") {
          runOpenClawAgentWriteTransaction(
            (database) => deleteSessionEntryRows(database, f.scope.sessionKey),
            f.scope,
          );
        } else {
          await upsertSessionEntryCore(
            f.scope,
            revoked === "revoked grant"
              ? { publicShare: undefined }
              : { sessionId: "replacement-session" },
          );
        }
        return result;
      });
      const respond = vi.fn<RespondFn>();
      const refusal = {
        "revoked grant": "session publication changed before sharing response",
        "deleted row": "Session access facts are unavailable",
        "replaced generation": "Session access facts are unavailable",
      }[revoked];
      await expect(f.call("publicShare", undefined, respond)).rejects.toThrow(refusal);
      expect(acknowledgedShareId).toEqual(expect.any(String));
      expect(respond).not.toHaveBeenCalled();
      const entry = loadSessionEntry(f.scope);
      if (revoked === "deleted row") {
        expect(entry).toBeUndefined();
      } else if (revoked === "revoked grant") {
        expect(entry).toMatchObject({ sessionId: f.sessionId });
        expect(entry).not.toHaveProperty("publicShare");
      } else if (revoked === "replaced generation") {
        expect(entry).toMatchObject({ sessionId: "replacement-session" });
      }
    }),
);

it.each(["visibility", "publicShare"] as const)(
  "refuses session.%s.set after a session reset between preparation and commit",
  (action) =>
    withFixture(async (f) => {
      const patch = entryPatch.patchSessionEntryInWorker;
      vi.spyOn(entryPatch, "patchSessionEntryInWorker").mockImplementation((params) =>
        patch({
          ...params,
          async prepare(snapshot) {
            const prepared = await params.prepare(snapshot);
            const replacement = { ...loadSessionEntry(f.scope)!, sessionId: "replacement-session" };
            replaceSessionEntrySync(f.scope, replacement);
            return prepared;
          },
        }),
      );
      await expect(f.call(action)).rejects.toThrow();
      const entry = loadSessionEntry(f.scope);
      expect(entry).toMatchObject({
        sessionId: "replacement-session",
        createdActor: { id: "owner" },
      });
      expect(entry).not.toHaveProperty("visibility");
      expect(entry).not.toHaveProperty("publicShare");
      expect(f.context.broadcast).not.toHaveBeenCalled();
    }),
);

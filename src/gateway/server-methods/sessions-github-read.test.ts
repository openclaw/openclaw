import { expectDefined } from "@openclaw/normalization-core";
import { WorkerTaskError } from "@openclaw/worker-runtime";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SessionGitHubStatusResult } from "../../../packages/gateway-protocol/src/schema/session-github-publication.js";
import { awaitGateBeforeSettlement, withinTest } from "../../../test/helpers/promise.js";
import { createEnteredGate } from "../../agents/entered-gate.test-support.js";
import { clearGitHubCredentialVerificationCache } from "../../agents/github-oauth-client.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import { SessionSharingAuthorityUnknownError } from "../../config/sessions/session-accessor.sqlite-entry-cache-publication-state.js";
import { sessionStoreLane } from "../../config/sessions/session-transcript-worker-resources.js";
import { createDeferredCore } from "../../shared/deferred.js";
import * as stateWriter from "../../state/openclaw-state-worker-owner.js";
import type { UserGitHubConnection } from "../../state/user-github-connections.js";
import { updateUserGitHubConnection } from "../../state/user-github-connections.test-support.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { restoreTimersMocksAndEnvs } from "../../test-utils/mock-cleanup.js";
import { requestCurrentGitHubOAuthRefresh } from "../github-oauth-lifecycle.js";
import { personalGitHubStatusAsync as personalGitHubStatus } from "../github-personal-status.js";
import * as publicationAvailability from "../github-publication-availability.js";
import { SessionMutationFactsUnavailableError } from "../session-sharing-preparation.js";
import * as sessionSharingRead from "../session-sharing-target-read.js";
import { SessionStoreUnavailableError } from "../session-utils-store-error.js";
import * as publicationRead from "./github-personal-authorization.js";
import {
  expectFailure,
  expectReply,
  mockPublicationIdentity,
  optionsResult,
  publisher,
  receipt,
  sessionId,
  sessionKey,
  withHeldReceipt,
  withReadFixture,
  type ReadFixture,
} from "./sessions-github-read.test-support.js";

const mocks = vi.hoisted(() => ({ runCommandBuffered: vi.fn() }));
vi.mock("../../process/exec.js", () => ({ runCommandBuffered: mocks.runCommandBuffered }));
vi.mock("../../agents/tools/gateway-caller-context.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/tools/gateway-caller-context.js")>()),
  getGatewayToolCallerIdentity: () => undefined,
}));
vi.mock("../github-oauth-lifecycle.js", () => ({
  requestCurrentGitHubOAuthRefresh: vi.fn(async () => {}),
}));

beforeEach(() => {
  clearGitHubCredentialVerificationCache();
  mockPublicationIdentity();
});
afterEach(restoreTimersMocksAndEnvs);

const detectedPublisher = { ...publisher, source: "system-detected" };
const disconnected = { personal: expect.objectContaining({ state: "disconnected" }) };
type Respond = ReturnType<typeof vi.fn>;
const ownerOf = (fixture: ReadFixture) =>
  expectDefined(fixture.client.authenticatedUserProfile, "reader profile").profileId;
const saveConnection = (owner: string, connection: UserGitHubConnection) =>
  updateUserGitHubConnection(
    owner,
    () => connection,
    () => {},
  );
const expectOptions = (respond: Respond, overrides: Record<string, unknown> = {}) =>
  expectReply(respond, optionsResult(overrides));
const expectPartialReply = (respond: Respond, result: Record<string, unknown>) =>
  expectReply(respond, expect.objectContaining(result));
function useRealIdentity(token?: string) {
  vi.mocked(publicationAvailability.prepareCurrentGitHubPublicationOptionsIdentity).mockRestore();
  vi.stubEnv("GH_TOKEN", token);
  vi.stubEnv("GITHUB_TOKEN", undefined);
}
const commandResult = (token = "", code = 0) => ({
  stdout: Buffer.from(token),
  stderr: Buffer.alloc(0),
  code,
  termination: "exit" as const,
});
const accountResponse = (id = 7, login = "shared-bot") =>
  Response.json({ id, login, avatar_url: null });
function githubConnection(
  profileId: string,
  login: string,
  refreshToken: string,
  now = Date.now(),
) {
  return {
    version: 1,
    generation: "d1b37521-a10c-482c-a1d9-ce1390ccbf89",
    selection: {
      kind: "connected",
      profileId,
      accountId: 42,
      login,
      refreshToken,
      accessExpiresAtMs: now + 3_600_000,
      refreshExpiresAtMs: now + 86_400_000,
      scopes: ["repo"],
    },
  } satisfies UserGitHubConnection;
}
const withPersonalReadFixture = (run: Parameters<typeof withReadFixture>[0]) =>
  withReadFixture(run, { personal: true });

it.each([
  {
    name: "worker overload",
    error: new WorkerTaskError("worker task capacity reached", "overloaded"),
    expected: { message: "The Gateway is busy; retry shortly", retryable: true },
  },
  {
    name: "a worker timeout",
    error: new WorkerTaskError("worker task timed out", "timeout"),
    expected: { retryable: true },
  },
  {
    name: "unready session facts",
    error: new SessionMutationFactsUnavailableError(),
    expected: { message: expect.stringContaining("retry after"), retryable: true },
  },
  {
    name: "locked session storage",
    error: Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" }),
    expected: { retryable: true },
  },
  {
    name: "a busy session store during discovery",
    error: new SessionStoreUnavailableError("main", "read-failed", {
      name: "SqliteError",
      message: "database is locked",
      code: "SQLITE_BUSY",
    }),
    expected: { message: expect.stringContaining("SQLITE_BUSY"), retryable: true },
  },
  {
    name: "an uncertain session write",
    error: new SessionMutationFactsUnavailableError({
      cause: new SessionSharingAuthorityUnknownError(),
    }),
    expected: { message: expect.stringContaining("restart the Gateway"), retryable: false },
  },
])("reports $name as unavailable and answers the next read", async ({ error, expected }) => {
  await withReadFixture(
    async (fixture) => {
      const sharing = vi
        .spyOn(sessionSharingRead, "prepareSessionSharingRead")
        .mockRejectedValue(error);
      for (const read of [fixture.options, fixture.status]) {
        expectFailure(await read(), { code: "UNAVAILABLE", ...expected });
      }
      expect(sharing).toHaveBeenCalledTimes(2);
      sharing.mockRestore();
      expect(await fixture.options()).toHaveBeenCalledExactlyOnceWith(true, expect.any(Object));
    },
    { personal: true, scopes: ["operator.read"], others: "invited" },
  );
});

it("reads cold personal options while writer dispatch is unavailable", async () => {
  await withPersonalReadFixture(async (fixture) => {
    fixture.personalConnectionStatus.mockImplementation(fixture.personalLifecycle.status);
    const writer = vi.spyOn(stateWriter, "getOpenClawStateWorkerOwner").mockImplementation(() => {
      throw new Error("Writer dispatch unavailable");
    });
    try {
      const respond = await fixture.options();
      expect(respond).toHaveBeenCalledExactlyOnceWith(true, optionsResult(disconnected));
    } finally {
      writer.mockRestore();
    }
  });
});

it.each([
  { httpStatus: 401, reason: "unavailable" },
  { httpStatus: 429, reason: "rate_limited" },
  { httpStatus: 503, reason: "unverified" },
])(
  "reports $reason without discarding personal account options",
  async ({ httpStatus, reason }) => {
    useRealIdentity();
    mocks.runCommandBuffered
      .mockReset()
      .mockResolvedValue(commandResult(`synthetic-options-${reason}`));
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: httpStatus }));
    await withPersonalReadFixture(async (fixture) => {
      const respond = await fixture.options();
      expectOptions(respond, { ...disconnected, shared: null, sharedUnavailableReason: reason });
      expect(fixture.personalConnectionStatus).toHaveBeenCalledOnce();
      expect(fixture.requestForSession).not.toHaveBeenCalled();
    });
  },
);

it.for(["token", "native"] as const)(
  "serves stale options while %s authentication refreshes without waiting",
  async (source, { signal }) => {
    useRealIdentity(source === "token" ? "synthetic-options-stale-token" : undefined);
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
    vi.spyOn(performance, "now").mockImplementation(() => Date.now());
    const credentialRefresh = createDeferredCore<Response>();
    const nativeRefresh = createDeferredCore<ReturnType<typeof commandResult>>();
    const entered = createDeferredCore();
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(accountResponse());
    if (source === "token") {
      fetchMock.mockResolvedValueOnce(accountResponse()).mockReturnValue(credentialRefresh.promise);
    } else {
      mocks.runCommandBuffered
        .mockReset()
        .mockResolvedValueOnce(commandResult("synthetic-options-native-expired"))
        .mockImplementation(() => {
          entered.resolve();
          return nativeRefresh.promise;
        });
    }
    await withReadFixture(async (fixture) => {
      await fixture.options();
      now.mockReturnValue(61_001);
      const request = fixture.options();
      try {
        if (source === "native") {
          await withinTest(entered.promise, signal);
        }
        const stale =
          source === "native"
            ? await awaitGateBeforeSettlement(
                request,
                nativeRefresh.promise,
                "Warm options waited for native authentication",
              )
            : await withinTest(request, signal);
        expectPartialReply(stale, {
          stale: true,
          shared: detectedPublisher,
        });
        if (source === "token") {
          expect(fetchMock).toHaveBeenCalledTimes(2);
          fixture.disconnect();
          expect((await fixture.options()).mock.calls[0]?.[0]).toBe(false);
        }
      } finally {
        credentialRefresh.resolve(accountResponse());
        nativeRefresh.resolve(commandResult("", 1));
        await request;
      }
      if (source === "native") {
        expectPartialReply(await fixture.options(), {
          shared: null,
          sharedUnavailableReason: "unavailable",
        });
      }
    });
  },
);

it("lets dispatched discovery settle without retiring the worker at the options deadline", async () => {
  await withReadFixture(async (fixture) => {
    const settled = createDeferredCore<boolean>();
    const pool = sessionStoreLane.pool;
    const run = pool.run.bind(pool);
    const worker = vi.spyOn(pool, "run");
    const load = publicationAvailability.prepareGitHubPublicationSession;
    vi.spyOn(publicationAvailability, "prepareGitHubPublicationSession").mockImplementationOnce(
      (...args) => {
        worker.mockImplementationOnce((input, options) =>
          run(input, {
            ...options,
            transferList: () => {
              queueMicrotask(() => vi.advanceTimersByTime(5_000));
              return [];
            },
            onExecutionSettled: ({ retired }) => settled.resolve(retired),
          }),
        );
        return load(...args);
      },
    );
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const response = await fixture.options();
      expect(await settled.promise).toBe(false);
      expect(response).toHaveBeenCalledExactlyOnceWith(
        false,
        undefined,
        expect.objectContaining({ code: "UNAVAILABLE", retryable: true }),
        expect.objectContaining({ githubOptionsPending: "session" }),
      );
      expect(fixture.latestShared).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

it("dispatches only the fresh GitHub options read after all queued callers time out", async () => {
  await withReadFixture(async (fixture) => {
    const held = createEnteredGate();
    const pool = sessionStoreLane.pool;
    const run = pool.run.bind(pool);
    const dispatched: number[] = [];
    const both = createDeferredCore();
    const fresh = createDeferredCore();
    const prepare = publicationRead.prepareGitHubPublicationOptionsRead;
    const readers = vi
      .spyOn(publicationRead, "prepareGitHubPublicationOptionsRead")
      .mockImplementation((...args) => {
        const read = prepare(...args);
        if (readers.mock.calls.length === 2) {
          both.resolve();
        } else if (readers.mock.calls.length === 3) {
          fresh.resolve();
        }
        return read;
      });
    let queued = 0;
    const load = publicationAvailability.prepareGitHubPublicationSession;
    const worker = vi.spyOn(pool, "run");
    vi.spyOn(publicationAvailability, "prepareGitHubPublicationSession").mockImplementation(
      (...args) => {
        const attempt = ++queued;
        worker.mockImplementationOnce(async (input, options) => {
          await held.wait();
          return run(() => {
            dispatched.push(attempt);
            return typeof input === "function" ? input() : input;
          }, options);
        });
        return load(...args);
      },
    );
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const original = Promise.all([fixture.options(), fixture.options()]);
    try {
      await awaitGateBeforeSettlement(
        Promise.all([held.entered, both.promise]),
        original,
        "Expected two queued readers",
      );
      await vi.advanceTimersByTimeAsync(5_000);
      for (const response of await original) {
        expect(response).toHaveBeenCalledExactlyOnceWith(
          false,
          undefined,
          expect.objectContaining({ code: "UNAVAILABLE", retryable: true }),
          expect.objectContaining({ githubOptionsPending: "session" }),
        );
      }
      expect(queued).toBe(1);
      const retry = fixture.options();
      await awaitGateBeforeSettlement(fresh.promise, retry, "Expected fresh request");
      await vi.advanceTimersByTimeAsync(0);
      vi.useRealTimers();
      held.release();
      expectOptions(await retry);
      expect(dispatched).toEqual([2]);
    } finally {
      held.release();
      vi.useRealTimers();
      await original;
    }
  });
});

it.each([
  ["session", "session"],
  ["refresh", "identity"],
  ["personal", "personalStatus"],
  ["receipt", "sharedReceipt"],
  ["pending", "pendingPersonal"],
] as const)(
  "bounds a stalled %s read and prevents late work or a second response",
  async (phase, expectedPending) => {
    await withPersonalReadFixture(async (fixture) => {
      const enteredGate = createEnteredGate();
      const hold = enteredGate.wait;
      if (phase === "session") {
        vi.spyOn(publicationRead, "prepareGitHubPublicationOptionsRead").mockImplementationOnce(
          async () => {
            await hold();
            throw new Error("late session read");
          },
        );
      } else if (phase === "pending") {
        fixture.personalPending.mockImplementationOnce(async () => {
          await hold();
          return null;
        });
      } else if (phase === "refresh") {
        vi.mocked(
          publicationAvailability.prepareCurrentGitHubPublicationOptionsIdentity,
        ).mockRestore();
        vi.mocked(requestCurrentGitHubOAuthRefresh).mockImplementationOnce(hold);
        mocks.runCommandBuffered.mockClear();
      } else if (phase === "personal") {
        fixture.personalConnectionStatus.mockImplementationOnce(async (action) => {
          await hold();
          return personalGitHubStatus(action);
        });
      } else {
        fixture.latestShared.mockImplementationOnce(async () => {
          await hold();
          return receipt;
        });
      }
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const respond = vi.fn();
      const request = fixture.options(respond);
      try {
        await enteredGate.waitForEntry(request, "Held read did not start");
        await vi.advanceTimersByTimeAsync(4_999);
        expect(respond).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        const timeout = {
          code: "UNAVAILABLE",
          message: "GitHub publication options timed out after 5 seconds; retry the request.",
          retryable: true,
        };
        expect(respond).toHaveBeenCalledWith(false, undefined, timeout, expect.any(Object));
        const meta: unknown = respond.mock.calls[0]?.[3];
        expect(meta).toEqual({
          githubOptionsPending: expect.stringContaining(expectedPending),
          sessionMs: expect.any(Number),
          ...(phase === "session"
            ? {}
            : {
                identityMs: expect.any(Number),
                personalStatusMs: expect.any(Number),
                pendingPersonalMs: expect.any(Number),
                sharedReceiptMs: expect.any(Number),
              }),
        });
        const atDeadline = structuredClone(meta);
        expect(respond).toHaveBeenCalledOnce();
        await request;
        enteredGate.release();
        await vi.advanceTimersByTimeAsync(0);
        expect(respond).toHaveBeenCalledOnce();
        if (phase === "refresh") {
          expect(mocks.runCommandBuffered).not.toHaveBeenCalled();
        }
        expect(meta).toEqual(atDeadline);
        expect(fixture.personalConnectionStatus).toHaveBeenCalledTimes(phase === "session" ? 0 : 1);
        expect(fixture.latestShared).toHaveBeenCalledTimes(phase === "session" ? 0 : 1);
      } finally {
        enteredGate.release();
        await vi.advanceTimersByTimeAsync(0);
        vi.useRealTimers();
        await request;
      }
    });
  },
);

it.each(["accepted", "missing", "scope", "connection", "unverified-profile"] as const)(
  "limits profileless receipt reads to authorized shared state (%s)",
  async (outcome) => {
    await withReadFixture(async (fixture) => {
      if (outcome === "scope") {
        fixture.client.connect.scopes = [];
      } else if (outcome === "connection") {
        fixture.disconnect();
      } else if (outcome === "unverified-profile") {
        fixture.client.authenticatedUserProfile = {
          profileId: "unverified-publication-person",
          displayName: null,
          hasAvatar: false,
          updatedAt: 1,
        };
      } else if (outcome === "missing") {
        fixture.sharedStatus.mockResolvedValue(undefined);
      }
      const respond = await fixture.status();
      if (outcome === "accepted") {
        expect(respond).toHaveBeenCalledWith(true, receipt);
        expect(fixture.sharedStatus).toHaveBeenCalledWith(
          expect.objectContaining({ sessionKey, sessionId, agentId: "main" }),
          receipt.result.requestId,
        );
        expect(fixture.requestForSession).not.toHaveBeenCalled();
        expect(
          publicationAvailability.prepareCurrentGitHubPublicationOptionsIdentity,
        ).not.toHaveBeenCalled();
      } else {
        expect(respond).toHaveBeenCalledWith(false, undefined, expect.any(Object));
        expect(fixture.sharedStatus).toHaveBeenCalledTimes(outcome === "missing" ? 1 : 0);
      }
      expect(fixture.personalStatus).not.toHaveBeenCalled();
    });
  },
);

it.each([
  ...[
    "unchanged",
    "scope",
    "connection",
    "profile",
    "session-lifecycle",
    "github-unchanged",
    "github-unavailable",
    "github-generation",
    "github-account",
  ].map((change) => ({ change, phase: "personal" })),
  ...["connection", "github-generation"].map((change) => ({ change, phase: "shared" })),
])("keeps $change owner binding through $phase reads", async ({ change, phase }) => {
  await withPersonalReadFixture(async (fixture) => {
    const owner = ownerOf(fixture);
    const hasGitHubConnection = change.startsWith("github-");
    const connection = githubConnection(
      "ghp_22222222222222222222222222222222",
      "reader",
      "synthetic-read-refresh",
    );
    if (hasGitHubConnection) {
      saveConnection(owner, connection);
    }
    const statusReady = createDeferredCore();
    fixture.personalConnectionStatus.mockImplementationOnce(async (action) => {
      const status = await personalGitHubStatus(action);
      statusReady.resolve();
      return change === "github-unavailable" ? { ...status, state: "unavailable" } : status;
    });
    const personalReceipt: SessionGitHubStatusResult = {
      ...receipt,
      result: {
        ...receipt.result,
        publisher: { source: "personal", accountId: 42, login: "reader" },
      },
    };
    fixture.personalPending.mockResolvedValue(hasGitHubConnection ? null : personalReceipt);
    await withHeldReceipt(
      fixture,
      phase === "personal" ? "personal" : "shared",
      async (respond, release) => {
        expect(fixture.latestShared).toHaveBeenCalledOnce();

        if (change === "scope") {
          fixture.client.connect.scopes = [];
        } else if (change === "connection") {
          fixture.disconnect();
        } else if (change === "profile") {
          expectDefined(fixture.client.authenticatedUserProfile, "reader profile").profileId =
            ensureProfileForEmail("replacement-reader@example.test").id;
        } else if (change === "session-lifecycle") {
          await upsertSessionEntryCore(
            { agentId: "main", sessionKey },
            { lifecycleRevision: "replaced-publication-session" },
          );
        } else if (change === "github-generation") {
          saveConnection(owner, {
            ...connection,
            generation: "6a7862d3-9895-4905-a4fb-f16f143aed3e",
          });
        } else if (change === "github-account") {
          saveConnection(owner, {
            ...connection,
            selection: { ...connection.selection, accountId: 43, login: "replacement-reader" },
          });
        }
        const pendingPersonal = hasGitHubConnection ? null : personalReceipt;
        await release(phase === "personal" ? pendingPersonal : receipt);

        expect(respond).toHaveBeenCalledOnce();
        expect(fixture.personalConnectionStatus).toHaveBeenCalledOnce();
        expect(fixture.personalConnectionStatus.mock.calls[0]?.[0].owner).toBe(owner);
        if (
          change === "unchanged" ||
          change === "scope" ||
          change === "connection" ||
          change === "profile" ||
          change === "github-unchanged" ||
          change === "github-unavailable"
        ) {
          expectOptions(respond, {
            personal: {
              state:
                change === "github-unavailable"
                  ? "unavailable"
                  : hasGitHubConnection
                    ? "connected"
                    : "disconnected",
              generation: hasGitHubConnection ? connection.generation : null,
              account: hasGitHubConnection ? { accountId: 42, login: "reader" } : null,
              accessExpiresAtMs: hasGitHubConnection
                ? connection.selection.accessExpiresAtMs
                : null,
              refreshState: hasGitHubConnection ? "available" : "not_applicable",
              pending: null,
              allowConversationalPublishing: false,
            },
            pendingPersonal,
          });
        } else {
          expectFailure(respond);
        }
        expect(fixture.latestShared).toHaveBeenCalledOnce();
      },
      statusReady.promise,
    );
  });
});

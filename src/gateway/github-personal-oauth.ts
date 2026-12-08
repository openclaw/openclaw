import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import type {
  UsersGitHubAuthorizePollResult,
  UsersGitHubAuthorizeStartResult,
} from "../../packages/gateway-protocol/src/schema/users.js";
import {
  refreshGitHubOAuthToken,
  type GitHubOAuthTokenPair,
} from "../agents/github-oauth-client.js";
import { clearNativeGitHubTokenCache } from "../agents/github-read-identity.js";
import {
  createManagedGitHubProfileId,
  installManagedGitHubProfile,
  refreshManagedGitHubProfile,
  removeManagedGitHubProfile,
  resolveManagedGitHubProfileDir,
  resolveManagedGitHubProfileRoot,
} from "../agents/github-tool-identity.js";
import { hasErrnoCode } from "../infra/errno.js";
import { registerSecretValueForRedaction } from "../logging/secret-redaction-registry.js";
import { getOrCreatePromise } from "../shared/lazy-promise.js";
import {
  createOAuthRefreshError,
  isRecoverableOAuthRefreshFailure,
} from "../shared/oauth-refresh-outcome.js";
import { createPendingPromiseTracker } from "../shared/pending-promises.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import {
  withOpenClawStateLeaseAsync,
  type OpenClawStateAsyncLeaseContext,
} from "../state/openclaw-state-lease.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import { observeUserGitHubConnectionAuthority } from "../state/user-github-connection-events.js";
import {
  cancelUserGitHubAuthorizationSync,
  disconnectUserGitHubConnectionSync,
  listUserGitHubConnectionsAsync,
  mutateUserGitHubConnection as mutateConnection,
  observeUserGitHubProfileRetirement,
  prepareUserGitHubConnection,
  readCanonicalUserGitHubConnectionAsync,
  readUserGitHubConnectionAsync,
  requirePendingUserGitHubConnection as requirePending,
  updateUserGitHubRefreshAsync as updateRefresh,
  type UserGitHubConnection,
  type UserGitHubConnected,
  type UserGitHubDevice,
} from "../state/user-github-connections.js";
import {
  isUserGitHubOAuthConnection,
  type UserGitHubOAuthConnected,
} from "../state/user-github-connections.types.js";
import { assertGitHubCliAvailable } from "./github-cli-preflight.js";
import { pollGitHubDeviceFlow, startGitHubDeviceFlow } from "./github-oauth-device-flow.js";
import {
  personalGitHubStatusAsync,
  projectPending,
  revalidatePersonalGitHubStatus,
  resolvePersonalGitHubStatus,
  type PersonalGitHubAction,
} from "./github-personal-status.js";
import { warnGitHubPublicationDeprecation } from "./github-publication-deprecation.js";
export type { PersonalGitHubAction } from "./github-personal-status.js";
const profileDir = (profileId: string) =>
  resolveManagedGitHubProfileDir({ agentId: "", scope: "personal", profileId });
const withProfileLease = <T>(
  profileId: string,
  run: (lease: OpenClawStateAsyncLeaseContext) => Promise<T>,
) =>
  withOpenClawStateLeaseAsync(
    {
      scope: "personal-github-profile",
      key: profileId,
      leaseMs: 60000,
      waitMs: 30000,
      heartbeat: "worker",
    },
    captureOpenClawStateWorkerContext(),
    run,
  );

function needsRefresh(selection: UserGitHubConnected): selection is UserGitHubOAuthConnected {
  return (
    isUserGitHubOAuthConnection(selection) &&
    (Boolean(selection.refresh?.tokens) ||
      (selection.refreshFailure !== "expired" &&
        selection.refreshExpiresAtMs > Date.now() &&
        (Boolean(selection.refresh) || selection.accessExpiresAtMs <= Date.now() + 600000)))
  );
}

/** Personal adapters share device transport and profile materialization with System/agent OAuth. */
export function createPersonalGitHubOAuthLifecycle() {
  const abort = new AbortController();
  const polls = new Map<string, Promise<UsersGitHubAuthorizePollResult>>();
  const refreshes = new Map<string, Promise<void>>();
  const rotated = new Map<
    string,
    {
      owner: string;
      profileId: string;
      operationId: string;
      tokens: GitHubOAuthTokenPair;
      receivedAtMs: number;
    }
  >();
  const writes = new Set<Promise<unknown>>();
  const retainWrite = createPendingPromiseTracker(writes);
  const mutateUserGitHubConnection = (...args: Parameters<typeof mutateConnection>) =>
    retainWrite(mutateConnection(...args));
  const updateUserGitHubRefreshAsync = (...args: Parameters<typeof updateRefresh>) =>
    retainWrite(updateRefresh(...args));
  const retirements = new Set<string>();
  const cleanups = new Map<string, Promise<void>>();
  let stopped = false;
  let inspectedProfiles = false;
  let connectionScan: { databasePath: string; current: boolean; empty: boolean } | undefined;
  const unobserveConnections = observeUserGitHubConnectionAuthority(({ databasePath }) => {
    if (connectionScan?.databasePath === databasePath) {
      connectionScan.current = false;
    }
  });
  const profileIsReferenced = async (id: string) =>
    (await listUserGitHubConnectionsAsync()).some(
      ({ connection }) =>
        (connection.selection.kind === "connected" && connection.selection.profileId === id) ||
        (connection.pending?.kind === "device" && connection.pending.candidate?.profileId === id),
    );
  const assertRunning = () => {
    if (stopped) {
      throw new Error("GitHub authorization is stopping.");
    }
  };
  const retire = async (id: string) => {
    await getOrCreatePromise(
      cleanups,
      id,
      () =>
        withProfileLease(id, async (lease) => {
          if (await profileIsReferenced(id)) {
            return;
          }
          await lease.assertOwned();
          lease.assertCurrent();
          await removeManagedGitHubProfile(profileDir(id));
        }).then(
          () => {
            retirements.delete(id);
          },
          () => {
            retirements.add(id);
          },
        ),
      { evictOnSettled: true },
    );
  };
  const unobserve = observeUserGitHubProfileRetirement((ids) => {
    for (const id of ids) {
      retirements.add(id);
      void retire(id);
    }
  });
  const guard = (action: PersonalGitHubAction) => {
    assertRunning();
    action.assertCurrent();
  };

  const install = async (
    action: PersonalGitHubAction,
    generation: string,
    pending: UserGitHubDevice,
  ): Promise<UsersGitHubAuthorizePollResult> => {
    const candidate = pending.candidate;
    if (!candidate) {
      throw new Error("My GitHub authorization has no candidate.");
    }
    try {
      const prepared = await prepareUserGitHubConnection(action.owner);
      const assertCurrent = () => {
        guard(action);
        const record = requirePending(prepared.read(), generation, pending.requestId);
        if (
          record.pending.kind !== "device" ||
          record.pending.candidate?.profileId !== candidate.profileId
        ) {
          throw new Error("My GitHub authorization changed.");
        }
      };
      await withProfileLease(candidate.profileId, async (lease) => {
        const assertInstall = () => {
          lease.assertCurrent();
          assertCurrent();
        };
        await lease.assertOwned();
        assertInstall();
        // A prior attempt may have materialized the inactive candidate before losing its response.
        await removeManagedGitHubProfile(profileDir(candidate.profileId));
        await lease.assertOwned();
        assertInstall();
        await installManagedGitHubProfile({
          profileDir: profileDir(candidate.profileId),
          token: candidate.tokens.accessToken,
          assertCurrent: assertInstall,
          prepareEffect: () => lease.assertOwned(),
          commitConfig: async (account) => {
            await lease.assertOwned();
            await mutateUserGitHubConnection(
              action.owner,
              {
                kind: "connect",
                generation,
                requestId: pending.requestId,
                profileId: candidate.profileId,
                accountId: account.accountId,
                login: account.login,
              },
              () => {
                lease.assertCurrent();
                guard(action);
              },
            );
          },
        });
      });
      guard(action);
      return { status: "success", personal: await personalGitHubStatusAsync(action) };
    } catch {
      guard(action);
      return { status: "failed", reason: "setup_failed" };
    }
  };

  const pollOnce = async (
    action: PersonalGitHubAction,
    initial: UserGitHubConnection,
    requestId: string,
  ): Promise<UsersGitHubAuthorizePollResult> => {
    const pending = initial.pending;
    if (!pending || pending.requestId !== requestId || pending.expiresAtMs <= Date.now()) {
      return { status: "expired" };
    }
    if (pending.kind === "starting") {
      return { status: "pending", retryAfterMs: 1000 };
    }
    if (pending.candidate) {
      return await install(action, initial.generation, pending);
    }
    const polled = await pollGitHubDeviceFlow(pending, abort.signal);
    guard(action);
    let next: UserGitHubConnection;
    try {
      const connection = await mutateUserGitHubConnection(
        action.owner,
        {
          kind: "poll",
          generation: initial.generation,
          requestId,
          deviceCode: pending.deviceCode,
          result:
            polled.kind === "terminal"
              ? { kind: "terminal" }
              : polled.kind === "authorized"
                ? {
                    kind: "candidate",
                    candidate: {
                      receivedAtMs: Date.now(),
                      profileId: createManagedGitHubProfileId(),
                      tokens: polled.tokens,
                    },
                  }
                : {
                    kind: "pending",
                    pollIntervalMs: polled.pollIntervalMs,
                    nextPollAtMs: polled.nextPollAtMs,
                  },
        },
        () => guard(action),
      );
      if (!connection) {
        throw new Error("My GitHub authorization changed.");
      }
      next = connection;
    } catch {
      guard(action);
      return { status: "failed", reason: "identity_changed" };
    }
    if (polled.kind !== "authorized") {
      return polled.result;
    }
    if (next.pending?.kind !== "device") {
      throw new Error("My GitHub authorization changed.");
    }
    return await install(action, next.generation, next.pending);
  };

  const persistRotation = (
    pending: NonNullable<ReturnType<typeof rotated.get>>,
  ): Promise<boolean> =>
    updateUserGitHubRefreshAsync(
      {
        owner: pending.owner,
        profileId: pending.profileId,
        operationId: pending.operationId,
        result: { kind: "rotated", tokens: pending.tokens, receivedAtMs: pending.receivedAtMs },
      },
      () => {},
    );
  const materializeRefresh = async (
    owner: string,
    id: string,
    operationId: string,
    lease: OpenClawStateAsyncLeaseContext,
  ): Promise<void> => {
    const canonical = await readCanonicalUserGitHubConnectionAsync(owner);
    if (!canonical) {
      throw new Error("My GitHub refresh ownership changed.");
    }
    const prepared = await prepareUserGitHubConnection(canonical.owner);
    const readExact = () => {
      lease.assertCurrent();
      const selection = prepared.read()?.selection;
      if (
        selection?.kind !== "connected" ||
        !isUserGitHubOAuthConnection(selection) ||
        selection.profileId !== id ||
        selection.refresh?.operationId !== operationId ||
        !selection.refresh.tokens
      ) {
        throw new Error("My GitHub refresh ownership changed.");
      }
      return selection;
    };
    await lease.assertOwned();
    const current = readExact();
    const account = await refreshManagedGitHubProfile({
      profileDir: profileDir(id),
      token: current.refresh!.tokens!.accessToken,
      expectedAccountId: current.accountId,
      assertCurrent: () => {
        readExact();
      },
      prepareEffect: () => lease.assertOwned(),
    });
    await lease.assertOwned();
    await updateUserGitHubRefreshAsync(
      {
        owner,
        profileId: id,
        operationId,
        result: { kind: "materialized", login: account.login },
      },
      lease.assertCurrent,
    );
  };

  const refresh = async (owner: string): Promise<void> => {
    assertRunning();
    const initial = (await readUserGitHubConnectionAsync(owner))?.selection;
    assertRunning();
    if (initial?.kind !== "connected") {
      return;
    }
    const id = initial.profileId;
    if (!rotated.has(id) && !needsRefresh(initial)) {
      return;
    }
    await getOrCreatePromise(
      refreshes,
      id,
      () =>
        withProfileLease(id, async (lease) => {
          const memory = rotated.get(id);
          if (memory) {
            if (!(await persistRotation(memory))) {
              rotated.delete(id);
              return;
            }
            rotated.delete(id);
          }
          const record = await readUserGitHubConnectionAsync(owner);
          const selection = record?.selection;
          if (
            !record ||
            selection?.kind !== "connected" ||
            selection.profileId !== id ||
            !needsRefresh(selection)
          ) {
            return;
          }
          if (selection.refresh?.tokens) {
            await materializeRefresh(owner, id, selection.refresh.operationId, lease);
            return;
          }
          // An owner that exited after dispatch cannot prove its rotating grant survived.
          if (selection.refresh) {
            return;
          }
          const operationId = randomUUID();
          await lease.assertOwned();
          await mutateUserGitHubConnection(
            owner,
            { kind: "beginRefresh", generation: record.generation, profileId: id, operationId },
            lease.assertCurrent,
          );
          lease.assertCurrent();
          let result;
          try {
            // The claim write invalidates the prior read; retain the claimed incarnation for dispatch.
            const prepared = await prepareUserGitHubConnection(owner).catch((cause: unknown) => {
              throw createOAuthRefreshError(
                "My GitHub refresh preparation failed before dispatch.",
                {
                  version: 1,
                  phase: "before-dispatch",
                  outcome: "not-attempted",
                  recovery: { kind: "later", evidence: "dispatch-not-started" },
                },
                { cause },
              );
            });
            // Refresh rotates remote credentials: shutdown drains this bounded exchange, never aborts it.
            result = await refreshGitHubOAuthToken({
              refreshToken: selection.refreshToken,
              assertCurrent: async () => {
                await lease.assertOwned();
                lease.assertCurrent();
                const selected = prepared.read()?.selection;
                if (
                  selected?.kind !== "connected" ||
                  !isUserGitHubOAuthConnection(selected) ||
                  selected.profileId !== id ||
                  selected.refresh?.operationId !== operationId
                ) {
                  throw new Error("My GitHub refresh ownership changed.");
                }
              },
            });
          } catch (error) {
            await lease.assertOwned();
            await updateUserGitHubRefreshAsync(
              {
                owner,
                profileId: id,
                operationId,
                result: {
                  kind: "failed",
                  failure: "failed",
                  restore: isRecoverableOAuthRefreshFailure(error),
                },
              },
              lease.assertCurrent,
            );
            return;
          }
          if (result.status === "error") {
            await lease.assertOwned();
            await updateUserGitHubRefreshAsync(
              {
                owner,
                profileId: id,
                operationId,
                result: {
                  kind: "failed",
                  failure: result.code === "bad_refresh_token" ? "expired" : "failed",
                  restore: isRecoverableOAuthRefreshFailure(result.failure),
                },
              },
              lease.assertCurrent,
            );
            return;
          }
          // Persist remote rotation even if the initiating request closed or its profile merged.
          // The exact operation CAS fences disconnect/replacement; memory retries use that same CAS.
          const pending = {
            owner,
            profileId: id,
            operationId,
            tokens: result.tokens,
            receivedAtMs: Date.now(),
          };
          rotated.set(id, pending);
          if (!(await persistRotation(pending))) {
            rotated.delete(id);
            return;
          }
          rotated.delete(id);
          await materializeRefresh(owner, id, operationId, lease);
        }),
      { evictOnSettled: true },
    );
  };

  let maintenance: Promise<void> | undefined;
  const runMaintenance = async (): Promise<void> => {
    if (!inspectedProfiles) {
      const root = resolveManagedGitHubProfileRoot({ agentId: "", scope: "personal" });
      const entries = await fs.readdir(root, { withFileTypes: true }).catch((error: unknown) => {
        if (hasErrnoCode(error, "ENOENT")) {
          return [];
        }
        throw error;
      });
      for (const entry of entries) {
        if (
          entry.isDirectory() &&
          /^ghp_[a-f0-9]{32}$/u.test(entry.name) &&
          !(await profileIsReferenced(entry.name))
        ) {
          retirements.add(entry.name);
        }
      }
      inspectedProfiles = true;
    }
    for (const pending of rotated.values()) {
      try {
        await persistRotation(pending);
        rotated.delete(pending.profileId);
      } catch {
        /* Keep the exact rotated pair for the next durable write. */
      }
    }
    for (const id of retirements) {
      await retire(id);
    }
    const databasePath = resolveOpenClawStateSqlitePath();
    if (
      connectionScan?.databasePath === databasePath &&
      connectionScan.current &&
      connectionScan.empty
    ) {
      return;
    }
    const scan = { databasePath, current: true, empty: false };
    connectionScan = scan;
    const connections = await listUserGitHubConnectionsAsync();
    // Existing connection receipts also invalidate a scan while its read is in flight.
    scan.empty = connections.length === 0;
    for (const { owner, connection } of connections) {
      if (stopped) {
        break;
      }
      if (connection.pending && connection.pending.expiresAtMs <= Date.now()) {
        await mutateUserGitHubConnection(
          owner,
          { kind: "expire", nowMs: Date.now() },
          assertRunning,
        );
      }
      try {
        await refresh(owner);
      } catch {
        /* Exact pending recovery remains durable for retry. */
      }
    }
  };

  return {
    status: resolvePersonalGitHubStatus,
    revalidateStatus: revalidatePersonalGitHubStatus,
    /** Verify and install a supplied credential without changing the person's profile or preference. */
    async configureToken(action: PersonalGitHubAction, token: string) {
      registerSecretValueForRedaction(token);
      guard(action);
      await assertGitHubCliAvailable();
      const prepared = await prepareUserGitHubConnection(action.owner);
      const generation = prepared.read()?.generation ?? null;
      const id = createManagedGitHubProfileId();
      await withProfileLease(id, async (lease) => {
        // Keep the old selection usable until verification and materialization succeed.
        const assertCurrent = () => {
          lease.assertCurrent();
          guard(action);
          prepared.read();
        };
        await installManagedGitHubProfile({
          profileDir: profileDir(id),
          token,
          assertCurrent,
          prepareEffect: () => lease.assertOwned(),
          commitConfig: async (account) => {
            await mutateUserGitHubConnection(
              action.owner,
              {
                kind: "connectToken",
                generation,
                profileId: id,
                accountId: account.accountId,
                login: account.login,
              },
              assertCurrent,
            );
          },
        });
      });
      return personalGitHubStatusAsync(action);
    },
    async startAuthorization(
      action: PersonalGitHubAction,
    ): Promise<UsersGitHubAuthorizeStartResult> {
      guard(action);
      await assertGitHubCliAvailable();
      const requestId = randomUUID();
      const createdAtMs = Date.now();
      const initial = await mutateUserGitHubConnection(
        action.owner,
        { kind: "start", requestId, createdAtMs, expiresAtMs: createdAtMs + 900000 },
        () => guard(action),
      );
      if (!initial) {
        throw new Error("My GitHub authorization changed.");
      }
      guard(action);
      const authorization = await startGitHubDeviceFlow(abort.signal);
      guard(action);
      if (authorization.expiresAtMs <= Date.now()) {
        throw new Error("My GitHub authorization expired while starting; start again.");
      }
      const next = await mutateUserGitHubConnection(
        action.owner,
        {
          kind: "device",
          generation: initial.generation,
          requestId,
          device: { ...authorization, kind: "device", requestId },
        },
        () => guard(action),
      );
      if (next?.pending?.kind !== "device") {
        throw new Error("My GitHub authorization changed.");
      }
      return projectPending(next.pending);
    },
    async pollAuthorization(
      action: PersonalGitHubAction,
      requestId: string,
    ): Promise<UsersGitHubAuthorizePollResult> {
      guard(action);
      const current = await readUserGitHubConnectionAsync(action.owner);
      guard(action);
      if (current?.pending?.requestId !== requestId) {
        return { status: "expired" };
      }
      const key = `${action.owner}\0${requestId}`;
      const result = await getOrCreatePromise(
        polls,
        key,
        () => pollOnce(action, current, requestId),
        { evictOnSettled: true },
      );
      guard(action);
      return result;
    },
    /** @deprecated Use cancelAuthorizationAsync; final compatibility day: 2026-12-31; removal in the first January 2027 stable release. */
    cancelAuthorization(action: PersonalGitHubAction, requestId: string): boolean {
      warnGitHubPublicationDeprecation("personal.cancelAuthorization");
      return cancelUserGitHubAuthorizationSync(action.owner, requestId, () => guard(action));
    },
    async cancelAuthorizationAsync(
      action: PersonalGitHubAction,
      requestId: string,
    ): Promise<boolean> {
      guard(action);
      return Boolean(
        await mutateUserGitHubConnection(action.owner, { kind: "cancel", requestId }, () =>
          guard(action),
        ),
      );
    },
    /** @deprecated Use disconnectAsync; final compatibility day: 2026-12-31; removal in the first January 2027 stable release. */
    disconnect(action: PersonalGitHubAction): void {
      warnGitHubPublicationDeprecation("personal.disconnect");
      disconnectUserGitHubConnectionSync(action.owner, () => guard(action));
      clearNativeGitHubTokenCache();
    },
    async disconnectAsync(action: PersonalGitHubAction): Promise<void> {
      guard(action);
      await mutateUserGitHubConnection(action.owner, { kind: "disconnect" }, () => guard(action));
      clearNativeGitHubTokenCache();
    },
    refresh,
    maintain(): Promise<void> {
      if (stopped) {
        return Promise.resolve();
      }
      maintenance ??= runMaintenance().finally(() => {
        maintenance = undefined;
      });
      return maintenance;
    },
    async stop(): Promise<void> {
      stopped = true;
      abort.abort();
      unobserve();
      unobserveConnections();
      await Promise.allSettled([
        ...(maintenance ? [maintenance] : []),
        ...writes,
        ...polls.values(),
        ...refreshes.values(),
        ...cleanups.values(),
      ]);
      for (const pending of rotated.values()) {
        try {
          await persistRotation(pending);
        } catch {
          /* In-memory rotation remains owned until process exit. */
        }
      }
    },
  };
}

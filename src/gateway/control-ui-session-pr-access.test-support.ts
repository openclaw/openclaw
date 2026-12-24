import { expect, vi } from "vitest";
import { getRuntimeConfig } from "../config/io.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { deleteSessionEntryLifecycle } from "../config/sessions.js";
import {
  loadSessionEntryReadOnly,
  upsertSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { getSessionRepositoryWorkspaceStore } from "../state/session-repository-workspaces.js";
import { linkEmail, setUserProfileRole } from "../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import {
  createGatewaySchedulerClock,
  createTestGatewayScheduler,
} from "../test-utils/gateway-scheduler-clock.js";
import type { ControlUiSessionPullRequests } from "./control-ui-contract.js";
import { createControlUiSessionPrRead } from "./control-ui-session-pr-read.js";
import { createControlUiSessionPullRequestSubscriptions } from "./control-ui-session-pr-subscriptions.js";
import {
  spyOnSessionPrLoader,
  type SessionPrLoader,
} from "./control-ui-session-pr-subscriptions.test-support.js";
import { prepareGatewayRecipientProfile } from "./expected-profile.js";
import type { OperatorScope } from "./operator-scopes.js";
import { createGatewayConnectionState } from "./server-connection-state.js";
import { handleGatewayRequest } from "./server-methods.js";
import {
  disposeSessionReadContexts,
  initializeSessionReadContext,
} from "./server-methods/sessions-read-cache.test-support.js";
import { createGatewayRequestContext } from "./server-request-context.js";
import { makeContextParams } from "./server-request-context.test-support.js";
import { createGatewayWsTestSocket } from "./server/ws-connection.test-helpers.js";
import { createOperatorWsClient } from "./server/ws-connection/authenticated-request-dispatch.test-support.js";
import { getSessionRowProjection } from "./session-row-projection-access.js";
import { resolveSessionStoreAgentId } from "./session-store-key.js";
import { loadGatewaySessionEntryReadOnlyAsync } from "./session-utils-store.js";

const METHOD = "controlUi.sessionPullRequests.subscribe";
export const sessionKey = "agent:main:guest-publication";
export const branch = { owner: "synthetic", repo: "publication", branch: "guest-change" };
export const snapshot: ControlUiSessionPullRequests = {
  pullRequests: [],
  branch,
  rateLimited: false,
};
export const readerChanges = [
  "unchanged",
  "role",
  "assignment",
  "connection",
  "profile",
  "visibility",
  "grant",
  "grant without abort",
  "replacement grant",
] as const;
export type Load = SessionPrLoader;

function authority(access = new AbortController()) {
  return { signal: access.signal, assertCurrent: () => access.signal.throwIfAborted() };
}

let fixtureSequence = 0;

export async function createFixture(
  scope: OperatorScope,
  useDefaultLoader = false,
  initialSessionPatch: Partial<SessionEntry> = {},
  others: "view" | "none" = "view",
) {
  const clock = createGatewaySchedulerClock(Date.now());
  const scheduler = createTestGatewayScheduler(clock.clock);
  const fixtureId = ++fixtureSequence;
  const readerEmail = `guest-publication-reader-${fixtureId}@example.test`;
  const profile = ensureProfileForEmail(readerEmail);
  const other = ensureProfileForEmail(`publication-owner-${fixtureId}@example.test`);
  const seeded = new Set<string>();
  const readerRole = { agents: ["main"], sessions: { others }, scopes: [scope] };
  const cfg: OpenClawConfig = {
    gateway: {
      roles: {
        default: "reader",
        definitions: { reader: readerRole, revoked: { ...readerRole, scopes: [] } },
      },
    },
  };
  setUserProfileRole(profile.id, "reader");
  setRuntimeConfigSnapshot(cfg);
  const seed = async (key: string, creator = profile.id, patch: Partial<SessionEntry> = {}) => {
    const agentId = resolveSessionStoreAgentId(cfg, key);
    if (!seeded.has(key)) {
      expect(loadSessionEntryReadOnly({ agentId, sessionKey: key })).toBeUndefined();
      seeded.add(key);
    }
    await upsertSessionEntryCore(
      { agentId, sessionKey: key },
      {
        sessionId: `${key}-${fixtureId}`,
        updatedAt: 1,
        createdActor: { type: "human", source: "profile", id: creator },
        spawnedCwd: "/synthetic/guest-publication",
        ...patch,
      },
    );
  };
  await seed(sessionKey, profile.id, initialSessionPatch);
  const connections = createGatewayConnectionState({
    scheduler,
    bootId: "publication-read",
    cfg,
    getRuntimeConfig,
  });
  const addReader = (connId: string) => {
    const socket = createGatewayWsTestSocket();
    const client = createOperatorWsClient({ connId, socket, scopes: [scope] });
    const access = new AbortController();
    client.internal = {
      ...client.internal,
      operatorAccessAuthority: authority(access),
    };
    client.authenticatedUserProfile = {
      profileId: profile.id,
      avatarRevision: "fixture",
      displayName: null,
      hasAvatar: false,
      updatedAt: 1,
    };
    prepareGatewayRecipientProfile(client);
    connections.clients.add(client);
    return { client, socket, access };
  };
  const load = vi.fn<SessionPrLoader>(async () => snapshot);
  if (!useDefaultLoader) {
    spyOnSessionPrLoader(load);
  }
  const subscriptions = createControlUiSessionPullRequestSubscriptions({
    scheduler,
    getSessionRowProjection: () => getSessionRowProjection(context),
    broadcastToConnIds: connections.broadcastToConnIds,
    isConnectionActive: connections.isConnectionActive,
    prepareRead: async (connId, session) => {
      const client = connections.clients.getByConnectionId(connId);
      return client
        ? createControlUiSessionPrRead({
            allowOwnImportedPullRequest: true,
            client,
            ...session,
            getRuntimeConfig,
            getSessionRowProjection: () => getSessionRowProjection(context),
            isCurrentClient: () => connections.clients.getByConnectionId(connId) === client,
          })
        : undefined;
    },
  });
  const context = createGatewayRequestContext(makeContextParams(connections));
  context.getRuntimeConfig = getRuntimeConfig;
  context.controlUiSessionPullRequests = subscriptions;
  await initializeSessionReadContext(context);
  const reader = addReader("guest-publication-reader");
  const projection = getSessionRowProjection(context);
  if (!projection) {
    throw new Error("Missing fixture session projection");
  }
  const detachProjection = connections.attachSessionRowProjection(projection);
  return {
    ...reader,
    clock,
    addReader,
    profile,
    readerEmail,
    other,
    sessionId: `${sessionKey}-${fixtureId}`,
    cfg,
    seed,
    load,
    subscriptions,
    context,
    async changeReader(change: (typeof readerChanges)[number], key = sessionKey) {
      if (change === "role") {
        const revoked = structuredClone(cfg);
        revoked.gateway!.roles!.definitions!.reader!.scopes = [];
        setRuntimeConfigSnapshot(revoked);
      } else if (change === "assignment") {
        setUserProfileRole(profile.id, "revoked");
        prepareGatewayRecipientProfile(reader.client);
      } else if (change === "connection") {
        reader.client.invalidated = true;
      } else if (change === "profile") {
        linkEmail(readerEmail, other.id);
      } else if (change === "visibility") {
        await seed(key, other.id, { visibility: "draft", updatedAt: 2 });
      } else if (change === "grant") {
        reader.access.abort(new Error("Original access retired"));
      } else if (change === "grant without abort") {
        vi.spyOn(
          reader.client.internal!.operatorAccessAuthority!,
          "assertCurrent",
        ).mockImplementation(() => {
          throw new Error("Original access retired without aborting its signal");
        });
      } else if (change === "replacement grant") {
        reader.client.internal = {
          ...reader.client.internal,
          operatorAccessAuthority: authority(),
        };
      }
    },
    async seedRepository(
      key = sessionKey,
      repo = "publication",
      patch: Partial<SessionEntry> = {},
      repoBranch = "guest-change",
    ) {
      const repository = await getSessionRepositoryWorkspaceStore().create({
        agentId: "main",
        sessionKey: key,
        url: `https://github.com/synthetic/${repo}`,
        branch: repoBranch,
        assertCurrent: () => {},
      });
      await seed(key, profile.id, { ...patch, repositoryWorkspaceId: repository.workspaceId });
      return repository;
    },
    async subscribe(keys = [sessionKey], client = reader.client) {
      const respond = vi.fn();
      await handleGatewayRequest({
        req: { type: "req", id: "watch", method: METHOD, params: { sessionKeys: keys } },
        client,
        context,
        isWebchatConnect: () => false,
        respond,
      });
      expect(respond).toHaveBeenCalledWith(true, { subscribed: keys.length > 0 }, undefined);
    },
    async close() {
      await subscriptions.stop();
      await scheduler.stop();
      connections.clients.clear();
      detachProjection();
      await disposeSessionReadContexts();
    },
    async removeSessions() {
      for (const key of seeded) {
        const agentId = resolveSessionStoreAgentId(cfg, key);
        const original = loadSessionEntryReadOnly({ agentId, sessionKey: key });
        if (original) {
          await deleteSessionEntryLifecycle({
            agentId,
            storePath: (await loadGatewaySessionEntryReadOnlyAsync(key, { agentId })).storePath,
            target: { canonicalKey: key, storeKeys: [key] },
            expectedSessionId: original.sessionId,
            archiveTranscript: false,
          });
        }
      }
    },
  };
}

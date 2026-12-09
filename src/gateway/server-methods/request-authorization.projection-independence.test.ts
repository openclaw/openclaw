import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import {
  appendTranscriptMessage,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import {
  addSessionMember,
  removeSessionMember,
} from "../../config/sessions/session-sharing-store.js";
import * as history from "../../config/sessions/session-transcript-worker-runtime.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { sessionChanges } from "../../sessions/session-row-changes.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { createSessionMessageSubscriberRegistry } from "../server-chat-state.js";
import { handleGatewayRequest } from "../server-methods.js";
import { getSessionRowProjection } from "../session-row-projection-access.js";
import { createHistoryReadContext } from "./chat-history.test-helpers.js";
import { sessionReactionHandlers } from "./sessions-reactions.js";
import {
  disposeSessionReadContexts,
  identifiedClient,
} from "./sessions-read-cache.test-support.js";
import { sessionSubscriptionHandlers } from "./sessions-subscriptions.js";
import type { GatewayClient, RespondFn } from "./types.js";

afterEach(() => vi.restoreAllMocks());

/** Hold every membership-projection worker read until the test ends. */
function holdMembershipProjection() {
  const held = createDeferredCore();
  const release = createDeferredCore();
  const read = history.withSessionHistoryWorkerDatabases;
  vi.spyOn(history, "withSessionHistoryWorkerDatabases").mockImplementation(
    (targets, consume, lane) =>
      read(
        targets,
        (owners) =>
          consume(
            owners.map((owner) => ({
              ...owner,
              async readMembershipFacts(input) {
                held.resolve();
                await release.promise;
                return owner.readMembershipFacts(input);
              },
            })),
          ),
        lane,
      ),
  );
  return { held: held.promise, release: () => release.resolve() };
}

it("serves a member's single-session access while the membership projection never publishes", () =>
  withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async (state) => {
    const scopes = ["operator.read" as const, "operator.write" as const];
    const cfg: OpenClawConfig = {
      agents: { entries: { main: {} }, defaults: { model: "openai/gpt-5.6-sol" } },
      plugins: { enabled: false },
      gateway: {
        roles: {
          default: "guest",
          definitions: { guest: { agents: "*", scopes, sessions: { others: "invited" } } },
        },
      },
    };
    await state.writeConfig(cfg);
    setRuntimeConfigSnapshot(cfg);
    const member = ensureProfileForEmail("point-member@example.test").id;
    const stranger = ensureProfileForEmail("point-stranger@example.test").id;
    const removed = ensureProfileForEmail("point-removed@example.test").id;
    const scope = {
      agentId: "main",
      sessionKey: "agent:main:point-access",
      sessionId: "point-access",
    };
    await upsertSessionEntryCore(scope, {
      sessionId: scope.sessionId,
      updatedAt: 1,
      visibility: "shared",
      createdActor: { type: "human", source: "profile", id: "creator" },
    });
    await appendTranscriptMessage(scope, {
      message: { role: "user", content: "Point-read message", timestamp: 1 },
    });
    await addSessionMember(scope, { identityId: member, addedBy: "creator" });
    await addSessionMember(scope, { identityId: removed, addedBy: "creator" });
    const subscribers = createSessionMessageSubscriberRegistry();
    const context = await createHistoryReadContext({
      getRuntimeConfig: () => cfg,
      subscribeSessionMessageEvents: subscribers.subscribe,
      readChatStartupProjection: async () => undefined,
    });
    const projection = getSessionRowProjection(context)!;
    await projection.prepareMembership();
    // Revocation committed before the request applies to it.
    await removeSessionMember(scope, removed);
    const held = holdMembershipProjection();
    sessionChanges.emit({ all: true, scope: "stores" });
    const background = projection.prepareMembership();
    background.catch(() => {});
    await held.held;
    expect(projection.needsMembershipPreparation()).toBe(true);

    const request = async (method: string, params: Record<string, unknown>, profile: string) => {
      const client: GatewayClient = { ...identifiedClient(profile), connId: `${profile}-conn` };
      client.connect.scopes = scopes;
      const respond = vi.fn<RespondFn>();
      const deadline = new AbortController();
      try {
        await Promise.race([
          handleGatewayRequest({
            req: { type: "req", id: `${method}-${profile}`, method, params },
            client,
            context,
            respond,
            isWebchatConnect: () => false,
            extraHandlers: { ...sessionSubscriptionHandlers, ...sessionReactionHandlers },
          }),
          sleep(30_000, undefined, { signal: deadline.signal }).then(() => {
            throw new Error(`${method} waited for the session projection`);
          }),
        ]);
      } finally {
        deadline.abort();
      }
      expect(respond).toHaveBeenCalledOnce();
      return respond.mock.calls[0]!;
    };
    try {
      const subscribe = { key: scope.sessionKey, subscriptionId: "point-observer" };
      const historyParams = { sessionKey: scope.sessionKey };
      const keyParams = { key: scope.sessionKey };
      const reactionParams = { sessionKey: scope.sessionKey };
      const [subscribed] = await request("sessions.messages.subscribe", subscribe, member);
      expect(subscribed).toBe(true);
      expect([...subscribers.get(scope.sessionKey)]).toEqual([`${member}-conn`]);
      const [ok, payload, error] = await request("chat.history", historyParams, member);
      expect(error).toBeUndefined();
      expect(ok).toBe(true);
      expect(payload).toMatchObject({
        messages: [expect.objectContaining({ content: "Point-read message" })],
      });
      expect(await request("sessions.resolve", keyParams, member)).toEqual([
        true,
        expect.objectContaining({ ok: true, key: scope.sessionKey }),
        undefined,
      ]);
      expect(await request("session.reactions.list", reactionParams, member)).toEqual([
        true,
        { sessionId: scope.sessionId, reactions: {} },
      ]);
      for (const profile of [stranger, removed]) {
        for (const [method, params] of [
          ["sessions.messages.subscribe", subscribe],
          ["chat.history", historyParams],
          ["sessions.resolve", keyParams],
          ["session.reactions.list", reactionParams],
        ] as const) {
          const [allowed, , refusal] = await request(method, params, profile);
          expect(allowed, `${method} for ${profile}`).toBe(false);
          expect(refusal).toMatchObject({ code: "INVALID_REQUEST" });
        }
      }
    } finally {
      held.release();
      await background.catch(() => {});
      await disposeSessionReadContexts();
    }
  }));

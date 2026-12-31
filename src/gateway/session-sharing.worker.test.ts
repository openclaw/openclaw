import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import { GATEWAY_OWNER_PROFILE_ID } from "../../packages/gateway-protocol/src/schema/users.js";
import { withinTest } from "../../test/helpers/promise.js";
import { observeHostDataSql } from "../../test/helpers/sqlite-statement-execution-counter.js";
import { createEnteredGate } from "../agents/entered-gate.test-support.js";
import { finalizeInboundContext } from "../auto-reply/reply/inbound-context.js";
import { initSessionState } from "../auto-reply/reply/session.js";
import { prepareQualifiedSessionEntryTarget } from "../config/sessions/session-accessor.entry.js";
import {
  listSessionPendingInputs,
  stageSessionPendingInput,
  type SessionPendingInputReceipt,
} from "../config/sessions/session-accessor.pending-inputs.js";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.sqlite-entry.js";
import { addSessionMember, removeSessionMember } from "../config/sessions/session-sharing-store.js";
import { removeSessionMember as removeSessionMemberSync } from "../config/sessions/session-sharing-store.native.js";
import { resolveSessionStorePathForScope } from "../config/sessions/session-store-path.js";
import { sessionStoreLane } from "../config/sessions/session-transcript-worker-resources.js";
import { getAgentEventLifecycleGeneration } from "../infra/agent-events.js";
import * as workerAdmission from "../infra/sqlite-worker-operation-admission.js";
import { sqliteWorkerOwnerProbe } from "../infra/sqlite-worker-owner-probe.test-support.js";
import {
  beginSessionEffect,
  captureSessionTarget,
  runSessionMutation,
} from "../sessions/session-controller.lifecycle.js";
import { sessionChanges } from "../sessions/session-row-changes.js";
import { readOpenClawAgentDatabaseIdentity } from "../state/openclaw-agent-db-identity.js";
import { closeOpenClawAgentDatabasesAsync } from "../state/openclaw-agent-db-lifecycle.js";
import {
  openOpenClawAgentDatabase,
  resolveOpenClawAgentSqlitePath,
} from "../state/openclaw-agent-db.js";
import { runOpenClawAgentWriteAdmission } from "../state/openclaw-agent-write-admission.js";
import { isUserProfileCatalogReady } from "../state/user-profile-list.js";
import { setUserProfileRole } from "../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { registerChatAbortController } from "./chat-abort.js";
import { readChatSendSessionAdoption } from "./chat-send-session-adoption.js";
import { assertAdoptedChatSendSessionSettings } from "./server-methods/chat-send-session-settings.js";
import {
  assertChatSendWorkAdmissionCurrent,
  createChatSendPendingInputAdmission,
  createChatSendWorkAdmission,
} from "./server-methods/chat-send-work-admission.js";
import type { GatewayClient, GatewayRequestContext } from "./server-methods/types.js";
import { resolveSessionMutationAuthorizationAsync } from "./session-sharing-authorization-async.js";
import { prepareSessionSharingSource } from "./session-sharing-source.js";
import { roleClient, rolePolicyConfig, sharingPolicyClient } from "./session-sharing.test-utils.js";
import { resolveGatewaySessionStoreTargetInWorker } from "./session-utils-store-worker.js";
import { withQualifiedGatewaySessionEntry } from "./session-utils-store.js";

type PolicyConfig = ReturnType<typeof rolePolicyConfig>;
const session = { agentId: "main", sessionKey: "agent:main:test" };
const createdActor = (id: string) => ({ type: "human" as const, source: "profile" as const, id });
async function authorize(
  client: GatewayClient,
  scope: { agentId: string; sessionKey: string },
  getRuntimeConfig: () => PolicyConfig,
  sessionScope?: Parameters<typeof resolveSessionMutationAuthorizationAsync>[0]["sessionScope"],
) {
  const result = await resolveSessionMutationAuthorizationAsync({
    client,
    method: "chat.send",
    requestParams: scope,
    sessionScope,
    context: { getRuntimeConfig } as GatewayRequestContext,
  });
  expect(result.error).toBeNull();
  expect(result.authorization).toBeDefined();
  return result.authorization!;
}
async function memberSession(client: GatewayClient) {
  replaceSessionEntrySync(session, {
    sessionId: "sid",
    updatedAt: 1,
    visibility: "read-only",
    createdActor: createdActor("another-profile"),
  });
  await addSessionMember(session, {
    identityId: client.authenticatedUserProfile!.profileId,
    addedBy: "another-profile",
  });
  return session;
}
function restrictView(
  cfg: PolicyConfig,
  restriction: { agents: string[] } | { sandbox: "required" },
) {
  const roles = { ...cfg.gateway!.roles! };
  roles.definitions = {
    ...roles.definitions,
    view: { ...roles.definitions.view!, ...restriction },
  };
  return { ...cfg, gateway: { ...cfg.gateway, roles } };
}

it.each([
  { phase: "before", listing: "available" },
  { phase: "after", listing: "denied" },
] as const)(
  "refuses a sharing locator retargeted $phase source preparation (listing=$listing)",
  ({ phase, listing }) =>
    withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const sessionKey = "agent:main:sharing-locator";
      const original = state.statePath("original", "store.main.sqlite");
      const replacement = state.statePath("replacement", "store.main.sqlite");
      for (const storePath of [original, replacement]) {
        replaceSessionEntrySync(
          { agentId: "main", storePath, sessionKey },
          { sessionId: "identical", updatedAt: 1, visibility: "shared" },
        );
      }
      const database = openOpenClawAgentDatabase({ agentId: "main", path: original });
      const identity = readOpenClawAgentDatabaseIdentity(database);
      const alias = state.statePath("selected");
      fs.symlinkSync(state.statePath("original"), alias, "junction");
      const retarget = () => {
        fs.unlinkSync(alias);
        fs.symlinkSync(state.statePath("replacement"), alias, "junction");
      };
      const target = {
        agentId: "main",
        canonicalKey: sessionKey,
        storeKey: sessionKey,
        storePath: state.statePath("selected", "store.json"),
        readSource: {
          agentId: "main",
          path: database.path,
          databaseIdentity: identity.identity,
          databaseBirthtime: identity.birthtime,
        },
      };
      const readDirectory = fs.readdirSync;
      let listingDenied = false;
      const directoryRead =
        listing === "denied"
          ? vi.spyOn(fs, "readdirSync").mockImplementation((...args) => {
              if (String(args[0]) === alias) {
                listingDenied = true;
                throw Object.assign(new Error("Synthetic directory listing denied"), {
                  code: "EACCES",
                });
              }
              return readDirectory(...args);
            })
          : undefined;
      if (directoryRead) {
        syncBuiltinESMExports();
      }
      await using cleanup = new AsyncDisposableStack();
      cleanup.defer(() => {
        directoryRead?.mockRestore();
        if (directoryRead) {
          syncBuiltinESMExports();
        }
      });
      if (phase === "before") {
        retarget();
        await expect(
          prepareSessionSharingSource(target, () => {}).then((prepared) => prepared.release()),
        ).rejects.toThrow("Session sharing source changed");
        return;
      }
      const prepared = await prepareSessionSharingSource(target, () => {});
      cleanup.defer(() => prepared.release());
      expect(prepared.target?.entry.sessionId).toBe("identical");
      if (listing === "denied") {
        expect(listingDenied).toBe(true);
      }
      retarget();
      expect(() => prepared.assertCurrent()).toThrow("Session sharing source changed");
    }),
);

it.each([
  { kind: "alias", agentId: "main" },
  { kind: "global", agentId: "work" },
  { kind: "unknown", agentId: "main" },
])(
  "admits missing $agentId $kind session authority without caller-thread SQL",
  ({ kind, agentId }) =>
    withOpenClawTestState({ scenario: "minimal" }, async () => {
      let cfg = rolePolicyConfig();
      if (kind === "global") {
        cfg = {
          ...cfg,
          agents: { ownership: "explicit", entries: { main: {}, work: {} } },
          session: { ...cfg.session, scope: "global" },
        };
      }
      const client = roleClient("write", "new-session-owner");
      const scope = {
        agentId,
        sessionKey: kind === "unknown" ? "unknown" : "global",
      };
      const route = await resolveGatewaySessionStoreTargetInWorker({
        cfg,
        key: kind === "alias" ? "agent:main:main" : scope.sessionKey,
        agentId: scope.agentId,
        projection: "list",
        exactRead: true,
        readOnly: false,
      });
      const qualified = await prepareQualifiedSessionEntryTarget({
        ...route,
        requestedKey: kind === "alias" ? route.canonicalKey : scope.sessionKey,
        storeKey: route.canonicalKey,
        readSource: route.capturedReadSource,
      });
      const effect = vi.fn();
      const host = observeHostDataSql();
      try {
        const authorization = await authorize(client, scope, () => cfg);
        await withQualifiedGatewaySessionEntry({
          cfg,
          target: qualified,
          logicalStorePath: route.storePath,
          includeMembership: true,
          assertConfigCurrent: () => {},
          consume: (latest, membership, assertSourceCurrent) => {
            expect(latest.legacyKey ?? latest.canonicalKey).toBe(route.canonicalKey);
            const prepared = {
              agentId: latest.agentId,
              storePath: latest.storePath,
              sessionKey: latest.canonicalKey,
              entry: latest.entry,
              readSource: latest.capturedReadSource,
              members: membership.get(latest.legacyKey ?? latest.canonicalKey) ?? [],
            };
            return authorization.withPreparedCurrent!(
              prepared,
              () => {
                if (kind === "global" || kind === "unknown") {
                  const wrongOwnerEffect = vi.fn();
                  expect(() =>
                    authorization.withPreparedCurrent!(
                      { ...prepared, sessionKey: `agent:other:${kind}`, members: [] },
                      wrongOwnerEffect,
                      assertSourceCurrent,
                    ),
                  ).toThrow("session changed");
                  expect(wrongOwnerEffect).not.toHaveBeenCalled();
                }
                cfg = { ...cfg, logging: { level: "debug" } };
                authorization.assertCurrent();
                authorization.assertTargetCurrent(scope);
                effect();
              },
              assertSourceCurrent,
            );
          },
        });
        await authorization.admittedInputAuthority!.withCurrent((facts, assertCurrent) => {
          expect(facts).toMatchObject({
            sessionKey: route.canonicalKey,
            entry: undefined,
            members: [],
          });
          assertCurrent();
          authorization.assertCurrent();
        });
        expect(effect).toHaveBeenCalledOnce();
        expect(host.queries).toEqual([]);
      } finally {
        host.restore();
      }
    }),
);

function invalidateSessionReadFacts(scope: { agentId: string; sessionKey: string }) {
  sessionChanges.invalidate({
    ...scope,
    storePath: resolveOpenClawAgentSqlitePath(scope),
    factsInvalidated: true,
  });
}

it("does not replay an authorization consumer after its own effect changes the row", () =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    let cfg = rolePolicyConfig();
    const client = roleClient("write", "consumer-owner");
    const scope = session;
    const entry = {
      sessionId: "consumer-session",
      updatedAt: 1,
      createdActor: createdActor(client.authenticatedUserProfile!.profileId),
    };
    replaceSessionEntrySync(scope, entry);
    const authorization = await authorize(client, scope, () => cfg);
    using _ = { [Symbol.dispose]: () => authorization.release?.() };
    cfg = { ...cfg, logging: { level: "debug" } };
    const effect = vi.fn();
    await authorization.withCurrent!(() => {
      effect();
      replaceSessionEntrySync(scope, { ...entry, updatedAt: effect.mock.calls.length + 1 });
      authorization.assertCurrent();
    });
    expect(effect).toHaveBeenCalledOnce();
  }));

it.each([
  { scopeName: "operator.write", change: "none" },
  { scopeName: "operator.sessions.write", change: "none" },
  { scopeName: "operator.sessions.write", change: "foreign-reset" },
  { scopeName: "operator.sessions.write", change: "replacement" },
] as const)(
  "stages $scopeName idle-rollover input while retaining lifecycle custody ($change)",
  ({ scopeName, change }) =>
    withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const cfg = {
        ...rolePolicyConfig(),
        agents: { defaults: { workspace: state.workspaceDir } },
        session: { reset: { mode: "idle" as const, idleMinutes: 1 } },
      };
      const client = roleClient("write", "idle-rollover-owner");
      client.connect.scopes = [scopeName];
      const scope = session;
      const entry = {
        sessionId: "idle-rollover-session",
        lifecycleRevision: "before-idle-rollover",
        updatedAt: Date.now(),
        lastInteractionAt: 1,
        createdActor: createdActor(client.authenticatedUserProfile!.profileId),
      };
      replaceSessionEntrySync(scope, entry);
      const authorization = await authorize(
        client,
        scope,
        () => cfg,
        scopeName === "operator.sessions.write" ? scopeName : undefined,
      );
      using _ = { [Symbol.dispose]: () => authorization.release?.() };
      const target = captureSessionTarget({
        ...scope,
        storeScope: resolveSessionStorePathForScope(scope, cfg),
        incarnation: entry.sessionId,
      });
      const runId = `idle-rollover-${change}`;
      const registration = registerChatAbortController({
        ...scope,
        sessionId: entry.sessionId,
        target,
        runId,
        timeoutMs: 60_000,
      });
      const sourceRef = registration.entry!;
      const effect = await beginSessionEffect({
        target,
        sourceInput: sourceRef.input,
        assertAllowed: () => authorization.assertCurrent(),
        onInterrupt: () => work.release(),
      });
      const work = createChatSendWorkAdmission({
        admission: effect,
        logGateway: { warn: vi.fn() },
      });
      const lifecycleGeneration = getAgentEventLifecycleGeneration();
      const admission = createChatSendPendingInputAdmission({
        runId,
        sessionMutationAuthorization: authorization,
        assertCustodyLifetimeCurrent: () =>
          assertChatSendWorkAdmissionCurrent({
            retainedWork: work,
            admission: effect,
            lifecycleGeneration,
            controller: registration.controller,
            sourceRef,
          }),
      });
      const initialize = (body: string) =>
        initSessionState({
          cfg,
          commandAuthorized: true,
          expectedExistingSessionId: entry.sessionId,
          ctx: finalizeInboundContext({
            Body: body,
            SessionKey: scope.sessionKey,
            From: "idle-rollover-owner",
            To: "assistant",
            Provider: "webchat",
            Surface: "webchat",
            ChatType: "direct",
          }),
        });
      let receipt: SessionPendingInputReceipt | undefined;
      let commitChecks = 0;
      const commit = sqliteWorkerOwnerProbe.admission(workerAdmission, (request, grant, check) => {
        let publication = asOptionalRecord(asOptionalRecord(request.facts)?.publication);
        if (publication?.kind === "session-actor-admission") {
          publication = asOptionalRecord(publication.publication);
        }
        const staged = asOptionalRecord(publication?.receipt);
        if (
          request.stage === "commit" &&
          publication?.kind === "pending-input-settlement-custody" &&
          staged?.operation === "stage" &&
          staged.runId === runId
        ) {
          commitChecks += 1;
        }
        check(request, grant);
      });
      try {
        const reset = await effect.run(() => initialize("Continue after the idle interval."));
        expect(reset.isNewSession).toBe(true);
        expect(reset.resetTriggered).toBe(false);
        expect(reset.sessionId).toBe(entry.sessionId);
        expect(reset.sessionEntry.lifecycleRevision).not.toBe(entry.lifecycleRevision);
        expect(effect.isActive()).toBe(true);
        expect(() => authorization.assertCurrent()).toThrow("session changed before chat.send");

        if (change === "foreign-reset") {
          const foreign = await initialize("/new");
          expect(foreign.sessionId).toBe(entry.sessionId);
          expect(foreign.sessionEntry.lifecycleRevision).not.toBe(
            reset.sessionEntry.lifecycleRevision,
          );
        } else if (change === "replacement") {
          await runSessionMutation({
            target,
            kind: "reset",
            policy: "preempt",
            preempt: { cause: "reset", activeRun: "abort", waitingInputs: "cancel" },
            run: async () => {
              replaceSessionEntrySync(scope, { ...reset.sessionEntry, sessionId: "replacement" });
            },
          });
          expect(() => authorization.assertAdmittedInputCurrent!()).toThrow("session changed");
        }
        const pending = stageSessionPendingInput(
          { ...scope, sessionId: entry.sessionId },
          {
            ...admission,
            message: {
              role: "user",
              content: "Continue after the idle interval.",
              timestamp: 1,
              idempotencyKey: `${runId}:user`,
            },
          },
        );
        if (change === "none") {
          receipt = await pending;
          expect(receipt).toBeDefined();
          expect(commitChecks).toBe(1);
          expect(
            await listSessionPendingInputs({ ...scope, sessionId: entry.sessionId }),
          ).toMatchObject({
            total: 1,
            items: [{ runId, message: { content: "Continue after the idle interval." } }],
          });
        } else {
          await expect(pending).rejects.toThrow("Chat admission ended or was cancelled");
          expect(commitChecks).toBe(0);
          expect(await listSessionPendingInputs({ ...scope, sessionId: entry.sessionId })).toEqual({
            items: [],
            total: 0,
          });
        }
      } finally {
        commit.mockRestore();
        receipt?.finish("interrupted", "failed");
        await receipt?.settled?.();
        work.release();
        registration.cleanup();
        await effect.released;
        await sourceRef.input.settlement.promise;
      }
    }),
);

it.for([false, true])(
  "checks committed chat authority while an unrelated writer is held (revoked=%s)",
  (revoked, { signal }) =>
    withOpenClawTestState({ scenario: "minimal" }, async () => {
      const cfg = rolePolicyConfig();
      const client = roleClient("view", "contended-member");
      const scope = await memberSession(client);
      const identityId = client.authenticatedUserProfile!.profileId;
      const authorization = await authorize(client, scope, () => cfg);
      if (revoked) {
        await removeSessionMember(scope, identityId);
      }
      const gate = createEnteredGate();
      const writer = runOpenClawAgentWriteAdmission(scope, gate.wait);
      const effect = vi.fn(() => "accepted");
      try {
        await withinTest(gate.entered, signal);
        const checked = authorization.withCurrent!(effect);
        if (revoked) {
          await expect(withinTest(checked, signal)).rejects.toThrow(
            "session is read-only for this connection",
          );
          expect(effect).not.toHaveBeenCalled();
        } else {
          expect(await withinTest(checked, signal)).toBe("accepted");
          expect(effect).toHaveBeenCalledOnce();
        }
      } finally {
        gate.release();
        await writer;
        authorization.release?.();
      }
    }),
);

it("recognizes an offline writer's invitation without a resident Gateway catalog", () =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    const cfg = rolePolicyConfig();
    const owner = roleClient("view", "reminder-owner");
    const ownerId = owner.authenticatedUserProfile!.profileId;
    const invited = ensureProfileForEmail("offline-writer@example.test");
    replaceSessionEntrySync(session, {
      sessionId: "reminder",
      updatedAt: 1,
      visibility: "read-only",
      createdActor: createdActor(ownerId),
    });
    await addSessionMember(session, { identityId: invited.id, addedBy: ownerId });
    expect(isUserProfileCatalogReady()).toBe(false);
    const authorization = await authorize(owner, session, () => cfg);
    using _ = { [Symbol.dispose]: () => authorization.release?.() };
    expect(authorization.hasInvitedSessionWriter).toBe(true);
  }));

it("keeps committing lifecycle facts authoritative over older published sharing", () =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    const cfg = rolePolicyConfig();
    const client = roleClient("view", "transaction-member");
    const scope = await memberSession(client);
    const authorization = await authorize(client, scope, () => cfg);
    using _ = { [Symbol.dispose]: () => authorization.release?.() };
    const input = authorization.admittedInputAuthority!;
    const effect = vi.fn();
    await input.withCurrent((facts, assertSourceCurrent) => {
      expect(facts.members).toContainEqual(
        expect.objectContaining({ identityId: client.authenticatedUserProfile!.profileId }),
      );
      const committing = {
        ...facts,
        entry: { ...facts.entry!, lifecycleRevision: "transaction-successor" },
      };
      expect(() => input.withPreparedCurrent(committing, effect, assertSourceCurrent)).toThrow(
        "session changed",
      );
    });
    authorization.assertAdmittedInputCurrent!();
    expect(effect).not.toHaveBeenCalled();
  }));

it.each(["worker-before-read", "reset-before-read", "owner-before-consume"] as const)(
  "retains admitted access but refuses changed custody (%s)",
  (boundary) =>
    withOpenClawTestState({ scenario: "minimal" }, async () => {
      const cfg = rolePolicyConfig();
      const client = roleClient("view", "worker-member");
      const scope = await memberSession(client);
      const authorization = await authorize(client, scope, () => cfg);
      using _ = { [Symbol.dispose]: () => authorization.release?.() };
      await authorization.admittedInputAuthority!.withCurrent((facts, assertCurrent) => {
        expect(facts).toMatchObject({
          entry: { sessionId: "sid" },
          members: [{ identityId: client.authenticatedUserProfile!.profileId }],
        });
        assertCurrent();
        authorization.assertCurrent();
      });
      const read = sessionStoreLane.pool.run.bind(sessionStoreLane.pool);
      let revoked = false;
      let closing: Promise<void> | undefined;
      const runExternalClose = AsyncLocalStorage.snapshot();
      const spy = vi.spyOn(sessionStoreLane.pool, "run").mockImplementation(async (...args) => {
        const reply = await read(...args);
        const kind =
          reply.ok &&
          typeof reply.value === "object" &&
          reply.value !== null &&
          "kind" in reply.value
            ? reply.value.kind
            : undefined;
        if (boundary.endsWith("before-consume") && !revoked && kind === "session-exact-entries") {
          revoked = true;
          closing = runExternalClose(closeOpenClawAgentDatabasesAsync);
        }
        return reply;
      });
      const effect = vi.fn();
      try {
        if (boundary === "worker-before-read") {
          await removeSessionMember(scope, client.authenticatedUserProfile!.profileId);
        } else if (boundary === "reset-before-read") {
          replaceSessionEntrySync(scope, {
            sessionId: "sharing-successor",
            lifecycleRevision: "successor",
            updatedAt: 2,
            visibility: "read-only",
            createdActor: createdActor("another-profile"),
          });
        } else {
          invalidateSessionReadFacts(scope);
        }
        if (boundary === "worker-before-read") {
          await authorization.admittedInputAuthority!.withCurrent(effect);
          expect(effect).toHaveBeenCalledOnce();
          const fresh = await resolveSessionMutationAuthorizationAsync({
            client,
            method: "chat.send",
            requestParams: scope,
            context: { getRuntimeConfig: () => cfg } as GatewayRequestContext,
          });
          fresh.authorization?.release?.();
          expect(fresh.authorization).toBeUndefined();
          expect(fresh.error?.message).toContain("session is read-only for this connection");
        } else {
          await expect(authorization.admittedInputAuthority!.withCurrent(effect)).rejects.toThrow();
          expect(effect).not.toHaveBeenCalled();
        }
        if (boundary.endsWith("before-consume")) {
          expect(revoked).toBe(true);
        }
      } finally {
        spy.mockRestore();
        await closing;
      }
    }),
);

it.each(["membership", "routing", "policy"] as const)(
  "rechecks %s changes within the consuming frame",
  (change) =>
    withOpenClawTestState({ scenario: "minimal" }, async () => {
      let cfg = rolePolicyConfig();
      const client = roleClient("view", "scoped-member");
      const scope = await memberSession(client);
      const authorization = await authorize(client, scope, () => cfg);
      const effect = vi.fn(() => {
        authorization.assertCurrent();
        if (change === "membership") {
          removeSessionMemberSync(scope, client.authenticatedUserProfile!.profileId);
        } else if (change === "policy") {
          cfg = restrictView(cfg, { agents: [] });
        } else {
          cfg = { ...cfg, session: { store: "replacement/sessions.json" } };
        }
        expect(() => authorization.assertCurrent()).toThrow();
      });
      await authorization.withCurrent!(effect);
      expect(effect).toHaveBeenCalledOnce();
    }),
);

it.each(["role", "agent", "sandbox", "unprepared-role"] as const)(
  "keeps admitted role facts but retains config/data fences (%s)",
  (change) =>
    withOpenClawTestState({ scenario: "minimal" }, async () => {
      let cfg = rolePolicyConfig();
      const client =
        change === "unprepared-role"
          ? sharingPolicyClient({
              user: ensureProfileForEmail("unprepared-member@example.test").id,
            })
          : roleClient("view", "policy-member");
      if (change === "unprepared-role") {
        setUserProfileRole(client.authenticatedUserProfile!.profileId, "view");
        expect(client.preparedSessionProfile).toBeUndefined();
      }
      const scope = await memberSession(client);
      const authorization = await authorize(client, scope, () => cfg);
      await authorization.withCurrent!(() => authorization.assertCurrent());
      if (change === "role" || change === "unprepared-role") {
        setUserProfileRole(client.authenticatedUserProfile!.profileId, "none");
      } else {
        cfg = restrictView(cfg, change === "agent" ? { agents: [] } : { sandbox: "required" });
      }
      const effect = vi.fn();
      if (change === "role" || change === "unprepared-role") {
        await authorization.withCurrent!(effect);
        expect(effect).toHaveBeenCalledOnce();
      } else {
        await expect(authorization.withCurrent!(effect)).rejects.toThrow();
        expect(effect).not.toHaveBeenCalled();
      }
      if (change === "unprepared-role") {
        expect(client.preparedSessionProfile).toBeUndefined();
      }
    }),
);

it.each(["other connection", "replacement", "settings", "later retry"] as const)(
  "scopes the first-chat creation receipt to normalization (%s)",
  (change) =>
    withOpenClawTestState({ scenario: "minimal" }, async () => {
      const cfg = rolePolicyConfig();
      const client = roleClient("write", "early-sender");
      const pending = await authorize(client, session, () => cfg);
      using cleanup = new DisposableStack();
      cleanup.defer(() => pending.release?.());
      const creator = await authorize(
        change === "other connection" ? { ...client } : client,
        session,
        () => cfg,
      );
      cleanup.defer(() => creator.release?.());
      const entry = {
        sessionId: "original",
        updatedAt: 1,
        createdActor: createdActor(client.authenticatedUserProfile!.profileId),
        ...(change === "settings" ? { permissionMode: "workspace" as const } : {}),
      };
      replaceSessionEntrySync(session, entry);
      creator.recordCreatedSession!({
        ...session,
        storePath: resolveSessionStorePathForScope(session, cfg),
        sessionId: entry.sessionId,
        entry,
      });
      if (change === "replacement" || change === "later retry") {
        replaceSessionEntrySync(session, { ...entry, sessionId: "replacement", updatedAt: 2 });
      }
      const adopt = readChatSendSessionAdoption(pending)!;
      if (change === "later retry") {
        await adopt({ ...session, assertAdoptedEntry: () => {} });
        pending.assertCurrent();
        return;
      }
      const adoption = adopt.beforeAdmission!();
      if (change === "settings") {
        expect(adoption).toBeDefined();
        await adoption;
        pending.assertCurrent();
        return;
      }
      if (change === "other connection") {
        expect(adoption).toBeUndefined();
      } else {
        await expect(adoption).rejects.toThrow("session changed");
      }
      expect(() => pending.assertCurrent()).toThrow("session changed");
    }),
);

it.each([
  { creator: "sender", restricted: false, refusal: undefined },
  {
    creator: "another profile",
    restricted: false,
    refusal: "session changed",
  },
  { creator: "sharing", restricted: false, refusal: "session changed" },
  {
    creator: "sender",
    restricted: true,
    refusal: "This chat already has its own permission settings. Send the message again.",
  },
] as const)(
  "chat.send admitted for an absent session with write access to others adopts a $creator creation (restricted=$restricted)",
  ({ creator, restricted, refusal }) =>
    withOpenClawTestState({ scenario: "minimal" }, async () => {
      const cfg = rolePolicyConfig();
      const client = roleClient("write", "concurrent-sender");
      const senderId = client.authenticatedUserProfile!.profileId;
      const otherId = ensureProfileForEmail("concurrent-other@example.test").id;
      const authorization = await authorize(client, session, () => cfg);
      using _ = { [Symbol.dispose]: () => authorization.release?.() };
      authorization.assertCurrent();
      replaceSessionEntrySync(session, {
        sessionId: "concurrent",
        updatedAt: 1,
        visibility: "shared",
        ...(restricted ? { permissionMode: "workspace" as const } : {}),
        createdActor: createdActor(creator === "another profile" ? otherId : senderId),
      });
      if (creator === "sharing") {
        await addSessionMember(session, { identityId: otherId, addedBy: senderId });
      }
      expect(() => authorization.assertCurrent()).toThrow("session changed before chat.send");
      const adoption = readChatSendSessionAdoption(authorization)!({
        ...session,
        assertAdoptedEntry: (entry) =>
          assertAdoptedChatSendSessionSettings({
            admitted: Object.freeze({ permissionMode: undefined, toolOverrides: undefined }),
            entry,
            expectedPermissionMode: undefined,
            expectedToolOverrides: undefined,
          }),
      });
      if (refusal) {
        await expect(adoption).rejects.toThrow(refusal);
        expect(() => authorization.assertCurrent()).toThrow("session changed before chat.send");
        return;
      }
      await adoption;
      authorization.assertCurrent();
      replaceSessionEntrySync(session, {
        sessionId: "replacement",
        updatedAt: 2,
        createdActor: createdActor(senderId),
      });
      expect(() => authorization.assertCurrent()).toThrow("session changed before chat.send");
    }),
);

it.each([false, true])(
  "chat.send admitted for an absent session adopts a sender creation only in the admitted physical store (replaced=%s)",
  (replaced) =>
    withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const original = state.statePath("original-store");
      const replacement = state.statePath("replacement-store");
      const selected = state.statePath("selected-store");
      const cfg = { ...rolePolicyConfig(), session: { store: `${selected}/sessions.json` } };
      const client = roleClient("write", "store-sender");
      const senderId = client.authenticatedUserProfile!.profileId;
      const writeStore = (directory: string, sessionKey: string, sessionId: string) => {
        fs.mkdirSync(directory, { recursive: true });
        const database = openOpenClawAgentDatabase({
          agentId: "main",
          path: `${directory}/openclaw-agent.sqlite`,
        });
        replaceSessionEntrySync(
          { agentId: "main", sessionKey, storePath: database.path },
          { sessionId, updatedAt: 1, visibility: "shared", createdActor: createdActor(senderId) },
        );
        return database.path;
      };
      writeStore(original, "agent:main:unrelated", "unrelated");
      writeStore(replacement, "agent:main:unrelated", "unrelated");
      fs.symlinkSync(original, selected, "junction");
      const authorization = await authorize(client, session, () => cfg);
      using _ = { [Symbol.dispose]: () => authorization.release?.() };
      authorization.assertCurrent();
      if (replaced) {
        fs.unlinkSync(selected);
        fs.symlinkSync(replacement, selected, "junction");
      }
      writeStore(replaced ? replacement : original, session.sessionKey, "new");
      const adoption = readChatSendSessionAdoption(authorization)!({
        ...session,
        assertAdoptedEntry: () => {},
      });
      if (replaced) {
        await expect(adoption).rejects.toThrow("session changed before chat.send");
        return;
      }
      await adoption;
      authorization.assertCurrent();
    }),
);

it.each([
  { roles: false, adopted: true },
  { roles: true, adopted: false },
])(
  "chat.send from a device-token client with the owner profile adopts the owner's concurrent creation only without operator roles (roles=$roles)",
  ({ roles, adopted }) =>
    withOpenClawTestState({ scenario: "minimal" }, async () => {
      const cfg = roles ? rolePolicyConfig() : {};
      const client = sharingPolicyClient({ user: GATEWAY_OWNER_PROFILE_ID });
      const authorization = await authorize(client, session, () => cfg as PolicyConfig);
      using _ = { [Symbol.dispose]: () => authorization.release?.() };
      replaceSessionEntrySync(session, {
        sessionId: "owner-device",
        updatedAt: 1,
        createdActor: createdActor(GATEWAY_OWNER_PROFILE_ID),
      });
      const adoption = readChatSendSessionAdoption(authorization)!({
        ...session,
        assertAdoptedEntry: () => {},
      });
      if (!adopted) {
        await expect(adoption).rejects.toThrow("session changed before chat.send");
        return;
      }
      await adoption;
      authorization.assertCurrent();
    }),
);

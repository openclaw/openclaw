import assert from "node:assert/strict";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { upsertSessionEntryCore } from "../config/sessions/session-accessor.js";
import { readSessionMembersInWorker } from "../config/sessions/session-sharing-store.js";
import { addSessionMember } from "../config/sessions/session-sharing-store.native.js";
import { GatewayOperatorAccessUnavailableError } from "../infra/operator-authority-error.js";
import { registerRpcSource } from "../sessions/session-controller.rpc-sources.js";
import { createAgentDatabaseStartupObservation } from "../state/agent-database-startup-observation.js";
import { closeOpenClawAgentDatabasesForTest } from "../state/openclaw-agent-db.js";
import { prepareUserProfileCatalog } from "../state/user-profile-list.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { prepareGatewayRecipientProfile } from "./expected-profile.js";
import { authorizeOperatorScopesForMethod } from "./method-scopes.js";
import { createDirectChatContext } from "./server-chat.agent-events.test-helpers.js";
import { createRequestGatewayMethodRegistry } from "./server-methods.js";
import { authorizeGatewayRequestPreDispatch } from "./server-methods/request-authorization.js";
import { seedSharedProfileSession } from "./server-methods/sessions-sharing-state.test-support.js";
import type { GatewayClient, GatewayRequestContext } from "./server-methods/types.js";
import { bindSessionRowProjection } from "./session-row-projection-access.js";
import { createSessionRowProjection } from "./session-row-projection.js";
import { resolveSessionMutationAuthorizationAsync } from "./session-sharing-authorization-async.js";
import { authorizeSessionSharingTarget } from "./session-sharing-policy.js";
import {
  allowedSessionVisibilities,
  authorizeIncognitoSessionTarget,
  authorizeResolvedSessionMutationAsync,
  createSessionListEntryFilter,
  resolveSessionSharingRole,
  resolveSessionSharingTargetAsync,
  resolveSessionVisibility,
  SessionMutationAuthorizationChangedError,
} from "./session-sharing.js";
import {
  canReceivePreparedSessionEvent,
  sharingPolicyClient as client,
  sharingPolicyTarget as target,
  roleClient,
  rolePolicyConfig,
} from "./session-sharing.test-utils.js";
import { createRpcSourceForTest } from "./test-helpers.rpc-source.js";

const authorizationReleases: Array<() => void> = [];

afterEach(() => {
  for (const release of authorizationReleases.splice(0)) {
    release();
  }
  closeOpenClawAgentDatabasesForTest();
});

async function captureMutationAuthorization(
  params: Parameters<typeof resolveSessionMutationAuthorizationAsync>[0],
) {
  const result = await resolveSessionMutationAuthorizationAsync(params);
  if (result.authorization?.release) {
    authorizationReleases.push(result.authorization.release);
  }
  return result;
}

type SharingTarget = Parameters<typeof resolveSessionSharingRole>[0]["target"];

function isListed(
  requestClient: GatewayClient,
  sessionKey: string,
  entry: SharingTarget["entry"],
): boolean {
  return createSessionListEntryFilter({ client: requestClient })?.(sessionKey, entry) ?? true;
}

describe("session sharing policy", () => {
  it("reserves communication changes for the direct human creator or administrator", async () => {
    await withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
      const cfg = rolePolicyConfig();
      setRuntimeConfigSnapshot(cfg);
      const creator = roleClient("write", "communication-creator");
      const peer = roleClient("write", "communication-peer");
      using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
      const creatorId = creator.authenticatedUserProfile?.profileId;
      if (!creatorId) {
        throw new Error("expected verified creator");
      }
      const scope = { agentId: "main", sessionKey: "agent:main:communication" };
      await seedSharedProfileSession(scope.sessionKey, "communication-session", creatorId);
      const context = createDirectChatContext({ getRuntimeConfig: () => cfg });
      const authorize = (requestClient: GatewayClient, many = false) =>
        captureMutationAuthorization({
          client: requestClient,
          method: many ? "sessions.patchMany" : "sessions.patch",
          requestParams: many
            ? { targets: [{ key: scope.sessionKey }], patch: { communication: null } }
            : { key: scope.sessionKey, communication: { receive: "never" } },
          context,
        });
      for (const many of [false, true]) {
        expect((await authorize(peer, many)).error).toMatchObject({ code: "FORBIDDEN" });
        expect((await authorize(creator, many)).error).toBeNull();
      }
      const admin = roleClient("write", "communication-admin");
      admin.connect.scopes = ["operator.admin"];
      expect((await authorize(admin)).error).toBeNull();
      expect(
        (await authorize({ ...admin, internal: { syntheticClient: true } })).error,
      ).toMatchObject({
        code: "FORBIDDEN",
        message: "Session communication settings require a direct human request.",
      });
      const handOver = await captureMutationAuthorization({
        client: { ...admin, internal: { syntheticClient: true } },
        method: "sessions.patch",
        requestParams: {
          key: scope.sessionKey,
          sidebarParentKey: "agent:main:supervisor",
          reportsToParent: true,
        },
        context,
      });
      expect(handOver.error).toMatchObject({
        code: "FORBIDDEN",
        message: "Only a person can hand over a chat.",
      });
      const admitted = await authorize(creator);
      creator.authenticatedUserProfile = peer.authenticatedUserProfile;
      expect(() => admitted.authorization?.assertCurrent()).toThrow(
        SessionMutationAuthorizationChangedError,
      );
    });
  });

  it("only lets people with chat access advance a pending restart resume", async () => {
    await withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
      const cfg = rolePolicyConfig();
      setRuntimeConfigSnapshot(cfg);
      const owner = roleClient("write", "restart-wait-owner");
      const outsider = roleClient("write", "restart-wait-outsider");
      using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
      const sessionKey = "agent:main:restart-wait";
      const ownerId = owner.authenticatedUserProfile?.profileId;
      assert(ownerId, "expected verified owner");
      await seedSharedProfileSession(sessionKey, "restart-wait", ownerId);
      await upsertSessionEntryCore({ agentId: "main", sessionKey }, { visibility: "draft" });
      const context = createDirectChatContext({ getRuntimeConfig: () => cfg });
      const send = { sessionKey, message: "Hello", idempotencyKey: "restart-wait" };
      const authorize = (requestClient: GatewayClient, requestParams: unknown = send) =>
        captureMutationAuthorization({
          client: requestClient,
          method: "chat.send",
          requestParams,
          context,
        });
      const refusal = (await authorize(outsider)).error;
      expect(refusal).not.toBeNull();
      const recovery = createAgentDatabaseStartupObservation(
        new Map(),
        new AbortController().signal,
      );
      const unavailable = new GatewayOperatorAccessUnavailableError();
      const prioritize = vi.fn();
      const settled = new Promise<void>(() => {});
      const resume = Object.assign(
        vi.fn(() => Promise.reject(unavailable)),
        { settled },
      );
      recovery.registerInputRecovery("main", {
        sessions: new Map([[sessionKey, Promise.resolve()]]),
        completion: new Promise(() => {}),
        prioritize,
        deferred: new Map([[sessionKey, resume]]),
      });
      context.agentDatabaseStartup = recovery;
      expect((await authorize(outsider)).error).toEqual(refusal);
      expect.soft(prioritize).not.toHaveBeenCalled();
      expect(resume).not.toHaveBeenCalled();
      expect((await authorize(owner, { sessionKey })).error).toBeNull();
      await expect(authorize(owner)).rejects.toBe(unavailable);
      expect(resume).toHaveBeenCalledOnce();
    });
  });

  it.each(["view", "invited"] as const)(
    "keeps %s membership reads while limiting narrow writes to the caller's own rows",
    async (role) => {
      await withOpenClawTestState(
        { scenario: "minimal", prepareProfileCatalog: true },
        async () => {
          const cfg = rolePolicyConfig();
          setRuntimeConfigSnapshot(cfg);
          const owner = roleClient(role, "narrow-owner");
          const member = roleClient(role, "narrow-member");
          using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
          const ownerId = owner.authenticatedUserProfile?.profileId;
          const memberId = member.authenticatedUserProfile?.profileId;
          if (!ownerId || !memberId) {
            throw new Error("expected verified fixture profiles");
          }
          const scope = { agentId: "main", sessionKey: "agent:main:narrow-owned" };
          await seedSharedProfileSession(scope.sessionKey, "narrow-owned", ownerId);
          const row = await resolveSessionSharingTargetAsync({ cfg, ...scope });
          if (!row) {
            throw new Error("expected persisted fixture session");
          }
          addSessionMember(
            { ...scope, storePath: row.storePath },
            { identityId: memberId, addedBy: ownerId, expectedSessionId: "narrow-owned" },
          );
          const context = createDirectChatContext({ getRuntimeConfig: () => cfg });
          const mutation = async (requestClient: GatewayClient) => {
            const admission = authorizeOperatorScopesForMethod(
              "sessions.patch",
              requestClient.connect.scopes ?? [],
            );
            expect(admission.allowed).toBe(true);
            return captureMutationAuthorization({
              client: requestClient,
              method: "sessions.patch",
              requestParams: { key: scope.sessionKey, label: "updated" },
              context,
              sessionScope: admission.allowed ? admission.sessionScope : undefined,
            });
          };
          expect((await mutation(member)).error).toBeNull();
          member.connect.scopes = ["operator.sessions.write"];
          expect(
            createSessionListEntryFilter({
              client: member,
              cfg,
              membership: new Set([memberId]),
            })?.(scope.sessionKey, row.entry),
          ).toBe(true);
          expect((await mutation(member)).error).toMatchObject({ code: "FORBIDDEN" });
          expect(
            await authorizeResolvedSessionMutationAsync({ cfg, client: member, ...scope }),
          ).toBeNull();
          owner.connect.scopes = ["operator.sessions.write"];
          const owned = await mutation(owner);
          expect(owned.error).toBeNull();
          expect(() => owned.authorization?.assertCurrent()).not.toThrow();

          owner.connect.scopes = ["operator.write"];
          owner.authenticatedUserProfile = member.authenticatedUserProfile;
          expect(() => owned.authorization?.assertCurrent()).toThrow(
            SessionMutationAuthorizationChangedError,
          );
          expect(() => owned.authorization?.assertTargetCurrent(scope)).toThrow(
            SessionMutationAuthorizationChangedError,
          );
        },
      );
    },
  );

  it("denies starting a run on an existing foreign-agent session despite foreign-session write access", async () => {
    await withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
      const cfg = rolePolicyConfig(["guest-agent"]);
      setRuntimeConfigSnapshot(cfg);
      const writer = roleClient("write", "foreign-agent-writer");
      const owner = ensureProfileForEmail("foreign-agent-owner@example.test");
      using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
      const sessionKey = "agent:main:existing-maintainer-session";
      await seedSharedProfileSession(sessionKey, "existing-maintainer-session", owner.id);

      expect(
        await authorizeResolvedSessionMutationAsync({
          cfg,
          client: writer,
          sessionKey,
          agentId: "main",
        }),
      ).toMatchObject({ code: "FORBIDDEN", message: expect.stringContaining("main") });
      const context = { getRuntimeConfig: () => cfg } as GatewayRequestContext;
      for (const [method, requestParams, allowed] of [
        ["agent", { sessionKey }, false],
        ["chat.send", { sessionKey }, false],
        ["mcp.app.launch", { sessionKey }, false],
        ["mcp.app.settings", { sessionKey }, false],
        ["mcp.app.mention", { sessionKey }, false],
        ["mcp.app.callTool", { sessionKey }, false],
        ["mcp.app.formResource", { sessionKey }, false],
        ["sessions.goal.update", { sessionKey, action: "resume" }, false],
        ["sessions.providerReview.continue", { sessionKey }, false],
        ["message.action", { sessionKey }, false],
        ["send", { sessionKey }, false],
        ["sessions.dispatch", { key: sessionKey }, false],
        ["sessions.send", { key: sessionKey }, false],
        ["sessions.steer", { key: sessionKey }, false],
        ["talk.client.create", { sessionKey }, false],
        ["talk.session.create", { sessionKey }, false],
        ["tools.invoke", { sessionKey }, false],
        ["wake", { sessionKey }, false],
        ["sessions.patch", { key: sessionKey }, true],
        ["sessions.goal.update", { sessionKey, action: "pause" }, true],
        ["sessions.goal.clear", { sessionKey }, true],
      ] as const) {
        const result = await captureMutationAuthorization({
          client: writer,
          method,
          requestParams,
          context,
        });
        expect(result.error, method).toEqual(
          allowed
            ? null
            : expect.objectContaining({
                code: "FORBIDDEN",
                message: expect.stringContaining("main"),
              }),
        );
      }
    });
  });

  it("allows an exact receipt lookup without run permission but still binds both sessions", async () => {
    await withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
      const cfg = rolePolicyConfig(["guest-agent"]);
      setRuntimeConfigSnapshot(cfg);
      const writer = roleClient("write", "receipt-writer");
      const restricted = roleClient("none", "receipt-restricted");
      const owner = ensureProfileForEmail("receipt-owner@example.test");
      using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
      const parentKey = "agent:main:parent";
      const key = "agent:main:subagent:child";
      await seedSharedProfileSession(parentKey, "parent", owner.id);
      await seedSharedProfileSession(key, "child", owner.id);
      const context = createDirectChatContext({ getRuntimeConfig: () => cfg });
      const request = { key, parentKey, agentId: "main", sessionId: "child" };
      const receiptTarget = { runId: "run", taskRunId: "task", generation: 2, createdAt: 1 };
      const authorize = (caller: GatewayClient, requestParams: unknown) =>
        captureMutationAuthorization({
          client: caller,
          method: "sessions.subagentRecovery",
          requestParams,
          context,
        });
      for (const operation of ["resume", "retry", "takeover"]) {
        expect(
          (await authorize(writer, { ...request, action: operation, target: receiptTarget })).error,
        ).toMatchObject({
          code: "FORBIDDEN",
          message: expect.stringContaining("main"),
        });
        const receipt = await authorize(writer, {
          ...request,
          action: "inspect",
          operation,
          target: receiptTarget,
        });
        expect(receipt.error).toBeNull();
        expect(receipt.authorization).toBeDefined();
      }
      for (const incomplete of [{}, { target: receiptTarget }, { operation: "resume" }]) {
        expect(
          (await authorize(writer, { ...request, action: "inspect", ...incomplete })).error,
        ).toMatchObject({ code: "FORBIDDEN" });
      }
      const lookup = { ...request, action: "inspect", operation: "resume", target: receiptTarget };
      const roleId = restricted.authenticatedUserProfile?.profileId;
      assert(roleId);
      await seedSharedProfileSession(parentKey, "parent", roleId);
      expect((await authorize(restricted, lookup)).error).not.toBeNull();
      await seedSharedProfileSession(parentKey, "parent", owner.id);
      await seedSharedProfileSession(key, "child", roleId);
      expect((await authorize(restricted, lookup)).error).not.toBeNull();
    });
  });

  it("admits MCP App tool operations only in sessions meeting the requester's sandbox policy", async () => {
    await withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
      const cfg = rolePolicyConfig();
      cfg.gateway!.roles!.definitions!.write!.sandbox = "required";
      setRuntimeConfigSnapshot(cfg);
      const writer = roleClient("write", "sandbox-app-writer");
      using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
      const profileId = writer.authenticatedUserProfile?.profileId;
      if (!profileId) {
        throw new Error("expected verified App requester");
      }
      for (const sandbox of [undefined, "required"] as const) {
        const sessionKey = `agent:main:app-${sandbox ?? "existing"}`;
        await upsertSessionEntryCore(
          { agentId: "main", sessionKey },
          {
            sessionId: `app-${sandbox ?? "existing"}`,
            updatedAt: 1,
            visibility: "draft",
            createdActor: { type: "human", source: "profile", id: profileId },
            ...(sandbox ? { sandbox } : {}),
          },
        );
      }
      const projection = await createSessionRowProjection({ cfg, modelCatalog: [] });
      const context = bindSessionRowProjection(
        createDirectChatContext({ getRuntimeConfig: () => cfg }),
        () => projection,
      );
      const methodRegistry = createRequestGatewayMethodRegistry();
      try {
        await projection.ensureMaterialized();
        for (const sandbox of [undefined, "required"] as const) {
          const sessionKey = `agent:main:app-${sandbox ?? "existing"}`;
          for (const method of [
            "mcp.app.onboard",
            "mcp.app.launch",
            "mcp.app.settings",
            "mcp.app.mention",
            "mcp.app.callTool",
            "mcp.app.formResource",
          ]) {
            const result = await authorizeGatewayRequestPreDispatch({
              client: writer,
              method,
              requestParams: { sessionKey },
              context,
              methodRegistry,
            });
            try {
              expect(result.error, `${method}: ${sandbox ?? "existing"}`).toEqual(
                sandbox
                  ? null
                  : expect.objectContaining({
                      code: "FORBIDDEN",
                      message: expect.stringContaining("requires a sandboxed session"),
                    }),
              );
            } finally {
              result.sessionMutationAuthorization?.release?.();
              result.sessionAccessAuthority?.release();
            }
          }
        }
      } finally {
        projection.dispose();
      }
    });
  });

  it("enforces closed role ceilings above shared visibility while preserving explicit membership and admin access", async () => {
    await withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
      const cfg = rolePolicyConfig();
      setRuntimeConfigSnapshot(cfg);
      const owner = roleClient("none", "owner");
      using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
      const ownerId = owner.authenticatedUserProfile?.profileId;
      const sessionKey = "agent:main:team-shared";
      await seedSharedProfileSession(sessionKey, "session-team-shared", ownerId!);
      const sharedTarget = await resolveSessionSharingTargetAsync({ cfg, sessionKey });
      if (!sharedTarget) {
        throw new Error("expected persisted team session");
      }
      const sharing = { cfg, target: sharedTarget };

      for (const roleName of ["view", "suggest"] as const) {
        const viewer = roleClient(roleName);
        expect(resolveSessionSharingRole({ ...sharing, client: viewer, isMember: false })).toBe(
          "viewer",
        );
        expect(
          authorizeSessionSharingTarget({ ...sharing, client: viewer, isMember: false }),
        ).toMatchObject({
          details: { code: "SESSION_PARTICIPATION_REQUIRED", visibility: "shared" },
        });
        for (const [method, participationRequired] of [
          ["chat.send", true],
          ["mcp.app.callTool", true],
          ["mcp.app.updateModelContext", true],
          ["talk.client.create", true],
          ["talk.client.toolCall", true],
          ["talk.client.transcript", true],
          ["talk.client.close", true],
          ["talk.client.steer", true],
          ["talk.session.create", true],
          ["talk.session.steer", true],
          ["taskSuggestions.create", true],
          ["sessions.companion.reset", true],
          ["wake", true],
          ["sessions.assignOwner", true],
          ["chat.history", false],
          ["chat.startup", false],
          ["chat.metadata", false],
          ["sessions.companion.ask", false],
          ["sessions.companion.state", false],
        ] as const) {
          const result = await captureMutationAuthorization({
            client: viewer,
            method,
            requestParams: method === "sessions.assignOwner" ? { key: sessionKey } : { sessionKey },
            context: { getRuntimeConfig: () => cfg } as GatewayRequestContext,
          });
          if (participationRequired) {
            expect(result.error, `${roleName}: ${method}`).toMatchObject({
              details: { code: "SESSION_PARTICIPATION_REQUIRED" },
            });
          } else {
            expect(result.error, `${roleName}: ${method}`).toBeNull();
          }
        }

        addSessionMember(
          { agentId: "main", sessionKey },
          {
            identityId: viewer.authenticatedUserProfile!.profileId,
            addedBy: ownerId!,
            expectedSessionId: "session-team-shared",
          },
        );
        const isMember = (
          await readSessionMembersInWorker({ agentId: "main", sessionKey })
        ).members.some(
          (member) => member.identityId === viewer.authenticatedUserProfile!.profileId,
        );
        expect(resolveSessionSharingRole({ ...sharing, client: viewer, isMember })).toBe("member");
        expect(authorizeSessionSharingTarget({ ...sharing, client: viewer, isMember })).toBeNull();
      }

      const writer = roleClient("write");
      expect(resolveSessionSharingRole({ ...sharing, client: writer })).toBe("member");
      expect(authorizeSessionSharingTarget({ ...sharing, client: writer })).toBeNull();

      const unassigned = ensureProfileForEmail("unassigned@example.test");
      const { members } = await readSessionMembersInWorker({ agentId: "main", sessionKey });
      expect(
        authorizeSessionSharingTarget({
          ...sharing,
          client: client({ user: unassigned.id }),
          isMember: members.some((member) => member.identityId === unassigned.id),
        }),
      ).toMatchObject({ details: { code: "SESSION_PARTICIPATION_REQUIRED" } });
      expect(resolveSessionSharingRole({ ...sharing, client: owner })).toBe("owner");
      expect(authorizeSessionSharingTarget({ ...sharing, client: owner })).toBeNull();

      const admin = client({ user: unassigned.id, scopes: ["operator.admin"] });
      expect(resolveSessionSharingRole({ ...sharing, client: admin })).toBe("admin");
      expect(authorizeSessionSharingTarget({ ...sharing, client: admin })).toBeNull();
      expect(
        authorizeSessionSharingTarget({
          ...sharing,
          cfg: {},
          client: writer,
          isMember: members.some(
            (member) => member.identityId === writer.authenticatedUserProfile?.profileId,
          ),
        }),
      ).toBeNull();
      expect(authorizeSessionSharingTarget({ ...sharing, client: client({}) })).toMatchObject({
        code: "INVALID_REQUEST",
      });
      const systemOwner = client({});
      systemOwner.internal = { operatorRoleActor: { kind: "system" } };
      expect(authorizeSessionSharingTarget({ ...sharing, client: systemOwner })).toBeNull();
      expect(
        createSessionListEntryFilter({ cfg, client: client({}) })?.(sessionKey, sharedTarget.entry),
      ).toBe(false);
      expect(createSessionListEntryFilter({ cfg, client: systemOwner })).toBeUndefined();
      expect(
        await canReceivePreparedSessionEvent({
          cfg,
          client: client({}) as never,
          sessionKeys: [sessionKey],
        }),
      ).toBe(false);
    });
  });

  it("keeps draft and incognito carve-outs even for roles permitting foreign-session writes", async () => {
    await withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
      const cfg = rolePolicyConfig();
      setRuntimeConfigSnapshot(cfg);
      const writer = roleClient("write", "draft-writer");
      const owner = ensureProfileForEmail("draft-owner@example.test");
      using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };

      for (const visibility of ["draft", "incognito"] as const) {
        const sessionKey = `agent:main:dashboard:${visibility === "incognito" ? "incognito-" : ""}role-carveout`;
        await upsertSessionEntryCore(
          { agentId: "main", sessionKey },
          {
            sessionId: `session-${visibility}`,
            updatedAt: 1,
            visibility: visibility === "draft" ? "draft" : "shared",
            ...(visibility === "incognito" ? { incognito: true as const } : {}),
            createdActor: { type: "human", source: "profile", id: owner.id },
          },
        );
        const restricted = await resolveSessionSharingTargetAsync({ cfg, sessionKey });
        if (!restricted) {
          throw new Error("expected persisted restricted session");
        }
        expect(
          resolveSessionSharingRole({ cfg, client: writer, target: restricted, isMember: false }),
        ).toBe("viewer");
        const context = { getRuntimeConfig: () => cfg } as GatewayRequestContext;
        const authorization = await captureMutationAuthorization({
          client: writer,
          method: "chat.send",
          requestParams: { sessionKey },
          context,
        });
        expect(authorization.error).not.toBeNull();
      }
    });
  });

  it("hides foreign cron sessions with none access across listings, reads, mutations, and broadcasts", async () => {
    await withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
      const cfg = rolePolicyConfig();
      setRuntimeConfigSnapshot(cfg);
      const creator = roleClient("none", "cron-creator");
      const creatorId = creator.authenticatedUserProfile!.profileId;
      const restricted = roleClient("none", "restricted");
      using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
      const restrictedId = restricted.authenticatedUserProfile!.profileId;
      const foreignKey = "agent:main:cron:job-1:run:run-1";
      const ownKey = "agent:main:team-own";
      const foreignEntry = {
        sessionId: "session-cron-run",
        updatedAt: 1,
        createdVia: "cron" as const,
        createdActor: { type: "human" as const, source: "profile" as const, id: creatorId },
      };
      await upsertSessionEntryCore({ agentId: "main", sessionKey: foreignKey }, foreignEntry);
      await seedSharedProfileSession(ownKey, "session-team-own", restrictedId);
      addSessionMember(
        { agentId: "main", sessionKey: foreignKey },
        { identityId: restrictedId, addedBy: creatorId, expectedSessionId: foreignEntry.sessionId },
      );

      const entryFilter = createSessionListEntryFilter({ cfg, client: restricted });
      const creatorEntryFilter = createSessionListEntryFilter({ cfg, client: creator });
      expect(entryFilter?.(foreignKey, foreignEntry)).toBe(false);
      expect(creatorEntryFilter?.(foreignKey, foreignEntry)).toBe(true);
      expect(
        entryFilter?.(ownKey, {
          createdActor: { type: "human", source: "profile", id: restrictedId },
        }),
      ).toBe(true);
      for (const [requestClient, key, visible] of [
        [restricted, foreignKey, false],
        [creator, foreignKey, true],
        [restricted, ownKey, true],
      ] as const) {
        expect(
          await canReceivePreparedSessionEvent({
            cfg,
            client: requestClient as never,
            sessionKeys: [key],
          }),
        ).toBe(visible);
      }

      const context = { getRuntimeConfig: () => cfg } as GatewayRequestContext;
      for (const [method, requestParams] of [
        ["chat.history", { sessionKey: foreignKey }],
        ["chat.metadata", { sessionKey: foreignKey }],
        ["chat.send", { sessionKey: foreignKey }],
        ["mcp.app.callTool", { sessionKey: foreignKey }],
        ["mcp.app.updateModelContext", { sessionKey: foreignKey }],
        ["sessions.get", { key: foreignKey }],
        ["sessions.assignOwner", { key: foreignKey }],
        ["sessions.resolve", { key: foreignKey }],
        ["sessions.preview", { keys: [foreignKey] }],
        ["sessions.search", { sessionKeys: [foreignKey] }],
        ["sessions.files.list", { sessionKey: foreignKey }],
        ["sessions.files.get", { sessionKey: foreignKey }],
        ["sessions.branches.list", { sessionKey: foreignKey }],
        ["sessions.companion.ask", { sessionKey: foreignKey }],
        ["sessions.companion.reset", { sessionKey: foreignKey }],
        ["sessions.companion.state", { sessionKey: foreignKey }],
        ["artifacts.list", { sessionKey: foreignKey }],
        ["session.suggestions.list", { sessionKey: foreignKey }],
        ["session.typing", { sessionKey: foreignKey }],
        ["talk.client.create", { sessionKey: foreignKey }],
        ["talk.client.toolCall", { sessionKey: foreignKey }],
        ["talk.client.transcript", { sessionKey: foreignKey }],
        ["talk.client.close", { sessionKey: foreignKey }],
        ["talk.client.steer", { sessionKey: foreignKey }],
        ["talk.session.create", { sessionKey: foreignKey }],
        ["talk.session.steer", { sessionKey: foreignKey }],
        ["taskSuggestions.create", { sessionKey: foreignKey }],
        ["voicecall.initiate", { requesterSessionKey: foreignKey }],
        ["voicecall.start", { requesterSessionKey: foreignKey }],
        ["wake", { sessionKey: foreignKey }],
      ] as const) {
        const hidden = await captureMutationAuthorization({
          client: restricted,
          method,
          requestParams,
          context,
        });
        expect(hidden.error, method).toMatchObject({
          code: "INVALID_REQUEST",
          message: `Session "${foreignKey}" was not found.`,
        });
      }
      expect(
        createSessionListEntryFilter({ cfg: {}, client: restricted })?.(foreignKey, foreignEntry),
      ).toBe(true);
      const admin = client({ user: restrictedId, scopes: ["operator.admin"] });
      expect(createSessionListEntryFilter({ cfg, client: admin })).toBeUndefined();
      for (const [requestClient, method, requestParams] of [
        [creator, "chat.history", { sessionKey: foreignKey }],
        [creator, "chat.send", { sessionKey: foreignKey }],
        [creator, "voicecall.start", { requesterSessionKey: foreignKey }],
        [restricted, "chat.history", { sessionKey: ownKey }],
        [restricted, "voicecall.start", { requesterSessionKey: ownKey }],
        [admin, "chat.history", { sessionKey: foreignKey }],
        [admin, "voicecall.initiate", { requesterSessionKey: foreignKey }],
      ] as const) {
        const result = await captureMutationAuthorization({
          client: requestClient,
          method,
          requestParams,
          context,
        });
        expect(result.error, `${requestClient.authenticatedUserId}: ${method}`).toBeNull();
      }
    });
  });

  it("returns retryable unavailability from direct session guards while profile sync is pending", async () => {
    const pending = client({ githubSyncPending: true });
    const ownedTarget = target({ type: "human", id: "profile-owner" });
    const incognitoTarget = {
      ...ownedTarget,
      canonicalKey: "agent:main:dashboard:incognito-direct-guard",
      entry: { ...ownedTarget.entry, incognito: true as const },
    };

    expect(
      authorizeIncognitoSessionTarget({
        client: pending,
        sessionKey: incognitoTarget.canonicalKey,
        target: incognitoTarget,
      }),
    ).toMatchObject({
      code: "UNAVAILABLE",
      retryable: true,
      details: { code: "AUTHENTICATED_PROFILE_UNAVAILABLE" },
    });
    expect(
      (
        await resolveSessionMutationAuthorizationAsync({
          client: pending,
          method: "send",
          requestParams: { sessionKey: "agent:main:main" },
          context: {} as GatewayRequestContext,
        })
      ).error,
    ).toMatchObject({
      code: "UNAVAILABLE",
      retryable: true,
      details: { code: "AUTHENTICATED_PROFILE_UNAVAILABLE" },
    });
  });

  it("requires participation for categorized adoption and message-cut lifecycle targets", async () => {
    await withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
      const cfg = {};
      setRuntimeConfigSnapshot(cfg);
      const sessionKey = "agent:main:dashboard:categorized-adoption";
      await upsertSessionEntryCore(
        { agentId: "main", sessionKey },
        {
          sessionId: "session-categorized-adoption",
          updatedAt: 1,
          visibility: "read-only",
          category: "Personal",
          createdActor: { type: "human", source: "profile", id: "owner@example.com" },
        },
      );

      const context = { getRuntimeConfig: () => cfg } as GatewayRequestContext;
      for (const [method, requestParams] of [
        ["sessions.create", { key: sessionKey, category: "Projects" }],
        ["sessions.fork", { sessionKey }],
        ["sessions.rewind", { sessionKey }],
        ["sessions.branches.switch", { sessionKey }],
      ] as const) {
        expect(
          await captureMutationAuthorization({
            client: client({ user: "owner@example.com" }),
            method,
            requestParams,
            context,
          }),
          method,
        ).toMatchObject({ error: null, authorization: expect.any(Object) });
        const participation = await captureMutationAuthorization({
          client: client({ user: "viewer@example.com" }),
          method,
          requestParams,
          context,
        });
        expect(participation.error, method).toMatchObject({
          details: { code: "SESSION_PARTICIPATION_REQUIRED" },
        });
      }
    });
  });

  it.each(["read-only", "suggest"] as const)(
    "preserves visibility-authorized owner assignment for %s sessions at commit",
    async (visibility) => {
      await withOpenClawTestState(
        { scenario: "minimal", prepareProfileCatalog: true },
        async () => {
          const cfg = {};
          setRuntimeConfigSnapshot(cfg);
          const sessionKey = `agent:main:assignment-${visibility}`;
          const cappedClient = roleClient("view", `assignment-${visibility}`);
          using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
          prepareGatewayRecipientProfile(cappedClient);
          await upsertSessionEntryCore(
            { agentId: "main", sessionKey },
            {
              sessionId: `session-assignment-${visibility}`,
              updatedAt: 1,
              visibility,
              createdActor: { type: "human", source: "profile", id: "owner@example.com" },
            },
          );
          const authorization = await captureMutationAuthorization({
            client: client({ user: "viewer@example.com" }),
            method: "sessions.assignOwner",
            requestParams: { key: sessionKey, owner: { type: "agent", id: "main" } },
            context: { getRuntimeConfig: () => cfg } as GatewayRequestContext,
          });

          expect(authorization.error).toBeNull();
          expect(() => authorization.authorization?.assertCurrent()).not.toThrow();

          const capped = await captureMutationAuthorization({
            client: cappedClient,
            method: "sessions.assignOwner",
            requestParams: { key: sessionKey, owner: { type: "agent", id: "main" } },
            context: {
              getRuntimeConfig: () => rolePolicyConfig(),
            } as GatewayRequestContext,
          });
          expect(capped.error).toMatchObject({
            details: { code: "SESSION_PARTICIPATION_REQUIRED" },
          });
        },
      );
    },
  );

  it("resolves sharing roles from admitted identity while preserving solo ownership", () => {
    const rawHandshakeOnly = client({});
    rawHandshakeOnly.authenticatedUserId = "viewer@example.com";
    rawHandshakeOnly.connect.device = {
      id: "viewer-device",
      publicKey: "key",
      signature: "signature",
      signedAt: 1,
      nonce: "nonce",
    };
    for (const [identity, requestClient, sharingTarget, role] of [
      [
        "pending profile",
        client({ githubSyncPending: true }),
        target({ type: "human", id: "profile-owner" }),
        "viewer",
      ],
      ["anonymous solo", client({}), target(), "owner"],
      ["profiled solo", client({ user: "gateway-owner" }), target(), "owner"],
      [
        "admitted owner",
        client({ user: "alice@example.com" }),
        target({ type: "human", id: "alice@example.com", label: "Alice" }),
        "owner",
      ],
      [
        "raw handshake only",
        rawHandshakeOnly,
        target({ type: "human", id: "owner@example.com", label: "Owner" }),
        "owner",
      ],
    ] as const) {
      expect(
        resolveSessionSharingRole({ client: requestClient, target: sharingTarget }),
        identity,
      ).toBe(role);
    }
  });

  it("keeps incognito admin-only while treating identityless connections as owner-equivalent", async () => {
    await withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
      const cfg = {};
      setRuntimeConfigSnapshot(cfg);
      const sessionKey = "agent:main:dashboard:incognito-private";
      const sessionAlias = "dashboard:incognito-private";
      const entry = {
        ...target({ type: "human", id: "owner@example.com" }).entry,
        sessionId: "session-incognito",
        visibility: "shared" as const,
        incognito: true as const,
      };
      await upsertSessionEntryCore({ agentId: "main", sessionKey }, entry);
      const owner = client({ user: "owner@example.com" });
      const viewer = client({ user: "viewer@example.com" });
      const admin = client({ user: "admin@example.com", scopes: ["operator.admin"] });
      const solo = client({});
      const profiledSolo = client({ user: "gateway-owner" });
      const context = { getRuntimeConfig: () => cfg } as never;
      const directRequests = (requestedKey: string) => [
        { method: "chat.history", requestParams: { sessionKey: requestedKey } },
        { method: "chat.metadata", requestParams: { sessionKey: requestedKey } },
        { method: "chat.send", requestParams: { sessionKey: requestedKey } },
        { method: "sessions.get", requestParams: { key: requestedKey } },
        { method: "sessions.preview", requestParams: { keys: [requestedKey] } },
        { method: "sessions.search", requestParams: { sessionKeys: [requestedKey] } },
      ];

      for (const [requestClient, visible] of [
        [admin, true],
        [solo, true],
        [profiledSolo, true],
        [owner, false],
        [viewer, false],
      ] as const) {
        expect(isListed(requestClient, sessionKey, entry)).toBe(visible);
        expect(
          await canReceivePreparedSessionEvent({
            cfg,
            client: requestClient as never,
            sessionKeys: [sessionKey],
          }),
        ).toBe(visible);
        for (const requestedKey of [sessionKey, sessionAlias]) {
          for (const request of directRequests(requestedKey)) {
            const { error } = await captureMutationAuthorization({
              client: requestClient,
              ...request,
              context,
            });
            if (visible) {
              expect(error).toBeNull();
            } else {
              expect(error).toMatchObject({
                code: "INVALID_REQUEST",
                message: `Incognito session "${requestedKey}" was not found.`,
              });
            }
          }
        }
      }
    });
  });

  it("defaults legacy entries and omitted policy flags to enabled", () => {
    expect(resolveSessionVisibility({})).toBe("shared");
    expect(allowedSessionVisibilities({})).toEqual(["shared", "read-only", "suggest", "draft"]);
    expect(allowedSessionVisibilities({ session: { sharing: { suggest: false } } })).toEqual([
      "shared",
      "read-only",
      "draft",
    ]);
  });

  it("keeps agent scope for progress cards and indirect run and approval authorization", async () => {
    await withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
      const cfg = {
        agents: { entries: { main: {}, work: {} } },
      } as never;
      setRuntimeConfigSnapshot(cfg);
      await upsertSessionEntryCore(
        { agentId: "main", sessionKey: "global" },
        { sessionId: "session-main-global", updatedAt: 1, visibility: "shared" },
      );
      await upsertSessionEntryCore(
        { agentId: "work", sessionKey: "global" },
        {
          sessionId: "session-work-global",
          updatedAt: 1,
          visibility: "read-only",
          createdActor: { type: "human", source: "profile", id: "owner@example.com" },
        },
      );
      await upsertSessionEntryCore(
        { agentId: "main", sessionKey: "agent:main:solo-draft" },
        { sessionId: "session-solo-draft", updatedAt: 1, visibility: "draft" },
      );
      const run = createRpcSourceForTest(
        {},
        {
          runId: "run-1",
          sessionKey: "global",
          sessionId: "session-work-global",
          agentId: "work",
          storeScope: resolveSessionStorePathCore(undefined, { agentId: "work" }),
        },
      );
      registerRpcSource("run-1", run);
      const context = {
        execApprovalManager: {
          lookupLocalApprovalId: () => ({ kind: "exact", id: "approval-1" }),
          getLocalSnapshot: () => ({ request: { sessionKey: "global", agentId: "work" } }),
        },
        getRuntimeConfig: () => cfg,
      } as never;
      const outsider = client({ user: "outsider@example.com" });

      for (const [requestClient, method, requestParams, allowed] of [
        [outsider, "sessions.abort", { runId: "run-1" }, false],
        [outsider, "exec.approval.resolve", { id: "approval-1" }, false],
        [outsider, "progressCard.get", { sessionKey: "global", agentId: "work" }, true],
        [outsider, "progressCard.put", { sessionKey: "global", agentId: "work" }, false],
        [outsider, "progressCard.get", { sessionKey: "global", agentId: "main" }, true],
        [outsider, "progressCard.put", { sessionKey: "global", agentId: "main" }, true],
        [client({}), "chat.send", { sessionKey: "agent:main:solo-draft" }, true],
        [
          client({}),
          "voicecall.start",
          {
            agentId: "work",
            sessionKey: "agent:work:google-meet:meet-1",
            requesterSessionKey: "agent:main:solo-draft",
          },
          true,
        ],
      ] as const) {
        const { error } = await captureMutationAuthorization({
          client: requestClient,
          method,
          requestParams,
          context,
        });
        if (allowed) {
          expect(error).toBeNull();
        } else {
          expect(error).toMatchObject({ details: { code: "SESSION_PARTICIPATION_REQUIRED" } });
        }
      }
    });
  });

  it("fails closed when a required session mutation has no target", async () => {
    const context = { getRuntimeConfig: () => ({}) } as never;
    for (const method of ["sessions.reset", "sessions.move"]) {
      const { error } = await resolveSessionMutationAuthorizationAsync({
        client: client({}),
        method,
        requestParams: {},
        context,
      });
      expect(error, method).toHaveProperty("details.code", "SESSION_MUTATION_TARGET_REQUIRED");
    }
    const { error } = await resolveSessionMutationAuthorizationAsync({
      client: client({ scopes: ["operator.admin"] }),
      method: "sessions.reset",
      requestParams: {},
      context,
    });
    expect(error).toBeNull();
  });
});

import { expect, it, vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../../config/config.js";
import { loadSessionEntry, replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import { retainSessionEntryWorkerPublication } from "../../config/sessions/session-accessor.sqlite-entry-worker-publication.js";
import {
  addSessionMember,
  removeSessionMember,
} from "../../config/sessions/session-sharing-store.js";
import { gatewayWithRole } from "../../gateway/operator-role.test-support.js";
import { prepareGatewayOperatorRunAuthority } from "../../gateway/operator-run-authority.js";
import {
  createContext,
  createOperatorClient,
} from "../../gateway/server-plugin-in-process-dispatch.test-support.js";
import { admittedSessionSend } from "../../gateway/session-sharing-policy.js";
import { prepareSessionMutationFacts } from "../../gateway/session-sharing-preparation.js";
import { roleClient } from "../../gateway/session-sharing.test-utils.js";
import * as runs from "../../infra/agent-run-registry.js";
import { withPluginRuntimeGatewayRequestScope } from "../../plugins/runtime/gateway-request-scope.js";
import { withSessionTurn } from "../../sessions/session-controller.admission.js";
import { captureSessionTarget } from "../../sessions/session-controller.lifecycle.js";
import {
  reserveSessionControllerSource,
  retireSessionControllerInput,
} from "../../sessions/session-controller.mailbox.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { readOpenClawAgentDatabaseIdentity } from "../../state/openclaw-agent-db-identity.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import {
  createTestAdmittedRunContext,
  createTestOperatorAuthority,
} from "../admitted-run-context.test-support.js";
import {
  createCronCreatorAuthorityCapability,
  runWithCronCreatorAuthorityCapability,
} from "../cron-creator-authority-context.js";
import { runAnnounceAgentCall } from "../subagents/announce/subagent-announce-completion-delivery.js";
import { loadRequesterSessionEntry } from "../subagents/announce/subagent-announce-delivery.runtime.js";
import { testing } from "../subagents/announce/subagent-announce-delivery.test-support.js";
import { SessionFollowupCompletion } from "../subagents/completion/session-followup-completion.js";
import { revokeRequesterCronAuthority } from "../subagents/requester-cron-authority.js";
import { withGatewayToolCallerIdentity } from "./gateway-caller-context.js";
import { prepareSessionsSendFollowup } from "./sessions-send-followup-custody.js";

it.each([
  "unchanged",
  "revision",
  "parent replaced",
  "policy",
  "revoked",
  "child writer handoff",
  "unchanged while blocked",
  "revision while blocked",
] as const)("revalidates a retained requester completion after %s", async (change) => {
  await withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
    const cfg = { commands: { ownerAllowFrom: ["telegram:synthetic-owner"] } };
    setRuntimeConfigSnapshot(cfg);
    const requesterSessionKey = "agent:main:requester-authority-retry";
    const targetSessionKey = "agent:main:subagent:authority-retry";
    const requester = { sessionId: "requester", lifecycleRevision: "before", updatedAt: 1 };
    await replaceSessionEntry({ agentId: "main", sessionKey: requesterSessionKey }, requester);
    await replaceSessionEntry(
      { agentId: "main", sessionKey: targetSessionKey },
      {
        sessionId: "child",
        lifecycleRevision: "child",
        updatedAt: 1,
      },
    );
    const context = createContext([], () => cfg);
    context.resolveGatewayContext = () => context;
    const client = createOperatorClient({
      profileName: "synthetic-requester-retry",
      scopes: ["operator.admin"],
    });
    const source = await prepareGatewayOperatorRunAuthority({ client, context });
    if (!source) {
      throw new Error("Requester completion requires admitted operator authority");
    }
    client.internal = { operatorRunAuthority: source.authority };
    const capability = createCronCreatorAuthorityCapability(
      "parent",
      { kind: "unknown" },
      { source: "channel-owner" },
      () => true,
    )!;
    const { operationalRunInstance } = createTestAdmittedRunContext("parent");
    const approvalAuthority = runs.claimAgentRunDelegatedAuthority(operationalRunInstance);
    runs.registerAgentRunContext("parent", {
      agentId: "main",
      sessionKey: requesterSessionKey,
      sessionId: requester.sessionId,
    });
    let request: Awaited<ReturnType<typeof prepareSessionsSendFollowup>> = undefined;
    try {
      request = await withPluginRuntimeGatewayRequestScope(
        {
          client,
          context,
          resolveGatewayContext: context.resolveGatewayContext,
          isWebchatConnect: () => false,
        },
        () =>
          withGatewayToolCallerIdentity(
            {
              agentId: "main",
              sessionKey: requesterSessionKey,
              operationalRunInstance,
              approvalAuthority,
              operatorAuthority: source.authority,
              receiptAuthority: () => {
                if (!runs.validateAgentRunDelegatedAuthority(approvalAuthority)) {
                  throw new Error("agent tool caller authority is no longer active");
                }
              },
            },
            () =>
              runWithCronCreatorAuthorityCapability(capability, () =>
                prepareSessionsSendFollowup({
                  runId: "child",
                  requesterTurnRunId: "parent",
                  requesterAgentId: "main",
                  requesterSessionKey,
                  targetAgentId: "main",
                  targetSessionKey,
                  withRequesterAuthority: (work) => work(),
                }),
              ),
          ),
      );
      expect(request?.requesterAuthority).toBeDefined();
      const attempt = () => request!.requesterAuthority!.run("completion", async () => "accepted");
      await expect(attempt()).resolves.toBe("accepted");
      if (change === "revision" || change === "revision while blocked") {
        const current = await replaceSessionEntry(
          { agentId: "main", sessionKey: requesterSessionKey },
          {
            ...requester,
            lifecycleRevision: "after",
            updatedAt: 2,
            label: "Progress after retaining completion",
          },
        );
        expect(current?.sessionId).toBe(requester.sessionId);
        expect(current?.lifecycleRevision).not.toBe(requester.lifecycleRevision);
      } else if (change === "parent replaced") {
        const replacement = await replaceSessionEntry(
          { agentId: "main", sessionKey: requesterSessionKey },
          { sessionId: "replacement", lifecycleRevision: "new", updatedAt: 2 },
        );
        expect(replacement?.sessionId).toBe("replacement");
        expect(() => request!.custody.assertCurrent()).toThrow();
        return;
      } else if (change === "child writer handoff") {
        const sharing = await prepareSessionMutationFacts({
          cfg,
          agentId: "main",
          sessionKey: targetSessionKey,
        });
        using _ = { [Symbol.dispose]: sharing.release };
        const child = sharing.readCurrent(cfg).target.entry!;
        const database = openOpenClawAgentDatabase({ agentId: "main" });
        const { identity } = readOpenClawAgentDatabaseIdentity(database);
        if (typeof identity !== "string") {
          throw new Error("Expected a file-backed child session");
        }
        const publication = retainSessionEntryWorkerPublication({
          agentId: "main",
          storePath: database.path,
          databaseIdentity: identity,
        });
        try {
          publication.begin(
            [targetSessionKey],
            [],
            [],
            [targetSessionKey],
            undefined,
            new Map([
              [
                targetSessionKey,
                { ...child, activeWriterRunId: "child-followup", lifecycleRunId: "child-followup" },
              ],
            ]),
          );
          expect(() => sharing.readCurrent(cfg)).toThrow("Session access facts are unavailable");
          expect(() => request!.custody.assertCurrent()).not.toThrow();
        } finally {
          publication.settle(undefined, false);
        }
      } else if (change === "policy") {
        setRuntimeConfigSnapshot({
          ...cfg,
          gateway: {
            roles: {
              definitions: {
                guest: {
                  agents: "*",
                  scopes: [],
                  sessions: { others: "none" },
                  modelPolicy: { allow: ["synthetic/model"] },
                },
              },
            },
          },
        });
      } else if (change === "revoked") {
        setRuntimeConfigSnapshot({
          ...cfg,
          commands: { ownerAllowFrom: ["telegram:different-owner"] },
        });
      }
      if (change === "revision while blocked" || change === "unchanged while blocked") {
        const loaded = await loadRequesterSessionEntry(requesterSessionKey, "main");
        const target = captureSessionTarget({
          storeScope: loaded.storePath!,
          physicalStorePath: loaded.physicalStorePath,
          sessionKey: requesterSessionKey,
          agentId: "main",
          incarnation: requester.sessionId,
        });
        const entered = createDeferredCore();
        const release = createDeferredCore();
        const blocker = withSessionTurn(
          { target, sessionKey: requesterSessionKey, sessionId: requester.sessionId },
          async () => {
            entered.resolve();
            await release.promise;
          },
        );
        await entered.promise;
        const input = reserveSessionControllerSource(requesterSessionKey, {
          target,
          policy: { mode: "followup" },
          continuationCaller: {
            run: (work) => request!.requesterAuthority!.run("completion", work),
          },
        });
        const callGateway = vi
          .fn<typeof import("../../gateway/call.js").callGateway>()
          .mockResolvedValue({
            status: "ok",
            inputProcessingCompleted: true,
          });
        testing.setDepsForTest({ callGateway });
        const dispatchEntered = createDeferredCore();
        const delivery = runAnnounceAgentCall({
          agentParams: {
            sessionKey: requesterSessionKey,
            idempotencyKey: "completion",
            message: "synthetic result",
          },
          controllerInput: input,
          privateCompletion: true,
          isExecutionAllowed: () => true,
          onBeforeDispatch: () => {
            dispatchEntered.resolve();
          },
        });
        try {
          await Promise.race([dispatchEntered.promise, delivery]);
          expect(input.phase).toBe("waiting");
          vi.useFakeTimers({ toFake: ["Date"] });
          const started = Date.now();
          vi.setSystemTime(started + 900_000);
          expect(callGateway).not.toHaveBeenCalled();
          release.resolve();
          await blocker;
          await delivery;
          expect(callGateway).toHaveBeenCalledOnce();
          expect(Date.now() - started).toBe(900_000);
        } finally {
          release.resolve();
          await blocker;
          await delivery.catch(() => {});
          retireSessionControllerInput(input);
          testing.setDepsForTest();
          vi.useRealTimers();
        }
      } else {
        await expect(attempt()).resolves.toBe("accepted");
      }
    } finally {
      revokeRequesterCronAuthority(requesterSessionKey);
      request?.custody.release();
      runs.releaseAgentRunDelegatedAuthority(approvalAuthority);
      runs.clearAgentRunContext("parent");
      source.release();
    }
  });
});

it.each(["removed", "reduced to read"] as const)(
  "delivers an admitted child reply after its requester's membership is %s",
  async (change) => {
    await withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
      const cfg = {
        gateway: gatewayWithRole("view", {
          agents: "*",
          scopes: ["operator.sessions.write"],
          sessions: { others: "view" },
        }),
      };
      setRuntimeConfigSnapshot(cfg);
      const client = roleClient("view", "followup-membership-revocation");
      client.connect.scopes = ["operator.sessions.write"];
      const profileId = client.authenticatedUserProfile!.profileId;
      const parentKey = "agent:main:membership-parent";
      const childKey = "agent:main:subagent:membership-child";
      const parentScope = { agentId: "main", sessionKey: parentKey };
      const childScope = { agentId: "main", sessionKey: childKey };
      const other = { type: "human", source: "profile", id: "other" } as const;
      await replaceSessionEntry(parentScope, {
        sessionId: "parent-instance",
        lifecycleRevision: "parent-revision",
        updatedAt: 1,
        createdActor: other,
      });
      await replaceSessionEntry(childScope, {
        sessionId: "child-instance",
        lifecycleRevision: "child-revision",
        updatedAt: 1,
        createdActor: other,
        spawnedBy: parentKey,
      });
      if (change === "removed") {
        await addSessionMember(childScope, { identityId: profileId, addedBy: "other" });
      }
      const context = createContext([], () => cfg);
      context.resolveGatewayContext = () => context;
      const source = await prepareGatewayOperatorRunAuthority({ client, context });
      if (!source) {
        throw new Error("Expected a retained operator authority");
      }
      const authority = createTestOperatorAuthority({
        ...source.authority,
        invocation: {
          [admittedSessionSend]: {
            agentId: "main",
            sessionKey: parentKey,
            sessionId: "parent-instance",
          },
        },
      });
      client.internal = { operatorRunAuthority: authority };
      const { operationalRunInstance } = createTestAdmittedRunContext("membership-parent-run");
      runs.registerAgentRunContext("membership-parent-run", {
        agentId: "main",
        sessionKey: parentKey,
        sessionId: "parent-instance",
      });
      let request: Awaited<ReturnType<typeof prepareSessionsSendFollowup>>;
      let completion: ReturnType<typeof SessionFollowupCompletion.bind> | undefined;
      try {
        request = await withPluginRuntimeGatewayRequestScope(
          {
            client,
            context,
            resolveGatewayContext: context.resolveGatewayContext,
            isWebchatConnect: () => false,
          },
          () =>
            withGatewayToolCallerIdentity(
              {
                agentId: "main",
                sessionKey: parentKey,
                operationalRunInstance,
                operatorAuthority: authority,
                receiptAuthority: () => {},
              },
              () =>
                prepareSessionsSendFollowup({
                  runId: "membership-child-run",
                  requesterAgentId: "main",
                  requesterSessionKey: parentKey,
                  targetAgentId: "main",
                  targetSessionKey: childKey,
                  admittedChild: {
                    sessionId: "child-instance",
                    lifecycleRevision: "child-revision",
                  },
                }),
            ),
        );
        if (!request) {
          throw new Error("Expected followup custody");
        }
        completion = SessionFollowupCompletion.bind(request);
        completion.markAccepted("membership-child-run");
        runs.clearAgentRunContext("membership-parent-run");
        expect(() => request!.custody.assertCurrent()).not.toThrow();
        if (change === "removed") {
          await removeSessionMember(childScope, profileId);
        } else {
          await addSessionMember(childScope, {
            identityId: profileId,
            addedBy: "other",
            access: "read",
          });
        }
        expect(loadSessionEntry(parentScope)?.sessionId).toBe("parent-instance");
        expect(loadSessionEntry(childScope)?.sessionId).toBe("child-instance");
        await expect(
          completion.settle("membership-child-run", { status: "ok" }),
        ).resolves.toMatchObject({ kind: "terminal" });
      } finally {
        completion?.close();
        request?.custody.release();
        runs.clearAgentRunContext("membership-parent-run");
        source.release();
      }
    });
  },
);

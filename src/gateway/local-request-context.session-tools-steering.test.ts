import { setImmediate } from "node:timers/promises";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createTestOperatorAuthority } from "../agents/admitted-run-context.test-support.js";
import {
  clearTestEmbeddedRun,
  createEmbeddedRunHandle,
  registerTestEmbeddedRun,
} from "../agents/embedded-agent-runner/runs.test-support.js";
import {
  withGatewayToolCallerIdentity,
  withoutGatewayToolCallerIdentity,
} from "../agents/tools/gateway-caller-context.js";
import { callAgentToolGatewayRequest } from "../agents/tools/in-process-gateway.js";
import { createSessionsSendTool } from "../agents/tools/sessions-send-tool.js";
import { withPersonalToolTurn } from "../auto-reply/reply/personal-tool-turn.test-support.js";
import { readTranscriptEventMessage } from "../config/sessions/session-accessor.sqlite-read.js";
import {
  resolveSqliteScope,
  toDatabaseOptions,
} from "../config/sessions/session-accessor.sqlite-scope.js";
import { listSessionPendingInputs } from "../config/sessions/session-pending-input-history.js";
import { addSessionMember } from "../config/sessions/session-sharing-store.native.js";
import { withOwnedSessionTranscriptWrites } from "../config/sessions/transcript-write-context.js";
import {
  claimAgentRunDelegatedAuthority,
  releaseAgentRunDelegatedAuthority,
} from "../infra/agent-run-registry.js";
import { openOpenClawAgentDatabase } from "../state/openclaw-agent-db.js";
import {
  REQUESTER,
  TARGET,
  withSessionToolsFixture,
  PARTICIPANT_SHARED,
  withParticipantSessionToolsFixture,
  withDelayedSessionToolsSteering,
  drainSessionToolsFixture,
  sessionToolsContext,
  sessionToolsStorePath,
  sessionToolsTranscript,
  seedSessionToolsEntry,
} from "./local-request-context.session-tools.test-support.js";
import { prepareGatewayOperatorRunAuthority } from "./operator-run-authority.js";
import { handleGatewayRequest } from "./server-methods.js";
import type { GatewayRequestOptions } from "./server-methods/types.js";
import { operatorRecoverySnapshotFixture } from "./server/client-fixtures.test-support.js";
import { roleClient } from "./session-sharing.test-utils.js";

vi.mock("../browser-lifecycle-cleanup.js", () => ({
  cleanupBrowserSessionsForLifecycleEnd: async () => {},
}));

describe("sessions_send steering", () => {
  beforeAll(async () => {
    await import("./server-methods/sessions-read.js");
  });
  afterEach(drainSessionToolsFixture);

  it.each(["owned child", "owned session", "shared noncreator", "foreign child"] as const)(
    "uses session-write authority for %s without granting general agent access",
    async (targetKind) => {
      await withSessionToolsFixture(async (cfg) => {
        const role = expectDefined(cfg.gateway?.roles?.definitions?.view, "session writer role");
        role.scopes = ["operator.sessions.read", "operator.sessions.write"];
        role.sandbox = "required";
        cfg.agents!.defaults!.sandbox = { sessionToolsVisibility: "all" };
        const client = roleClient("view", "steering-session-writer");
        client.connect.scopes = [...role.scopes];
        const profileId = expectDefined(
          client.authenticatedUserProfile,
          "session writer",
        ).profileId;
        const owned = targetKind === "owned child" || targetKind === "owned session";
        for (const [sessionKey, sessionId] of [
          [REQUESTER, "session-tools-requester-id"],
          [PARTICIPANT_SHARED, "participant-shared-id"],
        ] as const) {
          await seedSessionToolsEntry(sessionKey, sessionId, {
            visibility: "shared",
            sandbox: "required",
            createdActor: {
              type: "human",
              source: "profile",
              id: sessionKey === REQUESTER || owned ? profileId : "another-person",
            },
            ...(sessionKey === PARTICIPANT_SHARED && targetKind.endsWith("child")
              ? { spawnedBy: REQUESTER, parentSessionId: "session-tools-requester-id" }
              : {}),
          });
        }
        if (targetKind === "shared noncreator") {
          expect(
            addSessionMember(
              { agentId: "main", sessionKey: PARTICIPANT_SHARED },
              {
                identityId: profileId,
                addedBy: "another-person",
                expectedSessionId: "participant-shared-id",
              },
            ).inserted,
          ).toBe(true);
        }
        const context = sessionToolsContext();
        const captured = expectDefined(
          await prepareGatewayOperatorRunAuthority({ client, context }),
          "session writer authority",
        );
        try {
          await withPersonalToolTurn(
            {
              config: cfg,
              owner: {
                profileId,
                senderId: "steering-session-writer",
                name: "Session writer",
                operatorAuthority: captured.authority,
              },
              sessionKey: REQUESTER,
              sessionId: "session-tools-requester-id",
            },
            async () => {
              await withDelayedSessionToolsSteering(cfg, async (receiver) => {
                expect(
                  await callAgentToolGatewayRequest({
                    method: "sessions.describe",
                    params: { key: PARTICIPANT_SHARED },
                  }),
                ).toMatchObject({
                  session: {
                    key: PARTICIPANT_SHARED,
                    sharingRole: owned
                      ? "owner"
                      : targetKind === "shared noncreator"
                        ? "member"
                        : "viewer",
                  },
                });
                await expect(
                  callAgentToolGatewayRequest({
                    method: "agent",
                    params: {
                      sessionKey: PARTICIPANT_SHARED,
                      message: "Unbound agent requests remain restricted",
                      idempotencyKey: "session-scope-public-agent",
                    },
                  }),
                ).rejects.toThrow("missing scope: operator.write");
                const sent = withOwnedSessionTranscriptWrites(
                  {
                    sessionTarget: {
                      agentId: "main",
                      sessionKey: REQUESTER,
                      sessionId: "session-tools-requester-id",
                      storePath: sessionToolsStorePath(cfg),
                    },
                    assertCommitAllowed: () => captured.authority.signal?.throwIfAborted(),
                    withTranscriptWrite: async (write) => await write(),
                  },
                  () =>
                    createSessionsSendTool({
                      config: cfg,
                      agentSessionKey: REQUESTER,
                      idempotencyKey: "session-scope-steer",
                    }).execute("session-scope-steer", {
                      sessionKey: PARTICIPANT_SHARED,
                      message: "Use the updated requirements",
                      mode: "steer",
                      timeoutSeconds: 0,
                    }),
                );
                if (!owned) {
                  expect((await sent).details).toMatchObject({
                    status: "error",
                    error:
                      targetKind === "shared noncreator"
                        ? "Session-scoped writes require your own session."
                        : "session is shared for this connection",
                  });
                  expect(receiver.pendingCount()).toBe(0);
                  return;
                }
                await Promise.race([
                  receiver.waitForAccepted(),
                  sent.then((result) => {
                    throw new Error(
                      `Steering completed before admission: ${JSON.stringify(result.details)}`,
                    );
                  }),
                ]);
                expect(receiver.pendingCount()).toBe(1);
                await receiver.commit();
                expect((await sent).details).toMatchObject({
                  status: "accepted",
                  targetDisposition: "steered",
                });
                const messages = (
                  await sessionToolsTranscript(PARTICIPANT_SHARED, "participant-shared-id")
                )
                  .map(readTranscriptEventMessage)
                  .filter((message) => message?.idempotencyKey === "session-scope-steer:user");
                expect(messages).toHaveLength(1);
                expect(messages[0]).toMatchObject({
                  role: "user",
                  content: expect.stringContaining("Use the updated requirements"),
                  __openclaw: { steerTargetRunId: "participant-steering-target" },
                });
              });
            },
          );
        } finally {
          captured.release();
        }
      });
    },
  );

  it("saves the sending chat's permission mode with an unread steer", async () => {
    await withSessionToolsFixture(async (cfg) => {
      const client = roleClient("write", "steering-session-owner");
      const { profileId } = expectDefined(client.authenticatedUserProfile, "session owner");
      for (const [sessionKey, sessionId] of [
        [REQUESTER, "session-tools-requester-id"],
        [PARTICIPANT_SHARED, "participant-shared-id"],
      ] as const) {
        await seedSessionToolsEntry(sessionKey, sessionId, {
          permissionMode: "guarded",
          createdActor: { type: "human", source: "profile", id: profileId },
        });
      }
      const captured = expectDefined(
        await prepareGatewayOperatorRunAuthority({ client, context: sessionToolsContext() }),
        "session owner authority",
      );
      const operatorAuthority = createTestOperatorAuthority({
        ...captured.authority,
        recoverySnapshot: operatorRecoverySnapshotFixture(profileId, "grant", {
          scopes: [...captured.authority.scopes],
        }),
        recoverySnapshotUnavailableReason: undefined,
      });
      try {
        await withPersonalToolTurn(
          {
            config: cfg,
            owner: {
              profileId,
              senderId: "steering-session-owner",
              name: "Session owner",
              operatorAuthority,
            },
            sessionKey: REQUESTER,
            sessionId: "session-tools-requester-id",
          },
          () =>
            withDelayedSessionToolsSteering(
              cfg,
              async (receiver) => {
                const { details } = await createSessionsSendTool({
                  config: cfg,
                  agentSessionKey: REQUESTER,
                  sessionPermissionPolicy: { root: "/workspace", mode: "guarded" },
                }).execute("unread-steer", {
                  sessionKey: PARTICIPANT_SHARED,
                  message: "Use the updated requirements",
                  mode: "steer",
                  timeoutSeconds: 0,
                });
                expect(details).toMatchObject({
                  status: "accepted",
                  targetDisposition: "steered",
                });
                await receiver.restartAfterDequeue();
                const { db } = openOpenClawAgentDatabase(
                  toDatabaseOptions(
                    resolveSqliteScope({
                      agentId: "main",
                      sessionKey: PARTICIPANT_SHARED,
                      storePath: sessionToolsStorePath(cfg),
                    }),
                  ),
                );
                const rows = db
                  .prepare("SELECT origin_source_json FROM session_pending_inputs")
                  .all();
                expect(rows.map((row) => JSON.parse(String(row.origin_source_json)))).toEqual([
                  expect.objectContaining({ permissionCeiling: "guarded" }),
                ]);
              },
              { reportSettlement: true },
            ),
        );
      } finally {
        captured.release();
      }
    });
  });

  it.each(["commit", "restart"] as const)("settles a delayed steer on %s", async (outcome) => {
    await withParticipantSessionToolsFixture(async ({ cfg, turn, alice, bob }) => {
      expect(await turn.steer(alice)).toMatchObject({ status: "accepted" });
      await withDelayedSessionToolsSteering(
        cfg,
        async (receiver) => {
          cfg.messages = { ...cfg.messages, queue: { allowCollaborativeSteering: true } };
          expect(await turn.steer(bob)).toMatchObject({ status: "accepted" });
          const sent = createSessionsSendTool({
            config: cfg,
            agentSessionKey: REQUESTER,
            idempotencyKey: "participant-delayed-steer",
          }).execute("participant-steer", {
            sessionKey: PARTICIPANT_SHARED,
            user: alice.profileId,
            message: "Alice's accepted steering survives the sending turn",
            mode: "steer",
            timeoutSeconds: 0,
          });
          await receiver.waitForAccepted();
          expect((await sent).details).toMatchObject({
            status: "accepted",
            targetDisposition: "steered",
          });
          await turn.complete();
          await setImmediate();
          if (outcome === "restart") {
            await receiver.restartAfterDequeue();
            const stored = await listSessionPendingInputs({
              agentId: "main",
              sessionKey: PARTICIPANT_SHARED,
              sessionId: "participant-shared-id",
              storePath: sessionToolsStorePath(cfg),
            });
            expect(stored.items).toMatchObject([
              {
                runId: "participant-delayed-steer",
                state: "queued",
                message: {
                  content: expect.stringContaining(
                    "Alice's accepted steering survives the sending turn",
                  ),
                },
              },
            ]);
            const events = await sessionToolsTranscript(REQUESTER, "session-tools-requester-id");
            expect(JSON.stringify(events)).not.toContain("restart-undelivered-send");
            return;
          }
          await receiver.commit();
          expect(receiver.pendingCount()).toBe(0);
          const messages = (
            await sessionToolsTranscript(PARTICIPANT_SHARED, "participant-shared-id")
          )
            .map(readTranscriptEventMessage)
            .filter((message) => message?.idempotencyKey === "participant-delayed-steer:user");
          expect(messages).toHaveLength(1);
          expect(messages[0]).toMatchObject({
            role: "user",
            content: expect.stringContaining("Alice's accepted steering survives the sending turn"),
            provenance: { kind: "inter_session", sourceTool: "sessions_send" },
          });
        },
        { reportSettlement: true },
      );
    });
  });
});

describe("runtime-only session authority", () => {
  beforeAll(async () => {
    await import("./server-methods/chat.js");
  });
  afterEach(drainSessionToolsFixture);

  it("keeps runtime-only session access working without a personal-tool participant registry", async () => {
    await withSessionToolsFixture(async () => {
      const context = sessionToolsContext();
      const caller = {
        agentId: "main",
        sessionKey: REQUESTER,
        operationalRunInstance: { instanceId: "unregistered-instance", runId: "unregistered-run" },
      };
      const delegatedAuthority = claimAgentRunDelegatedAuthority(caller.operationalRunInstance);
      const handle = createEmbeddedRunHandle({ runId: caller.operationalRunInstance.runId });
      const sessionId = "session-tools-requester-id";
      const client = roleClient("write");
      client.internal = {
        syntheticClient: true,
        agentRuntimeIdentity: {
          kind: "agentRuntime",
          ...caller,
          delegatedAuthority: { kind: "local", ...delegatedAuthority },
        },
      };
      try {
        await withGatewayToolCallerIdentity(caller, () =>
          registerTestEmbeddedRun(sessionId, handle, REQUESTER, undefined, "main"),
        );
        await withoutGatewayToolCallerIdentity(async () => {
          const request = async (method: string, params: Record<string, unknown>) => {
            const respond = vi.fn<GatewayRequestOptions["respond"]>();
            await handleGatewayRequest({
              req: { type: "req", id: "unregistered-session-call", method, params },
              context,
              client,
              isWebchatConnect: () => false,
              respond,
            });
            return respond.mock.calls;
          };
          expect(await request("chat.history", { sessionKey: TARGET })).toMatchObject([
            [true, { sessionKey: TARGET, messages: [] }],
          ]);
          expect(await request("agent.wait", { runId: "unknown-run", timeoutMs: 0 })).toMatchObject(
            [[true, { runId: "unknown-run", status: "timeout" }]],
          );
          expect(
            await request("ui.command", { command: { kind: "sidebar", visible: false } }),
          ).toMatchObject([
            [
              false,
              undefined,
              {
                message: expect.stringContaining(
                  "This agent run is no longer active. Start a new turn to retry.",
                ),
              },
            ],
          ]);
        });
      } finally {
        clearTestEmbeddedRun(sessionId, handle, REQUESTER);
        releaseAgentRunDelegatedAuthority(delegatedAuthority);
      }
    });
  });
});

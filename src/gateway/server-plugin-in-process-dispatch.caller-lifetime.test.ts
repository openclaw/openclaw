import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  runWithSessionMcpToolCallAuthority,
  withSessionMcpCallerAuthority,
} from "../agents/agent-bundle-mcp-request-context.js";
import { createAdmittedHostCapabilityTestFixture } from "../agents/harness/host-capability.test-support.js";
import type { AnyAgentTool } from "../agents/tools/common.js";
import { getGatewayToolCallerIdentity } from "../agents/tools/gateway-caller-context.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { loadSessionEntry, upsertSessionEntryCore } from "../config/sessions/session-accessor.js";
import { memorySessionActorOwners } from "../config/sessions/session-actor-memory-owner.js";
import { memorySessionActorRegistry } from "../config/sessions/session-actor-memory-registry.js";
import {
  captureSessionActorStorageOwner,
  getSessionActorStorageBinding,
  readCapturedSessionActorEntry,
  runWithSessionActorStorage,
} from "../config/sessions/session-actor-storage-binding.js";
import { composePreparedOnlySessionSource } from "../config/sessions/session-source-authority.js";
import { withPluginRuntimeGatewayRequestScope } from "../plugins/runtime/gateway-request-scope.js";
import { createDeferredCore } from "../shared/deferred.js";
import { resolveIncognitoOpenClawAgentSqlitePath } from "../state/openclaw-agent-db.paths.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { dispatchGatewayMethodInProcess } from "./server-plugin-in-process-dispatch.js";
import {
  createContext,
  createOperatorClient,
} from "./server-plugin-in-process-dispatch.test-support.js";

const startTurn = vi.hoisted(() => vi.fn());

// mock-isolation: Keep real dispatch/caller owners; control only turn acceptance and settlement.
vi.mock("./agent-turn/agent-turn-service.js", () => ({
  createAgentTurnService: () => ({ startTurn }),
}));

describe("in-process agent caller lifetime", () => {
  beforeEach(() => {
    startTurn.mockReset();
  });

  it("accepts the draft owner and rejects a nonparticipant before agent preflight", async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      setRuntimeConfigSnapshot({});
      const sessionKey = "agent:main:private-draft";
      const owner = createOperatorClient({ profileName: "owner", scopes: ["operator.write"] });
      const context = createContext();
      await upsertSessionEntryCore(
        { agentId: "main", sessionKey },
        {
          sessionId: "private-draft-session",
          updatedAt: 1,
          visibility: "draft",
          createdVia: "operator",
          createdActor: {
            type: "human",
            source: "profile",
            id: owner.authenticatedUserProfile!.profileId,
          },
        },
      );
      const accepted = { runId: "draft-owner-run", status: "accepted" };
      startTurn.mockImplementation(async ({ io }) => {
        io.emitAcceptance([true, accepted, undefined]);
      });
      const dispatch = (client: typeof owner) =>
        withPluginRuntimeGatewayRequestScope(
          { client, context, isWebchatConnect: () => false },
          () =>
            dispatchGatewayMethodInProcess(
              "agent",
              { message: "authorization probe", idempotencyKey: "authorization-probe", sessionKey },
              { disableSyntheticClient: true, requireScopedClient: true },
            ),
        );
      await expect(dispatch(owner)).resolves.toEqual(accepted);
      expect(startTurn).toHaveBeenCalledOnce();
      startTurn.mockClear();
      const published = loadSessionEntry({ agentId: "main", sessionKey });
      await expect(
        dispatch(createOperatorClient({ profileName: "outsider", scopes: ["operator.write"] })),
      ).rejects.toThrow(`Session "${sessionKey}" was not found.`);
      expect(startTurn).not.toHaveBeenCalled();
      expect(loadSessionEntry({ agentId: "main", sessionKey })).toEqual(published);
    });
  });

  it("keeps configured MCP calls of an accepted agent turn independent of the launching tool call", async () => {
    await withOpenClawTestState({ label: "agent-mcp-handoff" }, async () => {
      const context = createContext();
      const release = createDeferredCore();
      const serverRequest = vi.fn(async () => "fixture result");
      const expired = (current: () => boolean) => () => {
        if (!current()) {
          throw new Error("Tool call authorization expired");
        }
      };
      let continuation: Promise<string> | undefined;
      let launchingCallCurrent = true;
      startTurn.mockImplementation(({ io }) => {
        continuation = (async () => {
          io.emitAcceptance([true, { runId: "mcp-child", status: "accepted" }, undefined]);
          await release.promise;
          await expect(
            runWithSessionMcpToolCallAuthority(
              expired(() => false),
              async () => await withSessionMcpCallerAuthority(serverRequest)(),
            ),
          ).rejects.toThrow("Tool call authorization expired");
          return await withSessionMcpCallerAuthority(serverRequest)();
        })();
        void continuation.catch(() => {});
        return continuation;
      });
      try {
        const launchingCall = expired(() => launchingCallCurrent);
        await runWithSessionMcpToolCallAuthority(launchingCall, () =>
          dispatchGatewayMethodInProcess(
            "agent",
            { message: "probe", idempotencyKey: "mcp-child", sessionKey: "agent:main:target" },
            { forceSyntheticClient: true, resolveGatewayContext: () => context },
          ),
        );
        launchingCallCurrent = false;
        await expect(
          runWithSessionMcpToolCallAuthority(
            launchingCall,
            async () => await withSessionMcpCallerAuthority(serverRequest)(),
          ),
        ).rejects.toThrow("Tool call authorization expired");
        release.resolve();
        await expect(continuation).resolves.toBe("fixture result");
        expect(serverRequest).toHaveBeenCalledOnce();
      } finally {
        release.resolve();
        await Promise.allSettled(continuation ? [continuation] : []);
      }
    });
  });

  it("detaches an accepted agent turn from the caller's session storage admission", async () => {
    await withOpenClawTestState({ label: "agent-storage-admission-handoff" }, async (state) => {
      const context = createContext();
      const env = { OPENCLAW_STATE_DIR: state.stateDir };
      const agentId = "main";
      const storePath = resolveIncognitoOpenClawAgentSqlitePath({ agentId, env });
      const lifetime = { assertCurrent() {}, assertReadable() {} };
      const owner = memorySessionActorOwners.get({ agentId, path: storePath });
      const targetKey = "agent:main:subagent:incognito-target";
      const requesterKey = "agent:main:dashboard:incognito-requester";
      const targetActor = await owner.acquire(
        { database: owner.identity, sessionKey: targetKey },
        lifetime,
      );
      const requesterActor = await owner.acquire(
        { database: owner.identity, sessionKey: requesterKey },
        lifetime,
      );
      try {
        const seeded = await targetActor.storage!.mutate(
          {
            type: "session.entry.create",
            input: {
              entry: { sessionId: "storage-child", updatedAt: 1, incognito: true },
            },
          },
          { assertCurrent() {}, authorize() {} },
        );
        expect(seeded.kind).toBe("committed");

        // The launching turn's storage admission ends when its chat.send closes.
        let admissionActive = true;
        const assertCallerAdmissionCurrent = () => {
          if (!admissionActive) {
            throw new Error("Chat session storage admission ended");
          }
        };
        const callerBinding = {
          actor: requesterActor,
          authority: {
            assertCurrent: assertCallerAdmissionCurrent,
            authorize: assertCallerAdmissionCurrent,
          },
          agentId,
          path: storePath,
        };
        const release = createDeferredCore();
        const accepted = { runId: "storage-child-run", status: "accepted" };
        let continuation: Promise<string | undefined> | undefined;
        startTurn.mockImplementation(({ io }) => {
          continuation = (async () => {
            io.emitAcceptance([true, accepted, undefined]);
            await release.promise;
            // The accepted turn owns its own storage admission; the caller's
            // binding must stay invisible even though it launched this turn.
            expect(getSessionActorStorageBinding({})).toBeUndefined();
            const captured = captureSessionActorStorageOwner(
              { agentId, storePath, sessionKey: targetKey },
              { assertCurrent() {}, authorize() {} },
            );
            if (!captured) {
              throw new Error("The child's storage capture resolved without an owner");
            }
            return readCapturedSessionActorEntry(captured, targetKey)?.sessionId;
          })();
          void continuation.catch(() => {});
          return continuation;
        });
        try {
          await runWithSessionActorStorage(callerBinding, async () => {
            await dispatchGatewayMethodInProcess(
              "agent",
              {
                message: "storage probe",
                idempotencyKey: accepted.runId,
                sessionKey: targetKey,
              },
              { forceSyntheticClient: true, resolveGatewayContext: () => context },
            );
            expect(getSessionActorStorageBinding({})?.actor).toBe(requesterActor);
          });
          // The launching chat admission ends; the accepted child turn keeps running.
          admissionActive = false;
          release.resolve();
          expect(continuation).toBeDefined();
          await expect(continuation).resolves.toBe("storage-child");
        } finally {
          release.resolve();
          await Promise.allSettled(continuation ? [continuation] : []);
        }
      } finally {
        await targetActor.release();
        await requesterActor.release();
        memorySessionActorRegistry.closeDatabase({ agentId, path: storePath });
      }
    });
  });

  it.each(["host", "admission"] as const)(
    "detaches an accepted agent turn from the caller's %s lifetime",
    async (owner) => {
      await withOpenClawTestState({ label: "agent-caller-handoff" }, async (state) => {
        const context = createContext();
        const host = await createAdmittedHostCapabilityTestFixture({
          runId: `caller-${owner}`,
          agentId: "main",
          sessionKey: "agent:main:requester",
          workspaceDir: state.workspaceDir,
        });
        const release = createDeferredCore();
        let continuation: Promise<ReturnType<typeof getGatewayToolCallerIdentity>> | undefined;
        const accepted = { runId: `target-${owner}`, status: "accepted" };
        startTurn.mockImplementation(({ io }) => {
          continuation = (async () => {
            io.emitAcceptance([true, accepted, undefined]);
            await release.promise;
            composePreparedOnlySessionSource(getGatewayToolCallerIdentity())?.();
            return getGatewayToolCallerIdentity();
          })();
          void continuation.catch(() => {});
          return continuation;
        });
        const tool: AnyAgentTool = {
          name: "launch_probe",
          label: "Launch probe",
          description: "Launch a synthetic agent turn",
          parameters: { type: "object", properties: {} },
          execute: async () => {
            const caller = getGatewayToolCallerIdentity();
            expect(caller?.operationalRunInstance).toBe(
              host.admittedRunContext.operationalRunInstance,
            );
            const result = await dispatchGatewayMethodInProcess(
              "agent",
              {
                message: "handoff probe",
                idempotencyKey: accepted.runId,
                sessionKey: "agent:main:target",
              },
              { forceSyntheticClient: true, resolveGatewayContext: () => context },
            );
            expect(result).toEqual(accepted);
            expect(getGatewayToolCallerIdentity()).toBe(caller);
            return { content: [], details: {} };
          },
        };
        try {
          const [bound] = host.hostCapabilities.bindToolSurface([tool]);
          await bound!.execute("launch-probe", {});
          if (owner === "host") {
            host.closeHost();
          } else {
            host.closeAdmission();
          }
          release.resolve();
          expect(continuation).toBeDefined();
          await expect(continuation).resolves.toBeUndefined();
        } finally {
          release.resolve();
          await Promise.allSettled(continuation ? [continuation] : []);
          host.closeHost();
          host.closeAdmission();
        }
      });
    },
  );
});

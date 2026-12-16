import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi } from "vitest";
import { createDeferred, withinTest } from "../../../../test/helpers/promise.js";
import {
  appendTranscriptMessage,
  upsertSessionEntryCore,
} from "../../../config/sessions/session-accessor.js";
import type { GatewayRequestContext } from "../../../gateway/server-methods/types.js";
import { dispatchGatewayMethodInProcess } from "../../../gateway/server-plugin-in-process-dispatch.js";
import { withPluginRuntimeGatewayRequestScope } from "../../../plugins/runtime/gateway-request-scope.js";
import { normalizeAcceptedSessionSpawnResult as acceptedSpawn } from "../../accepted-session-spawn.js";
import { readAdmittedRunOperatorAuthority } from "../../admitted-run-context.js";
import type { EmbeddedAgentRunResult } from "../../embedded-agent.js";
import { buildAgentInternalEventContext, type AgentInternalEvent } from "../../internal-events.js";
import { RUNTIME_EVENT_USER_PROMPT } from "../../internal-runtime-context.js";
import {
  createAdmittedGatewayToolCallerIdentity,
  resolveGatewayToolOperatorSelection,
  withGatewayToolCallerIdentity,
} from "../../tools/gateway-caller-context.js";
import { resolveSessionReadToolContext } from "../../tools/sessions-helpers.js";
import { runSubagentAnnounceFlow } from "../announce/subagent-announce.js";
import {
  activateSubagentRegistry,
  settleRequesterAfterSessionSpawns,
} from "../registry/subagent-registry.js";
import { admitEmbeddedRun, recordFinal } from "./subagent-spawn.boundary-run.test-support.js";
import {
  collectFailure,
  sessionReader,
  visibleResult,
  type BoundaryHarness,
  type WaitForEmbeddedRun,
} from "./subagent-spawn.fixtures.test-support.js";
import {
  createBoundSpawnInvocation,
  type createSpawnOperatorSource,
  type RequestCustodySpawnCaseOptions,
} from "./subagent-spawn.production-boundary.test-support.js";
import { testing as spawnTesting } from "./subagent-spawn.test-support.js";

type Source = ReturnType<typeof createSpawnOperatorSource>;
type BoundParent = Awaited<ReturnType<RequestCustodySpawnCaseOptions["createBoundParent"]>>;
const hiddenSpawn = { visible: false, context: "isolated", completionTarget: "parent" } as const;

export function registerGuestSpawnCases(
  options: BoundaryHarness & {
    createGuestParent: (audit?: boolean) => Promise<{
      bound: BoundParent;
      source: Source;
      modelPolicy: Source["authority"]["modelPolicy"];
      scopes: string[];
    }>;
    waitForEmbeddedRun: WaitForEmbeddedRun;
  },
) {
  it.for([
    { audit: false, visibility: "shared", context: "isolated" },
    { audit: true, visibility: "shared", context: "isolated" },
    { audit: false, visibility: "draft", context: "isolated" },
    { audit: false, visibility: "draft", context: "fork" },
  ] as const)(
    "launches an owned $visibility child and returns its result (audit=$audit, context=$context)",
    async ({ audit, visibility, context }, { signal }) => {
      const { bound, source, modelPolicy, scopes } = await options.createGuestParent(audit);
      await upsertSessionEntryCore(
        { storePath: bound.storePath, sessionKey: bound.parentSessionKey },
        { visibility },
      );
      const readSession = sessionReader(bound.storePath);
      if (context === "fork") {
        const parent = expectDefined(readSession(bound.parentSessionKey), "fork parent");
        for (const message of [
          { role: "user", content: "Plan a small picnic." },
          { role: "assistant", content: "Let us compare indoor backups.", stopReason: "stop" },
        ]) {
          await appendTranscriptMessage(
            {
              storePath: bound.storePath,
              sessionKey: bound.parentSessionKey,
              sessionId: parent.sessionId,
            },
            { message },
          );
        }
      }
      const { runtime } = await options.createBoundGateway(bound);
      vi.mocked(runtime.lifecycle.waitForAgent).mockRestore();
      await activateSubagentRegistry(bound.resolveGatewayContext);
      const nativeAnnounce = await vi.importActual<
        typeof import("../announce/subagent-announce.js")
      >("../announce/subagent-announce.js");
      const delivered = createDeferred<Awaited<ReturnType<typeof runSubagentAnnounceFlow>>>();
      vi.mocked(runSubagentAnnounceFlow).mockImplementation((params) => {
        const result = nativeAnnounce.runSubagentAnnounceFlow(params);
        void result.then(delivered.resolve, delivered.reject);
        return result;
      });
      const started = createDeferred();
      const modelResult = createDeferred<EmbeddedAgentRunResult>();
      const parentTurns: { prompt: string; internalEvents?: AgentInternalEvent[] }[] = [];
      let childReads: unknown;
      options.runEmbeddedAgent.mockImplementation(async (params) => {
        const admitted = await admitEmbeddedRun(params);
        const authority = readAdmittedRunOperatorAuthority(admitted);
        expect(authority?.profileId).toBe(source.authority.profileId);
        expect(authority?.scopes).toEqual(scopes);
        expect(authority?.modelPolicy).toBe(modelPolicy);
        expect(authority?.modelPolicy?.allows({ provider: "custom", model: "forbidden" })).toBe(
          false,
        );
        await params.onExecutionStarted?.();
        const parentTurn = params.sessionKey === bound.parentSessionKey;
        if (parentTurn) {
          parentTurns.push({ prompt: params.prompt, internalEvents: params.internalEvents });
        } else {
          // The sandboxed child runs as the person; its read admission decides creator reads.
          childReads = await withPluginRuntimeGatewayRequestScope(
            {
              context: bound.context as unknown as GatewayRequestContext,
              isWebchatConnect: () => false,
            },
            () =>
              withGatewayToolCallerIdentity(
                createAdmittedGatewayToolCallerIdentity({
                  admittedRunContext: admitted,
                  agentId: "main",
                  sessionKey: params.sessionKey,
                }),
                async () => {
                  const read = await resolveSessionReadToolContext({
                    agentSessionKey: params.sessionKey,
                    sandboxed: true,
                    config: bound.cfg,
                  });
                  return {
                    profileId: resolveGatewayToolOperatorSelection().operatorAuthority?.profileId,
                    restrictToSpawned: read.restrictToSpawned,
                    sessionVisibility: read.sessionVisibility,
                    creatorReads: read.creatorReads,
                  };
                },
              ),
          ).catch((error: unknown) => ({ error: String(error) }));
          started.resolve();
        }
        const text = parentTurn ? "Parent received the result" : "guest child complete";
        const result = parentTurn ? visibleResult(text) : await modelResult.promise;
        await recordFinal(bound, params, text);
        return result;
      });
      let childRunId: string | undefined;
      let initialChildVisibility: string | undefined;
      const failures: unknown[] = [];
      await collectFailure(failures, async () => {
        const result = await createBoundSpawnInvocation(bound, { ...hiddenSpawn, context })();
        const details = expectDefined(
          acceptedSpawn(result),
          `accepted child: ${JSON.stringify(result.details)}`,
        );
        childRunId = details.runId;
        await options.waitForEmbeddedRun(bound, details.runId, started.promise);
        expect(readSession(details.childSessionKey)).toMatchObject({
          spawnedBy: bound.parentSessionKey,
          createdActor: {
            type: "human",
            source: "profile",
            id: source.authority.profileId,
            delegatedBy: { type: "human", source: "profile", id: source.authority.profileId },
          },
          sandbox: "required",
        });
        initialChildVisibility = readSession(details.childSessionKey)?.visibility ?? "shared";
        expect(
          await settleRequesterAfterSessionSpawns({
            requesterSessionKey: bound.parentSessionKey,
            requesterAgentId: "main",
            requesterTurnRunId: bound.parentRunId,
            requesterYielded: false,
            acceptedSessionSpawns: [details],
          }),
        ).toBe(true);
        bound.admission.close();
        bound.parent.cleanup();
        source.closeRequest();
        modelResult.resolve(visibleResult("guest child complete"));
        expect(await withinTest(delivered.promise, signal)).toBe("delivered");
        expect(parentTurns).toHaveLength(1);
        expect(parentTurns[0]?.prompt).toContain(RUNTIME_EVENT_USER_PROMPT);
        expect(buildAgentInternalEventContext(parentTurns[0]?.internalEvents)).toContainEqual({
          kind: "conversation-data",
          text: expect.stringContaining("guest child complete"),
        });
      });
      modelResult.resolve(visibleResult("guest child complete"));
      failures.push(...(await options.closeBoundGateway(bound, runtime, childRunId)));
      options.throwBoundFailures(failures);
      expect(initialChildVisibility).toBe(visibility);
      // The child keeps the person's identity, but a subagent is outside the sandbox spawn clamp:
      // its tree visibility already bounds it, so it gets no creator reads even in a Draft.
      expect(childReads).toEqual({
        profileId: source.authority.profileId,
        restrictToSpawned: false,
        sessionVisibility: "tree",
        creatorReads: undefined,
      });
    },
  );

  it.each(["foreign target", "serialized request", "replaced child", "revoked source"] as const)(
    "rejects a guest hidden launch after %s without affecting another session",
    async (change) => {
      const { bound, source } = await options.createGuestParent(false);
      const readSession = sessionReader(bound.storePath);
      const { runtime } = await options.createBoundGateway(bound);
      const foreignKey = "agent:main:foreign-session";
      await upsertSessionEntryCore(
        { storePath: bound.storePath, sessionKey: foreignKey },
        {
          sessionId: "foreign-session",
          createdActor: { type: "human", source: "profile", id: "other-person" },
          sandbox: "required",
        },
      );
      let childKey: string | undefined;
      const failures: unknown[] = [];
      spawnTesting.setDepsForTest({
        dispatchGatewayMethodInProcess: async <T>(
          method: string,
          params: Record<string, unknown>,
          dispatchOptions?: Parameters<typeof dispatchGatewayMethodInProcess>[2],
        ) => {
          if (method === "agent") {
            childKey = String(params.sessionKey);
            if (change === "foreign target") {
              params.sessionKey = foreignKey;
            }

            if (change === "revoked source") {
              source.revoke();
            }
            if (change === "replaced child") {
              await upsertSessionEntryCore(
                { storePath: bound.storePath, sessionKey: childKey },
                { lifecycleRevision: "successor-lifecycle" },
              );
            }
          }
          return await dispatchGatewayMethodInProcess<T>(
            method,
            change === "serialized request" ? { ...params } : params,
            dispatchOptions,
          );
        },
      });
      await collectFailure(failures, async () => {
        const result = await createBoundSpawnInvocation(bound, hiddenSpawn)();
        expect(result.details).toMatchObject({ status: "error" });
        expect(options.runEmbeddedAgent).not.toHaveBeenCalled();
        const child = readSession(expectDefined(childKey, "created child"));
        if (change === "replaced child") {
          expect(child).toMatchObject({ lifecycleRevision: "successor-lifecycle" });
        } else {
          expect(child).toBeUndefined();
        }
        expect(readSession(foreignKey)).toMatchObject({
          sessionId: "foreign-session",
          createdActor: { id: "other-person" },
        });
        expect(readSession(bound.parentSessionKey)).toMatchObject({ sessionId: "parent-session" });
      });
      spawnTesting.setDepsForTest();
      failures.push(...(await options.closeBoundGateway(bound, runtime)));
      options.throwBoundFailures(failures);
    },
  );
}

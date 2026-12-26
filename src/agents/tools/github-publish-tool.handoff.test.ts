import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, expect, it, vi } from "vitest";
import { runWithAgentToolExecutionContext } from "../../../packages/agent-core/src/tool-execution-context.js";
import type { SessionGitHubPublicationResult } from "../../../packages/gateway-protocol/src/schema/session-github-publication.js";
import { withinTest } from "../../../test/helpers/promise.js";
import { createTestReplyOperation } from "../../auto-reply/reply/reply-run-registry.test-helpers.js";
import * as events from "../../auto-reply/reply/session-event-handoff.js";
import { readSessionEventTargetOperatorAuthority } from "../../auto-reply/reply/session-event-target.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import { addSessionMember } from "../../config/sessions/session-sharing-store.native.js";
import { composePreparedOnlySessionSource } from "../../config/sessions/session-source-authority.js";
import * as transcript from "../../config/sessions/transcript.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { admitGitHubPublicationRequester } from "../../gateway/github-publication-requester.js";
import { createGitHubPublicationCoordinator } from "../../gateway/github-publication.js";
import { prepareGatewayOperatorRunAuthority } from "../../gateway/operator-run-authority.js";
import {
  createOperatorRecoveryFixture,
  pairedOperator,
} from "../../gateway/operator-run-recovery.test-support.js";
import type { OperatorScope } from "../../gateway/operator-scopes.js";
import { sessionsGitHubHandlers } from "../../gateway/server-methods/sessions-github.js";
import type { GatewayRequestHandler } from "../../gateway/server-methods/types.js";
import * as gatewayContinuation from "../../gateway/server-plugin-in-process-dispatch.js";
import {
  createContext,
  createOperatorClient,
} from "../../gateway/server-plugin-in-process-dispatch.test-support.js";
import { resolveSessionMutationAuthorizationAsync } from "../../gateway/session-sharing-authorization-async.js";
import { readSessionMessagesAsync } from "../../gateway/session-transcript-readers.js";
import { createWorkerSessionPlacementStore } from "../../gateway/worker-environments/placement-store.js";
import * as exec from "../../infra/exec-request-context.js";
import {
  enqueueSystemEventWithReceipt,
  peekSystemEvents,
  resetSystemEventsForTest,
} from "../../infra/system-events.js";
import { withPluginRuntimeGatewayRequestScope } from "../../plugins/runtime/gateway-request-scope.js";
import { resetGatewayWorkAdmission } from "../../process/gateway-work-admission.js";
import { withSessionControllerOwner } from "../../sessions/session-controller.context.js";
import { getSessionControllerEntryForOperation } from "../../sessions/session-controller.identity.js";
import { captureSessionTarget } from "../../sessions/session-controller.target.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { readAdmittedRunOperatorAuthority } from "../admitted-run-context.js";
import { wrapToolWithAbortSignal } from "../agent-tools.abort.js";
import { completionConfig } from "../bash-tools.lifecycle.test-support.js";
import { applyCodeModeCatalog } from "../code-mode.js";
import {
  createCodeModeHarness,
  resetCodeModeTestState,
  resultDetails,
} from "../code-mode.test-support.js";
import { SESSIONS_YIELD_ABORT_REASON } from "../embedded-agent-runner/run/attempt-sessions-yield.js";
import { runEmbeddedAgent } from "../embedded-agent.js";
import { createOperationalRunInstanceRef } from "../operational-run-instance.js";
import type { AgentToolResult } from "../runtime/index.js";
import { createSandboxTestContext } from "../sandbox/test-fixtures.js";
import { makeAssistantMessageFixture } from "../test-helpers/assistant-message-fixtures.js";
import { fakeTool } from "../test-helpers/fake-tool.js";
import {
  clearToolSearchCatalog,
  createToolSearchTools,
  registerHeadlessToolSearchCatalog,
} from "../tool-search.js";
import { jsonResult } from "./common.js";
import {
  createAdmittedGatewayToolCallerIdentity,
  getGatewayToolCallerIdentity,
  resolveGatewayToolOperatorSelection,
  withGatewayToolCallerIdentity,
} from "./gateway-caller-context.js";
import { createGitHubPublishTool } from "./github-publish-tool.js";
import { callAgentToolGatewayRequest } from "./in-process-gateway.js";

// mock-isolation: Preserve real event admission and Gateway dispatch; replace only model execution.
vi.mock("../embedded-agent-runner/run.js", () => ({ runEmbeddedAgent: vi.fn() }));
const runEmbeddedAgentMock = vi.mocked(runEmbeddedAgent);
await Promise.all([
  import("../../auto-reply/dispatch.js"),
  import("../../auto-reply/reply/get-reply-from-config.runtime.js").then((runtime) =>
    runtime.prewarmConfigDrivenReplyRuntime(),
  ),
]);

afterEach(async () => {
  vi.restoreAllMocks();
  resetGatewayWorkAdmission();
  resetSystemEventsForTest();
  await resetCodeModeTestState();
});

it.for([
  "prepared",
  "dispatched",
  "code-mode",
  "published",
  "cron-published",
  "cron-read-denied",
  "cron-cron-denied",
  "cron-tool-denied",
  "participant-published",
  "personal-published",
  "published-behind-full-queue",
  "publication-failed",
  "publication-refused",
  "failed",
  "stop",
  "undelivered",
  "interrupted",
  "reset",
] as const)(
  "hands PR preparation to its registered owner after cleanup: %s",
  async (outcome, { signal }) => {
    const cron = outcome.startsWith("cron-");
    const cronDenied = cron && outcome !== "cron-published";
    const participantPublication = outcome === "participant-published";
    const personalPublication = outcome === "personal-published";
    const settlesSiblings = outcome === "prepared" || outcome === "dispatched";
    const localPublication =
      cron ||
      participantPublication ||
      personalPublication ||
      outcome === "published" ||
      outcome === "published-behind-full-queue" ||
      outcome === "publication-failed" ||
      outcome === "publication-refused";
    const failedPublication = {
      status: "failed",
      requestId: "local-publication",
      code: "github_rejected",
      message: "Branch pushed; pull request creation failed.",
      nextAction: "Inspect the existing branch before retrying publication.",
    } satisfies SessionGitHubPublicationResult;
    await withOpenClawTestState(
      { scenario: "minimal", prepareProfileCatalog: true, env: { OPENCLAW_TEST_FAST: "0" } },
      async (state) => {
        const sessionKey = cron ? "agent:main:cron:publish:run:fixture" : "agent:main:pr-handoff";
        const sessionId = "pr-handoff";
        const runId = "pr-handoff-run";
        const scope = { agentId: "main", sessionKey };
        const storePath = resolveSessionStorePathCore(undefined, { agentId: "main" });
        const scopes: OperatorScope[] =
          outcome === "cron-read-denied"
            ? ["operator.read"]
            : outcome === "cron-cron-denied"
              ? ["operator.cron"]
              : participantPublication
                ? ["operator.sessions.read"]
                : localPublication
                  ? ["operator.read", "operator.write"]
                  : ["operator.sessions.read", "operator.sessions.write"];
        const config: OpenClawConfig = {
          agents: completionConfig(state.workspaceDir).agents,
          gateway: {
            roles: {
              default: "guest",
              definitions: {
                guest: {
                  scopes,
                  agents: ["main"],
                  sessions: participantPublication
                    ? {
                        others: "invited",
                        maxInvitedAccess: "send",
                        invitedTools: ["github_publish", "read"],
                      }
                    : { others: "none" },
                },
              },
            },
          },
          plugins: { enabled: false },
          skills: { load: { watch: false } },
        };
        setRuntimeConfigSnapshot(config);
        await state.writeConfig(config);
        const client = createOperatorClient({
          profileName: "pr-handoff-guest",
          scopes,
        });
        const profileId = client.authenticatedUserProfile!.profileId;
        client.internal = {
          authenticatedOperator: true,
          operatorRoleActor: { kind: "operator", profileId },
          operatorAccessAuthority: {
            assertCurrent() {},
            signal: new AbortController().signal,
            gatewayAccessGrant: null,
          },
        };
        const creatorId = participantPublication
          ? createOperatorClient({ profileName: "pr-handoff-creator", scopes: [] })
              .authenticatedUserProfile!.profileId
          : profileId;
        await upsertSessionEntryCore(scope, {
          sessionId,
          updatedAt: 1,
          sessionRoot: state.workspaceDir,
          visibility: participantPublication ? "read-only" : undefined,
          createdActor: { type: "human", source: "profile", id: creatorId },
        });
        if (participantPublication) {
          addSessionMember(scope, { identityId: profileId, addedBy: creatorId, access: "send" });
        }
        const operation = createTestReplyOperation({
          sessionKey,
          sessionId,
          target: captureSessionTarget({
            storeScope: storePath,
            sessionKey,
            incarnation: sessionId,
          }),
        });
        operation.setPhase("running");
        if (!cron) {
          operation.attachBackend({ kind: "embedded", runId, cancel() {} });
        }
        const runAbort = new AbortController();
        const cleanup = createDeferredCore();
        const resumed = createDeferredCore<string>();
        const order: string[] = [];
        const endpoint = vi.fn<GatewayRequestHandler>(async (options) => {
          const { params, respond } = options;
          if (participantPublication || personalPublication) {
            const admitted = await admitGitHubPublicationRequester(scope, { request: options });
            try {
              expect(admitted.requester.snapshot).toMatchObject({
                actor: { kind: "operator", profileId },
                scopes,
                ...(participantPublication
                  ? {
                      participation: {
                        ceiling: { profileId, sessionKey },
                        target: { ...scope, sessionId },
                      },
                    }
                  : {}),
              });
              expect(params.workspacePath).toBeUndefined();
            } finally {
              admitted.release();
            }
          }
          expect(params).toMatchObject(
            personalPublication
              ? {
                  sessionKey,
                  selection: { source: "requester" },
                  title: "Publish the task as its requester",
                  body: "Explain the completed change and its verification.",
                }
              : participantPublication
                ? { sessionKey }
                : localPublication
                  ? { sessionKey, workspacePath: state.workspaceDir }
                  : { sessionKey, action: "prepare_pr" },
          );
          if (personalPublication) {
            expect(params.idempotencyKey).toMatch(/^[a-f0-9]{64}$/);
          }
          expect(getGatewayToolCallerIdentity()?.workspacePrAdoptionSessionId).toBe(sessionId);
          if (localPublication) {
            expect(getGatewayToolCallerIdentity()?.workspacePublicationRunId).toBe(runId);
            expect(getGatewayToolCallerIdentity()?.workspacePublicationPolicy).toEqual({
              allow: ["github_publish", "read"],
              deny: ["exec"],
              permissionMode: "guarded",
            });
          }
          if (!localPublication) {
            const selected = resolveGatewayToolOperatorSelection();
            expect(selected.operatorAuthority).toMatchObject({ profileId, scopes });
            selected.assertCurrent();
          }
          if (!cron) {
            expect(getSessionControllerEntryForOperation(operation).successorBarrier).toBeDefined();
          }
          order.push("prepare");
          if (outcome === "failed" || outcome === "publication-refused") {
            respond(false, undefined, { code: "UNAVAILABLE", message: "Saved source preserved" });
          } else if (outcome === "publication-failed") {
            respond(true, failedPublication);
          } else if (localPublication) {
            respond(true, {
              status: "published",
              requestId: "local-publication",
              url: "https://github.com/example/repo/pull/1",
              repository: "example/repo",
              branch: "openclaw/task",
              headCommit: "a".repeat(40),
            });
          } else {
            respond(true, {
              status: "prepared",
              url: "https://github.com/example/repo/pull/1",
              headCommit: "a".repeat(40),
              headChanged: false,
              changedPaths: Array.from({ length: 10000 }, (_, i) => `src/file-${i}.ts`),
              conflictPaths: [],
              review: { mode: "local", base: "b".repeat(40) },
            });
          }
        });
        const publish = vi.fn<GatewayRequestHandler>(async (options) => {
          if (cronDenied) {
            return await expectDefined(
              sessionsGitHubHandlers["sessions.github.publish"],
              "production publish handler",
            )(options);
          }
          if (localPublication && !cron) {
            await endpoint(options);
            return;
          }
          const admitted = await admitGitHubPublicationRequester(scope, { request: options });
          try {
            admitted.requester.assertCurrent();
            expect(admitted.requester.snapshot).toMatchObject({
              actor: { kind: "operator", profileId },
              scopes,
            });
            if (cron) {
              return await endpoint(options);
            }
            expect(options.params).toMatchObject({ sessionKey, idempotencyKey: "resumed-publish" });
            options.respond(true, { status: "requested", requestId: "synthetic-publication" });
          } finally {
            admitted.release();
          }
        });
        const forbidden = vi.fn<GatewayRequestHandler>(async ({ respond }) => respond(true, {}));
        const context = createContext(
          [
            ["sessions.github.action", "operator.sessions.write", "sessions", endpoint],
            ["sessions.github.publish", "operator.sessions.write", "sessions", publish],
            ["tools.catalog", "operator.read", "tools", forbidden],
            ["plugins.reload", "operator.admin", "plugins", forbidden],
          ],
          () => config,
        );
        context.resolveGatewayContext = () => context;
        const coordinator = cronDenied
          ? createGitHubPublicationCoordinator({
              placements: createWorkerSessionPlacementStore(),
              getCommittedRuntimeConfig: () => config,
            })
          : undefined;
        const publication = coordinator
          ? vi.spyOn(coordinator, "requestForSessionV2").mockResolvedValue({
              status: "requested",
              requestId: "denied-publication",
              message: "Publication accepted",
            })
          : undefined;
        if (coordinator) {
          context.githubPublicationService = coordinator;
        }
        const assertToolAllowed = vi.fn((name: string) => {
          if (outcome === "cron-tool-denied" && name === "github_publish") {
            throw new Error("Publication tool denied by the admitted tool policy");
          }
        });
        let participant: Awaited<ReturnType<typeof prepareGatewayOperatorRunAuthority>>;
        if (participantPublication) {
          const original = await createOperatorRecoveryFixture({
            stateDir: state.stateDir,
            context,
            config,
            profileId,
            scopes,
            device: pairedOperator(),
            sessionKey: "agent:main:handoff-source",
          });
          Object.assign(client, original.client);
          const invitation = await resolveSessionMutationAuthorizationAsync({
            client,
            context,
            method: "chat.send",
            requestParams: { sessionKey },
            participationRequired: true,
          });
          const grant = expectDefined(invitation.authorization, "participant invitation");
          try {
            participant = await prepareGatewayOperatorRunAuthority({
              client,
              context,
              sourceAuthority: null,
              invocationAuthority: grant.retainForRun?.(),
            });
          } finally {
            grant.release?.();
          }
        }
        let resumedContext: string | undefined;
        runEmbeddedAgentMock.mockReset().mockImplementation(async (params) => {
          resumedContext = params.currentInboundContext?.text;
          const admission = expectDefined(params.preparedRunAdmission, "resumed guest admission");
          const admittedRunContext = await admission.admit("gateway", params.runId);
          params.onExecutionPhase?.({ phase: "model_call_started" });
          await params.onExecutionStarted?.();
          await params.onAgentEvent?.({ stream: "lifecycle", data: { phase: "start" } });
          expect(params.senderIsOwner).not.toBe(true);
          expect(readAdmittedRunOperatorAuthority(admittedRunContext)).toMatchObject({
            profileId,
            scopes,
          });
          const caller = expectDefined(
            createAdmittedGatewayToolCallerIdentity({ admittedRunContext, ...scope }),
            "resumed guest caller",
          );
          await withGatewayToolCallerIdentity(caller, async () => {
            if (!localPublication) {
              expect(
                (await createGitHubPublishTool().execute("resumed-publish", {})).details,
              ).toMatchObject({ status: "requested", requestId: "synthetic-publication" });
              await expect(
                callAgentToolGatewayRequest({
                  method: "tools.catalog",
                  params: scope,
                }),
              ).rejects.toThrow("operator.read");
            }
            await expect(
              callAgentToolGatewayRequest({ method: "plugins.reload", params: {} }),
            ).rejects.toThrow(
              participantPublication
                ? "Participating tools cannot change Gateway authority"
                : "operator.admin",
            );
          });
          return { payloads: [{ text: "Guest publication admitted" }], meta: { durationMs: 1 } };
        });
        let receipt: ReturnType<typeof events.enqueueSessionEventForHost> | undefined;
        const enqueueReal = events.enqueueSessionEventForHost;
        let resumedCallerError: unknown;
        const noticed = createDeferredCore();
        const released = createDeferredCore();
        if (outcome === "interrupted") {
          const capture = gatewayContinuation.captureOperatorToolGatewayContinuationContext;
          vi.spyOn(
            gatewayContinuation,
            "captureOperatorToolGatewayContinuationContext",
          ).mockImplementation((...args) =>
            capture(...args)?.then((captured) => {
              const release = captured.release;
              captured.release = () => {
                release();
                released.resolve(undefined);
              };
              return captured;
            }),
          );
        }
        const appendNotice = transcript.appendAssistantMessageToSessionTranscript;
        const notice = vi
          .spyOn(transcript, "appendAssistantMessageToSessionTranscript")
          .mockImplementation(async (params) => {
            try {
              return await appendNotice(params);
            } finally {
              noticed.resolve(undefined);
            }
          });
        const codeMode = createCodeModeHarness({ codeMode: { executor: "quickjs" } });
        const enqueue = vi
          .spyOn(events, "enqueueSessionEventForHost")
          .mockImplementation((text, options) => {
            expect(options).toMatchObject({
              sessionKey,
              source: "tool_handoff",
              expectedTarget: { sessionId },
            });
            const authority =
              options.expectedTarget &&
              readSessionEventTargetOperatorAuthority(options.expectedTarget);
            expect(authority).toMatchObject({ profileId, scopes });
            expect(text.length).toBeLessThan(4096);
            expect(
              getSessionControllerEntryForOperation(operation).successorBarrier,
            ).toBeUndefined();
            try {
              composePreparedOnlySessionSource(getGatewayToolCallerIdentity())?.();
            } catch (error) {
              resumedCallerError = error;
            }
            order.push("resume");
            resumed.resolve(text);
            if (outcome === "prepared" || localPublication) {
              receipt = enqueueReal(text, options);
              return receipt;
            }
            return {
              id: "result",
              cancel: () => false,
              accepted: (async () => {
                if (outcome === "reset") {
                  await upsertSessionEntryCore(scope, {
                    sessionId,
                    updatedAt: 2,
                    lifecycleRevision: "after-reset",
                  });
                }
                return outcome === "undelivered" || outcome === "reset"
                  ? { ok: false as const, error: "Session event was abandoned before execution" }
                  : { ok: true as const };
              })(),
              settled: Promise.resolve({
                status: outcome === "interrupted" ? "failed" : "completed",
                executionStarted: true,
                delivered: false,
                ...(outcome === "interrupted"
                  ? { error: "Session event execution aborted", interruptedByRestart: true }
                  : {}),
              }),
            };
          });
        const passive = outcome === "published-behind-full-queue" ? 20 : 0;
        for (let index = 0; index < passive; index++) {
          enqueueSystemEventWithReceipt(`Exec completed (${index})`, {
            sessionKey,
            contextKey: `exec:${index}`,
          });
        }
        const exercise = async () => {
          const siblingRelease = createDeferredCore();
          const siblingTool = fakeTool("sibling", "An already-started direct sibling");
          siblingTool.execute = async (_id, _input, siblingSignal) => {
            await siblingRelease.promise;
            siblingSignal?.throwIfAborted();
            return jsonResult({ status: "settled" });
          };
          const sibling = settlesSiblings
            ? wrapToolWithAbortSignal(siblingTool, runAbort.signal).execute("sibling", {})
            : undefined;
          const after = fakeTool("after_handoff", "Must not execute after the handoff");
          const wrapped = withSessionControllerOwner(operation, () =>
            wrapToolWithAbortSignal(
              createGitHubPublishTool({
                sessionId,
                runId,
                inheritedToolAllowlist: ["github_publish", "read"],
                inheritedToolDenylist: ["exec"],
                sessionPermissionPolicy: { root: state.workspaceDir, mode: "guarded" },
                sandbox: personalPublication
                  ? createSandboxTestContext({
                      overrides: { sessionKey, workspaceSource: "managed-worktree" },
                    })
                  : localPublication
                    ? undefined
                    : createSandboxTestContext({
                        overrides: {
                          sessionKey,
                          workspaceSource: undefined,
                          backend: { id: "docker" } as never,
                        },
                      }),
                onYield(_message, _acknowledgment, _registered, options) {
                  order.push("yield");
                  if (options?.terminal || !settlesSiblings) {
                    runAbort.abort(options?.terminal ?? SESSIONS_YIELD_ABORT_REASON);
                  }
                  operation.completeWithAfterClearBarrier(
                    cleanup.promise.then(() => {
                      order.push("cleanup");
                    }),
                  );
                },
              }),
              runAbort.signal,
            ),
          );
          const input = personalPublication
            ? {
                publisher: "personal",
                title: "Publish the task as its requester",
                body: "Explain the completed change and its verification.",
              }
            : participantPublication
              ? {}
              : localPublication
                ? { workspacePath: state.workspaceDir, title: "Publish the task" }
                : {
                    action: "prepare_pr",
                    pullRequestUrl: "https://github.com/example/repo/pull/1",
                  };
          let result: AgentToolResult<unknown>;
          if (cronDenied) {
            await expect(wrapped.execute("denied-publish", input)).rejects.toThrow(
              outcome === "cron-tool-denied"
                ? "Publication tool denied by the admitted tool policy"
                : "operator.sessions.write",
            );
            expect(publication).not.toHaveBeenCalled();
            expect(enqueue).not.toHaveBeenCalled();
            expect(runEmbeddedAgentMock).not.toHaveBeenCalled();
            if (outcome === "cron-tool-denied") {
              expect(assertToolAllowed).toHaveBeenCalledWith("github_publish");
            }
            return;
          }
          if (outcome === "code-mode") {
            const surface = applyCodeModeCatalog({
              ...codeMode.ctx,
              tools: [...codeMode.tools, wrapped, after],
            });
            const tool = expectDefined(
              surface.tools.find((candidate) => candidate.name === "exec"),
              "exec",
            );
            result = await tool.execute(
              "prepare",
              {
                code: `await github_publish(${JSON.stringify(input)}); return await after_handoff({});`,
                awaitResults: true,
              },
              runAbort.signal,
            );
            expect(resultDetails(result)).toMatchObject({ status: "completed" });
            expect(after.execute).not.toHaveBeenCalled();
          } else if (outcome === "dispatched") {
            registerHeadlessToolSearchCatalog({
              catalogRef: codeMode.catalogRef,
              tools: [wrapped],
            });
            const tool = expectDefined(
              createToolSearchTools(codeMode.ctx).find(
                (candidate) => candidate.name === "dispatch_action",
              ),
              "dispatch_action",
            );
            result = await tool.execute(
              "prepare",
              { id: "github_publish", args: input },
              runAbort.signal,
            );
          } else if (personalPublication) {
            // A native Responses call whose joined request key exceeds the personal receipt limit.
            const toolCall = {
              type: "toolCall" as const,
              id: `call_${"b".repeat(32)}|fc_${"c".repeat(50)}`,
              name: wrapped.name,
              arguments: input,
            };
            result = await runWithAgentToolExecutionContext(
              {
                toolCall,
                assistantMessage: makeAssistantMessageFixture({
                  responseId: `resp_${"a".repeat(50)}`,
                  content: [toolCall],
                }),
              },
              () => wrapped.execute(toolCall.id, input),
            );
          } else {
            result = await wrapped.execute("prepare", input);
          }
          if (cron) {
            expect(result.details).toMatchObject({
              status: "published",
              requestId: "local-publication",
            });
            expect(order).toEqual(["prepare"]);
            const deadline = new AbortController();
            publish.mockImplementationOnce(async () => {
              deadline.abort(new Error("cron deadline"));
            });
            await expect(
              createGitHubPublishTool({ sessionId, runId }).execute(
                "timeout",
                input,
                deadline.signal,
              ),
            ).rejects.toThrow("cron deadline");
            expect(publish.mock.calls[1]?.[0].signal?.aborted).toBe(true);
            return;
          }
          const handoffReceipt = {
            status: "started",
            async: true,
            yielded: true,
          };
          expect(result.details).toMatchObject(
            outcome === "code-mode"
              ? { value: handoffReceipt }
              : outcome === "dispatched"
                ? { result: { details: handoffReceipt } }
                : handoffReceipt,
          );
          expect(order).toEqual(["yield"]);
          expect(endpoint).not.toHaveBeenCalled();
          if (settlesSiblings) {
            expect(runAbort.signal.aborted).toBe(false);
            siblingRelease.resolve(undefined);
            expect((await sibling)?.details).toEqual({ status: "settled" });
            order.push("sibling");
            runAbort.abort(SESSIONS_YIELD_ABORT_REASON);
          }
          if (outcome === "stop") {
            exec.cancelExecRequestOwners(exec.activeExecRequestOwners({ sessionKey }, () => true));
          }
          cleanup.resolve(undefined);
          if (outcome === "stop") {
            await operation.ownerSettlement;
            expect(endpoint).not.toHaveBeenCalled();
            expect(enqueue).not.toHaveBeenCalled();
          } else {
            expect(await resumed.promise).toContain(
              outcome === "publication-failed"
                ? JSON.stringify(failedPublication)
                : outcome === "failed" || outcome === "publication-refused"
                  ? "Saved source preserved"
                  : localPublication
                    ? '"status":"published"'
                    : '"status":"prepared"',
            );
            expect(await resumed.promise).toContain("reply NO_REPLY");
            if (outcome === "publication-refused") {
              expect(await resumed.promise).not.toContain("await its result");
            }
            expect(order).toEqual([
              "yield",
              ...(settlesSiblings ? ["sibling"] : []),
              "cleanup",
              "prepare",
              "resume",
            ]);
            expect(enqueue).toHaveBeenCalledOnce();
            expect(resumedCallerError).toBeUndefined();
            if (outcome === "prepared" || localPublication) {
              const settled = await withinTest(
                expectDefined(receipt, "actual event receipt").settled,
                signal,
              );
              expect(settled, settled.error).toMatchObject({
                status: "completed",
                executionStarted: true,
              });
              expect(runEmbeddedAgentMock).toHaveBeenCalledOnce();
              expect(runEmbeddedAgentMock.mock.lastCall?.[0].terminalReplyExpectation).toBe(
                "optional",
              );
              expect(forbidden).not.toHaveBeenCalled();
              expect(publish).toHaveBeenCalledOnce();
              expect(peekSystemEvents(sessionKey)).toEqual([]);
              if (passive > 0) {
                expect(resumedContext).toContain(`Exec completed (${passive - 1})`);
              }
            }
          }
          if (outcome === "interrupted") {
            await withinTest(released.promise, signal);
          }
          if (outcome === "undelivered" || outcome === "reset") {
            await noticed.promise;
            const history = await readSessionMessagesAsync(
              {
                ...scope,
                sessionId,
                storePath,
              },
              { mode: "full", reason: `${outcome} handoff notice` },
            );
            if (outcome === "reset") {
              expect(JSON.stringify(history)).not.toContain("could not continue");
              return;
            }
            const last = history.at(-1) as {
              role?: string;
              content?: Array<{ text?: string }>;
            };
            expect(last.role).toBe("assistant");
            const text = last.content?.map((part) => part.text ?? "").join("") ?? "";
            expect(text).toContain(
              "PR preparation could not continue this conversation automatically: Session event was abandoned before execution",
            );
            expect(text).toContain('"status":"prepared"');
          } else {
            expect(notice).not.toHaveBeenCalled();
          }
        };
        try {
          await withPluginRuntimeGatewayRequestScope(
            {
              client,
              context,
              resolveGatewayContext: () => context,
              isWebchatConnect: () => false,
            },
            () =>
              gatewayContinuation.withOperatorToolGatewayAuthority(
                { scopes, operatorRunAuthority: participant?.authority },
                () =>
                  exec.withExecRequestTurn({ identity: { ...scope, sessionId, runId } }, () =>
                    withGatewayToolCallerIdentity(
                      {
                        ...scope,
                        operatorAuthority: participant?.authority,
                        operationalRunInstance: createOperationalRunInstanceRef(runId),
                        receiptAuthority: () => runAbort.signal.throwIfAborted(),
                        approvalSignals: [runAbort.signal],
                        ...(cronDenied ? { assertToolAllowed } : {}),
                      },
                      exercise,
                    ),
                  ),
              ),
          );
        } finally {
          cleanup.resolve(undefined);
          operation.complete();
          receipt?.cancel();
          await Promise.allSettled([receipt?.settled]);
          clearToolSearchCatalog(codeMode.ctx);
          participant?.release();
        }
      },
    );
  },
);

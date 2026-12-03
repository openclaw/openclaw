import fs from "node:fs/promises";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { afterEach, expect, it, vi } from "vitest";
import { GATEWAY_OWNER_PROFILE_ID } from "../../../packages/gateway-protocol/src/schema/user-profile-constants.js";
import { withinTest } from "../../../test/helpers/promise.js";
import * as events from "../../auto-reply/reply/session-event-handoff.js";
import {
  configureEventState,
  openEventToolHost,
  runEventFixture,
  startEmbeddedTurn,
} from "../../auto-reply/reply/session-event.test-support.js";
import type { ChannelOutboundAdapter } from "../../channels/plugins/outbound.types.js";
import type { ChannelPlugin } from "../../channels/plugins/types.public.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import {
  loadSessionEntry,
  replaceSessionEntry,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import { readOperatorToolGatewayAuthority } from "../../gateway/operator-tool-gateway-authority.js";
import type { GatewayRequestHandler } from "../../gateway/server-methods/types.js";
import { withOperatorToolGatewayAuthority } from "../../gateway/server-plugin-in-process-dispatch.js";
import {
  createContext,
  createOperatorClient,
} from "../../gateway/server-plugin-in-process-dispatch.test-support.js";
import * as exec from "../../infra/exec-request-context.js";
import { resetSystemEventsForTest } from "../../infra/system-events.js";
import { resolveMemoryAudienceFromEntry } from "../../plugins/memory-audience.js";
import { createPluginCache, withPluginCache } from "../../plugins/plugin-cache.js";
import {
  captureActivePluginRegistrySnapshot,
  restoreActivePluginRegistrySnapshot,
  setActivePluginRegistry,
} from "../../plugins/runtime.js";
import { withPluginRuntimeGatewayRequestScope } from "../../plugins/runtime/gateway-request-scope.js";
import { resetGatewayWorkAdmission } from "../../process/gateway-work-admission.js";
import { withSessionControllerOwner } from "../../sessions/session-controller.context.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { ensureCanonicalGatewayOwnerProfile } from "../../state/user-profile-writes.js";
import {
  createChannelTestPluginBase,
  createTestRegistry,
} from "../../test-utils/channel-plugins.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { normalizeSessionDeliveryState } from "../../utils/delivery-context.shared.js";
import {
  prepareSystemAgentRunAdmission,
  readAdmittedRunOperatorAuthority,
} from "../admitted-run-context.js";
import { wrapToolWithAbortSignal } from "../agent-tools.abort.js";
import { SESSIONS_YIELD_ABORT_REASON } from "../embedded-agent-runner/run/attempt-sessions-yield.js";
import { buildEmbeddedAttemptToolRunContext } from "../embedded-agent-runner/run/attempt-tool-run-context.js";
import { runEmbeddedAgent } from "../embedded-agent.js";
import { createAgentHarnessHostCapabilities } from "../harness/host-capability.js";
import { withPreparedEmbeddedRunToolAuthority } from "../harness/tool-authority.runtime.js";
import { createSubagentRunRecord } from "../subagent-test-fixtures.test-helpers.js";
import { subagentRuns } from "../subagents/registry/subagent-registry-memory.js";
import { mutateSubagentRuns } from "../subagents/registry/subagent-registry-persistence.js";
import { markSubagentRunPausedAfterYield } from "../subagents/registry/subagent-registry-run-pause.js";
import { resetSubagentRegistryForTests } from "../subagents/registry/subagent-registry.test-helpers.js";
import {
  createAdmittedGatewayToolCallerIdentity,
  withGatewayToolCallerIdentity,
} from "./gateway-caller-context.js";
import {
  queueReloadSuccessor,
  reloadOrder,
  runAdversarialReloadHandoff,
  runningOperation,
} from "./plugins-reload-handoff.test-support.js";
import { createPluginsTool } from "./plugins-tool.js";

// mock-isolation: Real reply admission and plugin tools, with deterministic model execution.
vi.mock("../embedded-agent-runner/run.js", () => ({ runEmbeddedAgent: vi.fn() }));
const runEmbeddedAgentMock = vi.mocked(runEmbeddedAgent);
await Promise.all([
  import("../../auto-reply/dispatch.js"),
  import("../../auto-reply/reply/get-reply-from-config.runtime.js").then((runtime) =>
    runtime.prewarmConfigDrivenReplyRuntime(),
  ),
]);

const request = { action: "reloadAndResume", pluginId: "reload-fixture" };
const callerRequired = "active Gateway conversation";
afterEach(() => {
  vi.restoreAllMocks();
  resetGatewayWorkAdmission();
});
it.each([
  ["adversarial native", '"generation":2'],
  ["code mode", '"generation":2'],
  ["host system", '"generation":2'],
  ["same-ID without run ID", ""],
  ["same-ID callback", '"generation":2'],
  ["same-ID late construction", '"generation":2'],
  ["same-ID prepublication", '"generation":2'],
  ["same-ID unmatched run", ""],
  ["permission denied", "operator.admin"],
  ["personal permission denied", "operator.admin"],
  ["cron run", "Plugin reload did not start. This automation run ends when this turn ends"],
])("ends the turn before reload and resumes once: %s", async (outcome, expectedText) => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const sessionKey = outcome === "cron run" ? "agent:main:cron:j:run:s" : "agent:main:reload";
    const sessionId = "reload-session";
    const runId = "reload-run";
    const withoutRunId = outcome === "same-ID without run ID";
    const refusesHandoff =
      outcome === "cron run" ||
      outcome === "same-ID unmatched run" ||
      outcome === "same-ID without run ID" ||
      outcome === "permission denied" ||
      outcome === "personal permission denied";
    const config = { agents: { entries: { main: { workspace: state.workspaceDir } } } };
    setRuntimeConfigSnapshot(config);
    await upsertSessionEntryCore({ agentId: "main", sessionKey }, { sessionId, updatedAt: 1 });
    const runAbort = new AbortController();
    const storePath = resolveSessionStorePathCore(undefined, { agentId: "main" });
    const operation = runningOperation(sessionKey, sessionId, storePath);
    const other = outcome.startsWith("same-ID")
      ? runningOperation(sessionKey, sessionId, state.path("other", "sessions.json"))
      : undefined;
    if (outcome !== "same-ID prepublication" && outcome !== "same-ID unmatched run") {
      operation.attachBackend({ kind: "embedded", runId, cancel: () => {} });
    }
    const cleanup = createDeferredCore();
    const resumed = createDeferredCore<string>();
    const order: string[] = [];
    let successorAdmitted = false;
    const endpoint = vi.fn<GatewayRequestHandler>(async ({ respond }) => {
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      expect(successorAdmitted).toBe(false);
      order.push("reload");
      respond(true, { ok: true, runtime: { generation: 2, pluginIds: ["reload-fixture"] } });
    });
    const context = createContext([["plugins.reload", "operator.admin", "plugins", endpoint]]);
    context.getRuntimeConfig = () => config;
    context.resolveGatewayContext = () => context;
    const enqueue = vi
      .spyOn(events, "enqueueSessionEventForHost")
      .mockImplementation((text, opts) => {
        expect(opts).toMatchObject({
          sessionKey,
          source: "tool_handoff",
          expectedTarget: { sessionId },
        });
        order.push("resume");
        resumed.resolve(text);
        return {
          id: "resume",
          cancel: () => false,
          accepted: Promise.resolve({ ok: true }),
          settled: Promise.resolve({
            status: "completed",
            executionStarted: true,
            delivered: false,
          }),
        };
      });
    const expectNoHandoff = () => {
      expect(endpoint).not.toHaveBeenCalled();
      expect(enqueue).not.toHaveBeenCalled();
    };
    const adversarial = outcome === "code mode" || outcome === "adversarial native";
    const run = async () => {
      const createTool = () =>
        createPluginsTool({
          sessionId,
          ...(withoutRunId ? {} : { runId }),
          onYield: (_message, _acknowledgment, _registered, options) => {
            order.push("yield");
            if (!adversarial || options?.terminal) {
              const reason = options?.terminal ?? SESSIONS_YIELD_ABORT_REASON;
              runAbort.abort(reason);
            }
            operation.completeWithAfterClearBarrier(
              cleanup.promise.then(() => {
                order.push("cleanup");
              }),
            );
          },
        });
      const start = async () => {
        const sourceTool =
          outcome !== "same-ID callback" && other
            ? withSessionControllerOwner(other, createTool)
            : withSessionControllerOwner(operation, createTool);
        const tool = wrapToolWithAbortSignal(sourceTool, runAbort.signal);
        const execute = async () => {
          if (outcome === "code mode" || outcome === "adversarial native") {
            return await runAdversarialReloadHandoff({
              tool,
              runAbort,
              outcome,
              order,
              request,
              effectPath: state.path("append-once.txt"),
            });
          }
          return other
            ? withSessionControllerOwner(other, () => tool.execute("handoff", request))
            : tool.execute("handoff", request);
        };
        if (refusesHandoff) {
          await expect(execute()).rejects.toThrow(expectedText || callerRequired);
          // Refused before anything yields, fences or reloads; the turn keeps running.
          expect(order).toEqual([]);
          expectNoHandoff();
          expect(runAbort.signal.aborted).toBe(false);
          expect(operation.result).toBeNull();
          if (other) {
            expect(other).toMatchObject({ result: null, abortSignal: { aborted: false } });
          }
          return;
        }
        const result = await execute();
        expect(result.details).toMatchObject({ status: "started", async: true, yielded: true });
        expect(order).toEqual(adversarial ? ["yield", "physical-cleanup"] : ["yield"]);
        expectNoHandoff();
        await expect(sourceTool.execute("duplicate", request)).rejects.toThrow(
          outcome === "same-ID prepublication"
            ? "This turn already handed off a plugin reload."
            : callerRequired,
        );
      };
      if (outcome === "same-ID prepublication") {
        const admission = prepareSystemAgentRunAdmission(config, runId, "main", "reload-test");
        try {
          const admittedRunContext = await admission.admit("embedded", "reload-test");
          await withPreparedEmbeddedRunToolAuthority(
            {
              admittedRunContext,
              replyOperation: operation,
            },
            {
              config,
              runId,
              sessionId,
              sessionKey,
              agentId: "main",
              sessionFile: state.path("reload-session.jsonl"),
              workspaceDir: state.workspaceDir,
              provider: "openai",
              modelId: "gpt-test",
              sandboxSessionKey: sessionKey,
              senderIsOwner: true,
              abortSignal: runAbort.signal,
            },
            undefined,
            () =>
              withGatewayToolCallerIdentity(
                createAdmittedGatewayToolCallerIdentity({
                  admittedRunContext,
                  agentId: "main",
                  sessionKey,
                  approvalSignals: [runAbort.signal],
                }),
                start,
              ),
          );
        } finally {
          admission.close();
        }
      } else {
        await start();
      }
      if (refusesHandoff) {
        return;
      }
      // A queued turn arriving during cleanup must not enter the retiring generation.
      const queued = queueReloadSuccessor(sessionKey, sessionId, storePath, () => {
        successorAdmitted = true;
      });
      expect(successorAdmitted).toBe(false);
      cleanup.resolve();
      const text = await resumed.promise;
      expect((await queued).settled).toBe(true);
      expect(order).toEqual(reloadOrder(adversarial));
      expect(text).toContain(expectedText);
      expect(enqueue).toHaveBeenCalledOnce();
      if (other) {
        expect(other).toMatchObject({
          phase: "running",
          result: null,
          abortSignal: { aborted: false },
        });
      }
    };
    try {
      await withPluginRuntimeGatewayRequestScope(
        {
          context,
          resolveGatewayContext: () => context,
          isWebchatConnect: () => false,
          ...(outcome === "personal permission denied"
            ? {
                client: createOperatorClient({
                  profileName: "reload-reader",
                  scopes: ["operator.read"],
                }),
              }
            : {}),
        },
        () => {
          const start = () =>
            exec.withExecRequestTurn(
              { identity: { agentId: "main", sessionKey, sessionId, runId } },
              () => withGatewayToolCallerIdentity({ agentId: "main", sessionKey }, run),
            );
          return outcome === "host system" || outcome === "personal permission denied"
            ? start()
            : withOperatorToolGatewayAuthority(
                {
                  scopes: outcome === "permission denied" ? ["operator.write"] : ["operator.admin"],
                  operatorRoleActor: { kind: "system" },
                },
                start,
              );
        },
      );
    } finally {
      cleanup.resolve();
      operation.complete();
      other?.complete();
    }
  });
});
it("refuses an unsupported caller without pretending to schedule a reload", async () => {
  await expect(createPluginsTool().execute("unsupported", request)).rejects.toThrow(callerRequired);
});

type EventReceipt = ReturnType<typeof events.enqueueSessionEventForHost>;

it.for([
  "success",
  "reload failure",
  "revoked",
  "cancelled",
  "replaced",
  "system",
  "non-owner",
  "operator-owner",
] as const)(
  "preserves authenticated plugin execution across reload handoff: %s",
  async (scenario, { signal, onTestFinished }) => {
    await runEventFixture("reload-owner-authority", onTestFinished, async (state) => {
      await using cache = createPluginCache();
      return await withPluginCache(cache, async () => {
        const sessionKey = "agent:main:reload-owner";
        const sessionId = "11111111-1111-4111-8111-111111111111";
        const scope = { agentId: "main", sessionKey };
        const storePath = resolveSessionStorePathCore(undefined, { agentId: "main" });
        const pluginRoot = state.statePath("owner-probe");
        const readsFile = state.path("owner-reads.txt");
        await state.writeJson("owner-probe/package.json", {
          name: "owner-probe",
          version: "1.0.0",
          openclaw: { extensions: ["./index.cjs"] },
        });
        await state.writeJson("owner-probe/openclaw.plugin.json", {
          id: "owner-probe",
          contracts: { tools: ["owner_probe"] },
          configSchema: { type: "object", additionalProperties: false },
        });
        await state.writeText(
          "owner-probe/index.cjs",
          `module.exports = { id: "owner-probe", register(api) {
          api.registerTool({ contextVersion: 2, create(context) {
            if (context.senderIsOwner !== true) throw new Error("Live authenticated private owner session required");
            context.assertInvocationCurrent();
            if (context.sessionKey !== "${sessionKey}" || context.sessionId !== "${sessionId}" || context.sandboxed) {
              throw new Error("Exact live unsandboxed owner session incarnation required");
            }
            if (context.memoryAudience?.kind !== "owner-private") throw new Error("Current private-agent Memory audience required");
            context.assertMemoryAudienceCurrent();
            return { name: "owner_probe", label: "Owner probe", description: "Read a synthetic owner record",
              parameters: { type: "object", properties: {} },
              async execute() {
                context.assertInvocationCurrent(); context.assertMemoryAudienceCurrent();
                require("node:fs").appendFileSync(${JSON.stringify(readsFile)}, "read\\n");
                return { content: [{ type: "text", text: "owner record" }] };
              }
            };
          } }, { name: "owner_probe" });
        } };`,
        );
        const config = await configureEventState(state, {
          plugins: { enabled: true, allow: ["owner-probe"], load: { paths: [pluginRoot] } },
          tools: { allow: ["owner_probe"], codeMode: false, toolSearch: false },
        });
        await replaceSessionEntry(scope, { sessionId, chatType: "direct", updatedAt: 1 });
        const cleanup = createDeferredCore();
        const toolReady = createDeferredCore();
        const executeRead = createDeferredCore();
        const revocation = new AbortController();
        const enqueued = createDeferredCore<EventReceipt>();
        const enqueue = events.enqueueSessionEventForHost;
        const observer = vi
          .spyOn(events, "enqueueSessionEventForHost")
          .mockImplementation((text, options) => {
            expect(text).toContain(
              scenario === "reload failure" ? "fixture reload failed" : '"generation":2',
            );
            const receipt = enqueue(text, options);
            enqueued.resolve(receipt);
            return receipt;
          });
        const dispatchRuntime = await import("../../auto-reply/dispatch.js");
        const dispatch = dispatchRuntime.dispatchInboundMessageWithRoutedChannelDispatcher;
        const dispatchObserver = vi
          .spyOn(dispatchRuntime, "dispatchInboundMessageWithRoutedChannelDispatcher")
          .mockImplementation((input) => {
            expect(input.ctx).toMatchObject({
              CommandAuthorized: false,
              InternalTurnSource: "event",
              InputProvenance: { kind: "internal_system", sourceTool: "tool_handoff" },
            });
            expect(input.ctx.SenderId).toBeUndefined();
            return dispatch(input);
          });
        const operation = runningOperation(sessionKey, sessionId, storePath);
        operation.attachBackend({ kind: "embedded", runId: "reload-source", cancel: () => {} });
        const endpoint = vi.fn<GatewayRequestHandler>(async ({ respond }) => {
          if (scenario === "reload failure") {
            respond(false, undefined, { code: "UNAVAILABLE", message: "fixture reload failed" });
          } else {
            respond(true, { ok: true, runtime: { generation: 2, pluginIds: ["owner-probe"] } });
          }
        });
        const inspect = vi.fn<GatewayRequestHandler>(async ({ respond }) => {
          respond(true, { id: "owner-probe", status: "loaded" });
        });
        const context = createContext(
          [
            ["plugins.reload", "operator.admin", "plugins", endpoint],
            ["plugins.inspect", "operator.read", "plugins", inspect],
          ],
          () => config,
        );
        context.resolveGatewayContext = () => context;
        await ensureCanonicalGatewayOwnerProfile("Synthetic owner");
        const client =
          scenario === "system"
            ? undefined
            : createOperatorClient(
                scenario === "non-owner" || scenario === "operator-owner"
                  ? { profileName: `reload-${scenario}`, scopes: ["operator.admin"] }
                  : { profileId: GATEWAY_OWNER_PROFILE_ID, scopes: ["operator.admin"] },
              );
        if (client) {
          client.internal = {
            authenticatedOperator: true,
            operatorRoleActor:
              scenario === "non-owner" || scenario === "operator-owner"
                ? { kind: "operator", profileId: client.authenticatedUserProfile!.profileId }
                : { kind: "system" },
            operatorAccessAuthority: {
              signal: revocation.signal,
              assertCurrent: () => revocation.signal.throwIfAborted(),
            },
          };
        }
        const isOwner = scenario !== "system" && scenario !== "non-owner";
        const invalidated = scenario === "cancelled" || scenario === "replaced";
        runEmbeddedAgentMock.mockReset().mockImplementation(async (params) => {
          const admittedRunContext = await startEmbeddedTurn(params, "resumed owner admission");
          expect(readAdmittedRunOperatorAuthority(admittedRunContext)?.profileId).toBe(
            client?.authenticatedUserProfile?.profileId,
          );
          const audience = await resolveMemoryAudienceFromEntry(
            {
              ...scope,
              sessionId,
              storePath,
              senderIsOwner: params.senderIsOwner,
              assertCallerCurrent: () => params.preparedRunAdmission!.assertSourceCurrent(),
            },
            expectDefined(loadSessionEntry(scope), "admitted session"),
          );
          if (audience.status !== "granted") {
            throw new Error(audience.reason);
          }
          const host = createAgentHarnessHostCapabilities({
            attempt: {
              admittedRunContext,
              runId: params.runId,
              abortSignal: params.abortSignal,
              config: params.config,
              agentId: params.agentId,
              sessionId: params.sessionId,
              sessionKey: params.sessionKey,
              sessionTarget: params.sessionTarget,
              permissionMode: params.permissionMode,
              workspaceDir: params.workspaceDir,
              bootstrapWorkspaceDir: params.bootstrapWorkspaceDir,
              cwd: params.cwd,
              toolExecutionAllow: params.toolExecutionAllow,
              toolsAllow: params.toolsAllow,
              runtimePluginToolGrant: params.runtimePluginToolGrant,
              trigger: params.trigger,
            },
            pluginId: "openclaw",
          });
          try {
            const tools = await expectDefined(
              host.capabilities.createToolSurfaceAsync,
              "tool surface",
            )({
              ...buildEmbeddedAttemptToolRunContext({
                ...params,
                model:
                  params.provider && params.model
                    ? { provider: params.provider, id: params.model }
                    : undefined,
              }),
              config: params.config,
              agentId: params.agentId,
              sessionId: params.sessionId,
              sessionKey: params.sessionKey,
              workspaceDir: state.workspaceDir,
              cwd: state.workspaceDir,
              memoryAudience: audience.audience,
              toolConstructionPlan: {
                includeBaseCodingTools: false,
                includeShellTools: false,
                includeChannelTools: false,
                includeOpenClawTools: false,
                includePluginTools: true,
              },
            });
            const probe = tools.find((tool) => tool.name === "owner_probe");
            if (!isOwner) {
              expect(probe).toBeUndefined();
            } else {
              const ownerProbe = expectDefined(probe, "authenticated owner-only plugin tool");
              toolReady.resolve();
              await executeRead.promise;
              const read = ownerProbe.execute("resumed-read", {});
              if (invalidated) {
                await expect(read).rejects.toThrow();
              } else {
                expect(await read).toMatchObject({
                  content: [{ type: "text", text: "owner record" }],
                });
              }
              const caller = expectDefined(
                createAdmittedGatewayToolCallerIdentity({ admittedRunContext, ...scope }),
                "resumed Gateway tool caller",
              );
              const inspection = withGatewayToolCallerIdentity(caller, () =>
                createPluginsTool().execute("resumed-inspect", {
                  action: "inspect",
                  pluginId: "owner-probe",
                }),
              );
              if (invalidated) {
                await expect(inspection).rejects.toThrow();
              } else {
                expect((await inspection).details).toMatchObject({
                  id: "owner-probe",
                  status: "loaded",
                });
              }
            }
            return { payloads: [{ text: "Reload result observed" }], meta: { durationMs: 1 } };
          } finally {
            host.close();
            audience.release();
          }
        });
        const reload = () =>
          withSessionControllerOwner(operation, async () => {
            expect(readOperatorToolGatewayAuthority()?.operatorRunAuthority?.profileId).toBe(
              client?.authenticatedUserProfile?.profileId,
            );
            // Only the yielding turn's owner decision plus a live operator source grants owner tools.
            const tool = createPluginsTool({
              sessionId,
              runId: "reload-source",
              senderIsOwner: isOwner || scenario === "system",
              onYield: () => {
                operation.completeWithAfterClearBarrier(cleanup.promise);
              },
            });
            const result = await tool.execute("reload", {
              action: "reloadAndResume",
              pluginId: "owner-probe",
            });
            expect(result.details).toMatchObject({ status: "started" });
          });
        let receipt: EventReceipt | undefined;
        try {
          await withPluginRuntimeGatewayRequestScope(
            { context, resolveGatewayContext: () => context, client, isWebchatConnect: () => true },
            () =>
              withOperatorToolGatewayAuthority(
                {
                  scopes: ["operator.admin"],
                  ...(client ? {} : { operatorRoleActor: { kind: "system" as const } }),
                },
                () =>
                  exec.withExecRequestTurn(
                    { identity: { ...scope, sessionId, runId: "reload-source" } },
                    () => withGatewayToolCallerIdentity(scope, reload),
                  ),
              ),
          );
          cleanup.resolve();
          receipt = await withinTest(enqueued.promise, signal);
          await expect(receipt.accepted).resolves.toEqual({ ok: true });
          if (isOwner) {
            await withinTest(
              Promise.race([
                toolReady.promise,
                receipt.settled.then((outcome) => {
                  throw new Error(
                    `Reload continuation settled before the owner-only tool was ready: ${outcome.status}: ${outcome.error ?? ""}`,
                  );
                }),
              ]),
              signal,
            );
            if (scenario === "revoked") {
              revocation.abort(new Error("synthetic owner grant revoked"));
            }
            if (scenario === "cancelled") {
              exec.cancelExecRequestOwners(
                exec.activeExecRequestOwners({ sessionKey }, () => true),
              );
            }
            if (scenario === "replaced") {
              await replaceSessionEntry(scope, {
                sessionId: "22222222-2222-4222-8222-222222222222",
                chatType: "direct",
                updatedAt: 2,
              });
            }
            executeRead.resolve();
          }
          const outcome = await receipt.settled;
          expect(outcome, outcome.error).toMatchObject({
            status: scenario === "replaced" ? "failed" : invalidated ? "cancelled" : "completed",
            executionStarted: true,
          });
          expect(await fs.readFile(readsFile, "utf8").catch(() => "")).toBe(
            isOwner && !invalidated ? "read\n" : "",
          );
          expect(runEmbeddedAgentMock).toHaveBeenCalledOnce();
          expect(endpoint).toHaveBeenCalledOnce();
          expect(inspect).toHaveBeenCalledTimes(isOwner && !invalidated ? 1 : 0);
        } finally {
          cleanup.resolve();
          executeRead.resolve();
          operation.complete();
          await Promise.allSettled([receipt?.settled]);
          observer.mockRestore();
          dispatchObserver.mockRestore();
          resetSystemEventsForTest();
        }
      });
    });
  },
);

it.for([
  // The yielding turn is the task's execution: its resumed result continues that task.
  { scenario: "task", adopts: true },
  // A kill between yield and resume leaves the stopped task alone.
  { scenario: "killed", adopts: false },
  // The chat owns the paused task: a handoff from a later turn in the same child continues it.
  { scenario: "follow-up", adopts: true },
] as const)(
  "resumes a yielded subagent task through its reload handoff: $scenario",
  async ({ scenario, adopts }, { signal, onTestFinished }) => {
    onTestFinished(() => resetSubagentRegistryForTests({ persist: false }));
    await runEventFixture("reload-subagent-task", onTestFinished, async (state) => {
      const sessionKey = "agent:main:subagent:reload-child";
      const sessionId = "33333333-3333-4333-8333-333333333333";
      const scope = { agentId: "main", sessionKey };
      const storePath = resolveSessionStorePathCore(undefined, { agentId: "main" });
      const taskRunId = "reload-task-run";
      const yieldingRunId = scenario === "follow-up" ? "reload-follow-up-run" : taskRunId;
      const config = await configureEventState(state);
      await replaceSessionEntry(scope, {
        sessionId,
        chatType: "direct",
        updatedAt: 1,
        spawnedBy: "agent:main:main",
        spawnDepth: 1,
      });
      const task = createSubagentRunRecord({
        runId: taskRunId,
        childSessionKey: sessionKey,
        childAgentId: "main",
        childSessionIdentity: { sessionId },
        requesterSessionKey: "agent:main:main",
        requesterAgentId: "main",
        expectsCompletionMessage: true,
        task: "Reload the fixture plugin and report.",
        startedAt: 1,
      });
      await mutateSubagentRuns([taskRunId], () => ({
        value: undefined,
        postimages: new Map([[taskRunId, task]]),
      }));
      // Stands in for the registry's yielded-terminal observation of the task run.
      const pauseTask = () =>
        mutateSubagentRuns([taskRunId], (rows) => {
          const draft = structuredClone(expectDefined(rows.get(taskRunId), "task row"));
          markSubagentRunPausedAfterYield({ entry: draft, endedAt: 2 });
          if (scenario === "killed") {
            draft.killIntent = { requestedAt: 3, reason: "test kill" };
          }
          return { value: undefined, postimages: new Map([[taskRunId, draft]]) };
        });
      if (scenario === "follow-up") {
        await pauseTask();
      }
      const operation = runningOperation(sessionKey, sessionId, storePath);
      operation.attachBackend({ kind: "embedded", runId: yieldingRunId, cancel: () => {} });
      const endpoint = vi.fn<GatewayRequestHandler>(async ({ respond }) => {
        respond(true, { ok: true, runtime: { generation: 2, pluginIds: ["reload-fixture"] } });
      });
      const context = createContext(
        [["plugins.reload", "operator.admin", "plugins", endpoint]],
        () => config,
      );
      context.resolveGatewayContext = () => context;
      const cleanup = createDeferredCore();
      const enqueued = createDeferredCore<EventReceipt>();
      const enqueue = events.enqueueSessionEventForHost;
      vi.spyOn(events, "enqueueSessionEventForHost").mockImplementation((text, options) => {
        const receipt = enqueue(text, options);
        enqueued.resolve(receipt);
        return receipt;
      });
      let observed: unknown;
      runEmbeddedAgentMock.mockReset().mockImplementation(async (params) => {
        await startEmbeddedTurn(params, "resumed reload turn");
        observed = [...subagentRuns.values()]
          .filter((row) => row.childSessionKey === sessionKey)
          .map((row) => ({
            runId: row.runId === params.runId ? "resumed" : row.runId,
            taskRunId: row.taskRunId,
            task: row.task,
            pauseReason: row.pauseReason,
            requesterSessionKey: row.requesterSessionKey,
            status: row.execution.status,
          }));
        return { payloads: [{ text: "Reload reported." }], meta: { durationMs: 1 } };
      });
      let receipt: EventReceipt | undefined;
      try {
        await withPluginRuntimeGatewayRequestScope(
          { context, resolveGatewayContext: () => context, isWebchatConnect: () => false },
          () =>
            withOperatorToolGatewayAuthority(
              { scopes: ["operator.admin"], operatorRoleActor: { kind: "system" } },
              () =>
                exec.withExecRequestTurn(
                  { identity: { ...scope, sessionId, runId: yieldingRunId } },
                  () =>
                    withGatewayToolCallerIdentity(scope, () =>
                      withSessionControllerOwner(operation, async () => {
                        const tool = createPluginsTool({
                          sessionId,
                          runId: yieldingRunId,
                          onYield: async () => {
                            if (scenario !== "follow-up") {
                              await pauseTask();
                            }
                            operation.completeWithAfterClearBarrier(cleanup.promise);
                          },
                        });
                        const result = await tool.execute("reload", request);
                        expect(result.details).toMatchObject({ status: "started" });
                      }),
                    ),
                ),
            ),
        );
        cleanup.resolve();
        receipt = await withinTest(enqueued.promise, signal);
        const outcome = await withinTest(receipt.settled, signal);
        expect(outcome, outcome.error).toMatchObject({
          status: "completed",
          executionStarted: true,
        });
        expect(endpoint).toHaveBeenCalledOnce();
        expect(runEmbeddedAgentMock).toHaveBeenCalledOnce();
        const row = {
          requesterSessionKey: "agent:main:main",
          task: "Reload the fixture plugin and report.",
        };
        expect(observed).toEqual([
          adopts
            ? { ...row, runId: "resumed", taskRunId, pauseReason: undefined, status: "running" }
            : {
                ...row,
                runId: taskRunId,
                taskRunId: undefined,
                pauseReason: "sessions_yield",
                status: "terminal",
              },
        ]);
      } finally {
        cleanup.resolve();
        operation.complete();
        await Promise.allSettled([receipt?.settled]);
        resetSystemEventsForTest();
      }
    });
  },
);

it.for([
  { id: "idle", busy: false },
  { id: "queued behind another run", busy: true },
] as const)(
  "keeps a Control UI reload resume internal: $id",
  async ({ busy }, { signal, onTestFinished }) => {
    await runEventFixture("reload-resume-route", onTestFinished, async (state) => {
      const registry = captureActivePluginRegistrySnapshot();
      const sessionKey = "agent:main:reload-route-composed";
      const sessionId = "reload-route-composed-session";
      const scope = { agentId: "main", sessionKey };
      const storeScope = resolveSessionStorePathCore(undefined, { agentId: "main" });
      const config = await configureEventState(state);
      const current = expectDefined(registry.activeRegistry, "active plugin registry");
      const sendText = vi
        .fn<NonNullable<ChannelOutboundAdapter["sendText"]>>()
        .mockResolvedValue({ channel: "telegram", messageId: "resume-route-message" });
      const channels = createTestRegistry([
        {
          pluginId: "telegram",
          source: "test",
          plugin: {
            ...createChannelTestPluginBase({ id: "telegram" }),
            messaging: {
              normalizeTarget: (raw) => raw,
              targetResolver: { looksLikeId: (raw) => raw === "999" },
            },
            outbound: { deliveryMode: "direct", sendText },
          } satisfies ChannelPlugin,
        },
      ]);
      setActivePluginRegistry({
        ...current,
        channels: [
          ...current.channels.filter((entry) => entry.plugin.id !== "telegram"),
          ...channels.channels,
        ],
        channelSetups: [
          ...current.channelSetups.filter((entry) => entry.plugin.id !== "telegram"),
          ...channels.channelSetups,
        ],
      });
      await replaceSessionEntry(scope, {
        sessionId,
        chatType: "direct",
        permissionMode: "full",
        queueDebounceMs: 0,
        updatedAt: 1,
        delivery: normalizeSessionDeliveryState({
          context: { channel: "telegram", to: "999" },
        }),
      });
      const cleanup = createDeferredCore();
      const enqueued = createDeferredCore<EventReceipt>();
      const dispatched = createDeferredCore<unknown>();
      const enqueue = events.enqueueSessionEventForHost;
      let blocker: ReturnType<typeof runningOperation> | undefined;
      vi.spyOn(events, "enqueueSessionEventForHost").mockImplementation((text, options) => {
        if (busy && !blocker) {
          try {
            blocker = runningOperation(sessionKey, sessionId, storeScope);
            blocker.attachBackend({
              kind: "embedded",
              runId: "reload-route-busy",
              cancel: () => {},
            });
          } catch (error) {
            enqueued.reject(error);
            throw error;
          }
        }
        const receipt = enqueue(text, options);
        enqueued.resolve(receipt);
        return receipt;
      });
      let messageProvider: unknown;
      let messageTo: unknown;
      let originatingChannel: unknown;
      let chatType: unknown;
      let implicitSendResult: unknown;
      const dispatchRuntime = await import("../../auto-reply/dispatch.js");
      const dispatch = dispatchRuntime.dispatchInboundMessageWithRoutedChannelDispatcher;
      vi.spyOn(
        dispatchRuntime,
        "dispatchInboundMessageWithRoutedChannelDispatcher",
      ).mockImplementation((input) => {
        originatingChannel = input.ctx.OriginatingChannel;
        chatType = input.ctx.ChatType;
        const result = dispatch(input);
        void result.then(
          ({ deferredToActiveRun }) => dispatched.resolve(deferredToActiveRun),
          (error: unknown) => dispatched.reject(error),
        );
        return result;
      });
      runEmbeddedAgentMock.mockReset().mockImplementation(async (params) => {
        messageProvider = params.messageProvider;
        messageTo = params.messageTo;
        const { tools, close } = await openEventToolHost(params, "reload resume", {
          includeOpenClawTools: true,
        });
        try {
          const message = expectDefined(
            tools.find((tool) => tool.name === "message"),
            "message tool",
          );
          try {
            implicitSendResult = await message.execute("implicit-send", {
              action: "send",
              message: "This must stay in the session.",
            });
          } catch (error) {
            implicitSendResult = error instanceof Error ? error.message : String(error);
          }
          return {
            payloads: [{ text: "Reload resume stayed in the session." }],
            meta: { durationMs: 1 },
          };
        } finally {
          close();
        }
      });
      const operation = runningOperation(sessionKey, sessionId, storeScope);
      operation.attachBackend({ kind: "embedded", runId: "reload-route-source", cancel: () => {} });
      const endpoint = vi.fn<GatewayRequestHandler>(async ({ respond }) => {
        respond(true, { ok: true, runtime: { generation: 2, pluginIds: ["reload-fixture"] } });
      });
      const context = createContext(
        [["plugins.reload", "operator.admin", "plugins", endpoint]],
        () => config,
      );
      context.resolveGatewayContext = () => context;
      let receipt: EventReceipt | undefined;
      try {
        await withPluginRuntimeGatewayRequestScope(
          { context, resolveGatewayContext: () => context, isWebchatConnect: () => false },
          () =>
            withOperatorToolGatewayAuthority(
              { scopes: ["operator.admin"], operatorRoleActor: { kind: "system" } },
              () =>
                exec.withExecRequestTurn(
                  { identity: { ...scope, sessionId, runId: "reload-route-source" } },
                  () =>
                    withGatewayToolCallerIdentity(
                      { ...scope, turnSourceChannel: "webchat", turnSourceTo: sessionKey },
                      () =>
                        withSessionControllerOwner(operation, async () => {
                          const result = await createPluginsTool({
                            sessionId,
                            runId: "reload-route-source",
                            onYield: () => operation.completeWithAfterClearBarrier(cleanup.promise),
                          }).execute("reload-route-composed", request);
                          expect(result.details).toMatchObject({ status: "started" });
                        }),
                    ),
                ),
            ),
        );
        cleanup.resolve();
        receipt = await withinTest(enqueued.promise, signal);
        if (busy) {
          await expect(withinTest(receipt.accepted, signal)).resolves.toEqual({ ok: true });
          expect(await withinTest(dispatched.promise, signal)).toBe("followup");
          expect(runEmbeddedAgentMock).not.toHaveBeenCalled();
          expect(sendText).not.toHaveBeenCalled();
          expectDefined(blocker, "active run").complete();
        }
        const outcome = await withinTest(receipt.settled, signal);
        expect(sendText.mock.calls).toEqual([]);
        expect(outcome).toMatchObject({
          status: "completed",
          delivered: false,
        });
        expect(implicitSendResult).toContain(
          "Action send requires a target. This turn has no current conversation",
        );
        expect(messageProvider).toBe("webchat");
        if (busy) {
          expect(runEmbeddedAgentMock).toHaveBeenCalledOnce();
          expect(outcome).toMatchObject({ executionStarted: true });
          expect(messageTo).toBeUndefined();
        }
        expect(originatingChannel).toBe("webchat");
        expect(chatType).toBeUndefined();
      } finally {
        cleanup.resolve();
        blocker?.complete();
        operation.complete();
        await Promise.allSettled([receipt?.settled]);
        resetSystemEventsForTest();
        restoreActivePluginRegistrySnapshot(registry);
      }
    });
  },
);

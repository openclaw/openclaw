import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { upsertAcpSessionMeta } from "../../acp/runtime/session-meta.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../../config/config.js";
import { replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createAgentTurnTestContext } from "../../gateway/agent-turn/agent-run-dispatch.test-support.js";
import {
  captureGatewayDeviceRevocation,
  invalidateGatewayDeviceRevocation,
} from "../../gateway/device-revocation.js";
import { prepareGatewayOperatorRunAuthority } from "../../gateway/operator-run-authority.js";
import { withOperatorToolGatewayAuthority } from "../../gateway/server-plugin-in-process-dispatch.js";
import {
  createContext,
  createOperatorClient,
} from "../../gateway/server-plugin-in-process-dispatch.test-support.js";
import { operatorRecoverySnapshotFixture } from "../../gateway/server/client-fixtures.test-support.js";
import { bindSessionRowProjection } from "../../gateway/session-row-projection-access.js";
import { createSessionRowProjection } from "../../gateway/session-row-projection.js";
import { emitAgentEvent } from "../../infra/agent-events.js";
import { withPluginRuntimeGatewayRequestScope } from "../../plugins/runtime/gateway-request-scope.js";
import { AsyncWorkScope } from "../../shared/async-work-scope.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import {
  createAdmittedRunOperatorAuthority,
  createOperationalRunInstanceRef,
} from "../admitted-run-context.js";
import { sanitizeAgentRunTerminalReply } from "../agent-run-terminal-reply.js";
import { createEnteredGate } from "../entered-gate.test-support.js";
import { refreshPreparedModelRuntimeSnapshots } from "../prepared-model-runtime.js";
import { resetPreparedModelRuntimeSnapshotsForTest } from "../prepared-model-runtime.test-support.js";
import { captureRequesterOrigin } from "../requester-origin.js";
import { subagentRuns } from "../subagents/registry/subagent-registry-memory.js";
import { activateSubagentRegistry } from "../subagents/registry/subagent-registry.js";
import { settleSubagentRegistryPersistenceWork } from "../subagents/registry/subagent-registry.persistence.test-support.js";
import { resetSubagentRegistryForTests } from "../subagents/registry/subagent-registry.test-helpers.js";
import { withGatewayToolCallerIdentity } from "./gateway-caller-context.js";
import { createSessionsSendTool } from "./sessions-send-tool.js";

const inference = vi.hoisted(() =>
  vi.fn<typeof import("../../commands/agent.js").agentCommandFromGatewayIngress>(),
);
// mock-isolation: Only harness/model execution is synthetic; Gateway admission, custody, profiles and sessions stay real.
vi.mock("../../commands/agent.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../commands/agent.js")>()),
  agentCommandFromGatewayIngress: inference,
}));

const wakes = vi.hoisted(() =>
  vi.fn<
    typeof import("../../auto-reply/reply/session-event-handoff.js").enqueueSessionEventForHost
  >(),
);
// mock-isolation: count the parent turns without a model; the saved result and its permission check stay real.
vi.mock("../../auto-reply/reply/session-event-handoff.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../auto-reply/reply/session-event-handoff.js")>()),
  enqueueSessionEventForHost: wakes,
}));

beforeAll(async () => {
  await import("../../gateway/server-methods.js");
  await import("../../gateway/server-methods/agent.js");
  await import("../../commands/agent.js");
  await import("../../auto-reply/reply/session-event-handoff.js");
  await import("../subagents/registry/subagent-registry.js");
});

afterEach(() => {
  vi.clearAllMocks();
  clearRuntimeConfigSnapshot();
});

it.each(
  (["oneshot", "persistent"] as const).flatMap((mode) =>
    (["allowed", "revoked", "replaced", "blocking"] as const).map(
      (boundary) => [mode, boundary] as const,
    ),
  ),
)("finishes delayed %s ACP results under admitted policy: %s", async (mode, boundary) => {
  await withOpenClawTestState(
    { scenario: "minimal", prepareProfileCatalog: true },
    async (state) => {
      const cfg: OpenClawConfig = {
        agents: {
          ownership: "explicit",
          entries: { main: { workspace: state.workspaceDir } },
          defaults: { model: { primary: "fixture/model" } },
        },
        models: {
          providers: {
            fixture: {
              baseUrl: "http://127.0.0.1:9/v1",
              api: "openai-completions",
              apiKey: "synthetic-acp-custody",
              models: [
                {
                  id: "model",
                  name: "Fixture",
                  reasoning: false,
                  input: ["text"],
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                  maxTokens: 1024,
                },
              ],
            },
          },
        },
        plugins: { enabled: false },
        tools: { sessions: { visibility: "all" } },
        session: { communication: { send: "always", receive: "always" } },
        gateway: {
          roles: {
            default: "write",
            definitions: {
              write: {
                agents: "*",
                scopes: ["operator.read", "operator.write"],
                sessions: { others: "write" },
              },
            },
          },
        },
      };
      await state.writeConfig(cfg);
      setRuntimeConfigSnapshot(cfg);
      await refreshPreparedModelRuntimeSnapshots(cfg, {
        gatewayLifecycle: true,
        catalogMode: "static",
        allowGatewaySubagentBinding: true,
      });
      const parentKey = "agent:main:dashboard:acp-custody-parent";
      const childKey = "agent:main:acp:completed-custody-child";
      const parent = {
        sessionId: "parent-session",
        lifecycleRevision: "parent-v1",
        updatedAt: 1,
      };
      await replaceSessionEntry({ agentId: "main", sessionKey: parentKey }, parent);
      await replaceSessionEntry(
        { agentId: "main", sessionKey: childKey },
        {
          sessionId: "child-session",
          lifecycleRevision: "child-v1",
          updatedAt: 1,
          spawnedBy: parentKey,
          parentSessionId: parent.sessionId,
        },
      );
      await upsertAcpSessionMeta({
        cfg,
        agentId: "main",
        sessionKey: childKey,
        mutate: () => ({
          backend: "acpx",
          agent: "fixture",
          runtimeSessionName: "completed-child",
          mode,
          state: "idle",
          lastActivityAt: 1,
        }),
      });
      const work = new AsyncWorkScope();
      const context = createContext([], () => cfg);
      Object.assign(context, createAgentTurnTestContext(), {
        getRuntimeConfig: () => cfg,
        trackExecution: <T>(run: () => T | Promise<T>) => work.track(run),
      });
      const resolveGatewayContext = () => context;
      context.resolveGatewayContext = resolveGatewayContext;
      const projection = await createSessionRowProjection({ cfg, context, modelCatalog: [] });
      bindSessionRowProjection(context, () => projection);
      const client = createOperatorClient({
        profileName: "acp-custody-parent",
        scopes: ["operator.read", "operator.write"],
      });
      const device = captureGatewayDeviceRevocation(
        context,
        { deviceId: "acp-custody-device", role: "operator" },
        () => true,
        undefined,
        { isCurrent: () => true, subscribe: () => () => {} },
      );
      const source = await prepareGatewayOperatorRunAuthority({
        client,
        context,
        hasCurrentClientAuthority: device.isCurrent,
      });
      const origin = captureRequesterOrigin({
        sessionKey: parentKey,
        operatorProfileId: client.authenticatedUserProfile?.profileId,
      });
      if (!source || !origin) {
        throw new Error("Expected parent operator authority");
      }
      const operatorAuthority = createAdmittedRunOperatorAuthority({
        ...source.authority,
        recoverySnapshot: operatorRecoverySnapshotFixture(
          source.authority.profileId,
          "acp-custody",
          { scopes: [...source.authority.scopes] },
        ),
      });
      await activateSubagentRegistry(resolveGatewayContext);
      const childGate = createEnteredGate();
      let invocationOpen = true;
      const resultText = "Synthetic completed ACP follow-up result";
      const blocking = boundary === "blocking";
      inference.mockImplementation(async (options) => {
        options.abortSignal?.throwIfAborted();
        expect(options.sessionKey).toBe(childKey);
        await childGate.hold();
        const terminalReply = sanitizeAgentRunTerminalReply(resultText);
        emitAgentEvent({
          runId: options.runId!,
          stream: "lifecycle",
          sessionKey: childKey,
          data: { phase: "end", endedAt: Date.now(), terminalReply },
        });
        return {
          payloads: [{ text: resultText, mediaUrl: null }],
          meta: { durationMs: 0, terminalReply },
        };
      });
      wakes.mockImplementation(() => ({
        id: "parent-turn",
        cancel: () => false,
        accepted: Promise.resolve({ ok: true }),
        settled: Promise.resolve({
          status: "completed",
          executionStarted: true,
          delivered: true,
        }),
      }));
      try {
        if (blocking) {
          childGate.release();
        }
        const sent = await withPluginRuntimeGatewayRequestScope(
          {
            client,
            context,
            resolveGatewayContext,
            hasCurrentClientAuthority: device.isCurrent,
            isWebchatConnect: () => false,
          },
          () =>
            withOperatorToolGatewayAuthority({ scopes: client.connect.scopes ?? [] }, () =>
              withGatewayToolCallerIdentity(
                {
                  agentId: "main",
                  sessionKey: parentKey,
                  requesterOrigin: origin,
                  operatorAuthority,
                  operationalRunInstance: createOperationalRunInstanceRef("acp-custody-invocation"),
                  receiptAuthority: () => {
                    if (!invocationOpen) {
                      throw new Error("agent tool caller authority is no longer active");
                    }
                  },
                },
                () =>
                  createSessionsSendTool({
                    config: cfg,
                    agentId: "main",
                    agentSessionKey: parentKey,
                  }).execute("acp-followup", {
                    sessionKey: childKey,
                    message: "Continue the completed run",
                    timeoutSeconds: blocking ? 30 : 0,
                  }),
              ),
            ),
        );
        if (blocking) {
          // A blocking follow-up returns its reply inline and sends no second completion.
          expect(sent.details, JSON.stringify(sent.details)).toMatchObject({ status: "ok" });
          expect(JSON.stringify(sent.details)).toContain(resultText);
          await work.drain();
          expect(subagentRuns.size).toBe(0);
          expect(wakes).not.toHaveBeenCalled();
          return;
        }
        expect(sent.details, JSON.stringify(sent.details)).toMatchObject({
          status: "accepted",
          delivery: { status: "pending" },
        });
        await childGate.entered;
        invocationOpen = false;
        source.release();
        device.release();
        if (boundary === "revoked") {
          invalidateGatewayDeviceRevocation(context, "acp-custody-device", "operator");
        } else if (boundary === "replaced") {
          await replaceSessionEntry(
            { agentId: "main", sessionKey: parentKey },
            { ...parent, lifecycleRevision: "parent-v2" },
          );
        }
        childGate.release();
        await work.drain();
        await vi.waitFor(
          () => {
            const runs = [...subagentRuns.values()];
            expect(runs.map(({ execution }) => execution.status)).toEqual(["terminal"]);
            expect(["pending", "in_progress"]).not.toContain(runs[0]?.delivery?.status);
          },
          { timeout: 15_000 },
        );
        expect(wakes.mock.calls.map(([text, { sessionKey }]) => [sessionKey, text])).toEqual([
          [parentKey, expect.stringContaining(resultText)],
        ]);
      } finally {
        childGate.release();
        await work.drain();
        await settleSubagentRegistryPersistenceWork();
        await resetSubagentRegistryForTests({ persist: false });
        source.release();
        device.release();
        projection.dispose();
        await resetPreparedModelRuntimeSnapshotsForTest();
      }
    },
  );
});

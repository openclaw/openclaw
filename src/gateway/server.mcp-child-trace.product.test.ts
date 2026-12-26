import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi } from "vitest";
import { startLocalOtlpReceiver } from "../../test/e2e/qa-lab/runtime/otel-test-support.js";
import { startOpenAiResponsesModelServer } from "../../test/helpers/openai-responses-model-fixture.js";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { createDeferred } from "../../test/helpers/promise.js";
import { resolvePreparedRunAdmission } from "../agents/admitted-run-context.js";
import { resetSubagentRegistryForTests } from "../agents/subagents/registry/subagent-registry.test-helpers.js";
import {
  emitTrustedDiagnosticEvent,
  onTrustedInternalDiagnosticEvent,
  waitForDiagnosticEventsDrained,
  type DiagnosticEventPayload,
} from "../infra/diagnostic-events.js";
import {
  createDiagnosticTraceContext,
  runWithDiagnosticTraceContext,
} from "../infra/diagnostic-trace-context.js";
import type {
  OpenClawPluginService,
  OpenClawPluginServiceContext,
} from "../plugins/plugin-registration.types.js";
import { withPluginRuntimePluginScope } from "../plugins/runtime/gateway-request-scope.js";
import { createExporterDiagnosticsForTest } from "../plugins/service-diagnostics.test-support.js";
import { loadBundledPluginFacade } from "../test-utils/bundled-plugin-public-surface.js";
import { revokeMcpLoopbackClientGrant } from "./mcp-grant-store.js";
import * as mcp from "./mcp-http-request.test-support.js";
import { closeMcpLoopbackServer, ensureMcpLoopbackServer } from "./mcp-http.js";
import { createGatewaySubagentRuntime } from "./server-plugin-subagent-runtime.js";
import {
  completedEmbeddedRun,
  createSubagentStopFixture,
  findSubagentSpawnReceipt,
} from "./server.subagent-stop-settlement.product.test-support.js";
import { disconnectGatewayClient } from "./test-helpers.e2e.js";

const parent = vi.hoisted(() =>
  vi.fn<typeof import("../agents/embedded-agent.js").runEmbeddedAgent>(),
);
vi.mock("../agents/embedded-agent.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agents/embedded-agent.js")>();
  const runEmbeddedAgent: typeof actual.runEmbeddedAgent = (params) =>
    params.runId === "mcp-trace-parent" ? parent(params) : actual.runEmbeddedAgent(params);
  return { ...actual, runEmbeddedAgent };
});

it("continues the parent trace in loopback sessions_spawn and Workboard worker runs", async () => {
  const trace = createDiagnosticTraceContext();
  const childrenStarted = createDeferred<{ ids: string[]; childSessionKey: string }>();
  const events: DiagnosticEventPayload[] = [];
  let sequence = 0;
  const model = await startOpenAiResponsesModelServer({
    modelId: "stop-proof",
    bindError: "Expected child proof model",
    onRequest: async (req, res) => {
      req.resume();
      sequence++;
      writeOpenAiResponsesText(res, {
        text: "done",
        messageId: "child-" + sequence,
        responseId: "answer-" + sequence,
      });
    },
  });
  const { cfg, state, start } = await createSubagentStopFixture(
    "mcp-child-trace",
    model.baseUrl + "/v1",
  );
  cfg.diagnostics = { enabled: true };
  const gateway = await start();
  const receiver = startLocalOtlpReceiver();
  const port = await receiver.listen();
  const { createDiagnosticsOtelService } = await loadBundledPluginFacade<{
    createDiagnosticsOtelService: () => OpenClawPluginService;
  }>({ pluginId: "diagnostics-otel", artifactBasename: "runtime-api.ts" });
  const { diagnostics, lease } = createExporterDiagnosticsForTest("diagnostics-otel");
  const service = createDiagnosticsOtelService();
  const ctx: OpenClawPluginServiceContext = {
    config: {
      diagnostics: {
        enabled: true,
        otel: {
          enabled: true,
          traces: true,
          logs: false,
          metrics: false,
          protocol: "http/protobuf",
          endpoint: "http://127.0.0.1:" + port,
        },
      },
    },
    stateDir: state.workspaceDir,
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    internalDiagnostics: diagnostics,
  };
  const root = { runId: "mcp-trace-parent", trigger: "user", trace };
  const unsubscribe = onTrustedInternalDiagnosticEvent((event) => {
    if (event.type === "run.started" || event.type === "harness.run.started") {
      events.push(event);
    }
  });
  parent.mockImplementation(async (run) => {
    try {
      await run.onExecutionStarted?.();
      const admittedRunContext = await resolvePreparedRunAdmission({
        runId: run.runId,
        runtimeKind: "embedded",
        admittedRunContext: run.admittedRunContext,
        preparedRunAdmission: run.preparedRunAdmission,
      });
      await ensureMcpLoopbackServer();
      const runtime = mcp.runtime();
      const grant = runWithDiagnosticTraceContext(trace, () =>
        mcp.captureGrant(
          {
            runtimeOwnerToken: runtime.ownerToken,
            admittedRunContext,
            toolPolicyConfig: cfg,
            context: {
              sessionKey: expectDefined(run.sessionKey, "parent key"),
              sessionId: run.sessionId,
              agentId: "main",
              runId: run.runId,
              workspaceDir: state.workspaceDir,
              senderIsOwner: true,
              toolsAllow: ["sessions_spawn"],
            },
          },
          "child-proof",
        ),
      );
      try {
        const body = await mcp.json(
          await mcp.request(
            runtime,
            mcp.toolCall("sessions_spawn", {
              task: "Return a short answer",
              context: "isolated",
              cleanup: "keep",
              expectsCompletionMessage: false,
            }),
            grant,
          ),
        );
        const receipt = findSubagentSpawnReceipt(body);
        expect(receipt).toBeDefined();
        const worker = await runWithDiagnosticTraceContext(trace, () =>
          withPluginRuntimePluginScope({ pluginId: "workboard" }, () =>
            createGatewaySubagentRuntime().run({
              sessionKey: "agent:main:subagent:workboard-default-trace",
              lane: "workboard:default:trace",
              idempotencyKey: "workboard-child-proof",
              message: "Return a short answer",
              lightContext: true,
              deliver: false,
            }),
          ),
        );
        childrenStarted.resolve({
          ids: [receipt!.runId, worker.runId],
          childSessionKey: receipt!.childSessionKey,
        });
      } finally {
        revokeMcpLoopbackClientGrant(grant.token);
      }
    } catch (error) {
      childrenStarted.reject(error);
    }
    return completedEmbeddedRun;
  });
  try {
    await gateway.server.startupSettled;
    await service.start(ctx);
    emitTrustedDiagnosticEvent({ type: "run.started", ...root });
    await waitForDiagnosticEventsDrained();
    await gateway.client.request("chat.send", {
      sessionKey: "agent:main:trace-parent",
      message: "Run the child checks",
      idempotencyKey: "mcp-trace-parent",
      deliver: false,
    });
    const { ids, childSessionKey } = await childrenStarted.promise;
    for (const runId of ids) {
      const result = await gateway.client.request("agent.wait", { runId, timeoutMs: 30000 });
      expect(result).toMatchObject({ status: "ok" });
    }
    emitTrustedDiagnosticEvent({
      type: "run.completed",
      ...root,
      outcome: "completed",
      durationMs: 100,
    });
    await waitForDiagnosticEventsDrained();
    const followUp = await gateway.client.request<{ runId: string }>("chat.send", {
      sessionKey: childSessionKey,
      message: "One more question",
      idempotencyKey: "mcp-child-user-follow-up",
      deliver: false,
    });
    expect(followUp.runId).toBe("mcp-child-user-follow-up");
    expect(
      await gateway.client.request("agent.wait", { runId: followUp.runId, timeoutMs: 30000 }),
    ).toMatchObject({ status: "ok" });
    await waitForDiagnosticEventsDrained();
    await service.stop?.(ctx);
    const followUpEvents = events.filter((e) => "runId" in e && e.runId === followUp.runId);
    expect(followUpEvents).toMatchObject([
      { type: "harness.run.started", trigger: "user", sessionKey: childSessionKey },
      { type: "run.started", trigger: "user", sessionKey: childSessionKey },
    ]);
    const spans = receiver.capturedSpans;
    const parentSpan = expectDefined(
      spans.find(
        (s) =>
          s.name === "openclaw.run" &&
          s.attributes["openclaw.trigger"] === "user" &&
          !s.parentSpanId,
      ),
      "exported parent",
    );
    const children = spans.filter(
      (s) => s.name === "openclaw.harness.run" && s.parentSpanId === parentSpan.spanId,
    );
    expect(children).toHaveLength(2);
    for (const harness of children) {
      expect(harness.traceId).toBe(parentSpan.traceId);
      expect(harness.attributes["openclaw.trigger"]).toBe("subagent");
      const childSpan = spans.find(
        (s) => s.name === "openclaw.run" && s.parentSpanId === harness.spanId,
      );
      expect(childSpan).toMatchObject({
        traceId: parentSpan.traceId,
        attributes: { "openclaw.trigger": "subagent" },
      });
    }
    for (const runId of ids) {
      const child = events.filter((e) => "runId" in e && e.runId === runId);
      expect(child.map((e) => e.type)).toEqual(["harness.run.started", "run.started"]);
      for (const entry of child) {
        expect.soft(entry.trace?.traceId).toBe(trace.traceId);
        expect.soft(entry).toMatchObject({ trigger: "subagent" });
      }
    }
  } finally {
    unsubscribe();
    await service.stop?.(ctx);
    lease.revoke();
    await receiver.close();
    await closeMcpLoopbackServer();
    await disconnectGatewayClient(gateway.client);
    await gateway.server.close({ reason: "child trace complete" });
    await model.close();
    await state.cleanup();
    await resetSubagentRegistryForTests({ persist: false });
  }
}, 90000);

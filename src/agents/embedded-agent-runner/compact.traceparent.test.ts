import { expect, it, vi } from "vitest";
import {
  runWithDiagnosticTraceContext,
  type DiagnosticTraceContext,
} from "../../infra/diagnostic-trace-context.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { _resetGuardState, createRequestCompactionTool } from "../tools/request-compaction-tool.js";
import { useDirectCompactionSessionFixture } from "./compact.hooks.fixture.test-support.js";
import { resolveModelAsyncMock, resolveModelMock } from "./compact.hooks.harness.js";
import { createCompactHooksResolvedModel } from "./compact.hooks.metadata.test-support.js";

const diagnosticTraces = vi.hoisted(() => [] as DiagnosticTraceContext[]);

vi.mock("./run/attempt.model-diagnostic-events.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./run/attempt.model-diagnostic-events.js")>();
  return {
    ...actual,
    wrapStreamFnWithDiagnosticModelCallEvents: (
      ...args: Parameters<typeof actual.wrapStreamFnWithDiagnosticModelCallEvents>
    ) => {
      diagnosticTraces.push(args[1].trace);
      return actual.wrapStreamFnWithDiagnosticModelCallEvents(...args);
    },
  };
});

const sessionKey = "agent:main:request-compaction-trace-parent";
const fixture = useDirectCompactionSessionFixture(sessionKey);
const parentTrace = {
  traceId: "0af7651916cd43dd8448eb211c80319c",
  spanId: "b7ad6b7169203331",
  traceFlags: "00",
} satisfies DiagnosticTraceContext;

it("parents detached request compaction model diagnostics to the requesting span", async () => {
  diagnosticTraces.length = 0;
  resolveModelMock.mockImplementation((provider = "openai", modelId = "fake") =>
    createCompactHooksResolvedModel(provider, modelId),
  );
  resolveModelAsyncMock.mockImplementation(async (provider, modelId, agentDir, config) =>
    resolveModelMock(provider, modelId, agentDir, config),
  );
  const settled = createDeferredCore();
  const tool = createRequestCompactionTool({
    agentSessionKey: sessionKey,
    sessionId: fixture.prepared.sessionId,
    getContextUsage: () => 0.77,
    triggerCompaction: async (request) => {
      try {
        expect(request.traceparent).toBe(
          `00-${parentTrace.traceId}-${parentTrace.spanId}-${parentTrace.traceFlags}`,
        );
        const result = await fixture.compact({
          sessionId: fixture.prepared.sessionId,
          sessionKey,
          sessionFile: sessionKey,
          sessionTarget: {
            agentId: "main",
            sessionId: fixture.prepared.sessionId,
            sessionKey,
            storePath: fixture.storePath,
          },
          workspaceDir: fixture.prepared.workspaceDir,
          provider: "openai",
          model: "fake",
          config: {},
          trigger: request.trigger,
          traceparent: request.traceparent,
        });
        expect(result.ok).toBe(true);
        return result;
      } finally {
        settled.resolve();
      }
    },
  });

  try {
    const acknowledgment = await runWithDiagnosticTraceContext(parentTrace, () =>
      tool.execute("trace-parent-call", { reason: "compact this conversation" }),
    );
    expect(acknowledgment.details).toMatchObject({ status: "compaction_requested" });
    await settled.promise;
    expect(diagnosticTraces).toEqual([
      expect.objectContaining({
        traceId: parentTrace.traceId,
        spanId: parentTrace.spanId,
        spanIdSource: "remote",
        traceFlags: parentTrace.traceFlags,
      }),
    ]);
  } finally {
    _resetGuardState(sessionKey);
  }
});

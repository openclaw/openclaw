import { assert, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import {
  markMcpLoopbackToolCallFinished,
  markMcpLoopbackToolCallStarted,
  recordMcpLoopbackToolCallResult as recordMcpLoopbackToolCallResultForHandle,
} from "../../gateway/mcp-http.loopback-runtime.js";
import type { CliBackendParseJsonlEvent } from "../../plugins/cli-backend.types.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import { prepareSystemAgentRunAdmission } from "../admitted-run-context.js";
import { getCliMessagingDeliveryEvidence } from "./delivery-evidence.js";
import { executePreparedCliRun } from "./execute.js";
import {
  createManagedRun,
  createSuccessfulProcessExit,
  supervisorSpawnMock,
} from "./execute.test-support.js";
import { createPreparedCliContext } from "./prepared-context.test-support.js";
import type { PreparedCliRunContext } from "./types.js";
type SupervisorSpawnInput = Parameters<typeof supervisorSpawnMock>[0];
const TEST_MESSAGE_CHANNEL = "test-channel";
function terminal(result: string, session_id: string) {
  return JSON.stringify({ type: "result", session_id, result }) + "\n";
}

beforeEach(() => {
  supervisorSpawnMock.mockReset(); // These contexts bypass preparation, which normally loads the provider owner.
  // Unknown CLI errors must not materialize bundled plugins inside this fixture.
  const registry = createEmptyPluginRegistry();
  registry.providers.push({
    pluginId: "fixture-cli-provider",
    provider: {
      id: "fixture-cli-provider",
      label: "Fixture CLI provider",
      hookAliases: ["claude-cli", "codex-cli", "google-gemini-cli"],
      auth: [],
    },
    source: "test",
  });
  setActivePluginRegistry(registry);
});

function mockCaptureSpawn(
  emit: (input: SupervisorSpawnInput, captureKey: string) => void,
  exit: Partial<ReturnType<typeof createSuccessfulProcessExit>> = {},
) {
  supervisorSpawnMock.mockImplementationOnce(async (input) => {
    emit(input, input.env?.OPENCLAW_MCP_CLI_CAPTURE_KEY ?? "");
    return createManagedRun({ ...createSuccessfulProcessExit(), ...exit });
  });
}

function recordToolOutcome(
  captureKey: string,
  toolName: string,
  args: Record<string, unknown>,
  outcome: "completed" | "failed" | "unknown" = "completed",
  result?: unknown,
  beforeResult?: () => void,
) {
  const captureHandle = markMcpLoopbackToolCallStarted({ captureKey, toolName, args });
  beforeResult?.();
  if (!captureHandle) {
    return;
  }
  recordMcpLoopbackToolCallResultForHandle({ captureHandle, toolName, args, outcome, result });
  markMcpLoopbackToolCallFinished(captureHandle);
}

function buildPreparedCliRunContext(params: {
  output: "json" | "jsonl" | "text";
  provider?: string;
  runId?: string;
  beforeExecution?: () => Promise<void>;
  parseJsonlEvent?: CliBackendParseJsonlEvent;
}): PreparedCliRunContext {
  const provider = params.provider ?? "codex-cli";
  const runId = params.runId ?? `run-${params.output}`;
  const backend = {
    command: "agent-cli",
    args: [],
    output: params.output,
    input: "stdin" as const,
    serialize: true,
  };
  const context = createPreparedCliContext(
    { provider, model: "model", runId, agentId: "main", sessionKey: "agent:main:main" },
    { id: provider, config: backend, bundleMcp: false, parseJsonlEvent: params.parseJsonlEvent },
  );
  context.preparedBackend.beforeExecution = params.beforeExecution;
  return context;
}

function claudeJsonlContext() {
  return buildPreparedCliRunContext({ output: "jsonl", provider: "claude-cli" });
}
async function forkContext(persistenceError: Error) {
  const context = claudeJsonlContext();
  context.preparedBackend.backend.resumeArgs = ["--resume", "{sessionId}"];
  context.preparedBackend.backend.forkArg = "--fork-session";
  context.params.forkCliSessionOnResume = true;
  const admission = prepareSystemAgentRunAdmission({}, context.params.runId, "main", "fork-test");
  onTestFinished(admission.close);
  context.params.admittedRunContext = await admission.admit("embedded");
  context.params.claimCliSessionFork = vi.fn().mockResolvedValue(true);
  context.params.persistCliSessionForkSuccessor = vi.fn().mockRejectedValue(persistenceError);
  return context;
}

it.each([0, 1])("keeps delivery when saving a fork fails after CLI exit %i", async (exitCode) => {
  const persistenceError = new Error("fork successor persistence failed");
  const context = await forkContext(persistenceError);
  context.mcpDeliveryCapture = true;
  mockCaptureSpawn(
    (input, captureKey) => {
      recordToolOutcome(
        captureKey,
        "message",
        { action: "send", channel: TEST_MESSAGE_CHANNEL, target: "chat123", message: "sent once" },
        "completed",
        { status: "sent" },
      );
      input.onStdout?.(terminal("done", "fork-successor"));
    },
    { exitCode, stderr: exitCode === 0 ? "" : "CLI failed after delivery" },
  );
  const failure = await executePreparedCliRun(context, "fork-source").catch(
    (error: unknown) => error,
  );
  expect(context.params.persistCliSessionForkSuccessor).toHaveBeenCalledExactlyOnceWith(
    "fork-successor",
  );
  if (exitCode === 0) {
    expect(failure).toBe(persistenceError);
  } else {
    assert(failure instanceof AggregateError);
    expect(failure.errors).toEqual([
      expect.objectContaining({ name: "FailoverError" }),
      persistenceError,
    ]);
  }
  expect(getCliMessagingDeliveryEvidence(failure)).toMatchObject({
    didSendViaMessagingTool: true,
    messagingToolSentTexts: ["sent once"],
  });
});

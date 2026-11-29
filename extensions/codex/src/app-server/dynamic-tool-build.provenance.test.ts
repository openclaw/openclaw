import "./dynamic-tool-build.test-support.js";
import path from "node:path";
import { createOpenClawCodingTools, type AnyAgentTool } from "openclaw/plugin-sdk/agent-harness";
import type { EmbeddedRunAttemptParamsV2 as EmbeddedRunAttemptParams } from "openclaw/plugin-sdk/agent-harness-runtime";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setCodexTestToolFactory } from "./host-capability.test-support.js";

const {
  buildDynamicToolsForTest,
  cleanupDynamicToolBuildFixture,
  createCodexRuntimePlanFixture,
  createParams,
  setupDynamicToolBuildFixture,
} = await import("./dynamic-tool-build.test-support.js");

type TurnInputProvenance = EmbeddedRunAttemptParams["inputProvenance"];
type ToolOptions = Parameters<typeof createOpenClawCodingTools>[0];

let tempDir: string;
let workspaceDir: string;
let params: EmbeddedRunAttemptParams;
const hostCapabilityClosers: Array<() => void> = [];

beforeEach(async () => {
  tempDir = await setupDynamicToolBuildFixture();
  workspaceDir = path.join(tempDir, "workspace");
  params = createParams(path.join(tempDir, "session.jsonl"), workspaceDir, {
    disableTools: false,
    runtimePlan: createCodexRuntimePlanFixture(),
  });
});

afterEach(async () => {
  await cleanupDynamicToolBuildFixture(tempDir, hostCapabilityClosers);
});

/** An admitted Control UI turn records its origin instead of putting it on the run. */
function admittedWebChatRecorder() {
  const message = {
    role: "user" as const,
    content: [{ type: "text" as const, text: "hello" }],
    timestamp: Date.now(),
    provenance: { kind: "external_user" as const, sourceChannel: "webchat" },
  };
  return {
    message,
    resolveMessage: async () => message,
    getAdmissionReceipt: () => undefined,
  } as EmbeddedRunAttemptParams["userTurnTranscriptRecorder"];
}

/** Records the tool surface Codex hands the host, which carries the turn's origin. */
function captureToolOptions() {
  const factory = vi.fn((_options: ToolOptions) => [] as AnyAgentTool[]);
  setCodexTestToolFactory(params, factory);
  return () => factory.mock.calls[0]?.[0]?.inputProvenance as TurnInputProvenance | undefined;
}

const admittedOriginCases: Array<{
  origin: string;
  runProvenance: TurnInputProvenance;
  expected: TurnInputProvenance;
}> = [
  {
    origin: "an ordinary WebChat turn",
    runProvenance: undefined,
    expected: { kind: "external_user", sourceChannel: "webchat" },
  },
  {
    origin: "an explicit system origin",
    runProvenance: { kind: "internal_system", sourceTool: "restart" },
    expected: { kind: "internal_system", sourceTool: "restart" },
  },
];

it.each(admittedOriginCases)(
  "constructs tools with the admitted origin of $origin",
  async ({ runProvenance, expected }) => {
    params.inputProvenance = runProvenance;
    params.userTurnTranscriptRecorder = admittedWebChatRecorder();
    const toolOptions = captureToolOptions();

    await buildDynamicToolsForTest(params, workspaceDir);

    expect(toolOptions()).toEqual(expected);
  },
);

it("constructs tools without an origin when the turn recorded none", async () => {
  const toolOptions = captureToolOptions();

  await buildDynamicToolsForTest(params, workspaceDir);

  expect(toolOptions()).toBeUndefined();
});

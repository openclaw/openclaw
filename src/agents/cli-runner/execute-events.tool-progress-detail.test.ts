import { expect, it } from "vitest";
import { onAgentEvent } from "../../infra/agent-events.js";
import type { ToolProgressDetailMode } from "../embedded-agent-subscribe.shared-types.js";
import { createCliEventHandlers } from "./execute-events.js";
import { buildToolTracking } from "./execute-events.tool-result-args.test-support.js";
import { createPreparedCliContext } from "./prepared-context.test-support.js";
import type { PreparedCliRunContext } from "./types.js";

function buildContext(runId: string, toolProgressDetail?: ToolProgressDetailMode) {
  const backend = {
    command: "claude",
    args: [],
    output: "jsonl" as const,
    input: "stdin" as const,
    serialize: true,
  };
  return createPreparedCliContext(
    {
      provider: "claude-cli",
      model: "claude-haiku-4-5",
      runId,
      agentId: "main",
      sessionKey: "agent:main:main",
      ...(toolProgressDetail ? { toolProgressDetail } : {}),
    },
    { id: "claude-cli", config: backend, bundleMcp: false },
  ) satisfies PreparedCliRunContext;
}

function completeBashRun(
  context: PreparedCliRunContext,
  args: Record<string, unknown> = { command: "echo retained" },
) {
  const runId = context.params.runId;
  const handlers = createCliEventHandlers({
    context,
    toolTracking: buildToolTracking(),
    getRunState: () => ({ failed: false, error: undefined }),
  });
  const events: Array<{ stream: string; data: Record<string, unknown> }> = [];
  const dispose = onAgentEvent((event) => {
    if (event.runId === runId) {
      events.push(event);
    }
  });
  try {
    handlers.emitParsedToolUseStart({
      toolCallId: "bash-1",
      name: "Bash",
      kind: "tool_use",
      args,
    });
    handlers.emitParsedToolResult({
      toolCallId: "bash-1",
      name: "Bash",
      isError: false,
      result: "retained",
    });
  } finally {
    dispose();
  }
  return events.find((event) => event.stream === "item" && event.data.phase === "end");
}

it("renders CLI tool lines with the configured raw progress detail", () => {
  const end = completeBashRun(buildContext("cli-detail-raw", "raw"));

  expect(end?.data.meta).toContain("echo retained");
});

it("replaces a titled Bash row with the command only in raw mode", () => {
  const titled = { command: "echo test", title: "Print greeting" };

  expect(
    completeBashRun(buildContext("cli-detail-titled-raw", "raw"), titled)?.data.meta,
  ).toContain("echo test");
  expect(
    completeBashRun(buildContext("cli-detail-titled-explain", "explain"), titled)?.data.meta,
  ).toBe("Print greeting");
  expect(completeBashRun(buildContext("cli-detail-titled-unset"), titled)?.data.meta).toBe(
    "Print greeting",
  );
});

it("keeps the explain default when the run asks for explain", () => {
  const end = completeBashRun(buildContext("cli-detail-explain", "explain"));

  expect(end?.data.meta).toBe("print text");
});

it("leaves an unset progress detail to the shared projector", () => {
  const end = completeBashRun(buildContext("cli-detail-unset"));

  expect(end?.data.meta).toContain("echo retained");
});

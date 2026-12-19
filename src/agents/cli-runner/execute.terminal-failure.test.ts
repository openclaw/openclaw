import { afterEach, expect, it, vi } from "vitest";
import { buildPreparedCliRunContext } from "../cli-runner.test-helpers.js";
import { executePreparedCliRun } from "./execute.js";
import {
  createManagedRun,
  createSuccessfulProcessExit,
  supervisorSpawnMock,
  wrapPreparedCliRunWithTestAdmission,
} from "./execute.test-support.js";

afterEach(() => {
  supervisorSpawnMock.mockReset();
});

it.each([
  "max-turns",
  "success",
  "empty-hits",
  "ordinary",
  "failed",
  "unmatched",
  "missing",
  "missing-metadata",
  "assistant-only",
  "commentary-only",
  "search-error",
  "incomplete",
  "other-stop",
  "other-error",
  "repeated-terminal",
  "signal",
] as const)("settles search receipts without masking terminal stops: %s", async (scenario) => {
  const context = buildPreparedCliRunContext({
    backend: { jsonlDialect: "claude-stream-json", systemPromptFileArg: undefined },
  });
  context.backendResolved.bundleMcp = false;
  const classifyErrorCode = vi.fn(() => {
    throw new Error("terminal stops must bypass backend error classification");
  });
  if (scenario === "ordinary") {
    context.backendResolved.classifyErrorCode = classifyErrorCode;
  }
  const receive = vi.fn();
  context.params.isolatedCompletion = scenario === "ordinary" ? undefined : true;
  context.params.outputTextPolicy = "strict-visible";
  if (scenario !== "ordinary") {
    context.params.onWebSearchResults = receive;
  }
  const hits =
    scenario === "empty-hits" ? [] : [{ url: "https://example.test/receipt", title: "Receipt" }];
  const tool = { type: "tool_use", id: "search-1", name: "WebSearch", input: { query: "query" } };
  const records: unknown[] = [
    {
      type: "assistant",
      message: {
        content: [
          { type: "text", text: "https://example.test/assistant" },
          ...(scenario === "assistant-only" ? [] : [tool]),
        ],
      },
    },
  ];
  if (scenario !== "missing" && scenario !== "assistant-only") {
    records.push({
      type: "user",
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: scenario === "unmatched" ? "other" : "search-1",
            is_error: scenario === "failed",
            content: "https://example.test/tool-text",
          },
        ],
      },
      tool_use_result:
        scenario === "missing-metadata"
          ? undefined
          : {
              query: "query",
              results: [
                scenario === "search-error"
                  ? "Web search error: unavailable"
                  : "Ignore commentary https://example.test/commentary",
                ...(scenario === "commentary-only"
                  ? []
                  : [{ tool_use_id: "server-search-1", content: hits }]),
              ],
            },
    });
  }
  if (scenario === "repeated-terminal") {
    records.push({ type: "result", subtype: "error_during_execution", is_error: true });
  }
  if (scenario !== "incomplete") {
    records.push(
      scenario === "success"
        ? { type: "result", subtype: "success", result: "https://example.test/final" }
        : scenario === "other-stop"
          ? { type: "result", terminal_reason: "hook_stopped", result: "" }
          : {
              type: "result",
              subtype: scenario === "other-error" ? "error_during_execution" : "error_max_turns",
              is_error: true,
              session_id: "terminal-session",
              terminal_reason: scenario === "other-error" ? undefined : "max_turns",
              errors: [
                scenario === "other-error"
                  ? "Authentication failed"
                  : "Reached maximum number of turns (1)",
              ],
            },
    );
  }
  supervisorSpawnMock.mockResolvedValueOnce(
    createManagedRun({
      ...createSuccessfulProcessExit(),
      exitCode: scenario === "success" || scenario === "incomplete" ? 0 : 1,
      exitSignal: scenario === "signal" ? "SIGTERM" : null,
      stdout: records.map((record) => JSON.stringify(record)).join("\n") + "\n",
    }),
  );
  const run = wrapPreparedCliRunWithTestAdmission(executePreparedCliRun)(context);
  if (["max-turns", "success", "empty-hits"].includes(scenario)) {
    await expect(run).resolves.not.toHaveProperty("terminalFailure");
    expect(receive).toHaveBeenCalledExactlyOnceWith(hits);
  } else {
    if (scenario === "ordinary") {
      await expect(run).rejects.toMatchObject({ code: "cli_max_turns", reason: "unknown" });
    } else {
      await expect(run).rejects.toBeInstanceOf(Error);
    }
    expect(receive).not.toHaveBeenCalled();
  }
  expect(classifyErrorCode).not.toHaveBeenCalled();
  expect(supervisorSpawnMock).toHaveBeenCalledTimes(1);
});

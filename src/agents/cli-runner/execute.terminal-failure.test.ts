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

it("records a CLI terminal stop before backend error classification can replace it", async () => {
  const context = buildPreparedCliRunContext({
    provider: "claude-cli",
    runId: "terminal-classification",
    backend: {
      command: "agent-cli",
      args: [],
      output: "jsonl",
      input: "stdin",
      systemPromptFileArg: undefined,
    },
  });
  context.backendResolved.bundleMcp = false;
  const classifyErrorCode = vi.fn(() => {
    throw new Error("terminal stops must bypass backend error classification");
  });
  context.backendResolved.classifyErrorCode = classifyErrorCode;
  supervisorSpawnMock.mockResolvedValueOnce(
    createManagedRun({
      ...createSuccessfulProcessExit(),
      exitCode: 1,
      stdout:
        JSON.stringify({
          type: "result",
          subtype: "error_max_turns",
          session_id: "terminal-session",
          terminal_reason: "max_turns",
          errors: ["Reached maximum number of turns (1)"],
        }) + "\n",
    }),
  );

  await expect(
    wrapPreparedCliRunWithTestAdmission(executePreparedCliRun)(context),
  ).rejects.toMatchObject({ code: "cli_max_turns", reason: "unknown" });
  expect(classifyErrorCode).not.toHaveBeenCalled();
});

it.each(["complete", "unmatched", "auth", "timeout", "signal"])(
  "preserves the outcome of a one-turn WebSearch (%s)",
  async (outcome) => {
    const context = buildPreparedCliRunContext({
      backend: { jsonlDialect: "claude-stream-json", systemPromptFileArg: undefined },
    });
    context.backendResolved.bundleMcp = false;
    const receive = vi.fn();
    context.params.isolatedCompletion = true;
    context.params.outputTextPolicy = "strict-visible";
    context.params.onWebSearchResults = receive;
    const hit = { title: "Survey", url: "https://example.test/survey" };
    const records = [
      {
        type: "assistant",
        message: { content: [{ type: "tool_use", id: "s", name: "WebSearch", input: {} }] },
      },
      {
        type: "user",
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: outcome === "unmatched" ? "other" : "s",
              content: "https://example.test/prose",
            },
            { type: "text", text: "Reminder" },
          ],
        },
        tool_use_result: {
          query: "river",
          results: [{ tool_use_id: "server", content: [{ url: "file:///bad" }, hit] }],
        },
      },
      {
        type: "result",
        subtype: "error_max_turns",
        is_error: true,
        terminal_reason: "max_turns",
        errors: ["Reached maximum number of turns (1)"],
      },
    ];
    supervisorSpawnMock.mockResolvedValueOnce(
      createManagedRun({
        ...createSuccessfulProcessExit(),
        reason: outcome === "timeout" ? "overall-timeout" : "exit",
        timedOut: outcome === "timeout",
        exitSignal: outcome === "signal" ? "SIGTERM" : null,
        exitCode: 1,
        stderr: outcome === "auth" ? "invalid API key" : "",
        stdout:
          outcome === "complete" || outcome === "unmatched"
            ? records.map((record) => JSON.stringify(record)).join("\n") + "\n"
            : "",
      }),
    );
    const run = wrapPreparedCliRunWithTestAdmission(executePreparedCliRun)(context);
    if (outcome === "complete") {
      await expect(run).resolves.not.toHaveProperty("terminalFailure");
      expect(receive).toHaveBeenCalledExactlyOnceWith([hit]);
    } else {
      if (outcome === "signal") {
        await expect(run).rejects.not.toMatchObject({ reason: "format" });
      } else if (outcome === "unmatched") {
        await expect(run).rejects.toMatchObject({ code: "cli_max_turns" });
      } else {
        await expect(run).rejects.toMatchObject({ reason: outcome });
      }
      expect(receive).not.toHaveBeenCalled();
    }
  },
);

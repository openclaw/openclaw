import { describe, expect, it } from "vitest";
import { extractToolErrorMessage } from "../embedded-agent-tool-results.js";
import { formatUnknownToolIdError } from "../tool-search-recovery.js";
import { resolveEmbeddedRunTerminalToolFailure } from "./terminal-tool-failure.js";

function resolve(error: string, toolName = "exec", errorCode?: string) {
  return resolveEmbeddedRunTerminalToolFailure({
    trigger: "cron",
    codeModeEngaged: true,
    lastToolError: { toolName, error, errorCode },
  });
}

const unknownTool = (toolName: string) => ({ source: "tool", toolName, code: "UNKNOWN_TOOL_ID" });

describe("resolveEmbeddedRunTerminalToolFailure", () => {
  it("projects a sanitized Code Mode cron failure", () => {
    expect(
      resolveEmbeddedRunTerminalToolFailure({
        trigger: "cron",
        codeModeEngaged: true,
        lastToolError: {
          toolName: "exec",
          errorCode: "invalid_input",
          error:
            "Unknown tool id: MCP.notes.read. Use openclaw.tools.search to find a tool, openclaw.tools.describe to inspect it, then openclaw.tools.call with the exact id or name.",
        },
      }),
    ).toEqual({
      source: "tool",
      toolName: "exec",
      code: "UNKNOWN_TOOL_ID",
    });
  });

  it("projects a failed resumed Code Mode run from the wait control", () => {
    expect(
      resolve(
        "Unknown tool id: MCP.notes.read. Did you mean: MCP.notes.list? Use openclaw.tools.search to find a tool, openclaw.tools.describe to inspect it, then openclaw.tools.call with the exact id or name.",
        "wait",
        "invalid_input",
      ),
    ).toEqual(unknownTool("wait"));
  });

  it("recognizes the wrapped bridge error a live exec failure actually records", () => {
    // Real cron failure: Error prefix, bridge recovery phrasing, and stack frame.
    expect(
      resolve(
        "Error: Unknown tool id: MCP.notes.frobnicate. Did you mean: automations, browser? Use tools.search to find a tool, tools.describe to inspect it, then tools.call with the exact id or name.\n    at settle (openclaw-code-mode:controller.js:125:49)\n",
        "exec",
        "internal_error",
      ),
    ).toEqual(unknownTool("exec"));
  });

  it("rejects multi-line text whose later lines mimic the formatter", () => {
    expect(
      resolve(
        "secret-ish output sk-live-4242\nUnknown tool id: MCP.notes.read. Use tools.search to find a tool, tools.describe to inspect it, then tools.call with the exact id or name.",
      ),
    ).toBeUndefined();
  });

  it("keeps ordinary exec, structured denials, and arbitrary private errors on existing paths", () => {
    const base = {
      trigger: "cron",
      lastToolError: { toolName: "exec", error: "command failed" },
    } as const;

    expect(resolveEmbeddedRunTerminalToolFailure(base)).toBeUndefined();
    expect(resolve("command failed", "exec", "SYSTEM_RUN_DENIED")).toBeUndefined();
    expect(
      resolve("Unknown tool id: MCP.notes.read; private output: /home/operator/.config/token"),
    ).toBeUndefined();
    expect(resolve("OPENAI_API_KEY=sk-test-abcdefghijklmnopqrstuvwxyz")).toBeUndefined();
  });

  it("does not persist an identifier fragment that could be secret-shaped", () => {
    expect(
      resolve(
        "Unknown tool id: MCP.sk_test_abcdefghijklmnopqrstuvwxyz.read. Did you mean: MCP.notes.read? Use openclaw.tools.search to find a tool, openclaw.tools.describe to inspect it, then openclaw.tools.call with the exact id or name.",
      ),
    ).toEqual(unknownTool("exec"));
  });

  const dispatchMiss = (id: string) =>
    `Unknown tool id: ${id}. Did you mean: granola__get_meetings, plaud__list_files? Use tool_search to find a tool, then dispatch_action with the exact id or name.`;
  const dispatch = (error: string, toolsAllow?: string[]) =>
    resolveEmbeddedRunTerminalToolFailure({
      trigger: "cron",
      lastToolError: { toolName: "dispatch_action", error },
      toolsAllow,
    });

  it.each([
    ["catalog id", "mcp:granola:granola__list_meetings"],
    ["bare name", "granola__list_meetings"],
  ])("names a Tool Search miss by %s of a tool the run's allowlist still lists", (_form, id) => {
    const expected = {
      source: "tool",
      toolName: "dispatch_action",
      code: "UNKNOWN_TOOL_ID",
      configuredToolName: "granola__list_meetings",
    };
    const allowlist = ["read", "granola__list_meetings"];
    // The Tool Search runtime's own formatter, with and without suggestions.
    expect(dispatch(formatUnknownToolIdError(id, []), allowlist)).toEqual(expected);
    expect(dispatch(dispatchMiss(id), allowlist)).toEqual(expected);
  });

  it("names the miss from the truncated error line a long suggestion list leaves", () => {
    const suggestions = Array.from({ length: 12 }, (_, i) => `mcp:granola:granola__tool_${i}`);
    const recorded = extractToolErrorMessage({
      details: {
        status: "error",
        error: `Unknown tool id: mcp:granola:granola__list_meetings. Did you mean: ${suggestions.join(", ")}? Use tool_search to find a tool, then dispatch_action with the exact id or name.`,
      },
    });
    expect(recorded?.endsWith("…")).toBe(true);
    expect(dispatch(recorded ?? "", ["granola__list_meetings"])).toMatchObject({
      configuredToolName: "granola__list_meetings",
    });
  });

  it("keeps a Tool Search miss generic when the name is only model text", () => {
    const secretShaped = dispatchMiss("mcp:granola:sk_test_abcdefghijklmnopqrstuvwxyz");
    expect(dispatch(secretShaped, ["granola__list_meetings"])).toBeUndefined();
    expect(dispatch(secretShaped)).toBeUndefined();
    // A bare core tool name is not an MCP tool.
    expect(dispatch(formatUnknownToolIdError("browser", []), ["browser"])).toBeUndefined();
  });
});

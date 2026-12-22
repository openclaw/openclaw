import {
  createAgentToolResultMiddlewareRunner,
  type AgentToolResultMiddlewareEvent as ToolEvent,
  type OpenClawAgentToolResult,
} from "openclaw/plugin-sdk/agent-harness";
import { capturePluginRegistration } from "openclaw/plugin-sdk/plugin-test-runtime";
import { beforeEach, describe, expect, it, vi } from "vitest";

type Reducer = (event: {
  toolName: string;
  details: Record<string, unknown>;
}) => Promise<Partial<OpenClawAgentToolResult> | void>;
const { toolResultHandler } = vi.hoisted(() => ({ toolResultHandler: vi.fn<Reducer>() }));
// mock-isolation: Exercise the real middleware without loading external TokenJuice reducers.
vi.mock("./runtime-api.js", () => ({
  createTokenjuiceOpenClawEmbeddedExtension:
    () => (api: { on: (event: string, handler: unknown) => void }) =>
      api.on("tool_result", toolResultHandler),
}));
// mock-isolation: Cache cleanup is independent of the external reducer implementation.
vi.mock("tokenjuice", () => ({ clearRuleCache: vi.fn() }));
import { clearRuleCache } from "tokenjuice";
import plugin from "./index.js";
import manifest from "./openclaw.plugin.json" with { type: "json" };
import { createTokenjuiceAgentToolResultMiddleware } from "./tool-result-middleware.js";

const compacted: OpenClawAgentToolResult["content"] = [{ type: "text", text: "compacted" }];
const completed = { status: "completed", exitCode: 0 };
function toolEvent(toolName: string, details: unknown, text = "file contents\n"): ToolEvent {
  return {
    toolCallId: "tool-call-tokenjuice",
    toolName,
    args: { command: "cat /tmp/out.txt", workdir: "/tmp/openclaw-tokenjuice-test" },
    result: { content: [{ type: "text", text }], details },
    isError: false,
  };
}
async function applyBashResult(details: unknown) {
  const result = await createTokenjuiceAgentToolResultMiddleware({ warn: vi.fn() })(
    toolEvent("bash", details),
    { runtime: "openclaw" },
  );
  return { received: toolResultHandler.mock.calls[0]?.[0], result };
}

describe("tokenjuice plugin", () => {
  beforeEach(() => {
    toolResultHandler.mockReset().mockResolvedValue(undefined);
    vi.mocked(clearRuleCache).mockClear();
  });

  it.each([
    ["CSI", "\x1b[32m"],
    ["OSC with BEL", "\x1b]8;;https://example.test\x07"],
    ["OSC with ST", "\x1b]8;;https://example.test\x1b\\"],
    ["single escape", "\x1bM"],
    ["bare escape", "\x1b"],
  ])("skips runs joined by stripping %s", async (_label, escape) => {
    const padding = " \r\u2003\u00a0".repeat(70);
    const aggregated = `head${padding}${escape}${padding}tail`;
    const middleware = createTokenjuiceAgentToolResultMiddleware({ warn: vi.fn() });
    await middleware(toolEvent("gateway_exec", { ...completed, aggregated }), {
      runtime: "openclaw",
    });
    expect(toolResultHandler).not.toHaveBeenCalled();
  });

  it("counts whitespace joined by an OSC that spans text blocks", async () => {
    const padding = " ".repeat(280);
    const event = toolEvent("exec", completed, `head${padding}\x1b]0;title`);
    event.result.content.push({ type: "text", text: `\x07${padding}tail` });
    const middleware = createTokenjuiceAgentToolResultMiddleware({ warn: vi.fn() });
    await middleware(event, { runtime: "openclaw" });
    expect(toolResultHandler).not.toHaveBeenCalled();
  });

  it("bounds cumulative whitespace work across text blocks", async () => {
    const row = `${" ".repeat(511)}value\n`;
    const event = toolEvent("exec", completed, row.repeat(5));
    event.result.content.push({ type: "text", text: row.repeat(6) });
    const middleware = createTokenjuiceAgentToolResultMiddleware({ warn: vi.fn() });
    await middleware(event, { runtime: "openclaw" });
    expect(toolResultHandler).toHaveBeenCalledTimes(1);

    event.result.content.push({ type: "text", text: row });
    await middleware(event, { runtime: "openclaw" });
    expect(toolResultHandler).toHaveBeenCalledTimes(1);
  });

  it("bounds cumulative work from densely repeated short whitespace runs", async () => {
    const middleware = createTokenjuiceAgentToolResultMiddleware({ warn: vi.fn() });
    const context = { runtime: "openclaw" } as const;
    const padding = "\u2003".repeat(12);

    await middleware(toolEvent("exec", completed, `xx${padding}`.repeat(18_500)), context);
    expect(toolResultHandler).toHaveBeenCalledOnce();
    await middleware(toolEvent("exec", completed, `x${padding} `.repeat(18_500)), context);
    expect(toolResultHandler).toHaveBeenCalledTimes(1);
  });

  it("counts raw whitespace inside an escape before the reducer strips it", async () => {
    const text = `head\x1b]0;${" ".repeat(512)}title\x07tail`;
    const middleware = createTokenjuiceAgentToolResultMiddleware({ warn: vi.fn() });
    await middleware(toolEvent("exec", completed, text), { runtime: "openclaw" });
    expect(toolResultHandler).not.toHaveBeenCalled();
  });

  it("skips overlapping escapes whose removal depends on stripAnsi pass order", async () => {
    const padding = " ".repeat(280);
    const text = `head${padding}\x1b[\x1b]0;title\x07m${padding}tail`;
    const middleware = createTokenjuiceAgentToolResultMiddleware({ warn: vi.fn() });
    await middleware(toolEvent("exec", completed, text), { runtime: "openclaw" });
    expect(toolResultHandler).not.toHaveBeenCalled();
  });

  it("falls back and releases rule cache capacity when concurrent reducers reject", async () => {
    toolResultHandler.mockRejectedValue(new Error("private command, cwd and result"));
    const warn = vi.fn();
    const middleware = createTokenjuiceAgentToolResultMiddleware({ warn });
    const results = await Promise.all(
      Array.from(
        { length: 128 },
        async (_, worktree) =>
          await middleware(
            {
              ...toolEvent("exec", completed),
              args: { command: "git status", workdir: `/synthetic-tokenjuice/error-${worktree}` },
            },
            { runtime: "openclaw" },
          ),
      ),
    );
    expect(results).toEqual(Array.from({ length: 128 }));
    expect(clearRuleCache).toHaveBeenCalled();
    expect(warn.mock.calls).toEqual([
      ["Tokenjuice could not compact shell output; keeping the original result."],
    ]);
  });

  it("keeps the original result if cache cleanup fails after a successful reduction", async () => {
    vi.mocked(clearRuleCache).mockImplementationOnce(() => {
      throw new Error("synthetic cleanup failure");
    });
    const warn = vi.fn();
    const middleware = createTokenjuiceAgentToolResultMiddleware({ warn });
    const context = { runtime: "openclaw" as const };
    toolResultHandler.mockResolvedValue({ content: compacted });
    const outcomes = [];
    for (let i = 0; i < 128; i++) {
      const event = toolEvent("exec", completed);
      event.args.workdir = "/synthetic-tokenjuice/cleanup-" + i;
      outcomes.push(await middleware(event, context));
    }
    expect(outcomes.filter((outcome) => outcome === undefined)).toEqual([undefined]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(await middleware(toolEvent("exec", completed), context)).toMatchObject({
      result: { content: compacted },
    });
  });
  it("registers all runtimes and compacts oversized exec results within the details limit", async () => {
    const captured = capturePluginRegistration({
      id: "tokenjuice",
      contracts: manifest.contracts,
      register: plugin.register,
    });
    const registration = captured.agentToolResultMiddlewares[0];
    expect(registration?.runtimes).toEqual(["openclaw", "codex", "agentsapi"]);
    toolResultHandler.mockImplementationOnce(async (event) => ({
      content: compacted,
      details: { ...event.details, tokenjuice: { compacted: true } },
    }));
    const runner = createAgentToolResultMiddlewareRunner({ runtime: "openclaw" }, [
      registration!.handler,
    ]);
    const result = await runner.applyToolResultMiddleware(
      toolEvent("exec", undefined, "x".repeat(120_000)),
    );
    expect(result.content).toEqual([{ type: "text", text: "compacted" }]);
    expect(result.details).toEqual({
      ...completed,
      aggregated: "compacted",
      tokenjuice: { compacted: true },
    });
  });

  it("passes through status metadata without duplicate aggregated output", async () => {
    const metadata = { ...completed, cwd: "/existing/cwd" };
    const existingDetails = { ...metadata, aggregated: "pre-built output" };
    const { received } = await applyBashResult(existingDetails);
    expect(received?.details).toEqual(metadata);
    expect(received?.details).not.toBe(existingDetails);
  });

  it.each([
    ["error without an exit code", { error: "command failed" }, "failed", null],
    ["reported failure", { exitCode: 2 }, "failed", 2],
    ["successful exit code", { exitCode: 0 }, "completed", 0],
  ])("normalizes bash details with a %s", async (_label, existingDetails, status, exitCode) => {
    const { received } = await applyBashResult(existingDetails);
    expect(received?.details).toMatchObject({ ...existingDetails, status, exitCode });
  });

  it("normalizes bash results without details before passing them to tokenjuice", async () => {
    toolResultHandler.mockResolvedValueOnce({ content: compacted });
    const { received, result } = await applyBashResult(undefined);
    expect(received?.toolName).toBe("bash");
    expect(received?.details).toEqual(completed);
    expect(result?.result.content).toEqual([{ type: "text", text: "compacted" }]);
  });
});

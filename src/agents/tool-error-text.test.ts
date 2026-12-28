import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createErrorToolResult,
  finalizeToolCallOutcome,
} from "../../packages/agent-core/src/tool-call-outcome.js";
import { shortenToolErrorText } from "../../packages/agent-core/src/tool-error-text.js";
import { openClawAgentCoreRuntime } from "../plugin-sdk/agent-core.js";
import { findExternalContentFrames, wrapExternalContent } from "../security/external-content.js";
import { presentToolError } from "./tool-error-text.js";
import { jsonResult } from "./tools/tool-results.js";

const logError = vi.hoisted(() => vi.fn());
vi.mock("../logger.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../logger.js")>()),
  logError,
}));

beforeEach(() => logError.mockClear());

describe("presentToolError", () => {
  it("returns text at the limit unchanged without logging", () => {
    const text = `Traceback (most recent call last):\n  frame\n${"x".repeat(1_900)}`;
    expect(presentToolError({ toolName: "read", text })).toBe(text);
    expect(logError).not.toHaveBeenCalled();
  });

  it("drops JavaScript stack frames and keeps the messages", () => {
    const frames = "\n    at run (/app/tool.js:10:5)\n    at async <anonymous>".repeat(500);
    const text = `Upload failed: 503${frames}\nCaused by: quota used up\n  at least 3 parts were lost${frames}`;
    expect(shortenToolErrorText(text)).toBe(
      `Upload failed: 503\nCaused by: quota used up\n  at least 3 parts were lost\n[Shortened from ${text.length} characters.]`,
    );
  });

  it("keeps each message of a chained Python traceback", () => {
    const trace = `Traceback (most recent call last):\n${'  File "a.py", line 1, in f\n    call()\n'.repeat(100)}`;
    const text = `${trace}KeyError: 'a'\n\nDuring handling of the above exception, another exception occurred:\n\n${trace}ValueError: bad input`;
    expect(shortenToolErrorText(text)).toMatch(
      /^KeyError: 'a'\n\nDuring handling[^\n]*\n\nValueError: bad input\n\[Shortened/u,
    );
  });

  it.each([1, 3])("keeps %s untrusted-content wrappers closed when cutting", (count) => {
    const frame = () => wrapExternalContent(`BODY ${"y".repeat(20_000)}`, { source: "api" });
    const text = `BEFORE ${"b".repeat(9_000)}${Array.from({ length: count }, frame).join("\n")}AFTER`;
    const shown = presentToolError({ toolName: "fetch", text });
    const markers = [...shown.matchAll(/<<<(END_)?EXTERNAL_UNTRUSTED_CONTENT/gu)];

    expect(shown.length).toBeLessThanOrEqual(2_000);
    expect(findExternalContentFrames(shown).length).toBeGreaterThan(0);
    expect(markers).toHaveLength(findExternalContentFrames(shown).length * 2);
  });
});

it("logs an oversized agent-core error once and names the log line", async () => {
  const message = `FIRST ${"detail ".repeat(8_000)}LAST`;
  const { result } = await finalizeToolCallOutcome(
    { ...openClawAgentCoreRuntime, config: {} } as unknown as Parameters<
      typeof finalizeToolCallOutcome
    >[0],
    {
      toolCall: { type: "toolCall", id: "call-7", name: "read", arguments: {} },
      result: createErrorToolResult(message),
      isError: true,
      executionStarted: true,
    },
    {},
  );
  const text = result.content.map((block) => (block.type === "text" ? block.text : "")).join("");

  expect(text.length).toBeLessThanOrEqual(2_000);
  expect(text).toContain('Full error is in the OpenClaw log: "[tools] read failed (call call-7)".');
  expect(logError).toHaveBeenCalledExactlyOnceWith(`[tools] read failed (call call-7): ${message}`);
});

describe("jsonResult error payloads", () => {
  const shown = (payload: unknown) => {
    const [block] = jsonResult(payload).content;
    return block?.type === "text" ? block.text : "";
  };

  it("shortens long text while keeping code, status and the full details", () => {
    const error = { code: "E_UPSTREAM", status: 502, message: `FIRST ${"\n".repeat(60_000)} LAST` };
    const payload = { status: "error", error };
    const result = jsonResult(payload);
    const [block] = result.content;
    const text = block?.type === "text" ? block.text : "";

    expect(text.length).toBeLessThanOrEqual(2_200);
    expect(JSON.parse(text).error).toMatchObject({ code: "E_UPSTREAM", status: 502 });
    expect(JSON.parse(text).error.message).toMatch(/^FIRST[\s\S]* LAST\n\[Shortened/u);
    expect(result.details).toBe(payload);
    expect(logError).toHaveBeenCalledOnce();
  });

  it("bounds long text nested inside a structured error", () => {
    const error = {
      code: "E_NESTED",
      message: "search is down",
      details: { traceback: "frame ".repeat(10_000) },
    };
    const text = shown({ status: "error", tool: "search", error });

    expect(text.length).toBeLessThanOrEqual(2_200);
    expect(JSON.parse(text).error.code).toBe("E_NESTED");
    expect(JSON.parse(text).error.message).toBe(
      `search is down\n[Shortened from ${JSON.stringify(error).length} characters. Full error is in the OpenClaw log: "[tools] search failed".]`,
    );
    expect(logError).toHaveBeenCalledExactlyOnceWith(
      `[tools] search failed: ${JSON.stringify(error)}`,
    );
  });

  it.each([
    { status: "error", error: { code: "E_SHORT", message: "short" } },
    { status: "ok", error: { message: "x".repeat(60_000) } },
  ])("leaves short errors and successful payloads unchanged", (payload) => {
    expect(shown(payload)).toBe(JSON.stringify(payload));
    expect(logError).not.toHaveBeenCalled();
  });
});

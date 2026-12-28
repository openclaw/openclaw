import { SessionManager } from "openclaw/plugin-sdk/agent-sessions";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  attachInternalToolResultContentSource,
  getInternalToolResultContentSource,
} from "../../packages/agent-core/src/internal-hooks.js";
import { findExternalContentFrames, wrapExternalContent } from "../security/external-content.js";
import { projectMcpCallToolResult } from "./mcp-content.js";
import type { AgentToolResult } from "./runtime/index.js";
import { guardSessionManager } from "./session-tool-result-guard-wrapper.js";
import { boundSessionToolResult } from "./sessions/session-tool-result-preparation.js";
import { presentToolError, presentToolErrorResult, shortenToolError } from "./tool-error-text.js";
import { jsonResult, textResult } from "./tools/tool-results.js";

const logError = vi.hoisted(() => vi.fn());
vi.mock("../logger.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../logger.js")>()),
  logError,
}));

beforeEach(() => logError.mockClear());

const SESSION_KEY = "agent:main:main";
const INCOGNITO_KEY = "agent:main:dashboard:incognito-test";
const long = `FIRST ${"detail ".repeat(8_000)}LAST`;
const source = { toolName: "read", toolCallId: "call-7", sessionKey: SESSION_KEY };

function textOf(result: { content: unknown[] }): string {
  return (result.content as Array<{ text?: string }>).map((block) => block.text ?? "").join("");
}

describe("shortened error text", () => {
  it("returns text at the limit unchanged without logging", () => {
    const text = `Traceback (most recent call last):\n  frame\n${"x".repeat(1_900)}`;
    expect(presentToolError({ ...source, text })).toBe(text);
    expect(logError).not.toHaveBeenCalled();
  });

  it("drops JavaScript stack frames and keeps the messages", () => {
    const frames = "\n    at run (/app/tool.js:10:5)\n    at async <anonymous>".repeat(500);
    const text = `Upload failed: 503${frames}\nCaused by: quota used up\n  at least 3 parts were lost${frames}`;
    expect(shortenToolError(text)).toBe(
      `Upload failed: 503\nCaused by: quota used up\n  at least 3 parts were lost\n[Shortened from ${text.length} characters.]`,
    );
  });

  it("keeps each message of a chained Python traceback", () => {
    const trace = `Traceback (most recent call last):\n${'  File "a.py", line 1, in f\n    call()\n'.repeat(100)}`;
    const text = `${trace}KeyError: 'a'\n\nDuring handling of the above exception, another exception occurred:\n\n${trace}ValueError: bad input`;
    expect(shortenToolError(text)).toMatch(
      /^KeyError: 'a'\n\nDuring handling[^\n]*\n\nValueError: bad input\n\[Shortened/u,
    );
  });

  it.each([1, 3])("keeps %s untrusted-content wrappers closed when cutting", (count) => {
    const frame = () => wrapExternalContent(`BODY ${"y".repeat(20_000)}`, { source: "api" });
    const text = `BEFORE ${"b".repeat(9_000)}${Array.from({ length: count }, frame).join("\n")}AFTER`;
    const shown = presentToolError({ ...source, text });
    const markers = [...shown.matchAll(/<<<(END_)?EXTERNAL_UNTRUSTED_CONTENT/gu)];

    expect(shown.length).toBeLessThanOrEqual(2_000);
    expect(findExternalContentFrames(shown).length).toBeGreaterThan(0);
    expect(markers).toHaveLength(findExternalContentFrames(shown).length * 2);
  });

  it.each([INCOGNITO_KEY, undefined])("logs only the size when the session is %s", (sessionKey) => {
    const shown = presentToolError({ ...source, sessionKey, text: long });

    expect(shown).toMatch(/^FIRST[\s\S]*LAST\n\[Shortened from \d+ characters\.\]$/u);
    expect(logError).toHaveBeenCalledExactlyOnceWith(
      `[tools] read failed (call call-7): ${long.length} character error, text not logged`,
    );
  });
});

describe("presentToolErrorResult", () => {
  it("keeps a structured error within the limit with its code and full details", () => {
    const error = {
      code: "E_UPSTREAM",
      name: "\\".repeat(100),
      status: 502,
      type: "\\".repeat(100),
      message: `FIRST ${"\n".repeat(60_000)} LAST`,
    };
    const payload = { status: "error", error };
    const raw = attachInternalToolResultContentSource(jsonResult(payload), "network");
    const result = presentToolErrorResult(raw, source);
    const shown = JSON.parse(textOf(result));

    expect(textOf(raw)).toBe(JSON.stringify(payload));
    expect(getInternalToolResultContentSource(result)).toBe("network");
    expect(shown.error).not.toHaveProperty("name");
    expect(JSON.stringify(shown.error).length).toBeLessThanOrEqual(2_000);
    expect(shown.error).toMatchObject({ code: error.code, status: 502 });
    expect(shown.error.message).toMatch(/^FIRST[\s\S]* LAST\n\[Shortened/u);
    expect(result.details).toBe(payload);
    expect(logError).toHaveBeenCalledExactlyOnceWith(
      `[tools] read failed (call call-7): ${JSON.stringify(error)}`,
    );
  });

  it("shortens text nested inside a structured error", () => {
    const error = { code: "E_NESTED", message: "search is down", details: { trace: long } };
    const shown = JSON.parse(
      textOf(presentToolErrorResult(jsonResult({ status: "error", error }), source)),
    );

    expect(shown.error).toEqual({
      code: "E_NESTED",
      message: `search is down\n[Shortened from ${JSON.stringify(error).length} characters. Full error is in the OpenClaw log: "[tools] read failed (call call-7)".]`,
    });
  });

  it.each([
    { label: "a long message beside a short code", error: "E_TIMEOUT" },
    { label: "a long error and a long message", error: long },
  ])("shortens $label and logs once", ({ error }) => {
    const text = textOf(
      presentToolErrorResult(jsonResult({ status: "error", error, message: long }), source),
    );

    expect(text.length).toBeLessThanOrEqual(2_200);
    expect(JSON.parse(text)).toMatchObject({ status: "error" });
    expect(text).toContain(error === long ? "FIRST" : '"error":"E_TIMEOUT"');
    expect(logError).toHaveBeenCalledOnce();
  });

  it("shortens a list of errors", () => {
    const error = Array.from({ length: 500 }, (_, index) => ({ path: `field_${index}` }));
    const shown = JSON.parse(
      textOf(presentToolErrorResult(jsonResult({ status: "error", error }), source)),
    );

    expect(JSON.stringify(shown.error).length).toBeLessThanOrEqual(2_000);
    expect(shown.error.message).toMatch(
      /^\[\{"path":"field_0"\}[\s\S]*field_499"\}\]\n\[Shortened/u,
    );
  });

  it("shortens the error of a tool called through Tool Search", () => {
    const called = projectMcpCallToolResult({
      content: [{ type: "text", text: long }],
      isError: true,
    });
    const result = { content: called.content, details: { result: called, status: "failed" } };

    expect(textOf(presentToolErrorResult(result, source)).length).toBeLessThanOrEqual(2_000);
  });

  it.each<[string, AgentToolResult<unknown>]>([
    ["a short error", jsonResult({ status: "error", error: "short" })],
    ["other fields of an error", jsonResult({ status: "error", error: "short", output: long })],
    ["a successful payload", jsonResult({ status: "ok", error: { message: long } })],
    ["failed command output", textResult(long, { status: "failed", exitCode: 1 })],
  ])("leaves %s unchanged", (_label, result) => {
    expect(presentToolErrorResult(result, source)).toBe(result);
    expect(logError).not.toHaveBeenCalled();
  });
});

describe("embedded session delivery", () => {
  const deliver = async (toolName: string, sessionKey: string) => {
    const manager = guardSessionManager(SessionManager.inMemory(), {
      contextWindowTokens: 1_000_000,
      sessionKey,
    });
    const message = {
      role: "toolResult" as const,
      toolCallId: "call-7",
      toolName,
      content: [{ type: "text" as const, text: long }],
      details: {},
      isError: true,
      timestamp: 1,
    };
    const live = await boundSessionToolResult(manager, message);
    return { live: textOf(live), stored: textOf(await boundSessionToolResult(manager, live)) };
  };

  it("shortens a thrown error once and logs it in full", async () => {
    const { live, stored } = await deliver("read", SESSION_KEY);

    expect(live.length).toBeLessThanOrEqual(2_000);
    expect(live).toContain(
      'Full error is in the OpenClaw log: "[tools] read failed (call call-7)".',
    );
    expect(stored).toBe(live);
    expect(logError).toHaveBeenCalledExactlyOnceWith(`[tools] read failed (call call-7): ${long}`);
  });

  it("does not log Incognito error text", async () => {
    await deliver("read", INCOGNITO_KEY);
    expect(JSON.stringify(logError.mock.calls)).not.toContain("detail detail");
  });

  it("leaves thrown command output alone", async () => {
    expect((await deliver("exec", SESSION_KEY)).live).toBe(long);
  });
});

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
import {
  boundSessionToolResult,
  setSessionToolResultSpill,
} from "./sessions/session-tool-result-preparation.js";
import { presentToolError, presentToolErrorResult } from "./tool-error-text.js";
import { jsonResult, textResult } from "./tools/tool-results.js";

const { logError, save } = vi.hoisted(() => ({ logError: vi.fn(), save: vi.fn() }));
vi.mock("../logger.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../logger.js")>()),
  logError,
}));
vi.mock("./sessions/tools/private-temp-file.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./sessions/tools/private-temp-file.js")>()),
  writePrivateTempFile: save,
}));

beforeEach(() => {
  logError.mockReset();
  save.mockReset().mockResolvedValue("/saved/error.log");
});

const long = `FIRST ${"detail ".repeat(8_000)}LAST`;
const spill = { owner: { agentId: "main", sessionId: "session" } };
const source = { toolName: "read", toolCallId: "call-7", spill };
const logLine = (chars: number) =>
  `[tools] read failed (call call-7): ${chars} character error shortened, saved to /saved/error.log`;

function textOf(result: { content: unknown[] }): string {
  return (result.content as Array<{ text?: string }>).map((block) => block.text ?? "").join("");
}

const present = async (payload: unknown) =>
  textOf(await presentToolErrorResult(jsonResult(payload), source));

describe("presentToolError", () => {
  it("returns text at the limit unchanged without saving it", async () => {
    const text = `Traceback (most recent call last):\n  frame\n${"x".repeat(1_900)}`;
    expect(await presentToolError({ ...source, text })).toBe(text);
    expect(save).not.toHaveBeenCalled();
    expect(logError).not.toHaveBeenCalled();
  });

  it("shows the reason, saves the full error and keeps its text out of the log", async () => {
    const reason = "PermissionError: [Errno 1] hardlinked file is not allowed: 'note.txt'";
    const text = `Sandbox read failed (1): Traceback (most recent call last):\n  File "<string>", line 1, in <module>\n    exec("${"import os; ".repeat(5_000)}")\n${reason}`;
    const error = Object.assign(new Error(text), { name: "SandboxError", code: "EPERM_LINK" });
    const full = `SandboxError EPERM_LINK: ${text}`;

    expect(await presentToolError({ ...source, text, error })).toBe(
      `SandboxError EPERM_LINK: Sandbox read failed (1):\n${reason}\n[Shortened from ${full.length} characters. Full output: /saved/error.log]`,
    );
    expect(save).toHaveBeenCalledExactlyOnceWith("openclaw-tool-result", full, spill);
    expect(logError).toHaveBeenCalledExactlyOnceWith(logLine(full.length));
  });

  it.each([
    { label: "disabled", options: { spill: false as const }, saves: 0 },
    { label: "without an owner", options: { spill: {} }, saves: 0 },
    {
      label: "Incognito",
      options: { sessionKey: "agent:main:dashboard:incognito-test" },
      saves: 0,
    },
    { label: "failing", options: {}, saves: 1 },
  ])("does not claim a file when saving is $label", async ({ options, saves }) => {
    save.mockRejectedValue(new Error("disk full"));

    expect(await presentToolError({ ...source, ...options, text: long })).toMatch(
      /^FIRST[\s\S]*LAST\n\[Shortened from \d+ characters\.\]$/u,
    );
    expect(save).toHaveBeenCalledTimes(saves);
  });

  it("reuses the file the general limit already saved", async () => {
    const bounded = { details: { spill: { path: "/saved/first.log" } } };

    expect(await presentToolError({ ...source, bounded, text: long })).toContain(
      "Full output: /saved/first.log]",
    );
    expect(save).not.toHaveBeenCalled();
  });

  it("drops JavaScript stack frames and keeps the messages", async () => {
    const frames = "\n    at run (/app/tool.js:10:5)\n    at async <anonymous>".repeat(500);
    const text = `Upload failed: 503${frames}\nCaused by: quota used up\n  at least 3 parts were lost${frames}`;
    expect(await presentToolError({ ...source, spill: false, text })).toBe(
      `Upload failed: 503\nCaused by: quota used up\n  at least 3 parts were lost\n[Shortened from ${text.length} characters.]`,
    );
  });

  it("keeps each message of a chained Python traceback", async () => {
    const trace = `Traceback (most recent call last):\n${'  File "a.py", line 1, in f\n    call()\n'.repeat(100)}`;
    const text = `${trace}KeyError: 'a'\n\nDuring handling of the above exception, another exception occurred:\n\n${trace}ValueError: bad input`;
    expect(await presentToolError({ ...source, text })).toMatch(
      /^KeyError: 'a'\n\nDuring handling[^\n]*\n\nValueError: bad input\n\[Shortened/u,
    );
  });

  it.each(["\n", '"', "\u001b"])("counts JSON escaping of %j toward the limit", async (char) => {
    const shown = await presentToolError({ ...source, text: `FIRST ${char.repeat(1_900)} LAST` });

    expect(JSON.stringify(shown).length).toBeLessThanOrEqual(2_002);
    expect(shown).toMatch(/^FIRST[\s\S]* LAST\n\[Shortened/u);
  });

  it.each([1, 3])("keeps %s untrusted-content wrappers closed when cutting", async (count) => {
    const frame = () => wrapExternalContent(`BODY ${"y".repeat(20_000)}`, { source: "api" });
    const text = `BEFORE ${"b".repeat(9_000)}${Array.from({ length: count }, frame).join("\n")}AFTER`;
    const shown = await presentToolError({ ...source, text });
    const markers = [...shown.matchAll(/<<<(END_)?EXTERNAL_UNTRUSTED_CONTENT/gu)];

    expect(shown.length).toBeLessThanOrEqual(2_000);
    expect(findExternalContentFrames(shown).length).toBeGreaterThan(0);
    expect(markers).toHaveLength(findExternalContentFrames(shown).length * 2);
  });
});

describe("presentToolErrorResult", () => {
  it("keeps a structured error within the limit with its code and full details", async () => {
    const error = {
      code: "E_UPSTREAM",
      name: "\\".repeat(100),
      status: 502,
      message: `FIRST ${"\n".repeat(60_000)} LAST`,
    };
    const payload = { status: "error", error };
    const raw = attachInternalToolResultContentSource(jsonResult(payload), "network");
    const result = await presentToolErrorResult(raw, source);
    const shown = JSON.parse(textOf(result));

    expect(textOf(raw)).toBe(JSON.stringify(payload));
    expect(getInternalToolResultContentSource(result)).toBe("network");
    expect(JSON.stringify(shown.error).length).toBeLessThanOrEqual(2_000);
    expect(shown.error).toMatchObject({ code: error.code, status: 502 });
    expect(shown.error).not.toHaveProperty("name");
    expect(shown.error.message).toMatch(/^FIRST[\s\S]* LAST\n\[Shortened/u);
    expect(result.details).toEqual({
      ...payload,
      spill: { path: "/saved/error.log", chars: textOf(raw).length },
    });
  });

  it("shortens text nested inside a structured error", async () => {
    const error = { code: "E_NESTED", message: "search is down", details: { trace: long } };

    expect(JSON.parse(await present({ status: "error", error })).error).toEqual({
      code: "E_NESTED",
      message: `search is down\n[Shortened from ${JSON.stringify(error).length} characters. Full output: /saved/error.log]`,
    });
  });

  it("shortens a list of errors", async () => {
    const error = Array.from({ length: 500 }, (_, index) => ({ path: `field_${index}` }));
    const shown = JSON.parse(await present({ status: "error", error }));

    expect(JSON.stringify(shown.error).length).toBeLessThanOrEqual(2_000);
    expect(shown.error.message).toMatch(
      /^\[\{"path":"field_0"\}[\s\S]*field_499"\}\]\n\[Shortened/u,
    );
  });

  it.each([
    { label: "a long message beside a short code", error: "E_TIMEOUT", message: long },
    { label: "two long fields", error: { code: "E_TIMEOUT", detail: long }, message: long },
    {
      label: "two fields that only fit alone",
      error: "E_TIMEOUT".repeat(120),
      message: "m".repeat(1_100),
    },
  ])("budgets $label together", async ({ error, message }) => {
    const shown = JSON.parse(await present({ status: "error", error, message }));
    const size = JSON.stringify(shown.error).length + JSON.stringify(shown.message).length;

    expect(size).toBeLessThanOrEqual(2_000);
    expect(typeof shown.error === "string" ? shown.error : shown.error.code).toMatch(/^E_TIMEOUT/u);
    expect(shown.message).toContain("Full output: /saved/error.log");
    expect(save).toHaveBeenCalledOnce();
  });

  it("shortens a failed payload that has no error status", async () => {
    const shown = JSON.parse(await present({ ok: false, error: { message: long } }));

    expect(shown.ok).toBe(false);
    expect(JSON.stringify(shown.error).length).toBeLessThanOrEqual(2_000);
  });

  it("shortens MCP error text that is itself JSON", async () => {
    const result = projectMcpCallToolResult(
      { content: [{ type: "text", text: JSON.stringify({ stderr: long }) }], isError: true },
      { mcpServer: "docs" },
    );

    expect(textOf(await presentToolErrorResult(result, source)).length).toBeLessThanOrEqual(2_000);
  });

  it("shortens the error of a tool called through Tool Search", async () => {
    const called = projectMcpCallToolResult({
      content: [{ type: "text", text: long }],
      isError: true,
    });
    const result = { content: called.content, details: { result: called, status: "failed" } };

    expect(textOf(await presentToolErrorResult(result, source)).length).toBeLessThanOrEqual(2_000);
  });

  it.each<[string, AgentToolResult<unknown>]>([
    ["a short error", jsonResult({ status: "error", error: "short" })],
    ["other fields of an error", jsonResult({ status: "error", error: "short", output: long })],
    ["a successful payload", jsonResult({ status: "ok", output: { message: long } })],
    ["a refusal", jsonResult({ status: "blocked", error: long })],
    ["failed command output", textResult(long, { status: "failed", exitCode: 1 })],
  ])("leaves %s unchanged", async (_label, result) => {
    expect(await presentToolErrorResult(result, source)).toBe(result);
    expect(save).not.toHaveBeenCalled();
    expect(logError).not.toHaveBeenCalled();
  });
});

describe("embedded session delivery", () => {
  const deliver = async (toolName: string, sessionKey?: string, text = long) => {
    const manager = guardSessionManager(SessionManager.inMemory(), {
      contextWindowTokens: 1_000_000,
      sessionKey,
    });
    setSessionToolResultSpill(manager, spill);
    const live = await boundSessionToolResult(manager, {
      role: "toolResult" as const,
      toolCallId: "call-7",
      toolName,
      content: [{ type: "text" as const, text }],
      details: {},
      isError: true,
      timestamp: 1,
    });
    return { live: textOf(live), stored: textOf(await boundSessionToolResult(manager, live)) };
  };

  it("shortens a thrown error once", async () => {
    const { live, stored } = await deliver("read");

    expect(live.length).toBeLessThanOrEqual(2_000);
    expect(live).toContain("Full output: /saved/error.log");
    expect(stored).toBe(live);
    expect(logError).toHaveBeenCalledExactlyOnceWith(logLine(long.length));
  });

  it.each([long, long.repeat(4)])("never saves an Incognito error", async (text) => {
    const { live } = await deliver("read", "agent:main:dashboard:incognito-test", text);

    expect(live).toMatch(/LAST\n\[Shortened from \d+ characters\.\]$/u);
    expect(save).not.toHaveBeenCalled();
    expect(JSON.stringify(logError.mock.calls)).not.toContain("detail");
  });

  it("leaves thrown command output alone", async () => {
    expect((await deliver("exec")).live).toBe(long);
  });
});

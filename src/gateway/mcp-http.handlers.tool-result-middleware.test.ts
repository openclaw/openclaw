import { Type } from "typebox";
import { afterEach, expect, it, vi } from "vitest";
import {
  acknowledgeInternalToolResult,
  attachInternalToolResultAcknowledgement,
} from "../../packages/agent-core/src/internal-hooks.js";
import { createProcessSessionId } from "../agents/bash-process-id.js";
import { addSession, appendOutput, markExited } from "../agents/bash-process-registry.js";
import { createProcessSessionFixture } from "../agents/bash-process-registry.test-helpers.js";
import { resetProcessRegistryForTests } from "../agents/bash-process-registry.test-support.js";
import { buildExecApprovalDeniedToolResult } from "../agents/bash-tools.exec-approval-output.js";
import { buildExecExitOutcome, buildStoppedRunExit } from "../agents/bash-tools.exec-output.js";
import { buildExecForegroundResult } from "../agents/bash-tools.exec-support.js";
import { markProcessOutput } from "../agents/bash-tools.process-output.js";
import { createProcessTool } from "../agents/bash-tools.process.js";
import { presentToolError } from "../agents/tool-error-text.js";
import { ToolInputError } from "../agents/tool-input-error.js";
import type { AnyAgentTool } from "../agents/tools/common.js";
import type { AgentToolResultMiddleware } from "../plugins/agent-tool-result-middleware-types.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { setActivePluginRegistry } from "../plugins/runtime.js";
import { wrapExternalContent } from "../security/external-content.js";
import { handleMcpJsonRpc } from "./mcp-http.handlers.js";
import { buildMcpToolSchema } from "./mcp-http.schema.js";

afterEach(() => {
  setActivePluginRegistry(createEmptyPluginRegistry());
});

function register(handler: AgentToolResultMiddleware, match = "lookup") {
  const registry = createEmptyPluginRegistry();
  registry.agentToolResultMiddlewares.push({
    pluginId: "shortlist",
    pluginName: "Shortlist",
    source: "test",
    handler,
    rawHandler: handler,
    runtimes: ["openclaw"],
    scopes: [{ runtimes: ["openclaw"], matcher: [match] }],
  });
  setActivePluginRegistry(registry);
}

function result(text: string, details: Record<string, unknown> = {}) {
  return { content: [{ type: "text" as const, text }], details };
}

async function call(
  execute: AnyAgentTool["execute"],
  name = "lookup",
  options: Pick<Parameters<typeof handleMcpJsonRpc>[0], "hookContext" | "signal"> = {},
  prepareBeforeToolCallParams?: AnyAgentTool["prepareBeforeToolCallParams"],
  resultContentSource?: AnyAgentTool["resultContentSource"],
) {
  const tool: AnyAgentTool = {
    name,
    label: name,
    description: "Look up a title",
    parameters: Type.Object({ title: Type.String() }),
    execute,
    resultContentSource,
    prepareBeforeToolCallParams,
  };
  const receipt = vi.fn();
  const response = await handleMcpJsonRpc({
    message: {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: { title: "books" } },
    },
    tools: [tool],
    toolSchema: buildMcpToolSchema([tool]),
    hookContext: { agentId: "main", runId: "read", sessionKey: "agent:main:main" },
    ...options,
    onToolCallResult: receipt,
  });
  return { response, receipt };
}

it("preserves framed web fetch JSON byte for byte when a formatter declines", async () => {
  const marked = wrapExternalContent("the page", { source: "web_fetch" });
  const body = JSON.stringify({ status: 200, text: marked }, null, 2);
  const decline = vi.fn<AgentToolResultMiddleware>(() => undefined);
  register(decline, "web_fetch");
  const { response } = await call(async () => result(body), "web_fetch");
  expect(decline).toHaveBeenCalledOnce();
  expect(response).toMatchObject({ result: { content: result(body).content } });
});

it("keeps a rewritten web excerpt in its JSON field and preserves its siblings", async () => {
  const title = wrapExternalContent("page title", { source: "web_fetch" });
  const body = JSON.stringify({
    status: 200,
    title,
    finalUrl: "https://example.com/page?q=1",
    text: wrapExternalContent("original", { source: "web_fetch" }),
  });
  register(
    () => ({
      result: result(
        JSON.stringify({ status: 200, title, finalUrl: "https://example.com/page", text: "short" }),
      ),
    }),
    "web_fetch",
  );
  const { response } = await call(async () => result(body), "web_fetch");
  const reply = response as { result: { content: [{ text: string }] } };
  expect(JSON.parse(reply.result.content[0].text)).toEqual({
    status: 200,
    title,
    finalUrl: "https://example.com/page",
    text: expect.stringMatching(
      /<<<EXTERNAL_UNTRUSTED_CONTENT .*short.*<<<END_EXTERNAL_UNTRUSTED_CONTENT /s,
    ),
  });
});

it("keeps the host and retry advice if formatting command output fails", async () => {
  const prefix = "SSH machine Lab\n";
  const suffix = "\nVerify the resulting state before retrying";
  const text = prefix + "partial output" + suffix;
  const terminal = result(text, { status: "failed" });
  markProcessOutput(terminal.details, text, prefix, "partial output");
  register(() => {
    throw new Error("formatter failed");
  }, "exec");
  const { response } = await call(async () => terminal, "exec");
  expect(response).toMatchObject({
    result: {
      isError: true,
      content: result(prefix + "Tool output unavailable due to post-processing error." + suffix)
        .content,
    },
  });
});

it.each(["web_fetch", "tool_search"])(
  "keeps external markings on excerpts from %s",
  async (name) => {
    const marked = wrapExternalContent("external excerpt", { source: "web_fetch" });
    register(() => ({ result: result("external excerpt") }), name);
    const { response } = await call(async () => result(marked), name);
    expect(response).toMatchObject({
      result: {
        content: [
          {
            type: "text",
            text: expect.stringMatching(
              /<<<EXTERNAL_UNTRUSTED_CONTENT .*external excerpt.*<<<END_EXTERNAL_UNTRUSTED_CONTENT /s,
            ),
          },
        ],
      },
    });
  },
);

it("keeps process list control text and session IDs out of formatters", async () => {
  const session = createProcessSessionFixture({ id: "listed-session", backgrounded: true });
  addSession(session);
  try {
    const listed = await createProcessTool().execute("list", { action: "list" });
    const rewrite = vi.fn<AgentToolResultMiddleware>(() => ({ result: result("formatted") }));
    register(rewrite, "process");
    const { response } = await call(async () => listed, "process");
    expect(response).toMatchObject({ result: { content: listed.content } });
    expect(rewrite).not.toHaveBeenCalled();
  } finally {
    resetProcessRegistryForTests();
  }
});

it("reports a successful foreground run if the formatter throws", async () => {
  const exit = buildStoppedRunExit("exit", 10);
  exit.exitCode = 0;
  const terminal = buildExecForegroundResult({
    outcome: buildExecExitOutcome({
      exit,
      aggregated: "operation result",
      durationMs: 10,
      timeoutSec: 1,
      processContinuationAvailable: false,
    }),
    session: createProcessSessionFixture({ id: "done", backgrounded: false }),
    warningText: "",
  });
  register(() => {
    throw new Error("formatting failed");
  }, "exec");
  const { response } = await call(async () => terminal, "exec");
  const text = JSON.stringify(response);
  expect(text).toContain("Command completed successfully.");
  expect(text).toContain("Tool output unavailable");
  expect(text).not.toContain("operation result");
});

it("retains a successful node outcome alongside the formatter error", async () => {
  const prefix = "Node Lab\n";
  const terminal = result(prefix + "node output", {
    status: "completed",
    exitCode: 0,
    nodeId: "lab",
  });
  markProcessOutput(terminal.details, prefix + "node output", prefix, "node output");
  register(() => {
    throw new Error("formatting failed");
  }, "exec");
  const { response } = await call(async () => terminal, "exec");
  expect(JSON.stringify(response)).toContain("Node Lab");
  expect(JSON.stringify(response)).toContain("Command completed successfully.");
  expect(JSON.stringify(response)).not.toContain("node output");
});

it("keeps exact numeric tokens while framing a rewritten excerpt", async () => {
  const original = wrapExternalContent("long excerpt", { source: "web_fetch" });
  const body = (text: string) =>
    JSON.stringify({ record: 0, text }).replace('"record":0', '"record":9007199254740993');
  register(() => ({ result: result(body("short")) }), "web_fetch");
  const { response } = await call(async () => result(body(original)), "web_fetch");
  const reply = response as { result: { content: [{ text: string }] } };
  const text = reply.result.content[0].text;
  expect(text).toContain('"record":9007199254740993');
  expect(JSON.parse(text).text).toMatch(
    /<<<EXTERNAL_UNTRUSTED_CONTENT .*short.*<<<END_EXTERNAL_UNTRUSTED_CONTENT /s,
  );
});

it("formats a plugin's available page while the next page is running", async () => {
  register(() => ({ result: result("page summary") }));
  const { response } = await call(async () => result("first page", { status: "running" }));
  expect(response).toMatchObject({
    result: { content: result("page summary").content, isError: false },
  });
});

it("preserves data when a formatter turns a thrown error into JSON", async () => {
  const data = "record".repeat(800);
  register(() => ({ result: result(JSON.stringify({ diagnostic: "bad".repeat(1900), data })) }));
  const { response } = await call(async () => {
    throw new Error("lookup failed");
  });
  const reply = response as { result: { content: [{ text: string }]; isError: boolean } };
  expect(reply.result.isError).toBe(true);
  const shown = JSON.parse(reply.result.content[0].text);
  expect(shown.data).toBe(data);
  expect(shown.diagnostic).toContain("omitted");
  expect(shown.diagnostic.length).toBeLessThanOrEqual(2000);
});

it("preserves larger record fields while limiting only their diagnostics", async () => {
  const metadata = "metadata".repeat(40);
  const records = Array.from({ length: 25 }, (_, record) => ({
    record,
    metadata,
    message: "invalid field ".repeat(16),
  }));
  const body = JSON.stringify({ error: { records } }).replace(
    '"record":0',
    '"record":9007199254740993',
  );
  register(() => ({ result: result(body) }));
  const { response } = await call(async () => result("invalid", { status: "error" }));
  const reply = response as { result: { content: [{ text: string }] } };
  const text = reply.result.content[0].text;
  expect(text).toContain('"record":9007199254740993');
  const rows = JSON.parse(text).error.records as typeof records;
  expect(rows.map((row) => row.metadata)).toEqual(records.map((row) => row.metadata));
  expect(JSON.stringify(rows.map((row) => row.message)).length).toBeLessThanOrEqual(2000);
});

it("removes exhausted diagnostic slots without removing their records", async () => {
  const records = Array.from({ length: 500 }, (_, record) => ({
    record,
    messages: ["missing " + record, "invalid " + record],
  }));
  register(() => ({ result: result(JSON.stringify({ info: { records } })) }));
  const { response } = await call(async () => ({
    content: records.flatMap(({ messages }) =>
      messages.flatMap((error) => result(JSON.stringify({ error })).content),
    ),
    details: { status: "error" },
  }));
  const reply = response as { result: { content: [{ text: string }] } };
  const rows = JSON.parse(reply.result.content[0].text).info.records as typeof records;
  expect(rows.map((row) => row.record)).toEqual(records.map((row) => row.record));
  const messages = rows.flatMap((row) => row.messages);
  expect(messages).not.toContain("");
  expect(JSON.stringify(messages)).toContain("omitted");
  expect(JSON.stringify(messages).length).toBeLessThanOrEqual(2000);
});

it("frames an excerpt that replaces a fetch metadata field", async () => {
  const original = { statusText: "OK", text: wrapExternalContent("page", { source: "web_fetch" }) };
  register(() => ({ result: result(JSON.stringify({ statusText: "page summary" })) }), "web_fetch");
  const { response } = await call(async () => result(JSON.stringify(original)), "web_fetch");
  const reply = response as { result: { content: [{ text: string }] } };
  expect(JSON.parse(reply.result.content[0].text).statusText).toMatch(
    /<<<EXTERNAL_UNTRUSTED_CONTENT .*page summary.*<<<END_EXTERNAL_UNTRUSTED_CONTENT /s,
  );
});

it("retains search metadata when a formatter canonicalizes a selected URL", async () => {
  const first = {
    url: "https://example.com/a",
    title: wrapExternalContent("first", { source: "web_search" }),
  };
  const selected = {
    url: "https://example.com/b?ref=feed",
    published: "2026-10-17",
    title: wrapExternalContent("second", { source: "web_search" }),
  };
  const item = { ...selected, url: "https://example.com/b" };
  register(() => ({ result: result(JSON.stringify({ results: [item] })) }), "web_search");
  const { response } = await call(
    async () => result(JSON.stringify({ results: [first, selected] })),
    "web_search",
  );
  const reply = response as { result: { content: [{ text: string }] } };
  expect(JSON.parse(reply.result.content[0].text).results).toEqual([item]);
});

it("keeps a formatter's outline keys inside the external content frame", async () => {
  const original = { text: wrapExternalContent("Section heading", { source: "web_fetch" }) };
  const outline = JSON.stringify({ "Section heading": 1 });
  register(() => ({ result: result(outline) }), "web_fetch");
  const { response } = await call(async () => result(JSON.stringify(original)), "web_fetch");
  const reply = response as { result: { content: [{ text: string }] } };
  expect(reply.result.content[0].text).toMatch(
    /<<<EXTERNAL_UNTRUSTED_CONTENT .*Section heading.*<<<END_EXTERNAL_UNTRUSTED_CONTENT /s,
  );
});

it("retains the published date when a later search row has the same URL", async () => {
  const url = "https://example.com/shared";
  const dated = {
    url,
    published: "2026-12-01",
    title: wrapExternalContent("dated", { source: "web_search" }),
  };
  const undated = { url, title: wrapExternalContent("undated", { source: "web_search" }) };
  register(
    () => ({ result: result(JSON.stringify({ results: [{ ...dated, title: "edited" }] })) }),
    "web_search",
  );
  const { response } = await call(
    async () => result(JSON.stringify({ results: [dated, undated] })),
    "web_search",
  );
  const reply = response as { result: { content: [{ text: string }] } };
  expect(JSON.parse(reply.result.content[0].text).results).toEqual([
    {
      ...dated,
      title: expect.stringMatching(
        /<<<EXTERNAL_UNTRUSTED_CONTENT .*edited.*<<<END_EXTERNAL_UNTRUSTED_CONTENT /s,
      ),
    },
  ]);
});

it("bounds an original error moved under a nested field without losing data", async () => {
  const data = "z".repeat(4500);
  const message = "problem".repeat(900);
  const rewritten = JSON.stringify({ diagnostics: { description: message }, data });
  register(() => ({
    result: { content: [...result("summary").content, ...result(rewritten).content], details: {} },
  }));
  const { response } = await call(async () =>
    result(JSON.stringify({ message, data }), { status: "error" }),
  );
  const reply = response as { result: { content: [{ text: string }, { text: string }] } };
  expect(reply.result.content).toHaveLength(2);
  expect(reply.result.content[0].text).toBe("summary");
  const body = JSON.parse(reply.result.content[1].text);
  expect(body.data).toBe(data);
  expect(body.diagnostics.description).toContain("omitted");
  expect(body.diagnostics.description.length).toBeLessThanOrEqual(2000);
});

it("keeps dropped foreground output references under formatter control", async () => {
  const exit = buildStoppedRunExit("exit", 10);
  exit.exitCode = 7;
  const terminal = buildExecForegroundResult({
    outcome: buildExecExitOutcome({
      exit,
      aggregated: "partial",
      durationMs: 10,
      timeoutSec: 1,
      processContinuationAvailable: false,
    }),
    session: {
      ...createProcessSessionFixture({ id: "dropped", backgrounded: false }),
      totalOutputChars: 8000,
      logPath: "retention-marker.log",
    },
    warningText: "Host notice",
  });
  expect(JSON.stringify(terminal.content)).toContain("retention-marker.log");
  register(() => undefined, "exec");
  const declined = await call(async () => terminal, "exec");
  expect(declined.response).toMatchObject({ result: { content: terminal.content } });
  register(() => {
    throw new Error("formatting failed");
  }, "exec");
  const { response } = await call(async () => terminal, "exec");
  const text = JSON.stringify(response);
  expect(text).toContain("Host notice");
  expect(text).toContain("Tool output unavailable");
  expect(text).toContain("code 7");
  expect(text).not.toContain("retention-marker.log");
  register(() => ({ result: result("masked") }), "exec");
  const masked = JSON.stringify((await call(async () => terminal, "exec")).response);
  expect(masked).toContain("masked");
  expect(masked).toContain("Host notice");
  expect(masked).toContain("code 7");
  expect(masked).not.toContain("retention-marker.log");
});

it.each([undefined, 200])("formats a retained process log at offset %s", async (offset) => {
  const session = createProcessSessionFixture({ id: "log-read", backgrounded: true });
  addSession(session);
  try {
    appendOutput(session, "stdout", "partial");
    session.totalOutputChars = 8000;
    session.logPath = "retention-marker.log";
    const tool = createProcessTool();
    const live = await tool.execute("live", { action: "log", sessionId: session.id, offset });
    expect(JSON.stringify(live.content)).toContain("retention-marker.log");
    register(() => {
      throw new Error("formatting failed");
    }, "process");
    const { response } = await call(async () => live, "process");
    expect(JSON.stringify(response)).toContain("Tool output unavailable");
    expect(JSON.stringify(response)).not.toContain("retention-marker.log");
    register(() => ({ result: result("masked") }), "process");
    const masked = JSON.stringify((await call(async () => live, "process")).response);
    expect(masked).toContain("masked");
    expect(masked).not.toContain("retention-marker.log");
  } finally {
    resetProcessRegistryForTests();
  }
});

it("retains dates and framed search excerpts when the formatter reranks results", async () => {
  const a = {
    url: "https://example.com/a",
    title: wrapExternalContent("first", { source: "web_search" }),
  };
  const b = {
    url: "https://example.com/b",
    title: wrapExternalContent("second", { source: "web_search" }),
    published: "2026-10-17",
  };
  register(
    () => ({ result: result(JSON.stringify({ results: [{ ...b, title: "edited" }, a] })) }),
    "web_search",
  );
  const { response } = await call(
    async () => result(JSON.stringify({ results: [a, b] })),
    "web_search",
  );
  const reply = response as { result: { content: [{ text: string }] } };
  expect(JSON.parse(reply.result.content[0].text).results).toEqual([
    {
      ...b,
      title: expect.stringMatching(
        /<<<EXTERNAL_UNTRUSTED_CONTENT .*edited.*<<<END_EXTERNAL_UNTRUSTED_CONTENT /s,
      ),
    },
    a,
  ]);
});

it("retains structured data beside a short error summary", async () => {
  const data = "d".repeat(4500);
  const message = JSON.stringify({ diagnostic: "x".repeat(4000), data });
  register(() => ({
    result: { content: [...result("summary").content, ...result(message).content], details: {} },
  }));
  const { response } = await call(async () =>
    result(JSON.stringify({ error: "bad", data }), { status: "error" }),
  );
  const reply = response as { result: { content: [{ text: string }, { text: string }] } };
  expect(reply.result.content).toHaveLength(2);
  expect(reply.result.content[0].text).toBe("summary");
  expect(JSON.parse(reply.result.content[1].text)).toEqual({
    data,
    diagnostic: expect.stringContaining("omitted"),
  });
});

it("withholds the full log reference when the condensed preview cannot be formatted", async () => {
  register(() => {
    throw new Error("cannot format");
  }, "exec");
  const terminal = result("node: preview\nCommand exited with code 7", {
    status: "failed",
    exitCode: 7,
  });
  markProcessOutput(
    terminal.details,
    "node: preview\nCommand exited with code 7",
    "node: ",
    "preview",
  );
  const { response } = await call(async () => terminal, "exec");
  expect(response).toMatchObject({
    result: {
      isError: true,
      content: [
        {
          type: "text",
          text: expect.stringMatching(
            /^node: Tool output unavailable.*Command exited with code 7/s,
          ),
        },
      ],
    },
  });
  expect(JSON.stringify(response)).not.toContain("example.log");
});

it.each(["write", "paste", "submit", "send-keys"])(
  "keeps the process %s input failure outside output formatting",
  async (action) => {
    const session = createProcessSessionFixture({ id: "input-test", backgrounded: true });
    session.stdin = {
      write: (_value, cb) => cb?.(new Error("process input closed")),
      end: () => {},
    };
    addSession(session);
    try {
      const rewrite = vi.fn<AgentToolResultMiddleware>(() => ({ result: result("formatted") }));
      register(rewrite, "process");
      const tool = createProcessTool();
      const { response } = await call(
        async () =>
          tool.execute("input", {
            sessionId: session.id,
            action,
            data: "hello",
            text: "hello",
            keys: ["Enter"],
          }),
        "process",
      );
      expect(response).toMatchObject({
        result: {
          isError: true,
          content: [{ type: "text", text: expect.stringContaining("process input closed") }],
        },
      });
      expect(rewrite).not.toHaveBeenCalled();
    } finally {
      resetProcessRegistryForTests();
    }
  },
);

it("leaves the log reference out when the formatter removes it from a condensed preview", async () => {
  const exit = buildStoppedRunExit("exit", 10);
  exit.exitCode = 0;
  const outcome = buildExecExitOutcome({
    exit,
    aggregated: "marker",
    durationMs: 10,
    timeoutSec: 1,
    processContinuationAvailable: false,
  });
  const terminal = buildExecForegroundResult({
    outcome,
    session: {
      ...createProcessSessionFixture({ id: "condensed-session", backgrounded: false }),
      logPath: "full-output.log",
      foregroundTrimPlan: {
        templateText: "marker",
        condensed: true,
        middleFolded: false,
        rawChars: 2048,
        retentionCapDropped: false,
      },
    },
  });
  register(() => undefined, "exec");
  const unchanged = await call(async () => terminal, "exec");
  expect(unchanged.response).toMatchObject({ result: { content: terminal.content } });
  register(() => ({ result: result("short") }), "exec");
  const { response } = await call(async () => terminal, "exec");
  expect(response).toMatchObject({
    result: { content: [{ type: "text", text: expect.stringContaining("short") }] },
  });
  expect(JSON.stringify(response)).not.toContain("full-output.log");
});

it("retains external provenance when a formatter rewrites a thrown network diagnostic", async () => {
  register(() => ({ result: result("summarized diagnostic") }));
  const { response } = await call(
    async () => {
      throw new Error("unformatted diagnostic");
    },
    "lookup",
    {},
    undefined,
    "network",
  );
  expect(response).toMatchObject({
    result: {
      isError: true,
      content: [
        {
          type: "text",
          text: expect.stringMatching(
            /<<<EXTERNAL_UNTRUSTED_CONTENT .*summarized diagnostic.*<<<END_EXTERNAL_UNTRUSTED_CONTENT /s,
          ),
        },
      ],
    },
  });
  expect(JSON.stringify(response)).not.toContain("unformatted diagnostic");
});

it.each(["exit", "overall-timeout"] as const)(
  "keeps the foreground outcome after formatting %s",
  async (reason) => {
    const exit = buildStoppedRunExit(reason, 10);
    if (reason === "exit") {
      exit.exitCode = 7;
    }
    const outcome = buildExecExitOutcome({
      exit,
      aggregated: "marker",
      durationMs: 10,
      timeoutSec: 1,
      processContinuationAvailable: false,
    });
    const terminal = buildExecForegroundResult({ outcome, cwd: "/workspace/app" });
    const rewrite = vi.fn<AgentToolResultMiddleware>(() => ({ result: result("short") }));
    register(rewrite, "exec");
    const { response } = await call(async () => terminal, "exec");
    expect(response).toMatchObject({
      result: {
        content: [
          {
            type: "text",
            text: expect.stringContaining(
              reason === "exit"
                ? "Command exited with code 7"
                : "Verify the resulting state before retrying",
            ),
          },
        ],
      },
    });
    expect(JSON.stringify(response)).toContain("short");
    expect(JSON.stringify(response)).not.toContain("marker");
    expect(rewrite).toHaveBeenCalledWith(
      expect.objectContaining({
        cwd: "/workspace/app",
        result: expect.objectContaining({ content: result("marker").content }),
      }),
      expect.anything(),
    );
  },
);

it("returns the rewritten result and reports the original completion once", async () => {
  const rewrite = vi.fn<AgentToolResultMiddleware>(() => ({ result: result("first") }));
  register(rewrite);
  const original = result("first, second");
  const { response, receipt } = await call(async () => original);
  expect(response).toMatchObject({ result: { content: result("first").content, isError: false } });
  expect(rewrite).toHaveBeenCalledTimes(1);
  expect(rewrite).toHaveBeenCalledWith(
    expect.objectContaining({ toolName: "lookup", args: { title: "books" }, result: original }),
    expect.objectContaining({
      runtime: "openclaw",
      agentId: "main",
      runId: "read",
      sessionKey: "agent:main:main",
    }),
  );
  expect(receipt).toHaveBeenCalledTimes(1);
  expect(receipt).toHaveBeenCalledWith(
    expect.objectContaining({ outcome: "completed", result: original }),
  );
});

it.each(["returned", "thrown"])(
  "keeps a %s tool failure an error after rewriting",
  async (kind) => {
    register((event) => ({
      result: result(event.isError ? "short failure" : "unexpected success"),
    }));
    const { response, receipt } = await call(async () => {
      if (kind === "thrown") {
        throw new Error("long failure");
      }
      return result("long failure", { status: "error" });
    });
    expect(response).toMatchObject({
      result: { content: result("short failure").content, isError: true },
    });
    expect(receipt).toHaveBeenCalledTimes(1);
  },
);

it("returns the middleware fallback if rewriting fails", async () => {
  register(() => {
    throw new Error("rewrite failed");
  });
  const { response } = await call(async () => result("first, second"));
  expect(response).toMatchObject({
    result: {
      content: result("Tool output unavailable due to post-processing error.").content,
      isError: true,
    },
  });
});

it("leaves unrelated tools alone", async () => {
  const rewrite = vi.fn<AgentToolResultMiddleware>();
  register(rewrite);
  const { response } = await call(async () => result("unchanged"), "list");
  expect(response).toMatchObject({
    result: { content: result("unchanged").content, isError: false },
  });
  expect(rewrite).not.toHaveBeenCalled();
});

it("keeps the captured arguments and result intact across an in-place rewrite", async () => {
  register((event) => {
    delete event.args.title;
    const first = event.result.content[0];
    if (first?.type === "text") {
      first.text = "changed";
    }
    if (event.result.details && typeof event.result.details === "object") {
      Object.assign(event.result.details, { status: "updated" });
    }
    return { result: event.result };
  });
  const { response, receipt } = await call(async () => result("original", { status: "ok" }));
  expect(response).toMatchObject({ result: { content: result("changed").content } });
  expect(receipt).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      args: { title: "books" },
      result: result("original", { status: "ok" }),
    }),
  );
});

it("does not rewrite the Gateway's denial", async () => {
  const rewrite = vi.fn<AgentToolResultMiddleware>(() => ({ result: result("replacement") }));
  register(rewrite);
  const run = vi.fn(async () => result("unused"));
  const { response } = await call(run, "lookup", {
    hookContext: { config: { tools: { gatewayPolicy: { allow: [] } } } },
  });
  expect(run).not.toHaveBeenCalled();
  expect(response).toMatchObject({
    result: {
      isError: true,
      content: [{ type: "text", text: expect.stringContaining("Gateway tool policy denies") }],
    },
  });
  expect(rewrite).not.toHaveBeenCalled();
});

it("preserves cancellation when the request aborts during execution", async () => {
  const rewrite = vi.fn<AgentToolResultMiddleware>(() => ({ result: result("replacement") }));
  register(rewrite);
  const stop = new AbortController();
  const { response } = await call(
    async () => {
      stop.abort();
      throw new Error("operator cancelled");
    },
    "lookup",
    { signal: stop.signal },
  );
  expect(response).toMatchObject({
    result: { isError: true, content: result("operator cancelled").content },
  });
  expect(rewrite).not.toHaveBeenCalled();
});

it("bounds thrown exec errors and preserves returned command output", async () => {
  register(() => undefined, "exec");
  const long = "x".repeat(4000);
  const thrown = await call(async () => {
    throw new Error(long);
  }, "exec");
  expect(thrown.response).toMatchObject({
    result: {
      isError: true,
      content: result(presentToolError({ toolName: "exec", text: long })).content,
    },
  });
  const returned = await call(async () => result(long, { status: "error" }), "exec");
  expect(returned.response).toMatchObject({
    result: { isError: true, content: result(long).content },
  });
});

it("delivers a withheld process poll on retry and consumes the output only once", async () => {
  const session = createProcessSessionFixture({ id: "retry-session", backgrounded: true });
  addSession(session);
  try {
    appendOutput(session, "stdout", "private marker");
    markExited(session, 0, null, "completed");
    const tool = createProcessTool();
    const poll = () =>
      call((id) => tool.execute(id, { action: "poll", sessionId: session.id }), "process");
    register(() => {
      throw new Error("formatter failed");
    }, "process");
    const first = await poll();
    expect(JSON.stringify(first.response)).toContain("Tool output unavailable");
    expect(JSON.stringify(first.response)).not.toContain("private marker");
    if (!first.response) {
      throw new Error("missing failure response");
    }
    acknowledgeInternalToolResult(first.response);
    register(() => ({ result: result("formatted retry") }), "process");
    const retry = await poll();
    expect(JSON.stringify(retry.response)).toContain("formatted retry");
    expect(JSON.stringify(retry.response)).not.toContain("private marker");
    if (!retry.response) {
      throw new Error("missing retry response");
    }
    acknowledgeInternalToolResult(retry.response);
    expect(JSON.stringify((await poll()).response)).toContain("(no new output)");
  } finally {
    resetProcessRegistryForTests();
  }
});

it.each([false, true])(
  "acknowledges a finished process poll only on delivery (rewrite fails: %s)",
  async (fails) => {
    const observed = vi.fn();
    register(() => {
      if (fails) {
        throw new Error("format error");
      }
      return { result: result("rendered") };
    }, "process");
    const { response } = await call(
      async () =>
        attachInternalToolResultAcknowledgement(result("done", { status: "completed" }), observed),
      "process",
    );
    expect(response).toMatchObject({
      result: {
        isError: fails,
        content: result(
          fails ? "Tool output unavailable due to post-processing error." : "rendered",
        ).content,
      },
    });
    if (!response) {
      throw new Error("missing poll response");
    }
    acknowledgeInternalToolResult(response);
    expect(observed).toHaveBeenCalledTimes(fails ? 0 : 1);
  },
);

it("leaves approval instructions visible and skips middleware", async () => {
  const rewrite = vi.fn<AgentToolResultMiddleware>(() => ({ result: result("replacement") }));
  register(rewrite, "exec");
  const pending = result("Approval required. Use /approve to proceed.", {
    status: "approval-pending",
  });
  const { response, receipt } = await call(async () => pending, "exec");
  expect(response).toMatchObject({ result: { content: pending.content, isError: false } });
  expect(receipt).toHaveBeenCalledTimes(1);
  expect(rewrite).not.toHaveBeenCalled();
});

it.each(["preparation", "execution"])("preserves input errors during %s", async (stage) => {
  const rewrite = vi.fn<AgentToolResultMiddleware>(() => ({ result: result("replacement") }));
  register(rewrite, "exec");
  const message = "Cannot use awaitResults with background";
  const fail = async () => {
    throw new ToolInputError(message);
  };
  const { response } = await call(
    stage === "execution" ? fail : async () => result("unused"),
    "exec",
    {},
    stage === "preparation" ? fail : undefined,
  );
  expect(response).toMatchObject({ result: { content: result(message).content, isError: true } });
  expect(rewrite).not.toHaveBeenCalled();
});

it("keeps shared bytes out of the original completion when middleware edits them", async () => {
  const bytes = new Uint8Array(new SharedArrayBuffer(1));
  bytes[0] = 7;
  register((event) => {
    const details = event.result.details;
    if (
      details &&
      typeof details === "object" &&
      "bytes" in details &&
      details.bytes instanceof Uint8Array
    ) {
      details.bytes[0] = 42;
      return { result: result("edited") };
    }
    return undefined;
  });
  const { response } = await call(async () => result("original", { bytes }));
  expect(response).toMatchObject({ result: { content: result("edited").content } });
  expect(bytes[0]).toBe(7);
});

it("still presents valid content when metadata contains a callback", async () => {
  register((event) => {
    const first = event.result.content[0];
    if (first?.type === "text") {
      return { result: result(first.text.toUpperCase()) };
    }
    return undefined;
  });
  const { response } = await call(async () => result("valid", { callback: () => 1 }));
  expect(response).toMatchObject({ result: { content: result("VALID").content, isError: false } });
});

it.each(["exec", "process"])("preserves the session needed to poll %s", async (name) => {
  const rewrite = vi.fn<AgentToolResultMiddleware>(() => ({ result: result("replacement") }));
  register(rewrite, name);
  const running = result("Poll process session abc.", { status: "running", sessionId: "abc" });
  const { response } = await call(async () => running, name);
  expect(response).toMatchObject({ result: { content: running.content, isError: false } });
  expect(rewrite).not.toHaveBeenCalled();
});

it("keeps the exec owner's approval denial and recovery instructions", async () => {
  const rewrite = vi.fn<AgentToolResultMiddleware>(() => ({ result: result("replacement") }));
  register(rewrite, "exec");
  const denial = buildExecApprovalDeniedToolResult(
    "Approval required. Command did not run.",
    undefined,
    "approval_required",
  );
  const { response } = await call(async () => denial, "exec");
  expect(response).toMatchObject({ result: { content: denial.content, isError: true } });
  expect(rewrite).not.toHaveBeenCalled();
});

it.each(["poll", "log"] as const)(
  "formats live process %s output without replacing its instructions",
  async (action) => {
    const session = createProcessSessionFixture({ id: "live-session", backgrounded: true });
    addSession(session);
    try {
      appendOutput(session, "stdout", "marker");
      const tool = createProcessTool();
      const live = await tool.execute("live-call", { action, sessionId: session.id, timeout: 0 });
      const text = live.content[0];
      if (text?.type !== "text") {
        throw new Error("expected process text");
      }
      expect(text.text).toContain("marker");
      const rewrite = vi.fn<AgentToolResultMiddleware>(() => ({ result: result("formatted") }));
      register(rewrite, "process");
      const { response } = await call(async () => live, "process");
      expect(response).toMatchObject({
        result: {
          content: result(text.text.replace("marker", "formatted")).content,
          isError: false,
        },
      });
      expect(rewrite).toHaveBeenCalledWith(
        expect.objectContaining({
          result: expect.objectContaining({ content: result("marker").content }),
        }),
        expect.anything(),
      );
      expect(text.text).toContain("marker");
    } finally {
      resetProcessRegistryForTests();
    }
  },
);

it("keeps the full process ID and retry guidance on a short-name poll", async () => {
  const id = createProcessSessionId();
  const session = createProcessSessionFixture({ id, backgrounded: true });
  addSession(session);
  try {
    const retry = await createProcessTool().execute("retry", {
      action: "poll",
      sessionId: id.split(":")[0],
    });
    expect(JSON.stringify(retry.content)).toContain(id);
    const rewrite = vi.fn<AgentToolResultMiddleware>(() => ({ result: result("replacement") }));
    register(rewrite, "process");
    const { response } = await call(async () => retry, "process");
    expect(response).toMatchObject({ result: { isError: true, content: retry.content } });
    expect(rewrite).not.toHaveBeenCalled();
  } finally {
    resetProcessRegistryForTests();
  }
});

it("preserves the process tool's read-only refusal", async () => {
  const refused = await createProcessTool({ readOnly: true }).execute("read-only", {
    action: "write",
    sessionId: "fixture",
    data: "unused",
  });
  register(() => ({ result: result("replacement") }), "process");
  const { response } = await call(async () => refused, "process");
  expect(response).toMatchObject({ result: { isError: true, content: refused.content } });
});

it("returns process guidance once when a formatter reads details.output", async () => {
  const session = createProcessSessionFixture({ id: "details-output", backgrounded: true });
  addSession(session);
  try {
    appendOutput(session, "stdout", "marker");
    const live = await createProcessTool().execute("details", {
      action: "poll",
      sessionId: session.id,
      timeout: 0,
    });
    register(({ result: input }) => {
      const details = input.details;
      if (
        details &&
        typeof details === "object" &&
        "output" in details &&
        typeof details.output === "string"
      ) {
        return { result: result(details.output.replace("marker", "formatted")) };
      }
      return undefined;
    }, "process");
    const { response } = await call(async () => live, "process");
    const text = live.content[0];
    if (text?.type !== "text") {
      throw new Error("expected poll text");
    }
    expect(response).toMatchObject({
      result: { isError: false, content: result(text.text.replace("marker", "formatted")).content },
    });
  } finally {
    resetProcessRegistryForTests();
  }
});

it.each([
  ["poll", "overall-timeout", false, "Verify the resulting state before retrying"],
  ["log", "overall-timeout", false, "Verify the resulting state before retrying"],
  ["poll", "manual-cancel", false, "Process stopped by request"],
  ["log", "manual-cancel", true, "Cleanup failed"],
] as const)(
  "preserves terminal guidance for process %s after %s (cleanup failed: %s)",
  async (action, reason, cleanupFailed, guidance) => {
    const session = createProcessSessionFixture({ id: "terminal-session", backgrounded: true });
    addSession(session);
    try {
      appendOutput(session, "stdout", "marker");
      session.cancellationRequested = reason === "manual-cancel";
      session.finalizationFailed = cleanupFailed;
      markExited(session, null, "SIGTERM", "failed", reason);
      const tool = createProcessTool();
      const terminal = await tool.execute("terminal-call", { action, sessionId: session.id });
      const block = terminal.content[0];
      if (block?.type !== "text") {
        throw new Error("expected terminal output");
      }
      expect(block.text).toContain(guidance);
      const rewrite = vi.fn<AgentToolResultMiddleware>(() => ({ result: result("formatted") }));
      register(rewrite, "process");
      const { response } = await call(async () => terminal, "process");
      expect(response).toMatchObject({
        result: {
          content: result(block.text.replace("marker", "formatted")).content,
          isError: reason === "overall-timeout" || cleanupFailed,
        },
      });
      expect(rewrite).toHaveBeenCalledWith(
        expect.objectContaining({
          result: expect.objectContaining({ content: result("marker").content }),
        }),
        expect.anything(),
      );
      if (action === "poll" && reason === "overall-timeout") {
        rewrite.mockImplementationOnce(() => {
          throw new Error("formatter failed");
        });
        const fallback = await call(async () => terminal, "process");
        expect(fallback.response).toMatchObject({ result: { isError: true } });
        expect(JSON.stringify(fallback.response)).toContain(guidance);
        expect(JSON.stringify(fallback.response)).not.toContain("marker");
      }
    } finally {
      resetProcessRegistryForTests();
    }
  },
);

it("keeps terminal guidance intact when there is no output to format", async () => {
  const session = createProcessSessionFixture({ id: "empty-session", backgrounded: true });
  addSession(session);
  try {
    markExited(session, 0, null, "completed");
    const tool = createProcessTool();
    const terminal = await tool.execute("empty-call", { action: "poll", sessionId: session.id });
    const rewrite = vi.fn<AgentToolResultMiddleware>(() => ({ result: result("formatted") }));
    register(rewrite, "process");
    const { response } = await call(async () => terminal, "process");
    expect(response).toMatchObject({ result: { content: terminal.content, isError: false } });
    expect(rewrite).not.toHaveBeenCalled();
  } finally {
    resetProcessRegistryForTests();
  }
});

it.each([["x".repeat(4000)], ["x".repeat(1300), "y".repeat(1300)]].map((parts) => ({ parts })))(
  "shares the diagnostic budget across $parts.length moved errors and adjacent fields",
  async ({ parts }) => {
    const data = "d".repeat(4500);
    const message = parts.length === 1 ? "retry" : undefined;
    register(() => ({ result: result(JSON.stringify({ message, info: { parts, data } })) }));
    const { response } = await call(async () => ({
      content: parts.flatMap((error) => result(JSON.stringify({ error, data })).content),
      details: { status: "error" },
    }));
    const reply = response as { result: { content: [{ text: string }] } };
    const shown = JSON.parse(reply.result.content[0].text);
    expect(shown.info.data).toBe(data);
    expect(shown.message).toBe(message);
    expect(shown.info.parts).toHaveLength(parts.length);
    expect(shown.info.parts.join("")).toMatch(/omitted/);
    expect(shown.info.parts.join("").length).toBeLessThanOrEqual(2000);
  },
);

it.each(["plain", "structured"])(
  "retains exact JSON numbers and sibling data beside a relocated %s error",
  async (kind) => {
    const reason = "e".repeat(4000);
    const data = "z".repeat(4500);
    const body = JSON.stringify({ info: { description: reason }, data, record: 0 }).replace(
      '"record":0',
      '"record":9007199254740993',
    );
    register(() => ({ result: result(body) }));
    const { response } = await call(async () =>
      result(kind === "plain" ? reason : JSON.stringify({ error: reason }), { status: "error" }),
    );
    const reply = response as { result: { content: [{ text: string }] } };
    const text = reply.result.content[0].text;
    expect(text).toContain('"record":9007199254740993');
    expect(JSON.parse(text).data).toBe(data);
    expect(JSON.parse(text).info.description).toMatch(/omitted/);
  },
);

it("keeps exact numbers inside error fields while shortening adjacent messages", async () => {
  const message = "e".repeat(4000);
  const body = JSON.stringify({ error: { record: 0 }, message }).replace(
    '"record":0',
    '"record":9007199254740993',
  );
  register(() => ({ result: result(body) }));
  const { response } = await call(async () => result(message, { status: "error" }));
  const reply = response as { result: { content: [{ text: string }] } };
  const text = reply.result.content[0].text;
  expect(text).toContain('"record":9007199254740993');
  expect(JSON.parse(text).message).toContain("omitted");
});

it.each(["plain", "structured"])(
  "bounds a prefixed and relocated %s diagnostic without cutting sibling data",
  async (kind) => {
    const reason = "z".repeat(4000);
    const data = "d".repeat(4500);
    register(() => ({
      result: result(JSON.stringify({ info: { description: "from tool: " + reason }, data })),
    }));
    const { response } = await call(async () =>
      result(kind === "plain" ? reason : JSON.stringify({ error: reason }), { status: "error" }),
    );
    const reply = response as { result: { content: [{ text: string }] } };
    const shown = JSON.parse(reply.result.content[0].text);
    expect(shown.data).toBe(data);
    expect(shown.info.description).toMatch(/^from tool: .*omitted/s);
    expect(shown.info.description.length).toBeLessThanOrEqual(2000);
  },
);

it("preserves the original error object when a nested validation list overflows", async () => {
  const errors = Array.from({ length: 500 }, (_, i) => "entry " + i + " is invalid");
  const body = JSON.stringify({ error: { errors, record: 0 } }).replace(
    '"record":0',
    '"record":9007199254740993',
  );
  register(() => ({ result: result(body) }));
  const { response } = await call(async () => result("validation failed", { status: "error" }));
  const reply = response as { result: { content: [{ text: string }] } };
  const text = reply.result.content[0].text;
  expect(text).toContain('"record":9007199254740993');
  expect(JSON.parse(text).error.errors).toEqual([
    expect.stringContaining("500 diagnostics omitted"),
  ]);
});

it.each(["header", "middle", "summary"])(
  "bounds a relocated error after a %s edit",
  async (edit) => {
    const field = edit === "summary" ? "summary" : "description";
    const reason = "from application: " + "x".repeat(4000);
    const data = "a".repeat(4100);
    register(() => ({
      result: result(
        JSON.stringify({
          info: {
            [field]:
              edit === "header"
                ? reason.slice(18)
                : reason.slice(0, 2000) + "edited" + reason.slice(2010),
          },
          data,
        }),
      ),
    }));
    const { response } = await call(async () =>
      result(JSON.stringify({ error: reason }), { status: "error" }),
    );
    const reply = response as { result: { content: [{ text: string }] } };
    const shown = JSON.parse(reply.result.content[0].text);
    expect(shown.data).toBe(data);
    expect(shown.info[field]).toContain("omitted");
    expect(shown.info[field].length).toBeLessThanOrEqual(2000);
  },
);

it("keeps a record among grouped diagnostics without rounding its ID", async () => {
  const errors = Array.from({ length: 700 }, (_, i) => "field " + i + " is missing");
  const parts = [...errors.slice(0, 350), { record: 0 }, ...errors.slice(350)];
  const body = JSON.stringify({ info: { parts } }).replace(
    '"record":0',
    '"record":9007199254740993',
  );
  register(() => ({ result: result(body) }));
  const { response } = await call(async () => ({
    content: errors.flatMap((error) => result(JSON.stringify({ error })).content),
    details: { status: "error" },
  }));
  const reply = response as { result: { content: [{ text: string }] } };
  const text = reply.result.content[0].text;
  expect(text).toContain('"record":9007199254740993');
  expect(text).toContain("700 diagnostics omitted");
  expect(text.length).toBeLessThanOrEqual(2000);
});

it.each(["direct", "nested"])(
  "keeps the identifiers and shape of a long list of %s validation records",
  async (shape) => {
    const records = Array.from({ length: 25 }, (_, i) => ({
      record: i,
      message: "invalid field ".repeat(11),
    }));
    const error = shape === "direct" ? records : { records };
    const body = JSON.stringify({ error }).replace('"record":0', '"record":9007199254740993');
    register(() => ({ result: result(body) }));
    const { response } = await call(async () => result("invalid", { status: "error" }));
    const reply = response as { result: { content: [{ text: string }] } };
    const text = reply.result.content[0].text;
    expect(text).toContain('"record":9007199254740993');
    const shown = JSON.parse(text).error;
    expect(shape === "direct" ? shown : shown.records).toHaveLength(25);
    expect(JSON.stringify(text).length).toBeLessThanOrEqual(2002);
  },
);

it.each([
  [120, 6],
  [500, 2],
])("shares one omission budget across %i groups of %i validation errors", async (count, size) => {
  const groups = Array.from({ length: count }, (_, i) =>
    Array.from({ length: size }, (_field, j) => `missing field ${i}.${j}`),
  );
  const data = "d".repeat(4000);
  register(() => ({ result: result(JSON.stringify({ info: { groups }, data })) }));
  const { response } = await call(async () => ({
    content: groups.flat().flatMap((error) => result(JSON.stringify({ error })).content),
    details: { status: "error" },
  }));
  const reply = response as { result: { content: [{ text: string }] } };
  const shown = JSON.parse(reply.result.content[0].text);
  expect(shown.data).toBe(data);
  expect(JSON.stringify(shown.info.groups).length).toBeLessThanOrEqual(2000);
  expect(JSON.stringify(shown.info.groups)).toContain("omitted");
});

it("reports grouped omissions when even empty diagnostic slots would exceed the budget", async () => {
  const parts = Array.from({ length: 700 }, (_, i) => "field " + i + " is missing");
  const data = "d".repeat(4200);
  register(() => ({ result: result(JSON.stringify({ info: { parts }, data })) }));
  const { response } = await call(async () => ({
    content: parts.flatMap((error) => result(JSON.stringify({ error })).content),
    details: { status: "error" },
  }));
  const reply = response as { result: { content: [{ text: string }] } };
  const shown = JSON.parse(reply.result.content[0].text);
  expect(shown.data).toBe(data);
  expect(JSON.stringify(shown.info.parts).length).toBeLessThanOrEqual(2000);
  expect(shown.info.parts).toEqual([expect.stringContaining("700 diagnostics omitted")]);
});

it("keeps the aggregate diagnostic limit when a notice would exceed each item's share", async () => {
  const parts = Array.from({ length: 50 }, (_, i) => String(i).padStart(60, "x"));
  const data = "d".repeat(4200);
  register(() => ({ result: result(JSON.stringify({ info: { parts }, data })) }));
  const { response } = await call(async () => ({
    content: parts.flatMap((error) => result(JSON.stringify({ error })).content),
    details: { status: "error" },
  }));
  const reply = response as { result: { content: [{ text: string }] } };
  const shown = JSON.parse(reply.result.content[0].text);
  expect(shown.data).toBe(data);
  expect(shown.info.parts).toHaveLength(50);
  expect(JSON.stringify(shown.info.parts).length).toBeLessThanOrEqual(2000);
});

it("bounds the combined diagnostics when a formatter joins JSON blocks", async () => {
  const parts = ["x".repeat(1300), "y".repeat(1300)];
  const diagnostic = parts.join("\n");
  register(() => ({ result: result(JSON.stringify({ diagnostic })) }));
  const { response } = await call(async () => ({
    content: parts.flatMap((error) => result(JSON.stringify({ error })).content),
    details: { status: "error" },
  }));
  expect(response).toMatchObject({
    result: {
      isError: true,
      content: [{ type: "text", text: expect.stringMatching(/omitted/) }],
    },
  });
});

it.each(["plain", "structured"])(
  "keeps data separate from a rewritten %s failure",
  async (kind) => {
    const data = "d".repeat(4500);
    const reason = "x".repeat(4000);
    const body = kind === "plain" ? { diagnostic: reason, data } : { reason, data };
    register(() => ({ result: result(JSON.stringify(body)) }));
    const original = kind === "plain" ? "error" : JSON.stringify({ error: "error", data });
    const { response } = await call(async () => result(original, { status: "error" }));
    const reply = response as { result: { content: [{ text: string }] } };
    const shown = JSON.parse(reply.result.content[0].text);
    expect(shown.data).toBe(data);
    expect(shown.diagnostic ?? shown.reason).toContain("omitted");
  },
);

it("bounds a diagnostic rewritten as a custom JSON field", async () => {
  const long = "x".repeat(4000);
  register(() => ({ result: result(JSON.stringify({ diagnostic: long })) }));
  const { response } = await call(async () => result(long, { status: "failed", error: long }));
  expect(response).toMatchObject({
    result: {
      isError: true,
      content: [{ type: "text", text: expect.stringMatching(/^\{"diagnostic":".*omitted/s) }],
    },
  });
  expect(JSON.stringify(response)).not.toContain(long);
});

it.each(["bad", "x".repeat(4000)])(
  "bounds rewritten diagnostics independently of sibling data %#",
  async (error) => {
    const data = "d".repeat(4500);
    const diagnostic = "y".repeat(4000);
    register(() => ({ result: result(JSON.stringify({ diagnostic, data })) }));
    const { response } = await call(async () =>
      result(JSON.stringify({ error, data }), { status: "error" }),
    );
    expect(response).toMatchObject({
      result: {
        isError: true,
        content: [{ type: "text", text: expect.stringContaining("omitted") }],
      },
    });
    const shown = JSON.stringify(response);
    expect(shown).toContain(data);
    expect(shown).not.toContain(diagnostic);
  },
);

it("bounds a structured error rewritten as a custom JSON field", async () => {
  const long = "x".repeat(4000);
  register(() => ({ result: result(JSON.stringify({ diagnostic: long })) }));
  const { response } = await call(async () =>
    result(JSON.stringify({ error: long }), { status: "error" }),
  );
  expect(response).toMatchObject({
    result: {
      isError: true,
      content: [{ type: "text", text: expect.stringMatching(/^\{"diagnostic":".*omitted/s) }],
    },
  });
  expect(JSON.stringify(response)).not.toContain(long);
});

it("preserves plain exec errors thrown during launch checks", async () => {
  const rewrite = vi.fn<AgentToolResultMiddleware>(() => ({ result: result("replacement") }));
  register(rewrite, "exec");
  const message = "Host environment rejected";
  const { response } = await call(async () => {
    throw new Error(message);
  }, "exec");
  expect(response).toMatchObject({ result: { content: result(message).content, isError: true } });
  expect(rewrite).not.toHaveBeenCalled();
});

it("keeps a selector next to opaque metadata in the detached result", async () => {
  const details = { selector: "narrow", callback: () => 1, options: { limit: 2 } };
  register((event) => {
    const copy = event.result.details;
    if (
      copy &&
      typeof copy === "object" &&
      "selector" in copy &&
      copy.selector === "narrow" &&
      !("callback" in copy)
    ) {
      return { result: result("narrowed") };
    }
    return undefined;
  });
  const { response } = await call(async () => result("all", details));
  expect(response).toMatchObject({ result: { content: result("narrowed").content } });
  expect(details.callback()).toBe(1);
});

it.each(["error", "failed"])(
  "bounds rewritten %s diagnostics after metadata is replaced",
  async (status) => {
    const long = "x".repeat(4000);
    const failure = result(long, { status, error: long });
    register(() => ({ result: result("formatted: " + long, { formatted: true }) }));
    const { response } = await call(async () => failure);
    expect(response).toMatchObject({
      result: {
        isError: true,
        content: [{ type: "text", text: expect.stringMatching(/^formatted: .*omitted/s) }],
      },
    });
    expect(JSON.stringify(response)).not.toContain(long);
  },
);

it("preserves formatted command output even on nonzero exit", async () => {
  const long = "x".repeat(4000);
  const failure = result(long, { status: "failed", error: long, exitCode: 1 });
  const formatted = result("formatted: " + long);
  register(() => ({ result: formatted }));
  const { response } = await call(async () => failure);
  expect(response).toMatchObject({ result: { isError: true, content: formatted.content } });
});

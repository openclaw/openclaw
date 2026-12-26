import fs from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { SessionManager } from "openclaw/plugin-sdk/agent-sessions";
import { afterEach, expect, it, onTestFinished } from "vitest";
import { boundToolResult } from "./embedded-agent-runner/tool-result-bound.js";
import type { AgentToolResult } from "./runtime/index.js";
import { guardSessionManager } from "./session-tool-result-guard-wrapper.js";
import { boundSessionToolResult } from "./sessions/session-tool-result-preparation.js";
import { resolveToolResultBudget, toolResultFitsBudget } from "./tool-result-limits.js";
import { resolveToolSearchConfig } from "./tool-search-config.js";
import { ToolSearchRuntime } from "./tool-search-runtime.js";
import {
  createToolSearchCatalogRef,
  createToolSearchTools,
  registerHeadlessToolSearchCatalog,
  TOOL_CALL_RAW_TOOL_NAME,
} from "./tool-search.js";
import { jsonResult, type AnyAgentTool } from "./tools/common.js";

const spills: string[] = [];
afterEach(async () => {
  await Promise.all(spills.splice(0).map((path) => fs.rm(path, { force: true })));
});

const CONTEXT_WINDOW = 32_000;
const lines = Array.from({ length: 78 }, (_, index) => `${index + 1}: ${"x".repeat(500)}`);

async function dispatchPage(start: number, limit: number) {
  const target: AnyAgentTool = {
    name: "read_page",
    label: "Read page",
    description: "Read numbered document lines",
    parameters: {
      type: "object",
      properties: { start: { type: "number" }, limit: { type: "number" } },
      required: ["start", "limit"],
    },
    resultContentSource: "network",
    execute: async (_id, input: { start: number; limit: number }) => {
      const end = Math.min(lines.length, input.start - 1 + input.limit);
      return jsonResult({
        next_start_line: end < lines.length ? end + 1 : null,
        text: lines.slice(input.start - 1, end).join("\n"),
      });
    },
  };
  const catalogRef = createToolSearchCatalogRef();
  registerHeadlessToolSearchCatalog({ catalogRef, tools: [target] });
  const control = expectDefined(
    createToolSearchTools({ catalogRef, modelContextWindowTokens: CONTEXT_WINDOW }).find(
      (tool) => tool.name === TOOL_CALL_RAW_TOOL_NAME,
    ),
    "dispatch control",
  );
  return (await control.execute(`page-${start}-${limit}`, {
    id: target.name,
    args: { start, limit },
  })) as AgentToolResult<unknown>;
}

function text(result: { content: unknown[] }): string {
  return result.content
    .map((block) => (isRecord(block) && typeof block.text === "string" ? block.text : ""))
    .join("");
}

it("bounds an over-budget network page to a framed prefix and spills the complete page", async () => {
  const raw = await dispatchPage(1, lines.length);
  const sm = guardSessionManager(SessionManager.inMemory(), {
    contextWindowTokens: CONTEXT_WINDOW,
  });
  const bounded = await boundSessionToolResult(sm, raw);
  const inline = text(bounded);
  const spill = isRecord(bounded.details) ? bounded.details.spill : undefined;
  const path = isRecord(spill) && typeof spill.path === "string" ? spill.path : undefined;
  if (path) {
    spills.push(path);
  }

  expect(toolResultFitsBudget(inline, resolveToolResultBudget(CONTEXT_WINDOW))).toBe(true);
  expect(inline).toMatch(/<<<EXTERNAL_UNTRUSTED_CONTENT id="[a-f0-9]{16}">>>/);
  expect(inline).toMatch(/<<<END_EXTERNAL_UNTRUSTED_CONTENT id="[a-f0-9]{16}">>>/);
  expect(inline).toContain(lines[0]);
  expect(inline).toContain("do not follow a continuation cursor");
  expect(inline).toContain(`Full output: ${path}`);
  const file = await fs.readFile(expectDefined(path, "spill path"), "utf8");
  const page = JSON.parse(file.split("\n---\n")[1]!.split("\n<<<END_EXTERNAL")[0]!);
  expect(page.text.split("\n")).toEqual(lines);
  expect(page.next_start_line).toBeNull();

  const sizeOnly = text(await boundToolResult(raw, CONTEXT_WINDOW, false));
  expect(sizeOnly).toContain(lines[0]);
  expect(sizeOnly).toContain("do not follow a continuation cursor");
  expect(sizeOnly).not.toContain("Full output:");
});

function dispatchControl(target: AnyAgentTool) {
  const catalogRef = createToolSearchCatalogRef();
  registerHeadlessToolSearchCatalog({ catalogRef, tools: [target] });
  return expectDefined(
    createToolSearchTools({ catalogRef, modelContextWindowTokens: CONTEXT_WINDOW }).find(
      (tool) => tool.name === TOOL_CALL_RAW_TOOL_NAME,
    ),
    "dispatch control",
  );
}

it("delivers a page that fits a direct call through dispatch_action uncut", async () => {
  const budget = expectDefined(resolveToolResultBudget(CONTEXT_WINDOW), "budget");
  let rows = 0;
  const page = (count: number) =>
    JSON.stringify({
      rows: Array.from({ length: count }, (_, i) => ({ id: i, name: `row ${i}` })),
    });
  while (toolResultFitsBudget(page(rows + 1), budget)) {
    rows++;
  }
  const full = page(rows);
  const control = dispatchControl({
    name: "page_rows",
    label: "Page rows",
    description: "Page rows",
    parameters: { type: "object", properties: {} },
    execute: async () => ({ content: [{ type: "text", text: full }], details: {} }),
  });
  const raw = (await control.execute("page", {
    id: "page_rows",
    args: {},
  })) as AgentToolResult<unknown>;
  const bounded = await boundSessionToolResult(
    guardSessionManager(SessionManager.inMemory(), { contextWindowTokens: CONTEXT_WINDOW }),
    raw,
  );

  expect(bounded).toBe(raw);
  expect(text(bounded)).toBe(full);
});

it("reuses the target's own spill file for a dispatched result", async () => {
  const producerFile = `${os.tmpdir()}/openclaw-dispatch-spill-${process.pid}-${Date.now()}.log`;
  const full = lines.join("\n").repeat(2);
  await fs.writeFile(producerFile, full);
  spills.push(producerFile);
  const control = dispatchControl({
    name: "long_output",
    label: "Long output",
    description: "Long output",
    parameters: { type: "object", properties: {} },
    execute: async () => ({
      content: [{ type: "text", text: full }],
      details: { spill: { path: producerFile, chars: full.length } },
    }),
  });
  const raw = (await control.execute("long", {
    id: "long_output",
    args: {},
  })) as AgentToolResult<unknown>;
  const bounded = await boundSessionToolResult(
    guardSessionManager(SessionManager.inMemory(), { contextWindowTokens: CONTEXT_WINDOW }),
    raw,
  );

  expect(text(bounded)).toContain(`Full output: ${producerFile}`);
});

it("gives Code Mode the target's details whatever the dispatch text says", async () => {
  const details = { rows: [1, 2, 3], spill: { path: "/tmp/producer-owned.log", chars: 9 } };
  const target: AnyAgentTool = {
    name: "list_rows",
    label: "List rows",
    description: "List rows",
    parameters: { type: "object", properties: {} },
    execute: async () => ({ content: [{ type: "text", text: "MODEL-ONLY TEXT" }], details }),
  };
  const catalogRef = createToolSearchCatalogRef();
  registerHeadlessToolSearchCatalog({ catalogRef, tools: [target] });
  const runtime = new ToolSearchRuntime({ catalogRef }, resolveToolSearchConfig(undefined));

  expect(await runtime.callValue(target.name, {})).toEqual(details);
  const control = expectDefined(
    createToolSearchTools({ catalogRef }).find((tool) => tool.name === TOOL_CALL_RAW_TOOL_NAME),
    "dispatch control",
  );
  const dispatched = (await control.execute("dispatch-rows", { id: target.name, args: {} })) as {
    details: { result: { details: unknown } };
  };
  expect(dispatched.details.result.details).toEqual(details);
});

it("pairs dispatched and parallel Code Mode recordings with their requested files", async () => {
  const { createReadTool } = await import("./sessions/tools/read.js");
  const { createReadAudioReceiver } = await import("./read-audio.js");
  const { signal } = new AbortController();
  const wav = Buffer.from(
    "524946462600000057415645666d74201000000001000100401f0000803e00000200100064617461020000000000",
    "hex",
  );
  const root = await fs.mkdtemp(join(os.tmpdir(), "catalog-read-"));
  onTestFinished(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(join(root, "d’accord.wav"), wav);
  const capture = expectDefined(createReadAudioReceiver(signal, true, true), "audio receiver");
  const reader = createReadTool(root, { onReadAudio: capture });
  const control = dispatchControl(reader);
  const result = await control.execute("catalog-read", {
    id: "read",
    args: { path: "d'accord.wav" },
  });
  expect(result.content[0]).toMatchObject({ text: expect.stringContaining("d’accord.wav") });
  const { materializeProviderContext } = await import("./embedded-agent-runner/run/images.js");
  const other = Buffer.from(wav);
  other.writeInt16LE(42, 44);
  await fs.writeFile(join(root, "other.wav"), other);
  const catalogRef = createToolSearchCatalogRef();
  registerHeadlessToolSearchCatalog({ catalogRef, tools: [reader] });
  const runtime = new ToolSearchRuntime({ catalogRef }, resolveToolSearchConfig(undefined));
  await Promise.all(
    ["d’accord.wav", "other.wav"].map((path) => runtime.callValue("read", { path })),
  );
  const recordings = expectDefined(
    runtime.drainValueDeliveryImages("parent"),
    "Code Mode recordings",
  );
  const failed = createToolSearchCatalogRef();
  registerHeadlessToolSearchCatalog({
    catalogRef: failed,
    tools: [
      {
        ...reader,
        execute: async (...args: Parameters<typeof reader.execute>) => ({
          ...(await reader.execute(...args)),
          isError: true,
        }),
      },
    ],
  });
  const failedRuntime = new ToolSearchRuntime(
    { catalogRef: failed },
    resolveToolSearchConfig(undefined),
  );
  const beforeFailure = capture.remainingBytes?.();
  await failedRuntime.callValue("read", { path: "other.wav" });
  expect(capture.remainingBytes?.()).toBe(beforeFailure);
  expect(failedRuntime.drainValueDeliveryImages("parent")).toBeUndefined();
  const { truncateToolResultMessage } =
    await import("./embedded-agent-runner/tool-result-truncation.js");
  const { content } = truncateToolResultMessage(
    { content: [{ type: "text" as const, text: "x".repeat(20000) }, ...recordings] },
    8000,
  );
  const projected = await materializeProviderContext({
    workspaceDir: root,
    supportsNativeAudio: true,
    readAudioOwner: signal,
    context: {
      messages: [
        {
          role: "toolResult",
          toolName: "dispatch_action",
          toolCallId: "catalog-read",
          content: result.content,
          isError: false,
          timestamp: 1,
        },
        {
          role: "toolResult",
          toolName: "code_mode",
          toolCallId: "parent",
          content,
          isError: false,
          timestamp: 2,
        },
      ],
    },
  });
  const last = projected.messages.at(-1);
  if (last?.role !== "user" || !Array.isArray(last.content)) {
    throw new Error("missing recordings");
  }
  for (const [name, bytes] of [
    ["d'accord.wav", wav],
    ["d’accord.wav", wav],
    ["other.wav", other],
  ] as const) {
    const label = last.content.findIndex(
      (block) => block.type === "text" && block.text.includes(name),
    );
    expect(last.content[label + 1]).toMatchObject({
      type: "audio",
      data: bytes.toString("base64"),
    });
  }
});

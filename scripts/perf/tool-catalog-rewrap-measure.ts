/**
 * Synthetic embedded-attempt catalog, with 64 native and 32 bundle MCP tools.
 * node --expose-gc --import ./scripts/tsx.mjs scripts/perf/tool-catalog-rewrap-measure.ts
 *   [--baseline <saved tool-search-catalog.ts>] [--count] [--iterations 600]
 *   [--deployment-policy [--baseline-dir <saved src/agents directory>]]
 *   [--execute] (measure repeated calls to a prepared catalog tool)
 * Use independent processes and alternate five A/A and five A/B pairs.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { loadavg } from "node:os";
import { basename, join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { parseArgs } from "node:util";
import { getHeapStatistics } from "node:v8";
import { transformSync } from "esbuild";
import { Type } from "typebox";
import { buildOpenAICompletionsParams } from "../../packages/ai/src/transports/openai-completions-params.js";
import type { AnyAgentTool } from "../../src/agents/agent-tools.types.js";

const { values } = parseArgs({
  options: {
    baseline: { type: "string" },
    "baseline-dir": { type: "string" },
    "deployment-policy": { type: "boolean" },
    execute: { type: "boolean" },
    count: { type: "boolean" },
    iterations: { type: "string", default: "600" },
  },
});
const iterations = Number(values.iterations);
assert(Number.isSafeInteger(iterations) && iterations > 0);
const gc = globalThis.gc;
assert(gc, "Run with --expose-gc");
const calls = { hook: 0, caller: 0, abort: 0, header: 0, availability: 0 };
if (values.count || values.baseline || values["baseline-dir"]) {
  // Count constructor calls in a separate process from the timing and heap measurements.
  const agents = new URL("../../src/agents/", import.meta.url);
  const catalog = new URL("tool-search-catalog.ts", agents).href;
  const counters = new Map([
    [
      new URL("agent-tools.before-tool-call.wrapper.ts", agents).href,
      ["hook", "  const execute = tool.execute;"],
    ],
    [
      new URL("tools/gateway-caller-context.ts", agents).href,
      ["caller", "  return wrapAgentToolExecutionContext("],
    ],
    [new URL("agent-tools.abort.ts", agents).href, ["abort", "  const ownsCancellationOutcome ="]],
    [new URL("code-mode-mcp-api.ts", agents).href, ["header", "function renderMcpServerHeader("]],
    [
      new URL("agent-tool-availability.ts", agents).href,
      ["availability", "  const executionSchema = executionSchemas.get(source);"],
    ],
  ]);
  const baselineFiles = new Set([
    catalog,
    new URL("gateway-tool-policy.ts", agents).href,
    new URL("code-mode-prepared-catalog.ts", agents).href,
  ]);
  Object.defineProperty(globalThis, "catalogWrapCalls", { value: calls });
  registerHooks({
    load(url, context, next) {
      const count = values.count ? counters.get(url) : undefined;
      const baseline =
        values["baseline-dir"] && baselineFiles.has(url)
          ? join(values["baseline-dir"], basename(url))
          : url === catalog
            ? values.baseline
            : undefined;
      if (!count && !baseline) {
        return next(url, context);
      }
      let source = readFileSync(baseline ?? new URL(url), "utf8");
      if (count) {
        const [key, anchor] = count;
        assert.equal(source.split(anchor!).length, 2);
        if (key === "header") {
          const body =
            source.indexOf("): string {", source.indexOf(anchor!)) + "): string {".length;
          assert(body >= "): string {".length, "MCP header renderer body");
          source = `${source.slice(0, body)}\n  globalThis.catalogWrapCalls.header++;${source.slice(body)}`;
        } else {
          source = source.replace(anchor!, `  globalThis.catalogWrapCalls.${key}++;\n${anchor}`);
        }
      }
      return {
        format: "module",
        source: transformSync(source, { loader: "ts", format: "esm" }).code,
        shortCircuit: true,
      };
    },
  });
}
const { buildBundleMcpToolsFromCatalog } =
  await import("../../src/agents/agent-bundle-mcp-materialize.js");
const { projectBundleMcpServerCatalog } =
  await import("../../src/agents/agent-bundle-mcp-catalog-projection.js");
const { bindAgentToolAvailability } = await import("../../src/agents/agent-tool-availability.js");
const { wrapToolWithAbortSignal } = await import("../../src/agents/agent-tools.abort.js");
const { wrapToolWithBeforeToolCallHook } =
  await import("../../src/agents/agent-tools.before-tool-call.wrapper.js");
const { finalizeAgentTools } = await import("../../src/agents/agent-tools.finalize.js");
const { buildCodeModeCatalogPrompt } = await import("../../src/agents/code-mode.js");
const { getPreparedCodeModeCatalog } =
  await import("../../src/agents/code-mode-prepared-catalog.js");
const { getBeforeToolCallExecutionWrappers } =
  await import("../../src/agents/before-tool-call-metadata.js");
const { setPluginToolMeta } = await import("../../src/plugins/tool-metadata.js");
const { createAgentHarnessToolSurfaceRuntimeCore } =
  await import("../../src/agents/harness/tool-surface-bridge.js");
const { createMcpJsonSchemaValidator } =
  await import("../../src/agents/mcp-json-schema-validator.js");
const { summarizeServerCapabilities } = await import("../../src/agents/mcp-metadata.js");
const { resolveToolSearchConfig } = await import("../../src/agents/tool-search.js");
const { ToolSearchRuntime } = await import("../../src/agents/tool-search-runtime.js");
const { wrapToolWithGatewayCallerIdentity } =
  await import("../../src/agents/tools/gateway-caller-context.js");

const coreNames = Array.from({ length: 64 }, (_, i) => (i === 0 ? "message" : `fixture_${i}`));
const config = {
  tools: {
    codeMode: { enabled: true },
    ...(values["deployment-policy"]
      ? {
          gatewayPolicy: {
            allow: [
              ...coreNames,
              ...Array.from({ length: 32 }, (_, i) => `warehouse__lookup_${i}`),
            ],
          },
        }
      : {}),
  },
};
const model = {
  id: "catalog-fixture",
  name: "Catalog fixture",
  api: "openai-completions",
  provider: "openai",
  baseUrl: "https://api.openai.com/v1",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128_000,
  maxTokens: 4_096,
} satisfies Parameters<typeof buildOpenAICompletionsParams>[0];
const parameters = Type.Object({ query: Type.String(), limit: Type.Optional(Type.Integer()) });
const { catalog: mcp } = projectBundleMcpServerCatalog({
  serverName: "warehouse",
  safeServerName: "warehouse",
  launchDescription: "synthetic bundle",
  rawServer: { command: "synthetic" },
  listedTools: Array.from({ length: 32 }, (_, index) => ({
    name: `lookup_${index}`,
    description: `Warehouse lookup ${index}`,
    inputSchema: { type: "object", properties: { query: { type: "string" } } },
  })),
  schemaValidator: createMcpJsonSchemaValidator(),
  denialMap: undefined,
  capabilities: summarizeServerCapabilities(undefined),
  serverVersion: undefined,
  serverCapabilities: undefined,
  instructions: "Look up synthetic warehouse inventory by query.",
  connection: { transportType: "stdio", requestTimeoutMs: 5000, supportsParallelToolCalls: true },
});
let ownerWall = 0;
let ownerCpu = 0;
let assemblyWall = 0;
let assemblyCpu = 0;
let bytes = "";
let toolBytes = "";
let maxDepth = 0;
function attempt(index: number, captureBytes = false) {
  const runId = `run-${index}`;
  const identity = { agentId: "main", sessionKey: `agent:main:fixture-${index}` };
  const hookContext = {
    ...identity,
    config,
    runId,
    cwd: "/synthetic",
    getRunAbortDeadlineAtMs: () => undefined,
  };
  const abortSignal = new AbortController().signal;
  const execute: AnyAgentTool["execute"] = async () => ({ content: [], details: runId });
  const assembling = performance.now();
  const assemblyStart = process.cpuUsage();
  const native = finalizeAgentTools({
    tools: coreNames.map((name, i) => {
      const tool: AnyAgentTool = {
        name,
        label: `Synthetic tool ${i}`,
        description: `Search synthetic records with capability ${i}`,
        parameters,
        execute,
      };
      if (values.execute && i === 1) {
        tool.prepareBeforeToolCallParams = (args) => args;
        bindAgentToolAvailability(tool, { prepare() {}, executionSchema: () => parameters });
      }
      if (values["deployment-policy"] && i >= 24) {
        setPluginToolMeta(tool, { pluginId: `fixture-plugin-${i}`, optional: false });
      }
      return tool;
    }),
    config,
    hookContext: { ...hookContext, workspaceDir: "/synthetic" },
    // Match embedded assembly: the candidate binds this generation at bundle
    // projection, while the baseline also binds it before caller identity.
    abortSignal: !values["deployment-policy"] || values["baseline-dir"] ? abortSignal : undefined,
  }).map((tool) => wrapToolWithGatewayCallerIdentity(tool, identity));
  const bundle = buildBundleMcpToolsFromCatalog({ catalog: mcp, createExecute: () => execute }).map(
    (tool) => wrapToolWithBeforeToolCallHook(tool, hookContext),
  );
  const tools = [...native, ...bundle].map((tool) => wrapToolWithAbortSignal(tool, abortSignal));
  const assembled = process.cpuUsage(assemblyStart);
  assemblyCpu += assembled.user + assembled.system;
  assemblyWall += performance.now() - assembling;
  const surface = createAgentHarnessToolSurfaceRuntimeCore({
    ...identity,
    config,
    runId,
    modelToolsEnabled: true,
  });
  const start = performance.now();
  const cpu = process.cpuUsage();
  const result = surface.compactTools(tools, {
    hookContext,
    prepared: { abortSignal, preserveToolNames: [] },
  });
  const ref = surface.toolSearchCatalogRef;
  assert(ref?.current);
  const prompt = buildCodeModeCatalogPrompt({ config, catalogRef: ref }, ref.current.entries);
  if (values["deployment-policy"]) {
    const first = getPreparedCodeModeCatalog(ref.current.entries).namespaceRuntime;
    // Simulate a listing projection change over the same MCP descriptors.
    const second = getPreparedCodeModeCatalog(
      ref.current.entries.map((entry) =>
        entry.source === "mcp" ? { ...entry, directVisible: true } : entry,
      ),
    ).namespaceRuntime;
    if (captureBytes) {
      assert.deepEqual(first.apiFiles, second.apiFiles);
    }
    if (values.count) {
      maxDepth = Math.max(
        ...ref.current.entries.map(
          ({ tool }) =>
            // SAFETY: The fixture only registers runtime tools; it has no client definitions.
            1 + getBeforeToolCallExecutionWrappers(tool as AnyAgentTool).length,
        ),
      );
    }
  }
  const spent = process.cpuUsage(cpu);
  ownerCpu += spent.user + spent.system;
  ownerWall += performance.now() - start;
  assert.equal(result.catalog.catalogToolCount, 96);
  if (captureBytes) {
    const request = buildOpenAICompletionsParams(
      model,
      { messages: [], systemPrompt: prompt, tools: result.tools },
      undefined,
    );
    bytes = createHash("sha256").update(JSON.stringify(request)).digest("hex");
    toolBytes = createHash("sha256").update(JSON.stringify(request.tools)).digest("hex");
    assert.equal(toolBytes, "a7e04bf583809888964941c06f0c3957bdc7e655b79b9d981063018f24948686");
  }
  return { close: surface.cleanup, tools, result, ref };
}

async function collect() {
  for (let i = 0; i < 3; i++) {
    await setImmediate();
    gc!();
  }
  return getHeapStatistics();
}

let coldHeaderRenders: number | undefined;
if (!values.execute) {
  if (values.count && values["deployment-policy"]) {
    attempt(-1).close();
    coldHeaderRenders = calls.header;
  }
  for (let i = 0; i < 100; i++) {
    attempt(i).close();
  }
}
if (values.execute) {
  const run = attempt(0, true);
  try {
    const runtime = new ToolSearchRuntime(
      { catalogRef: run.ref },
      resolveToolSearchConfig(config),
      {
        prepareInput: true,
        validateInput: true,
      },
    );
    const invoke = () => runtime.callExactValue("openclaw:core:fixture_1", { query: "synthetic" });
    for (let i = 0; i < 5_000; i++) {
      assert.equal(await invoke(), "run-0");
    }
    const before = await collect();
    const beforeCalls = { ...calls };
    const start = performance.now();
    const cpuStart = process.cpuUsage();
    for (let i = 0; i < iterations; i++) {
      assert.equal(await invoke(), "run-0");
    }
    const cpu = process.cpuUsage(cpuStart);
    const wallUs = (performance.now() - start) * 1_000;
    const after = getHeapStatistics();
    console.log(
      JSON.stringify({
        iterations,
        bytes,
        toolBytes,
        load: loadavg()[0],
        executionCpuUs: (cpu.user + cpu.system) / iterations,
        executionWallUs: wallUs / iterations,
        allocatedBytes:
          (Reflect.get(after, "total_allocated_bytes") -
            Reflect.get(before, "total_allocated_bytes")) /
          iterations,
        ...(values.count
          ? {
              hookWrappers: calls.hook - beforeCalls.hook,
              callerWrappers: calls.caller - beforeCalls.caller,
              abortWrappers: calls.abort - beforeCalls.abort,
              availabilityCopies: calls.availability - beforeCalls.availability,
            }
          : {}),
      }),
    );
  } finally {
    run.close();
  }
} else if (values.count) {
  const before = { ...calls };
  attempt(100, true).close();
  const perRun = {
    hook: calls.hook - before.hook,
    caller: calls.caller - before.caller,
    abort: calls.abort - before.abort,
    header: calls.header - before.header,
  };
  // Each wrapped fixture tool has a preparer. Count the execute/preparer and
  // reapplication callbacks created by the three constructors, excluding policy.
  console.log(
    JSON.stringify({
      perRun,
      wrapperClosures: 4 * perRun.hook + 4 * perRun.caller + 3 * perRun.abort,
      maxDepth,
      coldHeaderRenders,
      bytes,
      toolBytes,
    }),
  );
} else {
  const before = await collect();
  const live = [];
  ownerWall = ownerCpu = 0;
  assemblyWall = assemblyCpu = 0;
  for (let i = 0; i < iterations; i++) {
    live.push(attempt(i + 100, i === 0));
  }
  const built = getHeapStatistics();
  const held = await collect();
  for (const run of live) {
    run.close();
  }
  live.length = 0;
  const released = await collect();
  console.log(
    JSON.stringify({
      iterations,
      bytes,
      toolBytes,
      load: loadavg()[0],
      assemblyCpuUs: assemblyCpu / iterations,
      assemblyWallUs: (assemblyWall * 1000) / iterations,
      catalogCpuUs: ownerCpu / iterations,
      catalogWallUs: (ownerWall * 1000) / iterations,
      allocatedBytes:
        (Reflect.get(built, "total_allocated_bytes") -
          Reflect.get(before, "total_allocated_bytes")) /
        iterations,
      retainedBytes: (held.used_heap_size - before.used_heap_size) / iterations,
      releasedBytes: (released.used_heap_size - before.used_heap_size) / iterations,
    }),
  );
}

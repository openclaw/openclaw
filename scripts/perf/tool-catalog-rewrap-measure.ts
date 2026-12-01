/**
 * Synthetic embedded-attempt catalog, with 64 native and 32 bundle MCP tools.
 * node --expose-gc --import ./scripts/tsx.mjs scripts/perf/tool-catalog-rewrap-measure.ts
 *   [--baseline <saved tool-search-catalog.ts>] [--count] [--iterations 600]
 * Use independent processes and alternate five A/A and five A/B pairs.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { loadavg } from "node:os";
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
    count: { type: "boolean" },
    iterations: { type: "string", default: "600" },
  },
});
const iterations = Number(values.iterations);
assert(Number.isSafeInteger(iterations) && iterations > 0);
const gc = globalThis.gc;
assert(gc, "Run with --expose-gc");
const calls = { hook: 0, caller: 0, abort: 0 };
if (values.count || values.baseline) {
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
  ]);
  Object.defineProperty(globalThis, "catalogWrapCalls", { value: calls });
  registerHooks({
    load(url, context, next) {
      const count = values.count ? counters.get(url) : undefined;
      if (url !== catalog || !values.baseline) {
        if (!count) {
          return next(url, context);
        }
      }
      let source = readFileSync(
        url === catalog && values.baseline ? values.baseline : new URL(url),
        "utf8",
      );
      if (count) {
        const [key, anchor] = count;
        assert.equal(source.split(anchor!).length, 2);
        source = source.replace(anchor!, `  globalThis.catalogWrapCalls.${key}++;\n${anchor}`);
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
const { wrapToolWithAbortSignal } = await import("../../src/agents/agent-tools.abort.js");
const { wrapToolWithBeforeToolCallHook } =
  await import("../../src/agents/agent-tools.before-tool-call.wrapper.js");
const { finalizeAgentTools } = await import("../../src/agents/agent-tools.finalize.js");
const { buildCodeModeCatalogPrompt } = await import("../../src/agents/code-mode.js");
const { createAgentHarnessToolSurfaceRuntimeCore } =
  await import("../../src/agents/harness/tool-surface-bridge.js");
const { createMcpJsonSchemaValidator } =
  await import("../../src/agents/mcp-json-schema-validator.js");
const { summarizeServerCapabilities } = await import("../../src/agents/mcp-metadata.js");
const { wrapToolWithGatewayCallerIdentity } =
  await import("../../src/agents/tools/gateway-caller-context.js");

const config = { tools: { codeMode: { enabled: true } } };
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
  connection: { requestTimeoutMs: 5000, supportsParallelToolCalls: true },
});
let ownerWall = 0;
let ownerCpu = 0;
let bytes = "";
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
  const native = finalizeAgentTools({
    tools: Array.from({ length: 64 }, (_, i) => ({
      name: i === 0 ? "message" : `fixture_${i}`,
      label: `Synthetic tool ${i}`,
      description: `Search synthetic records with capability ${i}`,
      parameters,
      execute,
    })),
    config,
    hookContext: { ...hookContext, workspaceDir: "/synthetic" },
    abortSignal,
  }).map((tool) => wrapToolWithGatewayCallerIdentity(tool, identity));
  const bundle = buildBundleMcpToolsFromCatalog({ catalog: mcp, createExecute: () => execute }).map(
    (tool) => wrapToolWithBeforeToolCallHook(tool, hookContext),
  );
  const tools = [...native, ...bundle].map((tool) => wrapToolWithAbortSignal(tool, abortSignal));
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
  }
  return { close: surface.cleanup, tools, result };
}

async function collect() {
  for (let i = 0; i < 3; i++) {
    await setImmediate();
    gc!();
  }
  return getHeapStatistics();
}

for (let i = 0; i < 100; i++) {
  attempt(i).close();
}
if (values.count) {
  const before = { ...calls };
  attempt(100, true).close();
  const perRun = {
    hook: calls.hook - before.hook,
    caller: calls.caller - before.caller,
    abort: calls.abort - before.abort,
  };
  // Each wrapped fixture tool has a preparer. Count the execute/preparer and
  // reapplication callbacks created by the three constructors, excluding policy.
  console.log(
    JSON.stringify({
      perRun,
      wrapperClosures: 4 * perRun.hook + 4 * perRun.caller + 3 * perRun.abort,
      bytes,
    }),
  );
} else {
  const before = await collect();
  const live = [];
  ownerWall = ownerCpu = 0;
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
      load: loadavg()[0],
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

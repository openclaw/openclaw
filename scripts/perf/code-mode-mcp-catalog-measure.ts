/**
 * Measure real Code Mode execs with equivalent, independently bound MCP catalogs.
 * node --expose-gc --import ./scripts/tsx.mjs scripts/perf/code-mode-mcp-catalog-measure.ts
 * Parent controls: --baseline-dir <directory holding both changed runtime modules>.
 * Use --count in separate processes to count actual model builds and header renders.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { loadavg, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { parseArgs } from "node:util";
import { getHeapStatistics } from "node:v8";
import { transformSync } from "esbuild";
import type { AnyAgentTool } from "../../src/agents/agent-tools.types.js";
import type { ToolSearchToolContext } from "../../src/agents/tool-search-types.js";

const { values } = parseArgs({
  options: {
    "baseline-dir": { type: "string" },
    count: { type: "boolean" },
    iterations: { type: "string", default: "120" },
  },
});
const iterations = Number(values.iterations);
assert(Number.isSafeInteger(iterations) && iterations > 0);
const gc = globalThis.gc;
assert(gc, "Run with --expose-gc");
const stateDir = mkdtempSync(join(tmpdir(), "openclaw-mcp-catalog-measure-"));
process.env.OPENCLAW_STATE_DIR = stateDir;
process.env.OPENCLAW_CONFIG_PATH = join(stateDir, "openclaw.json");

const sourceRoot = new URL("../../src/agents/", import.meta.url);
const baselineFiles = new Set(["agent-bundle-mcp-materialize.ts", "tool-search-catalog.ts"]);
const countSites = new Map([
  [
    "code-mode-namespaces.ts",
    [
      "model",
      "function createMcpNamespaceModel(catalog: readonly CodeModeNamespaceCatalogEntry[]) {",
    ],
  ],
  [
    "code-mode-mcp-api.ts",
    [
      "header",
      "function renderMcpServerHeader(server: McpApiServerDoc, tools: readonly McpApiToolDoc[]): string {",
    ],
  ],
]);
const counts = { model: 0, header: 0 };
let ownerCpu = 0;
let ownerWall = 0;
Object.defineProperty(globalThis, "codeModeMcpMeasurement", {
  value: {
    counts,
    owner(cpu: NodeJS.CpuUsage, wall: number) {
      const spent = process.threadCpuUsage(cpu);
      ownerCpu += spent.user + spent.system;
      ownerWall += performance.now() - wall;
    },
  },
});
registerHooks({
  load(url, context, next) {
    if (!url.startsWith(sourceRoot.href)) {
      return next(url, context);
    }
    const file = basename(url);
    const baseline =
      values["baseline-dir"] && baselineFiles.has(file)
        ? join(values["baseline-dir"], file)
        : undefined;
    const owner = file === "code-mode-execution.ts";
    const count = values.count ? countSites.get(file) : undefined;
    if (!baselineFiles.has(file) && !owner && !count) {
      return next(url, context);
    }
    let source = readFileSync(baseline ?? new URL(url), "utf8");
    if (owner) {
      const anchor = "const prepared = getPreparedCodeModeCatalog(entries);";
      assert(source.includes(anchor));
      source = source.replace(
        anchor,
        `const ownerCpu = process.threadCpuUsage();
    const ownerWall = performance.now();
    ${anchor}
    globalThis.codeModeMcpMeasurement.owner(ownerCpu, ownerWall);`,
      );
    }
    if (count) {
      const [key, anchor] = count;
      assert(anchor && source.includes(anchor));
      source = source.replace(
        anchor,
        `${anchor}\n  globalThis.codeModeMcpMeasurement.counts.${key}++;`,
      );
    }
    return {
      format: "module",
      source: transformSync(source, { loader: "ts", format: "esm" }).code,
      shortCircuit: true,
    };
  },
});

const { projectBundleMcpServerCatalog } =
  await import("../../src/agents/agent-bundle-mcp-catalog-projection.js");
const { buildBundleMcpToolsFromCatalog } =
  await import("../../src/agents/agent-bundle-mcp-materialize.js");
const { applyCodeModeCatalog, createCodeModeTools } = await import("../../src/agents/code-mode.js");
const { createMcpJsonSchemaValidator } =
  await import("../../src/agents/mcp-json-schema-validator.js");
const { summarizeServerCapabilities } = await import("../../src/agents/mcp-metadata.js");
const { clearToolSearchCatalog, createToolSearchCatalogRef } =
  await import("../../src/agents/tool-search-catalog.js");
const { GatewayScheduler } = await import("../../src/infra/gateway-scheduler.js");
const { LegacyPluginSdkResourceHost } =
  await import("../../src/plugins/legacy-sdk-resource-host.js");

const config = { tools: { codeMode: { enabled: true, maxOutputBytes: 1024 * 1024 } } };
const parameters = { type: "object", properties: { query: { type: "string" } } };
const core = Array.from({ length: 62 }, (_, i) => ({
  name: `native_${i}`,
  label: `Native ${i}`,
  description: `Native tool ${i}`,
  parameters,
}));
const servers = ["warehouse", "projects", "tickets", "index"];
const schemaValidator = createMcpJsonSchemaValidator();
function listCatalog(revision: number) {
  return servers.map(
    (name, serverIndex) =>
      projectBundleMcpServerCatalog({
        serverName: name,
        safeServerName: name,
        launchDescription: "synthetic loopback catalog",
        rawServer: { command: "fixture" },
        listedTools: Array.from({ length: 36 }, (_, i) => ({
          name: `lookup_${i}`,
          description: `Search synthetic ${name} records. Lookup ${i}${i === 0 && serverIndex === 0 ? ` (revision ${revision})` : ""}.`,
          inputSchema: {
            type: "object",
            required: ["query"],
            additionalProperties: false,
            properties: {
              query: { type: "string", description: "Search terms for the synthetic catalog" },
              limit: { type: "integer", default: 10 },
              filters: {
                type: "array",
                items: {
                  type: "object",
                  properties: { key: { type: "string" }, value: { type: "string" } },
                },
              },
            },
          },
        })),
        schemaValidator,
        denialMap: undefined,
        capabilities: summarizeServerCapabilities({ resources: {}, prompts: {}, tools: {} }),
        serverVersion: undefined,
        serverCapabilities: undefined,
        instructions: `Synthetic ${name} tools for replayable benchmark inputs.`,
        connection: {
          transportType: "stdio",
          requestTimeoutMs: 5000,
          supportsParallelToolCalls: true,
        },
      }).catalog,
  );
}
const original = listCatalog(0);
const refreshed = listCatalog(1);
function view(index: number, catalogs = original) {
  const execTool: AnyAgentTool["execute"] = async () => ({ content: [], details: index });
  const catalogRef = createToolSearchCatalogRef();
  const ctx = {
    config,
    catalogRef,
    runId: `run-${index}`,
    sessionId: `session-${index}`,
    sessionKey: `agent:main:bench-${index}`,
    abortSignal: new AbortController().signal,
    modelContextWindowTokens: 1_048_576,
  } satisfies ToolSearchToolContext;
  const controls = createCodeModeTools(ctx);
  const tools = [...controls];
  for (const tool of core) {
    tools.push({ ...tool, execute: execTool });
  }
  for (const catalog of catalogs) {
    tools.push(...buildBundleMcpToolsFromCatalog({ catalog, createExecute: () => execTool }));
  }
  applyCodeModeCatalog({ ...ctx, tools });
  assert.equal(catalogRef.current?.entries.length, 222);
  return { execute: controls[0]!.execute, catalogRef };
}
async function collect() {
  for (let i = 0; i < 3; i++) {
    await setImmediate();
    gc!();
  }
  return getHeapStatistics();
}
function allocated(heap: ReturnType<typeof getHeapStatistics>) {
  const bytes = Reflect.get(heap, "total_allocated_bytes");
  assert(typeof bytes === "number", "Use the Node 26 runtime for allocation totals");
  return bytes;
}
const host = new LegacyPluginSdkResourceHost();
const scheduler = new GatewayScheduler();
host.bindScheduler(scheduler);
const run = async (runView: ReturnType<typeof view>, code: string) => {
  const result = await host.run(() => runView.execute("measure", { code, awaitResults: true }));
  const details = result.details;
  assert(details && typeof details === "object" && "status" in details, JSON.stringify(result));
  assert.equal(details.status, "completed", JSON.stringify(details));
  assert("value" in details);
  return details.value;
};
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const readFiles = `return Promise.all(${JSON.stringify(servers.map((name) => `mcp/${name}.d.ts`))}.map(path => API.read(path)));`;
async function fileDigest(runView: ReturnType<typeof view>) {
  const files = await run(runView, readFiles);
  assert(Array.isArray(files) && files.length === servers.length, "Expected complete API files");
  for (const file of files) {
    assert(typeof file?.content === "string" && Buffer.byteLength(file.content) === file.bytes);
  }
  return digest(files);
}
try {
  const moduleCounts = { ...counts };
  for (let i = 1; i <= (values.count ? 1 : 20); i++) {
    const warm = view(-i);
    assert.equal(await run(warm, "return 42;"), 42);
    clearToolSearchCatalog(warm);
  }
  const warmCounts = { ...counts };
  const idle = await collect();
  const cohort = Array.from({ length: iterations }, (_, i) => view(i));
  const load = loadavg()[0];
  const before = await collect();
  ownerCpu = ownerWall = 0;
  const cpu = process.threadCpuUsage();
  const wall = performance.now();
  for (const runView of cohort) {
    assert.equal(await run(runView, "return 42;"), 42);
  }
  const measuredWall = performance.now() - wall;
  const measuredCpu = process.threadCpuUsage(cpu);
  const measuredOwnerCpu = ownerCpu;
  const measuredOwnerWall = ownerWall;
  const executed = getHeapStatistics();
  const held = await collect();
  const measuredCounts = {
    model: counts.model - warmCounts.model,
    header: counts.header - warmCounts.header,
  };
  for (const runView of cohort) {
    clearToolSearchCatalog(runView);
  }
  cohort.length = 0;
  const released = await collect();
  const originalView = view(iterations);
  const bytes = await fileDigest(originalView);
  clearToolSearchCatalog(originalView);
  const revisedView = view(iterations + 1, refreshed);
  const beforeRevision = { ...counts };
  const refreshedBytes = await fileDigest(revisedView);
  assert.notEqual(refreshedBytes, bytes);
  clearToolSearchCatalog(revisedView);
  console.log(
    JSON.stringify({
      iterations,
      node: process.version,
      load,
      bytes,
      refreshedBytes,
      execCpuUs: (measuredCpu.user + measuredCpu.system) / iterations,
      execWallUs: (measuredWall * 1000) / iterations,
      ownerCpuUs: measuredOwnerCpu / iterations,
      ownerWallUs: (measuredOwnerWall * 1000) / iterations,
      allocatedBytes: (allocated(executed) - allocated(before)) / iterations,
      heldBytes: (held.used_heap_size - before.used_heap_size) / iterations,
      releasedBytes: (released.used_heap_size - idle.used_heap_size) / iterations,
      ...(values.count
        ? {
            initial: {
              model: warmCounts.model - moduleCounts.model,
              header: warmCounts.header - moduleCounts.header,
            },
            measuredCounts,
            refresh: {
              model: counts.model - beforeRevision.model,
              header: counts.header - beforeRevision.header,
            },
          }
        : {}),
    }),
  );
} finally {
  await host.close();
  await scheduler.stop();
  rmSync(stateDir, { recursive: true, force: true });
}

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { registerHooks } from "node:module";
import { loadavg } from "node:os";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { setImmediate as nextTurn, setTimeout as delay } from "node:timers/promises";
import { getHeapStatistics } from "node:v8";
import { Worker } from "node:worker_threads";
import { transformSync } from "esbuild";
import type { OpenClawPluginApi } from "../../src/plugin-sdk/plugin-runtime.js";
import { createTestPluginApi } from "../../src/plugin-sdk/plugin-test-api.js";

const concurrency = Number(process.argv[2] ?? 1);
const waves = Number(process.argv[3] ?? 500);
const intervalMs = Number(process.argv[4] ?? 0);
const options = process.argv.slice(5);
const fixedLength = options.includes("--fixed-length");
const sourceRef = options.find((option) => option !== "--fixed-length");
assert(global.gc && concurrency > 0 && waves > 0);
if (sourceRef) {
  const sources = new Map(
    ["github-api", "search"].map((name) => {
      const path = `extensions/github/src/${name}.ts`;
      return [
        new URL(`../../${path}`, import.meta.url).href,
        transformSync(execFileSync("git", ["show", `${sourceRef}:${path}`], { encoding: "utf8" }), {
          loader: "ts",
          format: "esm",
        }).code,
      ];
    }),
  );
  registerHooks({
    load(url, context, nextLoad) {
      const source = sources.get(url);
      return source === undefined
        ? nextLoad(url, context)
        : { format: "module", source, shortCircuit: true };
    },
  });
}
const { default: plugin } = await import("../../extensions/github/index.js");
const { searchPublicGitHubItems } = await import("../../extensions/github/src/search.js");
const repository = "fixture/project";
const repoUrl = "https://api.github.com/repos/" + repository;
const repositoryBody = JSON.stringify({
  id: 100,
  full_name: repository,
  private: false,
  visibility: "public",
  description: "Synthetic project for performance testing",
  owner: { login: "fixture", id: 24 },
});
const searchBody = JSON.stringify({
  total_count: 1_202,
  incomplete_results: false,
  items: Array.from({ length: 20 }, (_, index) => ({
    url: repoUrl + "/issues/" + (index + 1),
    repository_url: repoUrl,
    html_url: "https://github.com/" + repository + "/issues/" + (index + 1),
    id: 30_000 + index,
    number: index + 1,
    title: "Synthetic issue " + (index + 1),
    user: { login: "fixture", id: 24, type: "User" },
    labels: [{ name: "fixture", color: "cccccc" }],
    state: "open",
    locked: false,
    comments: 2,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-09-01T00:00:00Z",
    body: "A synthetic issue describes a repeatable queue workload. 👩‍💻\n".repeat(95),
    reactions: { total_count: 2, "+1": 2, "-1": 0 },
  })),
});
const fixture = new Worker(
  `
    const { createServer } = require("node:http");
    const { parentPort, workerData } = require("node:worker_threads");
    const search = Buffer.from(workerData.searchBody);
    const repo = Buffer.from(workerData.repositoryBody);
    const server = createServer((req, res) => {
      const body = req.url.startsWith("/search/issues?") ? search : repo;
      res.writeHead(200, {
        "content-type": "application/json",
        etag: '"fixture-v1"',
        ...(workerData.fixedLength ? { "content-length": body.length } : {}),
      });
      let offset = 0;
      function write() {
        if (offset >= body.length) {
          res.end();
          return;
        }
        if (res.destroyed) return;
        res.write(body.subarray(offset, offset += 3072));
        setImmediate(write);
      }
      write();
    });
    server.listen(0, "127.0.0.1", () => parentPort.postMessage(server.address().port));
  `,
  { eval: true, workerData: { searchBody, repositoryBody, fixedLength }, env: {} },
);
try {
  const [port] = await once(fixture, "message");
  let searches = 0;
  let requests = 0;
  const fetchFixture: typeof fetch = (input, init) => {
    assert(typeof input === "string");
    const upstream = new URL(input);
    assert.equal(upstream.origin, "https://api.github.com");
    assert(upstream.pathname === "/search/issues" || upstream.href === repoUrl);
    requests++;
    searches += Number(upstream.pathname === "/search/issues");
    return fetch("http://127.0.0.1:" + port + upstream.pathname + upstream.search, init);
  };
  const invokes: Array<(query: string) => Promise<unknown>> = [];
  plugin.register(
    createTestPluginApi({
      id: "github",
      runtime: {
        gateway: {
          request: async (
            method: string,
            params: Parameters<typeof searchPublicGitHubItems>[0],
          ) => {
            assert.equal(method, "tools.github.search");
            return searchPublicGitHubItems(params, undefined, fetchFixture);
          },
        },
      } as OpenClawPluginApi["runtime"],
      registerTool(factory) {
        assert(typeof factory === "object" && "create" in factory);
        for (let index = 0; index < concurrency; index++) {
          const tool = factory.create({ assertInvocationCurrent() {} });
          if (tool && !Array.isArray(tool) && tool.name === "github_search") {
            invokes.push(
              async (query) =>
                await tool.execute("synthetic", { repository, kind: "issue", query }),
            );
          }
        }
      },
    }),
  );
  assert.equal(invokes.length, concurrency);
  const digest = async () => {
    const result = await invokes[0]!("warm");
    assert(result && typeof result === "object" && "details" in result);
    return createHash("sha256").update(JSON.stringify(result.details)).digest("hex");
  };
  const beforeResult = await digest();
  for (let index = 0; index < 24; index++) {
    await invokes[0]!("warm");
  }
  await nextTurn();
  global.gc();
  const heapBefore = process.memoryUsage().heapUsed;
  searches = 0;
  requests = 0;
  const eventLoop = monitorEventLoopDelay({ resolution: 1 });
  eventLoop.enable();
  const started = performance.now();
  const allocatedBefore = getHeapStatistics().total_allocated_bytes;
  const durations: number[] = [];
  let mainThreadUs = 0;
  for (let index = 0; index < waves; index++) {
    if (intervalMs && index) {
      await delay(Math.max(0, started + index * intervalMs - performance.now()));
    }
    const callStarted = performance.now();
    const cpuBefore = process.threadCpuUsage();
    await Promise.all(invokes.map((invoke) => invoke("synthetic " + index)));
    const cpu = process.threadCpuUsage(cpuBefore);
    mainThreadUs += cpu.user + cpu.system;
    durations.push(performance.now() - callStarted);
  }
  const allocatedBytes = getHeapStatistics().total_allocated_bytes - allocatedBefore;
  await nextTurn();
  eventLoop.disable();
  const measuredRequests = requests;
  const measuredSearches = searches;
  global.gc();
  const heapAfter = process.memoryUsage().heapUsed;
  assert.equal(await digest(), beforeResult);
  durations.sort((a, b) => a - b);
  const calls = concurrency * waves;
  console.log(
    JSON.stringify({
      node: process.version,
      load: loadavg(),
      calls,
      concurrency,
      intervalMs,
      requests: measuredRequests,
      searches: measuredSearches,
      fixedLength,
      searchResponseBytes: Buffer.byteLength(searchBody),
      repoResponseBytes: Buffer.byteLength(repositoryBody),
      mainThreadCpuMsPerCall: mainThreadUs / calls / 1000,
      mainThreadAllocatedBytesPerCall: allocatedBytes / calls,
      maxEventLoopDelayMs: eventLoop.max / 1_000_000,
      retainedBytesPerCall: (heapAfter - heapBefore) / calls,
      p95WaveMs: durations[Math.floor(waves * 0.95)],
      result: beforeResult,
    }),
  );
} finally {
  await fixture.terminate();
}

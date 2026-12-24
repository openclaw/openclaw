import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { execNodeEvalSync } from "../test-utils/node-process.js";

const moduleUrl = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

// A session MCP runtime outlives the run that first connected it. Its open transport stream must
// not keep that run's work scope or plugin invocation scope alive once the run settles.
// legacy: the standalone GET stream opened after initialization.
// modern: the 2026-07-28 subscriptions/listen change stream.
it.each(["legacy", "modern"])("releases run scopes while %s MCP streams stay open", (era) => {
  const workspaceDir = tempDirs.make("openclaw-mcp-run-retention-");
  const output = execNodeEvalSync(
    `import assert from "node:assert/strict";
     import { randomUUID } from "node:crypto";
     import { expectLiveObjects } from ${moduleUrl("../test-utils/retention.ts")};
     import { createTestGatewayScheduler } from ${moduleUrl("../test-utils/gateway-scheduler-clock.ts")};
     import { AsyncWorkScope } from ${moduleUrl("../shared/async-work-scope.ts")};
     import { PluginInvocationScope } from ${moduleUrl("../plugins/plugin-invocation-scope.ts")};
     import { createSessionMcpRuntimeManager } from ${moduleUrl("./agent-bundle-mcp-manager.ts")};
     import { toNodeHandler } from "@modelcontextprotocol/node";
     import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
     import { readMcpFixtureMessage, replyMcpFixtureResult, startMcpHttpFixture } from ${moduleUrl("./agent-bundle-mcp-lifecycle.test-support.ts")};
     const streams = new Set();
     const modern = toNodeHandler(
       createMcpHandler(() => {
         const server = new McpServer(
           { name: "run-retention", version: "1" },
           { capabilities: { tools: { listChanged: true } } },
         );
         server.registerTool("probe", {}, async () => ({ content: [] }));
         return server;
       }, { legacy: "reject" }),
     );
     const server = await startMcpHttpFixture(async (request, response) => {
       if (${JSON.stringify(era)} === "modern") {
         if (request.headers["mcp-method"] === "subscriptions/listen") {
           streams.add(response);
           response.on("close", () => streams.delete(response));
         }
         return modern(request, response);
       }
       if (request.method === "GET") {
         response.writeHead(200, { "content-type": "text/event-stream" });
         response.flushHeaders();
         streams.add(response);
         request.on("close", () => streams.delete(response));
         return;
       }
       if (request.method === "DELETE") {
         response.writeHead(200).end();
         return;
       }
       const message = await readMcpFixtureMessage(request);
       if (message.method === "initialize") {
         response.setHeader("mcp-session-id", randomUUID());
         replyMcpFixtureResult(response, message, {
           protocolVersion: message.params?.protocolVersion,
           capabilities: { tools: {} },
           serverInfo: { name: "run-retention", version: "1" },
         });
       } else if (message.method === "tools/list") {
         replyMcpFixtureResult(response, message, { tools: [{ name: "probe", inputSchema: { type: "object" } }] });
       } else {
         response.writeHead(message.method === "server/discover" ? 400 : 202).end();
       }
     });
     const scheduler = createTestGatewayScheduler();
     const manager = createSessionMcpRuntimeManager({ scheduler });
     const workspaceDir = ${JSON.stringify(workspaceDir)};
     const runs = 4;
     // Each run lives in its own frame so only product code could keep its scopes reachable.
     const runOnce = async (run) => {
       const work = new AsyncWorkScope();
       const plugins = new PluginInvocationScope({ plugins: [] }, []);
       await work.run(() =>
         plugins.run(async () => {
           const lease = await manager.acquire({
             sessionId: "run-retention-" + run,
             workspaceDir,
             manifestRegistry: { plugins: [] },
             cfg: {
               plugins: { enabled: false },
               mcp: { servers: { probe: { transport: "streamable-http", url: server.url + "/mcp/" + run } } },
             },
           });
           try {
             assert.equal((await lease.runtime.getCatalog()).tools.length, 1);
           } finally {
             lease.releaseLease();
           }
         }),
       );
       work.beginClose();
       await work.drain();
       plugins.release();
       return [new WeakRef(work), new WeakRef(plugins)];
     };
     const scopes = [];
     for (let run = 0; run < runs; run++) {
       scopes.push(...(await runOnce(run)));
     }
     // Each client opens its long-lived stream after initialization or catalog listing completes.
     for (let waited = 0; streams.size < runs && waited < 5_000; waited += 10) {
       await new Promise((resolve) => setTimeout(resolve, 10));
     }
     assert.equal(streams.size, runs, "each session runtime keeps its MCP stream open");
     try {
       await expectLiveObjects(scopes, 0);
     } catch (error) {
       console.error("Retained MCP run scopes:", scopes.flatMap((ref, index) =>
         ref.deref() === undefined ? [] : [{
           run: Math.floor(index / 2),
           scope: index % 2 === 0 ? "work" : "plugin",
         }],
       ));
       throw error;
     }
     console.log("released run scopes with " + streams.size + " open " + ${JSON.stringify(era)} + " streams");
     await manager.disposeAll();
     await scheduler.stop();
     await server.close();`,
    { imports: ["./scripts/tsx.mjs"], execArgv: ["--expose-gc"], timeout: 30_000 },
  );
  expect(output).toContain(`released run scopes with 4 open ${era} streams`);
});

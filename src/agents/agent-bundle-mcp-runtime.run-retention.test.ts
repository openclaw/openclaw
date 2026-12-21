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
     import { collectForRetentionCheck, expectLiveObjects } from ${moduleUrl("../test-utils/retention.ts")};
     import { createTestGatewayScheduler } from ${moduleUrl("../test-utils/gateway-scheduler-clock.ts")};
     import { AsyncWorkScope } from ${moduleUrl("../shared/async-work-scope.ts")};
     import { PluginInvocationScope } from ${moduleUrl("../plugins/plugin-invocation-scope.ts")};
     import { createSessionMcpRuntimeManager } from ${moduleUrl("./agent-bundle-mcp-manager.ts")};
     import { toNodeHandler } from "@modelcontextprotocol/node";
     import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
     import { readMcpFixtureMessage, replyMcpFixtureResult, startMcpHttpFixture } from ${moduleUrl("./agent-bundle-mcp-lifecycle.test-support.ts")};
     import { acquireNativeMcpServer } from ${moduleUrl("./native-mcp-runtime.ts")};
     import { context } from ${moduleUrl("./native-mcp-runtime.test-support.ts")};
     const views = [];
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
       const caller = context();
       let borrowed;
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
             if (${JSON.stringify(era)} === "modern") {
               const view = await acquireNativeMcpServer(lease.runtime, "probe", caller);
               borrowed = view;
               assert.equal(view.getProtocolEra(), "modern");
               assert.equal((await view.runtime.getCatalog()).tools.length, 1);
             } else {
               assert.equal((await lease.runtime.getCatalog()).tools.length, 1);
             }
           } finally {
             lease.releaseLease();
           }
         }),
       );
       if (borrowed) {
         // A live native view intentionally restores its caller. Hand the same connection to
         // a second borrower before releasing the run's view, so only the stream survives.
         const next = await acquireNativeMcpServer(borrowed.runtime, "probe", caller);
         assert.equal(next.runtime, borrowed.runtime);
         views.push(next);
         await borrowed.release();
       }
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
     // Drain completed HTTP callbacks across GC jobs while all subscriptions stay live.
     await collectForRetentionCheck("mcp-stream-handoff");
     assert.equal(streams.size, runs);
     await expectLiveObjects(scopes, 0);
     console.log("released run scopes with " + streams.size + " open " + ${JSON.stringify(era)} + " streams");
     await Promise.all(views.map(view => view.release()));
     await manager.disposeAll();
     await scheduler.stop();
     await server.close();`,
    { imports: ["./scripts/tsx.mjs"], execArgv: ["--expose-gc"], timeout: 30_000 },
  );
  expect(output).toContain(`released run scopes with 4 open ${era} streams`);
});

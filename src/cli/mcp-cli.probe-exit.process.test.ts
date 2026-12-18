import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { json } from "node:stream/consumers";
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import { McpServer } from "@modelcontextprotocol/server";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { afterEach, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { resolveRuntimeWorkerArgv, resolveRuntimeWorkerUrl } from "../infra/runtime-worker-url.js";
import { reserveTestPortListener } from "../test-utils/port-claims.js";
import { cliRecoveryEntrypoints } from "./cli-entrypoint.test-support.js";
import { formatCliProcessFailure, runCliProcessChild } from "./cli-process-child.test-helpers.js";
import { cliChildEnv } from "./cli-process-fixture.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

async function createTempHome(): Promise<string> {
  return tempDirs.make("openclaw-mcp-probe-process-");
}

async function writeConfig(home: string, servers: Record<string, unknown>): Promise<string> {
  const configPath = path.join(home, "openclaw.json");
  await fs.writeFile(configPath, `${JSON.stringify({ mcp: { servers } })}\n`, "utf8");
  return configPath;
}

function runProbe(home: string, args: string[]) {
  const env = cliChildEnv(home, {
    OPENCLAW_TEST_FAST: "1",
  });
  return runCliProcessChild({
    nodeExecutable: "node",
    nodeArgs: [
      ...resolveRuntimeWorkerArgv(resolveRuntimeWorkerUrl(cliRecoveryEntrypoints.cli), "node"),
      ...args,
    ],
    env,
    maxBuffer: 4 * 1024 * 1024,
    timeoutMs: 30_000,
  });
}

describe("mcp probe process exit", () => {
  it("prints named JSON diagnostics before exiting nonzero", async () => {
    const home = await createTempHome();
    const configPath = await writeConfig(home, {
      broken: { command: path.join(home, "missing-mcp-server") },
    });

    const result = await runProbe(home, ["mcp", "probe", "broken", "--json"]);
    const failure = formatCliProcessFailure({ reason: "MCP probe child failed", ...result });

    expect(result.signal, failure).toBeNull();
    expect(result.code, failure).toBe(1);
    const output = JSON.parse(result.stdout) as {
      diagnostics: Array<{ message: string; serverName: string }>;
      servers: Record<string, unknown>;
    };
    expect(output.servers).toEqual({});
    expect(output.diagnostics).toEqual([expect.objectContaining({ serverName: "broken" })]);
    expect(result.stderr).toContain(`MCP check failed for "broken" in ${configPath}:`);
  });

  it.for(["recover", "deadline", "refused"] as const)(
    "reports initialize rate-limit %s through the Node CLI",
    async (scenario, context) => {
      const home = await createTempHome();
      const server = new McpServer({ name: "rate-limit-proof", version: "1" });
      const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: randomUUID });
      server.registerTool("echo", { description: "Return fixture text" }, async () => ({
        content: [{ type: "text", text: "connected" }],
      }));
      context.onTestFinished(() => server.close());
      await server.connect(transport);
      const requests: Array<{ method: string; status: number; elapsedMs: number }> = [];
      const errors: unknown[] = [];
      let initializes = 0;
      const started = performance.now();
      const listener = await reserveTestPortListener({
        offsets: [0],
        createListener: () =>
          http.createServer((request, response) => {
            void (async () => {
              const message =
                request.method === "POST"
                  ? ((await json(request)) as { method?: string })
                  : undefined;
              const entry = {
                method: message?.method ?? request.method ?? "unknown",
                status: 0,
                elapsedMs: Math.round(performance.now() - started),
              };
              requests.push(entry);
              response.once("finish", () => {
                entry.status = response.statusCode;
              });
              if (message?.method === "server/discover") {
                response.writeHead(400).end("legacy MCP fixture");
                return;
              }
              if (message?.method === "initialize") {
                initializes += 1;
                if (initializes === 1) {
                  response
                    .writeHead(429, { "Retry-After": scenario === "deadline" ? "60" : "2" })
                    .end("rate limited");
                  return;
                }
                if (scenario === "refused") {
                  response.writeHead(403).end("fixture refused initialization");
                  return;
                }
              }
              await transport.handleRequest(request, response, message);
            })().catch((error: unknown) => {
              errors.push(error);
              response.writeHead(500).end();
            });
          }),
      });
      context.onTestFinished(async () => {
        listener.listener.closeAllConnections();
        try {
          await listener.releaseListener();
        } finally {
          await listener.claim.release();
        }
      });
      const url = `http://127.0.0.1:${listener.claim.port}/mcp`;
      await writeConfig(home, {
        limited: {
          transport: "streamable-http",
          url,
          connectionTimeoutMs: scenario === "deadline" ? 3_000 : 10_000,
        },
      });

      const result = await runProbe(home, ["mcp", "probe", "limited", "--json"]);
      const completedAt = performance.now() - started;
      const sanitize = (text: string) =>
        text.replaceAll(home, "<state>").replaceAll(new URL(url).origin, "<mcp>");
      console.info(
        JSON.stringify({
          scenario,
          runtime: "Node",
          code: result.code,
          stdout: sanitize(result.stdout),
          stderr: sanitize(result.stderr),
          requests,
        }),
      );
      const failure = formatCliProcessFailure({
        reason: `MCP ${scenario} proof failed`,
        ...result,
      });
      expect(errors, failure).toEqual([]);
      expect(result.signal, failure).toBeNull();
      const attempts = requests.filter(({ method }) => method === "initialize");
      expect(attempts.map(({ status }) => status)).toEqual(
        scenario === "recover" ? [429, 200] : scenario === "deadline" ? [429] : [429, 403],
      );
      const firstAttempt = expectDefined(attempts[0], "first initialize request");
      if (scenario === "deadline") {
        expect(completedAt - firstAttempt.elapsedMs).toBeGreaterThanOrEqual(2_500);
        expect(completedAt - firstAttempt.elapsedMs).toBeLessThan(6_000);
      } else {
        const secondAttempt = expectDefined(attempts[1], "second initialize request");
        expect(secondAttempt.elapsedMs - firstAttempt.elapsedMs).toBeGreaterThanOrEqual(1_900);
      }
      const output = JSON.parse(result.stdout) as {
        diagnostics: Array<{ message: string; serverName: string }>;
        servers: Record<string, { tools: number }>;
        tools: string[];
      };
      if (scenario === "recover") {
        expect(result.code, failure).toBe(0);
        expect(initializes, failure).toBe(2);
        expect(output.diagnostics).toEqual([]);
        expect(output.servers.limited).toMatchObject({ tools: 1 });
        expect(output.tools).toHaveLength(1);
        expect(requests.map(({ method }) => method)).toContain("tools/list");
        expect(requests.find(({ method }) => method === "tools/list")?.status).toBe(200);
      } else {
        expect(result.code, failure).toBe(1);
        expect(initializes, failure).toBe(scenario === "deadline" ? 1 : 2);
        expect(output.servers).toEqual({});
        expect(output.tools).toEqual([]);
        expect(output.diagnostics).toEqual([expect.objectContaining({ serverName: "limited" })]);
        expect(result.stderr).toContain('MCP check failed for "limited"');
        expect(output.diagnostics[0]?.message).toMatch(
          scenario === "deadline" ? /initialization rate limited \(HTTP 429\)/i : /403|refused/i,
        );
        if (scenario === "deadline") {
          expect(output.diagnostics[0]?.message).toMatch(/retry after /i);
        }
        expect(requests.map(({ method }) => method)).not.toContain("tools/list");
      }
    },
  );
});

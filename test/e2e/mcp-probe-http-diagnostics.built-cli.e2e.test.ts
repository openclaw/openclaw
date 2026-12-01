import fs from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  getCliProcessTestTimeout,
  runCliProcessChild,
} from "../../src/cli/cli-process-child.test-helpers.js";
import { reserveTestPortListener } from "../../src/test-utils/port-claims.js";
import { readRequestText, respondJson } from "../helpers/gateway-integration-fixtures.js";
import { runQaGatewayFixture } from "../helpers/qa-gateway-cleanup.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const childTimeoutMs = 20_000;

it(
  "reports a failed MCP HTTP status without the upstream body and rediscovers after recovery",
  { timeout: getCliProcessTestTimeout(childTimeoutMs, childTimeoutMs) },
  async () => {
    const upstreamBody = "synthetic upstream maintenance details";
    let available = false;
    const { claim, releaseListener } = await reserveTestPortListener({
      offsets: [0],
      createListener: () =>
        createServer((request, response) => {
          if (request.method !== "POST" || request.url !== "/mcp") {
            response.writeHead(405).end();
            return;
          }
          if (!available) {
            response.writeHead(503).end(upstreamBody);
            return;
          }
          void readRequestText(request)
            .then((body) => {
              const rpc = JSON.parse(body) as {
                id?: number | string;
                method: string;
                params?: { protocolVersion: string };
              };
              if (rpc.method === "notifications/initialized") {
                response.writeHead(202).end();
                return;
              }
              const result =
                rpc.method === "initialize"
                  ? {
                      protocolVersion: rpc.params?.protocolVersion,
                      capabilities: { tools: {} },
                      serverInfo: { name: "fixture", version: "1.0.0" },
                    }
                  : rpc.method === "tools/list"
                    ? { tools: [{ name: "fixture_echo", inputSchema: { type: "object" } }] }
                    : undefined;
              respondJson(response, {
                jsonrpc: "2.0",
                id: rpc.id,
                ...(result ? { result } : { error: { code: -32601, message: "Method not found" } }),
              });
            })
            .catch(() => response.destroy());
        }),
    });

    await runQaGatewayFixture(
      async () => {
        const home = tempDirs.make("openclaw-mcp-probe-http-");
        const config = path.join(home, "openclaw.json");
        const serverUrl = `http://127.0.0.1:${claim.port}/mcp`;
        await fs.writeFile(
          config,
          JSON.stringify({
            mcp: { servers: { fixture: { url: serverUrl, transport: "streamable-http" } } },
          }),
        );
        const probe = () =>
          runCliProcessChild({
            nodeArgs: [path.resolve("openclaw.mjs"), "mcp", "probe", "fixture", "--json"],
            cwd: home,
            env: {
              PATH: path.dirname(process.execPath),
              HOME: home,
              USERPROFILE: home,
              OPENCLAW_HOME: home,
              OPENCLAW_CONFIG_PATH: config,
              OPENCLAW_STATE_DIR: path.join(home, "state"),
              OPENCLAW_NO_RESPAWN: "1",
              NODE_DISABLE_COMPILE_CACHE: "1",
              NO_COLOR: "1",
            },
            timeoutMs: childTimeoutMs,
          });

        const failed = await probe();
        const diagnostic = "Error POSTing to endpoint (HTTP 503): [redacted response body]";
        expect(failed.signal).toBeNull();
        expect(failed.code, failed.stderr).toBe(1);
        expect(failed.stdout + failed.stderr).not.toContain(upstreamBody);
        expect(JSON.parse(failed.stdout)).toMatchObject({
          servers: {},
          tools: [],
          diagnostics: [{ serverName: "fixture", message: diagnostic }],
        });
        expect(failed.stderr).toContain(diagnostic);

        available = true;
        const recovered = await probe();
        expect(recovered.signal).toBeNull();
        expect(recovered.code, recovered.stderr).toBe(0);
        expect(JSON.parse(recovered.stdout)).toMatchObject({
          servers: { fixture: { tools: 1 } },
          tools: ["fixture__fixture_echo"],
          diagnostics: [],
        });
      },
      releaseListener,
      claim.release,
    );
  },
);

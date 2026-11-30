import "../src/test-utils/prepare-compiled-subprocesses.js";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { createServer } from "node:https";
import path from "node:path";
import { promisify } from "node:util";
import { withTempHome } from "openclaw/plugin-sdk/test-env";
import { expect, it } from "vitest";
import { resolveNodeCompilerArgs } from "../scripts/lib/vitest-node-args.mts";
import { resolveSystemBin } from "../src/infra/resolve-system-bin.js";
import { ensureDebugProxyCa, generateLocalProxyLeaf } from "../src/proxy-capture/ca.js";
import { createDebugProxyCaptureReaderAsync } from "../src/proxy-capture/store-readonly.async.js";
import { resolveTestNodeExecPath } from "../src/test-utils/node-process.js";
import {
  closeHttpServer,
  listenLoopback,
  readRequestText,
} from "./helpers/gateway-integration-fixtures.js";
import { writeOpenAiResponsesText } from "./helpers/openai-responses-sse.js";

it.skipIf(!resolveSystemBin("openssl"))(
  "proxy run sends a Responses POST and retains its redacted JSON in the parent",
  async () => {
    await withTempHome(async (home) => {
      const certDir = path.join(home, "fixture-tls");
      const ca = await ensureDebugProxyCa(certDir);
      const tls = await generateLocalProxyLeaf({ certDir, ca, hostname: "127.0.0.1" });
      // Exercise the existing per-exchange redaction for short header credentials.
      const key = "Z9xQ7";
      const marker = "capture-proof-marker";
      const requests: Array<{
        method?: string;
        url?: string;
        authorization?: string;
        body: string;
      }> = [];
      const server = createServer(tls, (request, response) => {
        void readRequestText(request)
          .then((body) => {
            requests.push({
              method: request.method,
              url: request.url,
              authorization: request.headers.authorization,
              body,
            });
            writeOpenAiResponsesText(response, {
              text: "synthetic success",
              messageId: "msg_fixture",
              responseId: "resp_fixture",
            });
          })
          .catch(() => response.destroy());
      });
      try {
        const origin = await listenLoopback(server, "https");
        const configPath = path.join(home, "openclaw.json");
        const parent = path.join(home, "parent");
        const child = path.join(home, "child");
        await fs.writeFile(
          configPath,
          JSON.stringify({
            agents: {
              defaults: {
                model: { primary: "fixture/fixture" },
                workspace: path.join(home, "workspace"),
                skipBootstrap: true,
              },
            },
            models: {
              providers: {
                fixture: {
                  api: "openai-responses",
                  apiKey: key,
                  baseUrl: origin + "/v1",
                  models: [{ id: "fixture", name: "Fixture" }],
                },
              },
            },
          }),
        );
        const env = {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          HOME: home,
          USERPROFILE: home,
          OPENCLAW_STATE_DIR: parent,
          OPENCLAW_CONFIG_PATH: configPath,
          NODE_EXTRA_CA_CERTS: ca.certPath,
        };
        const node = resolveTestNodeExecPath();
        const nodeArgs = resolveNodeCompilerArgs(env);
        const cli = path.resolve("openclaw.mjs");
        const run = (args: string[]) =>
          promisify(execFile)(node, [...nodeArgs, cli, ...args], { env, timeout: 30_000 });
        // Change only the wrapped child's state root, before starting its real CLI.
        const childEnv =
          "data:text/javascript," +
          encodeURIComponent("process.env.OPENCLAW_STATE_DIR = " + JSON.stringify(child));
        const result = await run([
          "proxy",
          "run",
          "--",
          node,
          ...nodeArgs,
          "--import",
          childEnv,
          cli,
          "agent",
          "--local",
          "--agent",
          "main",
          "--session-id",
          "proxy-e2e",
          "--message",
          marker + " " + key,
          "--thinking",
          "off",
          "--timeout",
          "10",
          "--json",
        ]);
        expect(result.stdout).toContain("synthetic success");
        expect(requests).toEqual([
          {
            method: "POST",
            url: "/v1/responses",
            authorization: "Bearer " + key,
            body: expect.any(String),
          },
        ]);
        const [posted] = requests;
        if (!posted) {
          throw new Error("The synthetic provider did not receive a request");
        }
        const sent = JSON.parse(posted.body);
        expect(sent).toMatchObject({ model: "fixture", stream: true });
        expect(JSON.stringify(sent.input)).toContain(marker + " " + key);
        const sessions = JSON.parse((await run(["proxy", "sessions", "--json"])).stdout).sessions;
        expect(sessions).toEqual([
          expect.objectContaining({ mode: "proxy-run", endedAt: expect.any(Number) }),
        ]);
        const reader = createDebugProxyCaptureReaderAsync({ env });
        const events = await reader.getSessionEvents(sessions[0].id);
        expect(events.some((event) => event.kind === "connect")).toBe(false);
        const captured = events.find(
          (event) => event.kind === "request" && event.path === "/v1/responses",
        );
        expect(captured).toMatchObject({
          method: "POST",
          dataBlobId: expect.any(String),
          headersJson: expect.any(String),
        });
        expect(JSON.parse(String(captured?.headersJson)).authorization).toBe("[REDACTED]");
        const blob = (await run(["proxy", "blob", "--id", String(captured?.dataBlobId)])).stdout;
        expect(JSON.parse(blob)).toEqual(JSON.parse(posted.body.replaceAll(key, "***")));
        expect(blob).not.toContain(key);
      } finally {
        await closeHttpServer(server);
      }
    });
  },
  45_000,
);

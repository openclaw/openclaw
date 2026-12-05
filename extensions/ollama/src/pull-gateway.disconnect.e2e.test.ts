import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { GatewayClient } from "openclaw/plugin-sdk/gateway-runtime";
import { acquireTestPortBlock, stopChildProcess, withServer } from "openclaw/plugin-sdk/test-env";
import { createOpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { expect, it, onTestFinished, vi } from "vitest";
import {
  OLLAMA_PULL_CANCEL_METHOD,
  OLLAMA_PULL_PROGRESS_EVENT,
  OLLAMA_PULL_START_METHOD,
} from "./pull-gateway.js";

const STARTUP_TIMEOUT_MS = 60_000;
// The disconnect must stop the download well inside this bound.
const DISCONNECT_BOUND_MS = 5_000;
const PULL_ID = "pull-disconnect-e2e";

// A pull stays open until its server finishes, and an admitted plugin method outlives its
// WebSocket. This proves the plugin still closes its request when the requester drops (Ollama)
// or presses stop (llmman, whose server may keep downloading, so the outcome is "detached").
// A dropped requester cannot read its own outcome, so llmman covers the cancel path.
const CASES = [
  { provider: "ollama", stop: "drop", model: "gemma4:e4b" },
  { provider: "llmman", stop: "cancel", model: "qwen3.8" },
] as const;

it.each(CASES)(
  "closes the server request when a $provider pull stops by $stop",
  { timeout: 90_000 },
  async ({ provider, stop, model }) => {
    let pulls = 0;
    const firstPullClosed = Promise.withResolvers<void>();
    let finishNext = false;
    await withServer(
      (request, response) => {
        response.setHeader("content-type", "application/json");
        if (request.url !== "/api/pull") {
          response.end(JSON.stringify({ models: [] }));
          return;
        }
        pulls += 1;
        if (pulls === 1) {
          response.once("close", () => firstPullClosed.resolve());
        }
        request.resume();
        const line = (entry: unknown) => response.write(`${JSON.stringify(entry)}\n`);
        if (finishNext) {
          line({ status: "success" });
          response.end();
          return;
        }
        // Slow progress that never finishes: only a client disconnect ends it.
        let completed = 0;
        line({ status: "pulling aaaa", total: 1_000_000, completed });
        const timer = setInterval(() => {
          completed += 100;
          line({ status: "pulling aaaa", total: 1_000_000, completed });
        }, 50);
        response.once("close", () => clearInterval(timer));
      },
      async (baseUrl) => {
        const state = await createOpenClawTestState({
          label: `${provider}-pull-${stop}-e2e`,
          layout: "home",
        });
        const portClaim = await acquireTestPortBlock({ offsets: [0] });
        onTestFinished(portClaim.release);
        const gatewayPort = portClaim.port;
        const gatewayToken = `ollama-pull-e2e-${randomUUID()}`;
        const logs: string[] = [];
        const clients: GatewayClient[] = [];
        let gateway: ChildProcessWithoutNullStreams | undefined;
        try {
          await state.writeConfig({
            cron: { enabled: false },
            gateway: {
              mode: "local",
              port: gatewayPort,
              bind: "loopback",
              auth: { mode: "token", token: gatewayToken },
              controlUi: { enabled: false },
            },
            plugins: { allow: ["ollama"] },
            agents: { defaults: { skipBootstrap: true } },
            models: {
              providers:
                provider === "ollama"
                  ? { ollama: { api: "ollama", baseUrl, models: [] } }
                  : { llmman: { api: "openai-completions", baseUrl: `${baseUrl}/v1`, models: [] } },
            },
          });
          const gatewayEntry =
            process.env.OPENCLAW_E2E_USE_PREBUILT_DIST === "1"
              ? ["dist/entry.js"]
              : ["--import", "tsx", "src/entry.ts"];
          gateway = spawn(process.execPath, [...gatewayEntry, "gateway", "--allow-unconfigured"], {
            cwd: process.cwd(),
            stdio: "pipe",
            env: {
              ...state.env,
              OPENCLAW_BUNDLED_PLUGINS_DIR: path.join(process.cwd(), "extensions"),
              OPENCLAW_GATEWAY_TOKEN: gatewayToken,
              OPENCLAW_GATEWAY_PORT: String(gatewayPort),
              OPENCLAW_CLI: "1",
              OPENCLAW_DISABLE_BUNDLED_PLUGINS: "0",
              OPENCLAW_NO_RESPAWN: "1",
              OPENCLAW_TEST_FAST: "1",
              OPENCLAW_SKIP_CHANNELS: "1",
              OPENCLAW_SKIP_PROVIDERS: "0",
              OPENCLAW_SKIP_GMAIL_WATCHER: "1",
              OPENCLAW_SKIP_CRON: "1",
              OPENCLAW_SKIP_BROWSER_CONTROL_SERVER: "1",
              OPENCLAW_SKIP_CANVAS_HOST: "1",
              OPENCLAW_SKIP_STARTUP_MODEL_PREWARM: "1",
              OPENCLAW_TEST_TRUST_BUNDLED_PLUGINS_DIR: "1",
            },
          });
          const appendLog = (chunk: string) => {
            logs.push(chunk);
            if (logs.length > 32) {
              logs.shift();
            }
          };
          for (const stream of [gateway.stdout, gateway.stderr]) {
            stream.setEncoding("utf8");
            stream.on("data", appendLog);
          }
          gateway.once("error", (error) => appendLog(error.message));

          const firstProgress = Promise.withResolvers<void>();
          async function connect(
            onEvent?: ConstructorParameters<typeof GatewayClient>[0]["onEvent"],
          ) {
            const { promise, resolve, reject } = Promise.withResolvers<GatewayClient>();
            const client = new GatewayClient({
              url: `ws://127.0.0.1:${gatewayPort}`,
              token: gatewayToken,
              role: "operator",
              clientName: "test",
              clientDisplayName: "ollama-pull-disconnect-e2e",
              clientVersion: "1.0.0",
              platform: process.platform,
              mode: "test",
              scopes: ["operator.admin"],
              requestTimeoutMs: 20_000,
              onEvent,
              onHelloOk: () => resolve(client),
              onConnectError: reject,
              onClose: (code, reason) => reject(new Error(`Gateway closed (${code}): ${reason}`)),
            });
            clients.push(client);
            const timer = setTimeout(
              () => reject(new Error("Gateway client connection timed out")),
              5_000,
            );
            timer.unref();
            client.start();
            try {
              return await promise;
            } catch (error) {
              client.stop();
              throw error;
            } finally {
              clearTimeout(timer);
            }
          }
          // An authenticated hello proves readiness more strongly than /healthz.
          const requester = await vi.waitFor(
            () =>
              connect((event) => {
                if (event.event === OLLAMA_PULL_PROGRESS_EVENT) {
                  firstProgress.resolve();
                }
              }),
            { timeout: STARTUP_TIMEOUT_MS, interval: 250 },
          );
          // The handshake can finish before plugin methods register; cancel is a harmless probe.
          await vi.waitFor(
            () => requester.request(OLLAMA_PULL_CANCEL_METHOD, { pullId: "readiness-probe" }),
            { timeout: STARTUP_TIMEOUT_MS, interval: 250 },
          );

          const started = requester
            .request(OLLAMA_PULL_START_METHOD, { pullId: PULL_ID, provider, model })
            .catch(() => undefined);
          await firstProgress.promise;
          expect(pulls).toBe(1);

          if (stop === "drop") {
            // Drop the requester's WebSocket while the download is still streaming.
            await requester.stopAndWait({ timeoutMs: 1_000 });
            await started;
          } else {
            await requester.request(OLLAMA_PULL_CANCEL_METHOD, { pullId: PULL_ID });
            expect(await started).toMatchObject({ outcome: "detached", provider, model });
          }

          const timeout = Symbol("timeout");
          const stopped = await Promise.race([
            firstPullClosed.promise.then(() => "closed" as const),
            new Promise<typeof timeout>((resolve) => {
              setTimeout(() => resolve(timeout), DISCONNECT_BOUND_MS).unref();
            }),
          ]);
          expect(stopped, "fake server saw its /api/pull connection close").toBe("closed");

          // The pull is no longer active: its id can start again from a new connection.
          finishNext = true;
          const next = await connect();
          const outcome = await vi.waitFor(
            () => next.request(OLLAMA_PULL_START_METHOD, { pullId: PULL_ID, provider, model }),
            { timeout: DISCONNECT_BOUND_MS, interval: 100 },
          );
          expect(outcome).toMatchObject({ outcome: "succeeded", provider });
          expect(pulls).toBe(2);
        } catch (error) {
          throw new Error(`${provider} pull ${stop} Gateway failed:\n${logs.join("")}`, {
            cause: error,
          });
        } finally {
          await Promise.allSettled(
            clients.map((client) => client.stopAndWait({ timeoutMs: 1_000 })),
          );
          if (gateway) {
            await stopChildProcess(gateway, 2_000).catch(async (error: unknown) => {
              await state.restoreEnv();
              throw error;
            });
          }
          await state.cleanup();
        }
      },
    );
  },
);

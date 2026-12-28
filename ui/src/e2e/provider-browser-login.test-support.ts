import { once } from "node:events";
import fs from "node:fs/promises";
import { createServer } from "node:https";
import { createServer as createTcpServer } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Page } from "playwright";
import { expect } from "vitest";
import type { OpenClawConfig } from "../../../src/config/types.openclaw.ts";
import {
  PROXY_FIXTURE_CERTIFICATE,
  PROXY_FIXTURE_KEY,
} from "../../../src/test-helpers/proxy-tls-fixture.ts";
import { reserveTestPortListener } from "../../../src/test-utils/port-claims.ts";
import {
  createOpenClawTestInstance,
  type OpenClawTestInstance,
} from "../../../test/helpers/openclaw-test-instance.ts";
import { runQaGatewayFixture } from "../../../test/helpers/qa-gateway-cleanup.ts";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.ts";

export const loginProvider = "browser-login-fixture";
const loginCredential = "synthetic-browser-login-key";
export const loginOrigin = "https://files.proxy.test";

export const loginSessionKey = "agent:main:browser-login";
export const loginHistoryMarker = "Existing fixture history.";

type ProviderBrowserLoginBootstrap = (context: {
  instance: OpenClawTestInstance;
  startCandidate: () => Promise<void>;
  seedConversation: () => Promise<void>;
}) => Promise<void>;

export type ProviderBrowserLoginOptions = {
  savedModelAccess?: string;
  cwd?: string;
  entrypoint?: string[];
  bootstrap?: ProviderBrowserLoginBootstrap;
  firstRun?: boolean;
  beforeModelListing?: () => Promise<void>;
  agents?: OpenClawConfig["agents"];
};

export const localModelName = "Local fixture model";

export async function startProviderBrowserLoginFixture(options: ProviderBrowserLoginOptions = {}) {
  const instance = await createOpenClawTestInstance({
    name: "provider-browser-login",
    cwd: options.cwd,
    entrypoint: options.entrypoint,
    env: {
      VITEST: "1",
      OPENCLAW_DISABLE_BONJOUR: "1",
      OPENCLAW_TAILNET_DNS: "files.proxy.test",
      OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
      OPENCLAW_SKIP_PROVIDERS: undefined,
    },
  });
  const root = instance.state.path("browser-login-fixture");
  const certPath = path.join(root, "certificate.pem");
  const keyPath = path.join(root, "key.pem");
  const edgeConfig = path.join(root, "edge.json");
  const edgeReceipt = path.join(root, "edge-receipt.json");
  const authorizations: Array<{ state: string; redirect: string }> = [];
  const codes = new Map<string, string>();
  const requests: string[] = [];
  const loginAgents: string[] = [];
  let edgeReservation: Awaited<ReturnType<typeof reserveTestPortListener>> | undefined;
  const provider = createServer(
    { key: PROXY_FIXTURE_KEY, cert: PROXY_FIXTURE_CERTIFICATE },
    (request, response) => {
      void (async () => {
        try {
          const url = new URL(request.url ?? "/", "https://provider.fixture");
          requests.push(url.pathname);
          const json = (value: unknown) => {
            response.setHeader("Content-Type", "application/json");
            response.end(JSON.stringify(value));
          };
          if (url.pathname === "/authorize") {
            const state = url.searchParams.get("state");
            const redirect = url.searchParams.get("redirect_uri");
            if (!state || !redirect || new URL(redirect).origin !== loginOrigin) {
              return response.writeHead(400).end("Unexpected callback origin");
            }
            authorizations.push({ state, redirect });
            loginAgents.push(url.searchParams.get("agent") ?? "");
            response.setHeader("Content-Type", "text/html; charset=utf-8");
            return response.end(
              `<!doctype html><title>Fixture provider</title><h1>Authorize fixture account</h1><form action="/complete"><input type="hidden" name="state" value="${state}"><button>Approve sign-in</button></form>`,
            );
          }
          if (url.pathname === "/complete") {
            const state = url.searchParams.get("state");
            const authorization = authorizations.find((entry) => entry.state === state);
            if (!authorization) {
              return response.writeHead(400).end();
            }
            const code = `fixture-code-${authorizations.length}`;
            codes.set(code, authorization.state);
            const callback = new URL(authorization.redirect);
            callback.searchParams.set("state", authorization.state);
            callback.searchParams.set("code", code);
            return response.writeHead(302, { Location: callback.href }).end();
          }
          if (url.pathname === "/token") {
            let body = "";
            for await (const chunk of request) {
              body += chunk.toString();
            }
            const { code, state } = JSON.parse(body);
            if (
              typeof code !== "string" ||
              typeof state !== "string" ||
              codes.get(code) !== state
            ) {
              return response.writeHead(401).end();
            }
            codes.delete(code);
            return json({ key: loginCredential });
          }
          const savedListing =
            url.pathname === "/models" &&
            options.savedModelAccess &&
            request.headers.authorization === `Bearer ${options.savedModelAccess}`;
          if (!savedListing && request.headers.authorization !== `Bearer ${loginCredential}`) {
            return response.writeHead(401).end();
          }
          if (url.pathname === "/models") {
            await options.beforeModelListing?.();
            json([
              {
                id: "ready",
                name: "Signed-in fixture model",
                reasoning: false,
                input: ["text"],
                contextWindow: 32768,
                maxTokens: 4096,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              },
            ]);
          } else if (url.pathname === "/chat/completions") {
            response.setHeader("Content-Type", "text/event-stream");
            response.end(
              [
                {
                  delta: { role: "assistant", content: "Signed-in fixture reply" },
                  finish_reason: null,
                },
                { delta: {}, finish_reason: "stop" },
              ]
                .map(
                  (choice) =>
                    `data: ${JSON.stringify({
                      id: "fixture-reply",
                      object: "chat.completion.chunk",
                      created: 1,
                      model: "ready",
                      choices: [{ index: 0, ...choice }],
                    })}\n\n`,
                )
                .join("") + "data: [DONE]\n\n",
            );
          } else {
            response.setHeader("Content-Type", "application/json");
            response.writeHead(404).end();
          }
        } catch (error) {
          console.error("Provider browser login fixture failed", error);
          if (!response.headersSent) {
            response.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
          }
          response.end("Provider browser login fixture failed");
        }
      })();
    },
  );
  const close = async () => {
    await runQaGatewayFixture(
      () => instance.stopGateway(),
      async () => {
        provider.closeAllConnections();
        if (provider.listening) {
          await new Promise<void>((resolve, reject) => {
            provider.close((error) => (error ? reject(error) : resolve()));
          });
        }
      },
      () => instance.cleanup(),
      () => (edgeReservation?.listener.listening ? edgeReservation.releaseListener() : undefined),
      () => edgeReservation?.claim.release(),
    );
  };
  try {
    await fs.mkdir(root);
    const reservation = await reserveTestPortListener({
      offsets: [0],
      createListener: createTcpServer,
    });
    edgeReservation = reservation;
    const edgePort = reservation.claim.port;
    await fs.writeFile(certPath, PROXY_FIXTURE_CERTIFICATE);
    await fs.writeFile(keyPath, PROXY_FIXTURE_KEY, { mode: 0o600 });
    const shim = fileURLToPath(
      new URL("../../../test/fixtures/tailscale-browser-login-fixture.mjs", import.meta.url),
    );
    await fs.access(shim, fs.constants.X_OK);
    await fs.writeFile(
      edgeConfig,
      JSON.stringify({
        hostname: "files.proxy.test",
        port: edgePort,
        certPath,
        keyPath,
        receiptPath: edgeReceipt,
      }),
    );
    provider.listen(0, "127.0.0.1");
    await once(provider, "listening");
    const address = provider.address();
    if (!address || typeof address === "string") {
      throw new Error("Provider fixture did not bind TCP");
    }
    const providerOrigin = `https://127.0.0.1:${address.port}`;
    const pluginDir = path.join(root, "plugin");
    await fs.cp(
      fileURLToPath(new URL("../../../test/fixtures/provider-browser-login", import.meta.url)),
      pluginDir,
      { recursive: true },
    );
    const startCandidate = async () => {
      Object.assign(instance.env, {
        OPENCLAW_TEST_TAILSCALE_BINARY: shim,
        OPENCLAW_TEST_TAILSCALE_FIXTURE_MARKER: edgeConfig,
        NODE_EXTRA_CA_CERTS: certPath,
      });
      const config: OpenClawConfig = JSON.parse(await fs.readFile(instance.configPath, "utf8"));
      await instance.state.writeConfig({
        ...config,
        gateway: {
          ...config.gateway,
          tailscale: { mode: "serve" },
          auth: { ...config.gateway?.auth, allowTailscale: false },
          controlUi: { enabled: true, allowedOrigins: [loginOrigin] },
        },
        agents: {
          ownership: "explicit",
          entries: { main: {} },
          defaults: options.firstRun
            ? {}
            : {
                model: `${loginProvider}/ready`,
                modelPolicy: { allow: [`${loginProvider}/*`] },
              },
          ...options.agents,
        },
        models: {
          catalogRefresh: { enabled: false },
          ...(options.firstRun
            ? {
                providers: {
                  "local-fixture": {
                    baseUrl: providerOrigin,
                    api: "openai-completions",
                    apiKey: "local-fixture-key",
                    models: [
                      {
                        id: "local",
                        name: localModelName,
                        reasoning: false,
                        input: ["text"],
                        contextWindow: 32768,
                        maxTokens: 4096,
                        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                      },
                    ],
                  },
                },
              }
            : {}),
        },
        cron: { enabled: false },
        logging: { file: path.join(root, "gateway-file.log") },
        plugins: {
          allow: [loginProvider],
          load: { paths: [pluginDir] },
          entries: { [loginProvider]: { enabled: true, config: { origin: providerOrigin } } },
          slots: { memory: "none" },
        },
      });
      if (reservation.listener.listening) {
        await reservation.releaseListener();
      }
      await instance.startGateway();
      await fs.access(edgeReceipt);
    };
    const seedConversation = async () => {
      const call = async (method: string, params: Record<string, unknown>) => {
        const result = await instance.cli([
          "gateway",
          "call",
          method,
          "--json",
          "--params",
          JSON.stringify(params),
        ]);
        if (result.code !== 0) {
          throw new Error(`${method} failed: ${result.stderr}`);
        }
      };
      await call("sessions.create", {
        key: loginSessionKey,
        agentId: "main",
        label: "Existing fixture conversation",
      });
      await call("chat.inject", { sessionKey: loginSessionKey, message: loginHistoryMarker });
    };
    if (options.bootstrap) {
      await options.bootstrap({ instance, startCandidate, seedConversation });
    } else {
      await startCandidate();
      await seedConversation();
    }
    return {
      instance,
      baseUrl: `${loginOrigin}/`,
      edgePort,
      requests,
      loginAgents,
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

export async function connectPairedGateway(
  page: Page,
  instance: OpenClawTestInstance,
): Promise<void> {
  const secret = page.getByLabel("Gateway secret", { exact: true });
  await secret.waitFor();
  await secret.fill(instance.gatewayToken);
  await page.locator(".login-gate__connect").click();
  await page.locator('[data-kind="pairing-required"]').waitFor();
  const devices = await instance.cli(["devices", "list", "--json"]);
  expect(devices.code, devices.stderr).toBe(0);
  const pending = JSON.parse(devices.stdout).pending;
  expect(pending).toHaveLength(1);
  const approved = await instance.cli(["devices", "approve", pending[0].requestId]);
  expect(approved.code, approved.stderr).toBe(0);
  await waitForControlUiGatewayReady(page);
}

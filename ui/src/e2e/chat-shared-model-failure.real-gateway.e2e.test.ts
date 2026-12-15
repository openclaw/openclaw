import { writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { buffer } from "node:stream/consumers";
import { expect, it } from "vitest";
import { buildControlUiSessionEntryUrl } from "../../../src/gateway/control-ui-session-entry-path.js";
import { reserveTestPortListener } from "../../../src/test-utils/port-claims.js";
import {
  createOpenClawTestInstance,
  type OpenClawTestInstance,
} from "../../../test/helpers/openclaw-test-instance.js";
import { createControlUiE2eArtifactDir } from "../test-helpers/control-ui-e2e-artifacts.js";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.js";
import { controlUiSessionUrl } from "../test-helpers/control-ui-e2e.js";
import { pairFixture } from "./chat-lifecycle.test-support.js";
import { callGateway } from "./chat-real-gateway.test-support.js";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.js";

let instance: OpenClawTestInstance;
let inferenceRequests = 0;
let webhookUrl: string;
const deliveries: string[] = [];
const reason = "fixture does not support Ultrafast. Choose a supported speed.";
const suite = createControlUiE2eSuite({
  name: "Shared and scheduled model failure reasons",
  startServerBeforeBrowser: true,
  async startServer() {
    const upstream = await reserveTestPortListener({
      offsets: [0],
      createListener: () =>
        createServer((request, response) => {
          void buffer(request).then((body) => {
            if (request.url === "/delivery") {
              deliveries.push(body.toString());
              response.writeHead(200).end("ok");
              return;
            }
            if (request.method === "POST") {
              inferenceRequests += 1;
            }
            response.writeHead(200, { "content-type": "application/json" });
            response.end(JSON.stringify({ data: [] }));
          });
        }),
    });
    const local = `http://127.0.0.1:${upstream.claim.port}`;
    webhookUrl = `${local}/delivery`;
    const dir = createControlUiE2eArtifactDir("shared-model-failure");
    const preload = path.join(dir, "provider-network-fixture.cjs");
    await writeFile(
      preload,
      `const undici = require(${JSON.stringify(createRequire(import.meta.url).resolve("undici/index.js"))});
const dispatcher = new undici.Agent();
globalThis.fetch = (input, init) => { const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url); if (url.hostname === "api.openai.com") { const target = ${JSON.stringify(local)} + url.pathname + url.search; return undici.fetch(target, { ...init, dispatcher }); } if (url.hostname === "127.0.0.1" || url.hostname === "localhost") return undici.fetch(input, { ...init, dispatcher }); throw new Error("External network forbidden in model failure fixture"); };
globalThis.fetch.mock = {};
globalThis.__OPENCLAW_TEST_UNDICI_RUNTIME_DEPS__ = { ...undici, fetch: globalThis.fetch };
`,
    );
    instance = await createOpenClawTestInstance({
      name: "shared-model-failure",
      entrypoint: [process.env.OPENCLAW_E2E_FAILURE_ENTRYPOINT ?? "dist/index.js"],
      env: {
        OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
        VITEST: undefined,
        NODE_OPTIONS: (process.env.NODE_OPTIONS ?? "") + " --require=" + preload,
      },
      config: {
        update: { checkOnStart: false },
        gateway: { controlUi: { enabled: true } },
        cron: { enabled: false, webhookSsrfPolicy: { allowedHostnames: ["127.0.0.1"] } },
        browser: { enabled: false },
        memory: { search: { enabled: false } },
        agents: {
          defaults: {
            model: "openai/fixture",
            utilityModel: "",
            modelPolicy: { allow: ["openai/fixture"] },
            models: {
              "openai/fixture": {
                agentRuntime: { id: "openclaw" },
                params: { transport: "sse", serviceTier: "ultrafast" },
              },
            },
          },
        },
        plugins: { allow: ["openai"], entries: { codex: { enabled: false } } },
        models: {
          catalogRefresh: { enabled: false },
          providers: {
            openai: {
              api: "openai-responses",
              apiKey: "fixture-key",
              baseUrl: "https://api.openai.com/v1",
              models: [
                { id: "fixture", name: "Fixture", compat: { supportedServiceTiers: ["default"] } },
              ],
            },
          },
        },
      },
    });
    const close = async () => {
      try {
        await instance.cleanup();
      } finally {
        upstream.listener.closeAllConnections();
        await upstream.releaseListener();
        await upstream.claim.release();
      }
    };
    await instance.startGateway().catch(async (error: unknown) => {
      await close();
      throw error;
    });
    return { baseUrl: `http://127.0.0.1:${instance.port}/`, close };
  },
});

suite.define(() => {
  it("shows a local unsupported-speed reason in a shared Control UI session and after reload", async () => {
    const key = "agent:main:shared-failure";
    await callGateway(instance, "sessions.create", {
      key,
      agentId: "main",
      visibility: "shared",
      model: "openai/fixture",
    });
    await suite.withPage({ locale: "en-US", serviceWorkers: "block" }, async ({ page }) => {
      await pairFixture(page, instance);
      const chatUrl = new URL(controlUiSessionUrl(suite.server.baseUrl, key));
      const entry = new URL(buildControlUiSessionEntryUrl(chatUrl.pathname, ""), chatUrl);
      await page.goto(entry.href);
      await waitForControlUiGatewayReady(page);
      await page
        .getByRole("textbox", { name: "Chat composer", exact: true })
        .fill("Read the overview.");
      await page.getByRole("button", { name: "Send message", exact: true }).click();
      const notice = page.locator(".chat-run-failure");
      await expect.poll(() => notice.textContent(), { timeout: 90_000 }).toContain(reason);
      expect(await notice.textContent()).toContain("openai/fixture");
      expect(inferenceRequests).toBe(0);
      await page.reload();
      await waitForControlUiGatewayReady(page);
      await expect.poll(() => notice.textContent()).toContain(reason);
      if (process.env.OPENCLAW_E2E_SHOT) {
        await page.screenshot({ path: process.env.OPENCLAW_E2E_SHOT, animations: "disabled" });
      }
    });
  });

  it("delivers the same exact local reason in a cron failure webhook", async () => {
    const job: { id: string } = JSON.parse(
      await callGateway(instance, "cron.add", {
        name: "Failure reason proof",
        schedule: { kind: "every", everyMs: 3_600_000 },
        sessionTarget: "isolated",
        payload: {
          kind: "agentTurn",
          message: "Read the scheduled overview.",
          model: "openai/fixture",
        },
        delivery: { mode: "webhook", to: webhookUrl },
      }),
    );
    await callGateway(instance, "cron.run", { id: job.id, mode: "force" });
    await expect.poll(() => deliveries.join("\n"), { timeout: 90_000 }).toContain(reason);
    expect(deliveries.join("\n")).toContain("openai/fixture");
    expect(inferenceRequests).toBe(0);
  });
});

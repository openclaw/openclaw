import { expect, it } from "vitest";
import { waitForControlUiDocument } from "../../../src/commands/control-ui-handoff.js";
import { reserveTestPortListener } from "../../../src/test-utils/port-claims.ts";
import {
  type CapturedSpan,
  startLocalOtlpReceiver,
} from "../../../test/e2e/qa-lab/runtime/otel-test-support.ts";
import {
  createOpenClawTestInstance,
  type OpenClawTestInstance,
} from "../../../test/helpers/openclaw-test-instance.ts";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.js";
import { chatControls } from "./chat-lifecycle.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { createModelChatUpstream } from "./model-gateway.test-support.ts";

const prompt = "control-ui-tracing-private-prompt";
const errorMarker = "control-ui-tracing-browser-error";
let instance: OpenClawTestInstance;
let receiver: ReturnType<typeof startLocalOtlpReceiver>;

const suite = createControlUiE2eSuite({
  name: "Control UI tracing joins browser clicks to Gateway spans",
  startServerBeforeBrowser: true,
  async startServer() {
    // Without captureContent neither the prompt nor the browser error message may leave.
    receiver = startLocalOtlpReceiver([prompt, errorMarker]);
    const otlpPort = await receiver.listen();
    const upstream = await reserveTestPortListener({
      offsets: [0],
      createListener: () => createModelChatUpstream("pong", []),
    });
    const close = async () => {
      try {
        await instance?.cleanup();
      } finally {
        upstream.listener.closeAllConnections();
        await upstream.releaseListener();
        await upstream.claim.release();
        await receiver.close();
      }
    };
    try {
      instance = await createOpenClawTestInstance({
        name: "control-ui-tracing",
        reserveIdlePort: false,
        env: {
          ...Object.fromEntries(
            Object.keys(process.env)
              .filter(
                (key) =>
                  key.startsWith("OTEL_") ||
                  key.startsWith("OPENCLAW_PROXY_") ||
                  /^(?:https?|all|no)_proxy$/i.test(key) ||
                  key === "NODE_USE_ENV_PROXY",
              )
              .map((key) => [key, undefined]),
          ),
          OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
          VITEST: undefined,
          NODE_ENV: undefined,
          OPENCLAW_OTEL_PRELOADED: "0",
          OTEL_SDK_DISABLED: "false",
          OTEL_NODE_RESOURCE_DETECTORS: "none",
        },
        config: {
          gateway: { controlUi: { enabled: true } },
          agents: {
            defaults: { model: "fixture/pong", modelPolicy: { allow: ["fixture/*"] } },
            entries: { main: {} },
          },
          models: {
            catalogRefresh: { enabled: false },
            providers: {
              fixture: {
                api: "openai-completions",
                apiKey: "sk-synthetic-tracing",
                baseUrl: `http://127.0.0.1:${upstream.claim.port}/v1`,
                models: [{ id: "pong", name: "Pong" }],
              },
            },
          },
          plugins: {
            allow: ["diagnostics-otel"],
            entries: { "diagnostics-otel": { enabled: true } },
          },
          diagnostics: {
            enabled: true,
            otel: {
              enabled: true,
              endpoint: `http://127.0.0.1:${otlpPort}`,
              protocol: "http/protobuf",
              traces: true,
              logs: true,
              metrics: false,
              sampleRate: 1,
              controlUi: true,
            },
          },
        },
      });
      await instance.startGateway();
    } catch (error) {
      await close();
      throw error;
    }
    return { baseUrl: `http://127.0.0.1:${instance.port}/`, close };
  },
});

async function dashboardUrl(route: string) {
  const document = await waitForControlUiDocument({
    url: `http://127.0.0.1:${instance.port}/`,
    timeoutMs: 60_000,
  });
  expect(document.ready, JSON.stringify(document)).toBe(true);
  // Same token handoff `openclaw dashboard` prints, without its timing-sensitive CLI round trip.
  const url = new URL(route, `http://127.0.0.1:${instance.port}/`);
  url.hash = `token=${encodeURIComponent(instance.gatewayToken)}`;
  return url.href;
}

function findClickTrace(spans: CapturedSpan[], traceId: string) {
  for (const rpc of spans) {
    if (rpc.name !== "gateway.rpc chat.send" || rpc.traceId !== traceId) {
      continue;
    }
    const click = spans.find((span) => span.spanId === rpc.parentSpanId);
    const server = spans.find(
      (span) => span.parentSpanId === rpc.spanId && span.name.startsWith("openclaw.gateway.rpc"),
    );
    if (click && server) {
      return { click, rpc, server };
    }
  }
  return undefined;
}

suite.define(() => {
  it("exports one trace from the Send click through the Gateway chat.send handler", async () => {
    await suite.withPage(
      { locale: "en-US", serviceWorkers: "block", viewport: { width: 1280, height: 900 } },
      async ({ page }) => {
        await page.goto(await dashboardUrl("new"));
        await waitForControlUiGatewayReady(page);
        await page.locator(".new-session-page__message").fill(prompt);
        await page.getByRole("button", { name: "Start session", exact: true }).click();
        const { pane, composer, send } = chatControls(page);
        const replies = pane.locator(".chat-bubble").getByText("pong", { exact: true });
        await replies.first().waitFor({ timeout: 60_000 });
        await composer.fill(prompt);
        await send.click();
        await page.evaluate((message) => {
          setTimeout(() => {
            throw new Error(message);
          }, 50);
        }, errorMarker);
        await replies.nth(1).waitFor({ timeout: 60_000 });

        // Session startup also sends chat.send; the injected error identifies the second Send.
        await expect
          .poll(() => receiver.capturedLogRecords.find((record) => record.body === "Error"), {
            timeout: 30_000,
          })
          .toMatchObject({ traceId: expect.any(String) });
        const errorTraceId = receiver.capturedLogRecords.find(
          (record) => record.body === "Error",
        )!.traceId!;
        await expect
          .poll(() => findClickTrace(receiver.capturedSpans, errorTraceId), { timeout: 30_000 })
          .toBeDefined();
        const { click, rpc, server } = findClickTrace(receiver.capturedSpans, errorTraceId)!;
        expect(click).toMatchObject({ name: "ui.click", parent: false });
        expect(click.serviceName).toMatch(/-control-ui$/u);
        expect(rpc.traceId).toBe(click.traceId);
        expect(server.traceId).toBe(click.traceId);
        expect(server.serviceName).not.toMatch(/-control-ui$/u);
        const leaks = Object.values(receiver.capturedBodyText)
          .flat()
          .filter((entry) => entry.startsWith("[detected leak needle] "));
        expect(leaks).toEqual([]);
      },
    );
  });
});

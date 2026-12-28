import type { Faro } from "@grafana/faro-web-sdk";
import type { RequestFrame } from "@openclaw/gateway-protocol";
import { expectDefined } from "@openclaw/normalization-core";
import { expect, it } from "vitest";
import { waitForControlUiDocument } from "../../../src/commands/control-ui-handoff.js";
import { parseDiagnosticTraceparent } from "../../../src/infra/diagnostic-trace-context.ts";
import { reserveTestPortListener } from "../../../src/test-utils/port-claims.ts";
import {
  type CapturedSpan,
  startLocalOtlpReceiver,
} from "../../../test/e2e/qa-lab/runtime/otel-test-support.ts";
import {
  createOpenClawTestInstance,
  type OpenClawTestInstance,
} from "../../../test/helpers/openclaw-test-instance.ts";
import type { ChatState } from "../pages/chat/chat-state-contract.ts";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.js";
import { chatControls } from "./chat-lifecycle.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { createModelChatUpstream } from "./model-gateway.test-support.ts";

const prompt = "control-ui-tracing-private-prompt";
const replyDelayMs = 1_500;
const longTaskMs = 150;
const errorMarker = "control-ui-tracing-browser-error";
const errorType = "ControlUiSendProbeError";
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
      createListener: () => createModelChatUpstream("pong", [], replyDelayMs),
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

function findSendTrace(spans: CapturedSpan[], traceId: string) {
  for (const rpc of spans) {
    if (rpc.name !== "gateway.rpc chat.send" || rpc.traceId !== traceId) {
      continue;
    }
    const interaction = spans.find((span) => span.spanId === rpc.parentSpanId);
    const server = spans.find(
      (span) => span.parentSpanId === rpc.spanId && span.name.startsWith("openclaw.gateway.rpc"),
    );
    const reply = spans.find(
      (span) => span.name === "ui.chat.reply" && span.parentSpanId === interaction?.spanId,
    );
    if (interaction && server && reply) {
      return { interaction, rpc, server, reply };
    }
  }
  return undefined;
}

suite.define(() => {
  it("traces a Send from Enter through the Gateway, the reply wait, aborts and a reconnect", async () => {
    const observationStartedAt = Date.now();
    let ackReadyAtMs: number | undefined;
    let injectedErrorAtMs: number | undefined;
    await suite.withPage(
      { locale: "en-US", serviceWorkers: "block", viewport: { width: 1280, height: 900 } },
      async ({ page }) => {
        // Hold silence-probe replies so the next inbound frame aborts the probe, as in production.
        let holdProbes = false;
        const heldProbes = new Set<string>();
        let send: RequestFrame | undefined;
        const sendAck = Promise.withResolvers<() => void>();
        await page.routeWebSocket(`ws://127.0.0.1:${instance.port}/**`, (socket) => {
          const server = socket.connectToServer();
          socket.onMessage((payload) => {
            const frame: RequestFrame = JSON.parse(payload.toString());
            if (holdProbes && frame.method === "health.ping" && frame.id) {
              heldProbes.add(frame.id);
            }
            if (holdProbes && frame.method === "chat.send") {
              send ??= frame;
            }
            server.send(payload);
          });
          server.onMessage((payload) => {
            const { id } = JSON.parse(payload.toString()) as { id?: string };
            if (id && id === send?.id) {
              sendAck.resolve(() => socket.send(payload));
            } else if (id && heldProbes.has(id)) {
              setTimeout(() => socket.send(payload), 3_000);
            } else {
              socket.send(payload);
            }
          });
        });
        await page.goto(await dashboardUrl("new"));
        await waitForControlUiGatewayReady(page);
        await page.locator(".new-session-page__message").fill(prompt);
        await page.getByRole("button", { name: "Start session", exact: true }).click();
        const { pane, composer } = chatControls(page);
        const replies = pane.locator(".chat-bubble").getByText("pong", { exact: true });
        await replies.first().waitFor({ timeout: 60_000 });
        await page.waitForFunction(() => {
          const chat = document.querySelector<HTMLElement & { state?: ChatState }>(
            "openclaw-chat-pane.chat-pane-cache__pane--active",
          )?.state;
          return Boolean(
            chat?.currentSessionId &&
            !chat.chatLoading &&
            chat.chatRunId === null &&
            (window as Window & { faro?: Faro }).faro?.api.getOTEL(),
          );
        });

        holdProbes = true;
        await page.evaluate(() => window.dispatchEvent(new Event("online")));
        await expect.poll(() => heldProbes.size).toBeGreaterThan(0);
        await composer.fill(prompt);
        await composer.press("Enter");
        const releaseSendAck = await sendAck.promise;
        ackReadyAtMs = Date.now();
        await Promise.all([
          page
            .waitForEvent("pageerror", (error) => error.message === errorMarker)
            .then(() => {
              injectedErrorAtMs = Date.now();
            }),
          page.evaluate(
            ({ message, type, busyMs }) => {
              setTimeout(() => {
                const until = performance.now() + busyMs;
                let now = performance.now();
                while (now < until) {
                  now = performance.now();
                }
                const error = new Error(message);
                error.name = type;
                throw error;
              }, 0);
            },
            { message: errorMarker, type: errorType, busyMs: longTaskMs },
          ),
        ]);
        releaseSendAck();
        await replies.nth(1).waitFor({ timeout: 60_000 });
        holdProbes = false;

        const sent = parseDiagnosticTraceparent(send?.traceparent);
        const readTrace = () => {
          const exception = receiver.capturedLogRecords.find((record) => record.body === errorType);
          if (!exception) {
            return undefined;
          }
          const trace = findSendTrace(receiver.capturedSpans, sent?.traceId ?? exception.traceId);
          return trace && { ...trace, exception };
        };
        try {
          await expect
            .poll(readTrace, {
              timeout: 30_000,
              message: sent
                ? "Expected the injected error and linked Enter send spans"
                : "Missing or invalid traceparent on the Enter chat.send request",
            })
            .toBeDefined();
          const { interaction, rpc, server, reply, exception } = expectDefined(
            readTrace(),
            "Enter send trace",
          );
          expect(sent, "Enter chat.send traceparent").toMatchObject({
            traceId: rpc.traceId,
            spanId: rpc.spanId,
          });
          expect(exception).toMatchObject({
            traceId: interaction.traceId,
            spanId: interaction.spanId,
          });
          expect(interaction).toMatchObject({ name: "ui.keydown", parent: false });
          expect(interaction.serviceName).toMatch(/-control-ui$/u);
          expect(rpc.traceId).toBe(interaction.traceId);
          expect(server.traceId).toBe(interaction.traceId);
          expect(server.serviceName).not.toMatch(/-control-ui$/u);
          expect(Number(interaction.attributes["ui.longtask.count"])).toBeGreaterThan(0);
          expect(Number(interaction.attributes["ui.longtask.max_ms"])).toBeGreaterThanOrEqual(
            longTaskMs - 10,
          );
          expect(reply).toMatchObject({
            traceId: interaction.traceId,
            statusCode: 0,
            attributes: { "ui.chat.outcome": "first_output" },
          });
          expect(reply.endTimeMs! - reply.startTimeMs!).toBeGreaterThanOrEqual(replyDelayMs);
        } catch (error) {
          const errors = receiver.capturedLogRecords.filter(
            (record) => record.body === errorType || record.body === "Error",
          );
          const sendRpcs = receiver.capturedSpans.filter(
            (span) => span.name === "gateway.rpc chat.send",
          );
          const traceIds = new Set(
            [
              sent?.traceId,
              ...errors.slice(-8).map((record) => record.traceId),
              ...sendRpcs.slice(-8).map((span) => span.traceId),
            ].filter(
              (traceId): traceId is string => typeof traceId === "string" && traceId.length > 0,
            ),
          );
          const spans = receiver.capturedSpans.filter(
            (span) =>
              traceIds.has(span.traceId ?? "") &&
              (span.name === "ui.keydown" ||
                span.name === "ui.click" ||
                span.name === "gateway.rpc chat.send" ||
                span.name === "ui.chat.reply" ||
                span.name.startsWith("openclaw.gateway.rpc")),
          );
          process.stderr.write(
            `${JSON.stringify({
              traceJoinFailure: {
                pageClosed: page.isClosed(),
                elapsedMs: Date.now() - observationStartedAt,
                ackReadyAtMs,
                injectedErrorAtMs,
                sendTraceId: sent?.traceId ?? null,
                sendSpanId: sent?.spanId ?? null,
                errorLogCount: errors.length,
                errors: errors.slice(-8).map((record) => ({
                  injected: record.body === errorType,
                  traceId: record.traceId,
                  spanId: record.spanId,
                  complete: Boolean(findSendTrace(receiver.capturedSpans, record.traceId)),
                })),
                relevantSpanCount: spans.length,
                spans: spans.slice(-96).map((span) => ({
                  name: span.name,
                  traceId: span.traceId,
                  spanId: span.spanId,
                  parentSpanId: span.parentSpanId,
                  startTimeMs: span.startTimeMs,
                  endTimeMs: span.endTimeMs,
                })),
                recent: receiver.recentTraceSummary(),
              },
            })}\n`,
          );
          throw error;
        }

        await expect
          .poll(
            () =>
              receiver.capturedSpans.find(
                (span) => span.name === "gateway.rpc health.ping" && span.attributes["rpc.outcome"],
              ),
            { timeout: 30_000 },
          )
          .toMatchObject({ statusCode: 0, attributes: { "rpc.outcome": "aborted" } });
        expect(
          receiver.capturedSpans.filter(
            (span) => span.attributes["rpc.error_code"] === "CLIENT_ABORTED",
          ),
        ).toEqual([]);

        await instance.stopGateway();
        await instance.startGateway();
        await waitForControlUiGatewayReady(page);
        await expect
          .poll(() => receiver.capturedSpans.filter((span) => span.name === "ui.gateway.connect"), {
            timeout: 60_000,
          })
          .toHaveLength(1);
        const connect = receiver.capturedSpans.find((span) => span.name === "ui.gateway.connect");
        expect(connect).toMatchObject({
          parent: false,
          attributes: { "ui.gateway.reconnect": true },
        });
        expect(Number(connect!.attributes["ui.gateway.retries"])).toBeGreaterThan(0);

        const leaks = Object.values(receiver.capturedBodyText)
          .flat()
          .filter((entry) => entry.startsWith("[detected leak needle] "));
        expect(leaks).toEqual([]);
      },
    );
  });
});

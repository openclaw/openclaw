import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { Page } from "playwright";
import type { ViteDevServer } from "vite";
import { expect, it } from "vitest";
import type { GatewayFrame } from "../../../packages/gateway-protocol/src/schema/frames.ts";
import { createCanvasDocument } from "../../../src/canvas/documents.js";
import { buildWidgetDocument } from "../../../src/canvas/wrap.js";
import { appendTranscriptMessage } from "../../../src/config/sessions/session-accessor.js";
import type { OperatorScope } from "../../../src/gateway/operator-scopes.ts";
import type { GatewayServer } from "../../../src/gateway/server-public.ts";
import { setUserProfileRole } from "../../../src/state/user-profile-writes.worker.ts";
import { ensureProfileForEmail } from "../../../src/state/user-profiles.ts";
import { withEnvAsync } from "../../../src/test-utils/env.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../../../src/test-utils/openclaw-test-state.ts";
import { getFreePort } from "../../../src/test-utils/ports.ts";
import { runQaGatewayFixture } from "../../../test/helpers/qa-gateway-cleanup.ts";
import { evaluateControlUiContext } from "../test-helpers/control-ui-e2e-context.ts";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.ts";
import { controlUiSessionUrl } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { deviceGatewayEnv } from "./device-gateway-env.test-support.ts";
import {
  createGatewayProxy,
  createPermissionGatewayConfig,
  gatewayProxyRoute,
} from "./gateway-proxy.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Widget runtime error wake with a real Gateway",
  startServerBeforeBrowser: true,
});
const people: { email: string; role: string; scopes: OperatorScope[]; sessionKey: string }[] = [
  {
    email: "widget-guest@example.test",
    role: "guest",
    scopes: ["operator.sessions.read", "operator.sessions.write"],
    sessionKey: "agent:main:dashboard:widget-wake-guest",
  },
  {
    email: "widget-staff@example.test",
    role: "staff",
    scopes: ["operator.read", "operator.write"],
    sessionKey: "agent:main:dashboard:widget-wake-staff",
  },
];

function rpc<T>(page: Page, method: string, params: Record<string, unknown>): Promise<T> {
  return evaluateControlUiContext(
    page,
    async (app, request) => {
      const client = app.gateway.snapshot.client;
      if (!client) {
        throw new Error("Authenticated fixture client missing");
      }
      return client.request<T>(request.method, request.params);
    },
    { method, params },
  );
}

function observe(page: Page) {
  const sent: GatewayFrame[] = [];
  const received: GatewayFrame[] = [];
  page.on("websocket", (socket) => {
    socket.on("framesent", (frame) => sent.push(JSON.parse(frame.payload.toString())));
    socket.on("framereceived", (frame) => received.push(JSON.parse(frame.payload.toString())));
  });
  return {
    wakes() {
      return sent
        .filter((frame) => frame.type === "req" && frame.method === "wake")
        .map((request) => ({
          request,
          response: received.find(
            (frame) => frame.type === "res" && "id" in request && frame.id === request.id,
          ),
        }));
    },
  };
}

suite.define(() => {
  it("wakes the agent for a widget script error only when the viewer may wake", async (test) => {
    let state: OpenClawTestState | undefined;
    let gateway: GatewayServer | undefined;
    const proxies: ViteDevServer[] = [];
    await suite.runScenario(test, {
      retainedState: () => state?.stateDir,
      async run() {
        const port = await getFreePort();
        state = await createOpenClawTestState({
          label: "widget-runtime-error-wake",
          layout: "home",
          env: {
            ...deviceGatewayEnv,
            OPENCLAW_SKIP_CANVAS_HOST: "0",
            OPENCLAW_SKIP_CRON: undefined,
            OPENCLAW_GATEWAY_PASSWORD: undefined,
            OPENCLAW_GATEWAY_TOKEN: undefined,
          },
        });
        for (const person of people) {
          setUserProfileRole(ensureProfileForEmail(person.email).id, person.role);
        }
        const { config, trustedProxy } = createPermissionGatewayConfig({
          port,
          workspaceDir: state.workspaceDir,
          uiBaseUrl: suite.server.baseUrl,
          users: people.map((person) => person.email),
          scopes: people.flatMap((person) => person.scopes),
          roles: {
            default: "guest",
            definitions: {
              guest: { agents: ["main"], sessions: { others: "view" }, scopes: people[0]!.scopes },
              staff: { agents: ["main"], sessions: { others: "write" }, scopes: people[1]!.scopes },
            },
          },
        });
        await state.writeConfig(config);
        const [{ startGatewayServer }] = await Promise.all([
          import("../../../src/gateway/server.js"),
          import("../../../src/gateway/server-cron.js"),
          import("../../../src/auto-reply/dispatch.js"),
          import("../../../src/auto-reply/reply/get-reply-from-config.runtime.js").then((runtime) =>
            runtime.prewarmConfigDrivenReplyRuntime(),
          ),
        ]);
        gateway = await startGatewayServer(port, {
          auth: { mode: "trusted-proxy", trustedProxy },
          bind: "loopback",
          controlUiEnabled: false,
          sidecarStartup: "defer",
        });
        const results: Record<string, unknown> = {};
        for (const [index, person] of people.entries()) {
          const route = gatewayProxyRoute(port, person.email, `192.0.2.${10 + index}`);
          const proxy = await createGatewayProxy(state.workspaceDir, {
            "/": {
              ...route,
              headers: { ...route.headers, "x-openclaw-scopes": person.scopes.join(",") },
            },
          });
          proxies.push(proxy);
          await proxy.listen();
          const gatewayUrl = new URL(proxy.resolvedUrls!.local[0]!);
          gatewayUrl.protocol = "ws:";
          const context = await suite.newBrowserContext({
            reducedMotion: "reduce",
            viewport: { width: 1280, height: 900 },
          });
          const page = await context.newPage();
          const wire = observe(page);
          await page.addInitScript(() => {
            if (window === window.top) {
              localStorage.setItem(
                "openclaw:control-ui:community-invite:v3",
                JSON.stringify({ dismissedAtMs: 1770000000000 }),
              );
            }
          });
          const url = new URL("new", suite.server.baseUrl);
          url.hash = new URLSearchParams({ gatewayUrl: gatewayUrl.href }).toString();
          await page.goto(url.href);
          await page
            .locator("openclaw-gateway-url-confirmation")
            .getByRole("button", { name: `Switch to ${gatewayUrl.host}`, exact: true })
            .click();
          await waitForControlUiGatewayReady(page);
          expect(
            await evaluateControlUiContext(page, (app) =>
              app.gateway.snapshot.hello?.auth?.scopes?.toSorted(),
            ),
          ).toEqual(person.scopes.toSorted());
          const created = await rpc<{ sessionId: string }>(page, "sessions.create", {
            key: person.sessionKey,
            label: `Widget error ${person.role}`,
          });
          const title = `Failing widget ${person.role}`;
          const { id: docId } = await withEnvAsync({ OPENCLAW_STATE_DIR: state.stateDir }, () =>
            createCanvasDocument({
              title,
              html: buildWidgetDocument(
                title,
                `<h1>${title}</h1><script>setTimeout(()=>{throw new Error("Synthetic widget failure")},50)</script>`,
              ),
              cspSandbox: "scripts",
            }),
          );
          const scope = {
            agentId: "main",
            sessionKey: person.sessionKey,
            sessionId: created.sessionId,
            env: state.env,
          };
          const toolCallId = `show-widget-${person.role}`;
          const details = {
            kind: "canvas",
            view: { id: docId, url: `/__openclaw__/canvas/documents/${docId}/index.html` },
            presentation: {
              target: "assistant_message",
              title,
              sandbox: "scripts",
              preferredHeight: 240,
            },
          };
          for (const message of [
            {
              role: "assistant",
              content: [{ type: "toolCall", id: toolCallId, name: "show_widget", arguments: {} }],
            },
            {
              role: "toolResult",
              toolCallId,
              toolName: "show_widget",
              isError: false,
              content: [{ type: "text", text: JSON.stringify(details) }],
              details,
            },
            { role: "assistant", content: [{ type: "text", text: "Here is the widget." }] },
          ]) {
            await appendTranscriptMessage(scope, {
              message: { ...message, timestamp: Date.now() },
            });
          }
          await page.goto(controlUiSessionUrl(suite.server.baseUrl, person.sessionKey));
          await waitForControlUiGatewayReady(page);
          const widget = page.locator("openclaw-canvas-widget-view").first();
          await widget.getByText("Widget script error: Synthetic widget failure").waitFor();
          await rpc(page, "chat.history", { sessionKey: person.sessionKey, limit: 1 });
          await expect.poll(() => wire.wakes().every((wake) => wake.response)).toBe(true);
          await page.screenshot({
            path: path.join(suite.artifactDir, `widget-error-${person.role}.png`),
          });
          results[person.role] = wire.wakes();
        }
        await writeFile(
          path.join(suite.artifactDir, "widget-wake-proof.json"),
          JSON.stringify(results, null, 2),
        );
        expect(results.guest).toEqual([]);
        expect(results.staff).toEqual([
          {
            request: expect.objectContaining({
              method: "wake",
              params: expect.objectContaining({
                mode: "now",
                sessionKey: people[1]!.sessionKey,
              }),
            }),
            response: expect.objectContaining({ ok: true, payload: { ok: true } }),
          },
        ]);
      },
      async close() {
        await runQaGatewayFixture(
          async () => {},
          ...proxies.map((proxy) => () => proxy.close()),
          () => gateway?.close({ reason: "widget wake fixture cleanup" }),
          () => state?.cleanup(),
        );
      },
    });
  });
});

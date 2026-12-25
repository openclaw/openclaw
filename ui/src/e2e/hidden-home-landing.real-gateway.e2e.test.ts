import path from "node:path";
import type { RequestFrame } from "@openclaw/gateway-protocol";
import type { Page } from "playwright";
import { expect, it, vi } from "vitest";
import { CONTROL_UI_OPERATOR_SCOPES } from "../../../src/gateway/control-ui-bootstrap-contract.ts";
import type { OperatorScope } from "../../../src/gateway/operator-scopes.ts";
import type { GatewayServer } from "../../../src/gateway/server-public.ts";
import { setUserProfileRole } from "../../../src/state/user-profile-writes.worker.ts";
import { ensureProfileForEmail } from "../../../src/state/user-profiles.ts";
import { createOpenClawTestState } from "../../../src/test-utils/openclaw-test-state.ts";
import { getFreePort } from "../../../src/test-utils/ports.ts";
import { runQaGatewayFixture } from "../../../test/helpers/qa-gateway-cleanup.ts";
import { evaluateControlUiContext } from "../test-helpers/control-ui-e2e-context.ts";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.ts";
import { startControlUiE2eServer } from "../test-helpers/control-ui-e2e.ts";
import { openChatModelPicker, revealChatModelOption } from "../test-helpers/select-picker-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { deviceGatewayEnv } from "./device-gateway-env.test-support.ts";
import {
  createGatewayProxy,
  createPermissionGatewayConfig,
  gatewayProxyRoute,
} from "./gateway-proxy.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Invited operator chat landing",
  startServerBeforeBrowser: true,
  startServer: () => startControlUiE2eServer(undefined, { source: true }),
});
const homeKey = "agent:main:main";
const ownerEmail = "home-owner@example.test";
const memberEmail = "home-member@example.test";
const ownerScopes = [...CONTROL_UI_OPERATOR_SCOPES];
const memberScopes: OperatorScope[] = ["operator.read", "operator.write"];
const ownerMessage = "Private household planning fixture";

async function connect(
  page: Page,
  port: number,
  workspace: string,
  email: string,
  scopes: OperatorScope[],
  proxies: Awaited<ReturnType<typeof createGatewayProxy>>[],
) {
  const route = gatewayProxyRoute(port, email);
  const proxy = await createGatewayProxy(workspace, {
    "/": { ...route, headers: { ...route.headers, "x-openclaw-scopes": scopes.join(",") } },
  });
  proxies.push(proxy);
  await proxy.listen();
  const gatewayUrl = new URL(proxy.resolvedUrls!.local[0]!);
  gatewayUrl.protocol = "ws:";
  const url = new URL("sessions", suite.server.baseUrl);
  url.hash = new URLSearchParams({ gatewayUrl: gatewayUrl.href }).toString();
  await page.goto(url.href);
  await page
    .locator("openclaw-gateway-url-confirmation")
    .getByRole("button", { name: "Switch to " + gatewayUrl.host, exact: true })
    .click();
  await waitForControlUiGatewayReady(page);
}

suite.define(() => {
  it("offers New Session for a hidden default and retains explicit Home denial", async (test) => {
    let state: Awaited<ReturnType<typeof createOpenClawTestState>> | undefined;
    let gateway: GatewayServer | undefined;
    const proxies: Awaited<ReturnType<typeof createGatewayProxy>>[] = [];
    await suite.runScenario(test, {
      retainedState: () => state?.stateDir,
      async run() {
        state = await createOpenClawTestState({
          label: "hidden-home-landing",
          layout: "home",
          env: {
            ...deviceGatewayEnv,
            OPENCLAW_GATEWAY_PASSWORD: undefined,
            OPENCLAW_GATEWAY_TOKEN: undefined,
            OPENCLAW_TEST_MINIMAL_GATEWAY: "0",
          },
        });
        setUserProfileRole(ensureProfileForEmail(ownerEmail).id, "owner");
        setUserProfileRole(ensureProfileForEmail(memberEmail).id, "household");
        const port = await getFreePort();
        const { config, trustedProxy } = createPermissionGatewayConfig({
          port,
          workspaceDir: state.workspaceDir,
          uiBaseUrl: suite.server.baseUrl,
          users: [ownerEmail, memberEmail],
          scopes: ownerScopes,
          roles: {
            default: "household",
            definitions: {
              owner: { agents: ["main"], sessions: { others: "write" }, scopes: ownerScopes },
              household: {
                agents: ["main"],
                sessions: { others: "invited" },
                scopes: memberScopes,
              },
            },
          },
        });
        await state.writeConfig({ ...config, plugins: { enabled: false } });
        const { startGatewayServer } = await import("../../../src/gateway/server.js");
        gateway = await startGatewayServer(port, {
          auth: { mode: "trusted-proxy", trustedProxy },
          bind: "loopback",
          controlUiEnabled: false,
        });
        const owner = await (await suite.newBrowserContext({})).newPage();
        await connect(owner, port, state.workspaceDir, ownerEmail, ownerScopes, proxies);
        await vi.waitFor(
          async () => {
            const catalog = await evaluateControlUiContext(owner, (app) =>
              app.gateway.snapshot.client!.request<{ models: { id: string }[] }>("models.list", {
                agentId: "main",
                view: "configured",
              }),
            );
            expect(catalog.models.map((entry) => entry.id)).toContain("echo");
          },
          { interval: 500, timeout: 20_000 },
        );
        await evaluateControlUiContext(
          owner,
          async (app, args) => {
            const client = app.gateway.snapshot.client!;
            await client.request("sessions.create", { key: args.homeKey, label: "Household Home" });
            await client.request("session.visibility.set", {
              sessionKey: args.homeKey,
              visibility: "shared",
            });
            await client.request("chat.inject", {
              sessionKey: args.homeKey,
              message: args.ownerMessage,
            });
          },
          { homeKey, ownerMessage },
        );
        await owner.goto(new URL("chat/main", suite.server.baseUrl).href);
        await owner.getByText(ownerMessage, { exact: true }).waitFor();

        const member = await (
          await suite.newBrowserContext({
            viewport: { width: 1280, height: 900 },
          })
        ).newPage();
        await connect(member, port, state.workspaceDir, memberEmail, memberScopes, proxies);
        expect(
          await evaluateControlUiContext(
            member,
            (app) => app.gateway.snapshot.hello?.auth?.sessionCap,
          ),
        ).toBe("invited");

        const homeRequests = new Set<string>();
        const startupTargets: Array<{ sessionKey?: string } | undefined> = [];
        member.on("websocket", (socket) => {
          socket.on("framesent", ({ payload }) => {
            const frame: RequestFrame = JSON.parse(payload.toString());
            if (frame.type !== "req") {
              return;
            }
            const params = frame.params as
              | {
                  key?: string;
                  sessionKey?: string;
                  modelCatalog?: { sessionKey?: string };
                }
              | undefined;
            if (frame.method === "connect") {
              startupTargets.push(params?.modelCatalog);
            }
            if (params?.sessionKey === homeKey || params?.key === homeKey) {
              homeRequests.add(frame.method);
            }
          });
        });

        await member.goto(new URL("chat", suite.server.baseUrl).href);
        await waitForControlUiGatewayReady(member);
        await expect.poll(() => new URL(member.url()).pathname).toBe("/new");
        await expect
          .poll(() =>
            member.locator('[data-chat-model-select="true"]').getAttribute("aria-disabled"),
          )
          .toBe("false");
        await openChatModelPicker(member);
        await revealChatModelOption(member, "fixture/echo");
        await member.keyboard.press("Escape");
        if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
          await member.screenshot({ path: path.join(suite.artifactDir, "implicit-after.png") });
        }

        await evaluateControlUiContext(
          member,
          (app, home) => app.gateway.setSessionKey(home),
          homeKey,
        );
        await member.goto(suite.server.baseUrl);
        await expect.poll(() => new URL(member.url()).pathname).toBe("/new");
        await expect
          .poll(() =>
            member.locator('[data-chat-model-select="true"]').getAttribute("aria-disabled"),
          )
          .toBe("false");
        await openChatModelPicker(member);
        await revealChatModelOption(member, "fixture/echo");
        expect(startupTargets.length).toBeGreaterThanOrEqual(2);
        expect(startupTargets.filter((target) => target?.sessionKey)).toEqual([]);
        expect([...homeRequests].filter((method) => method !== "sessions.resolve")).toEqual([]);

        await member.goto(new URL("chat/main", suite.server.baseUrl).href);
        await member.getByText(/couldn’t open Home/u).waitFor();
        expect(new URL(member.url()).pathname).toBe("/chat/main");
        expect(await member.getByText(ownerMessage, { exact: true }).count()).toBe(0);
        if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
          await member.screenshot({ path: path.join(suite.artifactDir, "explicit-denial.png") });
        }
      },
      async close() {
        await runQaGatewayFixture(
          async () => {},
          ...proxies.map((proxy) => () => proxy.close()),
          () => gateway?.close({ reason: "Hidden Home landing proof cleanup" }),
          () => state?.cleanup(),
        );
      },
    });
  }, 120_000);
});

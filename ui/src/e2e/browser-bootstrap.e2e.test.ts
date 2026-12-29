import type { Route } from "playwright";
import { expect, it } from "vitest";
import { ConnectErrorDetailCodes } from "../../../packages/gateway-protocol/src/connect-error-details.js";
import { CONTROL_UI_BOOTSTRAP_CONFIG_ATTRIBUTE } from "../../../src/gateway/control-ui-bootstrap-contract.js";
import { escapeHtml } from "../../../src/shared/html-escape.js";
import { createDeferred } from "../../../test/helpers/promise.ts";
import { runQaGatewayFixture } from "../../../test/helpers/qa-gateway-cleanup.js";
import { makeBootRecord } from "../app/bootstrap.test-support.ts";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.ts";
import {
  controlUiSessionUrl,
  createControlUiMockBootstrapConfig,
  installMockGateway,
} from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Control UI browser bootstrap" });

suite.define(() => {
  const scenario = "preserves early input and hides saved chats on reload after HTTPS sign-in (%s)";
  const entries = ["new", "saved", "launcher", "saved-denied", "saved-matched"];
  it.each(entries)(scenario, async (entry) => {
    const identityCase = entry === "saved-denied" || entry === "saved-matched";
    const saved = entry === "saved" || identityCase;
    const launcher = entry === "launcher";
    const handoff = createDeferred();
    const pendingRoutes = new Set<Promise<void>>();
    const trackRoute = (handle: (route: Route) => Promise<void>) => async (route: Route) => {
      const pending = createDeferred();
      pendingRoutes.add(pending.promise);
      try {
        await handle(route);
      } finally {
        pendingRoutes.delete(pending.promise);
        pending.resolve();
      }
    };
    await suite.withPage(
      {
        viewport: { width: 1440, height: 1000 },
        locale: "en-US",
        serviceWorkers: "block",
      },
      async ({ page }) => {
        const origin = "https://gateway.example";
        const sessionKey = "agent:main:browser-bootstrap-proof";
        const deepLink = `${controlUiSessionUrl(`${origin}/`, sessionKey)}?keep=yes${launcher ? "" : "#section"}`;
        const bootstrapToken = "synthetic-owner-bootstrap";
        const deviceToken = "synthetic-paired-browser";
        const scope = origin.replace("https:", "wss:");
        const recordKey = "openclaw.control.bootRecord.v1:" + scope;
        if (saved) {
          await page.addInitScript(
            ({ key, record }) => {
              if (!localStorage.getItem(key)) {
                localStorage.setItem(key, JSON.stringify(record));
              }
            },
            {
              key: recordKey,
              record: makeBootRecord(scope, {
                authMethod: "trusted-proxy",
                credential: "",
                recoveryScope: identityCase ? "previous-scope" : "e2e-recovery-scope",
              }),
            },
          );
        }
        let helperCalls = 0;
        const connectedText = "Your browser is connected. This is synthetic proof data.";
        const label = "Travel plans";
        const sidebar = page.locator("openclaw-app-sidebar");
        const row = sidebar.getByText(label, { exact: true });
        const transcript = page.getByText(connectedText, { exact: true });
        const expectConnected = async () => {
          await waitForControlUiGatewayReady(page);
          await row.waitFor();
          await transcript.waitFor();
          expect(page.url()).toBe(deepLink);
        };

        await page.route(
          `${origin}/**`,
          trackRoute(async (route) => {
            const requested = new URL(route.request().url());
            const upstream = new URL(
              `${requested.pathname}${requested.search}`,
              suite.server.baseUrl,
            );
            const response = await route.fetch({ url: upstream.href, maxRetries: 1 });
            if (identityCase && route.request().isNavigationRequest()) {
              const bootstrap = createControlUiMockBootstrapConfig({
                bootstrapPreferences: { profileId: "profile-a" },
              });
              await route.fulfill({
                response,
                body: (await response.text()).replace(
                  "<html",
                  `<html ${CONTROL_UI_BOOTSTRAP_CONFIG_ATTRIBUTE}="${escapeHtml(JSON.stringify(bootstrap))}"`,
                ),
              });
            } else {
              await route.fulfill({ response });
            }
          }),
        );
        const gateway = await installMockGateway(page, {
          sessionKey,
          deviceToken,
          authMethod: "device-token",
          sessions: [
            {
              key: sessionKey,
              sessionId: "travel",
              kind: "direct",
              label,
              updatedAt: Date.now(),
            },
          ],
          presenceUsers: identityCase ? [] : [{ id: "profile-a", self: true }],
          heldMethods: identityCase ? ["connect", "users.self"] : ["connect"],
          historyMessages: [
            {
              role: "assistant",
              content: [{ type: "text", text: connectedText }],
            },
          ],
        });
        await page.route(
          `${origin}/.well-known/openclaw/browser-bootstrap`,
          trackRoute(async (route) => {
            helperCalls += 1;
            expect(route.request().method()).toBe("GET");
            expect(route.request().headers().authorization).toBeUndefined();
            await handoff.promise;
            await route.fulfill({
              status: 200,
              contentType: "application/json",
              headers: { "Cache-Control": "no-store" },
              body: JSON.stringify({ bootstrapToken, bootstrapProfile: "owner" }),
            });
          }),
        );

        const url = new URL(deepLink);
        if (launcher) {
          url.hash = new URLSearchParams({
            bootstrapToken,
            bootstrapProfile: "owner",
            gatewayUrl: scope,
          }).toString();
        }
        await page.goto(url.href);
        let signIn = await gateway.waitForRequest("connect");
        const draft = "Review when signed in";
        const boot = page.locator("#openclaw-boot-composer");
        await boot.fill(draft);
        await boot.press("Enter");
        expect(signIn.params).not.toHaveProperty("auth.deviceToken");
        if (!launcher) {
          expect(signIn.params).not.toHaveProperty("auth.bootstrapToken");
          await gateway.rejectDeferred("connect", {
            code: "INVALID_REQUEST",
            message: "The Gateway needs a matching token or password.",
            details: {
              code: ConnectErrorDetailCodes.AUTH_TOKEN_MISSING,
              authReason: "token_missing",
            },
          });
          await page.getByText("This Gateway expects its token", { exact: true }).waitFor();
          await expect.poll(() => helperCalls).toBe(1);

          await gateway.deferNext("connect");
          handoff.resolve();
          signIn = await gateway.waitForRequest("connect", { after: 1 });
        }
        expect(signIn.params).toMatchObject({
          auth: { bootstrapToken },
          device: { id: expect.any(String), signature: expect.any(String) },
        });
        expect(await gateway.getRequests("chat.send")).toEqual([]);
        await gateway.deferNext("connect");
        await gateway.resolveDeferred("connect", {
          type: "hello-ok",
          auth: {
            method: "bootstrap-token",
            deviceToken,
            role: "operator",
            scopes: ["operator.admin"],
          },
        });
        const pairedConnect = await gateway.waitForRequest("connect", {
          after: launcher ? 1 : 2,
        });
        expect(pairedConnect.params).toMatchObject({ auth: { deviceToken } });
        expect(pairedConnect.params).not.toHaveProperty("auth.bootstrapToken");
        expect(await gateway.getRequests("chat.send")).toEqual([]);
        await gateway.resolveDeferred("connect");
        if (identityCase) {
          await gateway.waitForRequest("users.self");
          expect(await gateway.getRequests("chat.send")).toEqual([]);
          if (entry === "saved-denied") {
            await gateway.rejectDeferred("users.self", {
              code: "FORBIDDEN",
              message: "Profile unavailable",
            });
          } else {
            await gateway.resolveDeferred("users.self", {
              profile: { id: "profile-a", displayName: "Profile A", emails: [], updatedAt: 1 },
            });
          }
          const composer = page.locator(".agent-chat__composer-combobox textarea");
          await composer.waitFor();
          if (entry === "saved-matched") {
            await gateway.waitForRequest("chat.send");
          }
          await expect.poll(() => composer.inputValue()).toBe("");
          expect(await gateway.getRequests("chat.send")).toMatchObject(
            entry === "saved-matched" ? [{ params: { sessionKey, message: draft } }] : [],
          );
          return;
        }
        await expectConnected();
        const composer = page.locator(".agent-chat__composer-combobox textarea");
        if (saved) {
          await gateway.waitForRequest("chat.send");
        }
        await expect.poll(() => composer.inputValue()).toBe(saved ? "" : draft);
        expect(await gateway.getRequests("chat.send")).toMatchObject(
          saved ? [{ params: { sessionKey, message: draft } }] : [],
        );
        await composer.fill("");
        const waitForDeviceRecord = () =>
          page.waitForFunction(
            (key) => JSON.parse(localStorage.getItem(key) ?? "null")?.authMethod === "device-token",
            recordKey,
          );
        await waitForDeviceRecord();
        if (entry === "new") {
          await page.evaluate((key) => localStorage.removeItem(key), recordKey);
          await page.reload();
          const renewed = await gateway.waitForRequest("connect");
          expect(renewed.params).toMatchObject({ auth: { deviceToken } });
          expect(await page.evaluate((key) => localStorage.getItem(key), recordKey)).toBeNull();
          await gateway.resolveDeferred("connect");
          await expectConnected();
          await waitForDeviceRecord();
        }

        await page.reload();
        const reloadConnect = await gateway.waitForRequest("connect");
        expect(reloadConnect.params).toMatchObject({ auth: { deviceToken } });
        expect(reloadConnect.params).not.toHaveProperty("auth.bootstrapToken");
        await sidebar.locator(".sidebar-footer-bar__home").waitFor();
        await boot.or(transcript).waitFor();
        expect({ sidebar: await row.count(), transcript: await transcript.count() }).toEqual({
          sidebar: 0,
          transcript: 0,
        });
        expect(await page.title()).not.toContain(label);
        expect(await boot.isEditable()).toBe(true);
        expect(await gateway.getRequests("chat.send")).toEqual([]);
        await gateway.resolveDeferred("connect");
        await expectConnected();
        expect(await gateway.getRequests("chat.send")).toEqual([]);
        expect(helperCalls).toBe(launcher ? 0 : 1);
      },
      async ({ page }) => {
        handoff.resolve();
        await runQaGatewayFixture(
          () => page.close(),
          () => Promise.all(pendingRoutes),
        );
      },
    );
  });
});

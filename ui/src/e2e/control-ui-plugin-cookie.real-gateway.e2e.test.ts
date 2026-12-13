import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { getRuntimeConfig } from "../../../src/config/io.js";
import { captureGatewayAuthPolicy } from "../../../src/gateway/auth-policy.js";
import { listControlUiPluginCatalog } from "../../../src/gateway/control-ui-plugin-assets.js";
import type { GatewayServer } from "../../../src/gateway/server-public.js";
import { approveDevicePairing } from "../../../src/infra/device-pairing-approval.js";
import { deviceAuthTokenForWire } from "../../../src/infra/device-pairing-token-utils.js";
import { ensureDeviceToken, revokeDeviceToken } from "../../../src/infra/device-pairing-tokens.js";
import { requestDevicePairing } from "../../../src/infra/device-pairing.js";
import { ensureCanonicalUserProfileForEmail } from "../../../src/state/user-profile-writes.js";
import { createOpenClawTestState } from "../../../src/test-utils/openclaw-test-state.js";
import { getFreePort } from "../../../src/test-utils/ports.js";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.js";

const pluginId = "personal-cookie-proof";
const source = 'export default { id: "personal-cookie-proof" };';
const users = Array.from(
  { length: 150 },
  (_, index) => `person-${String(index).padStart(3, "0")}@example.test`,
);
let token = "";
let assetPath = "";

const suite = createControlUiE2eSuite({
  name: "Personal plugin cookie through a real Gateway",
  startServerBeforeBrowser: true,
  setupTimeoutMs: 180_000,
  async startServer() {
    const state = await createOpenClawTestState({
      label: "personal-plugin-cookie",
      layout: "home",
      env: {
        OPENCLAW_SKIP_BROWSER_CONTROL_SERVER: "1",
        OPENCLAW_SKIP_CANVAS_HOST: "1",
        OPENCLAW_SKIP_CHANNELS: "1",
        OPENCLAW_SKIP_CRON: "1",
        OPENCLAW_SKIP_GMAIL_WATCHER: "1",
        OPENCLAW_SKIP_PROVIDERS: "1",
        OPENCLAW_TEST_MINIMAL_GATEWAY: "0",
        VITEST: "1",
      },
    });
    let gateway: GatewayServer | undefined;
    const close = async () => {
      await gateway?.close();
      await state.cleanup();
    };
    try {
      const port = await getFreePort();
      const root = state.path("plugin");
      await mkdir(path.join(root, "dist/control-ui"), { recursive: true });
      await writeFile(path.join(root, "dist/control-ui/index.js"), source);
      await writeFile(
        path.join(root, "index.ts"),
        `export default { id: "${pluginId}", register() {} };`,
      );
      await writeFile(
        path.join(root, "package.json"),
        JSON.stringify({
          name: pluginId,
          version: "1.0.0",
          type: "module",
          openclaw: { extensions: ["./index.ts"] },
        }),
      );
      await writeFile(
        path.join(root, "openclaw.plugin.json"),
        JSON.stringify({
          id: pluginId,
          name: "Personal cookie proof",
          activation: { onStartup: true },
          configSchema: { type: "object", additionalProperties: false, properties: {} },
          controlUi: { entry: "dist/control-ui/index.js" },
          uiCapabilities: ["page"],
        }),
      );
      const uiRoot = state.path("ui");
      await mkdir(uiRoot, { recursive: true });
      await writeFile(
        path.join(uiRoot, "index.html"),
        "<!doctype html><title>Cookie transport</title>",
      );
      const trustedProxy = {
        allowLoopback: true,
        userHeader: "x-forwarded-user",
        requiredHeaders: ["x-forwarded-proto"],
        allowUsers: users,
      };
      await state.writeConfig({
        update: { channel: "stable" },
        gateway: {
          port,
          auth: { mode: "trusted-proxy", trustedProxy },
          trustedProxies: ["127.0.0.1", "::1"],
          controlUi: { root: uiRoot, experimental: { customPlugins: true } },
          roles: {
            default: "reader",
            definitions: {
              reader: { sessions: { others: "view" }, agents: "*", scopes: ["operator.read"] },
            },
          },
        },
        plugins: {
          allow: [pluginId],
          load: { paths: [root] },
          entries: { [pluginId]: { enabled: true } },
        },
        cron: { enabled: false },
      });
      state.applyEnv();
      const { startGatewayServer } = await import("../../../src/gateway/server.js");
      gateway = await startGatewayServer(port, { bind: "loopback", sidecarStartup: "defer" });
      await gateway.startupSettled;
      const profile = await ensureCanonicalUserProfileForEmail(users[0]!);
      const scopes = ["operator.read"];
      const requested = await requestDevicePairing({
        deviceId: "personal-cookie-browser",
        publicKey: "synthetic-cookie-browser-key",
        role: "operator",
        scopes,
        clientId: "openclaw-control-ui",
        clientMode: "webchat",
      });
      const approved = await approveDevicePairing(requested.request.requestId, {
        callerScopes: ["operator.admin"],
      });
      expect(approved?.status).toBe("approved");
      const issued = await ensureDeviceToken({
        deviceId: "personal-cookie-browser",
        role: "operator",
        scopes,
        person: {
          profileId: profile.id,
          deviceScopes: scopes,
          authPolicy: captureGatewayAuthPolicy(getRuntimeConfig(), {
            role: "operator",
            authMethod: "trusted-proxy",
            verifiedIdentity: users[0],
          }),
        },
      });
      expect(issued?.person).toBeDefined();
      token = deviceAuthTokenForWire(issued!);
      const catalog = await listControlUiPluginCatalog();
      assetPath = catalog.plugins.find((entry) => entry.pluginId === pluginId)?.entryUrl ?? "";
      expect(assetPath, JSON.stringify(catalog.diagnostics)).not.toBe("");
      return { baseUrl: `http://127.0.0.1:${port}/`, close };
    } catch (error) {
      await close();
      throw error;
    }
  },
});

suite.define(() => {
  it("retains a personal read cookie with 150 allowed proxy users and sends it to the protected asset", async () => {
    const assetUrl = new URL(assetPath, suite.server.baseUrl).href;
    expect((await fetch(assetUrl)).status).toBe(401);
    await suite.withPage({ serviceWorkers: "block" }, async ({ context, page }) => {
      await page.setExtraHTTPHeaders({
        authorization: `Bearer ${token}`,
        "x-forwarded-for": "192.0.2.10",
        "x-forwarded-proto": "http",
        "x-forwarded-user": users[0]!,
      });
      const bootstrap = await page.goto(
        new URL("control-ui-config.json", suite.server.baseUrl).href,
      );
      expect(bootstrap?.status()).toBe(200);
      const headers = (await bootstrap!.headersArray()).filter(
        (header) => header.name.toLowerCase() === "set-cookie",
      );
      const cookie = headers.find((header) =>
        header.value.includes(`/plugins/control-ui/${pluginId}/`),
      )?.value;
      expect(cookie).toBeDefined();
      const pair = cookie!.split(";", 1)[0]!;
      const separator = pair.indexOf("=");
      const name = pair.slice(0, separator);
      const value = pair.slice(separator + 1);
      const retained = (await context.cookies(assetUrl)).some(
        (entry) => entry.name === name && entry.value === value,
      );
      await page.setExtraHTTPHeaders({});
      const protectedResponse = await page.goto(assetUrl);
      const outcome = {
        allowUsers: users.length,
        setCookieBytes: Buffer.byteLength(cookie!),
        nameValueBytes: Buffer.byteLength(name) + Buffer.byteLength(value),
        retained,
        protectedStatus: protectedResponse?.status(),
        protectedBodyMatches: (await protectedResponse?.text()) === source,
        authorizationSent: Boolean(
          (await protectedResponse?.request().allHeaders())?.authorization,
        ),
      };
      await writeFile(
        path.join(suite.artifactDir, "personal-plugin-cookie.json"),
        JSON.stringify(outcome, null, 2) + "\n",
      );
      console.log("personal-plugin-cookie", JSON.stringify(outcome));
      expect(outcome).toMatchObject({
        retained: true,
        protectedStatus: 200,
        protectedBodyMatches: true,
        authorizationSent: false,
      });
      expect(outcome.nameValueBytes).toBeLessThanOrEqual(4096);
      const uncachedAsset = () =>
        page.evaluate(async (url) => {
          const response = await fetch(url, { cache: "no-store" });
          return { status: response.status, body: await response.text() };
        }, assetUrl);
      const proxyHeaders = (user: string) => ({
        "x-forwarded-for": "192.0.2.10",
        "x-forwarded-proto": "http",
        "x-forwarded-user": user,
        "x-openclaw-scopes": "",
      });
      await page.setExtraHTTPHeaders(proxyHeaders(users[1]!));
      const switched = await uncachedAsset();
      expect(switched.status).toBe(403);
      expect(switched.body).not.toBe(source);
      await page.setExtraHTTPHeaders(proxyHeaders(users[0]!));
      const restored = await uncachedAsset();
      expect(restored).toEqual({ status: 200, body: source });
      await page.setExtraHTTPHeaders({});
      expect(
        await revokeDeviceToken({ deviceId: "personal-cookie-browser", role: "operator" }),
      ).toMatchObject({ ok: true });
      const revoked = await uncachedAsset();
      expect(revoked.status).toBe(401);
      expect(revoked.body).not.toBe(source);
      const receipt = {
        ...outcome,
        switchedStatus: switched.status,
        restoredStatus: restored.status,
        revokedStatus: revoked.status,
      };
      await writeFile(
        path.join(suite.artifactDir, "personal-plugin-cookie.json"),
        JSON.stringify(receipt, null, 2) + "\n",
      );
      console.log("personal-plugin-cookie-lifetime", JSON.stringify(receipt));
    });
  });
});

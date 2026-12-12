import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import type { GatewayControlUiConfig } from "../config/types.gateway.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { approveDevicePairing } from "../infra/device-pairing-approval.js";
import { deviceAuthTokenForWire } from "../infra/device-pairing-token-utils.js";
import { ensureDeviceToken } from "../infra/device-pairing-tokens.js";
import { requestDevicePairing } from "../infra/device-pairing.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../plugins/runtime.js";
import { createPluginRecord } from "../plugins/status.test-helpers.js";
import { ensureCanonicalUserProfileForEmail } from "../state/user-profile-writes.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { captureGatewayAuthPolicy } from "./auth-policy.js";
import type { ResolvedGatewayAuth as Auth } from "./auth.js";
import { CONTROL_UI_BOOTSTRAP_CONFIG_ATTRIBUTE } from "./control-ui-bootstrap-contract.js";
import { startControlUiFixture } from "./control-ui-fixture.test-support.js";

afterEach(() => resetPluginRuntimeStateForTest());

it("serves configured viewer policy without granting plugin or config access", () =>
  withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const root = state.workspaceDir;
    await fs.writeFile(path.join(root, "index.html"), "<html><head></head><body></body></html>");
    await fs.mkdir(path.join(root, "dist/control-ui"), { recursive: true });
    await fs.writeFile(path.join(root, "dist/control-ui/index.js"), "export default {};");
    const panel = {
      id: "private-panel",
      controlUi: { entry: "dist/control-ui/index.js" },
      uiCapabilities: ["page"],
    } satisfies Parameters<typeof createPluginRecord>[0];
    const registry = createEmptyPluginRegistry();
    registry.plugins.push(createPluginRecord({ ...panel, origin: "bundled", rootDir: root }));
    await fs.writeFile(
      path.join(root, "openclaw.plugin.json"),
      JSON.stringify({
        ...panel,
        configSchema: { type: "object", additionalProperties: false },
      }),
    );
    setActivePluginRegistry(registry);
    const trustedProxy = { userHeader: "x-viewer-email", allowLoopback: true };
    const auth: Auth = { mode: "trusted-proxy", trustedProxy, allowTailscale: false };
    const controlUi: GatewayControlUiConfig = { basePath: "/control", embedSandbox: "scripts" };
    const config: OpenClawConfig = {
      agents: { entries: { main: { workspace: root } } },
      gateway: {
        auth: { mode: "trusted-proxy", trustedProxy },
        trustedProxies: ["127.0.0.1"],
        controlUi,
      },
      mcp: { servers: { privateServer: { command: "private-command" } } },
    };
    setRuntimeConfigSnapshot(config);
    await using server = await startControlUiFixture({
      basePath: "/control",
      config,
      getRuntimeConfig: () => config,
      auth,
      trustedProxies: ["127.0.0.1"],
      root: { kind: "resolved", path: root },
    });
    const origin = `${server.origin}/control`;
    const viewerEmail = "viewer@example.test";
    const read = (route: string, scopes?: string, method = "GET", token?: string) =>
      fetch(`${origin}${route}`, {
        method,
        headers:
          scopes === undefined
            ? {}
            : {
                "x-viewer-email": viewerEmail,
                ...(token ? { authorization: `Bearer ${token}` } : {}),
                "x-forwarded-for": "203.0.113.42",
                "x-openclaw-scopes": scopes,
              },
      });
    for (const embedSandbox of ["scripts", "strict", "trusted"] as const) {
      controlUi.embedSandbox = embedSandbox;
      setRuntimeConfigSnapshot(config);
      const response = await read("/control-ui-config.json", "operator.sessions.read");
      expect(response.status, `${embedSandbox}: ${await response.clone().text()}`).toBe(200);
      const bootstrap = await response.json();
      expect(bootstrap).toMatchObject({
        basePath: "/control",
        embedSandbox,
        pluginAssetsRequireAuth: true,
        pluginControlUiModules: [],
        pluginFrameGrants: [],
      });
      expect(bootstrap.preferences.config).toBeUndefined();
      expect(JSON.stringify(bootstrap)).not.toContain("private-command");
      expect(response.headers.get("set-cookie")).toBeNull();
      const document = await read("/", "operator.sessions.read");
      expect(document.status).toBe(200);
      const html = await document.text();
      expect(html).toContain(CONTROL_UI_BOOTSTRAP_CONFIG_ATTRIBUTE);
      expect(html).toContain(`&quot;embedSandbox&quot;:&quot;${embedSandbox}&quot;`);
      expect(html).not.toMatch(/private-panel|private-command/);
    }
    const unpairedAdmin = await read("/control-ui-config.json", "operator.admin");
    expect(unpairedAdmin.status).toBe(200);
    expect(await unpairedAdmin.json()).toMatchObject({
      pluginControlUiModules: [],
      pluginFrameGrants: [],
    });
    const profile = await ensureCanonicalUserProfileForEmail(viewerEmail);
    const deviceId = "control-ui-bootstrap-admin";
    const scopes = ["operator.admin"];
    const { request } = await requestDevicePairing({
      deviceId,
      publicKey: deviceId,
      role: "operator",
      scopes,
      clientId: "openclaw-control-ui",
      clientMode: "webchat",
    });
    await approveDevicePairing(request.requestId, { callerScopes: scopes });
    const grant = await ensureDeviceToken({
      deviceId,
      role: "operator",
      scopes,
      person: {
        profileId: profile.id,
        deviceScopes: scopes,
        authPolicy: captureGatewayAuthPolicy(config, {
          role: "operator",
          authMethod: "trusted-proxy",
          verifiedIdentity: viewerEmail,
        }),
      },
    });
    if (!grant?.person) {
      throw new Error("Expected an approved personal administrator credential");
    }
    const admin = await read(
      "/control-ui-config.json",
      scopes[0],
      "GET",
      deviceAuthTokenForWire(grant),
    );
    expect(admin.status).toBe(200);
    const full = await admin.json();
    expect(full.pluginControlUiModules).toHaveLength(1);
    expect(full.pluginFrameGrants).toHaveLength(1);
    expect(full.preferences.config.mcp.servers.privateServer.command).toBe("private-command");
    const head = await read("/control-ui-config.json", "operator.sessions.read", "HEAD");
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
    for (const scopes of [undefined, "operator.approvals"]) {
      const denied = await read("/control-ui-config.json", scopes);
      expect(denied.status).toBe(scopes === undefined ? 401 : 403);
      expect(await denied.text()).not.toContain("embedSandbox");
      const document = await read("/", scopes);
      expect(await document.text()).not.toContain(CONTROL_UI_BOOTSTRAP_CONFIG_ATTRIBUTE);
    }
  }));

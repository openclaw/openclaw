import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import type { GatewayControlUiConfig } from "../config/types.gateway.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../plugins/runtime.js";
import { createPluginRecord } from "../plugins/status.test-helpers.js";
import { escapeHtml } from "../shared/html-escape.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { resolveGatewayAuthForConfig } from "./auth-resolve.js";
import { CONTROL_UI_BOOTSTRAP_CONFIG_ATTRIBUTE } from "./control-ui-bootstrap-contract.js";
import { startControlUiFixture } from "./control-ui-fixture.test-support.js";

afterEach(() => resetPluginRuntimeStateForTest());

it("serves viewer policy and plugin UI without granting config access", () =>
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
    const start = (cfg: OpenClawConfig) => {
      setRuntimeConfigSnapshot(cfg);
      return startControlUiFixture({
        basePath: "/control",
        config: cfg,
        getRuntimeConfig: () => cfg,
        auth: resolveGatewayAuthForConfig({ config: cfg, env: {} }),
        trustedProxies: cfg.gateway?.trustedProxies,
        root: { kind: "resolved", path: root },
      });
    };
    await using server = await start(config);
    const origin = `${server.origin}/control`;
    const pluginPath = "/control/__openclaw__/plugins/control-ui/private-panel/";
    const read = (route: string, scopes?: string, method = "GET") =>
      fetch(`${origin}${route}`, {
        method,
        headers:
          scopes === undefined
            ? {}
            : {
                "x-viewer-email": "viewer@example.test",
                "x-forwarded-for": "203.0.113.42",
                "x-openclaw-scopes": scopes,
              },
      });
    const pluginUi = {
      pluginControlUiModules: [
        {
          pluginId: panel.id,
          entryUrl: expect.stringMatching(new RegExp(`^${pluginPath}[a-f0-9]{64}/index[.]js$`)),
          uiCapabilities: ["page"],
        },
      ],
      pluginFrameGrants: [{ pluginId: panel.id, path: pluginPath, match: "prefix" }],
    };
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
        ...pluginUi,
      });
      expect(bootstrap.preferences.config).toBeUndefined();
      expect(JSON.stringify(bootstrap)).not.toContain("private-command");
      expect(response.headers.getSetCookie()).toEqual([
        expect.stringContaining(`Path=${pluginPath}; HttpOnly; Secure; SameSite=Strict`),
      ]);
      const document = await read("/", "operator.sessions.read");
      expect(document.status).toBe(200);
      const html = await document.text();
      expect(html).toContain(
        `${CONTROL_UI_BOOTSTRAP_CONFIG_ATTRIBUTE}="${escapeHtml(JSON.stringify(bootstrap))}"`,
      );
      expect(html).not.toContain("private-command");
    }
    const declaredAdmin = await read("/control-ui-config.json", "operator.admin");
    expect(declaredAdmin.status).toBe(200);
    const limited = await declaredAdmin.json();
    expect(limited).toMatchObject(pluginUi);
    expect(limited.preferences.config).toBeUndefined();
    expect(JSON.stringify(limited)).not.toContain("private-command");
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

    const token = "test-token";
    await using owner = await start({
      ...config,
      gateway: { auth: { mode: "token", token }, controlUi },
    });
    const admin = await fetch(`${owner.origin}/control/control-ui-config.json`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(admin.status).toBe(200);
    const full = await admin.json();
    expect(full).toMatchObject(pluginUi);
    expect(full.preferences.config.mcp.servers.privateServer.command).toBe("private-command");
  }));

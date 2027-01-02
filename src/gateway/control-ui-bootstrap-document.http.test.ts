import fs from "node:fs";
import { IncomingMessage } from "node:http";
import { Socket } from "node:net";
import path from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  onTrustedInternalDiagnosticEvent,
  waitForDiagnosticEventsDrained,
  type DiagnosticEventPayload,
} from "../infra/diagnostic-events.js";
import { escapeHtml } from "../shared/html-escape.js";
import { CONTROL_UI_BOOTSTRAP_CONFIG_ATTRIBUTE } from "./control-ui-bootstrap-contract.js";
import * as pluginAssets from "./control-ui-plugin-assets.js";
import { handleControlUiHttpRequest } from "./control-ui.js";
import { makeMockHttpResponse } from "./test-http-response.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => vi.restoreAllMocks());

it.each([false, true])(
  "embeds the endpoint payload only in admitted documents (catalog failure: %s)",
  async (catalogFails) => {
    const phases: Extract<DiagnosticEventPayload, { type: "diagnostic.phase.completed" }>[] = [];
    const stop = onTrustedInternalDiagnosticEvent(
      (event) => {
        if (event.type === "diagnostic.phase.completed") {
          phases.push(event);
        }
      },
      { includeTrusted: ["diagnostic.phase.completed"] },
    );
    onTestFinished(stop);
    const plugin = {
      pluginId: "review",
      name: "Review",
      revision: "one",
      entryUrl: "/control/__openclaw__/plugins/control-ui/review/one/index.js",
      styles: ["/control/__openclaw__/plugins/control-ui/review/one/index.css"],
      imports: ["/control/__openclaw__/plugins/control-ui/review/one/chunk.js"],
    };
    const catalog = vi.spyOn(pluginAssets, "listControlUiPluginCatalog");
    if (catalogFails) {
      catalog.mockRejectedValue(new Error("plugin registry is no longer active"));
    } else {
      catalog.mockResolvedValue({ revision: "catalog-one", plugins: [plugin], diagnostics: [] });
    }
    const root = dirs.make("bootstrap-document-");
    fs.writeFileSync(
      path.join(root, "index.html"),
      "<!doctype html>\n<html><head></head><body><openclaw-app></openclaw-app></body></html>",
    );
    const name = '"><script>alert(1)</script> $$ $`';
    const config: OpenClawConfig = {
      agents: { entries: { main: { workspace: root, identity: { name, emoji: "🔭" } } } },
      gateway: { terminal: { enabled: false } },
      timeouts: catalogFails
        ? {
            "control-ui.idle-socket": 0,
            "control-ui.opening-history": 2_147_000_001,
            "control-ui.saved-page": 0,
          }
        : {
            "control-ui.idle-socket": 21_000,
            "control-ui.opening-history": 90_000,
            "control-ui.reply-probe": 24_000,
            "control-ui.saved-page": 5_000,
            other: 100,
          },
    };
    const options = {
      basePath: "/control",
      root: { kind: "resolved" as const, path: root },
      config,
      getRuntimeConfig: () => config,
      auth: { mode: "token" as const, token: "test-token", allowTailscale: false },
    };
    const request = async (url: string, admitted: boolean, authorized: boolean, method = "GET") => {
      const req = new IncomingMessage(new Socket());
      req.url = url;
      req.method = method;
      req.headers = authorized ? { authorization: "Bearer test-token" } : {};
      const response = makeMockHttpResponse();
      await handleControlUiHttpRequest(req, response.res, {
        ...options,
        ...(admitted
          ? { sessionEntryPath: "/control/chat/main/topic", isSessionEntryCurrent: () => true }
          : {}),
      });
      return { ...response, body: String(response.end.mock.calls[0]?.[0] ?? "") };
    };
    const endpoint = await request("/control/control-ui-config.json", false, true);
    expect(endpoint.res.statusCode).toBe(200);
    expect(JSON.parse(endpoint.body).chatTimeouts).toEqual(
      catalogFails
        ? { idleMs: 33_000, historyMs: 30_000, replyProbeMs: 15_000 }
        : { idleMs: 21_000, historyMs: 90_000, replyProbeMs: 24_000 },
    );
    expect(JSON.parse(endpoint.body)).toMatchObject({
      assistantName: name,
      assistantAvatar: "🔭",
      terminalEnabled: false,
      pluginControlUiModules: catalogFails ? [] : [plugin],
    });
    const document = await request("/control/chat/main/topic", true, true);
    expect(document.res.statusCode).toBe(200);
    expect(document.body).toContain(
      `${CONTROL_UI_BOOTSTRAP_CONFIG_ATTRIBUTE}="${escapeHtml(endpoint.body)}"`,
    );
    expect(document.body).not.toContain("<script>alert(1)</script>");
    expect(document.setHeader).toHaveBeenCalledWith("Cache-Control", "private, no-store");

    const anonymous = await request("/control/", false, false);
    expect(anonymous.res.statusCode).toBe(200);
    expect(anonymous.body).not.toContain(CONTROL_UI_BOOTSTRAP_CONFIG_ATTRIBUTE);
    expect(anonymous.body).not.toContain("alert(1)");
    expect(anonymous.setHeader).toHaveBeenCalledWith(
      "X-OpenClaw-Saved-Page-Wait-Ms",
      catalogFails ? 3_000 : 5_000,
    );
    const probe = await request("/control/", false, false, "HEAD");
    expect(probe.setHeader).toHaveBeenCalledWith(
      "X-OpenClaw-Saved-Page-Wait-Ms",
      catalogFails ? 3_000 : 5_000,
    );
    const denied = await request("/control/chat/main/topic", true, false);
    expect(denied.res.statusCode).toBe(200);
    expect(denied.body).not.toContain(CONTROL_UI_BOOTSTRAP_CONFIG_ATTRIBUTE);
    await waitForDiagnosticEventsDrained();
    expect(phases.length).toBeGreaterThan(0);
    for (const phase of phases) {
      expect(phase.details).toBeUndefined();
    }
  },
);

it.each(
  [undefined, false, true].flatMap((enabled) =>
    ["", "/control"].map((basePath) => ({ enabled, basePath })),
  ),
)(
  "serves only public ID policy to an anonymous popup (enabled=$enabled, basePath=$basePath)",
  async ({ enabled, basePath }) => {
    const root = dirs.make("id-callback-document-");
    fs.writeFileSync(path.join(root, "index.html"), "<html><head></head><body></body></html>");
    const config: OpenClawConfig = {
      agents: { entries: { main: { identity: { name: "Private owner profile" } } } },
      gateway: { openclawId: { enabled } },
    };
    const req = new IncomingMessage(new Socket());
    req.url = `${basePath}/openclaw-id/callback`;
    req.method = "GET";
    req.headers = {};
    const response = makeMockHttpResponse();
    await handleControlUiHttpRequest(req, response.res, {
      basePath,
      root: { kind: "resolved", path: root },
      config,
      getRuntimeConfig: () => config,
      auth: { mode: "token", token: "synthetic-gateway-token", allowTailscale: false },
    });
    const body = String(response.end.mock.calls[0]?.[0] ?? "");
    expect(response.res.statusCode).toBe(200);
    expect(body).not.toContain(CONTROL_UI_BOOTSTRAP_CONFIG_ATTRIBUTE);
    expect(body).not.toContain("Private owner profile");
    expect(body).toContain(`data-openclaw-control-ui-base-path="${basePath}"`);
    expect(body.includes('data-openclaw-id-enabled="true"')).toBe(enabled === true);
  },
);

import fs from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import { JSDOM } from "jsdom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { createThemePaletteFixture } from "../../test/helpers/theme-fixture.ts";
import { inlineControlUiDocumentTheme } from "../../ui/config/control-ui-document-theme.ts";
import { makeBootRecord } from "../../ui/src/app/bootstrap.test-support.ts";
import { reloadControlUiDocument } from "../../ui/src/app/stale-chunk-reload.ts";
import { normalizeThemePalette } from "../../ui/src/app/theme-palette.ts";
import { sessionNavigationTarget } from "../../ui/src/lib/sessions/route-navigation.ts";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import { computeInlineScriptHashes } from "./control-ui-csp.js";
import { AUTH_TOKEN, createTestGatewayServer, sendRequest } from "./server-http.test-harness.js";
import { createSessionRowProjectionFixture } from "./session-row-projection.test-support.js";
const { resolveSession, reader, active, mediaToken, widgetToken } = vi.hoisted(() => ({
  resolveSession: vi.fn(),
  reader: vi.fn(),
  active: vi.fn(),
  mediaToken: vi.fn(),
  widgetToken: vi.fn(),
}));
vi.mock(import("./control-ui-session-path-resolve.js"), async (importOriginal) => ({
  ...(await importOriginal()),
  resolveControlUiSessionPath: resolveSession,
}));
vi.mock(import("./control-ui-public-session-read.js"), async (importOriginal) => ({
  ...(await importOriginal()),
  readPublicSessionShare: reader,
  isPublicSessionShareActive: active,
}));
vi.mock(import("./control-ui-public-session-token.js"), async (importOriginal) => ({
  ...(await importOriginal()),
  mintExistingPublicSessionShareToken: mediaToken,
  mintPublicSessionWidgetToken: widgetToken,
}));
vi.mock(import("./session-row-projection-access.js"), async (importOriginal) => ({
  ...(await importOriginal()),
  getSessionRowProjection: () => projection,
}));
const key = "agent:main:dashboard:12345678-aaaa-4000-8000-000000000001";
let projection: ReturnType<typeof createSessionRowProjectionFixture>;
const route = "/control/chat/main/launch-12345678aaaa40008000000000000001";
const servers: Server[] = [];
const dirs = useAutoCleanupTempDirTracker(afterEach);
function server(
  mode: "token" | "password" = "token",
  document = "<html><head></head><body><openclaw-app></openclaw-app></body></html>",
) {
  const cfg = { gateway: { publicOrigin: "https://example.test", trustedProxies: ["127.0.0.1"] } };
  setRuntimeConfigSnapshot(cfg);
  const root = dirs.make("chat-deeplink-");
  fs.writeFileSync(path.join(root, "index.html"), document);
  const created = createTestGatewayServer({
    resolvedAuth: { ...AUTH_TOKEN, mode, password: "test-password" },
    overrides: {
      controlUiEnabled: true,
      controlUiBasePath: "/control",
      controlUiRoot: { kind: "resolved", path: root },
      getRuntimeConfig: () => cfg,
    },
  });
  servers.push(created);
  return created;
}
function request(
  instance: Server,
  requestPath = route,
  headers?: Record<string, string>,
  method?: string,
) {
  return sendRequest(instance, {
    path: requestPath,
    headers,
    method,
    host: "localhost",
    remoteAddress: "127.0.0.1",
  });
}
beforeEach(() => {
  setRuntimeConfigSnapshot({ agents: { entries: { main: {} } } });
  projection = createSessionRowProjectionFixture({
    cfg: { agents: { entries: { main: {} } } },
    store: {
      [key]: {
        sessionId: "generation",
        updatedAt: 1,
        publicShare: { id: "a".repeat(48), sessionId: "generation", createdAt: 1 },
      },
    },
  });

  resolveSession.mockReset().mockResolvedValue({ key, agentId: "main" });
  reader.mockReset().mockResolvedValue({
    title: "Public launch notes",
    messages: [{ role: "assistant", content: "Published answer" }],
    truncated: false,
  });
  active.mockReset().mockReturnValue(true);
  mediaToken.mockReset().mockResolvedValue(`v1.${"a".repeat(96)}`);
  widgetToken.mockReset().mockResolvedValue("v1.document-only");
});
afterEach(() => {
  for (const instance of servers.splice(0)) {
    instance.emit("close");
  }
  projection.dispose();
  clearRuntimeConfigSnapshot();
});

describe("canonical anonymous HTTP entry", () => {
  it.each([200, 404])(
    "restores the saved palette in the %s canonical document before its probe settles",
    async (status) => {
      const index = await inlineControlUiDocumentTheme(
        fs.readFileSync(new URL("../../ui/index.html", import.meta.url), "utf8"),
      );
      if (status === 404) {
        resolveSession.mockResolvedValue(null);
      }
      const response = await request(server("token", index));
      expect(response.res.statusCode).toBe(status);
      const html = response.getBody();
      const header = (name: string) =>
        response.setHeader.mock.calls.findLast(([headerName]) => headerName === name)?.[1];
      const csp = String(header("Content-Security-Policy"));
      for (const hash of computeInlineScriptHashes(html)) {
        expect(csp).toContain(`'${hash}'`);
      }
      expect(csp.split("script-src ")[1]?.split(";")[0]).not.toContain("unsafe-inline");
      expect(header("Cache-Control")).toBe("no-store");
      const palette = normalizeThemePalette(
        "light",
        createThemePaletteFixture({ background: "#ffeecc" }),
      );
      const scope = "wss://example.test/control";
      for (const condition of [
        "valid",
        "builtin",
        "missing",
        "wrong-credential",
        "native-ios",
      ] as const) {
        const probe = vi.fn().mockReturnValue(new Promise(() => {}));
        const page = new JSDOM(html, {
          url: "https://example.test" + route,
          runScripts: "dangerously",
          beforeParse(window) {
            Reflect.set(window, "TextEncoder", TextEncoder);
            Reflect.set(window, "AbortSignal", AbortSignal);
            Reflect.set(window, "fetch", probe);
            if (condition === "native-ios") {
              Reflect.set(window, "__OPENCLAW_NATIVE_EMBED__", {
                platform: "ios",
                formFactor: "phone",
              });
            }
            if (condition === "missing") {
              return;
            }
            window.sessionStorage.setItem(
              `openclaw.control.token.v1:${scope}`,
              condition === "wrong-credential" ? "other-token" : "test-token",
            );
            window.localStorage.setItem(
              `openclaw.control.settings.v1:${scope}`,
              JSON.stringify({
                theme: condition === "builtin" ? "rose" : "user/saved",
                themeMode: "light",
              }),
            );
            window.localStorage.setItem(
              `openclaw.control.bootRecord.v1:${scope}`,
              JSON.stringify(
                makeBootRecord(scope, {
                  authMethod: "token",
                  theme: { id: "user/saved", palette: { light: palette, dark: palette } },
                }),
              ),
            );
          },
        });
        try {
          expect(probe).toHaveBeenCalledTimes(1);
          expect(
            page.window.document.querySelector("main")?.hasAttribute("data-entry-pending"),
          ).toBe(status === 404);
          expect(page.window.document.documentElement.dataset.theme).toBe(
            condition === "valid"
              ? "custom-light"
              : condition === "builtin"
                ? "rose-light"
                : undefined,
          );
          if (condition === "builtin") {
            const link = page.window.document.getElementById("openclaw-theme-palette-rose");
            expect(link?.getAttribute("href")).toBe("/control/themes/rose.css");
            expect(link?.getAttribute("blocking")).toBe("render");
          }
          const readerElement = page.window.document.querySelector(".reader");
          if (readerElement && condition !== "builtin") {
            const accent =
              page.window.getComputedStyle(readerElement).getPropertyValue("--accent").trim() ||
              page.window
                .getComputedStyle(page.window.document.documentElement)
                .getPropertyValue("--accent")
                .trim();
            expect(accent).toBe(condition === "valid" ? palette.accent : "#cd3535");
          }
          const style = page.window.document.getElementById("openclaw-custom-theme");
          if (condition === "valid") {
            expect(style?.textContent).toContain("--bg: #ffeecc;");
          } else {
            expect(style).toBeNull();
          }
        } finally {
          page.window.close();
        }
      }
    },
  );

  it("renders widgets with document-scoped links on the canonical chat route", async () => {
    reader.mockResolvedValue({
      title: "Public chart",
      messages: [{ role: "assistant", content: '[embed ref="chart" /]' }],
      truncated: false,
    });
    const response = await request(server());
    expect(response.res.statusCode).toBe(200);
    expect(widgetToken).toHaveBeenCalledWith(expect.objectContaining({ sessionKey: key }), "chart");
    expect(response.getBody()).toContain(
      'src="/control/share/session/media?widget=v1.document-only"',
    );
  });
  it("keeps published text available when no token identity is present", async () => {
    mediaToken.mockResolvedValue(undefined);
    const response = await request(server());
    expect(response.res.statusCode).toBe(200);
    expect(response.getBody()).toContain("Published answer");
  });

  it("reloads the exact short-session address produced by new-session navigation", async () => {
    const sessionKey = "agent:main:dashboard:12345678-aaaa-4000-8000-000000000001";
    const target = sessionNavigationTarget({
      face: "chat",
      sessionKey,
      navigationKey: sessionKey,
      focusComposer: true,
      fallbackAgentId: "main",
      basePath: "/control",
    });
    expect(target.options.search).toContain("__openclawSessionKey=");
    expect(target.options.search).toContain("__openclawComposerFocus=1");
    const instance = server();
    const response = await sendRequest(instance, {
      path: target.options.pathname + (target.options.search ?? ""),
      host: "gateway.lan:18789",
      remoteAddress: "192.168.1.25",
    });
    expect(response.res.statusCode).toBe(200);
    expect(response.getBody()).toContain("<openclaw-app>");
    expect(resolveSession).not.toHaveBeenCalled();
    expect(reader).not.toHaveBeenCalled();

    const returnPath = target.options.pathname + (target.options.search ?? "");
    const entry = `/control/__openclaw__/session-entry?${new URLSearchParams({ path: returnPath })}`;
    expect((await request(instance, entry + "&probe=1")).res.statusCode).toBe(401);
    const app = await request(instance, entry);
    expect(app.res.statusCode).toBe(200);
    expect(app.getBody()).toContain("<openclaw-app>");
    expect(app.getBody()).toContain(JSON.stringify(returnPath));
    expect(resolveSession).not.toHaveBeenCalled();
    expect(reader).not.toHaveBeenCalled();
  });

  it("reloads a new bot while its preferred chat face is still resolving", async () => {
    const agentId = "bot-11111111-2222-4333-8444-555555555555";
    const target = sessionNavigationTarget({
      face: "chat",
      sessionKey: `agent:${agentId}:main`,
      fallbackAgentId: agentId,
      basePath: "/control",
      preferenceDerivedFace: true,
    });
    const requestPath = target.options.pathname + (target.options.search ?? "");
    resolveSession.mockResolvedValue(null);
    const instance = server();
    const local = await sendRequest(instance, {
      path: requestPath,
      host: "gateway.lan:18789",
      remoteAddress: "192.168.1.25",
    });
    expect(local.res.statusCode).toBe(200);
    expect(local.getBody()).toContain("<openclaw-app>");
    expect(resolveSession).not.toHaveBeenCalled();
    const privateChat = await request(instance, requestPath);
    expect(privateChat.res.statusCode).toBe(404);
    expect(privateChat.getBody()).toContain('data-gateway-path="/control"');
    expect(privateChat.getBody()).not.toContain("Published answer");
    const entry = `/control/__openclaw__/session-entry?${new URLSearchParams({ path: requestPath })}`;
    expect((await request(instance, `${entry}&probe=1`)).res.statusCode).toBe(401);
    const app = await request(instance, entry);
    expect(app.res.statusCode).toBe(200);
    expect(app.getBody()).toContain("<openclaw-app>");
    expect(reader).not.toHaveBeenCalled();
  });

  it("reloads a chat through the exact recovery URL without exposing its private transcript", async () => {
    const replace = vi.fn();
    const url = new URL(`${route}?draft=Follow+up&dashboard=expanded`, "http://localhost");
    vi.stubGlobal("window", { location: { replace } });
    try {
      reloadControlUiDocument(url);
    } finally {
      vi.unstubAllGlobals();
    }
    const recoveryUrl = new URL(replace.mock.calls[0]![0]);
    const recoveryPath = recoveryUrl.pathname + recoveryUrl.search;
    resolveSession.mockResolvedValue(null);
    const instance = server();
    const privateChat = await request(instance, recoveryPath);
    expect(privateChat.res.statusCode).toBe(404);
    expect(privateChat.getBody()).toContain('data-gateway-path="/control"');
    expect(privateChat.getBody()).not.toContain("Published answer");
    const entry = `/control/__openclaw__/session-entry?${new URLSearchParams({ path: recoveryPath })}`;
    expect((await request(instance, `${entry}&probe=1`)).res.statusCode).toBe(401);
    const app = await request(instance, entry);
    expect(app.res.statusCode).toBe(200);
    expect(app.getBody()).toContain("<openclaw-app>");
    expect(app.getBody()).toContain(JSON.stringify(recoveryPath));
    const nonSecureApp = await sendRequest(instance, {
      path: recoveryPath,
      host: "gateway.lan:18789",
      remoteAddress: "192.168.1.25",
    });
    expect(nonSecureApp.res.statusCode).toBe(200);
    expect(nonSecureApp.getBody()).toContain("<openclaw-app>");
    expect(reader).not.toHaveBeenCalled();
  });

  it.each([
    { mode: "token", secureProxy: false },
    { mode: "password", secureProxy: false },
    { mode: "token", secureProxy: true },
    { mode: "password", secureProxy: true },
  ] as const)(
    "offers a $mode browser-credential handoff (secureProxy=$secureProxy)",
    async ({ mode, secureProxy }) => {
      resolveSession.mockResolvedValue(null);
      const instance = server(mode);
      const response = await sendRequest(instance, {
        path: route,
        host: secureProxy ? "example.test" : "localhost",
        remoteAddress: "127.0.0.1",
        headers: secureProxy
          ? { "x-forwarded-proto": "https", "x-forwarded-for": "203.0.113.42" }
          : {},
      });
      expect(response.res.statusCode).toBe(404);
      expect(response.getBody()).toContain('data-gateway-path="/control"');
      expect(response.getBody()).not.toContain("<openclaw-app>");
      const entry = `/control/__openclaw__/session-entry?path=${encodeURIComponent(route)}`;
      expect((await request(instance, `${entry}&probe=1`)).res.statusCode).toBe(401);
      const app = await request(instance, entry);
      expect(app.res.statusCode).toBe(200);
      expect(app.getBody()).toContain("<openclaw-app>");
      expect(app.getBody()).toContain(`history.replaceState(null,"","${route}"+location.hash)`);
    },
  );

  it("retains an existing dashboard presentation link without mixing cached login destinations", async () => {
    const instance = server();
    const ordinary = await request(instance);
    expect(ordinary.res.statusCode).toBe(200);
    expect(ordinary.getBody()).not.toContain("%3Fdashboard%3Dexpanded");
    const dashboard = await request(instance, `${route}?dashboard=expanded`);
    expect(dashboard.res.statusCode).toBe(200);
    expect(dashboard.getBody()).toContain("%3Fdashboard%3Dexpanded");
    expect(reader).toHaveBeenCalledTimes(2);
    const draft = await request(instance, `${route}?draft=Follow+up&offset=0`);
    expect(draft.res.statusCode).toBe(200);
    expect(draft.getBody()).toContain("%3Fdraft%3DFollow%2Bup");
    expect(draft.getBody()).not.toContain("offset%3D");
    const messagePath = `${route}?message=earlier&transcript=saved`;
    const message = await request(instance, messagePath);
    expect(message.res.statusCode).toBe(200);
    expect(message.getBody()).toContain(encodeURIComponent(messagePath));
    const entry = `/control/__openclaw__/session-entry?${new URLSearchParams({ path: messagePath })}`;
    const app = await request(instance, entry);
    expect(app.getBody()).toContain(JSON.stringify(messagePath));
  });

  it("serves a bounded reader, ignores forged identity, and probes only the protected entry", async () => {
    const response = await request(server(), route, {
      "cf-access-authenticated-user-email": "forged@example.test",
      "x-openclaw-scopes": "operator.admin",
    });
    expect(response.res.statusCode).toBe(200);
    expect(response.getBody()).toContain("Published answer");
    expect(response.getBody()).toContain(
      `https://example.test/control/share/session/card.png?token=v1.${"a".repeat(96)}`,
    );
    expect(response.getBody()).toContain(
      'name="twitter:image:alt" content="Public launch notes · OpenClaw public session"',
    );
    expect(response.getBody()).toContain(
      "/__openclaw__/session-entry?path=%2Fcontrol%2Fchat%2Fmain%2Flaunch-",
    );
    expect(response.getBody()).not.toMatch(
      /openclaw-app|new WebSocket|sessions.list|bootstrap-config/,
    );
    expect(resolveSession).toHaveBeenCalledWith(
      expect.objectContaining({ client: null, publicOnly: true }),
    );
    expect(response.setHeader).toHaveBeenCalledWith(
      "Content-Security-Policy",
      expect.stringContaining("script-src 'sha256-"),
    );
    const csp = response.setHeader.mock.calls.find(
      ([name]) => name === "Content-Security-Policy",
    )?.[1];
    for (const hash of computeInlineScriptHashes(response.getBody())) {
      expect(csp).toContain(hash);
    }
  });
  it("makes private, missing, and revoked sessions indistinguishable but keeps Log in", async () => {
    resolveSession.mockResolvedValue(null);
    const instance = server();
    const hidden = await request(instance);
    const missing = await request(instance);
    resolveSession.mockResolvedValue({ key, agentId: "main" });
    active.mockReturnValue(false);
    const revoked = await request(instance);
    expect(hidden.res.statusCode).toBe(404);
    expect(hidden.getBody()).toBe(missing.getBody());
    expect(hidden.getBody()).toBe(revoked.getBody());
    expect(hidden.getBody()).toContain("Log in");
    expect(hidden.getBody()).not.toContain("Public launch notes");
  });
  it("revalidates publication before conditional reuse", async () => {
    const instance = server();
    const first = await request(instance);
    const etag = first.setHeader.mock.calls.find(([name]) => name === "ETag")?.[1];
    expect(typeof etag).toBe("string");
    const unchanged = await request(instance, route, { "if-none-match": String(etag) });
    expect(unchanged.res.statusCode).toBe(304);
    expect(reader).toHaveBeenCalledTimes(1);
    active.mockReturnValue(false);
    expect((await request(instance, route, { "if-none-match": String(etag) })).res.statusCode).toBe(
      404,
    );
  });
  it("rejects HEAD and malformed query work before reading any session", async () => {
    const instance = server();
    expect((await request(instance, route, undefined, "HEAD")).res.statusCode).toBe(405);
    for (const suffix of ["?offset=-1", "?offset=0&offset=1", "?dashboard=collapsed"]) {
      expect((await request(instance, route + suffix)).res.statusCode).toBe(404);
    }
    expect(resolveSession).not.toHaveBeenCalled();
    expect(reader).not.toHaveBeenCalled();
  });
  it("redirects away query parameters it does not know, keeping recognized ones", async () => {
    const instance = server();
    for (const [suffix, location] of [
      ["?homescreen=1", route],
      ["?token=ignored&probe=1", route],
      ["?draft=Follow+up&homescreen=1&offset=100", `${route}?draft=Follow+up&offset=100`],
    ]) {
      const response = await request(instance, route + suffix);
      expect(response.res.statusCode).toBe(302);
      expect(response.setHeader).toHaveBeenCalledWith("Location", location);
    }
    expect(resolveSession).not.toHaveBeenCalled();
  });
});

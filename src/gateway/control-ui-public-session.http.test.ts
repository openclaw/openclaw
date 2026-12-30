import { createHash } from "node:crypto";
import fs from "node:fs";
import type { Server } from "node:http";
import nodePath from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import {
  buildPublicSessionPlayerAssetPath,
  buildControlUiPublicSessionSharePath,
} from "@openclaw/session-url-contract/public-share";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../plugins/hook-runner-global.js";
import { createMockPluginRegistry } from "../plugins/hooks.test-fixtures.js";
import {
  resetGatewayWorkAdmission,
  tryBeginGatewaySuspendAdmission,
} from "../process/gateway-work-admission.js";
import { sessionChanges } from "../sessions/session-row-changes.js";
import { computeInlineScriptHashes } from "./control-ui-csp.js";
import {
  AUTH_TOKEN,
  createResponse,
  createTestGatewayServer,
  sendRequest,
} from "./server-http.test-harness.js";
import { createGatewayRequestContext } from "./server-request-context.js";
import { makeContextParams } from "./server-request-context.test-support.js";
import { bindSessionRowProjection } from "./session-row-projection-access.js";
import { createSessionRowProjectionFixture } from "./session-row-projection.test-support.js";

const reader = vi.hoisted(() => vi.fn());
const shareActive = vi.hoisted(() => vi.fn());
const tokenResolver = vi.hoisted(() => vi.fn());
const widgetToken = vi.hoisted(() => vi.fn());
const renderCard = vi.hoisted(() => vi.fn());
vi.mock(import("./control-ui-public-session-card.js"), async (importOriginal) => ({
  ...(await importOriginal()),
  createPublicSessionCardRenderer: () => ({ render: renderCard, dispose: async () => {} }),
}));
// mock-isolation: Keep persisted session state outside this HTTP transport fixture.
vi.mock("./control-ui-public-session-read.js", () => ({
  isPublicSessionShareActive: shareActive,
  readPublicSessionShareTitle: () => PUBLIC_SESSION.title,
  readPublicSessionShare: reader,
}));
// mock-isolation: The transport fixture supplies exact token outcomes without installation identity.
vi.mock("./control-ui-public-session-token.js", () => ({
  resolvePublicSessionShareToken: tokenResolver,
  mintPublicSessionWidgetToken: widgetToken,
}));

const TEST_CONFIG: OpenClawConfig = {
  gateway: { publicOrigin: "https://gateway.example.test" },
};
const PROXY_CONFIG: OpenClawConfig = {
  gateway: { ...TEST_CONFIG.gateway, trustedProxies: ["10.0.0.1"] },
};
const LOCATOR = {
  agentId: "demo",
  sessionKey: "agent:demo:topic:with space",
  sessionId: "séssion.123",
  shareId: "a".repeat(48),
};
const PUBLIC_SESSION = {
  title: "Launch notes",
  messages: [
    { role: "user" as const, content: "What changed?" },
    { role: "assistant" as const, content: "The public viewer is ready." },
  ],
  totalMessages: 2,
  truncated: false,
};

const servers = new Set<Server>();
const dirs = useAutoCleanupTempDirTracker(afterEach);
function createPublicGateway(basePath = "", config: OpenClawConfig = TEST_CONFIG): Server {
  const context = createGatewayRequestContext(makeContextParams());
  context.resolveGatewayContext = () => context;
  const projection = createSessionRowProjectionFixture({ cfg: config, store: {} });
  bindSessionRowProjection(context, () => projection);
  const root = dirs.make("session-card-http-");
  fs.writeFileSync(nodePath.join(root, "social-card.png"), "static card bytes");
  const server = createTestGatewayServer({
    resolvedAuth: AUTH_TOKEN,
    overrides: {
      controlUiEnabled: true,
      controlUiBasePath: basePath,
      controlUiRoot: { kind: "resolved", path: root },
      getRuntimeConfig: () => config,
      getGatewayRequestContext: () => context,
      httpRequestLifetime: context,
    },
  });
  servers.add(server);
  return server;
}

function requestPath(basePath = ""): string {
  return buildControlUiPublicSessionSharePath({ token: `v1.${LOCATOR.shareId}AA`, basePath });
}
function cardPath(basePath = "") {
  return requestPath(basePath).replace("/share/session?", "/share/session/card.png?");
}
const invalidPath = buildControlUiPublicSessionSharePath({ token: `v1.${"z".repeat(96)}` });
function send(server: Server, params: Partial<Parameters<typeof sendRequest>[1]> = {}) {
  return sendRequest(server, {
    ...params,
    path: params.path ?? requestPath(),
    remoteAddress: params.remoteAddress ?? "127.0.0.1",
    host: "127.0.0.1:18789",
  });
}
function fromProxy(server: Server, clientIp: string, path?: string, proto = "https") {
  return send(server, {
    ...(path ? { path } : {}),
    remoteAddress: "10.0.0.1",
    headers: { "x-forwarded-for": clientIp, "x-forwarded-proto": proto },
  });
}
function expectStatic(response: ReturnType<typeof createResponse>) {
  expect(response.end).toHaveBeenLastCalledWith(Buffer.from("static card bytes"));
}
function expectText(text: string | undefined, ...parts: string[]) {
  for (const part of parts) {
    expect(text).toContain(part);
  }
}
function expectLimited(response: ReturnType<typeof createResponse>) {
  expect(response.res.statusCode).toBe(429);
  expect(Number(responseHeader(response, "Retry-After"))).toBeGreaterThan(0);
}

function responseHeader(
  response: ReturnType<typeof createResponse>,
  name: string,
): string | undefined {
  const call = response.setHeader.mock.calls.findLast(
    ([headerName]) => String(headerName).toLowerCase() === name.toLowerCase(),
  );
  return call ? String(call[1]) : undefined;
}

beforeEach(() => {
  resetGatewayWorkAdmission();
  reader.mockReset().mockResolvedValue(PUBLIC_SESSION);
  renderCard.mockReset().mockResolvedValue(Buffer.from("rendered card bytes"));
  shareActive.mockReset().mockReturnValue(true);
  tokenResolver.mockReset().mockImplementation((token: string) => {
    const shareId = token.slice(3, 51);
    return /^[a-f0-9]{48}$/u.test(shareId) ? { ...LOCATOR, shareId } : null;
  });
  widgetToken.mockReset().mockResolvedValue("v1.document-only");
});

afterEach(() => {
  for (const server of servers) {
    server.emit("close");
  }
  servers.clear();
  resetGatewayWorkAdmission();
});

describe("anonymous public session HTTP boundary", () => {
  it("mints a document-scoped widget link under the configured base path", async () => {
    reader.mockResolvedValue({
      ...PUBLIC_SESSION,
      messages: [{ role: "assistant", content: '[embed ref="chart" /]' }],
    });
    const response = await send(createPublicGateway("/control"), { path: requestPath("/control") });
    expect(response.res.statusCode).toBe(200);
    expect(widgetToken).toHaveBeenCalledWith(LOCATOR, "chart");
    expect(response.getBody()).toContain(
      'src="/control/share/session/media?widget=v1.document-only"',
    );
  });
  it("keeps the page available but omits frames for disabled hosting or unmintable references", async () => {
    reader.mockResolvedValue({
      ...PUBLIC_SESSION,
      messages: [{ role: "assistant", content: 'Chart below.\n\n[embed ref="chart" /]' }],
    });
    const disabled = await send(
      createPublicGateway("", {
        ...TEST_CONFIG,
        plugins: { entries: { canvas: { config: { host: { enabled: false } } } } },
      }),
      { path: requestPath() },
    );
    expect(disabled.res.statusCode).toBe(200);
    expect(disabled.getBody()).toContain("Chart below.");
    expect(disabled.getBody()).not.toContain("<iframe");
    expect(widgetToken).not.toHaveBeenCalled();
    widgetToken.mockResolvedValue(undefined);
    const unmintable = await send(createPublicGateway(), { path: requestPath() });
    expect(unmintable.res.statusCode).toBe(200);
    expect(unmintable.getBody()).not.toContain("<iframe");
  });
  it.each(["", "/control"])(
    "serves only published text and keeps private APIs authenticated (%s)",
    async (basePath) => {
      const server = createPublicGateway(basePath);
      const route = requestPath(basePath);
      const response = await send(server, { path: route });
      expect(response.res.statusCode).toBe(200);
      expect(reader).toHaveBeenCalledWith(expect.any(Object), LOCATOR, {
        offset: 0,
        projection: expect.any(Object),
      });
      const html = response.getBody();
      expectText(
        html,
        "Launch notes",
        `${basePath}/share/session/card.png?token=`,
        'property="og:image:width" content="1200"',
        'property="og:image:height" content="630"',
        'name="twitter:image:alt" content="Launch notes · OpenClaw public session"',
        "The public viewer is ready.",
        `href="${basePath}/fonts/instrument-sans.css"`,
      );
      expect(html).not.toContain("<video");
      expect(html).not.toMatch(/agent:demo|séssion\.123|new WebSocket|openclaw-app/);
      expect(responseHeader(response, "Cache-Control")).toBe("no-store");
      expect(responseHeader(response, "Referrer-Policy")).toBe("no-referrer");
      const csp = responseHeader(response, "Content-Security-Policy");
      expectText(csp, "default-src 'none'", "font-src 'self'", ...computeInlineScriptHashes(html));

      reader.mockClear();
      const head = await send(server, { path: route, method: "HEAD" });
      expect(head.res.statusCode).toBe(405);
      expect(responseHeader(head, "Allow")).toBe("GET");
      expect(responseHeader(head, "Content-Length")).toBe("0");
      expect(head.getBody()).toBe("");
      expect(reader).not.toHaveBeenCalled();

      const privateApi = await send(server, {
        path: `${basePath}/__openclaw__/assistant-media?source=missing.png`,
      });
      expect(privateApi.res.statusCode).toBe(401);
      reader.mockResolvedValueOnce({
        title: "Earlier notes",
        messages: [],
        truncated: false,
        olderOffset: 200,
      });
      const older = await send(server, { path: `${route}&offset=100` });
      const olderHtml = older.getBody();
      expect(older.res.statusCode).toBe(200);
      expect(reader).toHaveBeenLastCalledWith(expect.any(Object), LOCATOR, {
        offset: 100,
        projection: expect.any(Object),
      });
      expectText(olderHtml, "&amp;offset=200", "Back to latest");
      expect(olderHtml).not.toContain('http-equiv="refresh"');
      const before = reader.mock.calls.length;
      for (const path of [
        "/share/session/demo/session-123?key=agent%3Ademo%3Atopic&share=" + "a".repeat(48),
        `${route}&token=v1.duplicate`,
        `${route}&draft=private`,
        `${route}&offset=-1`,
        `${route}&offset=0&offset=100`,
        route.replace("token=", "unknown="),
        `${basePath}/share/session/demo/session-123`,
      ]) {
        expect((await send(server, { path })).res.statusCode).toBe(404);
      }
      expect((await send(server, { path: route, method: "POST" })).res.statusCode).toBe(404);
      expect(reader.mock.calls.length).toBe(before);
      reader.mockResolvedValue(null);
      shareActive.mockReturnValue(false);
      const revoked = await send(server, { path: route });
      expect(revoked.res.statusCode).toBe(404);
      expect(revoked.getBody()).toBe("This public session is unavailable.");
      expect(responseHeader(revoked, "Cache-Control")).toBe("no-store");
      shareActive.mockReturnValue(true);
      sessionChanges.emit({ sessionKey: LOCATOR.sessionKey });
      reader.mockRejectedValue(new Error("private store location"));
      const unavailable = await send(server, { path: route });
      expect(unavailable.res.statusCode).toBe(503);
      expect(responseHeader(unavailable, "Retry-After")).toBe("1");
      expect(unavailable.getBody()).not.toContain("private store location");
    },
  );

  it.each(["", "/control"])(
    "serves a redacted, cached card through the public boundary (%s)",
    async (basePath) => {
      const server = createPublicGateway(basePath);
      const path = cardPath(basePath);
      reader.mockResolvedValue({
        ...PUBLIC_SESSION,
        title: "<headline>",
        messages: [
          { role: "toolResult", content: "PRIVATE_TOOL_CONTENT" },
          { role: "user", provenance: { kind: "internal" }, content: "PRIVATE_INPUT" },
          { role: "user", content: "Public opening" },
        ],
      });
      const first = await send(server, { path });
      expect(first.res.statusCode).toBe(200);
      expect(responseHeader(first, "Content-Type")).toBe("image/png");
      expect(responseHeader(first, "Cache-Control")).toBe("public, max-age=300");
      expect(first.end).toHaveBeenLastCalledWith(Buffer.from("rendered card bytes"));
      expect(renderCard).toHaveBeenCalledWith(
        expect.objectContaining({ title: "<headline>", quote: "Public opening", messageCount: 2 }),
      );
      expect(JSON.stringify(renderCard.mock.calls)).not.toContain("PRIVATE_");
      await send(server, { path });
      expect(renderCard).toHaveBeenCalledTimes(1);
      shareActive.mockReturnValue(false);
      const revoked = await send(server, { path });
      expectStatic(revoked);
      expect(responseHeader(revoked, "Cache-Control")).toBe("no-store");
    },
  );

  it("recovers a static preview after the provider's bounded lookup expires", async () => {
    const server = createPublicGateway();
    let finish!: () => void;
    const delayed = new Promise<void>((done) => {
      finish = done;
    });
    const handler = vi.fn().mockReturnValueOnce(delayed).mockReturnValueOnce({ width: -1 });
    initializeGlobalHookRunner(
      createMockPluginRegistry([{ hookName: "public_session_card_media", handler }]),
    );
    const now = vi.spyOn(Date, "now");
    try {
      const response = await send(server);
      expectText(response.getBody(), 'name="twitter:card" content="summary_large_image"');
      expect(response.getBody()).not.toContain("<video");
      expect(handler).toHaveBeenCalledOnce();
      finish();
      now.mockReturnValue(Date.now() + 1_001);
      await send(server);
      expect(handler).toHaveBeenCalledTimes(2);
      now.mockReturnValue(Date.now() + 1_001);
      await send(server);
      expect(handler).toHaveBeenCalledTimes(3);
      const missed = await send(server, { path: cardPath() });
      const cached = await send(server, { path: cardPath() });
      expect(responseHeader(missed, "Cache-Control")).toBe("public, max-age=1");
      expect(responseHeader(cached, "Cache-Control")).toBe("public, max-age=1");
      expect(handler).toHaveBeenCalledTimes(4);
    } finally {
      finish();
      now.mockRestore();
      resetGlobalHookRunner();
    }
  });

  it("pins player media across range requests and checks revocation before every response", async () => {
    const server = createPublicGateway("/control");
    const video = Buffer.from("000000146674797069736f6d0000000069736f6d", "hex");
    const poster = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jL1sAAAAASUVORK5CYII=",
      "base64",
    );
    const revision = createHash("sha256").update(video).digest("hex");
    const media = {
      revision,
      video,
      poster,
      width: 1,
      height: 1,
      title: "Sample pull request",
      site: "@example",
    };
    const handler = vi.fn(() => media);
    initializeGlobalHookRunner(
      createMockPluginRegistry([{ hookName: "public_session_card_media", handler }]),
    );
    const asset = (name: "clip.mp4" | "poster.png" | "player.html", version = revision) =>
      buildPublicSessionPlayerAssetPath({
        basePath: "/control",
        asset: name,
        revision: version,
        token: `v1.${LOCATOR.shareId}AA`,
      });
    try {
      const document = await send(server, { path: requestPath("/control") });
      expectText(
        document.getBody(),
        'name="twitter:card" content="player"',
        'name="twitter:title" content="Sample pull request"',
        'name="twitter:site" content="@example"',
        'property="og:video"',
        'name="twitter:player:stream"',
        '<video controls playsinline muted preload="none" data-public-preview',
        `poster="${asset("poster.png").replaceAll("&", "&amp;")}"`,
        `src="${asset("clip.mp4").replaceAll("&", "&amp;")}"`,
        revision,
      );
      expect(handler).toHaveBeenCalledWith(
        { publicationId: expect.stringMatching(/^[a-f0-9]{64}$/u), title: PUBLIC_SESSION.title },
        { agentId: LOCATOR.agentId },
      );
      const updatedVideo = Buffer.concat([video, Buffer.from([0])]);
      const updatedRevision = createHash("sha256").update(updatedVideo).digest("hex");
      handler.mockReturnValue({ ...media, video: updatedVideo, revision: updatedRevision });
      const player = await send(server, { path: asset("player.html") });
      expectText(player.getBody(), updatedRevision);
      expectText(
        player.getBody(),
        "<video controls",
        "Sample pull request",
        "/control/share/session/clip.mp4",
      );
      const playerCsp = responseHeader(player, "Content-Security-Policy");
      const scriptHashes = computeInlineScriptHashes(player.getBody());
      expect(scriptHashes).toHaveLength(1);
      expectText(playerCsp, `script-src '${scriptHashes[0]}'`, "media-src 'self'");
      expect(responseHeader(player, "Content-Security-Policy")).toContain(
        "frame-ancestors https://x.com",
      );
      expectText(
        responseHeader(document, "Content-Security-Policy"),
        "frame-ancestors 'none'",
        "media-src 'self'",
      );
      const staticImage = await send(server, { path: cardPath("/control") });
      expect(staticImage.end).toHaveBeenCalledWith(poster);
      const posterResponse = await send(server, { path: asset("poster.png") });
      expect(posterResponse.end).toHaveBeenCalledWith(poster);
      const range = await send(server, {
        path: asset("clip.mp4"),
        headers: { range: "bytes=4-7" },
      });
      expect(range.res.statusCode).toBe(206);
      expect(responseHeader(range, "Content-Range")).toBe(`bytes 4-7/${video.length}`);
      expect(range.end).toHaveBeenCalledWith(video.subarray(4, 8));
      const etag = responseHeader(range, "ETag");
      expect(etag).toBeTruthy();
      const unchanged = await send(server, {
        path: asset("clip.mp4"),
        headers: { "if-none-match": etag! },
      });
      expect(unchanged.res.statusCode).toBe(304);
      const matching = await send(server, {
        path: asset("clip.mp4"),
        headers: { range: "bytes=4-7", "if-range": etag! },
      });
      expect(matching.res.statusCode).toBe(206);
      const changed = await send(server, {
        path: asset("clip.mp4"),
        headers: { range: "bytes=4-7", "if-range": '"old"' },
      });
      expect(changed.res.statusCode).toBe(200);
      const head = await send(server, { path: asset("clip.mp4"), method: "HEAD" });
      expect(responseHeader(head, "Content-Length")).toBe(String(video.length));
      expect(head.getBody()).toBe("");
      expect((await send(server, { path: asset("clip.mp4", "0".repeat(64)) })).res.statusCode).toBe(
        404,
      );
      handler.mockReturnValue(media);
      const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 1_001);
      try {
        const refreshed = await send(server, { path: asset("player.html") });
        expectText(refreshed.getBody(), revision);
        expect(refreshed.getBody()).not.toContain(updatedRevision);
        const retained = await send(server, {
          path: asset("clip.mp4"),
          headers: { range: "bytes=-1" },
        });
        expect(retained.end).toHaveBeenCalledWith(video.subarray(-1));
      } finally {
        clock.mockRestore();
      }
      shareActive.mockReturnValue(false);
      for (const name of ["player.html", "poster.png", "clip.mp4"] as const) {
        expect(
          (await send(server, { path: asset(name), headers: { "if-none-match": etag! } })).res
            .statusCode,
        ).toBe(404);
      }
    } finally {
      resetGlobalHookRunner();
    }
  });

  it("returns the same static PNG for unknown, unpublished, renderer failures and insecure ingress", async () => {
    const server = createPublicGateway();
    const path = cardPath();
    tokenResolver.mockResolvedValueOnce(null);
    expectStatic(await send(server, { path }));
    reader.mockResolvedValueOnce(null);
    expectStatic(await send(server, { path }));
    renderCard.mockRejectedValueOnce(new Error("PRIVATE_RENDER_ERROR"));
    expectStatic(await send(server, { path }));
    expectStatic(await send(server, { path, remoteAddress: "203.0.113.12" }));
    expect(tokenResolver).toHaveBeenCalledTimes(3);
    expectStatic(await send(server, { path: `${path}&offset=1` }));
  });

  it("shares the page's client rate limit with card requests", async () => {
    const server = createPublicGateway();
    for (let request = 0; request < 120; request++) {
      await send(server);
    }
    const limited = await send(server, { path: cardPath() });
    expectStatic(limited);
    expect(responseHeader(limited, "Cache-Control")).toBe("no-store");
    expect(renderCard).not.toHaveBeenCalled();
  });

  it("rejects transcript work after Gateway admission closes while generic previews stay cheap", async () => {
    const server = createPublicGateway();
    const suspension = tryBeginGatewaySuspendAdmission(() => {});
    expect(suspension?.commit()).toBe(true);
    try {
      const transcript = await send(server);
      expect(transcript.res.statusCode).toBe(503);
      expect(transcript.getBody()).toContain("gateway_unavailable");
      expect(reader).not.toHaveBeenCalled();

      const preview = await send(server, { path: "/share/dashboard/example/private-name" });
      expect(preview.res.statusCode).toBe(200);
      expect(preview.getBody()).toContain("OpenClaw dashboard");
      expect(reader).not.toHaveBeenCalled();
    } finally {
      suspension?.release();
    }
  });

  it("uses trusted client attribution for fixed per-client request budgets", async () => {
    const server = createPublicGateway("", PROXY_CONFIG);

    for (let request = 0; request < 120; request += 1) {
      expect((await fromProxy(server, "203.0.113.10")).res.statusCode).toBe(200);
    }
    expect((await fromProxy(server, "203.0.113.11")).res.statusCode).toBe(200);
    expectLimited(await fromProxy(server, "203.0.113.10"));
    expect(reader).toHaveBeenCalledTimes(1);
  });

  it("rate-limits malformed opaque tokens before transcript work", async () => {
    const server = createPublicGateway();
    for (let request = 0; request < 120; request += 1) {
      expect((await send(server, { path: invalidPath })).res.statusCode).toBe(404);
    }
    expectLimited(await send(server, { path: invalidPath }));
    expect(tokenResolver).toHaveBeenCalledTimes(120);
    expect(reader).not.toHaveBeenCalled();
  });

  it("evicts old client buckets instead of locking out every new viewer", async () => {
    const server = createPublicGateway("", PROXY_CONFIG);
    for (let request = 0; request <= 4_096; request += 1) {
      const response = await fromProxy(server, `2001:db8::${request.toString(16)}`, invalidPath);
      expect(response.res.statusCode).toBe(404);
    }
    expect(tokenResolver).toHaveBeenCalledTimes(4_097);
    expect(reader).not.toHaveBeenCalled();
  });

  it("keeps bearer navigation relative without an explicit external origin", async () => {
    const response = await send(createPublicGateway("", {}));
    expect(response.res.statusCode).toBe(200);
    expect(response.getBody()).not.toContain('rel="canonical"');
    expect(response.getBody()).not.toContain('property="og:url"');
    expect(response.getBody()).toContain(`data-public-refresh-now href="${requestPath()}"`);
  });

  it("rejects public bearer traffic over remote plaintext HTTP", async () => {
    const response = await send(
      createPublicGateway("", {
        gateway: { publicOrigin: "http://gateway.example.test" },
      }),
      { remoteAddress: "203.0.113.12" },
    );
    expect(response.res.statusCode).toBe(404);
    expect(tokenResolver).not.toHaveBeenCalled();
    expect(reader).not.toHaveBeenCalled();
  });

  it("rejects a direct remote plaintext request despite an HTTPS public origin", async () => {
    const response = await send(createPublicGateway(), { remoteAddress: "203.0.113.13" });
    expect(response.res.statusCode).toBe(404);
    expect(tokenResolver).not.toHaveBeenCalled();
    expect(reader).not.toHaveBeenCalled();
  });

  it("rejects trusted-proxy traffic whose external hop was plaintext", async () => {
    const response = await fromProxy(
      createPublicGateway("", PROXY_CONFIG),
      "203.0.113.14",
      undefined,
      "http",
    );
    expect(response.res.statusCode).toBe(404);
    expect(tokenResolver).not.toHaveBeenCalled();
    expect(reader).not.toHaveBeenCalled();
  });

  it("rechecks revocation after coalesced work before writing the response", async () => {
    shareActive.mockReturnValue(false);
    const response = await send(createPublicGateway());
    expect(response.res.statusCode).toBe(404);
    expect(response.getBody()).toBe("This public session is unavailable.");
    expect(response.getBody()).not.toContain("The public viewer is ready.");
  });

  it("caps aggregate requests to one publication across clients", async () => {
    const server = createPublicGateway("", PROXY_CONFIG);
    for (let request = 0; request < 240; request += 1) {
      const response = await fromProxy(server, `2001:db8::${request.toString(16)}`);
      expect(response.res.statusCode).toBe(200);
    }
    expectLimited(await fromProxy(server, "2001:db8::ffff"));
    expect(reader).toHaveBeenCalledTimes(1);
  });

  it("reuses a completed representation and rechecks revocation before 304", async () => {
    const server = createPublicGateway();
    const first = await send(server);
    expect(first.res.statusCode).toBe(200);
    const etag = responseHeader(first, "ETag");
    for (const validator of [etag!, `"stale", ${etag}`, "*"]) {
      const unchanged = await send(server, { headers: { "if-none-match": validator } });
      expect([unchanged.res.statusCode, unchanged.getBody()]).toEqual([304, ""]);
      expect(responseHeader(unchanged, "Vary")).toBe("Accept-Encoding");
    }
    expect(reader).toHaveBeenCalledTimes(1);
    shareActive.mockReturnValue(false);
    const revoked = await send(server, { headers: { "if-none-match": "*" } });
    expect(revoked.res.statusCode).toBe(404);
    expect(revoked.getBody()).not.toContain("The public viewer is ready");
  });

  it("compresses public pages for accepting clients and keeps a weak shared validator", async () => {
    const server = createPublicGateway();
    const compressed = await send(server, { headers: { "accept-encoding": "br" } });
    expect(compressed.res.statusCode).toBe(200);
    expect(responseHeader(compressed, "Content-Encoding")).toBe("br");
    expect(responseHeader(compressed, "Vary")).toBe("Accept-Encoding");
    const compressedEtag = responseHeader(compressed, "ETag");
    expect(compressedEtag).toMatch(/^W\/"/u);
    const compressedBody = compressed.end.mock.calls.at(-1)?.[0] as Buffer;
    expect(Buffer.isBuffer(compressedBody)).toBe(true);
    const compressedHtml = brotliDecompressSync(compressedBody).toString();
    expect(compressedHtml).toContain("The public viewer is ready.");
    const plain = await send(server, { headers: { "accept-encoding": "identity" } });
    expect(plain.res.statusCode).toBe(200);
    expect(responseHeader(plain, "Content-Encoding")).toBeUndefined();
    expect(responseHeader(plain, "Vary")).toBe("Accept-Encoding");
    expect(responseHeader(plain, "ETag")).toBe(compressedEtag);
    expect(plain.getBody()).toBe(compressedHtml);
    const gzip = await send(server, { headers: { "accept-encoding": "gzip" } });
    expect(responseHeader(gzip, "Content-Encoding")).toBe("gzip");
    expect(gunzipSync(gzip.end.mock.calls.at(-1)?.[0] as Buffer).toString()).toBe(compressedHtml);
    const rejected = await send(server, { headers: { "accept-encoding": "identity;q=0, *;q=0" } });
    expect(rejected.res.statusCode).toBe(200);
    expect(responseHeader(rejected, "Content-Encoding")).toBeUndefined();
    expect(responseHeader(rejected, "Vary")).toBe("Accept-Encoding");
    expect(rejected.getBody()).toBe(compressedHtml);
    expect(reader).toHaveBeenCalledTimes(1);
    shareActive.mockReturnValue(false);
    const revoked = await send(server, {
      headers: { "accept-encoding": "br", "if-none-match": compressedEtag! },
    });
    expect(revoked.res.statusCode).toBe(404);
    expect(revoked.getBody()).toBe("This public session is unavailable.");
    expect(revoked.getBody()).not.toContain("The public viewer is ready");
    expect(responseHeader(revoked, "Content-Encoding")).toBeUndefined();
    expect(responseHeader(revoked, "Vary")).toBe("Accept-Encoding");
  });

  it("serves a public transcript when its subagent completes during the read", async () => {
    const server = createPublicGateway();
    reader.mockImplementationOnce(async () => {
      sessionChanges.emit({ sessionKey: LOCATOR.sessionKey, scope: "runtime" });
      return PUBLIC_SESSION;
    });
    const response = await send(server);
    expect(response.res.statusCode).toBe(200);
    expect(response.getBody()).toContain("The public viewer is ready.");
    expect(reader).toHaveBeenCalledTimes(1);
  });

  it("rebuilds a cached public document after its committed session changes", async () => {
    const server = createPublicGateway();
    const first = await send(server);
    reader.mockResolvedValue({ ...PUBLIC_SESSION, title: "Updated public title" });
    sessionChanges.emit({ sessionKey: LOCATOR.sessionKey });
    const changed = await send(server, {
      headers: { "if-none-match": responseHeader(first, "ETag")! },
    });
    expect(changed.res.statusCode).toBe(200);
    expect(changed.getBody()).toContain("Updated public title");
    expect(reader).toHaveBeenCalledTimes(2);
  });

  it.each(["read", "publication"] as const)(
    "serves a fresh public document when metadata changes during %s",
    async (phase) => {
      const server = createPublicGateway();
      const changed = { ...PUBLIC_SESSION, title: "Updated public title" };
      reader.mockResolvedValue(changed);
      if (phase === "read") {
        reader.mockImplementationOnce(async () => {
          sessionChanges.emit({ sessionKey: LOCATOR.sessionKey, scope: "session-entry" });
          return PUBLIC_SESSION;
        });
      } else {
        reader.mockResolvedValueOnce(PUBLIC_SESSION);
        shareActive.mockImplementationOnce(() => {
          sessionChanges.emit({ sessionKey: LOCATOR.sessionKey, scope: "session-entry" });
          return true;
        });
      }
      const response = await send(server);
      expect(response.res.statusCode).toBe(200);
      expect(response.getBody()).toContain("Updated public title");
      expect(reader).toHaveBeenCalledTimes(2);
    },
  );

  it("truncates titles and messages without splitting UTF-16 surrogate pairs", async () => {
    const server = createPublicGateway();
    reader.mockResolvedValueOnce({
      title: `${"a".repeat(199)}😀 trailing`,
      messages: [{ role: "user" as const, content: `${"b".repeat(32_767)}😀 UNIQUE_TAIL_MARKER` }],
      totalMessages: 1,
      truncated: false,
    });
    const response = await send(server);
    expect(response.res.statusCode).toBe(200);
    const html = response.getBody();
    expectText(
      html,
      `<title>${"a".repeat(199)} · OpenClaw</title>`,
      `property="og:title" content="${"a".repeat(199)}"`,
    );
    expect(html).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/u);
    expectText(html, "Message shortened for this public view.", "b".repeat(32_767));
    expect(html).not.toContain("UNIQUE_TAIL_MARKER");
    expect(html).not.toContain("😀");
  });
});

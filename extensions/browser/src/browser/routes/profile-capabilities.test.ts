import { describe, expect, it, vi } from "vitest";
import type { BrowserRouteContext, ProfileContext } from "../server-context.js";
import { makeBrowserProfile, makeBrowserServerState } from "../server-context.test-harness.js";
import { registerBrowserRoutes } from "./index.js";
import { withBrowserProfileCapabilities } from "./profile-capabilities.js";
import { createRouteFixture } from "./request.test-support.js";
import type { BrowserRequest, BrowserResponse } from "./types.js";

function setup(engine: "chromium" | "lightpanda" | "kitesurf" = "lightpanda") {
  const profile = makeBrowserProfile({
    name: "selected",
    engine,
    cdpUrl: "ws://127.0.0.1:9222/",
    attachOnly: true,
  });
  const ensureTabAvailable = vi.fn(async () => {
    throw new Error("The unsupported operation reached the browser adapter");
  });
  const profileCtx = { profile, ensureTabAvailable } as unknown as ProfileContext;
  const ctx = {
    forProfile: vi.fn(() => profileCtx),
    state: () => makeBrowserServerState({ profile }),
  } as unknown as BrowserRouteContext;
  const routes = createRouteFixture();
  return { ctx, ensureTabAvailable, routes, request: routes.request };
}

describe("browser engine route admission", () => {
  it.each([
    ["post", "/screenshot", {}],
    ["get", "/cookies", {}],
    ["post", "/act", { body: { kind: "batch", actions: [{ kind: "click" }] } }],
    ["post", "/act", { body: { kind: "wait", selector: "main" } }],
    ["get", "/snapshot", { query: { labels: " TRUE " } }],
    ...[{ format: "aria" }, { refs: "role" }, { selector: "main" }, { frame: "iframe" }].map(
      (query) => ["get", "/snapshot", { query }] as const,
    ),
  ] as const)(
    "rejects registered %s %s %j before browser adapter admission",
    async (method, path, input) => {
      const { ctx, ensureTabAvailable, routes, request } = setup();
      registerBrowserRoutes(routes.app, ctx);
      const response = await request(method, path, {
        ...input,
        query: { ...("query" in input ? input.query : {}), profile: "selected" },
      });
      expect(response.statusCode).toBe(501);
      expect(response.body).toMatchObject({
        code: "BROWSER_CAPABILITY_UNSUPPORTED",
        engine: "lightpanda",
      });
      expect(ensureTabAvailable).not.toHaveBeenCalled();
      expect(ctx.forProfile).toHaveBeenCalledWith("selected");
    },
  );

  it.each(["/pdf", "/download", "/hooks/file-chooser", "/set/media"])(
    "rejects unqualified Kitesurf operation %s before reaching the browser",
    async (path) => {
      const { ctx, ensureTabAvailable, routes, request } = setup("kitesurf");
      registerBrowserRoutes(routes.app, ctx);
      const response = await request("post", path, {});
      expect(response.statusCode).toBe(501);
      expect(response.body).toMatchObject({
        engine: "kitesurf",
        code: "BROWSER_CAPABILITY_UNSUPPORTED",
      });
      expect(ensureTabAvailable).not.toHaveBeenCalled();
    },
  );

  it("answers operator input on Lightpanda with the panel's per-action fallback code", async () => {
    const { ctx, ensureTabAvailable, routes, request } = setup();
    registerBrowserRoutes(routes.app, ctx);
    const response = await request("post", "/operator/input", {
      body: { inputs: [{ kind: "press", key: "a" }] },
      query: { profile: "selected" },
    });
    expect(response.statusCode).toBe(501);
    expect(response.body).toMatchObject({ code: "OPERATOR_INPUT_UNSUPPORTED" });
    expect(ensureTabAvailable).not.toHaveBeenCalled();
  });

  it.each([
    { kind: "mouseDown", x: -1, y: 0 },
    { kind: "mouseMove", x: 0, y: Infinity },
    { kind: "mouseUp", x: 0 },
  ])("rejects invalid operator pointer coordinates ($kind)", async (input) => {
    const { ctx, ensureTabAvailable, routes, request } = setup("chromium");
    registerBrowserRoutes(routes.app, ctx);
    const response = await request("post", "/operator/input", {
      body: { inputs: [input] },
      query: { profile: "selected", operatorInput: true },
    });
    expect(response.statusCode).toBe(400);
    expect(response.body).toMatchObject({ code: "ACT_INVALID_REQUEST" });
    expect(response.body).toHaveProperty("error", expect.stringMatching(/finite|non-negative/));
    expect(ensureTabAvailable).not.toHaveBeenCalled();
  });

  it.each(["mouseDown", "mouseMove", "mouseUp"])(
    "refuses %s without a Gateway connection to own the press",
    async (kind) => {
      const { ctx, ensureTabAvailable, routes, request } = setup("chromium");
      registerBrowserRoutes(routes.app, ctx);
      const input = {
        body: {
          inputs: [
            { kind: "clickCoords", x: 1, y: 1 },
            { kind, x: 1, y: 1 },
          ],
        },
        query: { profile: "selected", operatorInput: true },
      };
      const signal = new AbortController().signal;
      // Node proxies and session browsers send no requester; in-process plugin
      // requests send one without a socket's connection id.
      for (const requester of [undefined, { signal, isCurrent: () => true }]) {
        const response = await request("post", "/operator/input", { ...input, requester });
        expect(response.statusCode).toBe(400);
        expect(response.body).toMatchObject({ code: "ACT_INVALID_REQUEST" });
        expect(response.body).toHaveProperty("error", expect.stringContaining("direct Gateway"));
      }
      expect(ensureTabAvailable).not.toHaveBeenCalled();

      const requester = { connId: "socket", signal, isCurrent: () => true };
      await request("post", "/operator/input", { ...input, requester });
      expect(ensureTabAvailable).toHaveBeenCalled();
    },
  );

  it.each([
    ["lightpanda", "post", "/act", { body: { kind: "click", ref: "e1" } }],
    ["kitesurf", "post", "/act", { body: { kind: "click", ref: "e1" } }],
    ["kitesurf", "post", "/screenshot", {}],
    ["chromium", "post", "/act", { body: { kind: "wait", selector: "main" } }],
    ...[undefined, " FALSE "].map(
      (labels) =>
        [
          "lightpanda",
          "get",
          "/snapshot",
          { query: { labels, format: "ai", refs: "aria" } },
        ] as const,
    ),
  ] as const)("admits supported %s %s %s %j", async (engine, method, path, input) => {
    const { ctx, routes, request } = setup(engine);
    const adapter = vi.fn((_req: BrowserRequest, res: BrowserResponse) => res.json({ ok: true }));
    withBrowserProfileCapabilities(routes.app, ctx)[method](path, adapter);
    const response = await request(method, path, input);
    expect(response.statusCode).toBe(200);
    expect(response.body).toEqual({ ok: true });
    expect(adapter).toHaveBeenCalledOnce();
  });

  it.each(["chromium", "lightpanda", "kitesurf"] as const)(
    "applies %s policy to future routes",
    async (engine) => {
      const { ctx, routes, request } = setup(engine);
      const adapter = vi.fn();
      withBrowserProfileCapabilities(routes.app, ctx).post("/future-operation", adapter);
      const response = await request("post", "/future-operation", {});
      expect(adapter).toHaveBeenCalledTimes(engine === "chromium" ? 1 : 0);
      expect(response.statusCode).toBe(engine === "chromium" ? 200 : 501);
    },
  );
});

import { beforeEach, expect, it, vi } from "vitest";
import { createBrowserRouteContext, type BrowserRouteContext } from "../server-context.js";
import { makeBrowserProfile, makeBrowserServerState } from "../server-context.test-harness.js";
import { withPlaywrightRouteContext } from "./agent.shared.js";
import { createBrowserRouteResponse } from "./test-helpers.js";

const load = vi.hoisted(() => vi.fn(async () => ({})));

// mock-isolation: Check route capability selection without connecting to a browser.
vi.mock("../pw-ai-module.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../pw-ai-module.js")>()),
  getPwAiModule: load,
}));

beforeEach(() => load.mockClear());

function context(driver: "openclaw" | "existing-session"): BrowserRouteContext {
  const profile = makeBrowserProfile({ driver });
  const state = makeBrowserServerState({ profile });
  const tab = { targetId: "selected-tab", title: "Selected", url: "about:blank" };
  const ctx = createBrowserRouteContext({ getState: () => state });
  const profileCtx = ctx.forProfile();
  vi.spyOn(profileCtx, "ensureTabAvailable").mockResolvedValue(tab);
  vi.spyOn(ctx, "forProfile").mockReturnValue(profileCtx);
  return ctx;
}

it.each(["cookies", "storage get", "offline"])(
  "names unsupported existing-session %s without invoking Playwright",
  async (feature) => {
    const response = createBrowserRouteResponse();
    const run = vi.fn(async () => ({ kept: true }));
    await withPlaywrightRouteContext({
      ctx: context("existing-session"),
      req: { params: {}, query: {} },
      res: response.res,
      feature,
      run,
    });
    expect(response.statusCode).toBe(501);
    expect(response.body).toEqual({
      error: `${feature} is not supported for existing-session profiles; use a managed browser profile.`,
    });
    expect(load).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  },
);

it("keeps managed-profile Playwright operations available", async () => {
  const response = createBrowserRouteResponse();
  const run = vi.fn(async () => ({ kept: true }));
  await expect(
    withPlaywrightRouteContext({
      ctx: context("openclaw"),
      req: { params: {}, query: {} },
      res: response.res,
      feature: "cookies",
      run,
    }),
  ).resolves.toEqual({ kept: true });
  expect(run).toHaveBeenCalledOnce();
  expect(load).toHaveBeenCalledOnce();
});

import type { Browser, BrowserContext } from "playwright-core";
import { describe, expect, it, vi } from "vitest";
import * as httpAuth from "./pw-session-http-auth.js";
import { setHttpCredentialsViaPlaywright } from "./pw-tools-core.state.js";

const getPageForTargetId = vi.hoisted(() => vi.fn<() => Promise<unknown>>());
vi.mock("./pw-session.js", () => ({ ensurePageState: vi.fn(), getPageForTargetId }));

type Cred = httpAuth.FenceHttpCredentials;
const c = (username: string, password: string) => ({ username, password });
const [a1, p0, n1, b2] = [c("a", "1"), c("p", "0"), c("n", "1"), c("b", "2")];
const run = (opts: { username?: string; password?: string; clear?: boolean }) =>
  setHttpCredentialsViaPlaywright({ cdpPolicy: {}, cdpUrl: "http://127.0.0.1:9222", ...opts });
const failOnce = (m: string) => vi.fn<() => Promise<void>>().mockRejectedValueOnce(new Error(m));
function pauseWhen(cond: (v?: Cred | null) => boolean) {
  const [gate, hit] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const hook = async (v?: Cred | null) => {
    if (cond(v)) {
      hit.resolve();
      await gate.promise;
    }
  };
  return { hit: hit.promise, release: gate.resolve, hook };
}
function setup(opts: { relay?: boolean; noBrowser?: boolean } = {}) {
  const browser = {} as Browser;
  if (opts.relay) {
    httpAuth.markRelayBrowser(browser);
  }
  const setPw = vi.fn<(v: Cred | null) => Promise<void>>().mockResolvedValue(undefined);
  const ctx = { setHTTPCredentials: setPw, ...(opts.noBrowser ? {} : { browser: () => browser }) };
  getPageForTargetId.mockResolvedValue({ context: () => ctx });
  return { ctx: ctx as unknown as BrowserContext, setPw };
}
const withHook = (ctx: BrowserContext, fn: () => Promise<void>, body: () => Promise<unknown>) => {
  const stop = httpAuth.onChange(ctx, fn);
  return body().finally(stop);
};
const failHook = (ctx: BrowserContext, m: string, o: Parameters<typeof run>[0]) =>
  withHook(ctx, failOnce(m), () => expect(run(o)).rejects.toThrow(m));

describe("setHttpCredentialsViaPlaywright", () => {
  it.each([
    { label: "direct CDP", opts: {}, calls: [[a1], [null]] },
    { label: "contexts without browser()", opts: { noBrowser: true }, calls: [[a1], [null]] },
    { label: "extension relay", opts: { relay: true }, calls: [] },
  ])("syncs credentials for $label", async ({ opts, calls }) => {
    const { ctx, setPw } = setup(opts);
    await run(a1);
    expect(httpAuth.getFenceHttpCredentials(ctx)).toStrictEqual(a1);
    await run({ clear: true });
    expect(httpAuth.hasFenceHttpCredentials(ctx)).toBe(false);
    expect(setPw.mock.calls).toStrictEqual(calls);
  });

  it("validates username, errors, and rolls back on fence sync failure", async () => {
    const { ctx, setPw } = setup();
    await expect(run({ password: "x" })).rejects.toThrow("username is required");
    expect(setPw).not.toHaveBeenCalled();
    setPw.mockRejectedValueOnce(new Error("pw fail"));
    await expect(run(a1)).rejects.toThrow("pw fail");
    await failHook(ctx, "sync fail", a1);
    await run(p0);
    await failHook(ctx, "sync fail", n1);
    expect(httpAuth.getFenceHttpCredentials(ctx)).toStrictEqual(p0);
    await failHook(ctx, "clear fail", { clear: true });
    expect(setPw.mock.calls).toStrictEqual([[a1], [a1], [null], [p0], [n1], [p0], [null]]);
    expect(httpAuth.hasFenceHttpCredentials(ctx)).toBe(false);
  });

  it("serializes overlapping direct-CDP clear/set and rollback/set transactions", async () => {
    const { ctx, setPw } = setup();
    await run(p0);
    const b1 = pauseWhen(() => !httpAuth.hasFenceHttpCredentials(ctx));
    await withHook(ctx, b1.hook, async () => {
      const pClear = run({ clear: true });
      await b1.hit;
      const pSet = run(n1);
      await Promise.resolve();
      expect(setPw.mock.calls).toStrictEqual([[p0]]);
      b1.release();
      await Promise.all([pClear, pSet]);
    });
    const rb = pauseWhen((v) => setPw.mock.calls.length === 5 && v?.username === "n");
    setPw.mockImplementation(rb.hook);
    await withHook(ctx, failOnce("set A fail"), async () => {
      const pA = run(a1);
      await rb.hit;
      const pB = run(b2);
      await Promise.resolve();
      expect(setPw.mock.calls).toHaveLength(5);
      rb.release();
      await expect(pA).rejects.toThrow("set A fail");
      await expect(pB).resolves.toBeUndefined();
    });
    expect(setPw.mock.calls).toStrictEqual([[p0], [null], [n1], [a1], [n1], [b2]]);
    expect(httpAuth.getFenceHttpCredentials(ctx)).toStrictEqual(b2);
  });
});

import { EventEmitter } from "node:events";
import type { Browser, BrowserContext, Page } from "playwright-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as httpAuth from "./pw-session-http-auth.js";
import { installNavigationAuthorityFence } from "./pw-session-navigation-fence.js";

const { setFenceHttpCredentials: setCreds } = httpAuth;
const pages = new Set<EventEmitter>();
const pat = [{ urlPattern: "*", resourceType: "Document", requestStage: "Request" }];
const en = (auth = false) => ({ patterns: pat, ...(auth ? { handleAuthRequests: true } : {}) });
const c = (username: string, password: string) => ({ username, password });
const ans = (requestId: string, response: string, creds?: ReturnType<typeof c>) => ({
  requestId,
  authChallengeResponse: { response, ...creds },
});
const ok = (id: string, u: string, p: string) => ans(id, "ProvideCredentials", c(u, p));
const mAuth = "Fetch.continueWithAuth";
type Bc = Record<string, string>;
const mkSess = (fn?: (m: string, p?: unknown) => unknown, id = "M", bc?: Bc) =>
  Object.assign(new EventEmitter(), {
    send: vi.fn<(m: string, p?: unknown) => Promise<unknown>>(async (m, p) =>
      m === "Page.getFrameTree"
        ? { frameTree: { frame: { id, url: "about:blank" } } }
        : m === "Target.getTargetInfo" && bc
          ? { targetInfo: { browserContextId: bc[(p as { targetId?: string })?.targetId ?? ""] } }
          : await fn?.(m, p),
    ),
    detach: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
  });
type Sess = ReturnType<typeof mkSess>;
const onEn = (fn: (n: number) => unknown) => {
  let n = 0;
  return mkSess((m) => (m === "Fetch.enable" ? fn(++n) : {}));
};
function makeEnv(bs?: Sess, custom?: Browser) {
  const open = vi.fn<() => Promise<Sess | undefined>>().mockResolvedValue(bs);
  const ctxs: BrowserContext[] = [];
  const b = custom ?? (bs ? { newBrowserCDPSession: open, contexts: () => ctxs } : null);
  const addTab = () => {
    const newCDPSession = async (p: { s: Sess }) => p.s;
    const ctx = { browser: () => b, newCDPSession } as unknown as BrowserContext;
    ctxs.push(ctx);
    const fence = (s = mkSess(), policy = {}) => {
      const p = Object.assign(new EventEmitter(), { s, context: () => ctx, isClosed: () => false });
      pages.add(p);
      return installNavigationAuthorityFence(p as unknown as Page, policy, () => {});
    };
    return { ctx, fence };
  };
  return { browser: b as unknown as Browser, bs: bs as Sess, open, addTab, ...addTab() };
}
const calls = (s: Sess, m = "Fetch.enable") =>
  s.send.mock.calls.filter(([k]) => k === m).map(([, p]) => p);
const waitEn = (s: Sess, n: number) => vi.waitFor(() => expect(calls(s)).toHaveLength(n));
const expAuth = (s: Sess, exp: unknown[]) =>
  vi.waitFor(() => expect(calls(s, mAuth)).toStrictEqual(exp));
const auth = (requestId: string, origin: string, frameId = "M", source = "Server") => ({
  requestId,
  ...(frameId ? { frameId } : {}),
  authChallenge: { source, origin },
});
const emit = (s: Sess, id: string, origin: string, f = "M", src = "Server") =>
  s.emit("Fetch.authRequired", auth(id, origin, f, src));

describe("navigation authority fence HTTP Basic auth", () => {
  afterEach(() => {
    for (const p of pages) {
      p.emit("close");
    }
    pages.clear();
    vi.useRealTimers();
  });

  it("handles pre-fenced auth, Proxy defer, retries, and live updates", async () => {
    const [pre, s1, live, s2] = [makeEnv(), mkSess(), makeEnv(), mkSess()];
    await setCreds(pre.ctx, c("a", "1"));
    const d1 = await pre.fence(s1);
    expect(calls(s1)).toStrictEqual([en(true)]);
    emit(s1, "r1", "http://proxy:8080", "M", "Proxy");
    for (const o of ["https://a.ex", "https://a.ex", "https://b.ex"]) {
      emit(s1, "r1", o);
    }
    const a1 = ok("r1", "a", "1");
    await expAuth(s1, [ans("r1", "Default"), a1, ans("r1", "CancelAuth"), a1]);
    await d1();
    await live.fence(s2);
    for (const [id, v] of Object.entries({ r1: c("b", "1"), r2: null, r3: c("b", "2") })) {
      await setCreds(live.ctx, v);
      emit(s2, id, "https://a.ex");
    }
    expect(calls(s2)).toStrictEqual([en(), en(true), en(), en(true)]);
    await expAuth(s2, [ok("r1", "b", "1"), ans("r2", "Default"), ok("r3", "b", "2")]);
  });

  it("handles child iframe auth, detached child ignore, and root Fetch.enable errors", async () => {
    const cmds: Array<{ method: string; params?: unknown }> = [];
    let detach = false;
    const recv = (sessionId: string, msg: object) =>
      s.emit("Target.receivedMessageFromTarget", { sessionId, message: JSON.stringify(msg) });
    const s = mkSess((m, params) => {
      if (m === "Target.sendMessageToTarget") {
        const { sessionId, message } = params as { sessionId: string; message: string };
        const dec = JSON.parse(message) as { id: number; method: string; params?: unknown };
        cmds.push(dec);
        queueMicrotask(() =>
          detach && dec.method === "Fetch.enable"
            ? s.emit("Target.detachedFromTarget", { sessionId })
            : recv(sessionId, { id: dec.id, result: {} }),
        );
      }
    });
    const cc = (m: string) => cmds.filter((x) => x.method === m).map((x) => x.params);
    const { ctx, fence } = makeEnv();
    await fence(s);
    const targetInfo = { type: "iframe", targetId: "CF", url: "https://c/" };
    s.emit("Target.attachedToTarget", { sessionId: "c1", targetInfo });
    await vi.waitFor(() => expect(cc("Runtime.runIfWaitingForDebugger")).toHaveLength(1));
    await setCreds(ctx, c("u", "p"));
    expect(cc("Fetch.enable")).toStrictEqual([en(), en(true)]);
    recv("c1", { method: "Fetch.authRequired", params: auth("cr", "https://c", "CF") });
    await vi.waitFor(() => expect(cc(mAuth)).toStrictEqual([ok("cr", "u", "p")]));
    detach = true;
    await setCreds(ctx, null);
    const root = makeEnv();
    await root.fence(onEn((n) => (n === 2 ? Promise.reject(new Error("root")) : {})));
    await expect(setCreds(root.ctx, c("n", "1"))).rejects.toThrow("root");
    expect(httpAuth.hasFenceHttpCredentials(root.ctx)).toBe(false);
  });

  it("isolates backstop auth across contexts and single-context attach-only Chrome", async () => {
    const multi = makeEnv(mkSess());
    const [second, sA, sB] = [multi.addTab(), mkSess(undefined, "MA"), mkSess(undefined, "MB")];
    await multi.fence(sA);
    await waitEn(multi.bs, 1);
    await setCreds(second.ctx, c("b", "2"));
    await second.fence(sB);
    expect(calls(multi.bs)).toStrictEqual([en(), en(true)]);
    sA.emit("Page.frameAttached", { frameId: "CA", parentFrameId: "MA" });
    sB.emit("Page.frameAttached", { frameId: "CB", parentFrameId: "MB" });
    for (const [id, f] of Object.entries({ b1: "CB", a1: "CA", u1: "UNKNOWN" })) {
      emit(multi.bs, id, "https://a.ex", f);
    }
    await expAuth(multi.bs, [ok("b1", "b", "2"), ans("a1", "Default"), ans("u1", "Default")]);
    await setCreds(second.ctx, null);
    expect(calls(multi.bs).at(-1)).toStrictEqual(en());
    const a = makeEnv(mkSess(undefined, "M", { OTHER: "BC_OTHER", SAME: "BC_A" }));
    await setCreds(a.ctx, c("a", "1"));
    await a.fence(mkSess(undefined, "MA", { "": "BC_A" }));
    await waitEn(a.bs, 1);
    const exp = [ans("o", "Default"), ans("n", "Default"), ans("x", "Default"), ok("s", "a", "1")];
    let n = 0;
    for (const [id, frame] of Object.entries({ o: "OTHER", n: "NOBC", x: "", s: "SAME" })) {
      emit(a.bs, id, "https://a.ex", frame);
      await expAuth(a.bs, exp.slice(0, ++n));
    }
  });

  it("waits for backstop startup, keeps it active on auth error, and times out", async () => {
    const [g1, g2] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const [done1, tab] = [vi.fn<() => void>(), mkSess()];
    const step = (n: number) =>
      n === 1 ? g1.promise : n === 2 ? g2.promise : n === 4 ? Promise.reject(new Error("bs")) : {};
    const b = makeEnv(onEn(step));
    const d = await b.fence(tab, { standingSsrfPolicy: { dangerouslyAllowPrivateNetwork: false } });
    await waitEn(b.bs, 1);
    tab.emit("Page.frameAttached", { frameId: "CF", parentFrameId: "M" });
    await d();
    const p1 = setCreds(b.ctx, c("a", "1")).then(done1);
    await waitEn(tab, 2);
    expect(done1).not.toHaveBeenCalled();
    g1.resolve();
    await waitEn(b.bs, 2);
    expect(done1).not.toHaveBeenCalled();
    g2.resolve();
    await p1;
    await setCreds(b.ctx, null);
    await expect(setCreds(b.ctx, c("a", "2"))).rejects.toThrow("bs");
    expect(b.bs.detach).not.toHaveBeenCalled();
    expect(calls(tab).at(-1)).toStrictEqual(en());
    b.bs.emit("Fetch.requestPaused", {
      requestId: "r",
      frameId: "CF",
      resourceType: "Document",
      request: { url: "http://127.0.0.1/denied", headers: {} },
    });
    const aborted = [{ requestId: "r", errorReason: "Aborted" }];
    await vi.waitFor(() => expect(calls(b.bs, "Fetch.failRequest")).toStrictEqual(aborted));
    await setCreds(b.ctx, c("a", "1"));
    expect(b.open).toHaveBeenCalledOnce();
    vi.useFakeTimers();
    const b3 = makeEnv(onEn(() => new Promise(() => {})));
    await b3.fence();
    const p3 = setCreds(b3.ctx, c("a", "3"));
    await vi.advanceTimersByTimeAsync(2_000);
    await p3;
    expect(b3.bs.detach).toHaveBeenCalledOnce();
  });

  it("shares borrowed relay credentials and serializes updates FIFO", async () => {
    const [scope, b1, b2] = [{}, {} as Browser, {} as Browser];
    httpAuth.markRelayBrowser(b1, scope);
    httpAuth.markRelayBrowser(b2, scope);
    const [first, second] = [makeEnv(undefined, b1), makeEnv(undefined, b2)];
    const gate = Promise.withResolvers<void>();
    const s2 = onEn((n) => (n === 2 ? gate.promise : {}));
    await second.fence(s2);
    const set1 = setCreds(first.ctx, c("f", "1"));
    await waitEn(s2, 2);
    const set2 = setCreds(first.ctx, c("ru", "rp"));
    await Promise.resolve();
    expect(calls(s2)).toHaveLength(2);
    gate.resolve();
    await Promise.all([set1, set2]);
    emit(s2, "r1", "https://r.ex");
    await expAuth(s2, [ok("r1", "ru", "rp")]);
    await setCreds(first.ctx, null);
    expect(httpAuth.hasFenceHttpCredentials(second.ctx)).toBe(false);
  });
});

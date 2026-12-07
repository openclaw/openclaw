import { racePromiseWithAbortSignal } from "@openclaw/retry";
/* @vitest-environment jsdom */
import { getByRole } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { registerSettingsEnglish } from "../i18n/locales/en-settings.ts";
import { getRenderedModalDialog, installDialogPolyfill } from "../test-helpers/modal-dialog.ts";
import { flush, waitForSolid } from "../test-helpers/solid-settle.ts";
import { startBrowserAuthRecovery } from "./browser-auth-recovery.tsx";
import {
  fetchControlUiResource,
  notifyBrowserAuthRestored,
  subscribeBrowserAuthRestored,
} from "./browser-http.ts";
import { fetchWithControlUiAuth } from "./control-ui-auth.ts";
import { dispatchPreloadError } from "./stale-chunk-reload.test-support.ts";
import { installStaleChunkReloadListener, scheduleStaleChunkReload } from "./stale-chunk-reload.ts";

function redirectResponse() {
  return Object.defineProperty(new Response(null, { status: 302 }), "type", {
    value: "opaqueredirect",
  });
}

function mockFailedRead(
  probe: (init: RequestInit) => Response | Promise<Response> = redirectResponse,
) {
  const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.method === "HEAD") {
      return probe(init);
    }
    throw new TypeError("Failed to fetch");
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}
const failedRead = () =>
  expect(fetchControlUiResource("/nested/__openclaw__/assistant-media")).rejects.toThrow();

function button(label: string) {
  flush();
  return getByRole<HTMLButtonElement>(document.body, "button", { name: label, hidden: true });
}

async function finishRenewal() {
  await expect.poll(() => document.querySelector("iframe")).not.toBeNull();
  const frame = document.querySelector("iframe")!;
  expect(frame.hidden).toBe(true);
  expect(frame.getAttribute("sandbox")).toBe("allow-same-origin");
  expect(frame.referrerPolicy).toBe("no-referrer");
  expect(frame.src).toBe(`${window.location.origin}/nested/control-ui-config.json`);
  frame.dispatchEvent(new Event("load"));
}

describe("browser sign-in recovery", () => {
  let stop: () => void;
  let restoreDialog: () => void;
  let now: number;
  let restored = vi.fn();
  let getAuth: NonNullable<Parameters<typeof startBrowserAuthRecovery>[1]>;

  beforeEach(() => {
    now = 100_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    restoreDialog = installDialogPolyfill();
    getAuth = () => ({});
    stop = startBrowserAuthRecovery("/nested", () => getAuth());
    restored = vi.fn();
    onTestFinished(subscribeBrowserAuthRestored(restored));
  });

  afterEach(() => {
    stop();
    document.body.replaceChildren();
    restoreDialog();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it.each([
    { status: 401, challenge: true },
    { status: 401, challenge: false },
  ])(
    "preserves Bearer routes and recovers a Basic read ($status, challenge=$challenge)",
    async ({ status, challenge }) => {
      getAuth = () => ({ settings: { token: "secret" } });
      const requests: Array<{ path: string; authorization: string | null }> = [];
      vi.stubGlobal("fetch", async (url: string | URL, init: RequestInit) => {
        const headers = new Headers(init.headers);
        const path = new URL(url, window.location.origin).pathname;
        const authorization = headers.get("Authorization");
        requests.push({ path, authorization });
        if (path.endsWith("/ordinary") && authorization === "Bearer secret") {
          return new Response("ordinary");
        }
        if (
          path.endsWith("/basic") &&
          authorization === null &&
          headers.get("X-OpenClaw-Gateway-Authorization") === "Bearer secret"
        ) {
          return new Response("dual");
        }
        return new Response(null, {
          status,
          headers: challenge ? { "WWW-Authenticate": 'Basic realm="proxy"' } : {},
        });
      });
      const read = (path: string) =>
        fetchControlUiResource(`/nested/${path}`, {
          headers: { Authorization: "Bearer secret" },
        });
      expect(await (await read("ordinary")).text()).toBe("ordinary");
      expect(await (await read("basic")).text()).toBe("dual");
      expect(requests.filter((r) => r.path.endsWith("/ordinary"))).toHaveLength(2);
      expect(requests.filter((r) => r.path.endsWith("/basic")).map((r) => r.authorization)).toEqual(
        [null],
      );
    },
  );

  it("reuses a verified read transport and recovers an older backend", async () => {
    getAuth = () => ({ settings: { token: "secret" } });
    let olderBackend = false;
    const transports: string[] = [];
    vi.stubGlobal("fetch", async (_url: string | URL, init: RequestInit) => {
      const headers = new Headers(init.headers);
      const dedicated = headers.get("X-OpenClaw-Gateway-Authorization") === "Bearer secret";
      transports.push(dedicated ? "dedicated" : "ordinary");
      const accepted = olderBackend ? !dedicated : dedicated;
      return new Response(accepted ? "resource" : null, {
        status: accepted ? 200 : 401,
        headers: accepted && dedicated ? { "X-OpenClaw-Gateway-Authorization-Accepted": "v1" } : {},
      });
    });
    const read = () =>
      fetchWithControlUiAuth(
        "/nested/resource",
        {
          signal: new AbortController().signal,
        },
        ["secret"],
        () => true,
      );
    expect(await (await read()).text()).toBe("resource");
    expect(await (await read()).text()).toBe("resource");
    expect(transports.splice(0)).toEqual(["dedicated", "dedicated"]);
    olderBackend = true;
    expect(await (await read()).text()).toBe("resource");
    expect(await (await read()).text()).toBe("resource");
    expect(transports).toEqual(["dedicated", "ordinary", "dedicated", "ordinary"]);
  });

  it("recovers a proxy redirect without disclosing a Gateway credential", async () => {
    getAuth = () => ({ settings: { token: "secret" } });
    const probes: Array<{ credential: boolean; redirect: RequestRedirect | undefined }> = [];
    vi.stubGlobal("fetch", async (_url: string | URL, init: RequestInit = {}) => {
      const headers = new Headers(init.headers);
      const credential =
        headers.has("Authorization") || headers.has("X-OpenClaw-Gateway-Authorization");
      if (init.method === "HEAD") {
        probes.push({ credential, redirect: init.redirect });
      }
      if (credential && init.redirect === "error") {
        throw new TypeError("Redirect blocked");
      }
      if (!credential && init.method === "HEAD" && init.redirect === "manual") {
        return redirectResponse();
      }
      throw new TypeError("Unexpected credential-bearing redirect");
    });
    await expect(
      fetchControlUiResource("/nested/resource", {
        headers: { Authorization: "Bearer secret" },
      }),
    ).rejects.toThrow("Redirect blocked");
    await finishRenewal();
    await getRenderedModalDialog(document.body);
    expect(probes).toEqual([
      { credential: true, redirect: "error" },
      { credential: false, redirect: "manual" },
      { credential: true, redirect: "error" },
      { credential: false, redirect: "manual" },
    ]);
  });

  it.each([true, false])(
    "requires a verified transport receipt before a Basic-protected write (ack=%s)",
    async (ack) => {
      getAuth = () => ({ settings: { token: "secret" } });
      const writes: Array<{ ordinary: string | null; dedicated: string | null }> = [];
      vi.stubGlobal("fetch", async (url: string | URL, init: RequestInit) => {
        const path = new URL(url, window.location.origin).pathname;
        const headers = new Headers(init.headers);
        if (init.method === "PUT") {
          writes.push({
            ordinary: headers.get("Authorization"),
            dedicated: headers.get("X-OpenClaw-Gateway-Authorization"),
          });
          return new Response(null, { status: 503 });
        }
        if (path.endsWith("/upload")) {
          return new Response(null, {
            status: 401,
            headers: { "WWW-Authenticate": 'Basic realm="proxy"' },
          });
        }
        return new Response(null, {
          headers: ack ? { "X-OpenClaw-Gateway-Authorization-Accepted": "v1" } : {},
        });
      });
      const request = fetchControlUiResource("/nested/upload", {
        method: "PUT",
        body: "bytes",
        headers: { Authorization: "Bearer upload-ticket" },
      });
      if (ack) {
        expect((await request).status).toBe(503);
        expect(writes).toEqual([{ ordinary: null, dedicated: "Bearer upload-ticket" }]);
      } else {
        await expect(request).rejects.toThrow("could not verify");
        expect(writes).toEqual([]);
      }
    },
  );

  it.each([true, false])(
    "uses a verified Gateway transport when only the write requires Basic (ack=%s)",
    async (ack) => {
      getAuth = () => ({ settings: { token: "secret" } });
      const writes: Array<{ path: string; authorization: string | null }> = [];
      vi.stubGlobal("fetch", async (url: string | URL, init: RequestInit) => {
        const path = new URL(url, window.location.origin).pathname;
        const headers = new Headers(init.headers);
        if (init.method === "HEAD") {
          return new Response(null, {
            headers:
              ack && path.endsWith("/control-ui-config.json")
                ? { "X-OpenClaw-Gateway-Authorization-Accepted": "v1" }
                : {},
          });
        }
        const authorization = headers.get("Authorization");
        writes.push({ path, authorization });
        const accepted = ack
          ? authorization === null &&
            headers.get("X-OpenClaw-Gateway-Authorization") === "Bearer secret"
          : authorization === "Bearer secret";
        return new Response(null, { status: accepted ? 204 : 401 });
      });
      for (const path of ["/nested/upload", "/api/channels/example/default/settings"]) {
        const response = await fetchControlUiResource(path, {
          method: "PUT",
          body: "bytes",
          headers: { Authorization: "Bearer secret" },
        });
        expect(response.status).toBe(204);
      }
      expect(writes).toEqual([
        { path: "/nested/upload", authorization: ack ? null : "Bearer secret" },
        {
          path: "/api/channels/example/default/settings",
          authorization: ack ? null : "Bearer secret",
        },
      ]);
    },
  );

  it.each(["reset", "timeout", "cancel"])(
    "preserves ordinary writes after inconclusive HEAD probes (%s)",
    async (failure) => {
      getAuth = () => ({ settings: { token: "secret" } });
      const controller = new AbortController();
      const writes: Array<string | null> = [];
      vi.stubGlobal("fetch", async (_url: string | URL, init: RequestInit) => {
        if (init.method === "HEAD") {
          if (failure === "cancel") {
            controller.abort();
            controller.signal.throwIfAborted();
          }
          throw failure === "timeout"
            ? new DOMException("Probe timed out", "TimeoutError")
            : new TypeError("Failed to fetch");
        }
        writes.push(new Headers(init.headers).get("Authorization"));
        return new Response(null, { status: 204 });
      });
      const request = fetchControlUiResource("/api/channels/example/default/settings", {
        method: "PUT",
        body: "bytes",
        headers: { Authorization: "Bearer secret" },
        signal: controller.signal,
      });
      if (failure === "cancel") {
        await expect(request).rejects.toMatchObject({ name: "AbortError" });
        expect(writes).toEqual([]);
      } else {
        expect((await request).status).toBe(204);
        expect(writes).toEqual(["Bearer secret"]);
      }
    },
  );

  it("bounds the entire write qualification when HEAD requests time out", async () => {
    getAuth = () => ({
      hello: { auth: { deviceToken: "expired" } },
      settings: { token: "secret" },
      password: "backup",
    });
    vi.useFakeTimers();
    vi.spyOn(AbortSignal, "timeout").mockImplementation((delay) => {
      const deadline = new AbortController();
      setTimeout(() => deadline.abort(new DOMException("Probe timed out", "TimeoutError")), delay);
      return deadline.signal;
    });
    const caller = new AbortController();
    onTestFinished(() => caller.abort());
    const writes: Array<string | null> = [];
    vi.stubGlobal("fetch", async (_url: string | URL, init: RequestInit) => {
      if (init.method === "HEAD") {
        init.signal?.throwIfAborted();
        return await new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener(
            "abort",
            () => reject(new DOMException("Probe timed out", "TimeoutError")),
            { once: true },
          );
        });
      }
      writes.push(new Headers(init.headers).get("Authorization"));
      return new Response(null, {
        status: new Headers(init.headers).get("Authorization") === "Bearer expired" ? 401 : 204,
      });
    });
    const write = () =>
      fetchWithControlUiAuth(
        "/nested/upload",
        {
          method: "PUT",
          body: "bytes",
          signal: caller.signal,
        },
        ["expired", "secret", "backup"],
        () => true,
      );
    const request = write().then(
      (response) => response.status,
      () => "aborted",
    );
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await Promise.race([request, Promise.resolve("pending")])).toBe(204);
    expect(writes).toEqual(["Bearer expired", "Bearer secret"]);
    expect((await write()).status).toBe(204);
    expect(writes).toEqual(["Bearer expired", "Bearer secret", "Bearer expired", "Bearer secret"]);
  });

  it("shares cold qualification, preserves waiter cancellation, and retires connection facts", async () => {
    let connId = "first";
    let token = "secret";
    getAuth = () => ({ hello: { server: { connId } }, settings: { token } });
    const first = createDeferred<Response>();
    let heads = 0;
    let writes = 0;
    vi.stubGlobal("fetch", async (_url: string | URL, init: RequestInit) => {
      if (init.method === "HEAD") {
        heads++;
        return heads === 1
          ? racePromiseWithAbortSignal(first.promise, init.signal ?? undefined)
          : new Response(null, { headers: { "X-OpenClaw-Gateway-Authorization-Accepted": "v1" } });
      }
      writes++;
      return new Response(null, {
        status: 204,
        headers: { "X-OpenClaw-Gateway-Authorization-Accepted": "v1" },
      });
    });
    const write = (signal = new AbortController().signal) =>
      fetchWithControlUiAuth("/nested/upload", { method: "PUT", signal }, [token], () => true);
    const cancelled = new AbortController();
    const abandoned = write(cancelled.signal);
    const retained = write();
    cancelled.abort();
    await expect(abandoned).rejects.toMatchObject({ name: "AbortError" });
    first.resolve(
      new Response(null, { headers: { "X-OpenClaw-Gateway-Authorization-Accepted": "v1" } }),
    );
    expect((await retained).status).toBe(204);
    expect((await write()).status).toBe(204);
    expect({ heads, writes }).toEqual({ heads: 1, writes: 2 });
    connId = "reconnected";
    await write();
    token = "replacement";
    await write();
    notifyBrowserAuthRestored();
    await write();
    expect({ heads, writes }).toEqual({ heads: 4, writes: 5 });
  });

  it("uses the current write's rejection receipt for legitimate fallback", async () => {
    getAuth = () => ({ settings: { token: "secret" }, password: "backup" });
    let expired = false;
    const requests: string[] = [];
    vi.stubGlobal("fetch", async (_url: string | URL, init: RequestInit) => {
      const value = new Headers(init.headers).get("X-OpenClaw-Gateway-Authorization");
      requests.push(`${init.method}:${value}`);
      const accepted = value === "Bearer backup" || (!expired && value === "Bearer secret");
      return new Response(null, {
        status: accepted ? 204 : 401,
        headers: accepted
          ? { "X-OpenClaw-Gateway-Authorization-Accepted": "v1" }
          : { "X-OpenClaw-Gateway-Authorization-Rejected": "v1" },
      });
    });
    const write = () =>
      fetchWithControlUiAuth(
        "/nested/upload",
        { method: "PUT", signal: new AbortController().signal },
        ["secret", "backup"],
        () => true,
      );
    expect((await write()).status).toBe(204);
    requests.length = 0;
    expired = true;
    expect((await write()).status).toBe(204);
    expect(requests).toEqual(["PUT:Bearer secret", "PUT:Bearer backup"]);
  });

  it("does not replay a mutation using a cached credential rejection", async () => {
    getAuth = () => ({ settings: { token: "expired" }, password: "secret" });
    let changedBackend = false;
    const writes: string[] = [];
    vi.stubGlobal("fetch", async (_url: string | URL, init: RequestInit) => {
      const credential = new Headers(init.headers).get("X-OpenClaw-Gateway-Authorization");
      if (init.method !== "HEAD") {
        writes.push(credential ?? "");
      }
      if (changedBackend && init.method !== "HEAD") {
        // The route accepted this mutation; an intermediary lost its receipt.
        return new Response(null, { status: 401 });
      }
      const accepted = credential === "Bearer secret";
      return new Response(null, {
        status: accepted ? 204 : 401,
        headers: accepted
          ? { "X-OpenClaw-Gateway-Authorization-Accepted": "v1" }
          : { "X-OpenClaw-Gateway-Authorization-Rejected": "v1" },
      });
    });
    const write = () =>
      fetchWithControlUiAuth(
        "/nested/upload",
        { method: "PUT", signal: new AbortController().signal },
        ["expired", "secret"],
        () => true,
      );
    expect((await write()).status).toBe(204);
    writes.length = 0;
    changedBackend = true;
    await expect(write()).rejects.toThrow("on every Gateway route");
    expect(writes).toEqual(["Bearer expired"]);
  });

  it("keeps an explicit Basic challenge authoritative after an inconclusive bootstrap probe", async () => {
    getAuth = () => ({ settings: { token: "secret" } });
    let writes = 0;
    vi.stubGlobal("fetch", async (url: string | URL, init: RequestInit) => {
      if (init.method !== "HEAD") {
        writes++;
        return new Response(null, { status: 204 });
      }
      if (new URL(url, window.location.origin).pathname.endsWith("/control-ui-config.json")) {
        throw new TypeError("Failed to fetch");
      }
      return new Response(null, {
        status: 401,
        headers: { "WWW-Authenticate": 'Basic realm="proxy"' },
      });
    });
    await expect(
      fetchControlUiResource("/nested/upload", {
        method: "PUT",
        body: "bytes",
        headers: { Authorization: "Bearer secret" },
      }),
    ).rejects.toThrow("could not verify");
    expect(writes).toBe(0);
  });

  it.each([true, false])(
    "does not replay a rejected write after transport negotiation (accepted=%s)",
    async (accepted) => {
      getAuth = () => ({ settings: { token: "secret" }, password: "backup" });
      let writes = 0;
      vi.stubGlobal("fetch", async (_url: string | URL, init: RequestInit) => {
        if (init.method === "HEAD") {
          return new Response(null, {
            headers: { "X-OpenClaw-Gateway-Authorization-Accepted": "v1" },
          });
        }
        writes++;
        return new Response(null, {
          status: 401,
          headers: accepted ? { "X-OpenClaw-Gateway-Authorization-Accepted": "v1" } : {},
        });
      });
      const request = fetchWithControlUiAuth(
        "/api/channels/example/default/settings",
        { method: "PUT", body: "bytes", signal: new AbortController().signal },
        ["secret", "backup"],
        () => true,
      );
      if (accepted) {
        expect((await request).status).toBe(401);
      } else {
        await expect(request).rejects.toThrow("on every Gateway route");
      }
      expect(writes).toBe(1);
    },
  );

  it("preserves saved-credential recovery after the current write credential is rejected", async () => {
    getAuth = () => ({
      hello: { auth: { deviceToken: "expired" } },
      settings: { token: "secret" },
    });
    const writes: Array<string | null> = [];
    vi.stubGlobal("fetch", async (_url: string | URL, init: RequestInit) => {
      const credential = new Headers(init.headers).get("X-OpenClaw-Gateway-Authorization");
      if (init.method !== "HEAD") {
        writes.push(credential);
      }
      return new Response(null, {
        status: credential === "Bearer secret" ? 204 : 401,
        headers:
          credential === "Bearer secret"
            ? { "X-OpenClaw-Gateway-Authorization-Accepted": "v1" }
            : { "X-OpenClaw-Gateway-Authorization-Rejected": "v1" },
      });
    });
    const response = await fetchWithControlUiAuth(
      "/api/channels/example/default/settings",
      { method: "PUT", body: "bytes", signal: new AbortController().signal },
      ["expired", "secret"],
      () => true,
    );
    expect(response.status).toBe(204);
    expect(writes).toEqual(["Bearer expired", "Bearer secret"]);
  });

  it.each(["browser", "native"])(
    "recovers failed reads through %s sign-in without navigating the chat",
    async (host) => {
      const reconnect = vi.fn();
      if (host === "native") {
        vi.stubGlobal("webkit", {
          messageHandlers: { openclawGateways: { postMessage: reconnect } },
        });
        vi.stubGlobal("__OPENCLAW_NATIVE_GATEWAYS__", {
          currentId: "profile:example",
          gateways: [],
        });
      }
      // Opening Gateway settings must not replace website-session recovery copy.
      registerSettingsEnglish();
      let authenticated = false;
      const fetchMock = mockFailedRead(() =>
        authenticated
          ? new Response(null, { headers: { "content-type": "application/json" } })
          : redirectResponse(),
      );
      const opened = vi.spyOn(window, "open").mockReturnValue(null);
      const initialLocation = window.location.href;
      const requests = ["image-a", "image-b"].map((name) =>
        fetchControlUiResource(`/nested/__openclaw__/assistant-media?source=${name}`),
      );
      const results = await Promise.allSettled(requests);
      expect(results.every((result) => result.status === "rejected")).toBe(true);
      await finishRenewal();
      const { dialog } = await getRenderedModalDialog(document.body);
      expect(dialog.getAttribute("aria-label")).toBe("Sign in to continue loading content");
      expect(document.querySelectorAll("openclaw-modal-dialog")).toHaveLength(1);
      const probes = fetchMock.mock.calls.filter(([, init]) => init?.method === "HEAD");
      expect(probes).toEqual(
        Array.from({ length: 2 }, () => [
          `${window.location.origin}/nested/control-ui-config.json`,
          expect.objectContaining({
            redirect: "manual",
            cache: "no-store",
            credentials: "same-origin",
          }),
        ]),
      );

      const signIn = button("Sign in");
      signIn.click();
      if (host === "native") {
        await vi.dynamicImportSettled();
        expect(reconnect).toHaveBeenCalledExactlyOnceWith({
          type: "reconnect",
          id: "profile:example",
        });
        expect(opened).not.toHaveBeenCalled();
        expect(document.querySelector("openclaw-modal-dialog")).not.toBeNull();
        expect(document.body.textContent).not.toContain("Finish signing in in the new tab");
      } else {
        expect(opened).toHaveBeenCalledExactlyOnceWith(
          `${window.location.origin}/nested/`,
          "_blank",
          "noopener,noreferrer",
        );
        await waitForSolid(() => expect(button("Check again").disabled).toBe(false));
        expect(button("Sign in")).toBe(signIn);
        button("Check again").click();
        await waitForSolid(() => {
          expect(document.body.textContent).toContain("Sign-in is still required");
        });
      }
      expect(restored).not.toHaveBeenCalled();

      authenticated = true;
      window.dispatchEvent(new Event("focus"));
      await expect.poll(() => restored.mock.calls.length).toBe(1);
      expect(document.querySelector("openclaw-modal-dialog")).toBeNull();
      expect(window.location.href).toBe(initialLocation);
    },
  );

  it.each([200, 403])(
    "settles a pending access check before a one-shot reload (health %i)",
    async (status) => {
      const access = createDeferred<Response>();
      vi.stubGlobal("fetch", (input: string | URL, init?: RequestInit) => {
        if (init?.method === "HEAD") {
          return access.promise;
        }
        const path = typeof input === "string" ? input : input.pathname;
        if (path.endsWith("/healthz")) {
          return Response.json({ ok: true, status: "live" }, { status });
        }
        return new Response(null, { status: path.endsWith("/index.html") ? 200 : 401 });
      });
      await fetchControlUiResource("/nested/avatar");
      const reload = vi.fn();
      const result = scheduleStaleChunkReload({
        reloadOnce: true,
        reload,
        storage: { getItem: () => null, setItem: vi.fn() },
      });
      access.resolve(new Response(null, { status: 401 }));
      await expect(result).resolves.toBe(status === 200);
      expect(reload).toHaveBeenCalledTimes(status === 200 ? 1 : 0);
    },
  );

  it("preserves auth recovery across document reloads and releases healthy or disposed owners", async () => {
    let probe = createDeferred<Response>();
    let authenticated = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith("/index.html")) {
          return new Response(null, { status: 200 });
        }
        if (init?.method === "HEAD") {
          return authenticated
            ? new Response(null, { headers: { "content-type": "application/json" } })
            : probe.promise;
        }
        throw new TypeError("Failed to fetch");
      }),
    );
    const reload = vi.fn();
    const attemptReload = () =>
      scheduleStaleChunkReload({
        storage: { getItem: () => null, setItem: vi.fn() },
        reload,
      });

    // An installed, healthy auth owner must not block a legitimate stale-build reload.
    await expect(attemptReload()).resolves.toBe(true);
    expect(reload).toHaveBeenCalledOnce();
    reload.mockClear();
    await failedRead();
    await expect(attemptReload()).resolves.toBe(false);
    expect(reload).not.toHaveBeenCalled();

    probe.resolve(redirectResponse());
    await finishRenewal();
    await getRenderedModalDialog(document.body);
    await expect(attemptReload()).resolves.toBe(false);
    button("Not now").click();
    await waitForSolid(() => expect(document.querySelector("openclaw-modal-dialog")).toBeNull());
    await expect(attemptReload()).resolves.toBe(false);
    expect(reload).not.toHaveBeenCalled();

    authenticated = true;
    window.dispatchEvent(new Event("focus"));
    await expect.poll(() => restored.mock.calls.length).toBe(1);
    await expect(attemptReload()).resolves.toBe(true);
    expect(reload).toHaveBeenCalledOnce();

    authenticated = false;
    probe = createDeferred<Response>();
    now += 30_001;
    await failedRead();
    stop();
    await expect(attemptReload()).resolves.toBe(true);
    expect(reload).toHaveBeenCalledTimes(2);
    probe.resolve(redirectResponse());
  });

  it("keeps sign-in controls mounted while a follow-up probe is pending", async () => {
    const probe = createDeferred<Response>();
    let probes = 0;
    mockFailedRead(() => (++probes <= 2 ? redirectResponse() : probe.promise));
    vi.spyOn(window, "open").mockReturnValue(null);
    await failedRead();
    await finishRenewal();
    const { dialog } = await getRenderedModalDialog(document.body);
    await waitForSolid(() => expect(dialog.querySelector('[role="status"]')?.textContent).toBe(""));
    const signIn = button("Sign in");
    signIn.click();
    const checkAgain = button("Check again");
    checkAgain.click();
    await waitForSolid(() => {
      expect(checkAgain.disabled).toBe(true);
      expect(dialog.querySelector('[role="status"]')?.textContent).toBe("Checking access…");
      expect(button("Sign in")).toBe(signIn);
    });
    probe.resolve(redirectResponse());
    await waitForSolid(() => {
      expect(checkAgain.disabled).toBe(false);
      expect(dialog.querySelector('[role="status"]')?.textContent).toContain(
        "Sign-in is still required",
      );
      expect(button("Sign in")).toBe(signIn);
    });
    expect(probes).toBe(3);
    expect(restored).not.toHaveBeenCalled();
  });

  it.each(["offline", "gateway-auth"])(
    "does not turn %s into a sign-in dialog",
    async (failure) => {
      mockFailedRead(() => {
        if (failure === "offline") {
          throw new TypeError("Failed to fetch");
        }
        return new Response(null, { status: 401, headers: { "content-type": "text/html" } });
      });
      await expect(fetchControlUiResource("/nested/__openclaw__/assistant-media")).rejects.toThrow(
        "Failed to fetch",
      );
      await Promise.resolve();
      expect(document.querySelector("openclaw-modal-dialog")).toBeNull();
    },
  );

  it("verifies renewed website access using the current stored-password credential", async () => {
    getAuth = () => ({
      hello: { auth: { deviceToken: "expired-device-token" } },
      settings: { token: "stored-token" },
      password: "stored-password",
    });
    let signedIn = false;
    const credentials: string[] = [];
    mockFailedRead((init) => {
      const headers = new Headers(init.headers);
      const dedicated = headers.get("X-OpenClaw-Gateway-Authorization");
      expect(init.redirect).toBe(dedicated ? "error" : "manual");
      if (!signedIn) {
        return redirectResponse();
      }
      const authorization = headers.get("Authorization") ?? dedicated ?? "";
      credentials.push(authorization);
      return authorization === "Bearer stored-password"
        ? new Response(null, { headers: { "content-type": "application/json" } })
        : new Response(null, { status: 401 });
    });
    await failedRead();
    await finishRenewal();
    const { dialog: pendingDialog } = await getRenderedModalDialog(document.body);
    await waitForSolid(() =>
      expect(pendingDialog.querySelector('[role="status"]')?.textContent).toBe(""),
    );
    signedIn = true;
    window.dispatchEvent(new Event("focus"));
    await expect.poll(() => restored.mock.calls.length).toBe(1);
    expect(credentials).toEqual([
      "Bearer expired-device-token",
      "Bearer expired-device-token",
      "Bearer stored-token",
      "Bearer stored-token",
      "Bearer stored-password",
    ]);
    expect(document.querySelector("openclaw-modal-dialog")).toBeNull();
  });

  it.each(["navigation", "probe"])("discards credentials replaced during %s", async (phase) => {
    let token = "original-token";
    if (phase === "probe") {
      vi.spyOn(window, "open").mockReturnValue(null);
    }
    getAuth = () => ({ settings: { token } });
    const probe = createDeferred<Response>();
    const success = () => new Response(null, { headers: { "content-type": "application/json" } });
    let probes = 0;
    const fetchMock = mockFailedRead((init) => {
      probes += 1;
      if (probes <= 2) {
        return redirectResponse();
      }
      if (probes === 3) {
        return probe.promise;
      }
      const headers = new Headers(init.headers);
      expect(headers.get("Authorization") ?? headers.get("X-OpenClaw-Gateway-Authorization")).toBe(
        "Bearer replacement-token",
      );
      return success();
    });
    await failedRead();
    if (phase === "navigation") {
      await expect.poll(() => document.querySelector("iframe")).not.toBeNull();
      token = "replacement-token";
      await finishRenewal();
      expect(document.querySelector("iframe")).toBeNull();
      expect(document.querySelector("openclaw-modal-dialog")).toBeNull();
      expect(restored).not.toHaveBeenCalled();
      expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "HEAD")).toHaveLength(1);
      return;
    }
    await finishRenewal();
    const { dialog } = await getRenderedModalDialog(document.body);
    await waitForSolid(() => expect(dialog.querySelector('[role="status"]')?.textContent).toBe(""));
    button("Sign in").click();
    window.dispatchEvent(new Event("focus"));
    await waitForSolid(() => expect(probes).toBe(3));
    token = "replacement-token";
    probe.resolve(success());
    await waitForSolid(() => expect(button("Check again").disabled).toBe(false));
    expect(restored).not.toHaveBeenCalled();
    expect(document.querySelector("openclaw-modal-dialog")).not.toBeNull();
    button("Check again").click();
    await expect.poll(() => restored.mock.calls.length).toBe(1);
  });

  it("keeps dismissal quiet across later automatic attachment retries", async () => {
    mockFailedRead();
    await failedRead();
    await finishRenewal();
    await getRenderedModalDialog(document.body);
    button("Not now").click();
    now += 30_001;
    await failedRead();
    await Promise.resolve();
    expect(document.querySelector("openclaw-modal-dialog")).toBeNull();
    expect(document.querySelector("iframe")).toBeNull();
  });

  it("ignores external requests, sibling roots, and aborted callers", async () => {
    const fetchMock = vi.fn().mockRejectedValue(new TypeError("Failed to fetch"));
    vi.stubGlobal("fetch", fetchMock);
    await Promise.allSettled([
      fetchControlUiResource("https://external.example/file"),
      fetchControlUiResource("/nested-other/file"),
      fetchControlUiResource("/nested/file", { signal: AbortSignal.abort() }),
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(document.querySelector("openclaw-modal-dialog")).toBeNull();
  });

  it.each(["timeout", "stop"])("cleans up a pending renewal on %s", async (outcome) => {
    vi.useFakeTimers();
    const fetchMock = mockFailedRead();
    await failedRead();
    await vi.advanceTimersByTimeAsync(0);
    expect(document.querySelector("iframe")).not.toBeNull();
    if (outcome === "stop") {
      stop();
    }
    await vi.advanceTimersByTimeAsync(10_000);
    expect(document.querySelector("iframe")).toBeNull();
    expect(restored).not.toHaveBeenCalled();
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "HEAD")).toHaveLength(
      outcome === "stop" ? 1 : 2,
    );
    expect(document.querySelectorAll("openclaw-modal-dialog")).toHaveLength(
      outcome === "stop" ? 0 : 1,
    );
  });

  it("discards an in-flight probe when its document owner stops", async () => {
    const probe = createDeferred<Response>();
    mockFailedRead(() => probe.promise);
    await failedRead();
    stop();
    probe.resolve(redirectResponse());
    await Promise.resolve();
    await Promise.resolve();
    expect(document.querySelector("openclaw-modal-dialog")).toBeNull();
  });

  it("triggers proxy sign-in recovery when a dynamic import hits a redirected document probe", async () => {
    const initialLocation = window.location.href;
    const uninstall = installStaleChunkReloadListener();
    let authenticated = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith("/index.html")) {
          expect(init?.redirect).toBe("manual");
          return authenticated ? new Response(null, { status: 200 }) : redirectResponse();
        }
        if (init?.method === "HEAD") {
          return authenticated
            ? new Response(null, { headers: { "content-type": "application/json" } })
            : redirectResponse();
        }
        throw new TypeError("Failed to fetch");
      }),
    );
    try {
      dispatchPreloadError(new TypeError("Failed to fetch dynamically imported module"));
      await finishRenewal();
      const { dialog } = await getRenderedModalDialog(document.body);
      expect(dialog.getAttribute("aria-label")).toBe("Sign in to continue loading content");
      expect(window.location.href).toBe(initialLocation);

      authenticated = true;
      window.dispatchEvent(new Event("focus"));
      await expect.poll(() => restored.mock.calls.length).toBe(1);
      expect(document.querySelector("openclaw-modal-dialog")).toBeNull();
      expect(window.location.href).toBe(initialLocation);
    } finally {
      uninstall();
    }
  });
});

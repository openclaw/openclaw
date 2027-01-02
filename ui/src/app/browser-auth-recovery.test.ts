/* @vitest-environment jsdom */
import { getByRole } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { registerSettingsEnglish } from "../i18n/locales/en-settings.ts";
import { getRenderedModalDialog, installDialogPolyfill } from "../test-helpers/modal-dialog.ts";
import { flush, waitForSolid } from "../test-helpers/solid-settle.ts";
import { startBrowserAuthRecovery } from "./browser-auth-recovery.tsx";
import {
  browserSignIn,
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
    const refused = vi.fn();
    addEventListener("openclaw:sign-in-refused", refused);
    onTestFinished(() => removeEventListener("openclaw:sign-in-refused", refused));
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
    expect(refused).toHaveBeenCalledOnce();
    expect(probes).toEqual([
      { credential: true, redirect: "error" },
      { credential: false, redirect: "manual" },
      { credential: true, redirect: "error" },
      { credential: false, redirect: "manual" },
    ]);
  });

  it("selects the current hello transport without preliminary requests", async () => {
    let capability = true;
    getAuth = () => ({
      hello: { features: { capabilities: capability ? ["gateway-http-authorization-v1"] : [] } },
      settings: { token: "secret" },
    });
    const requests: Array<{ method: string; ordinary: string | null; dedicated: string | null }> =
      [];
    vi.stubGlobal("fetch", async (_url: string | URL, init: RequestInit = {}) => {
      const headers = new Headers(init.headers);
      requests.push({
        method: init.method ?? "GET",
        ordinary: headers.get("Authorization"),
        dedicated: headers.get("X-OpenClaw-Gateway-Authorization"),
      });
      return new Response(null, { status: 204 });
    });
    const request = (method: string) =>
      fetchWithControlUiAuth(
        "/nested/resource",
        {
          method,
          signal: new AbortController().signal,
        },
        ["secret"],
        () => true,
      );
    await Promise.all([request("PUT"), request("POST"), request("GET")]);
    notifyBrowserAuthRestored();
    await request("PUT");
    capability = false;
    await request("PUT");
    capability = true;
    await request("PUT");
    expect(requests.map((r) => r.method)).toEqual(["PUT", "POST", "GET", "PUT", "PUT", "PUT"]);
    expect(requests.map((r) => [r.ordinary, r.dedicated])).toEqual([
      [null, "Bearer secret"],
      [null, "Bearer secret"],
      [null, "Bearer secret"],
      [null, "Bearer secret"],
      ["Bearer secret", null],
      [null, "Bearer secret"],
    ]);
  });

  it.each([
    { capability: true, accepted: false, rejected: true, retries: true },
    { capability: true, accepted: true, rejected: true, retries: false },
    { capability: true, accepted: false, rejected: false, retries: false },
    { capability: false, accepted: false, rejected: false, retries: false },
  ])(
    "requires this mutation's pre-dispatch rejection (capability=$capability, accepted=$accepted, rejected=$rejected)",
    async ({ capability, accepted, rejected, retries }) => {
      getAuth = () => ({
        hello: { features: { capabilities: capability ? ["gateway-http-authorization-v1"] : [] } },
        settings: { token: "expired" },
        password: "secret",
      });
      const writes: string[] = [];
      vi.stubGlobal("fetch", async (_url: string | URL, init: RequestInit = {}) => {
        const headers = new Headers(init.headers);
        const credential =
          headers.get("X-OpenClaw-Gateway-Authorization") ?? headers.get("Authorization") ?? "";
        writes.push(`${init.method}:${credential}`);
        if (credential === "Bearer secret") {
          return new Response(null, { status: 204 });
        }
        return new Response(null, {
          status: 401,
          headers: {
            ...(accepted ? { "X-OpenClaw-Gateway-Authorization-Accepted": "v1" } : {}),
            ...(rejected ? { "X-OpenClaw-Gateway-Authorization-Rejected": "v1" } : {}),
          },
        });
      });
      const request = fetchWithControlUiAuth(
        "/nested/upload",
        {
          method: "PUT",
          signal: new AbortController().signal,
        },
        ["expired", "secret"],
        () => true,
      );
      if (capability && !accepted && !rejected) {
        await expect(request).rejects.toThrow("on every Gateway route");
      } else {
        expect((await request).status).toBe(retries ? 204 : 401);
      }
      expect(writes.filter((entry) => entry.startsWith("PUT:"))).toEqual(
        retries ? ["PUT:Bearer expired", "PUT:Bearer secret"] : ["PUT:Bearer expired"],
      );
    },
  );

  it("reports the older Gateway's Basic conflict after the actual request", async () => {
    getAuth = () => ({ hello: { features: { capabilities: [] } }, settings: { token: "secret" } });
    const methods: string[] = [];
    vi.stubGlobal("fetch", async (_url: string | URL, init: RequestInit = {}) => {
      methods.push(init.method ?? "GET");
      return new Response(null, {
        status: 401,
        headers: { "WWW-Authenticate": 'Basic realm="proxy"' },
      });
    });
    await expect(
      fetchWithControlUiAuth(
        "/nested/upload",
        {
          method: "PUT",
          signal: new AbortController().signal,
        },
        ["secret", "backup"],
        () => true,
      ),
    ).rejects.toThrow("Update the Gateway");
    expect(methods[0]).toBe("PUT");
    expect(methods.filter((method) => method === "PUT")).toEqual(["PUT"]);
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
      const refused = vi.fn();
      addEventListener("openclaw:sign-in-refused", refused);
      onTestFinished(() => removeEventListener("openclaw:sign-in-refused", refused));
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
      expect(refused).toHaveBeenCalledTimes(status === 200 ? 0 : 1);
      expect(browserSignIn.refused).toBe(status !== 200);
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
      "Bearer stored-token",
      "Bearer stored-password",
    ]);
    expect(document.querySelector("openclaw-modal-dialog")).toBeNull();
  });

  it.each(["navigation", "probe", "reconnect"])("ignores stale %s results", async (phase) => {
    let token = "original-token";
    if (phase !== "navigation") {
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
    if (phase === "reconnect") {
      button("Check again").click();
      await waitForSolid(() => expect(probes).toBe(3));
      const hello = { auth: { deviceToken: "replacement-token" } };
      getAuth = () => ({ hello, settings: { token } });
      probe.resolve(success());
      await expect.poll(() => restored.mock.calls.length).toBe(1);
      expect(probes).toBe(4);
      return;
    }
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

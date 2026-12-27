/* @vitest-environment jsdom */

import { afterEach, expect, it, vi } from "vitest";
import { renderTelegramMiniAppPage, TELEGRAM_MINIAPP_EXPIRED_MESSAGE } from "./page.js";

afterEach(() => {
  Reflect.deleteProperty(window, "Telegram");
  document.body.replaceChildren();
});

function preparePage(
  scriptNonce = "test-nonce",
  portal = false,
  timeouts?: Record<string, number>,
) {
  const ready = vi.fn();
  const location = {
    origin: "https://gateway.example",
    hash: "#launchTicket=ticket",
    replace: vi.fn(),
  };
  const rendered = new DOMParser().parseFromString(
    renderTelegramMiniAppPage({ accountId: "ops", scriptNonce, portal, cfg: { timeouts } }),
    "text/html",
  );
  const script = rendered.querySelector("script:not([src])");
  const bootstrap = script?.textContent;
  if (!bootstrap) {
    throw new Error("generated Mini App page is missing its bootstrap script");
  }
  document.body.innerHTML = rendered.body.innerHTML;
  Object.defineProperty(window, "Telegram", {
    configurable: true,
    value: { WebApp: { initData: "signed", ready } },
  });
  const run = (
    fetch: unknown,
    timers: { setTimeout: unknown; clearTimeout: unknown } = { setTimeout, clearTimeout },
  ) => {
    // oxlint-disable-next-line typescript/no-implied-eval -- Execute the generated bootstrap, not a reimplementation.
    new Function(
      "{ window, document, AbortController, setTimeout, clearTimeout, fetch, location }",
      bootstrap,
    )({ window, document, AbortController, ...timers, fetch, location });
    expect(ready).toHaveBeenCalledTimes(1);
  };
  return { rendered, script, location, run };
}

it("keeps a hostile nonce inert while executing the page and expiring a hung auth request", async () => {
  const scheduleTimeout = vi
    .fn<(callback: () => void, delayMs: number) => number>()
    .mockReturnValue(1);
  const clearTimeoutSpy = vi.fn();
  const scriptNonce = `&<>"' data-nonce-injected="true"></script><img id="nonce-injection">`;
  const { rendered, script, run } = preparePage(scriptNonce);
  expect(script?.getAttribute("nonce")).toBe(scriptNonce);
  expect(script?.getAttributeNames()).toEqual(["nonce"]);
  expect(rendered.querySelector("[data-nonce-injected], #nonce-injection")).toBeNull();
  const fetchMock = vi.fn(
    (_input: string, init: { signal: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener(
          "abort",
          () => reject(new DOMException("Aborted", "AbortError")),
          { once: true },
        );
      }),
  );

  run(fetchMock, { setTimeout: scheduleTimeout, clearTimeout: clearTimeoutSpy });

  expect(fetchMock).toHaveBeenCalledWith(
    "auth",
    expect.objectContaining({
      method: "POST",
      body: JSON.stringify({ initData: "signed", accountId: "ops", launchTicket: "ticket" }),
      credentials: "same-origin",
      signal: expect.any(AbortSignal),
    }),
  );
  expect(scheduleTimeout.mock.calls[0]?.[1]).toBe(15_000);

  scheduleTimeout.mock.calls[0]?.[0]();

  await vi.waitFor(() => {
    expect(document.getElementById("status")?.textContent).toBe(TELEGRAM_MINIAPP_EXPIRED_MESSAGE);
  });
  expect(clearTimeoutSpy).toHaveBeenCalledWith(1);
});

it.each([3500, 45000])("honors a %i ms auth budget in the generated browser script", (ms) => {
  const { run } = preparePage("test-nonce", false, { "plugin.telegram.miniapp-auth-request": ms });
  const schedule = vi.fn();
  run(() => new Promise(() => {}), { setTimeout: schedule, clearTimeout: vi.fn() });
  expect(schedule).toHaveBeenCalledExactlyOnceWith(expect.any(Function), ms);
});

it("redirects with the authenticated handoff", async () => {
  const { location, run } = preparePage();
  const payload = { bootstrapToken: "token", controlUiUrl: "https://a/ui", gatewayUrl: "wss://b" };
  const fetchMock = vi.fn(async () => ({ ok: true, json: async () => payload }));

  run(fetchMock);

  await vi.waitFor(() => {
    expect(location.replace).toHaveBeenCalledWith(
      "https://a/ui#gatewayUrl=wss%3A%2F%2Fb&bootstrapToken=token",
    );
  });
});

it("embeds only the selected Portal without navigating the WebView", async () => {
  const { location, run } = preparePage("nonce", true);
  const portalUrl = "https://preview.example/app?openclaw_portal=fixture";
  const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ portalUrl }) });
  run(fetch);
  await vi.waitFor(() => expect(document.querySelector("iframe")?.src).toBe(portalUrl));
  expect(fetch).toHaveBeenCalledOnce();
  expect(document.getElementById("direct")?.hidden).toBe(false);
  expect(document.querySelector("iframe")?.referrerPolicy).toBe("no-referrer");
  expect(document.querySelector("iframe")?.getAttribute("sandbox")).toBe(
    "allow-forms allow-same-origin allow-scripts",
  );
  expect(location.replace).not.toHaveBeenCalled();
});

it.each([
  "not a URL",
  "http://preview.example/app",
  "https://gateway.example/app",
  "https://user@preview.example/app",
])("keeps both launch paths closed for an invalid Portal destination: %s", async (portalUrl) => {
  const { location, run } = preparePage("nonce", true);
  run(vi.fn().mockResolvedValue({ ok: true, json: async () => ({ portalUrl }) }));
  await vi.waitFor(() =>
    expect(document.getElementById("status")?.textContent).toContain("request a fresh link"),
  );
  expect(document.getElementById("direct")?.hidden).toBe(true);
  expect(document.querySelector("iframe")).toBeNull();
  expect(location.replace).not.toHaveBeenCalled();
});

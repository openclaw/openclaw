import { runInNewContext } from "node:vm";
import { expect, it, vi } from "vitest";
import { renderDiscordActivityShellJs } from "./shell.js";

const browserGlobals = { AbortController, AbortSignal: {}, Response, URL, URLSearchParams };

class TestElement {
  className = "";
  textContent = "";
  readonly children: TestElement[] = [];

  set innerHTML(value: string) {
    if (value === "") {
      this.children.length = 0;
    }
  }

  append(...children: TestElement[]) {
    this.children.push(...children);
  }
}

it.each([
  { request: "token", phase: "fetch", configured: 75, timeoutMs: 75 },
  { request: "widget", phase: "body", configured: 80_000, timeoutMs: 80_000 },
  { request: "token", configured: undefined, phase: "fetch", timeoutMs: 35_000 },
  { request: "widget", configured: undefined, phase: "body", timeoutMs: 20_000 },
] as const)("bounds a hung $request $phase", async ({ request, phase, timeoutMs, configured }) => {
  const app = new TestElement();
  class DiscordSDK {
    customId = "widget-1";
    instanceId = "instance-1";
    commands = {
      authorize: async () => ({ code: "discord-code" }),
      authenticate: async () => ({}),
    };

    async ready() {}
  }

  let timeoutCallback: (() => void) | undefined;
  const clearTimeoutMock = vi.fn(() => {
    timeoutCallback = undefined;
  });
  const setTimeoutMock = vi.fn((callback: () => void) => {
    timeoutCallback = callback;
    return 1;
  });
  const stallUntilAbort = (signal: AbortSignal | null | undefined) =>
    new Promise<never>((_resolve, reject) => {
      signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    });
  const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
    if (request === "widget" && input === "./api/token") {
      return Response.json({ access_token: "access", session_token: "session" });
    }
    const signal = init?.signal;
    if (phase === "fetch") {
      return await stallUntilAbort(signal);
    }
    const response = Response.json({});
    response.json = () => stallUntilAbort(signal);
    return response;
  });

  runInNewContext(
    renderDiscordActivityShellJs(
      configured
        ? { timeouts: { [`plugin.discord.activity-${request}-request`]: configured } }
        : {},
    ).replace('import { DiscordSDK } from "./vendor/embedded-app-sdk.mjs";\n\n', ""),
    {
      ...browserGlobals,
      DiscordSDK,
      clearTimeout: clearTimeoutMock,
      document: {
        querySelector: (selector: string) => (selector === "#app" ? app : null),
        createElement: () => new TestElement(),
      },
      fetch: fetchMock,
      setTimeout: setTimeoutMock,
      window: { location: new URL("https://123456.discordsays.com") },
    },
  );

  const expectedRequestCount = request === "token" ? 1 : 2;
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(expectedRequestCount));
  expect(timeoutCallback).toBeTypeOf("function");
  timeoutCallback?.();
  await vi.waitFor(() => expect(app.children[0]?.children[0]?.textContent).toBe("Gateway offline"));
  expect(fetchMock).toHaveBeenCalledTimes(expectedRequestCount);
  expect(setTimeoutMock).toHaveBeenCalledTimes(expectedRequestCount);
  expect(setTimeoutMock).toHaveBeenLastCalledWith(expect.any(Function), timeoutMs);
  expect(clearTimeoutMock).toHaveBeenCalledTimes(expectedRequestCount);
});

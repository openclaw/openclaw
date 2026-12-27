import { expect, it, onTestFinished, vi } from "vitest";
import { bindUiTimeouts } from "../lib/ui-timeouts.ts";
import {
  loadMcpAppSandbox,
  waitForMcpAppInitialization,
  waitForMcpAppPaint,
} from "./mcp-app-frame.ts";
import { resolveSandboxHostUrl } from "./sandbox-host.ts";

it("accepts the sibling sandbox and waits for its authenticated bootstrap and proxy messages", async () => {
  const origin = "https://sbx--5hc3teeyegqctvmnit76geymerpsvbtq.crabd.xyz";
  const parent = "https://studio-k7x2q.crabd.xyz";
  const url = resolveSandboxHostUrl(
    "/mcp-app-sandbox?claw=studio-k7x2q&cspv=1",
    18790,
    origin,
    parent,
    parent,
  );
  const frame = document.createElement("iframe");
  document.body.append(frame);
  onTestFinished(() => frame.remove());
  const cleanups: Array<() => void> = [];
  onTestFinished(() => cleanups.forEach((cleanup) => cleanup()));
  const ready = vi.fn();
  const reload = vi.fn();
  const shell = "<p>Trusted shell</p>";
  const pending = loadMcpAppSandbox(
    frame,
    url,
    (cleanup) => {
      cleanups.push(cleanup);
      return cleanup;
    },
    reload,
    vi.fn(),
    shell,
  ).then(ready);
  const post = vi.spyOn(frame.contentWindow!, "postMessage");
  const notify = (method: string, source = frame.contentWindow, sender = origin, version = 1) =>
    window.dispatchEvent(
      new MessageEvent("message", {
        source,
        origin: sender,
        data: { method: "ui/notifications/sandbox-" + method, params: { version } },
      }),
    );
  notify("bootstrap-ready", window);
  notify("bootstrap-ready", frame.contentWindow, "https://other.example");
  notify("bootstrap-ready", frame.contentWindow, origin, 2);
  notify("proxy-ready", window);
  notify("proxy-ready", frame.contentWindow, "https://other.example");
  await Promise.resolve();
  expect(ready).not.toHaveBeenCalled();
  expect(post).not.toHaveBeenCalled();
  notify("bootstrap-ready");
  expect(post).toHaveBeenCalledExactlyOnceWith(
    { jsonrpc: "2.0", method: "ui/notifications/sandbox-bootstrap-shell", params: { html: shell } },
    origin,
  );
  expect(ready).not.toHaveBeenCalled();
  notify("proxy-ready");
  await pending;
  expect(ready).toHaveBeenCalledOnce();
  notify("proxy-ready", window);
  notify("proxy-ready", frame.contentWindow, "https://other.example");
  expect(reload).not.toHaveBeenCalled();
  notify("proxy-ready");
  expect(reload).toHaveBeenCalledOnce();
});

it.each([undefined, 250, 35_000])(
  "bounds MCP initialization at its %s deadline",
  async (configured) => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    onTestFinished(
      bindUiTimeouts((key) => (key === "ui.mcp-app.initialize" ? configured : undefined)),
    );
    const settled = vi.fn();
    const pending = waitForMcpAppInitialization(new Promise(() => {}), (cleanup) => cleanup).catch(
      settled,
    );
    await vi.advanceTimersByTimeAsync((configured ?? 15_000) - 1);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(settled).toHaveBeenCalledExactlyOnceWith(expect.any(Error));
    expect(vi.getTimerCount()).toBe(0);
  },
);

it.each([1, 90_000])(
  "releases the unused paint wait at the %s deadline or after two frames",
  async (budget) => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "requestAnimationFrame", "cancelAnimationFrame"],
    });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    onTestFinished(
      bindUiTimeouts((key) => (key === "ui.mcp-app.first-paint" ? budget : undefined)),
    );
    const pending = waitForMcpAppPaint();
    await vi.advanceTimersByTimeAsync(Math.min(budget, 40));
    await pending;
    expect(vi.getTimerCount()).toBe(0);
  },
);

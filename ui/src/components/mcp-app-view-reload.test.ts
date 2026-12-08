import { expect, it, vi } from "vitest";
import { createGatewayRequestMock } from "../test-helpers/gateway-client.ts";
import { createMcpBridgeFixture } from "../test-helpers/mcp-app-view-bridge.ts";
import { waitForSolid } from "../test-helpers/solid-settle.ts";

const bridgeMocks = vi.hoisted(() => ({
  instances: [] as Array<Record<string, unknown>>,
  transports: [] as Array<Record<string, unknown>>,
  appModes: undefined as string[] | undefined,
}));
vi.mock("@modelcontextprotocol/ext-apps/app-bridge", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@modelcontextprotocol/ext-apps/app-bridge")>();
  const { createMcpAppBridgeMocks } = await import("./mcp-app-view-mocks.test-support.ts");
  return { ...actual, ...createMcpAppBridgeMocks(bridgeMocks) };
});
const mountBridge = createMcpBridgeFixture(bridgeMocks);

function viewCalls(request: ReturnType<typeof createGatewayRequestMock>) {
  return request.mock.calls.filter(([method]) => method === "mcp.app.view");
}

function proxyReady(frame: HTMLIFrameElement) {
  window.dispatchEvent(
    new MessageEvent("message", {
      data: { method: "ui/notifications/sandbox-proxy-ready" },
      source: frame.contentWindow,
      origin: new URL(frame.src).origin,
    }),
  );
}

function rebootSandbox(frame: HTMLIFrameElement) {
  // Recreating the browsing context reloads the sandbox document, which fires `load`
  // before the replacement host announces readiness.
  frame.dispatchEvent(new Event("load"));
  proxyReady(frame);
}

it("rebuilds the sandbox bridge when a moved transcript row boots the proxy again", async () => {
  const { view, frame, request } = await mountBridge("view-sandbox-reload");
  expect(viewCalls(request)).toHaveLength(1);

  // Moving a keyed transcript row recreates the frame's browsing context, so the sandbox
  // host boots again in the replacement window and asks for its App document.
  rebootSandbox(frame);

  let rebuilt: HTMLIFrameElement | null = null;
  await waitForSolid(() => {
    expect(frame.isConnected).toBe(false);
    expect(viewCalls(request)).toHaveLength(2);
    rebuilt = view.querySelector<HTMLIFrameElement>("iframe");
    expect(rebuilt).not.toBeNull();
  });
  expect(rebuilt).not.toBe(frame);

  proxyReady(rebuilt!);
  await waitForSolid(() => expect(bridgeMocks.instances).toHaveLength(2));
  const bridge = bridgeMocks.instances[1] as {
    sendSandboxResourceReady: ReturnType<typeof vi.fn>;
  };
  await waitForSolid(() =>
    expect(bridge.sendSandboxResourceReady).toHaveBeenCalledWith(
      expect.objectContaining({ html: "<!doctype html><button>Send</button>" }),
    ),
  );
  expect(bridgeMocks.transports).toHaveLength(2);
  expect(
    (bridgeMocks.transports[0] as { close: ReturnType<typeof vi.fn> }).close,
  ).toHaveBeenCalled();
});

/* @vitest-environment jsdom */

import type { EnvironmentSummary } from "@openclaw/gateway-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import type { DesktopClient } from "./desktop-client.ts";
import {
  createConnectionHandle,
  createGatewayClient,
  createPanel,
  mountPanel,
  updatePanel,
} from "./desktop-panel.test-support.ts";

const UNAVAILABLE = "This desktop is unavailable. Try again when the device is ready.";
const ENABLE = "Enable desktop access in OpenClaw";
const gatewayHost: EnvironmentSummary = {
  id: "gateway",
  type: "local",
  label: "Gateway local",
  status: "available",
  platform: "darwin",
};
const observed = { transport: "rfb", wsPath: "/desktop/observe", control: false };

afterEach(() => document.body.replaceChildren());

async function mount(
  environment: EnvironmentSummary,
  desktopSetup: NonNullable<EnvironmentSummary["desktopSetup"]> | Error,
  canPatch: boolean,
  alternatives: EnvironmentSummary[] = [],
  documentMode = false,
) {
  let current: EnvironmentSummary = environment;
  const runtimeConfig = {
    canPatch,
    state: { lastError: null as string | null },
    ensureLoaded: vi.fn(async () => {}),
    patch: vi.fn(async () => {
      current = { ...current, desktop: true };
      return true;
    }),
  };
  const request = vi.fn(
    async (method: string, params?: { includeDesktopSetup?: boolean; environmentId?: string }) => {
      if (method === "environments.status") {
        return alternatives.find((entry) => entry.id === params?.environmentId) ?? current;
      }
      if (method === "environments.list") {
        if (desktopSetup instanceof Error) {
          throw desktopSetup;
        }
        return {
          environments: [
            params?.includeDesktopSetup ? { ...current, desktopSetup } : current,
            ...alternatives,
          ],
        };
      }
      return observed;
    },
  );
  const gateway = createGatewayClient(request);
  const connect = vi.fn(async (connection: Parameters<DesktopClient["connect"]>[0]) => {
    connection.onConnect?.();
    return createConnectionHandle();
  });
  const panel = createPanel();
  updatePanel(panel, {
    client: gateway.client,
    available: true,
    embedded: !documentMode,
    presented: true,
    sessionKey: "agent:main:local",
    documentMode,
    requestedSource: environment.id,
    desktopClientFactory: () => ({ connect }),
    runtimeConfig,
  });
  await mountPanel(panel);
  const button = (name: string) =>
    Array.from(panel.querySelectorAll("button")).find(
      (entry) => (entry.getAttribute("aria-label") ?? entry.textContent)?.trim() === name,
    );
  return {
    runtimeConfig,
    panel,
    request,
    connect,
    button,
    enable: () => (current = { ...current, desktop: true }),
  };
}

const observeHost = (request: ReturnType<typeof vi.fn>) =>
  request.mock.calls.filter(
    ([method, params]) => method === "desktop.observe" && params?.source?.kind === "host",
  );

describe("Desktop host setup guidance", () => {
  it.each([true, false])(
    "keeps usable alternatives beside host setup without config writes (can patch: %s)",
    async (canPatch) => {
      const alternative: EnvironmentSummary = {
        id: "node:workstation",
        type: "node",
        status: "available",
        desktop: true,
      };
      const { panel, request, connect, button, runtimeConfig } = await mount(
        gatewayHost,
        { state: "ready" },
        canPatch,
        [alternative],
        true,
      );
      await waitForSolid(() => expect(panel.textContent).toContain("Screen Sharing is available"));
      expect(button(ENABLE)?.disabled).toBe(!canPatch);
      expect(button("Connect")).toBeDefined();
      expect(connect).not.toHaveBeenCalled();
      expect(runtimeConfig.patch).not.toHaveBeenCalled();

      button("Connect")?.click();
      await waitForSolid(() => expect(connect).toHaveBeenCalledOnce());
      expect(request).toHaveBeenCalledWith("desktop.observe", {
        source: { kind: "node", nodeId: "workstation" },
        control: false,
      });
      expect(runtimeConfig.patch).not.toHaveBeenCalled();
    },
  );

  it("offers to enable Host Desktop and connects afterwards", async () => {
    const { panel, request, connect, button, runtimeConfig } = await mount(
      gatewayHost,
      { state: "ready" },
      true,
    );
    await waitForSolid(() => expect(panel.textContent).toContain("Screen Sharing is available"));
    expect(panel.textContent).toContain(
      "Desktop access is off on the computer running OpenClaw. This panel connects to that computer, not the device running your browser.",
    );
    expect(panel.textContent).toContain(
      "Enable it to view and control the screen of the machine running your Gateway.",
    );
    expect(panel.textContent).toContain("macOS account on the Gateway host");
    expect(panel.textContent).toContain("Applies without restarting the Gateway.");
    expect(panel.textContent).toContain("accessible to other devices on your network");
    expect(panel.textContent).not.toContain(UNAVAILABLE);
    expect(request).toHaveBeenCalledWith("environments.list", { includeDesktopSetup: true });
    expect(connect).not.toHaveBeenCalled();

    button(ENABLE)?.click();
    await waitForSolid(() => expect(connect).toHaveBeenCalledOnce());
    expect(runtimeConfig.patch).toHaveBeenCalledOnce();
    expect(runtimeConfig.patch).toHaveBeenCalledWith(
      expect.objectContaining({ raw: { desktop: { host: { enabled: true } } } }),
    );
    expect(observeHost(request)).toHaveLength(1);
  });

  it("re-reads inventory on Check again when Screen Sharing needs a server", async () => {
    const { panel, request, connect, button, enable } = await mount(
      gatewayHost,
      { state: "needs-server" },
      false,
    );
    await waitForSolid(() => expect(panel.textContent).toContain("Turn on Screen Sharing"));
    expect(panel.textContent).toContain("On the Gateway Mac, open System Settings");
    expect(panel.textContent).toContain(
      "allow the macOS account you’ll sign in with to Observe and Control",
    );
    expect(panel.textContent).not.toContain("On this Mac");
    expect(panel.textContent).toContain("accessible to other devices on your network");
    expect(panel.textContent).not.toContain(UNAVAILABLE);
    expect(button(ENABLE)).toBeUndefined();
    expect(connect).not.toHaveBeenCalled();

    enable();
    button("Check again")?.click();
    await waitForSolid(() => expect(connect).toHaveBeenCalledOnce());
    expect(observeHost(request)).toHaveLength(1);
  });

  it("keeps native provider failures separate from server setup on Windows", async () => {
    const { panel, button, connect } = await mount(
      { ...gatewayHost, platform: "win32" },
      {
        state: "unsupported",
        transport: "native",
        detail: "Start the provider in an interactive session.",
      },
      true,
    );
    await waitForSolid(() => expect(panel.textContent).toContain("Native desktop sharing"));
    expect(panel.textContent).toContain("Start the provider in an interactive session.");
    expect(panel.textContent).not.toMatch(/VNC|server password|Screen Sharing/);
    expect(button(ENABLE)).toBeUndefined();
    expect(button("Check again")).toBeDefined();
    expect(connect).not.toHaveBeenCalled();
  });

  it("points to an administrator when this connection cannot patch config", async () => {
    const linuxHost = { ...gatewayHost, platform: "linux" };
    const { panel, button } = await mount(linuxHost, { state: "ready" }, false);
    await waitForSolid(() => expect(panel.textContent).toContain("A desktop is available"));
    expect(panel.textContent).toContain("The desktop server uses its own password.");
    expect(panel.textContent).toContain(
      "The desktop server may also be accessible to other devices on your network.",
    );
    expect(panel.textContent).toContain("A Gateway administrator must enable desktop access.");
    expect(panel.textContent).not.toContain(UNAVAILABLE);
    expect(button(ENABLE)?.disabled).toBe(true);
    expect(button("Check again")).toBeDefined();
  });

  it("keeps the generic notice for non-gateway targets without asking for setup", async () => {
    const workstation: EnvironmentSummary = {
      id: "node:workstation",
      type: "node",
      status: "available",
    };
    const { panel, request, button } = await mount(workstation, { state: "ready" }, true);
    await waitForSolid(() => expect(panel.textContent).toContain(UNAVAILABLE));
    expect(button("Retry")).toBeDefined();
    expect(panel.textContent).not.toContain("Screen Sharing");
    expect(request.mock.calls.some(([, params]) => params && "includeDesktopSetup" in params)).toBe(
      false,
    );
  });

  it("shows the config error and stays on setup when enabling fails", async () => {
    const { panel, connect, button, runtimeConfig } = await mount(
      gatewayHost,
      { state: "ready" },
      true,
    );
    runtimeConfig.patch.mockResolvedValueOnce(false);
    runtimeConfig.state.lastError = "Config write rejected.";
    await waitForSolid(() => expect(button(ENABLE)).toBeDefined());
    button(ENABLE)?.click();
    await waitForSolid(() =>
      expect(panel.querySelector('[role="alert"]')?.textContent).toBe("Config write rejected."),
    );
    expect(button(ENABLE)?.disabled).toBe(false);
    expect(connect).not.toHaveBeenCalled();
  });

  it("explains how to retry when Host Desktop was not confirmed", async () => {
    const { panel, request, button, runtimeConfig } = await mount(
      gatewayHost,
      { state: "ready" },
      true,
    );
    runtimeConfig.patch.mockResolvedValueOnce(false);
    await waitForSolid(() => expect(button(ENABLE)).toBeDefined());
    button(ENABLE)!.click();
    await waitForSolid(() =>
      expect(panel.querySelector('[role="alert"]')?.textContent).toBe(
        "Couldn’t confirm desktop access was enabled. If OpenClaw is updating, wait for it to finish. If the Enable desktop access in OpenClaw button is still available, select it to try again.",
      ),
    );
    expect(button(ENABLE)?.disabled).toBe(false);
    expect(runtimeConfig.patch).toHaveBeenCalledOnce();
    expect(observeHost(request)).toHaveLength(0);
  });

  it("keeps the unavailable message and Retry in the same status", async () => {
    const { panel, button } = await mount(gatewayHost, new Error("setup check failed"), true);
    await waitForSolid(() => expect(panel.textContent).toContain(UNAVAILABLE));
    expect(button("Retry")?.closest('[role="status"]')?.textContent).toContain(UNAVAILABLE);
    expect(panel.querySelectorAll(".desktop-note")).toHaveLength(0);
  });

  it("checks the session source before showing connection controls", async () => {
    const { panel, request, connect, button, enable } = await mount(
      gatewayHost,
      new Error("setup check failed"),
      true,
    );
    await waitForSolid(() => expect(panel.textContent).toContain(UNAVAILABLE));
    const pending = Promise.withResolvers<typeof gatewayHost>();
    request.mockImplementationOnce(async () => pending.promise);
    const retry = button("Retry")!;
    retry.focus();
    retry.click();
    await waitForSolid(() => expect(panel.textContent).toContain("Loading desktop sources"));
    expect(panel.textContent).not.toContain(UNAVAILABLE);
    expect(panel.textContent).not.toContain("Connecting to desktop");
    expect(button("Retry")).toBeUndefined();
    expect(button("Disconnect")).toBe(retry);
    expect(document.activeElement).toBe(retry);
    pending.reject(new Error("Synthetic inventory interruption"));
    await waitForSolid(() =>
      expect(button("Retry")?.closest('[role="status"]')?.textContent).toContain(
        "Synthetic inventory interruption",
      ),
    );
    expect(button("Retry")).toBe(retry);
    expect(document.activeElement).toBe(retry);
    expect(panel.textContent).not.toContain("Desktop disconnected");
    expect(connect).not.toHaveBeenCalled();
    enable();
    button("Retry")?.click();
    await waitForSolid(() => expect(connect).toHaveBeenCalledOnce());
    expect(observeHost(request)[0]?.[1]).toMatchObject({ control: false });
    expect(panel.querySelector('[role="alert"]')).toBeNull();
  });
});

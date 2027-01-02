/* @vitest-environment jsdom */

import type { EnvironmentSummary, SystemInfoResult } from "@openclaw/gateway-protocol";
import { fireEvent, getQueriesForElement } from "@solidjs/testing-library";
import { flush } from "solid-js";
import { describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { PresenceEntry } from "../../api/types.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { t } from "../../i18n/index.ts";
import {
  beginConfigRead,
  currentConfigRead,
  invalidateConfigConnection,
  setConfigSnapshot,
} from "../../lib/config/config-state-model.ts";
import { createRuntimeConfigCapability } from "../../lib/config/runtime-config-capability.ts";
import {
  deviceSystemInfo,
  deviceDesktopEnvironments,
} from "../../test-helpers/devices-fixtures.ts";
import { getDeviceSettingsRow, openDeviceDisclosures } from "../../test-helpers/devices-view.tsx";
import { missingReadScopeErrorFixture } from "../../test-helpers/gateway-client.ts";
import { waitForRenderedModalDialog } from "../../test-helpers/modal-dialog.ts";
import { createRouteLoaderOptions } from "../../test-helpers/route-loader-options.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import {
  gatewaySnapshot,
  gatewayFixture,
  mountPage,
  responseFor,
  clientFor,
  button,
  dialogButton,
  selectEntryAction,
  secretDialogText,
  expectNoModal,
  mountPaired,
  rotatingRequest,
  stubLocalDeviceIdentity,
  dialogs,
  setupDevicesPageFixtures,
} from "./devices-page.test-support.tsx";
import { page as devicesRoute } from "./route.ts";

const ROTATED_TOKEN = "rotated-operator-token";

describe("DevicesPage gateway lifecycle", () => {
  setupDevicesPageFixtures();

  it("does not repeat inventory and auxiliary reads when fresh route data replaces cached empty inventory", async () => {
    const { client, request } = clientFor();
    const fixture = gatewayFixture(
      gatewaySnapshot(client, true, ["system.info", "desktop.observe"], ["operator.admin"]),
    );
    const context = { gateway: fixture.source } as ApplicationContext;
    const load = () =>
      devicesRoute.loader!(
        context,
        createRouteLoaderOptions({ pathname: "/settings/devices", search: "", hash: "" }),
      );
    const cached = await load();
    request.mockClear();
    const mounted = mountPage(fixture, cached.devices, cached);
    await waitForSolid(() =>
      expect(mounted.container.textContent).toContain(t("devices.inventory.empty")),
    );
    const fresh = await load();
    mounted.refreshPresentation(fresh);
    await waitForSolid(() =>
      expect(mounted.container.textContent).toContain(t("devices.inventory.empty")),
    );
    const count = (method: string) => request.mock.calls.filter(([name]) => name === method).length;
    expect(count("node.list")).toBe(1);
    expect(count("environments.list")).toBe(1);
    expect(count("system.info")).toBe(1);
    expect(count("system-presence")).toBe(1);
    expect(mounted.refreshConfig).toHaveBeenCalledTimes(1);
  });

  it("retries a failed background config refresh when fresh route data arrives", async () => {
    let configCalls = 0;
    let nodes: Array<{ nodeId: string; displayName: string }> = [];
    const snapshot = (hash: string) => ({
      exists: true,
      valid: true,
      config: { agents: { entries: { main: {} } }, tools: { exec: { node: hash } } },
      raw: "{}",
      hash,
    });
    const { client } = clientFor(
      vi.fn(async (method: string) => {
        if (method === "config.get") {
          configCalls++;
          if (configCalls === 2) {
            throw new Error("temporary config failure");
          }
          return snapshot(configCalls === 1 ? "old" : "fresh");
        }
        if (method === "node.list") {
          return { nodes };
        }
        return responseFor(method);
      }),
    );
    const fixture = gatewayFixture(
      gatewaySnapshot(client, true, ["config.get"], ["operator.admin"]),
    );
    const runtimeConfig = createRuntimeConfigCapability(fixture.source);
    try {
      await runtimeConfig.ensureLoaded();
      expect(runtimeConfig.state.configSnapshot?.hash).toBe("old");
      const context = { gateway: fixture.source } as ApplicationContext;
      const load = () =>
        devicesRoute.loader!(
          context,
          createRouteLoaderOptions({ pathname: "/settings/devices", search: "", hash: "" }),
        );
      const cached = await load();
      const mounted = mountPage(fixture, cached.devices, cached, runtimeConfig);
      await waitForSolid(() => expect(runtimeConfig.state.configReadFailed).toBe(true));
      await currentConfigRead(runtimeConfig.state)?.settled;
      expect(runtimeConfig.state.configSnapshot?.hash).toBe("old");
      nodes = [{ nodeId: "fresh", displayName: "Fresh inventory" }];
      mounted.refreshPresentation(await load());
      await waitForSolid(() => {
        expect(mounted.container.textContent).toContain("Fresh inventory");
        expect(runtimeConfig.state.configSnapshot?.hash).toBe("fresh");
      });
      expect(configCalls).toBe(3);
    } finally {
      runtimeConfig.dispose();
    }
  });

  it("retries a failed initial node inventory read, then retains the successful empty result", async () => {
    let failFirst = true;
    const { client, request } = clientFor(
      vi.fn(async (method: string) => {
        if (method === "node.list" && failFirst) {
          failFirst = false;
          throw new Error("temporary inventory failure");
        }
        return responseFor(method);
      }),
    );
    const fixture = gatewayFixture(gatewaySnapshot(client));
    const context = { gateway: fixture.source } as ApplicationContext;
    const cached = await devicesRoute.loader!(
      context,
      createRouteLoaderOptions({ pathname: "/settings/devices", search: "", hash: "" }),
    );
    expect(cached.devices.nodesLoadError).toContain("temporary inventory failure");
    const mounted = mountPage(fixture, cached.devices, cached);
    await waitForSolid(() =>
      expect(mounted.container.textContent).toContain(t("devices.inventory.empty")),
    );
    expect(request.mock.calls.filter(([name]) => name === "node.list")).toHaveLength(2);
  });

  it("does not replace newer presence with the cached hello when fresh inventory arrives", async () => {
    const { client, request } = clientFor(
      vi.fn(async (method: string) =>
        method === "system-presence"
          ? [{ host: "Current presence", instanceId: "active", ts: 2_000 }]
          : responseFor(method),
      ),
    );
    const fixture = gatewayFixture(gatewaySnapshot(client));
    const context = { gateway: fixture.source } as ApplicationContext;
    const load = () =>
      devicesRoute.loader!(
        context,
        createRouteLoaderOptions({ pathname: "/settings/devices", search: "", hash: "" }),
      );
    const cached = await load();
    const mounted = mountPage(fixture, cached.devices, cached);
    await waitForSolid(() => expect(mounted.container.textContent).toContain("Current presence"));
    mounted.refreshPresentation(await load());
    await waitForSolid(() => expect(mounted.container.textContent).toContain("Current presence"));
    expect(request.mock.calls.filter(([name]) => name === "system-presence")).toHaveLength(1);
  });

  it("waits for the first inventory before painting policy sections below it", async () => {
    const page = mountPage(
      gatewayFixture(gatewaySnapshot(clientFor().client, true, [], ["operator.admin"])),
      { nodes: [{ nodeId: "office", displayName: "Office Mac" }] },
      null,
    );
    expect(page.container.querySelectorAll(".settings-loading-skeleton")).toHaveLength(1);
    expect(page.container.textContent).not.toContain(t("devices.binding.execNodeBinding"));
    page.refreshPresentation();
    await waitForSolid(() => expect(page.container.textContent).toContain("Office Mac"));
    expect(page.container.textContent).toContain(t("devices.binding.execNodeBinding"));
  });

  it("keeps inventory usable and retires a held approval read on Gateway replacement", async () => {
    const policyMethod = "exec.approvals.get";
    const pending = createDeferred<unknown>();
    const { client, request } = clientFor(
      vi.fn(async (method: string) =>
        method === policyMethod ? pending.promise : responseFor(method),
      ),
    );
    const page = mountPage(gatewayFixture(gatewaySnapshot(client, true, [], ["operator.admin"])), {
      nodes: [{ nodeId: "available", displayName: "Available node" }],
    });
    await waitForSolid(() => expect(page.container.textContent).toContain("Available node"));
    expect(page.container.querySelector('select[aria-label="Security"]')).toBeNull();
    expect(
      page.container.querySelector(`[role="status"][aria-label="${t("common.loading")}"]`),
    ).not.toBeNull();
    expect(request.mock.calls.filter(([method]) => method === policyMethod)).toHaveLength(1);

    const replacement = clientFor();
    page.replaceGateway(
      gatewayFixture(gatewaySnapshot(replacement.client, true, [], ["operator.admin"])),
    );
    await waitForSolid(() => {
      openDeviceDisclosures(page.container);
      expect(page.container.querySelector('select[aria-label="Security"]')).not.toBeNull();
    });
    pending.reject(new Error("Retired read"));
    await waitForSolid(() => expect(page.container.textContent).not.toContain("Retired read"));
  });

  it("surfaces the shared config read failure and retries through its owner", async () => {
    const { client } = clientFor();
    const page = mountPage(gatewayFixture(gatewaySnapshot(client, true, [], ["operator.admin"])));
    page.config.configSnapshot = null;
    page.config.configForm = null;
    const read = beginConfigRead(page.config, client);
    read.completion.resolve({ ok: false, error: "Config failed" });
    page.publishConfig();
    await waitForSolid(() => expect(page.container.textContent).toContain("Config failed"));
    button(page.container, t("common.retry")).click();
    expect(page.reloadConfig).toHaveBeenCalledExactlyOnceWith({ reloadOnly: true });
    const retry = beginConfigRead(page.config, client);
    retry.completion.resolve({ ok: true, value: undefined });
    page.publishConfig();
    await waitForSolid(() => expect(page.container.textContent).not.toContain("Config failed"));
  });

  it.each(["reload", "reconnect"])(
    "retains editable bindings after a failed %s",
    async (reason) => {
      const { client } = clientFor();
      const snapshot = gatewaySnapshot(client, true, [], ["operator.admin"]);
      const fixture = gatewayFixture(snapshot);
      const page = mountPage(fixture, {
        nodes: [{ nodeId: "draft-node", commands: ["system.run"] }],
      });
      page.config.configForm = { tools: { exec: { node: "draft-node" } } };
      page.config.configFormDirty = true;
      page.publishConfig();
      const queries = getQueriesForElement(page.container);
      await waitForSolid(() =>
        expect(queries.getByRole("combobox", { name: "Device" })).toHaveProperty("disabled", false),
      );
      const binding = queries.getByRole("combobox", { name: "Device" });
      if (reason === "reconnect") {
        invalidateConfigConnection(page.config);
        fixture.emitSnapshot({ ...snapshot, phase: "reconnecting", hello: null });
        fixture.emitSnapshot(snapshot);
      }
      page.config.configLoading = true;
      const read = beginConfigRead(page.config, client);
      page.publishConfig();
      await waitForSolid(() => expect(binding).toHaveProperty("disabled", true));
      page.config.configLoading = false;
      read.completion.resolve({ ok: false, error: "Config failed" });
      page.publishConfig();
      await waitForSolid(() => {
        expect(queries.getByRole("combobox", { name: "Device" })).toBe(binding);
        expect(binding).toHaveProperty("value", "draft-node");
        expect(binding).toHaveProperty("disabled", false);
        expect(page.config.configFormDirty).toBe(true);
        expect(queries.queryByRole("button", { name: t("common.retry") })).toBeNull();
      });
    },
  );

  it("preserves matching route data, then clears inventory on provider replacement", async () => {
    const fixture = gatewayFixture(gatewaySnapshot(null, false));
    const page = mountPage(fixture, {
      nodes: [{ nodeId: "preloaded", displayName: "Preloaded Mac" }],
    });
    await waitForSolid(() => expect(page.container.textContent).toContain("Preloaded Mac"));
    fixture.emitEvent("presence", {
      presence: [{ host: "Stale presence", instanceId: "stale", ts: 1_000 }],
    });
    await waitForSolid(() => expect(page.container.textContent).toContain("Stale presence"));
    page.replaceGateway(gatewayFixture(gatewaySnapshot(null, false)));
    await waitForSolid(() => {
      expect(page.container.textContent).not.toContain("Preloaded Mac");
      expect(page.container.textContent).not.toContain("Stale presence");
    });
  });

  it("keeps an SSH edit through reconnect but retires it on Gateway replacement", async () => {
    const { client } = clientFor(
      vi.fn(async (method: string) =>
        method === "node.list"
          ? {
              nodes: [
                {
                  nodeId: "ssh:Lab",
                  displayName: "Lab",
                  platform: "ssh",
                  commands: ["system.run"],
                },
              ],
            }
          : responseFor(method),
      ),
    );
    const snapshot = gatewaySnapshot(client, true, ["config.patch"], ["operator.admin"]);
    const fixture = gatewayFixture(snapshot);
    const page = mountPage(fixture);
    const machines = { Lab: { host: "lab.example", user: "operator", port: 22 } };
    const publish = () => {
      setConfigSnapshot(page.config, {
        valid: true,
        config: { gateway: { nodes: { ssh: machines } } },
      });
      page.publishConfig();
    };
    publish();
    await waitForSolid(() => expect(page.container.textContent).toContain("lab.example"));
    openDeviceDisclosures(page.container);
    button(page.container, t("devices.ssh.editAction")).click();
    const port = () =>
      getQueriesForElement(document.body).getByRole("spinbutton", { name: "Port" });
    await waitForSolid(() => expect(port()).toHaveProperty("value", "22"));
    fireEvent.input(port(), { target: { value: "2222" } });
    invalidateConfigConnection(page.config);
    fixture.emitSnapshot({ ...snapshot, phase: "reconnecting", hello: null });
    await waitForSolid(() => expect(dialogButton("Save").disabled).toBe(true));
    fixture.emitSnapshot(snapshot);
    await waitForSolid(() => expect(dialogButton("Save").disabled).toBe(true));
    fixture.emitSnapshot(gatewaySnapshot(client, true, [], ["operator.admin"]));
    publish();
    await waitForSolid(() => {
      expect(dialogButton("Save").disabled).toBe(true);
      openDeviceDisclosures(page.container);
      expect(button(page.container, t("devices.inventory.removeAction")).disabled).toBe(true);
    });
    fixture.emitSnapshot(snapshot);
    page.publishConfig();
    await waitForSolid(() => expect(dialogButton("Save").disabled).toBe(false));
    expect(port()).toHaveProperty("value", "2222");
    page.replaceGateway(
      gatewayFixture(gatewaySnapshot(clientFor().client, true, [], ["operator.admin"])),
    );
    await expectNoModal();
  });

  it("retains inventory and an edited approval policy through a same-client reconnect", async () => {
    const host = {
      security: "deny",
      ask: "off",
      askFallback: "deny",
      autoAllowSkills: false,
    } as const;
    const { client } = clientFor(
      vi.fn(async (method: string) =>
        method === "exec.approvals.get"
          ? {
              hash: "new-base",
              file: { version: 1 },
              resolvedDefaults: { ...host, security: "full" },
            }
          : responseFor(method),
      ),
    );
    const snapshot = gatewaySnapshot(client, true, [], ["operator.admin"]);
    const fixture = gatewayFixture(snapshot);
    const page = mountPage(fixture, {
      nodes: [{ nodeId: "retained", displayName: "Retained Mac" }],
      gatewayHostDefaults: host,
      execApprovalsSnapshot: {
        path: "/synthetic/exec-approvals.json",
        exists: true,
        hash: "original-base",
        file: { version: 1, defaults: { security: "deny" } },
      },
      execApprovalsForm: { version: 1, defaults: { security: "deny" } },
    });
    const gatewayDefault = () =>
      getDeviceSettingsRow(page.container, "Gateway command defaults").querySelector(
        ".settings-row__control",
      )?.textContent;
    setConfigSnapshot(page.config, { valid: true, config: {} });
    page.publishConfig();
    await waitForSolid(() => expect(gatewayDefault()).toBe("Deny"));
    await waitForSolid(() => {
      openDeviceDisclosures(page.container);
      expect(page.container.querySelector('select[aria-label="Security"]')).not.toBeNull();
    });
    openDeviceDisclosures(page.container);
    const policy = page.container.querySelector<HTMLSelectElement>(
      'select[aria-label="Security"]',
    )!;
    expect(policy).not.toBeNull();
    policy.value = "allowlist";
    policy.dispatchEvent(new Event("change", { bubbles: true }));
    flush();
    page.config.configForm = { tools: { exec: { node: "draft-node" } } };
    page.publishConfig();
    await waitForSolid(() =>
      expect(
        page.container.querySelector<HTMLSelectElement>('select[aria-label="Device"]')?.value,
      ).toBe("draft-node"),
    );
    invalidateConfigConnection(page.config);
    fixture.emitSnapshot({ ...snapshot, phase: "reconnecting", hello: null });
    expect(page.container.textContent).toContain("Retained Mac");
    expect(
      page.container.querySelector<HTMLSelectElement>('select[aria-label="Security"]')?.value,
    ).toBe("allowlist");
    expect(button(page.container, "Save").disabled).toBe(true);
    expect(
      page.container.querySelector<HTMLSelectElement>('select[aria-label="Device"]')?.value,
    ).toBe("draft-node");
    fixture.emitSnapshot(snapshot);
    setConfigSnapshot(page.config, { valid: true, config: {} });
    page.publishConfig();
    await waitForSolid(() => expect(gatewayDefault()).toBe("Full"));
    expect(
      page.container.querySelector<HTMLSelectElement>('select[aria-label="Security"]')?.value,
    ).toBe("allowlist");
    page.replaceGateway(gatewayFixture(gatewaySnapshot(null, false)));
    await waitForSolid(() => {
      expect(page.container.textContent).not.toContain("Retained Mac");
      expect(page.container.querySelector('select[aria-label="Security"]')).toBeNull();
    });
  });

  it("rejects preloaded data after a same-client gateway epoch change", async () => {
    const { client, request } = clientFor();
    const fixture = gatewayFixture(gatewaySnapshot(client));
    const page = mountPage(
      fixture,
      { nodes: [{ nodeId: "stale", displayName: "Stale Mac" }] },
      {
        gatewaySnapshot: gatewaySnapshot(client, false),
      },
    );
    await vi.waitFor(() => expect(request).toHaveBeenCalledWith("node.list", {}));
    expect(page.container.textContent).not.toContain("Stale Mac");
  });

  it.each(["node.runnerInventory.changed", "node.hostStats"])(
    "quietly reloads node status for %s",
    async (event) => {
      const nodes = createDeferred<{ nodes: Array<Record<string, unknown>> }>();
      const { client, request } = clientFor(
        vi.fn(async (method: string) =>
          method === "node.list" ? nodes.promise : responseFor(method),
        ),
      );
      const fixture = gatewayFixture(gatewaySnapshot(client));
      const page = mountPage(fixture, {
        nodes: [{ nodeId: "node-1", displayName: "Office Mac", connected: false }],
        devicesList: { paired: [], pending: [] },
        lastError: "Earlier operator action failed",
      });
      const row = [...page.container.querySelectorAll(".device-entry")].find((entry) =>
        entry.textContent?.includes("Office Mac"),
      );
      expect(row).toBeDefined();
      fixture.emitEvent(event, { nodeId: "node-1" });
      expect(request).toHaveBeenCalledWith("node.list", {});
      expect(page.container.textContent).toContain("Office Mac");
      expect(row?.isConnected).toBe(true);
      expect(page.container.textContent).toContain("Earlier operator action failed");
      nodes.resolve({ nodes: [{ nodeId: "node-1", displayName: "Current Mac", connected: true }] });
      await vi.waitFor(() => expect(page.container.textContent).toContain("Current Mac"));
      const refreshedRow = [...page.container.querySelectorAll(".device-entry")].find((entry) =>
        entry.textContent?.includes("Current Mac"),
      );
      page.refreshPresentation();
      expect(refreshedRow?.isConnected).toBe(true);
      expect(page.container.textContent).toContain("Current Mac");
      expect(page.container.textContent).not.toContain("Office Mac");
    },
  );

  it.each([
    {
      name: "advertised",
      methods: ["system.info", "desktop.observe"],
      read: true,
      systemInfo: true,
      desktop: true,
      scopes: ["operator.admin"],
    },
    { name: "unadvertised", methods: [], read: true, systemInfo: false, desktop: false },
    { name: "unknown features", methods: undefined, read: true, systemInfo: false, desktop: false },
    {
      name: "read-only",
      methods: ["system.info", "desktop.observe"],
      read: true,
      systemInfo: true,
      desktop: false,
      scopes: ["operator.read"],
    },
    {
      name: "session-only",
      methods: ["system.info", "desktop.observe"],
      read: false,
      systemInfo: false,
      desktop: false,
      scopes: ["operator.sessions.read", "operator.sessions.write"],
    },
  ])("loads only available host details for $name connections", async (scenario) => {
    const { client, request } = clientFor();
    const snapshot = gatewaySnapshot(client, true, scenario.methods, scenario.scopes);
    if (scenario.methods === undefined && snapshot.hello) {
      delete snapshot.hello.features;
    }
    const page = mountPage(gatewayFixture(snapshot), { devicesList: { paired: [], pending: [] } });
    await vi.waitFor(() =>
      expect(page.container.textContent?.includes("Gateway host")).toBe(scenario.read),
    );
    openDeviceDisclosures(page.container);
    await Promise.resolve();
    flush();
    for (const methodName of ["system-presence", "node.list"]) {
      expect(request.mock.calls.some(([method]) => method === methodName)).toBe(scenario.read);
    }
    expect(request.mock.calls.some(([method]) => method === "system.info")).toBe(
      scenario.systemInfo,
    );
    expect(request.mock.calls.some(([method]) => method === "environments.list")).toBe(
      scenario.desktop,
    );
    await vi.waitFor(() => {
      expect(page.container.querySelector(".device-entry__desktop") !== null).toBe(
        scenario.desktop,
      );
      expect(page.container.querySelector(".device-resource--load") !== null).toBe(
        scenario.systemInfo,
      );
    });
  });

  it("retires each inventory warning only when that list recovers in the background", async () => {
    vi.useFakeTimers();
    let devicesReady = false;
    let nodesReady = false;
    const { client, request } = clientFor(
      vi.fn(async (method: string) => {
        if (method === "device.pair.list") {
          if (!devicesReady) {
            throw new Error("Could not load paired devices");
          }
          return { pending: [], paired: [{ deviceId: "tablet", displayName: "Kitchen iPad" }] };
        }
        if (method === "node.list") {
          if (!nodesReady) {
            throw new Error("Could not load nodes");
          }
          return { nodes: [{ nodeId: "mac", displayName: "Studio Mac" }] };
        }
        return responseFor(method);
      }),
    );
    const { container } = mountPage(gatewayFixture(gatewaySnapshot(client)));
    const alerts = () =>
      Array.from(container.querySelectorAll('[role="alert"]'), (alert) => alert.textContent);
    await vi.advanceTimersByTimeAsync(0);
    flush();
    expect(alerts()).toEqual(["Could not load paired devices", "Could not load nodes"]);
    devicesReady = true;
    await vi.advanceTimersByTimeAsync(30_000);
    flush();
    expect(container.textContent).toContain("Kitchen iPad");
    expect(alerts()).toEqual(["Could not load nodes"]);
    nodesReady = true;
    await vi.advanceTimersByTimeAsync(30_000);
    flush();
    expect(container.textContent).toContain("Studio Mac");
    expect(alerts()).toEqual([]);
    for (const name of ["device.pair.list", "node.list"]) {
      expect(request.mock.calls.filter(([method]) => method === name)).toHaveLength(3);
    }
  });

  it("refreshes host details with quiet inventory polling and stops after disposal", async () => {
    vi.useFakeTimers();
    const { client, request } = clientFor();
    const fixture = gatewayFixture(
      gatewaySnapshot(client, true, ["system.info", "desktop.observe"], ["operator.admin"]),
    );
    const page = mountPage(fixture);
    await vi.advanceTimersByTimeAsync(0);
    flush();
    request.mockClear();
    await vi.advanceTimersByTimeAsync(60_000);
    flush();
    expect(request.mock.calls.filter(([method]) => method === "system.info")).toHaveLength(2);
    expect(request.mock.calls.filter(([method]) => method === "environments.list")).toHaveLength(2);
    page.dispose();
    request.mockClear();
    await vi.advanceTimersByTimeAsync(60_000);
    fixture.emitEvent("node.hostStats", {});
    expect(request).not.toHaveBeenCalled();
    expect(fixture.subscriptions).toBe(0);
  });

  it("stops denied system-info refreshes until the connection resets", async () => {
    vi.useFakeTimers();
    const { client, request } = clientFor(
      vi.fn(async (method: string) => {
        if (method === "system.info") {
          throw missingReadScopeErrorFixture();
        }
        return responseFor(method);
      }),
    );
    const snapshot = gatewaySnapshot(client, true, ["system.info"]);
    const fixture = gatewayFixture(snapshot);
    mountPage(fixture);
    await vi.advanceTimersByTimeAsync(120_000);
    flush();
    expect(request.mock.calls.filter(([method]) => method === "system.info")).toHaveLength(1);
    fixture.emitSnapshot({ ...snapshot, phase: "reconnecting" });
    fixture.emitSnapshot(snapshot);
    await vi.advanceTimersByTimeAsync(0);
    flush();
    expect(request.mock.calls.filter(([method]) => method === "system.info")).toHaveLength(2);
  });

  it.each(["reconnect", "provider replacement", "dispose"])(
    "retires host-detail responses after %s",
    async (transition) => {
      const systemInfo = createDeferred<SystemInfoResult>();
      const environments = createDeferred<{ environments: EnvironmentSummary[] }>();
      const { client, request } = clientFor(
        vi.fn(async (method: string) => {
          if (method === "system.info") {
            return systemInfo.promise;
          }
          if (method === "environments.list") {
            return environments.promise;
          }
          return responseFor(method);
        }),
      );
      const snapshot = gatewaySnapshot(
        client,
        true,
        ["system.info", "desktop.observe"],
        ["operator.admin"],
      );
      const fixture = gatewayFixture(snapshot);
      const page = mountPage(fixture);
      await vi.waitFor(() =>
        expect(request).toHaveBeenCalledWith("environments.list", {}, expect.anything()),
      );
      if (transition === "dispose") {
        page.dispose();
      } else {
        request.mockImplementation(async (method: string) =>
          method === "environments.list"
            ? { environments: [] }
            : method === "system.info"
              ? { ...deviceSystemInfo, loadAverage: [8, 4, 2] }
              : responseFor(method),
        );
        if (transition === "reconnect") {
          fixture.emitSnapshot({ ...snapshot, phase: "reconnecting" });
          fixture.emitSnapshot(snapshot);
        } else {
          page.replaceGateway(gatewayFixture(snapshot));
        }
        await vi.waitFor(() => {
          openDeviceDisclosures(page.container);
          expect(page.container.querySelector(".device-resource--load")?.textContent).toContain(
            "8.0",
          );
        });
      }
      systemInfo.resolve(deviceSystemInfo);
      environments.resolve({ environments: deviceDesktopEnvironments });
      await Promise.all([systemInfo.promise, environments.promise]);
      await vi.waitFor(() => {
        expect(page.container.querySelector(".device-entry__desktop")).toBeNull();
        if (transition !== "dispose") {
          expect(page.container.querySelector(".device-resource--load")?.textContent).toContain(
            "8.0",
          );
        }
      });
    },
  );

  it.each(["device", "node"])(
    "coalesces a %s refresh while an older list is loading",
    async (kind) => {
      const stale = createDeferred<unknown>();
      const refreshed = createDeferred<unknown>();
      const methodName = kind === "device" ? "device.pair.list" : "node.list";
      let listCalls = 0;
      const { client, request } = clientFor(
        vi.fn(async (method: string) =>
          method === methodName
            ? ++listCalls === 1
              ? stale.promise
              : refreshed.promise
            : responseFor(method),
        ),
      );
      const fixture = gatewayFixture(gatewaySnapshot(client));
      const page = mountPage(fixture);
      await vi.waitFor(() => expect(listCalls).toBe(1));
      await waitForSolid(() =>
        expect(page.container.querySelector(".settings-loading-skeleton")).not.toBeNull(),
      );
      fixture.emitEvent(kind === "device" ? "device.pair.changed" : "node.hostStats", {});
      stale.resolve(
        kind === "device"
          ? { paired: [{ deviceId: "device-1", displayName: "Kitchen Mac" }], pending: [] }
          : { nodes: [{ nodeId: "node-1", displayName: "Kitchen Mac" }] },
      );
      await vi.waitFor(() => expect(listCalls).toBe(2));
      expect(page.container.querySelector(".settings-loading-skeleton")).not.toBeNull();
      refreshed.resolve(
        kind === "device"
          ? {
              paired: [
                { deviceId: "device-1", displayName: "Kitchen Mac", operatorLabel: "Studio Mac" },
              ],
              pending: [],
            }
          : { nodes: [{ nodeId: "node-1", displayName: "Studio Mac" }] },
      );
      await vi.waitFor(() => expect(page.container.textContent).toContain("Studio Mac"));
      expect(page.container.querySelector(".settings-loading-skeleton")).toBeNull();
      expect(request.mock.calls.filter(([method]) => method === methodName)).toHaveLength(2);
    },
  );

  it("keeps the accepted empty inventory visible until a pairing event refresh settles", async () => {
    const completion = createDeferred<unknown>();
    const { client, request } = clientFor(
      vi.fn(async (method: string) =>
        method === "device.pair.list" ? completion.promise : responseFor(method),
      ),
    );
    const fixture = gatewayFixture(gatewaySnapshot(client));
    const page = mountPage(fixture, {
      devicesList: { paired: [], pending: [] },
      devicesError: "Earlier alias change failed",
      devicesLoadError: "Device list unavailable",
    });
    const empty = t("devices.inventory.empty");
    await waitForSolid(() => expect(page.container.textContent).toContain(empty));
    fixture.emitEvent("device.pair.resolved", {});
    expect(request).toHaveBeenCalledWith("device.pair.list", {});
    expect(page.container.textContent).toContain(empty);
    expect(page.container.textContent).toContain("Earlier alias change failed");
    expect(page.container.textContent).toContain("Device list unavailable");
    completion.resolve({
      paired: [{ deviceId: "studio", displayName: "Studio Mac" }],
      pending: [],
    });
    await waitForSolid(() => expect(page.container.textContent).toContain("Studio Mac"));
    expect(page.container.textContent).not.toContain(empty);
    expect(page.container.textContent).not.toContain("Device list unavailable");
    expect(page.container.textContent).toContain("Earlier alias change failed");
  });

  it.each([true, false, undefined])(
    "keeps pairing and command approvals gated with admin ceiling %s",
    async (roleAllowsAdmin) => {
      const { client, request } = clientFor();
      const fixture = gatewayFixture(
        gatewaySnapshot(
          client,
          true,
          ["node.list", "device.pair.list", "exec.approvals.get"],
          ["operator.read"],
          roleAllowsAdmin,
        ),
      );
      const page = mountPage(fixture);
      await vi.waitFor(() => expect(request).toHaveBeenCalledWith("node.list", {}));
      fixture.emitEvent("presence", {
        presence: [{ instanceId: "browser-1", ts: 2_000, reason: "connect" }],
      });
      fixture.emitEvent("device.pair.changed", {});
      expect(page.container.textContent).toContain(
        roleAllowsAdmin === true ? "this browser needs approval" : "only admins can change them",
      );
      await Promise.resolve();
      flush();
      expect(request.mock.calls.map(([method]) => method)).not.toContain("device.pair.list");
      expect(request.mock.calls.map(([method]) => method)).not.toContain("exec.approvals.get");
      expect(button(page.container, t("devices.pairing.button")).disabled).toBe(true);
    },
  );

  it.each([
    { name: "node disconnects", role: "node", nodeRoles: ["node"], operatorRoles: ["operator"] },
    {
      name: "merged node-role presence disconnects",
      role: "node",
      nodeRoles: ["operator", "node"],
      operatorRoles: ["operator"],
    },
    {
      name: "operator disconnects",
      role: "operator",
      nodeRoles: ["node"],
      operatorRoles: ["operator"],
    },
    {
      name: "node disconnects with a roleless operator",
      role: "node",
      nodeRoles: ["node"],
      operatorRoles: undefined,
    },
  ])("reloads mixed-role inventory when $name", async (scenario) => {
    const { client, request } = clientFor();
    const fixture = gatewayFixture(gatewaySnapshot(client));
    mountPage(fixture, { nodes: [{ nodeId: "node-1" }], devicesList: { paired: [], pending: [] } });
    const node: PresenceEntry = {
      deviceId: "mixed-role-device",
      instanceId: "node",
      roles: scenario.nodeRoles,
      reason: "connect",
      ts: 2_000,
    };
    const operator: PresenceEntry = {
      deviceId: "mixed-role-device",
      instanceId: "operator-session",
      roles: scenario.operatorRoles,
      reason: "connect",
      ts: 1_000,
    };
    fixture.emitEvent("presence", { presence: [node, operator] });
    await vi.waitFor(() => expect(request).toHaveBeenCalledWith("device.pair.list", {}));
    await Promise.resolve();
    flush();
    request.mockClear();
    fixture.emitEvent("presence", {
      presence: [
        scenario.role === "node" ? { ...node, reason: "disconnect" } : node,
        scenario.role === "operator" ? { ...operator, reason: "disconnect" } : operator,
      ],
    });
    await vi.waitFor(() => expect(request).toHaveBeenCalledWith("node.list", {}));
    expect(request).toHaveBeenCalledWith("device.pair.list", {});
  });

  it("does not reload mixed-role inventory for presence activity updates", async () => {
    const { client, request } = clientFor();
    const fixture = gatewayFixture(gatewaySnapshot(client));
    mountPage(fixture, { nodes: [{ nodeId: "node-1" }], devicesList: { paired: [], pending: [] } });
    const presence: PresenceEntry[] = [
      { deviceId: "mixed-role-device", roles: ["node"], reason: "connect", ts: 2_000 },
      { deviceId: "mixed-role-device", roles: ["operator"], reason: "connect", ts: 1_000 },
    ];
    fixture.emitEvent("presence", { presence });
    await vi.waitFor(() => expect(request).toHaveBeenCalledWith("device.pair.list", {}));
    await Promise.resolve();
    flush();
    request.mockClear();
    fixture.emitEvent("presence", {
      presence: presence.map((entry) =>
        Object.assign({}, entry, { lastInputSeconds: 3, ts: entry.ts + 100 }),
      ),
    });
    await Promise.resolve();
    flush();
    expect(request).not.toHaveBeenCalled();
  });

  it.each(["reconnect", "provider replacement", "remount"])(
    "retires an in-flight node load across %s",
    async (transition) => {
      const first = createDeferred<unknown>();
      const second = createDeferred<unknown>();
      let listCalls = 0;
      const { client } = clientFor(
        vi.fn(async (method: string) =>
          method === "node.list"
            ? ++listCalls === 1
              ? first.promise
              : second.promise
            : responseFor(method),
        ),
      );
      const snapshot = gatewaySnapshot(client);
      const fixture = gatewayFixture(snapshot);
      let page = mountPage(fixture);
      await vi.waitFor(() => expect(listCalls).toBe(1));
      if (transition === "reconnect") {
        fixture.emitSnapshot({ ...snapshot, phase: "reconnecting" });
        fixture.emitSnapshot(snapshot);
      } else if (transition === "provider replacement") {
        page.replaceGateway(gatewayFixture(snapshot));
      } else {
        page.dispose();
        page = mountPage(fixture);
      }
      await vi.waitFor(() => expect(listCalls).toBe(2));
      second.resolve({ nodes: [{ nodeId: "new", displayName: "New Mac" }] });
      await vi.waitFor(() => expect(page.container.textContent).toContain("New Mac"));
      first.resolve({ nodes: [{ nodeId: "old", displayName: "Old Mac" }] });
      await first.promise;
      await Promise.resolve();
      flush();
      expect(page.container.textContent).not.toContain("Old Mac");
      expect(page.container.textContent).toContain("New Mac");
    },
  );

  it.each(["removal", "alias"])(
    "retains a pending %s dialog through reconnect and cancels it on fresh pairing denial",
    async (kind) => {
      const request = vi.fn(async (method: string) =>
        method === "node.list"
          ? { nodes: [{ nodeId: "node-1", displayName: "Office Mac" }] }
          : responseFor(method),
      );
      const page = mountPaired(request);
      await selectEntryAction(page.container, kind === "alias" ? "editAlias" : "remove");
      await waitForRenderedModalDialog(document.body);
      if (kind === "alias") {
        const input = document.body.querySelector<HTMLInputElement>('input[name="value"]')!;
        input.value = "Draft device alias";
        input.dispatchEvent(new Event("input", { bubbles: true }));
        flush();
      }
      const label = kind === "alias" ? t("common.save") : t("devices.inventory.remove");
      expect(dialogButton(label).disabled).toBe(false);
      request.mockClear();
      page.fixture.emitSnapshot(gatewaySnapshot(page.client, false));
      expect(document.body.querySelector("openclaw-modal-dialog")).not.toBeNull();
      await waitForSolid(() => expect(dialogButton(label).disabled).toBe(true));
      expect(request).not.toHaveBeenCalled();
      page.fixture.emitSnapshot(gatewaySnapshot(page.client));
      await waitForSolid(() => expect(dialogButton(label).disabled).toBe(false));
      if (kind === "alias") {
        expect(document.body.querySelector<HTMLInputElement>('input[name="value"]')?.value).toBe(
          "Draft device alias",
        );
      }
      page.fixture.emitSnapshot(gatewaySnapshot(page.client, true, [], ["operator.read"]));
      await expectNoModal();
      expect(page.container.textContent).not.toContain("MacBook Pro");
      expect(page.container.textContent).toContain("Office Mac");
      page.fixture.emitSnapshot(gatewaySnapshot(page.client, true, [], []));
      await waitForSolid(() => expect(page.container.querySelector(".device-entry")).toBeNull());
      expect(request.mock.calls.map(([method]) => method)).not.toContain("device.pair.remove");
      expect(request.mock.calls.map(([method]) => method)).not.toContain("device.pair.rename");
    },
  );

  it("rejects a device pairing request after the in-app dialog is confirmed", async () => {
    const { client, request } = clientFor();
    const fixture = gatewayFixture(gatewaySnapshot(client));
    const page = mountPage(fixture, {
      nodes: [{ nodeId: "node-1" }],
      devicesList: {
        paired: [],
        pending: [{ requestId: "request-1", deviceId: "device-1", displayName: "Browser" }],
      },
    });
    button(page.container, t("devices.inventory.reject")).click();
    const { dialog } = await waitForRenderedModalDialog(document.body);
    expect(dialog.getAttribute("aria-label")).toBe(t("devices.inventory.rejectDevicePromptTitle"));
    dialogButton(t("devices.inventory.reject")).click();
    await vi.waitFor(() =>
      expect(request).toHaveBeenCalledWith("device.pair.reject", { requestId: "request-1" }),
    );
    await expectNoModal();
  });

  it("issues no node pairing request when the dialog is cancelled", async () => {
    const { client, request } = clientFor();
    const page = mountPage(gatewayFixture(gatewaySnapshot(client)), {
      nodes: [
        {
          nodeId: "node-1",
          displayName: "Pending node",
          approvalState: "pending-approval",
          pendingRequestId: "request-2",
        },
      ],
      devicesList: { paired: [], pending: [] },
    });
    await selectEntryAction(page.container, "reject", "Pending node");
    await waitForRenderedModalDialog(document.body);
    request.mockClear();
    dialogButton(t("common.cancel")).click();
    await expectNoModal();
    expect(request).not.toHaveBeenCalled();
  });

  it.each(["connection resets", "pairing access is lost"])(
    "drops a token revoke after %s during confirmation",
    async (transition) => {
      const request = vi.fn(async (method: string) => responseFor(method));
      const page = mountPaired(request);
      button(page.container, t("devices.inventory.revoke")).click();
      const { dialog } = await waitForRenderedModalDialog(document.body);
      expect(dialog.getAttribute("aria-label")).toBe(
        t("devices.inventory.revokeNamedPromptTitle", { name: "MacBook Pro" }),
      );
      expect(dialog.textContent).toContain(t("devices.inventory.deviceId", { id: "device-1" }));
      request.mockClear();
      if (transition === "connection resets") {
        page.fixture.emitSnapshot(gatewaySnapshot(page.client, false));
      } else {
        page.fixture.emitSnapshot(
          gatewaySnapshot(page.client, true, ["device.token.revoke"], ["operator.read"]),
        );
      }
      if (transition === "connection resets") {
        await waitForSolid(() =>
          expect(dialogButton(t("devices.inventory.revoke")).disabled).toBe(true),
        );
        dialogButton(t("devices.inventory.revoke")).click();
        expect(document.body.querySelector("openclaw-modal-dialog")).not.toBeNull();
        dialogButton(t("common.cancel")).click();
      }
      await expectNoModal();
      expect(request.mock.calls.map(([method]) => method)).not.toContain("device.token.revoke");
    },
  );

  it("reveals a rotated token with a copy control until it is acknowledged", async () => {
    stubLocalDeviceIdentity();
    const request = rotatingRequest(ROTATED_TOKEN);
    const page = mountPaired(request);
    button(page.container, t("devices.inventory.rotate")).click();
    const { dialog } = await waitForRenderedModalDialog(document.body);
    expect(request).toHaveBeenCalledWith("device.token.rotate", {
      deviceId: "device-1",
      role: "operator",
    });
    expect(dialog.getAttribute("aria-label")).toBe(
      t("devices.inventory.rotatePromptTitle", { role: "operator" }),
    );
    expect(secretDialogText()).toBe(ROTATED_TOKEN);
    expect(document.body.querySelector(".chat-copy-btn")).toBeInstanceOf(HTMLButtonElement);
    dialogButton(t("devices.inventory.rotateAcknowledge")).click();
    await expectNoModal();
  });

  it("refuses dismissal gestures while the rotated token is still on screen", async () => {
    stubLocalDeviceIdentity();
    const page = mountPaired(rotatingRequest(ROTATED_TOKEN));
    button(page.container, t("devices.inventory.rotate")).click();
    const { modal } = await waitForRenderedModalDialog(document.body);
    const dismissal = new Event("modal-cancel", {
      bubbles: true,
      cancelable: true,
      composed: true,
    });
    modal.dispatchEvent(dismissal);
    await modal.updateComplete;
    expect(dismissal.defaultPrevented).toBe(true);
    expect(secretDialogText()).toBe(ROTATED_TOKEN);
    expect(document.body.textContent).toContain(t("devices.inventory.rotateDismissHint"));
    dialogButton(t("devices.inventory.rotateAcknowledge")).click();
    await expectNoModal();
  });

  it("reveals a rotated token that lands after a connection reset", async () => {
    stubLocalDeviceIdentity();
    const rotated = createDeferred<unknown>();
    const request = dialogs.mockRequest(async (method: string) =>
      method === "device.token.rotate" ? rotated.promise : responseFor(method),
    );
    const page = mountPaired(request);
    const outcome = {
      deviceId: "device-1",
      role: "operator",
      scopes: [],
      rotatedAtMs: 1_700_000_000_000,
      token: ROTATED_TOKEN,
      tokenDelivery: "in-band",
    };
    try {
      button(page.container, t("devices.inventory.rotate")).click();
      await vi.waitFor(() =>
        expect(request.mock.calls.map(([method]) => method)).toContain("device.token.rotate"),
      );
      page.fixture.emitSnapshot(gatewaySnapshot(page.client, false));
      rotated.resolve(outcome);
      await waitForRenderedModalDialog(document.body);
      expect(secretDialogText()).toBe(ROTATED_TOKEN);
      dialogButton(t("devices.inventory.rotateAcknowledge")).click();
      await expectNoModal();
    } finally {
      rotated.resolve(outcome);
    }
  });

  it("explains a cross-device rotation the Gateway withheld the token for", async () => {
    stubLocalDeviceIdentity();
    const page = mountPaired(rotatingRequest(null));
    button(page.container, t("devices.inventory.rotate")).click();
    const { dialog } = await waitForRenderedModalDialog(document.body);
    expect(dialog.getAttribute("aria-label")).toBe(
      t("devices.inventory.rotateWithheldTitle", { device: "MacBook Pro" }),
    );
    expect(document.body.textContent).toContain("The previous token no longer works.");
    expect(document.body.textContent).not.toContain("nothing else to do");
    expect(document.body.querySelector(".secret-reveal__callout")?.textContent).toContain(
      t("devices.inventory.rotateWithheldException"),
    );
    expect(document.body.querySelector(".secret-reveal__note")?.textContent).toContain(
      "The new token isn’t shown here because it belongs to another device.",
    );
    expect(document.body.querySelector(".secret-reveal__code")).toBeNull();
    expect(document.body.querySelector("openclaw-modal-dialog .chat-copy-btn")).toBeNull();
    expect(dialogButton(t("common.close")).className).toBe("btn");
    dialogButton(t("common.close")).click();
    await expectNoModal();
  });

  it("lets a dismissal gesture close the withheld-rotation outcome", async () => {
    stubLocalDeviceIdentity();
    const page = mountPaired(rotatingRequest(null));
    button(page.container, t("devices.inventory.rotate")).click();
    const { modal } = await waitForRenderedModalDialog(document.body);
    const dismissal = new Event("modal-cancel", {
      bubbles: true,
      cancelable: true,
      composed: true,
    });
    modal.dispatchEvent(dismissal);
    await expectNoModal();
    expect(dismissal.defaultPrevented).toBe(false);
  });

  it("shows a visible error without a reveal when the rotate request fails", async () => {
    stubLocalDeviceIdentity();
    const request = vi.fn(async (method: string) => {
      if (method === "device.token.rotate") {
        throw new Error("rotate refused");
      }
      return responseFor(method);
    });
    const page = mountPaired(request);
    button(page.container, t("devices.inventory.rotate")).click();
    await vi.waitFor(() => expect(page.container.textContent).toContain("rotate refused"));
    expect(document.body.querySelector("openclaw-modal-dialog")).toBeNull();
  });
});

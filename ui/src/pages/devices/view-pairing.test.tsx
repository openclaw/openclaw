/* @vitest-environment jsdom */
import { fireEvent } from "@solidjs/testing-library";
import { createSignal, flush } from "solid-js";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { setConfigSnapshot } from "../../lib/config/config-state-model.ts";
import { createRuntimeConfigCapability } from "../../lib/config/runtime-config-capability.ts";
import {
  closeDevicePairSetup,
  createDevicePairSetupState,
  readDevicePairSetupSnapshot,
  refreshDevicePairSetup,
  type DevicePairSetupLifecycle,
} from "../../lib/device-pair-setup.ts";
import { createWaitingNodePairSetup } from "../../test-helpers/devices-fixtures.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { createApplicationGateway } from "../../test-helpers/solid-application-context.tsx";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { clientFor, gatewaySnapshot } from "./devices-page.test-support.tsx";
import { SshMachineForm } from "./ssh-machines.tsx";
import { DevicePairSetup, type DevicePairSetupProps } from "./view-pairing.tsx";

function Pairing(props: Partial<DevicePairSetupProps> & Pick<DevicePairSetupProps, "lifecycle">) {
  return (
    <DevicePairSetup
      open={true}
      nowMs={0}
      pendingCount={0}
      onRefresh={vi.fn(async () => {})}
      onAccessChange={vi.fn()}
      onClose={vi.fn()}
      onManageDevices={vi.fn()}
      onGetApps={vi.fn()}
      {...props}
    />
  );
}

function loopbackRefusal() {
  return Object.assign(new Error("Gateway is only bound to loopback."), {
    details: { code: "DEVICE_PAIR_GATEWAY_LOOPBACK_ONLY" },
  });
}

type PairingView = ReturnType<typeof mountSolid>;
const expectEnabled = (view: PairingView) =>
  expect(view.getByRole("button", { name: "Create setup code" }).hasAttribute("disabled")).toBe(
    false,
  );

describe("device pairing dialog", () => {
  it("keeps SSH details after verification fails", async () => {
    const snapshot = gatewaySnapshot(
      clientFor().client,
      true,
      ["config.patch"],
      ["operator.admin"],
    );
    const gateway = createApplicationGateway(snapshot);
    const config = createRuntimeConfigCapability(gateway.gateway);
    onTestFinished(() => config.dispose());
    const verification = createDeferred<boolean>();
    vi.spyOn(config, "patchFromSnapshot").mockReturnValue(verification.promise);
    const view = mountSolid(() => (
      <Pairing lifecycle={{ phase: "selection", access: "full" }} sshConfig={config} />
    ));
    view.getByRole("radio", { name: "Use SSH" }).click();
    flush();
    const fields = [
      [view.getByRole("textbox", { name: "Machine name" }), "Lab"],
      [view.getByRole("textbox", { name: "Host name or IP address" }), "lab.example.com"],
      [view.getByRole("spinbutton", { name: "Port" }), "2222"],
      [view.getByRole("textbox", { name: "SSH username" }), "operator"],
    ] as const;
    for (const [field, value] of fields) {
      fireEvent.input(field, { target: { value } });
    }
    flush();
    const pair = view.getByRole("radio", { name: "Pair a device" });
    pair.click();
    flush();
    expect(view.queryByRole("textbox", { name: "Machine name" })).toBeNull();
    view.getByRole("radio", { name: "Use SSH" }).click();
    flush();
    expect(view.getByRole("textbox", { name: "Machine name" })).toHaveProperty("value", "Lab");
    const save = view.getByRole("button", { name: "Verify and save" });
    expect(save).toHaveProperty("disabled", true);
    setConfigSnapshot(config.state, { valid: true, config: {} });
    gateway.publish(snapshot);
    await waitForSolid(() => expect(save).toHaveProperty("disabled", false));
    save.click();
    flush();
    expect(pair).toHaveProperty("disabled", true);
    verification.reject(new Error("SSH check failed"));
    await waitForSolid(() => expect(view.getByRole("alert")).toBeTruthy());
    expect(pair).toHaveProperty("disabled", false);
    for (const [field, value] of fields) {
      expect(field).toHaveProperty("value", value);
    }
  });

  it("drops an SSH edit canceled while an earlier change is still being saved", async () => {
    const earlier = createDeferred<unknown>();
    const saved = {
      config: { gateway: { nodes: { ssh: { Lab: { host: "lab", user: "dev", port: 22 } } } } },
      hash: "hash-1",
      valid: true,
      issues: [],
    };
    const notes: unknown[] = [];
    const request = vi.fn(async (method: string, params?: unknown) => {
      if (method !== "config.patch") {
        return saved;
      }
      notes.push((params as { note?: string }).note);
      return notes.length === 1 ? earlier.promise : saved;
    });
    const gateway = createApplicationGateway(
      gatewaySnapshot(createTestGatewayClient(request), true, ["config.patch"], ["operator.admin"]),
    );
    const config = createRuntimeConfigCapability(gateway.gateway);
    onTestFinished(() => config.dispose());
    await config.ensureLoaded();
    const change = (note: string) =>
      config.patchFromSnapshot(() => ({ options: { note, raw: { note } } }));
    const first = change("Earlier");
    await vi.waitFor(() => expect(notes).toEqual(["Earlier"]));
    const queued = vi.spyOn(config, "patchFromSnapshot");
    const view = mountSolid(() => (
      <SshMachineForm
        config={config}
        machine={{ name: "Lab", host: "lab", user: "dev", port: 22, credentials: [] }}
        close={() => view.unmount()}
      />
    ));
    fireEvent.input(view.getByRole("textbox", { name: "SSH username" }), {
      target: { value: "canceled" },
    });
    view.container.querySelector("form")!.requestSubmit();
    flush();
    expect(view.getByRole("button", { name: "Cancel" })).toHaveProperty("disabled", false);
    expect(queued).toHaveBeenCalledOnce();
    view.getByRole("button", { name: "Cancel" }).click();
    flush();
    saved.config.gateway.nodes.ssh.Lab.user = "elsewhere";
    saved.hash = "hash-2";
    const last = change("Later");
    earlier.resolve(saved);
    await first;
    await expect(queued.mock.results[0]!.value).resolves.toBe(false);
    expect(config.state.lastError).toBeNull();
    await last;
    expect(notes).toEqual(["Earlier", "Later"]);
  });

  it("saves, keeps and removes SSH credentials", async () => {
    const gateway = createApplicationGateway(
      gatewaySnapshot(clientFor().client, true, ["config.patch"], ["operator.admin"]),
    );
    const config = createRuntimeConfigCapability(gateway.gateway);
    onTestFinished(() => config.dispose());
    const base = {
      gateway: {
        nodes: {
          ssh: {
            Lab: { host: "lab", user: "dev", port: 22, password: "saved", identityData: "saved" },
          },
        },
      },
    };
    const patches: unknown[] = [];
    vi.spyOn(config, "patchFromSnapshot").mockImplementation(async (build) => {
      patches.push(build(base));
      return false;
    });
    const view = mountSolid(() => (
      <SshMachineForm
        config={config}
        machine={{
          name: "Lab",
          host: "lab",
          user: "dev",
          port: 22,
          credentials: ["password", "identityData"],
        }}
        close={() => {}}
      />
    ));
    const save = async () => {
      view.getByRole("button", { name: "Save" }).click();
      await waitForSolid(() => expect(view.getByRole("alert")).toBeTruthy());
      return patches.at(-1);
    };
    const saved = (settings: Record<string, unknown>) => ({
      options: {
        canDispatch: expect.any(Function),
        note: "Update SSH machines",
        raw: {
          gateway: {
            nodes: { ssh: { Lab: { host: "lab", user: "dev", port: 22, ...settings } } },
          },
        },
      },
    });
    const password = view.getByLabelText("Password");
    expect(password).toHaveProperty("type", "password");
    expect(password).toHaveProperty("value", "");
    expect(await save()).toEqual(saved({}));

    fireEvent.input(view.getByLabelText("Private key"), { target: { value: "discard-key" } });
    fireEvent.input(password, { target: { value: "new-placeholder" } });
    view.getByRole("button", { name: "Remove saved value: Private key" }).click();
    flush();
    expect(await save()).toEqual(saved({ password: "new-placeholder", identityData: null }));

    fireEvent.input(password, { target: { value: "" } });
    fireEvent.input(view.getByRole("textbox", { name: "Machine name" }), {
      target: { value: "Bench" },
    });
    flush();
    expect(await save()).toEqual({ error: expect.stringContaining("rename") });
    fireEvent.input(view.getByRole("textbox", { name: "Machine name" }), {
      target: { value: "Lab" },
    });
    fireEvent.input(password, { target: { value: "discard-password" } });
    view.getByRole("button", { name: "Remove saved value: Password" }).click();
    flush();
    expect(password).toHaveProperty("value", "");
    expect(await save()).toEqual(saved({ password: null, identityData: null }));
    fireEvent.input(password, { target: { value: "later-replacement" } });
    expect(await save()).toEqual(saved({ password: "later-replacement", identityData: null }));
  });

  it("checks the existing setup status and retires the pending read on close", async () => {
    const status = createDeferred<{
      completion: { setupId: string; access: "full"; deviceName: string };
    }>();
    const request = vi.fn(() => status.promise);
    const state = createDevicePairSetupState({
      client: createTestGatewayClient(request),
      connected: true,
    });
    state.devicePairSetupOpen = true;
    state.devicePairSetupLifecycle = {
      phase: "error",
      source: "status",
      access: "full",
      setupId: "old-setup",
      message: "Offline",
    };
    let publish = () => {};
    let operation: Promise<void> | undefined;
    const onRefresh = async () => {
      operation = refreshDevicePairSetup(state);
      publish();
      await operation;
      publish();
    };
    const view = mountSolid(() => {
      const [snapshot, setSnapshot] = createSignal(readDevicePairSetupSnapshot(state));
      publish = () => setSnapshot(readDevicePairSetupSnapshot(state));
      state.onDevicePairSetupChange = publish;
      return (
        <Pairing
          open={snapshot().devicePairSetupOpen}
          lifecycle={snapshot().devicePairSetupLifecycle}
          onRefresh={onRefresh}
          onClose={() => {
            closeDevicePairSetup(state);
            publish();
          }}
        />
      );
    });
    onTestFinished(() => closeDevicePairSetup(state));
    view.getByRole("button", { name: "Check connection status" }).click();
    expect(request).toHaveBeenCalledExactlyOnceWith("device.pair.setupStatus", {
      setupId: "old-setup",
    });
    await waitForSolid(() => {
      expect(view.container.querySelector(".device-pair-setup__loading")).not.toBeNull();
      expect(view.queryByRole("alert")).toBeNull();
    });

    view.getByRole("button", { name: "Dismiss" }).click();
    await waitForSolid(() => expect(view.container.querySelector(".device-pair-setup")).toBeNull());
    state.devicePairSetupOpen = true;
    publish();
    await waitForSolid(() => expectEnabled(view));
    status.resolve({
      completion: { setupId: "old-setup", access: "full", deviceName: "Retired phone" },
    });
    await operation;
    await waitForSolid(() => {
      expectEnabled(view);
      expect(view.queryByText("Retired phone")).toBeNull();
    });
  });

  it.each([
    { lifecycle: { phase: "selection", access: "full" }, choices: true, selectable: true },
    {
      lifecycle: {
        phase: "error",
        source: "create",
        access: "full",
        error: new Error("Try again"),
      },
      choices: true,
      selectable: true,
    },
    { lifecycle: { phase: "expired", access: "full" }, choices: false, selectable: false },
    {
      lifecycle: {
        phase: "error",
        source: "status",
        access: "full",
        setupId: "test",
        message: "Try again",
      },
      choices: false,
      selectable: false,
    },
    { lifecycle: { phase: "success", access: "full" }, choices: false, selectable: false },
    {
      lifecycle: { phase: "delivery-uncertain", access: "full" },
      choices: false,
      selectable: false,
    },
  ] satisfies { lifecycle: DevicePairSetupLifecycle; choices: boolean; selectable: boolean }[])(
    "keeps access choices within the $lifecycle.phase lifecycle",
    ({ lifecycle, choices, selectable }) => {
      const { container } = mountSolid(() => <Pairing lifecycle={lifecycle} />);
      const fieldset = container.querySelector("fieldset");
      expect(Boolean(fieldset)).toBe(choices);
      if (fieldset) {
        expect(fieldset.disabled).toBe(!selectable);
      }
    },
  );

  it.each([
    {
      access: "full" as const,
      href: "https://docs.openclaw.ai/channels/pairing#pair-from-the-control-ui-recommended",
    },
    {
      access: "node" as const,
      href: "https://docs.openclaw.ai/gateway/pairing#one-paste-node-pairing",
    },
  ])("links $access setup help to the matching workflow", ({ access, href }) => {
    const { container } = mountSolid(() => <Pairing lifecycle={{ phase: "selection", access }} />);

    expect(container.textContent).toContain(
      "Use device tools and manage all settings and updates.",
    );
    expect(container.textContent).toContain(
      "Let agents run commands and use tools on this device.",
    );
    expect(container.querySelector<HTMLAnchorElement>(".device-pair-setup__help")?.href).toBe(href);
  });

  it("offers the apps without scan instructions when only a pairing code is available", () => {
    const selection = mountSolid(() => (
      <Pairing lifecycle={{ phase: "selection", access: "full" }} />
    ));
    expect(selection.queryByRole("button", { name: "Get the apps" })).toBeNull();

    const onGetApps = vi.fn();
    const lifecycle = {
      ...createWaitingNodePairSetup(),
      access: "full",
    } as unknown as DevicePairSetupLifecycle;
    const waiting = mountSolid(() => (
      <Pairing lifecycle={lifecycle} nowMs={10_000} onGetApps={onGetApps} />
    ));
    const getApps = waiting.getByRole("button", { name: "Get the apps" });
    expect(getApps.closest(".device-pair-setup__waiting")?.textContent).toBe("Get the apps");
    getApps.click();
    expect(onGetApps).toHaveBeenCalledTimes(1);
  });

  it("moves the accent to Review once a device request is waiting", () => {
    let setPendingCount!: (count: number) => void;
    const lifecycle = {
      ...createWaitingNodePairSetup(),
      access: "full",
    } as unknown as DevicePairSetupLifecycle;
    const view = mountSolid(() => {
      const [pendingCount, setCount] = createSignal(0);
      setPendingCount = setCount;
      return <Pairing lifecycle={lifecycle} nowMs={10_000} pendingCount={pendingCount()} />;
    });
    const copy = () => view.getByRole("button", { name: "Copy setup code" });

    expect(copy().classList.contains("primary")).toBe(true);
    expect(view.queryByRole("button", { name: "Review" })).toBeNull();
    view.getByRole("button", { name: "Manage devices" });

    setPendingCount(1);
    flush();

    expect(copy().classList.contains("primary")).toBe(false);
    expect(view.getByRole("button", { name: "Review" }).classList.contains("primary")).toBe(true);
    expect(view.queryByRole("button", { name: "Manage devices" })).toBeNull();
  });

  it("renders node setup instructions and announces arriving device requests", () => {
    let setPendingCount!: (count: number) => void;
    const view = mountSolid(() => {
      const [pendingCount, setCount] = createSignal(0);
      setPendingCount = setCount;
      return (
        <Pairing
          lifecycle={createWaitingNodePairSetup()}
          nowMs={10_000}
          pendingCount={pendingCount()}
        />
      );
    });

    const { container } = view;
    expect(container.querySelectorAll('input[name="device-pair-access"]')).toHaveLength(0);
    expect(container.querySelector(".device-pair-setup__command code")?.textContent).toBe(
      'openclaw node run --pair "oc-pair://AbC_123"',
    );
    expect(container.querySelector('[role="timer"]')?.textContent?.trim()).toBe(
      "This setup link expires in 1:00.",
    );
    expect(container.querySelector<HTMLAnchorElement>(".device-pair-setup__help")?.href).toBe(
      "https://docs.openclaw.ai/gateway/pairing#one-paste-node-pairing",
    );
    const waiting = "Run the command on the device, then review its pairing request here.";
    const status = view.getByRole("status");
    expect(status.textContent).toBe("");
    view.getByText(waiting);
    setPendingCount(1);
    flush();
    expect(view.getByRole("status")).toBe(status);
    expect(view.queryByText(waiting)).toBeNull();
    expect(status.textContent).toBe("Device requests waiting for review: 1");
    setPendingCount(2);
    flush();
    expect(view.getByRole("status")).toBe(status);
    expect(status.textContent).toBe("Device requests waiting for review: 2");
    setPendingCount(0);
    flush();
    expect(view.getByRole("status")).toBe(status);
    expect(status.textContent).toBe("");
    view.getByText(waiting);
  });

  it("announces only the secure access title after phone setup fails on a loopback-only Gateway", async () => {
    const view = mountSolid(() => {
      const [lifecycle, setLifecycle] = createSignal<DevicePairSetupLifecycle>({
        phase: "selection",
        access: "full",
      });
      return (
        <Pairing
          lifecycle={lifecycle()}
          onRefresh={() => {
            setLifecycle({
              phase: "error",
              source: "create",
              access: "full",
              error: loopbackRefusal(),
            });
            return Promise.resolve();
          }}
        />
      );
    });
    const announcement = view.container.querySelector('[aria-live="polite"]');
    expect(announcement?.textContent).toBe("");

    view.getByRole("button", { name: "Create setup code" }).click();
    await waitForSolid(() => {
      const title = view.getByText("Set up secure access");
      expect(title.closest('[aria-live="polite"]')).toBe(announcement);
      expect(announcement?.textContent).toBe("Set up secure access");
      expect(
        view.getByText(
          "After the Dashboard reconnects, reopen Connect a device and choose Create setup code.",
        ),
      ).toBeTruthy();
      expect(view.queryByRole("alert")).toBeNull();
      expect(view.getByRole("button", { name: /Retry/ })).toBeTruthy();
    });
  });

  it.each([
    { access: "node", error: loopbackRefusal() },
    { access: "full", error: new Error("No auth") },
  ] as const)(
    "keeps the existing error for $access setup with $error.message",
    ({ access, error }) => {
      const view = mountSolid(() => (
        <Pairing lifecycle={{ phase: "error", source: "create", access, error }} />
      ));
      expect(view.getByRole("alert").textContent).toContain(error.message);
      expect(view.queryByText("Set up secure access")).toBeNull();
      expect(view.getByRole("button", { name: "Create setup code" })).toBeTruthy();
    },
  );
});

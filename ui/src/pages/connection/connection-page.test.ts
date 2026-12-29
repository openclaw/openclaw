/* @vitest-environment jsdom */

import { createComponent, flush } from "solid-js";
import { afterEach, expect, it, vi } from "vitest";
import type { SystemInfoResult } from "../../../../packages/gateway-protocol/src/index.js";
import { createDeferred as deferred } from "../../../../test/helpers/promise.js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { GatewayBrowserClient, GatewayHelloOk } from "../../api/gateway.ts";
import type {
  ApplicationContext,
  ApplicationGateway,
  ApplicationGatewaySnapshot,
} from "../../app/context.ts";
import {
  createApplicationContextProvider,
  createApplicationGateway,
} from "../../test-helpers/application-context.ts";
import { deviceSystemInfo } from "../../test-helpers/devices-fixtures.ts";
import {
  createTestGatewayClient,
  missingReadScopeErrorFixture,
} from "../../test-helpers/gateway-client.ts";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import "../debug/debug-overlay-content.ts";
import { settleLitElement } from "../../test-helpers/lit-settle.ts";
import { mockDocumentVisibility as mockVisibility } from "../../test-helpers/mock-cleanup.ts";
import { cleanupSolid, mountSolid } from "../../test-helpers/mount-solid.ts";
import { stubResizeObserver } from "../../test-helpers/resize-observer.ts";
import { createSolidApplicationContextProvider } from "../../test-helpers/solid-application-context.tsx";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import type { DebugOverlayElement } from "../debug/debug-overlay-state.ts";
import { ConnectionPage } from "./connection-page.tsx";
import "../debug/debug-overlay.ts";
const contains = (value: string) => expect.stringContaining(value);
const excludes = (value: string) => expect.not.stringContaining(value);

function waitForPage(assertion: () => void) {
  return waitForSolid(assertion, { interval: 0 });
}

const gatewayActivity = {
  eventLoop: {
    utilization: 0.42,
    cpuCoreRatio: 0.24,
    delayP99Ms: 12,
    delayMaxMs: 87,
    degraded: false,
    reasons: [],
    intervalMs: 1_000,
  },
  processMemory: {
    rssBytes: 432 * 1_048_576,
    heapUsedBytes: 210 * 1_048_576,
    heapTotalBytes: 256 * 1_048_576,
  },
} satisfies Pick<SystemInfoResult, "eventLoop" | "processMemory">;
const gatewaySystemInfo = { ...deviceSystemInfo, ...gatewayActivity } satisfies SystemInfoResult;

function publish(current: ReturnType<typeof source>, patch: Partial<ApplicationGatewaySnapshot>) {
  current.publish({ ...current.gateway.snapshot, ...patch });
}

function makeClient(
  request: GatewayBrowserClient["request"] = vi.fn().mockResolvedValue(deviceSystemInfo),
) {
  return { request } as unknown as GatewayBrowserClient;
}

function mockClock() {
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  return (elapsed: number) => {
    now += elapsed;
  };
}

function text(page: HTMLElement, selector: string) {
  return page.querySelector(selector)?.textContent;
}

function findButton(root: ParentNode, label: string) {
  return [...root.querySelectorAll<HTMLButtonElement>("button")].find(
    (button) => button.textContent?.trim() === label,
  );
}

function input(page: HTMLElement, label: string) {
  const element = control(page, `input[aria-label="${label}"]`);
  if (!(element instanceof HTMLInputElement)) {
    throw new Error(`Expected Connection input: ${label}`);
  }
  return element;
}

function source(
  client: GatewayBrowserClient = makeClient(),
  pingRequest: (
    ...args: Parameters<GatewayBrowserClient["request"]>
  ) => Promise<unknown> = async () => null,
) {
  const request = client.request.bind(client);
  client.request = ((method, ...args) =>
    method === "last-heartbeat"
      ? pingRequest(method, ...args)
      : request(method, ...args)) as GatewayBrowserClient["request"];
  return createApplicationGateway({
    client,
    phase: "connected",
    hello: gatewayHelloForMethods(["system.info", "last-heartbeat"]),
    sessionKey: "main",
  } as ApplicationGatewaySnapshot);
}

async function mount(
  gateway: ApplicationGateway,
  { attached = true, request }: { attached?: boolean; request?: ReturnType<typeof vi.fn> } = {},
) {
  const context = {
    gateway,
  } as unknown as ApplicationContext;
  const provider = createApplicationContextProvider(context);
  if (attached) {
    document.body.append(provider);
  }
  const application = createSolidApplicationContextProvider(context);
  const view = mountSolid(() => createComponent(ConnectionPage, {}), {
    container: provider,
    wrapper: application.wrapper,
  });
  const unmount = () => {
    view.unmount();
    provider.remove();
  };
  await waitForPage(() =>
    expect(provider.querySelector("openclaw-connection-page")).not.toBeNull(),
  );
  const state = () => ({ ...pageState(provider), calls: request?.mock.calls.length });
  const check = (expected: Partial<ReturnType<typeof state>>) =>
    waitForPage(() => expect(state()).toMatchObject(expected));
  const tick = async (ms: number, expected: Partial<ReturnType<typeof state>>) => {
    await vi.advanceTimersByTimeAsync(ms);
    await check(expected);
  };
  return {
    state,
    check,
    tick,
    page: provider,
    context,
    provider,
    unmount,
    setContext(this: void, value: ApplicationContext) {
      provider.setContext(value);
      application.setContext(value);
    },
  };
}

const desktopStatus = {
  desktop: {
    hostName: "Studio",
    selection: "unset",
    platform: "linux",
    target: "none",
    approval: "missing",
    availability: "unavailable",
    permissions: ["accessibility", "screenRecording", "eventPosting"].map((id) => ({
      id,
      state: "notApplicable",
    })),
    actions: ["setup"],
    lastTest: null,
  },
};

const desktopHello = (scope: string) => {
  const value = gatewayHelloForMethods(
    ["computer.status", "wizard.start", "wizard.next", "wizard.cancel"],
    [scope],
  );
  return {
    ...value,
    features: { ...value.features, capabilities: ["computer-desktop-setup-v1"] },
  };
};

const pendingDesktop = {
  ...desktopStatus.desktop,
  selection: "on",
  target: "interactive",
  pendingApplication: true,
  approval: "valid",
  availability: "unknown",
  actions: ["test", "off"],
  lastTest: { outcome: "passed", atMs: 1000 },
};

it("keeps pending desktop guidance on reopening Settings until runtime catches up", async () => {
  const idle = { ...pendingDesktop, pendingApplication: undefined };
  const status = vi
    .fn()
    .mockResolvedValueOnce({ desktop: pendingDesktop })
    .mockResolvedValue({ desktop: idle });
  const current = source(
    createTestGatewayClient(async (method: string) =>
      method === "computer.status" ? status() : deviceSystemInfo,
    ),
  );
  publish(current, { hello: desktopHello("operator.admin") });
  const { page } = await mount(current.gateway);
  await waitForPage(() => expect(findButton(page, "Turn off")?.disabled).toBe(false));
  expect(page.textContent).toContain("restart the Gateway");
  expect(page.textContent).not.toContain("On · Availability unknown");
  expect(findButton(page, "Enable")).toBeUndefined();
  findButton(page, "Refresh Computer Control")!.click();
  await waitForPage(() => expect(page.textContent).toContain("On · Availability unknown"));
  expect(page.textContent).not.toContain("restart the Gateway");
  expect(status).toHaveBeenCalledTimes(2);
});

it.each(["unknown", "missing"])(
  "shows pending Mac changes with %s approval on reopening",
  async (approval) => {
    const missing = approval === "missing";
    const status = vi
      .fn()
      .mockResolvedValueOnce({
        desktop: {
          ...pendingDesktop,
          platform: "darwin",
          approval,
          actions: [missing ? "setup" : "test", "off"],
        },
      })
      .mockResolvedValue({
        desktop: { ...pendingDesktop, platform: "darwin", pendingApplication: undefined },
      });
    const current = source(
      createTestGatewayClient(async (method: string) =>
        method === "computer.status" ? status() : deviceSystemInfo,
      ),
    );
    publish(current, { hello: desktopHello("operator.admin") });
    const { page } = await mount(current.gateway);
    await waitForPage(() => expect(findButton(page, "Turn off")?.disabled).toBe(false));
    expect(findButton(page, missing ? "Enable" : "Test again")?.disabled).toBe(false);
    expect(page.textContent).toContain(missing ? "needs approval" : "Approval not verified");
    expect(page.textContent).toContain("may still be active");
    expect(page.textContent).toContain("restart the Gateway");
    expect(page.textContent).not.toContain("Ask an agent");
    findButton(page, "Refresh Computer Control")!.click();
    await waitForPage(() => expect(page.textContent).toContain("On · Availability unknown"));
    expect(page.textContent).not.toContain("restart the Gateway");
  },
);

it("warns about effective access while a provider disablement is pending", async () => {
  const current = source(
    createTestGatewayClient(async (method: string) =>
      method === "computer.status"
        ? {
            desktop: {
              ...pendingDesktop,
              lastTest: null,
              availability: "available",
              actions: ["setup", "off"],
            },
          }
        : deviceSystemInfo,
    ),
  );
  publish(current, { hello: desktopHello("operator.admin") });
  const { page } = await mount(current.gateway);
  await waitForPage(() => expect(findButton(page, "Turn off")?.disabled).toBe(false));
  expect(page.textContent).toContain("may still be active");
  expect(page.textContent).toContain("restart the Gateway");
  expect(page.textContent).not.toContain("Unavailable");
  expect(page.textContent).not.toContain("Ask an agent");
});

const receiptStates = [
  "stale",
  "failed",
  "pending",
  "cancelled",
  "revoked",
  "replacement",
  "off",
  "interrupted",
  "remote-off",
  "pending-replacement",
  "pending-windows",
  "untested",
  "refused",
  "idle",
  "unavailable",
  "missing",
];
it.each(receiptStates)(
  "keeps saved access revocable only on the original authorized connection: %s",
  async (state) => {
    const pending = deferred<typeof desktopStatus>();
    const readStatus = vi
      .fn()
      .mockResolvedValueOnce(desktopStatus)
      .mockResolvedValue(desktopStatus);
    if (state === "failed") {
      readStatus.mockRejectedValueOnce(new Error("offline"));
    }
    if (state === "pending") {
      readStatus.mockReturnValueOnce(pending.promise);
    }
    if (["idle", "unavailable", "missing"].includes(state)) {
      readStatus.mockResolvedValueOnce({
        desktop: {
          ...desktopStatus.desktop,
          selection: "on",
          target: "interactive",
          approval: state === "missing" ? "missing" : "valid",
          availability: state === "idle" ? "unknown" : "unavailable",
          actions: state === "missing" ? ["setup", "off"] : ["test", "off"],
          lastTest: { outcome: "passed", atMs: 1000 },
        },
      });
    }
    if (state === "untested" || state === "refused") {
      readStatus.mockResolvedValueOnce({
        desktop: {
          ...pendingDesktop,
          pendingApplication: undefined,
          lastTest: state === "untested" ? null : { outcome: "failed", step: "policy", atMs: 1000 },
          actions: state === "untested" ? ["test", "off"] : ["off"],
        },
      });
    }
    if (state === "pending-windows") {
      readStatus.mockResolvedValueOnce({
        desktop: { ...pendingDesktop, platform: "win32", approval: "unknown" },
      });
    }
    if (state === "pending-replacement") {
      readStatus.mockResolvedValueOnce({ desktop: pendingDesktop });
    }
    if (state === "remote-off") {
      readStatus
        .mockResolvedValueOnce({
          desktop: {
            ...desktopStatus.desktop,
            selection: "on",
            approval: "valid",
            availability: "unknown",
            actions: ["test", "off"],
            lastTest: { outcome: "passed", atMs: 1000 },
          },
        })
        .mockReturnValueOnce(pending.promise);
    }
    if (state === "off") {
      readStatus.mockResolvedValueOnce({ desktop: { ...desktopStatus.desktop, selection: "off" } });
    }
    const start = vi
      .fn()
      .mockResolvedValueOnce({
        sessionId: "setup",
        done: false,
        step: {
          id: "consent",
          type: "select",
          options: [{ label: "Allow and test", value: "allow" }],
        },
      })
      .mockResolvedValue({
        sessionId: "stop",
        done: false,
        step: { id: "off", type: "confirm", message: "Turn off Studio?" },
      });
    const next = vi
      .fn()
      .mockResolvedValueOnce(
        state === "cancelled"
          ? { done: false, step: { type: "confirm", id: "receipt", message: "Continue setup?" } }
          : { done: true, desktopOutcome: "saved" },
      )
      .mockResolvedValue(
        state === "failed"
          ? { done: true, status: "error" }
          : state === "interrupted"
            ? { done: true, status: "error", desktopOutcome: "unknown" }
            : { done: true, desktopOutcome: "unknown" },
      );
    const request = vi.fn(async (method: string, params?: unknown) => {
      switch (method) {
        case "computer.status":
          return readStatus();
        case "wizard.start":
          return start(params);
        case "wizard.next":
          return next(params);
        case "wizard.cancel":
          return { desktopOutcome: "saved" };
        default:
          return deviceSystemInfo;
      }
    });
    const current = source(createTestGatewayClient(request));
    publish(current, { hello: desktopHello("operator.admin") });
    const { page } = await mount(current.gateway);
    const button = (label: string) => findButton(page, label);
    const revoke = "Turn off Gateway desktop control";
    await waitForPage(() => expect(button("Enable")).toBeDefined());
    button("Enable")!.click();
    await vi.dynamicImportSettled();
    await waitForPage(() => expect(button("Allow and test")).toBeDefined());
    button("Allow and test")!.click();
    if (state === "cancelled") {
      await waitForPage(() => expect(page.textContent).toContain("Continue setup?"));
      button("Cancel")!.click();
    }
    await waitForPage(() => expect(readStatus).toHaveBeenCalledTimes(2));
    expect(next).toHaveBeenCalledWith({
      sessionId: "setup",
      answer: { stepId: "consent", value: "allow" },
    });
    if (state === "off") {
      await waitForPage(() => expect(button("Enable")).toBeDefined());
      expect(page.textContent).not.toContain("Access saved.");
      expect(button(revoke)).toBeUndefined();
      return;
    }
    await waitForPage(() => expect(page.textContent).toContain("Access saved."));
    expect(button("Continue")).toBeDefined();
    expect(button(revoke)?.disabled).toBe(false);
    expect(page.textContent).not.toContain("Not set up");
    const off = button(revoke)!;
    if (state === "untested" || state === "refused") {
      await waitForPage(() =>
        expect(page.textContent).toContain(
          state === "untested" ? "No test result available" : "Failed",
        ),
      );
      expect(page.textContent).not.toContain("Ask an agent");
      expect(page.textContent).not.toContain("restart the Gateway");
    }
    if (state === "pending-windows") {
      await waitForPage(() => expect(page.textContent).toContain("Approval not verified"));
      expect(page.textContent).toContain("may still be active");
      expect(page.textContent).toContain("restart the Gateway");
      expect(page.textContent).not.toContain("Ask an agent");
      expect(button("Refresh Computer Control")?.disabled).toBe(false);
    }
    if (state === "pending-replacement") {
      await waitForPage(() => expect(page.textContent).toContain("Passed"));
      expect(page.textContent).toContain("restart the Gateway");
      expect(page.textContent).not.toContain("Ask an agent");
      expect(page.textContent).not.toContain("On · Availability unknown");
    }
    if (["idle", "unavailable", "missing"].includes(state)) {
      await waitForPage(() => expect(page.textContent).toContain("Passed"));
      expect(page.textContent).not.toContain("restart the Gateway");
      expect(page.textContent).not.toContain("On · Available");
      if (state === "idle") {
        expect(page.textContent).toContain("when an agent connects");
        expect(page.textContent).toContain("Ask an agent with vision");
      } else {
        expect(page.textContent).not.toContain("Ask an agent with vision");
        expect(page.textContent).toContain(state === "missing" ? "needs approval" : "Unavailable");
      }
    }
    if (state === "remote-off") {
      await waitForPage(() => expect(page.textContent).toContain("Passed"));
      expect(page.textContent).toContain("restart the Gateway");
      expect(button("Cancel")).toBeUndefined();
      const refresh = button("Refresh Computer Control")!;
      refresh.click();
      await waitForPage(() => expect(refresh.getAttribute("aria-busy")).toBe("true"));
      expect(refresh.disabled).toBe(true);
      expect(page.textContent).toContain("Passed");
      expect(page.textContent).toContain("Waiting for the Gateway…");
      pending.resolve({ desktop: { ...desktopStatus.desktop, selection: "off" } });
      await waitForPage(() =>
        expect(page.textContent).toContain("Gateway desktop control is off."),
      );
      expect(page.textContent).not.toContain("Access saved.");
      expect(button(revoke)).toBeUndefined();
      off.click();
      expect(start).toHaveBeenCalledOnce();
      expect(next).toHaveBeenCalledOnce();
      return;
    }
    if (state === "revoked" || state === "replacement") {
      publish(
        current,
        state === "revoked"
          ? { hello: desktopHello("operator.read") }
          : { sessionKey: "replacement" },
      );
      await waitForPage(() => expect(button(revoke)).toBeUndefined());
      off.click();
      expect(start).toHaveBeenCalledTimes(1);
      return;
    }
    off.click();
    await waitForPage(() => expect(page.textContent).toContain("Turn off Studio?"));
    expect(start).toHaveBeenLastCalledWith({ flow: "desktop", desktopAction: "off" });
    button("Yes")!.click();
    await waitForPage(() =>
      expect(page.textContent).toContain(
        state === "failed"
          ? "Couldn’t turn off Gateway desktop control"
          : "The result is uncertain",
      ),
    );
    if (state === "interrupted") {
      expect(page.textContent).not.toContain("The desktop check failed");
    }
    pending.resolve({ desktop: { ...desktopStatus.desktop, selection: "off" } });
    await waitForPage(() => expect(button("Refresh Computer Control")).toBeDefined());
    expect(button(revoke)?.disabled).toBe(false);
    expect(page.textContent).not.toContain("Gateway desktop control is off.");
    button("Refresh Computer Control")!.click();
    await waitForPage(() => expect(readStatus).toHaveBeenCalledTimes(4));
    expect(start).toHaveBeenCalledTimes(2);
  },
);

it.each(["off", "on"])(
  "resolves an interrupted Off only on definitive explicit refresh: %s",
  async (selection) => {
    const on = {
      desktop: {
        ...desktopStatus.desktop,
        selection: "on",
        target: "interactive",
        approval: "valid",
        availability: "available",
        actions: ["test", "off"],
      },
    };
    const off = { desktop: { ...desktopStatus.desktop, selection: "off" } };
    const status = vi
      .fn()
      .mockResolvedValueOnce(on)
      .mockResolvedValueOnce(selection === "off" ? on : {})
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({ desktop: { ...off.desktop, approval: "unknown", actions: [] } })
      .mockResolvedValueOnce({
        desktop: { ...on.desktop, approval: "missing", actions: ["setup", "off"] },
      })
      .mockResolvedValueOnce(selection === "off" ? off : on);
    const current = source(
      createTestGatewayClient(async (method: string) => {
        if (method === "computer.status") {
          return status();
        }
        if (method === "wizard.start") {
          return {
            sessionId: "stop",
            done: false,
            step: { id: "off", type: "confirm", message: "Disable Studio?" },
          };
        }
        if (method === "wizard.next") {
          return { done: true, status: "error", desktopOutcome: "unknown" };
        }
        return deviceSystemInfo;
      }),
    );
    publish(current, { hello: desktopHello("operator.admin") });
    const { page } = await mount(current.gateway);
    const click = async (label: string) => {
      await waitForPage(() => expect(findButton(page, label)?.disabled).toBe(false));
      findButton(page, label)!.click();
    };
    await click("Turn off");
    await click("Yes");
    const warning = "The result is uncertain";
    await waitForPage(() => expect(page.textContent).toContain(warning));
    for (const expected of [
      "Couldn’t read Computer Control status",
      "Couldn’t check the previous local approval",
      "This computer needs approval.",
    ]) {
      await click("Refresh Computer Control");
      await waitForPage(() => expect(page.textContent).toContain(expected));
      expect(page.textContent).toContain(warning);
    }
    await click("Refresh Computer Control");
    await waitForPage(() =>
      expect(page.textContent).toContain(
        selection === "off" ? "Gateway desktop control is off." : "On · Available",
      ),
    );
    expect(page.textContent).not.toContain(warning);
    expect(status).toHaveBeenCalledTimes(6);
  },
);

it.each([
  ["interactive", "terminal"],
  ["manual", "terminal"],
  ["managed", "terminal"],
  ["interactive", "rejected"],
  ["managed", "rejected"],
])(
  "retries failed Turn off without reporting a failed desktop test: %s %s",
  async (target, failure) => {
    const cleanup = target !== "interactive";
    const on = {
      desktop: {
        ...desktopStatus.desktop,
        selection: "on",
        target: "interactive",
        approval: "valid",
        availability: "available",
        actions: ["test", "off"],
      },
    };
    const initial = cleanup
      ? { desktop: { ...desktopStatus.desktop, target, actions: ["off"] } }
      : on;
    const settled = cleanup
      ? { desktop: { ...initial.desktop, actions: [] } }
      : { desktop: { ...desktopStatus.desktop, selection: "off" } };
    const status = vi
      .fn()
      .mockResolvedValueOnce(initial)
      .mockResolvedValueOnce(initial)
      .mockResolvedValueOnce(initial)
      .mockResolvedValueOnce(settled)
      .mockResolvedValue(on);
    const next = vi
      .fn()
      .mockImplementationOnce(async () => {
        if (failure === "rejected") {
          throw new Error("Request failed");
        }
        return { done: true, status: "error", desktopOutcome: "unchanged" };
      })
      .mockResolvedValueOnce({
        done: true,
        status: "done",
        desktopOutcome: cleanup ? "cleared" : "off",
      });
    const current = source(
      createTestGatewayClient(async (method: string) => {
        if (method === "computer.status") {
          return status();
        }
        if (method === "wizard.start") {
          return {
            sessionId: "stop",
            done: false,
            step: { id: "off", type: "confirm", message: "Confirm?" },
          };
        }
        if (method === "wizard.next") {
          return next();
        }
        if (method === "wizard.cancel") {
          return { desktopOutcome: "unchanged" };
        }
        return deviceSystemInfo;
      }),
    );
    publish(current, { hello: desktopHello("operator.admin") });
    const { page } = await mount(current.gateway);
    const click = async (label: string) => {
      await waitForPage(() => expect(findButton(page, label)?.disabled).toBe(false));
      findButton(page, label)!.click();
    };
    const revoke =
      target === "manual"
        ? "Revoke local desktop access"
        : cleanup
          ? "Finish clearing approval"
          : "Turn off";
    const fail = cleanup
      ? "Couldn’t clear local desktop approval"
      : "Couldn’t turn off Gateway desktop control";
    await click(revoke);
    await vi.dynamicImportSettled();
    await click("Yes");
    await waitForPage(() => expect(page.textContent).toContain(fail));
    expect(page.textContent).not.toContain("The desktop check failed");
    expect(page.textContent).not.toContain("Gateway desktop control is off.");
    await click("Refresh Computer Control");
    await click(revoke);
    await click("Yes");
    const success = cleanup ? "Local desktop approval cleared." : "Gateway desktop control is off.";
    await waitForPage(() => expect(page.textContent).toContain(success));
    expect(page.textContent).not.toContain(fail);
    if (cleanup) {
      expect(page.textContent).not.toContain("Gateway desktop control is off.");
      expect(page.textContent).toContain(
        target === "manual" ? "external driver" : "managed separately",
      );
    }
    await click("Refresh Computer Control");
    await waitForPage(() => expect(findButton(page, "Test again")).toBeDefined());
    expect(page.textContent).toContain("On · Available");
    expect(page.textContent).not.toContain(success);
    expect(next).toHaveBeenCalledTimes(2);
    if (cleanup) {
      status.mockResolvedValueOnce(initial);
      await click("Refresh Computer Control");
      await waitForPage(() => expect(findButton(page, revoke)).toBeDefined());
      expect(findButton(page, "Turn off")).toBeUndefined();
      await click("Refresh Computer Control");
      await waitForPage(() => expect(findButton(page, "Turn off")).toBeDefined());
      expect(findButton(page, revoke)).toBeUndefined();
    }
  },
);

it("keeps a cleared receipt distinct from an unavailable status and a failed standalone read", async () => {
  const status = vi
    .fn()
    .mockResolvedValueOnce({
      desktop: { ...desktopStatus.desktop, target: "manual", actions: ["off"] },
    })
    .mockRejectedValueOnce(new Error("UNAVAILABLE"))
    .mockResolvedValueOnce(desktopStatus)
    .mockRejectedValue(new Error("offline"));
  const current = source(
    createTestGatewayClient(async (method: string) => {
      if (method === "computer.status") {
        return status();
      }
      if (method === "wizard.start") {
        return { sessionId: "cleanup", done: true, desktopOutcome: "cleared" };
      }
      return deviceSystemInfo;
    }),
  );
  publish(current, { hello: desktopHello("operator.admin") });
  const { page } = await mount(current.gateway);
  const click = async (label: string) => {
    await waitForPage(() => expect(findButton(page, label)?.disabled).toBe(false));
    findButton(page, label)!.click();
  };
  await click("Revoke local desktop access");
  await waitForPage(() => expect(page.textContent).toContain("Local desktop approval cleared."));
  expect(page.textContent).not.toContain("Check the Gateway connection");
  expect(page.textContent).toContain("Refresh Computer Control to check the current status.");
  expect(page.textContent).not.toContain("Gateway desktop control is off.");
  await click("Refresh Computer Control");
  await waitForPage(() => expect(findButton(page, "Enable")).toBeDefined());
  await click("Refresh Computer Control");
  await waitForPage(() => expect(page.textContent).toContain("Check the Gateway connection"));
  expect(findButton(page, "Refresh Computer Control")?.disabled).toBe(false);
  expect(status).toHaveBeenCalledTimes(4);
});

const offStates = [
  "manual",
  "managed",
  "failed",
  "pending",
  "stale",
  "applied",
  "incomplete",
  "unknown",
  "stale-on",
  "failed-on",
];
it.each(offStates)(
  "checks effective access and subsequent refresh after an Off receipt: %s",
  async (state) => {
    const manual = {
      desktop: {
        ...desktopStatus.desktop,
        target: "manual",
        availability: "available",
        actions: ["off"],
      },
    };
    const applied = { desktop: { ...desktopStatus.desktop, selection: "off" } };
    const pending = deferred<typeof applied>();
    const readStatus = vi.fn().mockResolvedValueOnce(manual).mockResolvedValue(applied);
    if (state === "failed") {
      readStatus.mockRejectedValueOnce(new Error("offline"));
    }
    if (state === "pending") {
      readStatus.mockReturnValueOnce(pending.promise);
    }
    const enabled = {
      desktop: {
        ...desktopStatus.desktop,
        platform: "darwin",
        target: "interactive",
        selection: "on",
        approval: "valid",
        availability: "available",
        actions: ["test", "repair", "off"],
      },
    };
    if (state === "stale-on") {
      readStatus.mockResolvedValueOnce(enabled).mockResolvedValueOnce(enabled);
    }
    if (state === "failed-on") {
      readStatus.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(enabled);
    }
    if (state === "stale") {
      readStatus.mockResolvedValueOnce(manual);
    }
    if (state === "manual" || state === "managed") {
      readStatus.mockResolvedValueOnce({
        desktop: { ...applied.desktop, target: state, availability: "available" },
      });
    }
    if (state === "unknown") {
      readStatus.mockResolvedValueOnce({
        desktop: { ...applied.desktop, approval: "unknown", actions: [] },
      });
    }
    if (state === "incomplete") {
      readStatus.mockResolvedValueOnce({ desktop: { ...applied.desktop, actions: ["off"] } });
    }
    const current = source(
      createTestGatewayClient(async (method: string) => {
        if (method === "computer.status") {
          return readStatus();
        }
        if (method === "wizard.start") {
          return {
            sessionId: "stop",
            done: false,
            step: { id: "off", type: "confirm", message: "Disable Studio?" },
          };
        }
        if (method === "wizard.next") {
          return { done: true, desktopOutcome: "off" };
        }
        return deviceSystemInfo;
      }),
    );
    publish(current, { hello: desktopHello("operator.admin") });
    const { page } = await mount(current.gateway);
    await waitForPage(() => expect(findButton(page, "Revoke local desktop access")).toBeDefined());
    expect(page.textContent).toContain("does not stop an external driver");
    expect(page.textContent).not.toContain("Not set up");
    findButton(page, "Revoke local desktop access")!.click();
    await waitForPage(() => expect(findButton(page, "Yes")).toBeDefined());
    findButton(page, "Yes")!.click();
    const success = "Gateway desktop control is off.";
    if (state !== "applied") {
      const guidance =
        state === "manual"
          ? "Restart the Gateway"
          : state === "managed"
            ? "managed separately"
            : state === "incomplete"
              ? "Finish clearing approval"
              : state === "unknown"
                ? "Couldn’t check the previous local approval"
                : "Couldn’t confirm";
      await waitForPage(() => expect(page.textContent).toContain(guidance));
      expect(page.textContent).not.toContain(success);
      expect(page.textContent).not.toContain("Off · Available");
      if (state === "failed" || state === "failed-on") {
        await waitForPage(() => expect(readStatus).toHaveBeenCalledTimes(2));
        expect(page.textContent).toContain("Refresh to check access");
        expect(page.textContent).not.toContain("Check the Gateway connection");
      }
      if (state === "stale-on") {
        expect(findButton(page, "Test again")).toBeUndefined();
        expect(page.textContent).not.toContain("On · Available");
      }
      if (state === "pending") {
        pending.resolve(applied);
      } else {
        findButton(page, "Refresh Computer Control")!.click();
      }
    }
    const reenabled = state === "stale-on" || state === "failed-on";
    if (!reenabled) {
      await waitForPage(() => expect(page.textContent).toContain(success));
    }
    if (state === "applied") {
      readStatus.mockResolvedValueOnce(enabled);
      findButton(page, "Refresh Computer Control")!.click();
    }
    if (state === "applied" || reenabled) {
      expect(page.textContent).not.toContain("The desktop check failed");
      await waitForPage(() => expect(findButton(page, "Test again")).toBeDefined());
      expect(findButton(page, "Repair")).toBeDefined();
      expect(page.textContent).toContain("On · Available");
      expect(page.textContent).not.toContain(success);
    }
  },
);

it("retires Computer Control consent when admin access is revoked on the same connection", async () => {
  const request = vi.fn(async (method: string) => {
    if (method === "computer.status") {
      return desktopStatus;
    }
    if (method === "wizard.start") {
      return {
        sessionId: "desktop-check",
        done: false,
        step: { type: "confirm", id: "consent", message: "Allow control of Studio?" },
      };
    }
    return deviceSystemInfo;
  });
  const current = source(createTestGatewayClient(request));
  publish(current, { hello: desktopHello("operator.admin") });
  const { page } = await mount(current.gateway);
  await waitForPage(() => expect(findButton(page, "Enable")).toBeDefined());
  expect(page.textContent).toContain("Agents with the computer tool");
  expect(page.textContent).not.toContain("No compatible interactive desktop");
  findButton(page, "Enable")!.click();
  await waitForPage(() => expect(page.textContent).toContain("Allow control of Studio?"));
  publish(current, { hello: desktopHello("operator.read") });
  await waitForPage(() => expect(page.textContent).toContain("Read only."));
  expect(findButton(page, "Enable")).toBeUndefined();
  expect(request).toHaveBeenCalledWith("wizard.cancel", { sessionId: "desktop-check" });
  expect(request.mock.calls.filter(([method]) => method === "computer.status")).toHaveLength(2);
  expect(request.mock.calls.some(([method]) => method === "wizard.next")).toBe(false);
});

function pageState(page: HTMLElement) {
  const host = page.querySelector("#settings-connection-host");
  const metric = (label: string) =>
    [...page.querySelectorAll(".connection-ping__stats dt")]
      .find((term) => term.textContent?.trim() === label)
      ?.nextElementSibling?.textContent?.replace(/\s+/g, " ")
      .trim();
  return {
    hostName: text(page, ".config-host__name")?.trim() ?? null,
    busy: host?.getAttribute("aria-busy"),
    placeholders: host?.querySelectorAll('.skeleton[aria-hidden="true"]').length,
    activity: text(page, ".connection-activity"),
    activityFailed: text(page, ".connection-activity")?.includes("Couldn’t refresh activity."),
    cpuDegraded: page.querySelector(".gateway-vital--cpu")?.hasAttribute("data-degraded"),
    hostSkeleton: page.querySelector(".config-host__name .skeleton"),
    hostElement: page.querySelector(".config-host__name"),
    ping: text(page, ".connection-ping"),
    pingNotice: text(page, ".connection-ping__error"),
    average: metric("Avg ping"),
    p50: metric("p50"),
    p95: metric("p95"),
    p99: metric("p99"),
    secret: input(page, "Gateway secret").value,
    secretType: input(page, "Gateway secret").type,
    session: input(page, "Default session").value,
  };
}

async function setup(
  request = vi.fn().mockResolvedValue(deviceSystemInfo),
  ping?: Parameters<typeof source>[1],
) {
  const client = makeClient(request);
  const current = source(client, ping);
  return { ...(await mount(current.gateway, { request })), ...current, request };
}

async function display(snapshot: Partial<ApplicationGatewaySnapshot> = {}) {
  const current = source();
  publish(current, snapshot);
  return { ...(await mount(current.gateway)), ...current };
}

function authHello(authMode: "token" | "password" | "trusted-proxy"): GatewayHelloOk {
  return { ...gatewayHelloForMethods(["system.info", "last-heartbeat"]), snapshot: { authMode } };
}

function control(page: HTMLElement, selector: string) {
  const element = page.querySelector<HTMLInputElement | HTMLButtonElement>(selector);
  if (!element) {
    throw new Error(`Missing Connection control: ${selector}`);
  }
  return element;
}

afterEach(async () => {
  cleanupSolid();
  document.body.replaceChildren();
  await Promise.resolve();
  flush();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
  delete document.documentElement.dataset.openclawRemoteIngress;
});

it.each([
  { phase: "stopped", stale: false },
  { phase: "reconnecting", stale: false },
  { phase: "connected", stale: false },
  { phase: "offline", stale: true },
] as const)(
  "requires a current confirmation while $phase (stale=$stale)",
  async ({ phase, stale }) => {
    const { gateway } = createApplicationGateway({
      phase,
      sessionKey: "main",
    } as ApplicationGatewaySnapshot);
    let stored = true;
    gateway.hasStoredDeviceToken = () => stored;
    gateway.forgetDeviceToken = vi.fn(() => {
      stored = false;
      return true;
    });
    const { page } = await mount(gateway);
    const forget = () => findButton(page, "Forget this browser");
    const confirm = () =>
      document.querySelector<HTMLButtonElement>("openclaw-modal-actions button.danger");
    const openConfirmation = async () => {
      forget()?.click();
      await waitForPage(() => expect(confirm()).not.toBeNull());
    };
    expect(forget()).toBeDefined();
    await openConfirmation();
    document
      .querySelector<HTMLButtonElement>("openclaw-modal-actions button:not(.danger)")
      ?.click();
    await waitForPage(() => expect(document.querySelector("openclaw-modal-actions")).toBeNull());
    expect(gateway.forgetDeviceToken).not.toHaveBeenCalled();
    await openConfirmation();
    expect(document.querySelector(".oc-dialog__description")?.textContent).toContain(
      "gateway.example.test",
    );
    if (stale) {
      gateway.connection.gatewayUrl = "wss://other.example.test";
    }
    confirm()?.click();
    if (stale) {
      await waitForPage(() => expect(document.querySelector("openclaw-modal-actions")).toBeNull());
      expect(gateway.forgetDeviceToken).not.toHaveBeenCalled();
      return;
    }
    await waitForPage(() => expect(gateway.forgetDeviceToken).toHaveBeenCalledOnce());
    await waitForPage(() => expect(forget()).toBeUndefined());
  },
);

it("shares lazy-route polling with the tray and stops while hidden or disposed", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query === "(prefers-reduced-motion: reduce)",
  }));
  stubResizeObserver();
  const setVisibility = mockVisibility();
  const request = vi.fn().mockResolvedValue(gatewaySystemInfo);
  const current = source(makeClient(request));
  Object.assign(current.gateway, {
    eventLog: [],
    subscribeEventLog: () => () => undefined,
  });
  const { provider, unmount } = await mount(current.gateway, { attached: false });
  const statusReads = () => request.mock.calls.filter(([method]) => method === "system.info");
  expect(provider.isConnected).toBe(false);
  expect(request.mock.calls.map(([method]) => method)).toEqual(["system.info"]);
  document.body.append(provider);
  flush();
  expect(statusReads()).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(5_000);
  const overlay = document.createElement("openclaw-debug-overlay") as DebugOverlayElement & {
    readonly updateComplete: Promise<boolean>;
  };
  provider.append(overlay);
  overlay.open("minimized");
  await settleLitElement(overlay);
  await vi.advanceTimersByTimeAsync(0);
  expect(statusReads()).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(55_000);
  expect(statusReads()).toHaveLength(7);
  setVisibility("hidden");
  await vi.advanceTimersByTimeAsync(60_000);
  expect(statusReads()).toHaveLength(7);
  setVisibility("visible");
  globalThis.dispatchEvent(new Event("focus"));
  await vi.advanceTimersByTimeAsync(0);
  expect(statusReads()).toHaveLength(8);
  unmount();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(statusReads()).toHaveLength(8);
});

it("shows average and nearest-rank percentiles for the last 100 successful round trips", async () => {
  vi.useFakeTimers();
  mockVisibility();
  const elapse = mockClock();
  const durations = [9_999, ...Array.from({ length: 100 }, (_, index) => 100 - index)];
  const pingRequest = vi.fn().mockImplementation(async () => {
    elapse(durations.shift()!);
    return null;
  });
  const { check } = await setup(undefined, pingRequest);
  await check({ average: "9999.0 ms" });
  await vi.advanceTimersByTimeAsync(1_000_000);
  await check({
    average: "50.5 ms",
    p50: "50.0 ms",
    p95: "95.0 ms",
    p99: "99.0 ms",
  });
});

it("keeps one ping in flight, excludes failures and hidden responses, and cancels on exit", async () => {
  vi.useFakeTimers();
  const setVisibility = mockVisibility();
  const elapse = mockClock();
  const responses = Array.from({ length: 5 }, () => deferred<null>());
  let nextResponse = 0;
  const pingRequest = vi.fn().mockImplementation(() => responses[nextResponse++]!.promise);
  const { page, check, unmount } = await setup(undefined, pingRequest);
  expect(text(page, ".connection-ping__stats dd")).toBe("—");
  elapse(20);
  responses[0]!.resolve(null);
  await check({ average: "20.0 ms" });
  await vi.advanceTimersByTimeAsync(20_000);
  expect(pingRequest).toHaveBeenCalledTimes(2);
  expect(pingRequest.mock.calls[1]?.[2]).toEqual({
    timeoutMs: 10_000,
    signal: expect.any(AbortSignal),
  });
  responses[1]!.reject(new Error("Gateway request timed out"));
  const failureNotice = "The last Gateway ping failed. OpenClaw will try again.";
  await check({ pingNotice: failureNotice, average: "20.0 ms" });
  await vi.advanceTimersByTimeAsync(10_000);
  expect(pingRequest).toHaveBeenCalledTimes(3);
  setVisibility("hidden");
  expect(pingRequest.mock.calls[2]?.[2].signal.aborted).toBe(true);
  elapse(9_980);
  responses[2]!.resolve(null);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(pingRequest).toHaveBeenCalledTimes(3);
  await check({ average: "20.0 ms", pingNotice: failureNotice });
  setVisibility("visible");
  elapse(40);
  responses[3]!.resolve(null);
  await check({ average: "30.0 ms", pingNotice: "" });
  await vi.advanceTimersByTimeAsync(10_000);
  unmount();
  expect(pingRequest.mock.calls[4]?.[2].signal.aborted).toBe(true);
  responses[4]!.resolve(null);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(pingRequest).toHaveBeenCalledTimes(5);
});

it.each(["reconnect", "source", "client", "source error", "source queued"] as const)(
  "retires diagnostics and reconciles drafts after a %s change",
  async (change) => {
    vi.useFakeTimers();
    mockVisibility();
    const elapse = mockClock();
    const stale = deferred<null>();
    const fresh = deferred<null>();
    const staleStatus = deferred<SystemInfoResult>();
    const freshStatus = deferred<SystemInfoResult>();
    const systemInfoRequest = vi
      .fn()
      .mockResolvedValueOnce(gatewaySystemInfo)
      .mockReturnValueOnce(staleStatus.promise)
      .mockReturnValueOnce(freshStatus.promise);
    const pingRequest = vi
      .fn()
      .mockImplementationOnce(async () => {
        elapse(20);
        return null;
      })
      .mockReturnValueOnce(stale.promise)
      .mockReturnValueOnce(fresh.promise);
    const client = makeClient(systemInfoRequest);
    const first = source(client, pingRequest);
    const credentials = { token: "replacement-token", password: "replacement-password" };
    Object.assign(first.gateway.connection, credentials);
    const { page, check, context, setContext } = await mount(first.gateway);
    editInput(page, "Gateway secret", "draft-secret");
    editInput(page, "Default session", "draft-session");
    control(page, 'button[aria-label="Toggle secret visibility"]').click();
    await check({ average: "20.0 ms", activity: contains("432 MB"), secretType: "text" });
    await vi.advanceTimersByTimeAsync(10_000);
    if (change === "reconnect") {
      publish(first, { phase: "reconnecting" });
      await check({ ping: undefined, secretType: "password", hostName: null });
      publish(first, {
        phase: "connected",
        sessionKey: "remote-session",
        hello: gatewayHelloForMethods(["system.info", "last-heartbeat"]),
      });
      await check({ secret: "draft-secret", session: "draft-session" });
    } else if (change.startsWith("source")) {
      if (change === "source queued") {
        staleStatus.resolve({ ...gatewaySystemInfo, machineName: "Stale" });
      }
      const second = source(client, pingRequest);
      Object.assign(second.gateway.connection, credentials);
      setContext({ ...context, gateway: second.gateway });
      await check({ secret: "replacement-token", session: "main", secretType: "password" });
    } else {
      publish(first, {
        client: source(makeClient(systemInfoRequest), pingRequest).gateway.snapshot.client,
      });
    }
    await waitForPage(() => {
      expect(pingRequest.mock.calls[1]?.[2].signal.aborted).toBe(true);
      expect(systemInfoRequest.mock.calls[1]?.[2].signal.aborted).toBe(true);
    });
    elapse(500);
    stale.resolve(null);
    if (change === "source error") {
      staleStatus.reject(
        new GatewayRequestError({
          code: "INVALID_REQUEST",
          message: "unknown method: system.info",
        }),
      );
    } else {
      staleStatus.resolve({ ...gatewaySystemInfo, machineName: "Stale" });
    }
    await check({
      average: "—",
      activity: excludes("432 MB"),
    });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(systemInfoRequest).toHaveBeenCalledTimes(3);
    if (change.startsWith("source")) {
      await check({ hostSkeleton: expect.any(HTMLElement), hostName: excludes("Stale") });
    }
    elapse(10);
    fresh.resolve(null);
    freshStatus.resolve({
      ...deviceSystemInfo,
      machineName: "Current",
      eventLoop: { ...gatewayActivity.eventLoop, cpuCoreRatio: 0.7, delayP99Ms: 5 },
    });
    await check({
      average: "510.0 ms",
      activity: contains("70%"),
      hostName: "Current",
    });
  },
);

it("shares one host and activity poll independently of ping and reports failed refreshes", async () => {
  vi.useFakeTimers();
  const setVisibility = mockVisibility();
  const initial = deferred<SystemInfoResult>();
  const next = deferred<SystemInfoResult>();
  const recovery = deferred<SystemInfoResult>();
  const systemInfoRequest = vi
    .fn()
    .mockReturnValueOnce(initial.promise)
    .mockReturnValueOnce(next.promise)
    .mockRejectedValueOnce(new Error("unavailable"))
    .mockReturnValueOnce(recovery.promise)
    .mockResolvedValue(gatewaySystemInfo);
  const { page, state, check, tick, unmount } = await setup(systemInfoRequest);
  expect(state().placeholders).toBeGreaterThan(0);
  expect(state().busy).toBe("true");
  initial.resolve(gatewaySystemInfo);
  await check({ placeholders: 0, busy: "false", hostName: "Gateway" });
  const hostElement = state().hostElement;
  const sessionInput = input(page, "Default session");
  const url = input(page, "Gateway URL");
  const secret = input(page, "Gateway secret");
  editInput(page, "Default session", "kept-session");
  sessionInput.focus();
  expect(state().activity).toContain("432 MB");
  expect(state().activity).toContain("42%");
  await vi.advanceTimersByTimeAsync(10_000);
  await check({ placeholders: 0, busy: "true", hostName: "Gateway" });
  expect(state().hostElement).toBe(hostElement);
  expect(input(page, "Default session")).toBe(sessionInput);
  expect(sessionInput.value).toBe("kept-session");
  expect(document.activeElement).toBe(sessionInput);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(systemInfoRequest).toHaveBeenCalledTimes(2);
  next.resolve({
    ...gatewaySystemInfo,
    machineName: "Fresh host",
    eventLoop: {
      ...gatewayActivity.eventLoop,
      cpuCoreRatio: 0.6,
      delayP99Ms: 50,
      reasons: ["cpu"],
    },
  });
  await check({
    activity: contains("60%"),
    hostName: contains("Fresh host"),
    cpuDegraded: true,
  });
  await tick(10_000, {
    activityFailed: true,
    placeholders: 0,
    busy: "false",
    hostName: "Fresh host",
    activity: contains("60%"),
  });
  expect(text(page, ".connection-activity__note")).toBe(
    "Couldn’t refresh activity. OpenClaw will try again.",
  );
  await tick(10_000, { activityFailed: true, busy: "true" });
  url.focus();
  url.setSelectionRange(4, 7);
  recovery.resolve(gatewaySystemInfo);
  await check({ activityFailed: false, busy: "false" });
  expect(state().hostElement).toBe(hostElement);
  expect(sessionInput.value).toBe("kept-session");
  expect(input(page, "Gateway URL")).toBe(url);
  expect(input(page, "Gateway secret")).toBe(secret);
  expect(document.activeElement).toBe(url);
  expect([url.selectionStart, url.selectionEnd]).toEqual([4, 7]);
  const hidden = deferred<SystemInfoResult>();
  systemInfoRequest.mockReturnValueOnce(hidden.promise);
  await vi.advanceTimersByTimeAsync(10_000);
  setVisibility("hidden");
  expect(systemInfoRequest.mock.calls[4]?.[2].signal.aborted).toBe(true);
  hidden.resolve({ ...gatewaySystemInfo, machineName: "Hidden stale host" });
  await tick(10_000, { calls: 5, hostName: excludes("Hidden stale host") });
  setVisibility("visible");
  await check({ calls: 6 });
  unmount();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(systemInfoRequest).toHaveBeenCalledTimes(6);
});

function editInput(page: HTMLElement, label: string, value: string) {
  const field = input(page, label);
  field.value = value;
  field.dispatchEvent(new Event("input", { bubbles: true }));
}

it.each([
  ["saved-token", "saved-password", "secret"],
  ["", "injected-password", "secret"],
  ["old-token", "old-password", "url"],
])(
  "replaces credentials without retaining a hidden secret: %s / %s",
  async (token, password, change) => {
    const displayed = token || password;
    const current = source();
    const authMode = token ? "token" : "password";
    publish(current, { hello: authHello(authMode) });
    Object.assign(current.gateway.connection, {
      gatewayUrl: "wss://gateway.example/openclaw",
      token,
      password,
    });
    const connect = vi.spyOn(current.gateway, "connect");
    const { page } = await mount(current.gateway);
    const secret = () => input(page, "Gateway secret");
    expect(page.querySelectorAll(".settings-secret input")).toHaveLength(1);
    expect(secret()).toMatchObject({
      value: displayed,
      type: "password",
      placeholder: "Paste the token or type the password",
    });
    expect(page.textContent).toContain(`Enter the Gateway ${authMode}.`);
    expect(page.querySelector('[role="radiogroup"]')).toBeNull();
    control(page, ".connection-actions button").click();
    expect(connect).toHaveBeenLastCalledWith();
    const changedUrl = change === "url";
    const gatewayUrl = "wss://gateway.example/openclaw";
    const otherUrl = "wss://other-gateway.example/openclaw";
    editInput(page, changedUrl ? "Gateway URL" : "Gateway secret", changedUrl ? otherUrl : "");
    await waitForPage(() => expect(secret().value).toBe(""));
    if (!changedUrl) {
      editInput(page, "Gateway secret", "edited-secret");
      flush();
    }
    control(page, "button.btn.primary").click();
    expect(connect).toHaveBeenLastCalledWith(
      expect.objectContaining({
        gatewayUrl: changedUrl ? otherUrl : gatewayUrl,
        token: changedUrl ? "" : "edited-secret",
        password: "",
      }),
    );
  },
);

it("swaps the connection action slot in place while the draft differs", async () => {
  const { page } = await setup();
  const labels = () =>
    [...page.querySelectorAll(".connection-actions button")].map((button) =>
      button.textContent?.trim(),
    );
  expect(labels()).toEqual(["Reconnect"]);
  expect(page.textContent).not.toContain("Reconnect to the current Gateway to try again.");
  expect(page.querySelector(".connection-actions .btn.primary")).toBeNull();
  editInput(page, "Gateway secret", "draft-token");
  await waitForPage(() => expect(labels()).toEqual(["Discard changes", "Apply and reconnect"]));
  editInput(page, "Gateway secret", "");
  await waitForPage(() => expect(labels()).toEqual(["Reconnect"]));
  editInput(page, "Gateway secret", "draft-token");
  flush();
  control(page, ".connection-actions button").click();
  await waitForPage(() => {
    expect(input(page, "Gateway secret").value).toBe("");
    expect(labels()).toEqual(["Reconnect"]);
  });
});

it("saves and discards session edits independently of the pending connection", async () => {
  const current = source();
  const connect = vi.spyOn(current.gateway, "connect");
  current.gateway.setSessionKey = vi.fn((sessionKey) => {
    publish(current, { sessionKey: sessionKey.trim() });
  });
  const { page, check } = await mount(current.gateway);
  const sessionSection = input(page, "Default session").closest(".settings-section")!;
  const button = (name: string) => findButton(sessionSection, name)!;
  editInput(page, "Gateway secret", "pending-token");
  editInput(page, "Default session", "main-other");
  flush();
  editInput(page, "Default session", "main");
  await waitForPage(() => {
    expect(findButton(sessionSection, "Save")).toBeUndefined();
    expect(findButton(sessionSection, "Discard changes")).toBeUndefined();
  });
  editInput(page, "Default session", "  saved-session  ");
  flush();
  button("Save").click();
  await check({ session: "saved-session", secret: "pending-token" });
  expect(current.gateway.snapshot.sessionKey).toBe("saved-session");
  expect(page.textContent).toContain("Saved");
  expect(connect).not.toHaveBeenCalled();
  editInput(page, "Default session", " ");
  await waitForPage(() => expect(button("Save").disabled).toBe(true));
  button("Discard changes").click();
  await check({ session: "saved-session" });
});

it("stops polling after a missing-read-scope error", async () => {
  vi.useFakeTimers();
  const request = vi
    .fn()
    .mockResolvedValueOnce(deviceSystemInfo)
    .mockRejectedValueOnce(missingReadScopeErrorFixture())
    .mockResolvedValue(deviceSystemInfo);
  const { check, ...current } = await setup(request);
  await vi.advanceTimersByTimeAsync(10_000);
  await check({ hostName: null, activityFailed: false });
  publish(current, { sessionKey: "another-session" });
  await vi.advanceTimersByTimeAsync(20_000);
  expect(request).toHaveBeenCalledTimes(2);
});

it.each(["advertisement", "scope"] as const)(
  "retires pending diagnostics when their %s disappears",
  async (change) => {
    const response = deferred<SystemInfoResult>();
    const request = vi
      .fn()
      .mockReturnValueOnce(response.promise)
      .mockResolvedValue(deviceSystemInfo);
    const pendingPing = deferred<null>();
    const ping = vi.fn().mockReturnValueOnce(pendingPing.promise).mockResolvedValue(null);
    const { check, ...current } = await setup(request, ping);
    publish(current, {
      hello: gatewayHelloForMethods(
        change === "advertisement" ? [] : ["system.info", "last-heartbeat"],
        change === "scope" ? ["operator.sessions.read"] : ["operator.admin"],
      ),
    });
    response.resolve(deviceSystemInfo);
    pendingPing.resolve(null);
    await check({ hostElement: null, average: "—", activityFailed: false });
    expect(ping.mock.calls[0]?.[2].signal.aborted).toBe(true);
    publish(current, {
      hello: gatewayHelloForMethods(["system.info", "last-heartbeat"]),
    });
    await check({ hostName: "Gateway", calls: 2 });
  },
);

it("hides ingress credentials while preserving connection errors and recovery", async () => {
  document.documentElement.dataset.openclawRemoteIngress = "true";
  const { page } = await display({ phase: "offline", lastError: "Ingress unavailable" });
  expect(page.querySelector('[aria-label="Gateway URL"]')).toBeNull();
  expect(page.querySelector('[aria-label="Gateway secret"]')).toBeNull();
  expect(page.textContent).toContain("Ingress unavailable");
  expect(text(page, ".connection-actions button")?.trim()).toBe("Retry connection");
});

it("disables connection actions while starting and hides errors after connection", async () => {
  const current = await display({ phase: "starting", lastError: "connect failed: unauthorized" });
  const { page } = current;
  expect(page.querySelector(".connection-actions .btn.primary")).toBeNull();
  expect(control(page, ".connection-actions .btn").disabled).toBe(true);
  expect(text(page, ".connection-actions .btn")?.trim()).toBe("Connecting…");
  const status = () => page.querySelector<HTMLElement>('.settings-row[role="status"]')!;
  expect(status().textContent).toContain("Starting…");
  expect(status().textContent).toContain("connect failed: unauthorized");
  expect(status().querySelector(".settings-status--warn")).not.toBeNull();
  expect(status().closest(".settings-section")?.querySelector("h2")?.textContent).toBe(
    "Connection",
  );
  publish(current, { phase: "stopped" });
  await waitForPage(() =>
    expect(status().querySelector(".settings-status--danger")).not.toBeNull(),
  );
  publish(current, { phase: "connected" });
  await waitForPage(() => expect(status().querySelector(".settings-status--ok")).not.toBeNull());
  expect(page.textContent).not.toContain("connect failed: unauthorized");
  expect(findButton(page, "Reconnect")?.disabled).toBe(false);
});

it("shows setup-code guidance only for a mobile setup code", async () => {
  const { page } = await display();
  const hint = () =>
    input(page, "Gateway secret")
      .closest(".settings-row__control")
      ?.querySelector('[role="status"]');
  editInput(
    page,
    "Gateway secret",
    btoa(
      JSON.stringify({ url: "wss://gateway.example", bootstrapToken: "synthetic-bootstrap-token" }),
    ).replace(/[=]+$/g, ""),
  );
  await waitForPage(() =>
    expect(hint()?.textContent).toContain("device setup code for the OpenClaw mobile app"),
  );
  expect(page.textContent).toContain("openclaw gateway auth-token --show");
  editInput(page, "Gateway secret", "tok");
  await waitForPage(() => expect(hint()).toBeNull());
});

it("scopes trusted-proxy credentials to the live target", async () => {
  const { page } = await display({ hello: authHello("trusted-proxy") });
  expect(page.querySelector('[aria-label="Gateway secret"]')).toBeNull();
  expect(text(page, ".settings-row__control .settings-status")?.trim()).toBe("Trusted proxy");
  expect(page.textContent).toContain("Authenticated via trusted proxy.");
  editInput(page, "Gateway URL", "wss://other.example");
  await waitForPage(() => expect(input(page, "Gateway secret")).toBeDefined());
  expect(page.textContent).not.toContain("Authenticated via trusted proxy.");
});

it("renders host identity and resource meters, including disk removal", async () => {
  vi.useFakeTimers();
  const disks = [
    { path: "/", totalBytes: 1024 ** 4, availableBytes: 512 * 1024 ** 3 },
    { path: "/archive", totalBytes: 2 * 1024 ** 4, availableBytes: 512 * 1024 ** 3 },
  ];
  const info = {
    ...deviceSystemInfo,
    lanAddress: "192.168.1.20",
    port: 18789,
    cpuModel: "Apple M4",
    diskPath: "/legacy",
    diskTotalBytes: 1000,
    diskAvailableBytes: 500,
    disks,
  };
  const request = vi.fn().mockResolvedValue(info);
  const { page, check, tick } = await setup(request);
  await check({ hostName: "Gateway" });
  for (const remaining of [disks.slice(0, 1), [], undefined]) {
    request.mockResolvedValue({ ...info, disks: remaining });
    await tick(10_000, { hostName: "Gateway" });
    await waitForPage(() =>
      expect(page.querySelectorAll(".config-host__stat")).toHaveLength(
        2 + (remaining?.length ?? 0),
      ),
    );
    expect(page.textContent).not.toContain("/archive");
    expect(page.textContent).not.toContain("/legacy");
  }
});

it.each(["session-only", "unadvertised", "unknown"] as const)(
  "settles %s diagnostics without requests or retry notices and resumes after reconnect",
  async (kind) => {
    vi.useFakeTimers();
    mockVisibility();
    const request = vi.fn().mockResolvedValue(gatewaySystemInfo);
    const ping = vi.fn().mockResolvedValue(null);
    const current = source(makeClient(request), ping);
    publish(current, {
      hello:
        kind === "unknown"
          ? null
          : gatewayHelloForMethods(
              kind === "unadvertised" ? [] : ["system.info", "last-heartbeat"],
              kind === "session-only" ? ["operator.sessions.read"] : ["operator.read"],
            ),
    });
    const { page, check } = await mount(current.gateway);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(request).not.toHaveBeenCalled();
    expect(ping).not.toHaveBeenCalled();
    expect(page.textContent).not.toContain("Retrying");
    expect(page.querySelector(".skeleton")).toBeNull();
    expect(page.textContent).toContain("Connected");
    publish(current, { phase: "reconnecting" });
    publish(current, {
      phase: "connected",
      hello: gatewayHelloForMethods(["system.info", "last-heartbeat"], ["operator.read"]),
    });
    await check({ hostName: "Gateway", activity: contains("432 MB") });
    expect(ping).toHaveBeenCalledOnce();
  },
);

it("settles denied pings until a fresh connection and preserves independent host polling", async () => {
  vi.useFakeTimers();
  mockVisibility();
  const ping = vi
    .fn()
    .mockRejectedValueOnce(missingReadScopeErrorFixture())
    .mockResolvedValue(null);
  const { request, check, ...current } = await setup(undefined, ping);
  await check({ hostName: "Gateway" });
  publish(current, { sessionKey: "another-session" });
  await vi.advanceTimersByTimeAsync(20_000);
  expect(ping).toHaveBeenCalledOnce();
  expect(request).toHaveBeenCalledTimes(3);
  await check({ pingNotice: "Ping isn’t available for this connection." });
  publish(current, { phase: "reconnecting" });
  publish(current, {
    phase: "connected",
    hello: gatewayHelloForMethods(["system.info", "last-heartbeat"]),
  });
  await check({ hostName: "Gateway", average: contains("ms") });
  expect(ping).toHaveBeenCalledTimes(2);
});

/* @vitest-environment jsdom */

import { expectDefined } from "@openclaw/normalization-core";
import { createSignal } from "solid-js";
import { expect, it, onTestFinished, vi } from "vitest";
import type {
  WebPushDevicePreferences,
  WebPushDevicePreferencesInput,
  WebPushNotificationPreferences,
  WebPushNotificationPreferencesInput,
} from "../../../../packages/gateway-protocol/src/schema/push.js";
import { createDeferredCore } from "../../../../src/shared/deferred.ts";
import { createDeferred } from "../../../../test/helpers/promise.ts";
import type { ApplicationContext } from "../../app/context-types.ts";
import { createNativeNotificationsCapability } from "../../app/native-notifications.ts";
import type { WebPushSnapshot } from "../../app/web-push.ts";
import "../../lib/toast-host.tsx";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import {
  createApplicationGateway,
  createSolidApplicationContextProvider,
} from "../../test-helpers/solid-application-context.tsx";
import { flush, waitForSolid } from "../../test-helpers/solid-settle.ts";
import { NotificationAgentsRow } from "./notification-agents.tsx";
import { NotificationsSection } from "./notifications-section.tsx";

const userPreferences = {
  categories: {
    approvalRequested: true,
    agentFinished: false,
    agentQuestion: false,
    humanMentioned: false,
    scheduledTaskFailed: false,
  },
  detailLevel: "private" as const,
  quietHours: { enabled: false, startMinute: 1320, endMinute: 420, timeZone: "UTC" },
  agentIds: [],
};

type NotificationProps = Parameters<typeof NotificationsSection>[0];
function renderSection(props: Partial<NotificationProps>) {
  const retired = new Promise<void>(() => {});
  return mountSolid(() => (
    <NotificationsSection connected={true} presentationRetired={() => retired} {...props} />
  ));
}

function webPush(
  loading = false,
  user: WebPushNotificationPreferences = userPreferences,
  device: WebPushDevicePreferences = {
    enabled: true,
    label: "phone",
  },
): WebPushSnapshot {
  return {
    supported: true,
    canManage: true,
    canReadPreferences: true,
    permission: "granted",
    subscription: "registered",
    loading,
    preferences: {
      durableIdentity: true,
      user,
      device,
      effective: {
        ...user,
        ...device,
        categories: { ...user.categories, ...device.categories },
      },
    },
  };
}

function select(container: Element, label: string) {
  return expectDefined(
    container.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`),
    label,
  );
}

function change(control: HTMLSelectElement, value: string) {
  control.value = value;
  control.dispatchEvent(new Event("change"));
}

it("keeps the send affordance pending until the command settles", async () => {
  const completion = createDeferredCore<undefined>();
  const onSend = vi.fn(() => completion.promise);
  const { container } = renderSection({
    nativeNotifications: { permission: "granted", test: null },
    onNativeNotificationsSendTest: onSend,
  });
  const button = expectDefined(container.querySelector<HTMLButtonElement>("button"), "send");
  button.click();
  await waitForSolid(() => {
    expect(button.disabled).toBe(true);
    expect(button.textContent).toContain("Sending test");
  });
  expect(container.querySelector(".settings-status--accent")?.textContent).toContain(
    "Sending test",
  );
  expect(
    container
      .querySelector(".settings-status--accent")
      ?.closest(".settings-row")
      ?.hasAttribute("role"),
  ).toBe(false);
  expect(container.textContent).toContain("Test notification");
  button.click();
  expect(onSend).toHaveBeenCalledTimes(1);
  completion.resolve(undefined);
  await waitForSolid(() => {
    expect(button.disabled).toBe(false);
    expect(button.textContent).toContain("Send test");
  });
});

it("does not replay a native failure from a status snapshot", () => {
  const message = "Open System Settings and try again.";
  const { container } = renderSection({
    nativeNotifications: { permission: "granted", test: { state: "error", message } },
  });
  expect(container.querySelector('[role="alert"]')).toBeNull();
  expect(container.textContent).not.toContain(message);
  expect(container.querySelector('.sr-only[role="status"]')?.textContent).toBe("");
});

it("announces newly blocked notifications through the permission row instead of a retry toast", async () => {
  const postMessage = vi.fn();
  vi.stubGlobal("webkit", { messageHandlers: { openclawNotifications: { postMessage } } });
  const bridge = expectDefined(createNativeNotificationsCapability(), "native bridge");
  const [native, setNative] = createSignal(bridge.snapshot);
  const stop = bridge.subscribe(setNative);
  const host = document.body.appendChild(document.createElement("openclaw-toast-host"));
  onTestFinished(() => {
    stop();
    bridge.dispose();
    host.remove();
    vi.unstubAllGlobals();
  });
  const publish = (detail: unknown) =>
    window.dispatchEvent(new CustomEvent("openclaw:native-notifications-status", { detail }));
  publish({ permission: "granted", test: null });
  const view = renderSection({
    get nativeNotifications() {
      return native();
    },
    onNativeNotificationsSendTest: bridge.sendTest,
  });
  const button = view.getByRole("button", { name: "Send test" });
  button.click();
  publish({ permission: "granted", test: { state: "pending" } });
  await waitForSolid(() => expect(button.hasAttribute("disabled")).toBe(true));
  publish({ permission: "denied", test: { state: "error", message: "Synthetic native failure" } });
  const hint = "Allow OpenClaw in macOS System Settings > Notifications.";
  await waitForSolid(() => {
    expect(view.queryByRole("button", { name: "Send test" })).toBeNull();
    expect(view.getByRole("button", { name: "Open System Settings" })).toBeDefined();
    expect(view.getByText("Denied")).toBeDefined();
    expect(view.container.querySelector('.sr-only[role="status"]')?.textContent).toBe(hint);
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });
  expect(postMessage.mock.calls).toEqual([[{ type: "status" }], [{ type: "send-test" }]]);
});

it("establishes the polite live region before announcing a successful test", async () => {
  const [native, setNative] = createSignal<NonNullable<NotificationProps["nativeNotifications"]>>({
    permission: "granted",
    test: { state: "pending" },
  });
  const { container } = renderSection({
    get nativeNotifications() {
      return native();
    },
  });
  const live = expectDefined(
    container.querySelector<HTMLElement>('.sr-only[role="status"][aria-live="polite"]'),
    "live status",
  );
  expect(live.textContent).toBe("");

  setNative({ permission: "granted", test: { state: "sent" } });
  await waitForSolid(() => {
    expect(live.textContent).toContain("Test notification queued");
  });

  expect(container.querySelector('.sr-only[role="status"]')).toBe(live);
  expect(
    Array.from(container.querySelectorAll<HTMLElement>(".settings-row[role]")).some((row) =>
      ["status", "alert"].includes(row.getAttribute("role") ?? ""),
    ),
  ).toBe(false);
});

it.for([
  {
    fixture: "legacy permission advice",
    message: "Notification could not be sent. Check System Settings → Notifications and try again.",
  },
  {
    fixture: "arbitrary native error detail",
    message:
      "Synthetic private native error detail. Check System Settings → Notifications and try again.",
  },
])(
  "announces a failed native send without forwarding its message: $fixture",
  async ({ message }) => {
    const [native, setNative] = createSignal<NonNullable<NotificationProps["nativeNotifications"]>>(
      {
        permission: "granted",
        test: null,
      },
    );
    const host = document.body.appendChild(document.createElement("openclaw-toast-host"));
    onTestFinished(() => host.remove());
    type Snapshot = NonNullable<NotificationProps["nativeNotifications"]>;
    let completion = createDeferredCore<Snapshot>();
    const onSend = vi.fn(() => {
      setNative({ permission: "granted", test: { state: "pending" } });
      return completion.promise;
    });
    const { container } = renderSection({
      get nativeNotifications() {
        return native();
      },
      onNativeNotificationsSendTest: onSend,
    });
    const button = expectDefined(container.querySelector<HTMLButtonElement>("button"), "send");
    expect(container.textContent).toContain("Granted");

    for (const result of [{ state: "error", message }, { state: "sent" }] as const) {
      button.click();
      await waitForSolid(() => {
        expect(container.textContent).not.toContain(message);
        expect(button.disabled).toBe(true);
        expect(container.querySelector(".settings-status--accent")?.textContent).toContain(
          "Sending test",
        );
      });
      button.click();
      expect(onSend).toHaveBeenCalledTimes(result.state === "error" ? 1 : 2);
      setNative({ permission: "granted", test: result });
      completion.resolve({ permission: "granted", test: result });
      await waitForSolid(() => {
        expect(button.disabled).toBe(false);
        if (result.state === "error") {
          expect(host.querySelectorAll('[role="alert"]')).toHaveLength(1);
          expect(host.querySelector('[role="alert"]')?.textContent).toBe(
            "Couldn’t send the test notification. Try again.",
          );
          expect(container.querySelector('.sr-only[role="status"]')?.textContent).toBe("");
          expect(container.textContent).not.toContain("Not sent");
        } else {
          expect(container.textContent).toContain("Test notification queued");
        }
        expect(container.querySelector('[role="alert"]')).toBeNull();
      });
      completion = createDeferredCore<Snapshot>();
      expect(container.querySelector("button")).toBe(button);
    }
    expect(onSend).toHaveBeenCalledTimes(2);
  },
);
it("saves account mentions with pending gating and a per-browser override", async () => {
  const completion = createDeferred();
  const onUserPreferences = vi.fn(() => completion.promise);
  const onDevicePreferences = vi.fn();
  const view = renderSection({
    webPush: webPush(),
    onWebPushSetUserPreferences: onUserPreferences,
    onWebPushSetDevicePreferences: onDevicePreferences,
  });
  const { container } = view;

  const accountToggle = view.getByRole("switch", { name: "Someone mentions me" });
  if (!(accountToggle instanceof HTMLInputElement)) {
    throw new Error("Expected the mention account preference switch");
  }
  expect(accountToggle.checked).toBe(false);
  accountToggle.click();
  expect(onUserPreferences).toHaveBeenCalledWith({
    ...userPreferences,
    categories: { ...userPreferences.categories, humanMentioned: true },
  });

  const group = expectDefined(container.querySelector(".settings-stack"), "preferences");
  await waitForSolid(() => expect(accountToggle.disabled).toBe(true));
  expect(group.querySelector("input, select")).not.toBeNull();
  expect(container.querySelector(".settings-page .settings-page")).toBeNull();
  completion.resolve();
  await waitForSolid(() => expect(accountToggle.disabled).toBe(false));

  const browserOverride = select(container, "Someone mentions me");
  expect(browserOverride.value).toBe("inherit");
  change(browserOverride, "off");
  expect(onDevicePreferences).toHaveBeenLastCalledWith({
    enabled: true,
    label: "phone",
    categories: { humanMentioned: false },
  });

  const finishedToggle = view.getByRole("switch", { name: "Scheduled task finished" });
  if (!(finishedToggle instanceof HTMLInputElement)) {
    throw new Error("Expected the scheduled task finished account preference switch");
  }
  expect(finishedToggle.checked).toBe(false);
  finishedToggle.click();
  expect(onUserPreferences).toHaveBeenLastCalledWith({
    categories: { scheduledTaskFinished: true },
  });
  const finishedOverride = select(container, "Scheduled task finished");
  expect(finishedOverride.value).toBe("inherit");
  change(finishedOverride, "on");
  expect(onDevicePreferences).toHaveBeenLastCalledWith({
    categories: { scheduledTaskFinished: true },
  });
  change(finishedOverride, "off");
  expect(onDevicePreferences).toHaveBeenLastCalledWith({
    categories: { scheduledTaskFinished: false },
  });
  const inheritCompletion = createDeferred();
  onDevicePreferences.mockReturnValueOnce(inheritCompletion.promise);
  change(finishedOverride, "inherit");
  expect(onDevicePreferences).toHaveBeenLastCalledWith({
    categories: { scheduledTaskFinished: null },
  });
  await waitForSolid(() => expect(finishedOverride.value).toBe("inherit"));
  inheritCompletion.resolve();
});

it("omits scheduledTaskFinished on unrelated account and browser preference edits while keeping optimistic UI state", async () => {
  const userSave = createDeferred();
  const deviceSave = createDeferred();
  const onUserPreferences = vi.fn(
    (_value: WebPushNotificationPreferencesInput, _field?: "agentIds") => userSave.promise,
  );
  const onDevicePreferences = vi.fn(
    (_value: WebPushDevicePreferencesInput, _field?: "agentIds") => deviceSave.promise,
  );
  const view = renderSection({
    webPush: webPush(
      false,
      {
        ...userPreferences,
        categories: { ...userPreferences.categories, scheduledTaskFinished: true },
      },
      {
        enabled: true,
        label: "phone",
        categories: { scheduledTaskFinished: false },
      },
    ),
    notificationAgents: catalog,
    onWebPushSetUserPreferences: onUserPreferences,
    onWebPushSetDevicePreferences: onDevicePreferences,
  });
  const { container } = view;
  const groups = container.querySelectorAll(".settings-page .settings-stack .settings-group");
  const accountGroup = expectDefined(groups[0], "account preference group");
  const deviceGroup = expectDefined(groups[1], "device preference group");

  const finishedAccountToggle = view.getByRole("switch", { name: "Scheduled task finished" });
  expect((finishedAccountToggle as HTMLInputElement).checked).toBe(true);
  change(select(accountGroup, "Lock-screen detail"), "detailed");
  expect(onUserPreferences).toHaveBeenLastCalledWith({
    ...userPreferences,
    detailLevel: "detailed",
  });
  expect(
    Object.hasOwn(
      onUserPreferences.mock.calls.at(-1)?.[0].categories ?? {},
      "scheduledTaskFinished",
    ),
  ).toBe(false);
  await waitForSolid(() => expect((finishedAccountToggle as HTMLInputElement).checked).toBe(true));
  userSave.resolve();
  await waitForSolid(() =>
    expect((finishedAccountToggle as HTMLInputElement).disabled).toBe(false),
  );

  const labelInput = expectDefined(
    deviceGroup.querySelector<HTMLInputElement>('input[aria-label="Notification title prefix"]'),
    "browser label input",
  );
  const finishedDeviceSelect = select(deviceGroup, "Scheduled task finished");
  expect(finishedDeviceSelect.value).toBe("off");
  labelInput.value = "Desk Mac";
  labelInput.dispatchEvent(new Event("change"));
  expect(onDevicePreferences).toHaveBeenLastCalledWith({
    enabled: true,
    label: "Desk Mac",
  });
  expect(onDevicePreferences.mock.calls.at(-1)?.[0]).not.toHaveProperty("categories");
  await waitForSolid(() => expect(finishedDeviceSelect.value).toBe("off"));
  deviceSave.resolve();
  await waitForSolid(() => expect(finishedDeviceSelect.disabled).toBe(false));

  onDevicePreferences.mockResolvedValueOnce(undefined);
  change(select(deviceGroup, "Someone mentions me"), "off");
  expect(onDevicePreferences).toHaveBeenLastCalledWith({
    enabled: true,
    label: "phone",
    categories: { humanMentioned: false },
  });
  expect(
    Object.hasOwn(
      onDevicePreferences.mock.calls.at(-1)?.[0].categories ?? {},
      "scheduledTaskFinished",
    ),
  ).toBe(false);
  await waitForSolid(() => expect(finishedDeviceSelect.disabled).toBe(false));

  onDevicePreferences.mockResolvedValueOnce(undefined);
  view.getAllByRole("button", { name: "Choose notification agents" })[1]!.click();
  flush();
  change(select(container, "Notify for"), "all");
  flush();
  view.getByRole("button", { name: "Save" }).click();
  await waitForSolid(() => expect(view.queryByRole("dialog")).toBeNull());
  expect(onDevicePreferences).toHaveBeenLastCalledWith(
    {
      enabled: true,
      label: "phone",
      agentIds: [],
    },
    "agentIds",
  );
  expect(onDevicePreferences.mock.calls.at(-1)?.[0]).not.toHaveProperty("categories");

  const narrowCompletion = createDeferred();
  onDevicePreferences.mockReturnValueOnce(narrowCompletion.promise);
  change(finishedDeviceSelect, "on");
  expect(onDevicePreferences).toHaveBeenLastCalledWith({
    categories: { scheduledTaskFinished: true },
  });
  expect(onDevicePreferences.mock.calls.at(-1)?.[0]).not.toHaveProperty("enabled");
  expect(onDevicePreferences.mock.calls.at(-1)?.[0]).not.toHaveProperty("label");
  await waitForSolid(() => {
    expect(finishedDeviceSelect.value).toBe("on");
    expect(labelInput.value).toBe("phone");
  });
  narrowCompletion.resolve();
  await waitForSolid(() => expect(finishedDeviceSelect.disabled).toBe(false));
});

it("shows a confirmed agent selection before an overlapping refresh finishes", () => {
  const refresh = createDeferred();
  const initial = webPush();
  const [current, setCurrent] = createSignal(initial);
  const view = renderSection({
    get webPush() {
      return current();
    },
  });
  const labels = () =>
    view
      .getAllByRole("button", { name: "Choose notification agents" })
      .map((row) => row.textContent);
  expect(labels()).toEqual(["All agents", "Account default: All agents"]);

  setCurrent({ ...initial, read: refresh.promise });
  flush();
  setCurrent({
    ...webPush(false, { ...userPreferences, agentIds: ["research", "support"] }),
    read: refresh.promise,
  });
  flush();
  const confirmed = labels();
  refresh.resolve();
  expect(confirmed).toEqual(["2 selected", "Account default: 2 selected"]);
});

it("retires a rejected read when a replacement finishes", async () => {
  const failed = createDeferred();
  const replacement = createDeferred();
  const [current, setCurrent] = createSignal({ ...webPush(), read: failed.promise });
  const { container } = renderSection({
    get webPush() {
      return current();
    },
  });
  expect(container.querySelector(".settings-stack")).toBeNull();
  const emptyState = "Couldn’t load notification preferences. Reload this page to try again.";
  failed.reject(new Error("Example preferences unavailable"));
  await waitForSolid(() => expect(container.textContent).toContain(emptyState));
  expect(container.querySelector('[role="alert"]')).toBeNull();
  setCurrent({ ...webPush(), read: replacement.promise });
  flush();
  replacement.resolve();
  await waitForSolid(() => expect(container.querySelector(".settings-stack")).not.toBeNull());
  expect(container.textContent).not.toContain(emptyState);
});
it("keeps settings available after an admitted command rejects", async () => {
  const completion = createDeferred();
  const initial = webPush();
  const [current, setCurrent] = createSignal(initial);
  const view = renderSection({
    get webPush() {
      return current();
    },
    onWebPushTest: () => {
      setCurrent({ ...initial, loading: true });
      void completion.promise.catch(() => setCurrent(initial));
      return completion.promise;
    },
  });
  const send = view.getByRole("button", { name: "Test all browsers" });
  expect(view.container.textContent).toContain(
    "Tests include browsers registered by other people on this Gateway.",
  );
  send.click();
  await waitForSolid(() => expect(send.hasAttribute("disabled")).toBe(true));
  completion.reject(new Error("Example notification service is unavailable."));
  await waitForSolid(() => expect(send.hasAttribute("disabled")).toBe(false));
  expect(view.getByRole("button", { name: "Unsubscribe" })).toBeTruthy();
  expect(view.container.querySelector(".settings-stack")?.hasAttribute("inert")).toBe(false);
  expect(view.queryByRole("alert")).toBeNull();
});

type DevicePreferencesListener = NonNullable<NotificationProps["onWebPushSetDevicePreferences"]>;

function renderPreferences(options: {
  onDevice?: DevicePreferencesListener;
  onUser?: NotificationProps["onWebPushSetUserPreferences"];
  timeZone?: string;
}) {
  const [timeZone, setTimeZone] = createSignal(options.timeZone ?? "UTC");
  const device = { enabled: true, label: "phone", agentIds: ["main"] };
  const mounted = renderSection({
    onWebPushSetDevicePreferences: options.onDevice,
    onWebPushSetUserPreferences: options.onUser,
    get webPush(): WebPushSnapshot {
      return webPush(
        false,
        {
          ...userPreferences,
          quietHours: { ...userPreferences.quietHours, enabled: true, timeZone: timeZone() },
        },
        device,
      );
    },
  });
  return { ...mounted, setTimeZone };
}

it("preserves a saved timezone alias and saves a native selection", () => {
  const onUser = vi.fn();
  const { container, setTimeZone } = renderPreferences({ onUser, timeZone: "US/Pacific" });
  const timeZone = select(container, "Time zone");
  expect(timeZone.value).toBe("US/Pacific");
  change(timeZone, "Europe/London");
  setTimeZone("Europe/London");
  flush();
  expect(timeZone.value).toBe("Europe/London");
  expect(container.querySelector('select[aria-label="Time zone"]')).toBe(timeZone);
  expect(onUser).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      quietHours: expect.objectContaining({ timeZone: "Europe/London" }),
    }),
  );
});

it("patches device preferences from the toggle row and select row", () => {
  const onDevice = vi.fn<DevicePreferencesListener>();
  const { container } = renderPreferences({ onDevice });
  const deviceGroup = expectDefined(
    container.querySelectorAll(".settings-page .settings-stack .settings-group")[1],
    "device preference group",
  );

  const toggle = expectDefined(
    deviceGroup.querySelector<HTMLInputElement>(".settings-toggle__input"),
    "deliver toggle",
  );
  toggle.click();
  expect(onDevice).toHaveBeenLastCalledWith(
    expect.objectContaining({ enabled: false, label: "phone", agentIds: ["main"] }),
  );

  const detail = select(deviceGroup, "Lock-screen detail");
  change(detail, "detailed");
  expect(onDevice).toHaveBeenLastCalledWith(expect.objectContaining({ detailLevel: "detailed" }));
});

const catalog = {
  agentsList: {
    defaultId: "main",
    mainKey: "main",
    scope: "per-sender" as const,
    agents: [
      { id: "main", name: "Assistant" },
      { id: "research", identity: { name: "Research" } },
      { id: "support-eu", name: "Support" },
      { id: "support-us", name: "Support" },
    ],
  },
  agentsLoading: false,
  agentsError: null,
};

it.each([
  { ids: ["support-eu"], visible: "Support", full: "Support (support-eu)" },
  {
    ids: ["support-eu", "support-us"],
    visible: "2 selected",
    full: "Support (support-eu), Support (support-us)",
  },
  {
    ids: ["support-eu", "support-us", "research"],
    visible: "3 selected",
    full: "Support (support-eu), Support (support-us), Research",
  },
])(
  "keeps notification agent summaries bounded and their exact selections accessible: $visible",
  async ({ ids, visible, full }) => {
    const view = renderSection({
      webPush: webPush(false, { ...userPreferences, agentIds: ids }),
      notificationAgents: catalog,
    });
    await waitForSolid(() => {
      const [account, device] = view.getAllByRole("button", { name: "Choose notification agents" });
      expect(account?.textContent).toBe(visible);
      expect(device?.textContent).toBe("Account default: " + visible);
      expect(account?.getAttribute("aria-description")).toBe(full);
      expect(device?.getAttribute("aria-description")).toBe("Account default: " + full);
    });
  },
);

it("chooses agent names, saves stable IDs, and reopens without changing other preferences", async () => {
  const [current, setCurrent] = createSignal(webPush());
  const save = vi.fn(async (user: WebPushNotificationPreferencesInput) => {
    if ("detailLevel" in user) {
      setCurrent(webPush(false, user));
    }
  });
  const view = renderSection({
    get webPush() {
      return current();
    },
    notificationAgents: catalog,
    onWebPushSetUserPreferences: save,
  });
  expect(view.container.querySelector('input[aria-label="Only these agents"]')).toBeNull();
  view.getAllByRole("button", { name: "Choose notification agents" })[0]!.click();
  flush();
  change(select(view.container, "Notify for"), "specific");
  flush();
  const research = view.getByRole("checkbox", { name: "Research research" });
  research.click();
  flush();
  view.getByRole("button", { name: "Save" }).click();
  await waitForSolid(() => expect(view.queryByRole("dialog")).toBeNull());
  expect(save).toHaveBeenCalledExactlyOnceWith(
    { ...userPreferences, agentIds: ["research"] },
    "agentIds",
  );
  expect(
    view.getAllByRole("button", { name: "Choose notification agents" })[0]!.textContent,
  ).toContain("Research");
  view.getAllByRole("button", { name: "Choose notification agents" })[0]!.click();
  flush();
  expect(view.getByRole("checkbox", { name: "Research research" }).getAttribute("type")).toBe(
    "checkbox",
  );
  expect(
    (view.getByRole("checkbox", { name: "Research research" }) as HTMLInputElement).checked,
  ).toBe(true);
  view.getByRole("checkbox", { name: "Support support-eu" }).click();
  flush();
  view.getByRole("button", { name: "Cancel" }).click();
  flush();
  expect(save).toHaveBeenCalledTimes(1);
  expect(
    view
      .getAllByRole("button", { name: "Choose notification agents" })[0]
      ?.getAttribute("aria-description"),
  ).toBe("Research");
});

it("keeps inheritance, all agents, and a nonempty specific selection distinct", async () => {
  const [current, setCurrent] = createSignal(
    webPush(false, { ...userPreferences, agentIds: ["research"] }),
  );
  const save = vi.fn(async (device: WebPushDevicePreferencesInput) => {
    if ("enabled" in device) {
      setCurrent(
        webPush(
          false,
          { ...userPreferences, agentIds: ["research"] },
          {
            enabled: device.enabled,
            label: device.label,
            agentIds: device.agentIds,
          },
        ),
      );
    }
  });
  const view = renderSection({
    get webPush() {
      return current();
    },
    notificationAgents: catalog,
    onWebPushSetDevicePreferences: save,
  });
  const open = () => {
    view.getAllByRole("button", { name: "Choose notification agents" })[1]!.click();
    flush();
  };
  open();
  expect(select(view.container, "Notify for").value).toBe("inherit");
  change(select(view.container, "Notify for"), "specific");
  flush();
  expect((view.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);
  view.getByRole("checkbox", { name: "Research research" }).click();
  flush();
  view.getByRole("checkbox", { name: "Research research" }).click();
  flush();
  expect(save).not.toHaveBeenCalled();
  expect((view.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);
  change(select(view.container, "Notify for"), "all");
  flush();
  view.getByRole("button", { name: "Save" }).click();
  await waitForSolid(() => expect(view.queryByRole("dialog")).toBeNull());
  expect(save).toHaveBeenLastCalledWith(
    { enabled: true, label: "phone", agentIds: [] },
    "agentIds",
  );
  open();
  change(select(view.container, "Notify for"), "inherit");
  flush();
  view.getByRole("button", { name: "Save" }).click();
  await waitForSolid(() => expect(view.queryByRole("dialog")).toBeNull());
  expect(save).toHaveBeenLastCalledWith(
    { enabled: true, label: "phone", agentIds: undefined },
    "agentIds",
  );
  expect(
    view.getAllByRole("button", { name: "Choose notification agents" })[1]!.textContent,
  ).toContain("Account default: Research");
});

it("reuses selection membership across searches and allows replacement at the raw ID limit", () => {
  const retained = Array.from({ length: 127 }, () => "unlisted");
  const ids = ["research", ...retained];
  const readFirst = vi.fn(() => "research");
  Object.defineProperty(ids, 0, { get: readFirst });
  const [disabled, setDisabled] = createSignal(false);
  const save = vi.fn();
  const view = mountSolid(() => (
    <NotificationAgentsRow
      setting="notifications.account.agents"
      agentCatalog={catalog}
      agentIds={ids}
      disabled={disabled()}
      onChange={save}
    />
  ));
  view.getByRole("button", { name: "Choose notification agents" }).click();
  flush();
  expect(readFirst).toHaveBeenCalled();
  readFirst.mockClear();
  const search = view.getByRole("searchbox") as HTMLInputElement;
  const filter = (value: string) => {
    search.value = value;
    search.dispatchEvent(new Event("input", { bubbles: true }));
    flush();
  };
  filter("support");
  expect(view.queryByRole("checkbox", { name: /unlisted/ })).toBeNull();
  filter("");
  expect(view.getByRole("checkbox", { name: /unlisted/ })).toHaveProperty("checked", true);
  expect(readFirst).not.toHaveBeenCalled();
  const research = view.getByRole("checkbox", { name: "Research research" });
  const support = view.getByRole("checkbox", { name: "Support support-eu" });
  expect(research).toHaveProperty("checked", true);
  expect(support).toHaveProperty("disabled", true);
  setDisabled(true);
  flush();
  expect(research).toHaveProperty("disabled", true);
  setDisabled(false);
  flush();
  expect(research).toHaveProperty("disabled", false);
  research.click();
  flush();
  expect(support).toHaveProperty("disabled", false);
  support.click();
  flush();
  expect(research).toHaveProperty("disabled", true);
  expect(support).toHaveProperty("checked", true);
  view.getByRole("button", { name: "Save" }).click();
  expect(save).toHaveBeenCalledWith([...retained, "support-eu"]);
});

it("matches composed and decomposed accented agent names and saves exact IDs", () => {
  const accentedCatalog = {
    agentsLoading: false,
    agentsError: null,
    agentsList: {
      defaultId: "alpha-1",
      mainKey: "main",
      scope: "per-sender" as const,
      agents: [
        { id: "alpha-1", name: "Caf\u00e9" },
        { id: "beta-2", name: "Resume\u0301" },
        { id: "gamma-3", name: "\u00cdris" },
        { id: "delta-4", name: "I\u0301ris" },
        { id: "support-eu", name: "Support" },
      ],
    },
  };
  const save = vi.fn();
  const view = mountSolid(() => (
    <NotificationAgentsRow
      setting="notifications.account.agents"
      agentCatalog={accentedCatalog}
      agentIds={[]}
      onChange={save}
    />
  ));
  const open = () => {
    view.getByRole("button", { name: "Choose notification agents" }).click();
    flush();
    change(select(view.container, "Notify for"), "specific");
    flush();
  };
  const filter = (value: string) => {
    const search = view.getByRole("searchbox") as HTMLInputElement;
    search.value = value;
    search.dispatchEvent(new Event("input", { bubbles: true }));
    flush();
  };
  const assertSearchAndSave = (
    query: string,
    matchNames: readonly string[],
    selectName: string,
    expectedId: string,
  ) => {
    open();
    filter(query);
    for (const matchName of matchNames) {
      expect(view.getByRole("checkbox", { name: matchName })).toBeTruthy();
    }
    expect(view.queryAllByRole("checkbox")).toHaveLength(matchNames.length);
    view.getByRole("checkbox", { name: selectName }).click();
    flush();
    view.getByRole("button", { name: "Save" }).click();
    flush();
    expect(save).toHaveBeenCalledExactlyOnceWith([expectedId]);
    save.mockClear();
  };
  const assertNoMatches = (query: string) => {
    open();
    filter(query);
    expect(view.queryAllByRole("checkbox")).toHaveLength(0);
    view.getByRole("button", { name: "Cancel" }).click();
    flush();
  };
  for (const [query, matchNames, selectName, expectedId] of [
    ["cafe\u0301", ["Caf\u00e9 alpha-1"], "Caf\u00e9 alpha-1", "alpha-1"],
    ["CAFE\u0301", ["Caf\u00e9 alpha-1"], "Caf\u00e9 alpha-1", "alpha-1"],
    ["resum\u00e9", ["Resume\u0301 beta-2"], "Resume\u0301 beta-2", "beta-2"],
    ["resume", ["Resume\u0301 beta-2"], "Resume\u0301 beta-2", "beta-2"],
    ["fe\u0301", ["Caf\u00e9 alpha-1"], "Caf\u00e9 alpha-1", "alpha-1"],
  ] as const) {
    assertSearchAndSave(query, matchNames, selectName, expectedId);
  }
  assertNoMatches("cafe");
  const localeSpy = vi.spyOn(String.prototype, "toLocaleLowerCase").mockImplementation(function (
    this: string,
  ) {
    return this.replaceAll("I", "ı").replaceAll("İ", "i").toLowerCase();
  });
  try {
    assertSearchAndSave(
      "I\u0301ris",
      ["\u00cdris gamma-3", "I\u0301ris delta-4"],
      "\u00cdris gamma-3",
      "gamma-3",
    );
    assertSearchAndSave(
      "\u00cdris",
      ["\u00cdris gamma-3", "I\u0301ris delta-4"],
      "I\u0301ris delta-4",
      "delta-4",
    );
    assertSearchAndSave("resume", ["Resume\u0301 beta-2"], "Resume\u0301 beta-2", "beta-2");
    assertNoMatches("iris");
  } finally {
    localeSpy.mockRestore();
  }
});

it("retains unresolved saved agents through catalog refresh and submission", async () => {
  const [available, setAvailable] = createSignal<
    NonNullable<NotificationProps["notificationAgents"]>
  >({
    ...catalog,
    agentsLoading: true,
    agentsList: { ...catalog.agentsList, agents: [] },
  });
  const save = vi.fn();
  const view = renderSection({
    webPush: webPush(false, { ...userPreferences, agentIds: ["unlisted"] }),
    get notificationAgents() {
      return available();
    },
    onWebPushSetUserPreferences: save,
  });
  view.getAllByRole("button", { name: "Choose notification agents" })[0]!.click();
  flush();
  expect(view.getByRole("checkbox", { name: /unlisted/ })).toBeTruthy();
  setAvailable({ agentsList: null, agentsLoading: false, agentsError: "Example catalog failure" });
  flush();
  expect(view.getByRole("dialog").textContent).toContain("Couldn’t load available agents");
  expect(view.getByRole("checkbox", { name: /unlisted/ })).toHaveProperty("checked", true);
  const readId = vi.fn(() => "research");
  setAvailable({
    ...catalog,
    agentsList: {
      ...catalog.agentsList,
      agents: [
        {
          get id() {
            return readId();
          },
          name: "Research",
        },
      ],
    },
  });
  flush();
  expect(readId).toHaveBeenCalled();
  readId.mockClear();
  const search = view.getByRole("searchbox") as HTMLInputElement;
  search.value = "research";
  search.dispatchEvent(new Event("input", { bubbles: true }));
  flush();
  expect(view.queryByRole("checkbox", { name: /unlisted/ })).toBeNull();
  expect(readId).not.toHaveBeenCalled();
  view.getByRole("checkbox", { name: "Research research" }).click();
  flush();
  view.getByRole("button", { name: "Save" }).click();
  await waitForSolid(() => expect(view.queryByRole("dialog")).toBeNull());
  expect(save).toHaveBeenLastCalledWith(
    { ...userPreferences, agentIds: ["unlisted", "research"] },
    "agentIds",
  );
});

it("retires an unsaved selection with its page and connection lifetime", () => {
  const [scope, setScope] = createSignal({ retired: new Promise<void>(() => {}) });
  const save = vi.fn();
  const view = renderSection({
    webPush: webPush(),
    notificationAgents: catalog,
    presentationRetired: () => scope().retired,
    onWebPushSetUserPreferences: save,
  });
  view.getAllByRole("button", { name: "Choose notification agents" })[0]!.click();
  flush();
  change(select(view.container, "Notify for"), "specific");
  flush();
  view.getByRole("checkbox", { name: "Research research" }).click();
  flush();
  setScope({ retired: new Promise<void>(() => {}) });
  flush();
  expect(view.queryByRole("dialog")).toBeNull();
  expect(save).not.toHaveBeenCalled();
});

it("holds initial Web Push status and Chat apps behind one loading boundary without re-skeletonizing on refresh", async () => {
  const request = vi.fn(async (method: string) => {
    if (method === "channels.status") {
      return {
        ts: 1,
        channelOrder: ["telegram"],
        channelLabels: { telegram: "Telegram" },
        channels: {},
        channelAccounts: { telegram: [{ accountId: "default", allowFrom: [] }] },
        channelDefaultAccountId: { telegram: "default" },
      };
    }
    if (method === "users.channelIdentity") {
      return {
        status: "ready",
        accounts: [{ accountId: "default", available: true, senderIds: ["42"] }],
      };
    }
    if (method === "users.prefs.get") {
      return {
        status: "ok",
        entries: {
          "notifications.channels.v1": {
            accounts: { '["telegram","default","42"]': { enabled: true } },
          },
        },
      };
    }
    return {};
  });
  const client = createTestGatewayClient(request);
  const source = createApplicationGateway({
    client: null,
    phase: "connecting",
    offlineStable: false,
    hello: null,
    canvasPluginSurfaceUrl: null,
    assistantAgentId: "main",
    sessionKey: "main",
    lastError: null,
    lastErrorCode: null,
  });
  const { wrapper: Provider } = createSolidApplicationContextProvider({
    gateway: source.gateway,
  } as unknown as ApplicationContext);
  const [connected, setConnected] = createSignal(false);
  const [current, setCurrent] = createSignal<WebPushSnapshot>({
    supported: true,
    canManage: false,
    canReadPreferences: false,
    permission: "granted",
    subscription: "unknown",
    loading: false,
  });
  const retired = new Promise<void>(() => {});
  const view = mountSolid(() => (
    <Provider>
      <NotificationsSection
        connected={connected()}
        presentationRetired={() => retired}
        webPush={current()}
      />
    </Provider>
  ));

  expect(
    view.container.querySelector('.settings-loading-skeleton[aria-busy="true"]'),
  ).not.toBeNull();
  expect(view.container.querySelector('[id="notifications.pushSubscription"]')).toBeNull();
  expect(view.container.textContent).not.toContain("Chat apps");

  const initialRead = createDeferred();
  source.publish({
    ...source.gateway.snapshot,
    phase: "connected",
    client,
    selfUser: { id: "profile-owner" },
    hello: {
      server: { connId: "conn-1" },
      auth: { role: "operator", scopes: ["operator.admin"] },
    },
  } as unknown as typeof source.gateway.snapshot);
  setConnected(true);
  setCurrent({
    supported: true,
    canManage: true,
    canReadPreferences: true,
    permission: "granted",
    subscription: "unknown",
    loading: false,
    read: initialRead.promise,
  });
  flush();

  expect(
    view.container.querySelector('.settings-loading-skeleton[aria-busy="true"]'),
  ).not.toBeNull();
  expect(view.container.querySelector('[id="notifications.pushSubscription"]')).toBeNull();
  expect(view.container.textContent).not.toContain("Chat apps");

  setCurrent({ ...webPush(), read: initialRead.promise });
  initialRead.resolve();
  await waitForSolid(() => {
    expect(view.container.querySelector(".settings-loading-skeleton")).toBeNull();
    expect(view.container.querySelector('[id="notifications.pushSubscription"]')).not.toBeNull();
    expect(view.container.querySelector(".settings-stack")).not.toBeNull();
    expect(view.container.textContent).toContain("Telegram · 42");
  });

  const refreshRead = createDeferred();
  setCurrent({ ...webPush(), read: refreshRead.promise });
  flush();
  expect(view.container.querySelector(".settings-loading-skeleton")).toBeNull();
  expect(view.container.querySelector('[id="notifications.pushSubscription"]')).not.toBeNull();
  expect(view.container.querySelector(".settings-stack")).not.toBeNull();
  expect(view.container.textContent).toContain("Telegram · 42");
  refreshRead.resolve();
});

it("recovers from a rejected initial Web Push read instead of sticking on the loading skeleton", async () => {
  const failedRead = createDeferred();
  const retired = new Promise<void>(() => {});
  const view = mountSolid(() => (
    <NotificationsSection
      connected={true}
      presentationRetired={() => retired}
      webPush={{
        supported: true,
        canManage: true,
        canReadPreferences: true,
        permission: "granted",
        subscription: "unknown",
        loading: false,
        read: failedRead.promise,
      }}
    />
  ));
  expect(
    view.container.querySelector('.settings-loading-skeleton[aria-busy="true"]'),
  ).not.toBeNull();
  failedRead.reject(new Error("Example bootstrap failure"));
  await waitForSolid(() => {
    expect(view.container.querySelector(".settings-loading-skeleton")).toBeNull();
    expect(view.container.querySelector('[id="notifications.pushSubscription"]')).not.toBeNull();
    expect(view.container.textContent).toContain(
      "Couldn’t load notification preferences. Reload this page to try again.",
    );
  });
});

it("keeps the same Chat apps owner mounted and preserves an in-flight save when a Web Push refresh rejects", async () => {
  const host = document.body.appendChild(document.createElement("openclaw-toast-host"));
  onTestFinished(() => host.remove());
  const chatSave = createDeferred();
  let channelStatusCalls = 0;
  const request = vi.fn(async (method: string) => {
    if (method === "channels.status") {
      channelStatusCalls += 1;
      return {
        ts: 1,
        channelOrder: ["telegram"],
        channelLabels: { telegram: "Telegram" },
        channels: {},
        channelAccounts: { telegram: [{ accountId: "default", allowFrom: [] }] },
        channelDefaultAccountId: { telegram: "default" },
      };
    }
    if (method === "users.channelIdentity") {
      return {
        status: "ready",
        accounts: [{ accountId: "default", available: true, senderIds: ["42"] }],
      };
    }
    if (method === "users.prefs.get") {
      return {
        status: "ok",
        entries: {
          "notifications.channels.v1": {
            accounts: { '["telegram","default","42"]': { enabled: true } },
          },
        },
      };
    }
    if (method === "users.prefs.set") {
      await chatSave.promise;
      return { status: "conflict" };
    }
    return {};
  });
  const client = createTestGatewayClient(request);
  const source = createApplicationGateway({
    client,
    phase: "connected",
    offlineStable: false,
    selfUser: { id: "profile-owner" },
    hello: {
      server: { connId: "conn-1" },
      auth: { role: "operator", scopes: ["operator.admin"] },
    },
    canvasPluginSurfaceUrl: null,
    assistantAgentId: "main",
    sessionKey: "main",
    lastError: null,
    lastErrorCode: null,
  } as unknown as Parameters<typeof createApplicationGateway>[0]);
  const { wrapper: Provider } = createSolidApplicationContextProvider({
    gateway: source.gateway,
  } as unknown as ApplicationContext);
  const initialRead = createDeferred();
  const [current, setCurrent] = createSignal<WebPushSnapshot>({
    ...webPush(),
    read: initialRead.promise,
  });
  const retired = new Promise<void>(() => {});
  const view = mountSolid(() => (
    <Provider>
      <NotificationsSection
        connected={true}
        presentationRetired={() => retired}
        webPush={current()}
      />
    </Provider>
  ));
  initialRead.resolve();
  await waitForSolid(() => {
    expect(view.container.textContent).toContain("Telegram · 42");
  });
  const chatToggle = expectDefined(
    view.container.querySelector<HTMLInputElement>(
      '[id="notifications.chatApps.enabled.telegram.default.42"] input[type="checkbox"]',
    ),
    "chat toggle",
  );
  const chatSectionBefore = chatToggle.closest("section.settings-section");
  expect(chatSectionBefore).not.toBeNull();
  expect(channelStatusCalls).toBe(1);

  chatToggle.click();
  await waitForSolid(() => {
    expect(request).toHaveBeenCalledWith("users.prefs.set", expect.anything(), expect.anything());
  });

  const failedRefresh = createDeferred();
  setCurrent({ ...webPush(), read: failedRefresh.promise });
  flush();
  failedRefresh.reject(new Error("Example refresh failure"));
  await waitForSolid(() => {
    expect(view.container.textContent).toContain(
      "Couldn’t load notification preferences. Reload this page to try again.",
    );
  });

  const chatSectionAfter = view.container
    .querySelector('[id="notifications.chatApps.enabled.telegram.default.42"]')
    ?.closest("section.settings-section");
  expect(chatSectionAfter).toBe(chatSectionBefore);
  expect(channelStatusCalls).toBe(1);

  chatSave.resolve();
  await waitForSolid(() => {
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
  });
});

it("keeps the first-load gate armed when Settings opens offline until reconnection settles the first Web Push read", async () => {
  let chatPrefsDelivered = false;
  const request = vi.fn(async (method: string) => {
    if (method === "channels.status") {
      return {
        ts: 1,
        channelOrder: ["telegram"],
        channelLabels: { telegram: "Telegram" },
        channels: {},
        channelAccounts: { telegram: [{ accountId: "default", allowFrom: [] }] },
        channelDefaultAccountId: { telegram: "default" },
      };
    }
    if (method === "users.channelIdentity") {
      return {
        status: "ready",
        accounts: [{ accountId: "default", available: true, senderIds: ["42"] }],
      };
    }
    if (method === "users.prefs.get") {
      chatPrefsDelivered = true;
      return {
        status: "ok",
        entries: {
          "notifications.channels.v1": {
            accounts: { '["telegram","default","42"]': { enabled: true } },
          },
        },
      };
    }
    return {};
  });
  const client = createTestGatewayClient(request);
  const source = createApplicationGateway({
    client: null,
    phase: "offline",
    offlineStable: true,
    hello: null,
    canvasPluginSurfaceUrl: null,
    assistantAgentId: "main",
    sessionKey: "main",
    lastError: "Gateway offline",
    lastErrorCode: "offline",
  });
  const { wrapper: Provider } = createSolidApplicationContextProvider({
    gateway: source.gateway,
  } as unknown as ApplicationContext);
  const [connected, setConnected] = createSignal(false);
  const [current, setCurrent] = createSignal<WebPushSnapshot>({
    supported: true,
    canManage: false,
    canReadPreferences: false,
    permission: "granted",
    subscription: "unknown",
    loading: false,
  });
  const retired = new Promise<void>(() => {});
  const view = mountSolid(() => (
    <Provider>
      <NotificationsSection
        connected={connected()}
        presentationRetired={() => retired}
        webPush={current()}
      />
    </Provider>
  ));

  expect(view.container.querySelector('[id="notifications.pushSubscription"]')).not.toBeNull();
  expect(view.container.textContent).not.toContain("Chat apps");

  source.publish({
    ...source.gateway.snapshot,
    phase: "connecting",
    offlineStable: true,
  });
  flush();
  expect(view.container.querySelector('[id="notifications.pushSubscription"]')).not.toBeNull();
  expect(view.container.querySelector(".settings-loading-skeleton")).toBeNull();
  expect(view.container.textContent).not.toContain("Chat apps");

  const retiredRead = createDeferred();
  source.publish({
    ...source.gateway.snapshot,
    phase: "connected",
    client,
    selfUser: { id: "profile-owner" },
    hello: {
      server: { connId: "conn-1" },
      auth: { role: "operator", scopes: ["operator.admin"] },
    },
  } as unknown as typeof source.gateway.snapshot);
  setConnected(true);
  setCurrent({
    supported: true,
    canManage: true,
    canReadPreferences: true,
    permission: "granted",
    subscription: "unknown",
    loading: false,
    read: retiredRead.promise,
  });
  flush();

  await waitForSolid(() => {
    expect(chatPrefsDelivered).toBe(true);
  });
  expect(view.container.textContent).not.toContain("Chat apps");

  const activeRead = createDeferred();
  setCurrent({
    supported: true,
    canManage: true,
    canReadPreferences: true,
    permission: "granted",
    subscription: "unknown",
    loading: false,
    read: activeRead.promise,
  });
  retiredRead.resolve();
  flush();
  await Promise.resolve();
  await Promise.resolve();
  expect(view.container.textContent).not.toContain("Chat apps");

  setCurrent({ ...webPush(), read: activeRead.promise });
  activeRead.resolve();
  await waitForSolid(() => {
    expect(view.container.querySelector(".settings-loading-skeleton")).toBeNull();
    expect(view.container.querySelector(".settings-stack")).not.toBeNull();
    expect(view.container.textContent).toContain("Telegram · 42");
  });
});

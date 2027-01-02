/* @vitest-environment jsdom */

import { createRoot, createSignal, merge } from "solid-js";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { UpdateScheduleState } from "../../api/types.ts";
import type { NativeDeviceSettingsCapability } from "../../app/native-device-settings.ts";
import { projectUpdateSentinel } from "../../app/update-overlay-helpers.ts";
import { i18n } from "../../i18n/index.ts";
import {
  createIosNativeDeviceSettingsSnapshot,
  createNativeDeviceSettingsSnapshot,
} from "../../test-helpers/native-device-settings.ts";
import { flush, waitForSolid } from "../../test-helpers/solid-settle.ts";
import { createUpdateRunFixture } from "../../test-helpers/update-run.ts";
import {
  createUpdatesViewDom,
  nativeSettings,
  createUpdatesViewProps as createProps,
  type UpdatesViewOverrides,
} from "./updates.test-support.ts";

let container: ReturnType<typeof createUpdatesViewDom>["container"];
let mountUpdates: ReturnType<typeof createUpdatesViewDom>["mountUpdates"];
let row: ReturnType<typeof createUpdatesViewDom>["row"];
let automaticUpdatesControl: ReturnType<typeof createUpdatesViewDom>["automaticUpdatesControl"];
let now: ReturnType<typeof createUpdatesViewDom>["now"];
let button: ReturnType<typeof createUpdatesViewDom>["button"];

beforeEach(async () => {
  await i18n.setLocale("en");
  ({ container, row, automaticUpdatesControl, mountUpdates, now, button } = createUpdatesViewDom());
});

function renderUpdates(overrides: UpdatesViewOverrides = {}) {
  mountUpdates(createProps(overrides));
}

function renderHistoryEntry(
  run: ReturnType<typeof createUpdateRunFixture>,
  { current, full }: { current?: boolean; full?: boolean } = {},
) {
  mountUpdates({
    ...createProps({
      update: { updateRun: current ? run : null },
      historyClient: { request: async () => ({ runs: [run] }) } as never,
    }),
    full,
  });
  return waitForSolid(() => {
    const entry = container.querySelector<HTMLElement>(`[data-run-id="${run.runId}"]`);
    expect(entry).not.toBeNull();
    return entry!;
  });
}

function toggle(title: string) {
  return row(title).querySelector<HTMLInputElement>('input[role="switch"]')!;
}

function text(title: string) {
  return row(title).textContent;
}

function setToggle(title: string, checked: boolean) {
  const input = toggle(title);
  input.checked = checked;
  input.dispatchEvent(new Event("change"));
  return input;
}

function failedRun() {
  return createUpdateRunFixture({ status: "failed", phase: "finished", reason: "build-failed" });
}

const checkFailure = {
  mode: "manual",
  tone: "warn",
  text: "Couldn’t check for updates. timeout",
} as const;
const restartPending =
  "Update installed. A Gateway restart is already in progress; status will refresh after it reconnects.";
const gitSchedule = (git: NonNullable<NonNullable<UpdateScheduleState["install"]>["git"]>) =>
  ({ channel: "dev", autoEnabled: false, install: { kind: "git", git } }) as const;

function checkProps(gitStatus?: "behind" | "diverged"): UpdatesViewOverrides {
  return {
    ...(gitStatus ? { configObject: { update: { channel: "dev", checkOnStart: false } } } : {}),
    update: {
      updateSchedule: gitStatus
        ? gitSchedule(
            gitStatus === "diverged"
              ? { status: "diverged", commitsBehind: 3, commitsAhead: 1 }
              : { status: "behind", commitsBehind: 3 },
          )
        : null,
      updateAvailable: null,
      updateStatusCheckBanner: checkFailure,
    },
  };
}

function gitUpdate(git: NonNullable<NonNullable<UpdateScheduleState["install"]>["git"]>) {
  return {
    updateSchedule: { channel: "dev", autoEnabled: false, install: { kind: "git", git } },
    updateAvailable: null,
  } satisfies NonNullable<UpdatesViewOverrides["update"]>;
}

type Campaign = NonNullable<UpdateScheduleState["campaign"]>;
function waitingUpdate(campaign: Pick<Campaign, "forceAtMs"> & Partial<Campaign>) {
  return {
    updateSchedule: {
      channel: "dev",
      autoEnabled: true,
      install: { kind: "git" },
      target: {
        kind: "git",
        upstreamRef: "origin/main",
        upstreamSha: "a".repeat(40),
        commitsBehind: 3,
      },
      campaign: {
        id: "campaign-1",
        state: "waiting-for-idle",
        announcedAtMs: 1_000,
        updatedAtMs: 1_000,
        ...campaign,
      },
    },
    updateAvailable: null,
  } satisfies NonNullable<UpdatesViewOverrides["update"]>;
}

describe("renderUpdates", () => {
  it.each([
    ["available", {}, "2026.8.2 is available", "Update and restart"],
    [
      "current",
      {
        updateSchedule: { channel: "stable", autoEnabled: false, install: { kind: "package" } },
        updateAvailable: null,
      },
      "Up to date",
      "Update anyway",
    ],
  ] as const)("names the %s state and its action", (status, update, title, action) => {
    renderUpdates({ update });
    expect(now().querySelector(".updates-event__title")?.textContent).toBe(title);
    expect(button("Check for updates", now())?.disabled).toBe(false);
    const lead = button(action, now());
    expect(lead?.disabled).toBe(false);
    expect(lead?.classList.contains("primary")).toBe(status === "available");
    if (status === "current") {
      expect(now().textContent).toContain("2026.8.1 is the latest Stable release.");
    }
  });

  it.each([
    { canAdmin: false, refreshing: false, title: "Admin access required." },
    { canAdmin: true, refreshing: true, title: "Checking for updates…" },
  ])("explains a disabled retry as $title", ({ canAdmin, refreshing, title }) => {
    renderUpdates({
      canAdmin,
      canUpdate: canAdmin,
      update: { updateRun: failedRun(), updateStatusRefreshing: refreshing },
    });
    const retry = button("Retry update")!;
    expect(retry.disabled).toBe(true);
    expect(retry.title).toBe(title);
  });

  it.each(["Update and restart", "Retry update"])(
    "dispatches %s to the latest handler without replacing the button",
    (label) => {
      const initial = vi.fn(async () => undefined);
      const replacement = vi.fn(async () => undefined);
      const [handler, setHandler] = createRoot((dispose) => {
        onTestFinished(dispose);
        return createSignal<() => Promise<void>>(() => initial);
      });
      const update = label === "Retry update" ? { updateRun: failedRun() } : undefined;
      mountUpdates(
        merge(createProps({ update }), {
          get onUpdateNow() {
            return handler();
          },
        }),
      );
      const retained = button(label)!;

      setHandler(() => replacement);
      flush();
      expect(button(label)).toBe(retained);
      retained.click();

      expect(initial).not.toHaveBeenCalled();
      expect(replacement).toHaveBeenCalledOnce();
    },
  );

  it.each([
    {
      name: "checking",
      props: { update: { updateStatusRefreshing: true } },
      title: "Checking for updates…",
      update: { disabled: true, title: "Checking for updates…", label: "Update and restart" },
    },
    {
      name: "updating while checking",
      props: { updateBusy: true, update: { updateStatusRefreshing: true } },
      title: "2026.8.2 is available",
      update: { disabled: true, title: "", label: "Updating…" },
    },
    {
      name: "failed check with update",
      props: { update: { updateStatusCheckBanner: checkFailure } },
      title: checkFailure.text,
      update: { disabled: false, title: "", label: "Update and restart" },
    },
    ...(["behind", "diverged"] as const).map((status) => ({
      name: `failed check with ${status} checkout`,
      props: checkProps(status),
      title: checkFailure.text,
      update: { disabled: false, title: "", label: "Update and restart" },
    })),
    {
      name: "failed check without update",
      props: checkProps(),
      title: checkFailure.text,
      update: {
        disabled: true,
        title: "Select Check for updates when available. The check must succeed first.",
        label: "Update anyway",
      },
    },
  ])("distinguishes $name", ({ props, title, update: expected }) => {
    const onCheckStatus = vi.fn(async () => true);
    renderUpdates({ ...props, onCheckStatus });
    expect(now().querySelector(".updates-event__title")?.textContent).toBe(title);
    const update = button(expected.label, now());
    expect(update).toMatchObject({ disabled: expected.disabled, title: expected.title });
    if (props.update?.updateStatusCheckBanner) {
      expect(now().dataset.tone).toBe("warn");
      const check = button("Check for updates", now())!;
      expect(check.disabled).toBe(false);
      expect(container.querySelectorAll(".updates-check")).toHaveLength(1);
      check.click();
      expect(onCheckStatus).toHaveBeenCalledOnce();
    }
  });

  it("keeps a restart in progress visible while updating", () => {
    renderUpdates({
      updateBusy: true,
      update: { updateStatusBanner: { tone: "info", text: restartPending } },
    });
    expect(container.textContent).toContain(restartPending);
    expect(button("Updating…")?.disabled).toBe(true);
  });

  it.each([false, true])(
    "keeps a previous update failure visible during a check (pending: %s)",
    (statusChecking) => {
      renderUpdates({
        update: {
          updateStatusRefreshing: statusChecking,
          updateStatusBanner: { tone: "danger", text: "Couldn’t update OpenClaw. build failed" },
          updateStatusCheckBanner: statusChecking ? null : checkFailure,
        },
      });
      expect(now().textContent).toContain("Couldn’t update OpenClaw. build failed");
      if (!statusChecking) {
        expect(now().textContent).toContain(checkFailure.text);
      }
    },
  );

  it.each(["ios", "waiting"])(
    "keeps Gateway updates without an advertised device updater: %s",
    (host) => {
      const nativeDeviceSettings = nativeSettings(
        host === "ios" ? createIosNativeDeviceSettingsSnapshot() : null,
      );
      const props = createProps({ nativeDeviceSettings });
      mountUpdates(props);
      expect(container.textContent).not.toMatch(
        /This Mac|This iPhone|This device|App version|Check for updates automatically/,
      );
      expect(text("Running")).toContain("OpenClaw 2026.8.1");
      button("Update and restart")!.click();
      expect(props.onUpdateNow).toHaveBeenCalledOnce();
      expect(nativeDeviceSettings.checkForUpdates).not.toHaveBeenCalled();
    },
  );

  it("keeps Mac updater controls native and available independently of Gateway admin access", async () => {
    const nativeListeners = new Set<Parameters<NativeDeviceSettingsCapability["subscribe"]>[0]>();
    const snapshot = createNativeDeviceSettingsSnapshot();
    const nativeDeviceSettings = {
      ...nativeSettings(snapshot),
      snapshot,
      subscribe: (listener) => {
        nativeListeners.add(listener);
        return () => {
          nativeListeners.delete(listener);
        };
      },
    } satisfies NativeDeviceSettingsCapability;
    const props = createProps({ nativeDeviceSettings, canAdmin: false, configBusy: true });
    mountUpdates(props);
    expect(container.textContent).toContain("This Mac");
    expect(row("App version").textContent).toContain("2026.9.3 (build 42)");
    expect(toggle("Check for updates automatically").hasAttribute("aria-disabled")).toBe(false);
    setToggle("Check for updates automatically", false);
    expect(nativeDeviceSettings.set).toHaveBeenCalledWith(
      "updates.automatic",
      false,
      expect.any(Function),
    );
    nativeDeviceSettings.snapshot = {
      ...nativeDeviceSettings.snapshot,
      device: { ...nativeDeviceSettings.snapshot.device, appVersion: "2026.9.4", appBuild: "43" },
      updates: {
        ...nativeDeviceSettings.snapshot.updates,
        available: false,
        unavailableReason: "Updater is not bundled",
      },
    };
    for (const listener of nativeListeners) {
      listener(nativeDeviceSettings.snapshot);
    }
    flush();
    await waitForSolid(() =>
      expect(row("App version").textContent).toContain("2026.9.4 (build 43)"),
    );
    expect(row("App updates unavailable").textContent).toContain("Updater is not bundled");
    expect(container.textContent).not.toContain("Check for updates automatically");
    renderUpdates();
    await waitForSolid(() => expect(container.textContent).not.toContain("This Mac"));
  });

  it("shows the running build and retains policy controls across a config refresh", () => {
    const onAutomaticUpdatesChange = vi.fn();
    renderUpdates({ onAutomaticUpdatesChange });
    expect(text("Running")).toContain("OpenClaw 2026.8.1");
    expect(row("Running").querySelector("code")?.title).toBe(
      "0123456789abcdef0123456789abcdef01234567",
    );
    expect(text("Installed as")).toContain("Package");
    const beta = row("Release channel").querySelector<HTMLInputElement>('input[value="beta"]')!;
    const automatic = setToggle("Automatic updates", true);
    expect(onAutomaticUpdatesChange).toHaveBeenCalledWith(true);
    renderUpdates({
      configObject: { update: { channel: "beta", auto: { enabled: true } } },
    });
    expect(toggle("Automatic updates")).toBe(automatic);
    expect(row("Release channel").querySelector('input[value="beta"]')).toBe(beta);
    expect(automatic.checked).toBe(true);
    expect(beta.checked).toBe(true);
  });

  it("keeps the current state and policy when the update history read fails, then retries it", async () => {
    const failing = createDeferred<{ runs: [] }>();
    const retried = createDeferred<{ runs: [] }>();
    const request = vi.fn(() => (request.mock.calls.length === 1 ? failing : retried).promise);
    renderUpdates({ historyClient: { request } as never });
    expect(now().querySelector(".updates-event__title")?.textContent).toBe("2026.8.2 is available");
    expect(toggle("Automatic updates")).toBeDefined();
    failing.reject(new Error("Request failed"));
    await waitForSolid(() =>
      expect(container.textContent).toContain("Couldn’t load recent updates."),
    );
    expect(now().querySelector(".updates-event__title")?.textContent).toBe("2026.8.2 is available");
    expect(toggle("Automatic updates")).toBeDefined();
    button("Retry")!.click();
    retried.resolve({ runs: [] });
    await waitForSolid(() =>
      expect(container.textContent).not.toContain("Couldn’t load recent updates."),
    );
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("lists the current failed run in the full history", async () => {
    const run = failedRun();
    await renderHistoryEntry(run, { current: true, full: true });
    expect(container.textContent).not.toContain("No updates recorded yet.");
  });

  it.each([
    { full: false, extra: " Then verify the plugin is enabled." },
    { full: true, extra: "" },
    { full: true, extra: " Then verify the plugin is enabled." },
  ])(
    "keeps a failed run's requested tag and recovery advice ($full, $extra)",
    async ({ full, extra }) => {
      const target = "v2026.12.3-rc.7";
      const nextAction = "Retry Example Plugin from Settings.";
      const message = nextAction + extra;
      const run = createUpdateRunFixture({
        status: "failed",
        phase: "finished",
        target: { tag: target },
        origin: { nextAction },
        steps: [
          {
            step: "plugins",
            status: "failed",
            failureFacts: [{ check: "plugins", code: "plugin-maintenance-retry", message }],
          },
        ],
      });
      const entry = await renderHistoryEntry(run, { current: true, full });
      expect.soft(entry.querySelector(".updates-event__title")?.textContent).toContain(target);
      expect.soft(entry.textContent).toContain(message);
    },
  );

  it.each([false, true])(
    "explains a shared installation blocker in the timeline (full: %s)",
    async (full) => {
      const run = createUpdateRunFixture({
        status: "failed",
        phase: "finished",
        reason: "runtime-artifact-publication",
        origin: { nextAction: "Run openclaw triage to diagnose and repair the failed update." },
        steps: [
          {
            step: "runtime-artifact-publication",
            status: "failed",
            detail: "Exit code: 1; Cannot replace [redacted-path]; update-failed",
            failureFacts: [
              'Gateway "rescue" still uses this installation.',
              "Stop that Gateway, retry the update, then start it again.",
            ].map((message) => ({
              check: "shared-install-gateway",
              code: "runtime-artifact-publication",
              message,
            })),
          },
        ],
      });
      const entry = await renderHistoryEntry(run, { current: true, full });
      const explanation = entry.querySelector(".updates-event__body")!;
      expect(explanation.textContent).toContain('Gateway "rescue" still uses this installation');
      expect(explanation.textContent).toMatch(/Stop that Gateway.*retry the update.*start it/);
      expect(explanation.closest("details")).toBeNull();
      expect(explanation.textContent).not.toContain("runtime-artifact-publication");
      const primaryText = [...entry.querySelectorAll("p")]
        .filter((paragraph) => !paragraph.closest("details"))
        .map((paragraph) => paragraph.textContent)
        .join(" ");
      expect(primaryText).not.toContain("openclaw triage");
      const details = entry.querySelector("details")!;
      expect(details.textContent).toContain("Cannot replace [redacted-path]");
      expect(details.open).toBe(false);
    },
  );

  it.each([false, true])(
    "keeps cleanup warnings and command output separate from a failure (full: %s)",
    async (full) => {
      const raw = "npm warn old package";
      const run = createUpdateRunFixture({
        status: "failed",
        phase: "finished",
        reason: "update-failed",
        origin: { nextAction: raw },
        steps: [
          { step: "staging", status: "failed", failureFacts: [{ check: "npm", code: "ENOSPC" }] },
          { step: "warning:cleanup", status: "completed", detail: "Temporary files remain." },
        ],
      });
      const entry = await renderHistoryEntry(run, { current: true, full });
      const summary = entry.querySelector("p.updates-event__body")?.textContent;
      expect(summary).toContain("disk");
      expect(summary).not.toMatch(/npm warn|ENOSPC|Temporary files/);
      expect(entry.querySelector("aside")?.textContent).toContain("Temporary files remain.");
      const output = entry.querySelector(".updates-output pre")?.textContent;
      expect(output).toContain(raw);
      expect(output).toContain("ENOSPC");
    },
  );

  it("keeps a previous plugin retry in the recorded output when the restart also failed", async () => {
    const message = "Retry plugin maintenance separately.";
    const run = createUpdateRunFixture({
      status: "failed",
      phase: "finished",
      reason: "post-update-failed",
      steps: [
        {
          step: "plugins",
          status: "failed",
          failureFacts: [{ check: "plugins", code: "plugin-maintenance-retry", message }],
        },
        { step: "restarting", status: "failed" },
      ],
    });
    const entry = await renderHistoryEntry(run, { current: false, full: true });
    expect(entry.querySelector("aside")?.textContent).toContain("Plugin maintenance also failed.");
    expect(entry.querySelector("aside")?.textContent).not.toContain(message);
    expect(entry.querySelector(".updates-output pre")?.textContent).toContain(message);
  });

  it("keeps the full warning available on a successful update", async () => {
    const detail = "openclaw: SECURITY WARNING: Node.js 26.12.1 …\nOther diagnostic";
    const entry = await renderHistoryEntry(
      createUpdateRunFixture({
        status: "succeeded",
        phase: "finished",
        steps: [{ step: "warning:startup", status: "completed", detail }],
      }),
      { full: true },
    );
    expect(entry.querySelector("aside")?.textContent).toContain("Node.js security warning");
    expect(entry.querySelector(".updates-output summary")?.textContent).toBe("Update output");
    expect(entry.querySelector(".updates-output pre")?.textContent).toContain(detail);
  });

  it("warns about a follow-up step that failed after core updated", async () => {
    const run = createUpdateRunFixture({
      status: "succeeded",
      phase: "finished",
      after: { version: "2026.9.2" },
      origin: { nextAction: "Run openclaw update plugins." },
      steps: [
        { step: "requested", status: "completed" },
        {
          step: "plugins",
          status: "failed",
          detail: "discord: install failed",
          failureFacts: [
            {
              check: "plugins",
              code: "plugin-maintenance-retry",
              message: "Run openclaw update plugins.",
            },
          ],
        },
      ],
    });
    const entry = await renderHistoryEntry(run);
    expect(entry.dataset.tone).toBe("warn");
    expect(entry.querySelector(".updates-event__title")?.textContent).toBe(
      "Updated to 2026.9.2, but some plugins need attention",
    );
    expect(entry.querySelector(".updates-event__body")?.textContent).toBe(
      "Run openclaw update plugins.",
    );
    expect(entry.textContent!.split("Run openclaw update plugins.")).toHaveLength(2);
    expect(entry.textContent).toContain("discord: install failed");
    expect(container.querySelector('a[href="?tab=history"]')?.textContent).toBe("Show all updates");
  });

  it.each(["succeeded", "skipped"] as const)(
    "leads a follow-up with its retry once when the core update %s",
    async (status) => {
      const retry =
        "enterpret and linear want new permissions: run `openclaw plugins update enterpret linear` to review and approve.";
      const run = createUpdateRunFixture({
        status,
        reason: status === "skipped" ? "already-current" : null,
        phase: "finished",
        after: { version: "2026.9.2" },
        steps: [
          { step: "requested", status: "completed" },
          {
            step: "plugins",
            status: "failed",
            failureFacts: [{ check: "plugins", code: "plugin-maintenance-retry", message: retry }],
          },
        ],
      });
      const entry = await renderHistoryEntry(run);
      expect(entry.dataset.tone).toBe("warn");
      expect(entry.querySelector(".updates-event__body")?.textContent).toBe(retry);
      expect(entry.textContent!.split(retry)).toHaveLength(2);
      expect(entry.textContent).not.toContain("plugin-maintenance-retry");
      if (status === "succeeded") {
        expect(entry.querySelector(".updates-output")).toBeNull();
      }
    },
  );

  it("keeps the update action beside a saved failure the serving Gateway moved past", () => {
    renderUpdates({
      update: {
        updateRun: createUpdateRunFixture({
          status: "failed",
          phase: "finished",
          reason: "build-failed",
          verification: { serviceRunning: true, runningVersion: "2026.7.9" },
        }),
      },
    });
    expect(now().querySelector(".updates-event__title")?.textContent).toBe("2026.8.2 is available");
    expect(now().textContent).toContain("Last update run failed (build-failed)");
    expect(button("Update and restart", now())).toBeDefined();
    expect(container.textContent).not.toContain("Retry update");
  });

  it("reports a configless extended-stable package install by the Gateway channel and gates auto-apply", () => {
    renderUpdates({
      configObject: { update: { auto: { enabled: true } } },
      update: {
        updateSchedule: {
          channel: "extended-stable",
          autoEnabled: true,
          install: { kind: "package" },
        },
        updateAvailable: null,
      },
    });

    expect(row("Release channel").querySelector("input:checked")).toMatchObject({
      value: "extended-stable",
    });
    expect(now().textContent).toContain("2026.8.1 is the latest Extended stable release.");
    const automatic = automaticUpdatesControl().toggle;
    expect(automatic.checked).toBe(false);
    expect(automatic.hasAttribute("disabled")).toBe(true);
    expect(row("Automatic updates").textContent).toContain("never installs them automatically");
  });

  it("fills in the installed owner in place when the Gateway connects", () => {
    renderUpdates({
      connected: false,
      canUpdate: false,
      update: { updateSchedule: null, updateAvailable: null },
    });
    const installed = row("Installed as");
    expect(installed.textContent).toContain("n/a");
    expect(now().textContent).toContain("Reconnecting to the Gateway");
    const owner = {
      schemaVersion: 1,
      owner: "macos-app",
      displayName: "OpenClaw.app",
      updateHint: "Update OpenClaw.app to update this Gateway.",
    } as const;
    renderUpdates({
      update: {
        updateSchedule: { channel: "stable", autoEnabled: false, install: { kind: "host", owner } },
        updateAvailable: null,
      },
    });
    expect(row("Installed as")).toBe(installed);
    expect(installed.textContent).toContain(owner.displayName);
    expect(now().dataset.tone).toBe("quiet");
    expect(now().querySelector(".updates-event__title")?.textContent).toBe(
      "Managed by OpenClaw.app",
    );
    expect(now().textContent).toContain(owner.updateHint);
    expect(now().querySelector("button")).toBeNull();
    expect(toggle("Automatic updates")).toBeNull();
  });

  it("explains host ownership without an owner record and keeps failures visible", () => {
    const updateSchedule = {
      channel: "stable",
      autoEnabled: false,
      install: { kind: "host" },
    } as const;
    renderUpdates({ update: { updateSchedule, updateAvailable: null } });
    expect(text("Installed as")).toContain("Host-managed");
    expect(now().textContent).toContain("Managed by your host");
    expect(now().textContent).toContain(
      "Update this Gateway through the app or host that runs it.",
    );
    renderUpdates({ update: { updateSchedule, updateStatusCheckBanner: checkFailure } });
    expect(now().textContent).toBe(checkFailure.text);
    expect(now().dataset.tone).toBe("warn");
    renderUpdates({ update: { updateSchedule, updateRun: failedRun() } });
    expect(now().dataset.tone).toBe("danger");
    expect(button("Retry update")?.disabled).toBe(true);
  });

  it.each([
    [undefined, "n/a"],
    [{ kind: "unknown" }, "Unknown"],
    [{ kind: "immutable" }, "Immutable release"],
  ] as const)("keeps status unavailable for %j without an update", (install, label) => {
    renderUpdates({
      canUpdate: false,
      update: {
        updateSchedule: { channel: "stable", autoEnabled: false, install },
        updateAvailable: null,
      },
    });
    expect(text("Installed as")).toContain(label);
    expect(now().querySelector(".updates-event__title")?.textContent).toBe(
      "Update status unavailable",
    );
  });

  it.each([
    ["dev", "package", true],
    ["dev", "git", false],
    ["stable", "package", false],
  ] as const)("gates automatic %s updates for %s installs", (channel, installKind, disabled) => {
    renderUpdates({
      configObject: { update: { channel, auto: { enabled: false } } },
      update: {
        updateSchedule: {
          channel,
          autoEnabled: false,
          install: { kind: installKind },
        },
      },
    });

    const automatic = automaticUpdatesControl();
    expect(automatic.toggle.hasAttribute("disabled")).toBe(disabled);
    if (disabled) {
      expect(automatic.row.textContent).toContain(
        "Automatic dev updates require a source (git) install. This install is a package install — use stable or beta for automatic updates.",
      );
    } else {
      expect(automatic.row.textContent?.trim()).toBe("Automatic updates");
    }
  });

  it("keeps the waiting timer mounted and retries a declined hold", async () => {
    const holding = createDeferred<boolean>();
    const onHoldUpdate = vi.fn().mockReturnValueOnce(holding.promise).mockResolvedValue(true);
    const props = createProps({
      update: waitingUpdate({ forceAtMs: 762_000 }),
      onHoldUpdate,
    });
    mountUpdates(props);

    const timer = now().querySelector("[role='timer']");
    expect(timer?.getAttribute("aria-live")).toBe("off");
    expect(timer?.textContent).toContain("Waiting for active work · forced update in 12:41");
    mountUpdates({ ...props, nowMs: 61_000 });
    expect(now().querySelector("[role='timer']")).toBe(timer);
    expect(timer?.textContent).toContain("Waiting for active work · forced update in 11:41");
    const hold = button("Hold 1 h", now())!;
    hold.click();
    await waitForSolid(() => expect(hold.disabled).toBe(true));
    hold.click();
    expect(onHoldUpdate).toHaveBeenCalledOnce();
    expect(now().querySelector("[role='timer']")).toBe(timer);
    holding.resolve(false);
    await waitForSolid(() => expect(hold.disabled).toBe(false));
    expect(button("Hold 1 h", now())).toBe(hold);
    hold.click();
    expect(onHoldUpdate).toHaveBeenCalledTimes(2);
    await waitForSolid(() => expect(hold.disabled).toBe(false));
  });

  it("keeps a replacement campaign usable while a retired hold settles", async () => {
    const retired = createDeferred<boolean>();
    const current = createDeferred<boolean>();
    const onHoldUpdate = vi
      .fn()
      .mockReturnValueOnce(retired.promise)
      .mockReturnValueOnce(current.promise);
    renderUpdates({ update: waitingUpdate({ forceAtMs: 762_000 }), onHoldUpdate });
    const hold = button("Hold 1 h", now())!;
    hold.click();
    await waitForSolid(() => expect(hold.disabled).toBe(true));

    renderUpdates({
      update: waitingUpdate({ id: "campaign-2", forceAtMs: 762_000 }),
      onHoldUpdate,
    });
    const replacement = button("Hold 1 h", now())!;
    expect(replacement.disabled).toBe(false);
    retired.resolve(false);
    await retired.promise;
    await waitForSolid(() => expect(replacement.disabled).toBe(false));
    replacement.click();
    expect(onHoldUpdate).toHaveBeenCalledTimes(2);
    await waitForSolid(() => expect(replacement.disabled).toBe(true));
    current.resolve(false);
    await waitForSolid(() => expect(replacement.disabled).toBe(false));
  });

  it("shows held campaign timing and hides the one-shot hold action", () => {
    const props = createProps({
      update: waitingUpdate({ forceAtMs: 961_000, holdUntilMs: 61_000 }),
    });
    mountUpdates(props);

    expect(now().textContent).toContain("Update held · resumes in 1:00");
    expect(button("Hold 1 h")).toBeUndefined();
    mountUpdates({ ...props, nowMs: 31_000 });
    expect(now().textContent).toContain("Update held · resumes in 0:30");
    mountUpdates({ ...props, nowMs: 61_000 });
    expect(now().textContent).toContain("Waiting for active work · forced update in 15:00");
    expect(button("Hold 1 h", now())).toBeDefined();

    renderUpdates({
      update: {
        ...waitingUpdate({ forceAtMs: 961_000, holdUntilMs: 500 }),
        heldUpdateCampaignId: "campaign-1",
      },
    });
    expect(button("Hold 1 h")).toBeUndefined();
  });

  it.each([
    undefined,
    { kind: "git", upstreamRef: "origin/release", upstreamSha: "a".repeat(40), commitsBehind: 3 },
  ] as const)("shows only the installed Git kind with target %j", (target) => {
    renderUpdates({
      update: {
        updateSchedule: { channel: "stable", autoEnabled: false, install: { kind: "git" }, target },
        updateAvailable: null,
      },
    });
    if (target) {
      expect(now().querySelector(".updates-event__title")?.textContent).toBe(
        "3 new commits on release",
      );
    }
    expect(row("Installed as").querySelector(".settings-row__control")?.textContent).toBe(
      "Git checkout",
    );
  });

  it("names the release when a Git checkout on Stable is current", () => {
    renderUpdates({
      update: {
        updateSchedule: {
          channel: "stable",
          autoEnabled: false,
          install: { kind: "git", git: { status: "current" } },
        },
        updateAvailable: null,
      },
    });
    expect(now().textContent).toContain("2026.8.1 is the latest Stable release.");
    expect(now().textContent).not.toContain("No new commits");
  });

  it.each([
    [{ status: "current" }, "Up to date"],
    [{ status: "behind", commitsBehind: 3 }, "3 new commits on main"],
    [{ status: "ahead", commitsAhead: 2 }, "2 commits ahead of tracked upstream"],
    [{ status: "diverged", commitsAhead: 1, commitsBehind: 3 }, "Diverged · 1 ahead, 3 behind"],
    [
      { status: "unavailable", reason: "fetch-failed" },
      "Couldn’t check the update source. Try again.",
    ],
  ] as const)("renders %j git status as the current state", (git, title) => {
    renderUpdates({
      configObject: { update: { channel: "dev" } },
      update: gitUpdate(git),
    });

    expect(now().querySelector(".updates-event__title")?.textContent).toBe(title);
    expect(row("Installed as").querySelector(".settings-row__control")?.textContent).toBe(
      "Git checkout",
    );
  });

  it.each([
    { status: "succeeded", reason: null, recovery: false, reconciled: false },
    { status: "failed", reason: "build-failed", recovery: true, reconciled: false },
    { status: "skipped", reason: "dirty", recovery: true, reconciled: false },
    {
      status: "skipped",
      reason: "external-supervisor-update-required",
      recovery: false,
      reconciled: false,
    },
    { status: "failed", reason: "abandoned", recovery: false, reconciled: true },
  ] as const)(
    "gates durable $status/$reason recovery with reconciled=$reconciled",
    ({ status, reason, recovery, reconciled }) => {
      const onUpdateNow = vi.fn();
      renderUpdates({
        update: {
          updateRun: createUpdateRunFixture({
            phase: "finished",
            status,
            finishedAtMs: 10,
            reason,
            steps: reconciled ? [{ step: "reconcile:acknowledged", status: "completed" }] : [],
          }),
        },
        onUpdateNow,
      });
      if (recovery) {
        expect(now().dataset.tone).toBe("danger");
        button("Retry update", now())!.click();
        expect(onUpdateNow).toHaveBeenCalledOnce();
        expect(now().textContent).toContain("openclaw triage");
      } else {
        expect(container.textContent).not.toContain("Retry update");
        expect(container.textContent).not.toContain("openclaw triage");
      }
    },
  );

  it("shows the stop-before-repair sequence when the installed Gateway resumed on retained state", () => {
    const run = createUpdateRunFixture({
      status: "failed",
      phase: "finished",
      reason: "post-update-failed",
      verification: {
        rollbackOutcome: { status: "failed", reason: "not restored" },
        recovery: { serviceRestartSafe: true, service: "healthy", version: "2026.12.1" },
      },
      origin: {
        nextAction: "Keep the snapshots, then run `openclaw --profile work update repair`.",
      },
      steps: [{ step: "installed gateway recovery admission", status: "completed", exitCode: 0 }],
    });
    renderUpdates({ update: { updateRun: run, diagnosableUpdateFailureId: run.runId } });
    expect(now().querySelector(".updates-event__body")?.textContent).toMatch(
      /couldn’t restore.*resumed using the retained state/,
    );
    expect(now().querySelector('[role="alert"] > p')?.textContent).toMatch(
      /Keep the recovery snapshots.*[Ss]top the Gateway through its service owner.*openclaw --profile work update repair/,
    );
  });

  it.each([
    { cause: "plugin-failed", primary: "Ask OpenClaw", text: "The discord plugin didn’t load" },
    { cause: "network", primary: "Retry update", text: "OpenClaw couldn’t download the update." },
  ] as const)("leads a $cause failure with $primary", ({ cause, primary, text: sentence }) => {
    const run = createUpdateRunFixture({
      status: "rolled-back",
      phase: "finished",
      reason: "post-update-failed",
      before: { version: "2026.8.1" },
      origin: { cause },
      verification: { rollbackOutcome: { status: "succeeded", reason: "restored" } },
      steps: [
        { step: "requested", status: "completed", startedAtMs: 0, endedAtMs: 1_000 },
        { step: "staging", status: "completed", startedAtMs: 1_000, endedAtMs: 20_000 },
        {
          step: "validating",
          status: "failed",
          startedAtMs: 20_000,
          endedAtMs: 26_000,
          failureFacts:
            cause === "plugin-failed"
              ? [{ check: "plugins", code: "plugin-load-failed", pluginId: "discord" }]
              : [{ check: "npm", code: "ECONNRESET" }],
        },
      ],
    });
    renderUpdates({
      update: { updateRun: run, diagnosableUpdateFailureId: run.runId },
    });
    expect(now().textContent).toContain(sentence);
    expect(now().textContent).toContain("OpenClaw went back to 2026.8.1.");
    const lead = now().querySelector<HTMLButtonElement>(".updates-actions .btn.primary");
    expect(lead?.textContent?.trim()).toBe(primary);
    expect(
      [...now().querySelectorAll('[data-step][data-status="failed"]')].map(
        (step) => (step as HTMLElement).dataset.step,
      ),
    ).toEqual(["check"]);
  });

  it.each([
    { reason: "external-supervisor-update-required", recovery: false },
    { reason: "already-current", recovery: false },
    { reason: "dirty", recovery: true },
  ])(
    "keeps the retained $reason sentinel outcome without false recovery",
    ({ reason, recovery }) => {
      const projected = projectUpdateSentinel({
        kind: "update",
        status: "skipped",
        ts: 10,
        stats: { reason },
      })!;
      renderUpdates({
        update: {
          updateStatusBanner: projected.banner,
          recordedUpdateAttempt: projected.attempt,
        },
      });

      expect(container.textContent).toContain(reason);
      expect(container.textContent?.includes("Retry update")).toBe(recovery);
      expect(container.textContent?.includes("openclaw triage")).toBe(recovery);
    },
  );

  it.each([
    ["fallback", "Review and submit the prefilled issue in your browser."],
    ["pending", "may have completed"],
  ] as const)(
    "renders a %s issue notice with only the applicable handoff link",
    (status, message) => {
      const run = failedRun();
      renderUpdates({
        update: {
          updateRun: run,
          reportableUpdateFailureId: run.runId,
          updateFailureReportNotice: {
            attemptId: run.runId,
            result:
              status === "fallback"
                ? {
                    status,
                    fallbackUrl: "https://github.com/openclaw/openclaw/issues/new?title=update",
                    message: "gh is not authenticated",
                  }
                : { status, message: "GitHub issue submission may have completed." },
          },
        },
      });

      const report = now().querySelector(".updates-report-notice")!;
      expect(report.textContent).toContain(message);
      if (status === "fallback") {
        expect(report.querySelector("a")?.getAttribute("href")).toContain("issues/new");
      } else {
        expect(report.querySelector("a")).toBeNull();
      }
    },
  );
});

import { expectDefined } from "@openclaw/normalization-core";
import { createComponent, createSignal, merge, Show } from "solid-js";
import { vi } from "vitest";
import type { NativeDeviceSettingsCapability } from "../../app/native-device-settings.ts";
import type { ApplicationUpdateOverlaySnapshot } from "../../app/overlays-types.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { flush } from "../../test-helpers/solid-settle.ts";
import type { UpdatesViewProps } from "./updates-types.ts";
import { Updates } from "./updates.tsx";

export type UpdatesViewOverrides = Partial<Omit<UpdatesViewProps, "update">> & {
  update?: Partial<ApplicationUpdateOverlaySnapshot>;
};

export function createUpdatesViewProps(overrides: UpdatesViewOverrides = {}): UpdatesViewProps {
  return {
    statusRead: null,
    captureCommandPresentation: () => ({
      retired: new Promise<void>(() => {}),
      isCurrent: () => true,
    }),
    configObject: { update: { channel: "stable", auto: { enabled: false } } },
    gatewayVersion: "2026.8.1",
    controlUiCommit: "0123456789abcdef0123456789abcdef01234567",
    connected: true,
    configBusy: false,
    canAdmin: true,
    canUpdate: true,
    canCheckStatus: true,
    canHoldUpdate: true,
    canReport: true,
    canDiagnose: true,
    updateBusy: false,
    nowMs: 1_000,
    onChannelChange: vi.fn(),
    onUpdateChecksChange: vi.fn(),
    onAutomaticUpdatesChange: vi.fn(),
    onAutomaticScheduleChange: vi.fn(),
    onUpdateNow: vi.fn(async () => undefined),
    onHoldUpdate: vi.fn(async () => true),
    onCheckStatus: vi.fn(async () => true),
    onReportFailure: vi.fn(async () => undefined),
    onDiagnoseFailure: vi.fn(),
    ...overrides,
    update: {
      updateSchedule: {
        channel: "stable",
        autoEnabled: false,
        install: { kind: "package" },
        target: { kind: "package", version: "2026.8.2" },
      },
      heldUpdateCampaignId: null,
      updateAvailable: {
        currentVersion: "2026.8.1",
        latestVersion: "2026.8.2",
        channel: "stable",
      },
      updateStatusBanner: null,
      updateStatusCheckBanner: null,
      recordedUpdateAttempt: null,
      updateRun: null,
      updateStatusRefreshing: false,
      reportableUpdateFailureId: null,
      diagnosableUpdateFailureId: null,
      updateFailureReportBusy: false,
      updateFailureReportNotice: null,
      updateRunning: false,
      updateCampaignStatusHydrated: true,
      updateReconciliationPending: false,
      updateRunAcknowledged: false,
      updateRunSeenBeforeRestart: false,
      updateRunLive: false,
      controlUiRefreshRequired: false,
      ...overrides.update,
    },
  };
}

type UpdatesPageProps = Parameters<typeof Updates>[0];

export function createUpdatesViewDom() {
  const [current, publish] = createSignal<UpdatesPageProps | undefined>(undefined, {
    equals: false,
  });
  const view = mountSolid(() =>
    createComponent(Show, {
      get when() {
        return current() !== undefined;
      },
      children: (_present: unknown) =>
        createComponent(
          Updates,
          merge(() => current()!),
        ),
    }),
  );
  const row = (title: string) =>
    expectDefined(
      view
        .queryAllByText(title, { selector: ".settings-row__title" })[0]
        ?.closest<HTMLElement>(".settings-row"),
      `Missing settings row: ${title}`,
    );
  /** The timeline's first event: the current state and its actions. */
  const now = () =>
    expectDefined(
      view.container.querySelector<HTMLElement>(".updates-timeline > .updates-event"),
      "Missing current update state",
    );
  const button = (label: string, root: ParentNode = view.container) =>
    [...root.querySelectorAll<HTMLButtonElement>("button")].find(
      (candidate) => candidate.textContent?.trim() === label,
    );
  return {
    container: view.container,
    row,
    now,
    button,
    automaticUpdatesControl: () => {
      const automaticRow = row("Automatic updates");
      return {
        row: automaticRow,
        toggle: expectDefined(
          automaticRow.querySelector<HTMLInputElement>('input[role="switch"]'),
          "Missing automatic updates control",
        ),
      };
    },
    mountUpdates: (props: UpdatesPageProps) => {
      publish(props);
      flush();
    },
  };
}

export function nativeSettings(snapshot: NativeDeviceSettingsCapability["snapshot"]) {
  return {
    snapshot,
    initialSnapshot: Promise.resolve(snapshot),
    subscribe: () => () => undefined,
    set: vi.fn<NativeDeviceSettingsCapability["set"]>((_key, _value, onSettled) =>
      Promise.resolve(onSettled?.()),
    ),
    requestPermission: vi.fn(),
    openSystemSettings: vi.fn(),
    openPanel: vi.fn(),
    checkForUpdates: vi.fn(),
    setupChromeExtension: vi.fn(),
    refresh: vi.fn(),
    dispose: vi.fn(),
  } satisfies NativeDeviceSettingsCapability;
}

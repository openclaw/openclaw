/* @vitest-environment jsdom */

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import type { UpdateAvailable, UpdateScheduleState } from "../api/types.ts";
import { findButton } from "../test-helpers/dom-probe.ts";
import { getRenderedModalDialog, installDialogPolyfill } from "../test-helpers/modal-dialog.ts";
import { restorePropertyDescriptor } from "../test-helpers/property-descriptor.ts";
import { flush, waitForSolid } from "../test-helpers/solid-settle.ts";
import { createUpdateRunFixture } from "../test-helpers/update-run.ts";
import { flushMicrotasks, type RequestFn } from "./overlays-access.test-support.ts";
import { createApplicationOverlays } from "./overlays.ts";
import { confirmAndStartUpdateRuntime } from "./update-confirmation.runtime.tsx";
import {
  createUpdateProgressWatcher,
  type ConfirmAndStartUpdateParams,
  type UpdateProgress,
} from "./update-confirmation.ts";
import { updateRunHarness } from "./update-run.test-support.ts";

function makeProgress(overrides: Partial<UpdateProgress> = {}): UpdateProgress {
  return {
    run: null,
    busy: false,
    connected: true,
    restartScheduled: false,
    live: true,
    failure: null,
    ...overrides,
  };
}

function createProgressStream(initial: Partial<UpdateProgress> = {}) {
  let emit: ((progress: UpdateProgress) => void) | null = null;
  let stopped = false;
  const stopWatching = vi.fn(() => {
    stopped = true;
  });
  return {
    stopWatching,
    get stopped() {
      return stopped;
    },
    watchUpdateProgress: (listener: (progress: UpdateProgress) => void) => {
      emit = listener;
      listener(makeProgress(initial));
      return stopWatching;
    },
    async push(next: Partial<UpdateProgress>) {
      emit?.(makeProgress(next));
      await Promise.resolve();
      flush();
    },
  };
}

const UPDATE_AVAILABLE: UpdateAvailable = {
  channel: "stable",
  currentVersion: "1.0.0",
  latestVersion: "2.0.0",
};
const GIT_AVAILABLE: UpdateAvailable = {
  channel: "dev",
  currentVersion: "2026.9.5",
  latestVersion: "2026.9.5",
  currentSha: "a".repeat(40),
  upstreamSha: "b".repeat(40),
  repositoryUrl: "https://github.com/example/openclaw",
  commitsBehind: 3,
};

function gitSchedule(
  git: NonNullable<UpdateScheduleState["install"]>["git"],
  overrides: Partial<UpdateScheduleState> = {},
): UpdateScheduleState {
  return { channel: "dev", autoEnabled: false, install: { kind: "git", git }, ...overrides };
}

let restoreDialogPolyfill: () => void;
let originalWebkit: PropertyDescriptor | undefined;

function installNativeBridge(): ReturnType<typeof vi.fn> {
  const postMessage = vi.fn();
  Object.defineProperty(window, "webkit", {
    configurable: true,
    value: { messageHandlers: { openclawUpdate: { postMessage } } },
  });
  return postMessage;
}

function startUpdate(
  overrides: Partial<Omit<ConfirmAndStartUpdateParams, "startGatewayUpdate">> = {},
) {
  const startGatewayUpdate = vi.fn();
  const settled = confirmAndStartUpdateRuntime({
    isCurrentTarget: () => true,
    canStartNativeUpdate: () => true,
    startGatewayUpdate,
    updateAvailable: UPDATE_AVAILABLE,
    updateSchedule: null,
    viaNativeApp: false,
    ...overrides,
  });
  return { settled, startGatewayUpdate };
}

beforeEach(() => {
  restoreDialogPolyfill = installDialogPolyfill();
  originalWebkit = Object.getOwnPropertyDescriptor(window, "webkit");
});

it.each(["current", "unknown"] as const)(
  "warns that a %s Gateway may be reinstalled before confirmation",
  async (status) => {
    const { settled, startGatewayUpdate } = startUpdate({
      updateAvailable: null,
      updateSchedule:
        status === "current"
          ? { channel: "stable", autoEnabled: false, install: { kind: "package" } }
          : null,
    });
    const { dialog } = await getRenderedModalDialog(document.body);
    expect(dialog.textContent).toContain("The current version may be reinstalled.");
    expect(dialog.textContent).not.toContain("Installs the available update");
    findButton("Cancel").click();
    await settled;
    expect(startGatewayUpdate).not.toHaveBeenCalled();
  },
);

afterEach(() => {
  document.body.querySelector("openclaw-modal-dialog")?.dispatchEvent(new Event("modal-cancel"));
  document.body.replaceChildren();
  restoreDialogPolyfill();
  restorePropertyDescriptor(window, "webkit", originalWebkit);
});

it("refuses a native update without a live authority check", async () => {
  const postMessage = installNativeBridge();
  const { settled, startGatewayUpdate } = startUpdate({
    viaNativeApp: true,
    canStartNativeUpdate: undefined,
  });
  await getRenderedModalDialog(document.body);
  findButton("Update Mac app and restart").click();
  flush();
  expect(postMessage).not.toHaveBeenCalled();
  expect(startGatewayUpdate).not.toHaveBeenCalled();
  expect(document.querySelector('[role="alert"]')?.textContent).toContain(
    "You need admin access to change update settings or start an update.",
  );
  findButton("Cancel").click();
  await settled;
});

it.each([false, true])("routes a confirmed Mac update with bridge removed: %s", async (removed) => {
  const postMessage = installNativeBridge();
  const { settled, startGatewayUpdate } = startUpdate({ viaNativeApp: true });
  const { dialog } = await getRenderedModalDialog(document.body);
  expect(dialog.getAttribute("aria-label")).toBe("Update Mac app and restart?");
  if (removed) {
    Reflect.deleteProperty(window, "webkit");
  }
  findButton("Update Mac app and restart").click();
  await settled;
  if (removed) {
    expect(startGatewayUpdate).toHaveBeenCalledOnce();
    expect(postMessage).not.toHaveBeenCalled();
  } else {
    expect(postMessage).toHaveBeenCalledExactlyOnceWith({ type: "start-update" });
    expect(startGatewayUpdate).not.toHaveBeenCalled();
  }
});

it.each(["absent", "unavailable", "refreshed", "campaign", "moved campaign"] as const)(
  "shows coherent git revisions with %s comparison metadata",
  async (comparison) => {
    const campaign = comparison === "campaign" || comparison === "moved campaign";
    const refreshed = comparison === "refreshed" || campaign;
    const { settled } = startUpdate({
      updateAvailable: GIT_AVAILABLE,
      updateSchedule: refreshed
        ? gitSchedule(
            {
              status: "behind",
              currentSha: (comparison === "campaign" ? "a" : "c").repeat(40),
              upstreamSha: "d".repeat(40),
              repositoryUrl: "https://github.com/example/refreshed",
              commitsBehind: 1,
            },
            {
              target: {
                kind: "git",
                upstreamRef: "origin/main",
                upstreamSha: "b".repeat(40),
                commitsBehind: 6,
              },
              ...(campaign
                ? {
                    campaign: {
                      id: "campaign-1",
                      state: "waiting-for-idle" as const,
                      announcedAtMs: 1_000,
                      forceAtMs: 901_000,
                      updatedAtMs: 1_000,
                    },
                  }
                : {}),
            },
          )
        : comparison === "unavailable"
          ? gitSchedule(
              { status: "unavailable", reason: "fetch-failed", currentSha: "c".repeat(40) },
              {
                target: {
                  kind: "git",
                  upstreamRef: "origin/main",
                  upstreamSha: "d".repeat(40),
                  commitsBehind: 6,
                },
              },
            )
          : null,
    });
    const { modal } = await getRenderedModalDialog(document.body);
    expect(modal.querySelector(".exec-approval-command > div")?.textContent).toBe(
      comparison === "moved campaign"
        ? "v2026.9.5"
        : comparison === "refreshed"
          ? "Installed v2026.9.5 · 1 commit behind"
          : "Installed v2026.9.5 · 3 commits behind",
    );
    expect(
      [...modal.querySelectorAll(".update-git-revisions code")].map((code) => code.textContent),
    ).toEqual(
      comparison === "moved campaign"
        ? ["bbbbbbbb"]
        : comparison === "refreshed"
          ? ["cccccccc", "dddddddd"]
          : ["aaaaaaaa", "bbbbbbbb"],
    );
    expect(modal.querySelector(".update-git-revisions a")?.getAttribute("href")).toBe(
      comparison === "moved campaign"
        ? undefined
        : comparison === "refreshed"
          ? `https://github.com/example/refreshed/compare/${"c".repeat(40)}...${"d".repeat(40)}`
          : `https://github.com/example/openclaw/compare/${"a".repeat(40)}...${"b".repeat(40)}`,
    );
    expect(modal.textContent).not.toContain("a".repeat(40));
    findButton("Cancel").click();
    await settled;
  },
);

it.each([
  undefined,
  "https://gitlab.com/example/openclaw",
  "https://github.com.evil.invalid/example/openclaw",
  "https://example-user:example-password@github.com/example/openclaw",
  "javascript:alert(1)",
])("keeps revisions readable without a supported GitHub link: %s", async (repositoryUrl) => {
  const { settled } = startUpdate({
    updateAvailable: { ...GIT_AVAILABLE, repositoryUrl },
  });
  const { modal } = await getRenderedModalDialog(document.body);
  expect(modal.querySelectorAll(".update-git-revisions code")).toHaveLength(2);
  expect(modal.querySelector(".update-git-revisions a")).toBeNull();
  findButton("Cancel").click();
  await settled;
});

it.each<{
  version: string | null;
  cachedBehind?: number;
  git?: NonNullable<UpdateScheduleState["install"]>["git"];
  distance: string | null;
}>([
  { version: null, cachedBehind: 3, distance: "3 commits behind" },
  {
    version: "2026.8.1",
    cachedBehind: 246,
    git: { status: "behind", commitsBehind: 1 },
    distance: "1 commit behind",
  },
  {
    version: "2026.8.1",
    cachedBehind: 1,
    git: { status: "diverged", commitsAhead: 2, commitsBehind: 50 },
    distance: "50 commits behind",
  },
  {
    version: "2026.8.1",
    git: { status: "behind", commitsBehind: 50 },
    distance: "50 commits behind",
  },
  { version: "2026.9.3", cachedBehind: 246, git: { status: "current" }, distance: null },
])(
  "formats the git target from its current comparison: %j",
  async ({ version, cachedBehind, git, distance }) => {
    const { settled } = startUpdate({
      updateAvailable:
        version === null
          ? null
          : {
              channel: "dev",
              currentVersion: version,
              latestVersion: version,
              commitsBehind: cachedBehind,
            },
      updateSchedule: gitSchedule(git, {
        target:
          cachedBehind === undefined
            ? undefined
            : {
                commitsBehind: cachedBehind,
                kind: "git",
                upstreamRef: "origin/main",
                upstreamSha: "abc1234",
              },
      }),
    });
    const { modal } = await getRenderedModalDialog(document.body);
    if (version === null) {
      expect(modal.textContent).toContain(distance);
      expect(modal.querySelector(".update-git-revisions code")?.textContent).toBe("abc1234");
    } else if (distance) {
      expect(modal.textContent).toContain(`Installed v${version} · ${distance}`);
      expect(modal.textContent).not.toContain(`Available ${distance}`);
    } else {
      expect(modal.textContent).toContain(`v${version}`);
      expect(modal.textContent).not.toContain("246 commits behind");
      expect(modal.querySelector(".update-git-revisions")).toBeNull();
    }
    findButton("Cancel").click();
    await settled;
  },
);

it("keeps a repeated request from stacking a second confirmation or update", async () => {
  const first = startUpdate();
  const second = startUpdate();
  await getRenderedModalDialog(document.body);

  await second.settled;
  expect(document.body.querySelectorAll("openclaw-modal-dialog")).toHaveLength(1);
  expect(second.startGatewayUpdate).not.toHaveBeenCalled();

  findButton("Update and restart").click();
  await first.settled;
  expect(first.startGatewayUpdate).toHaveBeenCalledOnce();
});

it("shows a simple starting state until the progress report arrives", async () => {
  const drain = createDeferred();
  const accepted = createDeferred<{ runId: string }>();
  const progress = createDeferred<{ run: ReturnType<typeof createUpdateRunFixture> }>();
  const run = createUpdateRunFixture({ phase: "staging" });
  const request = vi.fn<RequestFn>(async (method) =>
    method === "update.run"
      ? accepted.promise
      : method === "update.runs.get"
        ? progress.promise
        : {},
  );
  const harness = updateRunHarness(request);
  const overlays = createApplicationOverlays(harness.gateway, {
    drainConfigWrites: () => drain.promise,
  });
  let operation: Promise<void> | undefined;
  const settled = confirmAndStartUpdateRuntime({
    isCurrentTarget: overlays.captureUpdateTarget(),
    startGatewayUpdate: () => {
      operation = overlays.runUpdate();
    },
    watchUpdateProgress: createUpdateProgressWatcher({ gateway: harness.gateway, overlays }),
    updateAvailable: UPDATE_AVAILABLE,
    updateSchedule: null,
    viaNativeApp: false,
  });
  try {
    const { modal } = await getRenderedModalDialog(document.body);
    findButton("Update and restart").click();
    await flushMicrotasks();
    flush();
    const starting = "Starting update…";
    expect.soft(modal.textContent).toContain(starting);
    expect(request.mock.calls.some(([method]) => method === "update.run")).toBe(false);
    drain.resolve();
    await waitForSolid(() =>
      expect(request.mock.calls.filter(([method]) => method === "update.run")).toHaveLength(1),
    );
    expect.soft(modal.textContent).toContain(starting);
    accepted.resolve({ runId: run.runId });
    await waitForSolid(() =>
      expect(request.mock.calls.some(([method]) => method === "update.runs.get")).toBe(true),
    );
    expect.soft(modal.textContent).toContain(starting);
    progress.resolve({ run });
    await operation;
    await waitForSolid(() =>
      expect(modal.querySelector("openclaw-update-run-view")).not.toBeNull(),
    );
    expect(modal.textContent).not.toContain(starting);
    expect(modal.querySelector(".update-run-view")?.getAttribute("data-run-id")).toBe(run.runId);
    findButton("Close").click();
    await settled;
  } finally {
    drain.resolve();
    accepted.resolve({ runId: run.runId });
    progress.resolve({ run });
    await operation;
    document.body.querySelector("openclaw-modal-dialog")?.dispatchEvent(new Event("modal-cancel"));
    await settled;
    overlays.dispose();
  }
});

it.each([
  {
    action: "Close",
    failure: "The update failed at install: ENOSPC: no space left on device, write.",
  },
  { action: "Review update", failure: "Read the recorded cause before retrying." },
])("keeps install failures visible until $action", async ({ action, failure }) => {
  const stream = createProgressStream();
  const onReviewUpdate = vi.fn();
  const { settled, startGatewayUpdate } = startUpdate({
    watchUpdateProgress: stream.watchUpdateProgress,
    ...(action === "Review update" ? { onReviewUpdate } : {}),
  });
  const { modal } = await getRenderedModalDialog(document.body);

  findButton("Update and restart").click();
  await Promise.resolve();
  expect(startGatewayUpdate).toHaveBeenCalledOnce();
  const updating = findButton("Updating…");
  expect(updating.disabled).toBe(true);
  expect(modal.textContent).toContain("Starting update…");

  await stream.push({ busy: true, connected: false });
  expect(modal.textContent).toContain("Reconnecting…");
  expect(modal.textContent).not.toContain("openclaw triage");
  expect(document.body.querySelector("openclaw-modal-dialog")).not.toBeNull();

  await stream.push({ failure });
  expect(modal.textContent).toContain(failure);
  if (action === "Review update") {
    await stream.push({
      failure,
      readError: "Couldn’t check for updates. timeout",
    });
    expect(modal.textContent).toContain(failure);
    expect(modal.textContent).toContain("Couldn’t check for updates. timeout");
  }
  expect(onReviewUpdate).not.toHaveBeenCalled();
  findButton(action).click();
  await settled;
  expect(stream.stopped).toBe(true);
  expect(onReviewUpdate).toHaveBeenCalledTimes(action === "Review update" ? 1 : 0);
});

it("does not show a supervisor command after an unrelated request failure and status refresh", async () => {
  const guidance = {
    version: 1 as const,
    action: "update" as const,
    name: "Example Fleet",
    command: "fleet update example",
  };
  const request = vi.fn<RequestFn>(async (method) => {
    if (method === "update.run") {
      throw new Error("Update request rejected: invalid parameters");
    }
    return method === "update.status" ? { externalSupervisorGuidance: guidance } : {};
  });
  const harness = updateRunHarness(request);
  const overlays = createApplicationOverlays(harness.gateway);
  try {
    await flushMicrotasks();
    const settled = confirmAndStartUpdateRuntime({
      isCurrentTarget: () => true,
      startGatewayUpdate: () => {
        void overlays.runUpdate();
      },
      watchUpdateProgress: createUpdateProgressWatcher({ gateway: harness.gateway, overlays }),
      onCheckStatus: () => overlays.refreshUpdateStatus(),
      updateAvailable: UPDATE_AVAILABLE,
      updateSchedule: null,
      viaNativeApp: false,
    });
    const { modal } = await getRenderedModalDialog(document.body);
    findButton("Update and restart").click();
    await flushMicrotasks();
    expect(modal.textContent).toContain("invalid parameters");
    findButton("Check status").click();
    await flushMicrotasks();
    expect(overlays.snapshot.externalSupervisorGuidance).toEqual(guidance);
    expect(modal.textContent).toContain("invalid parameters");
    expect(modal.querySelector(".external-supervisor-guidance")).toBeNull();
    findButton("Close").click();
    await settled;
  } finally {
    overlays.dispose();
  }
});

it("keeps the server success report visible across restart until the operator closes it", async () => {
  const stream = createProgressStream();
  const { settled } = startUpdate({ watchUpdateProgress: stream.watchUpdateProgress });
  await getRenderedModalDialog(document.body);
  findButton("Update and restart").click();
  const restarting = createUpdateRunFixture({ phase: "restarting" });
  await stream.push({ run: restarting, busy: true, connected: false });
  const view = document.body.querySelector("openclaw-update-run-view")!;
  await waitForSolid(() => expect(view.textContent).toContain("Gateway restarting…"));
  await stream.push({
    run: createUpdateRunFixture({
      phase: "finished",
      status: "succeeded",
      after: { version: "2026.9.2" },
      finishedAtMs: 10,
    }),
  });
  flush();
  expect(document.body.querySelector("openclaw-modal-dialog")).not.toBeNull();
  expect(view.querySelector(".update-run-view__report")?.textContent).toContain(
    "OpenClaw updated to 2026.9.2",
  );
  findButton("Close").click();
  await settled;
  expect(stream.stopped).toBe(true);
});

it.each([
  { connection: "unbroken", restartStep: "in_progress" },
  { connection: "dropped", restartStep: "in_progress" },
  { connection: "dropped", restartStep: "completed" },
] as const)(
  "reopens a $connection run with the matching restart copy (restart step $restartStep)",
  async ({ connection, restartStep }) => {
    let current = createUpdateRunFixture({
      runId: "run-1",
      phase: "activating",
      steps: [{ step: "activating", status: "in_progress" }],
    });
    const request = vi.fn<RequestFn>(async (method) =>
      method === "update.runs.get"
        ? { run: current }
        : method === "update.status"
          ? { activeRun: current }
          : {},
    );
    const harness = updateRunHarness(request);
    const selfUser = { id: "gateway-owner" };
    harness.update({ selfUser });
    const overlays = createApplicationOverlays(harness.gateway);
    const open = () =>
      confirmAndStartUpdateRuntime({
        isCurrentTarget: overlays.captureUpdateTarget(),
        existingRun: overlays.snapshot.updateRun!,
        startGatewayUpdate: vi.fn(),
        watchUpdateProgress: createUpdateProgressWatcher({ gateway: harness.gateway, overlays }),
        updateAvailable: UPDATE_AVAILABLE,
        updateSchedule: null,
        viaNativeApp: false,
      });
    const dismiss = () =>
      document.body
        .querySelector("openclaw-modal-dialog")
        ?.dispatchEvent(new Event("modal-cancel"));
    const headline = () => document.body.querySelector("openclaw-update-run-view h3")?.textContent;
    const publish = async (patch: Partial<typeof current>) => {
      current = createUpdateRunFixture({
        ...current,
        ...patch,
        updatedAtMs: current.updatedAtMs + 1,
      });
      harness.emitEvent("update.run.changed", current);
      await flushMicrotasks();
      flush();
    };
    const scheduled = "Restart scheduled · the Gateway is still running";
    let settled: Promise<void> | undefined;
    try {
      await overlays.refreshUpdateStatus();
      settled = open();
      await getRenderedModalDialog(document.body);
      if (connection === "dropped") {
        harness.update({ phase: "reconnecting", selfUser: undefined });
        harness.update({ phase: "connected", selfUser: undefined });
        await flushMicrotasks();
        harness.update({ selfUser });
        await flushMicrotasks();
      }
      dismiss();
      await settled;
      settled = open();
      await getRenderedModalDialog(document.body);
      await publish({
        phase: "restarting",
        steps: [
          { step: "activating", status: "completed" },
          { step: "restarting", status: restartStep },
        ],
      });
      await waitForSolid(() =>
        expect(headline()).toContain(
          connection === "dropped" ? "OpenClaw update in progress: restarting" : scheduled,
        ),
      );
      await publish({
        runId: "run-2",
        phase: "activating",
        steps: [{ step: "activating", status: "in_progress" }],
      });
      await waitForSolid(() => expect(overlays.snapshot.updateRun?.runId).toBe("run-2"));
      await publish({
        phase: "restarting",
        steps: [{ step: "restarting", status: "in_progress" }],
      });
      await waitForSolid(() => expect(headline()).toBe(scheduled));
    } finally {
      dismiss();
      await settled;
      overlays.dispose();
    }
  },
);

it("keeps retained progress static after a reconnect until the run is read again", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const buildStartedAtMs = Date.now() - 90_000;
  let current = createUpdateRunFixture({
    phase: "staging",
    target: { kind: "git", sha: "b".repeat(40) },
    steps: [
      { step: "staging", status: "in_progress", startedAtMs: buildStartedAtMs - 5_000 },
      { step: "prepare:build", status: "in_progress", startedAtMs: buildStartedAtMs },
    ],
  });
  let reads: Promise<void> = Promise.resolve();
  const request = vi.fn<RequestFn>(async (method) => {
    if (method === "update.runs.get" || method === "update.status") {
      await reads;
    }
    return method === "update.runs.get"
      ? { run: current }
      : method === "update.status"
        ? { activeRun: current }
        : {};
  });
  const harness = updateRunHarness(request);
  const selfUser = { id: "gateway-owner" };
  harness.update({ selfUser });
  const overlays = createApplicationOverlays(harness.gateway);
  const details = () => document.body.querySelector(".update-run-view__details")?.textContent;
  const buildRow = () =>
    document.body.querySelector('.update-run-view [data-step="prepare:build"]')?.textContent;
  let settled: Promise<void> | undefined;
  try {
    await overlays.refreshUpdateStatus();
    settled = confirmAndStartUpdateRuntime({
      isCurrentTarget: overlays.captureUpdateTarget(),
      existingRun: overlays.snapshot.updateRun!,
      startGatewayUpdate: vi.fn(),
      onCheckStatus: () => overlays.refreshUpdateStatus(),
      watchUpdateProgress: createUpdateProgressWatcher({ gateway: harness.gateway, overlays }),
      updateAvailable: UPDATE_AVAILABLE,
      updateSchedule: null,
      viaNativeApp: false,
    });
    const { modal } = await getRenderedModalDialog(document.body);
    await waitForSolid(() => expect(details()).toContain("Running for 1m 30s"));
    expect(buildRow()).toContain("In progress · 1m 30s");

    const held = createDeferred();
    reads = held.promise;
    harness.update({ phase: "reconnecting", selfUser: undefined });
    harness.update({ phase: "connected", selfUser: undefined });
    await flushMicrotasks();
    harness.update({ selfUser });
    harness.emitEvent("update.run.changed", { ...current, updatedAtMs: current.updatedAtMs + 1 });
    await flushMicrotasks();
    flush();
    expect(modal.querySelector(".update-run-view")?.getAttribute("data-run-id")).toBe(
      current.runId,
    );
    expect(details()).toBe("No step details recorded yet.");
    expect(buildRow()).not.toContain("·");

    held.reject(new Error("Run status read failed"));
    reads = Promise.resolve();
    await flushMicrotasks();
    flush();
    await waitForSolid(() =>
      expect(modal.textContent).toContain(
        "Couldn’t check the update status. Run status read failed",
      ),
    );
    expect(modal.textContent).not.toContain("Couldn’t update OpenClaw.");
    expect(details()).toBe("No step details recorded yet.");
    expect(buildRow()).not.toContain("·");
    expect(findButton("Check status").disabled).toBe(false);

    current = createUpdateRunFixture({ ...current, updatedAtMs: current.updatedAtMs + 2 });
    harness.emitEvent("update.run.changed", current);
    await waitForSolid(() => expect(details()).toContain("Running for 1m 30s"));
    expect(buildRow()).toContain("In progress · 1m 30s");
  } finally {
    document.body.querySelector("openclaw-modal-dialog")?.dispatchEvent(new Event("modal-cancel"));
    await settled;
    overlays.dispose();
    vi.useRealTimers();
  }
});

it.each(["close", "retire"] as const)(
  "keeps streaming progress and recovery controls live while checking status until %s",
  async (exit) => {
    const run = createUpdateRunFixture({ phase: "verifying" });
    const stream = createProgressStream({
      run,
      busy: true,
      readError: "Synthetic retained read failure",
    });
    const pending = createDeferred<boolean>();
    const onCheckStatus = vi.fn(() => pending.promise);
    const { settled } = startUpdate({
      existingRun: run,
      onCheckStatus,
      watchUpdateProgress: stream.watchUpdateProgress,
    });
    const { modal } = await getRenderedModalDialog(document.body);
    const report = modal.querySelector(".update-run-view");
    const check = findButton("Check status");
    try {
      check.click();
      check.click();
      expect(onCheckStatus).toHaveBeenCalledOnce();
      await waitForSolid(() => expect(findButton("Checking status…").disabled).toBe(true));

      await stream.push({
        run: { ...run, phase: "restarting", updatedAtMs: run.updatedAtMs + 1 },
        busy: true,
        connected: false,
      });
      expect(modal.querySelector(".update-run-view")).toBe(report);
      expect(report?.textContent).toContain("Gateway restarting…");
      expect(findButton("Checking status…")).toBe(check);
      expect(modal.textContent).toContain("The Gateway is disconnected.");

      if (exit === "close") {
        findButton("Close").click();
      } else {
        await stream.push({ connected: false });
      }
      await settled;
      pending.resolve(true);
      await pending.promise;
      await flushMicrotasks();
      flush();
      expect(document.body.querySelector("openclaw-modal-dialog")).toBeNull();
      expect(stream.stopWatching).toHaveBeenCalledOnce();
    } finally {
      pending.resolve(false);
      document.body
        .querySelector("openclaw-modal-dialog")
        ?.dispatchEvent(new Event("modal-cancel"));
      await settled;
    }
  },
);

it.each(["existing", "started", "initial"] as const)(
  "clears a %s run report when its scoped row is retired",
  async (entry) => {
    const run = createUpdateRunFixture(
      entry !== "started" ? { phase: "finished", status: "succeeded", finishedAtMs: 10 } : {},
    );
    const progress = makeProgress({ run, busy: run.status === "running" });
    const stream = createProgressStream(entry === "existing" ? progress : undefined);
    const onAcknowledge = vi.fn();
    const settled = confirmAndStartUpdateRuntime({
      isCurrentTarget: () => true,
      ...(entry !== "started" ? { existingRun: run } : {}),
      onAcknowledge,
      startGatewayUpdate: vi.fn(),
      watchUpdateProgress: stream.watchUpdateProgress,
      updateAvailable: entry === "initial" ? null : UPDATE_AVAILABLE,
      updateSchedule: null,
      viaNativeApp: false,
    });
    if (entry !== "initial") {
      await getRenderedModalDialog(document.body);
      if (entry === "started") {
        findButton("Update and restart").click();
        await stream.push(progress);
      }
      expect(document.body.querySelector("openclaw-update-run-view")).not.toBeNull();
      await stream.push({ connected: false });
    }
    expect(stream.stopWatching).toHaveBeenCalledOnce();

    expect(document.body.querySelector("openclaw-modal-dialog")).toBeNull();
    expect(document.body.classList.contains("update-dialog-open")).toBe(false);
    expect(stream.stopped).toBe(true);
    expect(onAcknowledge).not.toHaveBeenCalled();
    await settled;
  },
);

it.each([
  {
    name: "a retained failure",
    failure: "The update failed at install: ENOSPC: no space left on device, write.",
  },
])("reports an unaccepted update after $name as unanswered", async ({ failure }) => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    const stream = createProgressStream({ failure });
    const { settled } = startUpdate({ watchUpdateProgress: stream.watchUpdateProgress });
    const { modal } = await getRenderedModalDialog(document.body);

    findButton("Update and restart").click();
    await Promise.resolve();
    if (failure) {
      expect(modal.textContent).not.toContain("ENOSPC");
    }

    await vi.advanceTimersByTimeAsync(5_000);
    expect(modal.textContent).toContain("The update request went unanswered");
    findButton("Close").click();
    await settled;
  } finally {
    vi.useRealTimers();
  }
});

it.each([
  { status: "succeeded", reason: null, recovery: false, watch: false },
  { status: "succeeded", reason: null, recovery: false, watch: true },
  {
    status: "skipped",
    reason: "external-supervisor-update-required",
    recovery: false,
    watch: true,
  },
  { status: "skipped", reason: "dirty", recovery: true, watch: true },
  { status: "failed", reason: "build-failed", recovery: true, watch: true },
] as const)(
  "offers update recovery only for failed $status/$reason outcomes",
  async ({ status, reason, recovery, watch }) => {
    const run = createUpdateRunFixture({ status, reason, phase: "finished", finishedAtMs: 4_000 });
    const stream = createProgressStream({ run });
    const onAcknowledge = vi.fn();
    const { settled, startGatewayUpdate } = startUpdate({
      existingRun: run,
      onAcknowledge,
      onCheckStatus: vi.fn(async () => true),
      onReviewUpdate: vi.fn(),
      ...(watch ? { watchUpdateProgress: stream.watchUpdateProgress } : {}),
      updateAvailable: watch ? UPDATE_AVAILABLE : null,
    });
    const { modal } = await getRenderedModalDialog(document.body);
    expect(document.body.querySelector("openclaw-update-run-view")).not.toBeNull();
    expect(startGatewayUpdate).not.toHaveBeenCalled();
    const labels = new Set(
      [...modal.querySelectorAll("button")].map((button) => button.textContent?.trim()),
    );
    expect(labels.has("Retry update")).toBe(recovery);
    expect(labels.has("Review update")).toBe(recovery);
    expect(labels.has("Check status")).toBe(recovery);
    findButton("Close").click();
    await settled;
    expect(onAcknowledge).toHaveBeenCalledOnce();
    expect(stream.stopped).toBe(watch);
  },
);

it.each([
  { status: "running", entry: "existing" },
  { status: "failed", entry: "existing" },
  { status: "running", entry: "started" },
] as const)(
  "keeps the $status report and exposes read recovery for a $entry run",
  async ({ status, entry }) => {
    const run = createUpdateRunFixture({
      status,
      phase: status === "running" ? "verifying" : "finished",
      finishedAtMs: status === "running" ? null : 4_000,
      reason: status === "failed" ? "build-failed" : null,
    });
    let admitted = entry === "existing";
    let rejectRunReads = false;
    let statusResponse: Promise<void> = Promise.resolve();
    const request = vi.fn<RequestFn>(async (method) => {
      if (method === "update.run") {
        admitted = true;
        return { runId: run.runId };
      }
      if (method === "update.runs.get") {
        if (rejectRunReads) {
          throw new Error("Run status read failed");
        }
        return { run };
      }
      if (method === "update.status") {
        await statusResponse;
      }
      return method === "update.status" && admitted
        ? { [status === "running" ? "activeRun" : "lastRun"]: run }
        : {};
    });
    const harness = updateRunHarness(request);
    const selfUser = { id: "gateway-owner" };
    harness.update({ selfUser });
    const overlays = createApplicationOverlays(harness.gateway);
    let operation: Promise<void> | undefined;
    let statusOperation: Promise<boolean> | undefined;
    let settled: Promise<void> | undefined;
    try {
      await overlays.refreshUpdateStatus();
      settled = confirmAndStartUpdateRuntime({
        isCurrentTarget: overlays.captureUpdateTarget(),
        ...(entry === "existing" ? { existingRun: run } : {}),
        startGatewayUpdate: () => {
          operation = overlays.runUpdate();
        },
        onCheckStatus: () => (statusOperation = overlays.refreshUpdateStatus()),
        watchUpdateProgress: createUpdateProgressWatcher({ gateway: harness.gateway, overlays }),
        updateAvailable: UPDATE_AVAILABLE,
        updateSchedule: null,
        viaNativeApp: false,
      });
      const { modal } = await getRenderedModalDialog(document.body);
      if (entry === "started") {
        findButton("Update and restart").click();
        await flushMicrotasks();
        await operation;
      }
      const retainedView = modal.querySelector(".update-run-view");
      expect(retainedView).not.toBeNull();
      harness.update({ phase: "reconnecting", selfUser: undefined });
      harness.update({ phase: "connected", selfUser: undefined });
      await flushMicrotasks();
      harness.update({ selfUser });
      rejectRunReads = true;
      harness.emitEvent("update.run.changed", { ...run, updatedAtMs: run.updatedAtMs + 1 });
      await flushMicrotasks();
      flush();
      const view = modal.querySelector(".update-run-view")!;
      expect(modal.textContent).toContain(
        "Couldn’t check the update status. Run status read failed",
      );
      expect(view).toBe(retainedView);
      expect(view.getAttribute("data-run-id")).toBe(run.runId);
      expect(view.getAttribute("data-run-status")).toBe(status);
      expect(view.querySelector("h3")?.textContent).toContain(
        status === "running"
          ? "OpenClaw update in progress: verifying"
          : "OpenClaw couldn't finish updating",
      );
      const reportText = view.textContent;
      const check = findButton("Check status");
      expect(check.disabled).toBe(false);
      if (status !== "failed") {
        expect(
          [...modal.querySelectorAll("button")].some(
            (button) => button.textContent?.trim() === "Retry update",
          ),
        ).toBe(false);
      }
      const pendingStatus = createDeferred();
      statusResponse = pendingStatus.promise;
      const checkoutReads = () =>
        request.mock.calls.filter(
          ([method, params]) =>
            method === "update.status" &&
            expect.objectContaining({ refreshCheckout: true }).asymmetricMatch(params),
        );
      const checkoutReadsBeforeCheck = checkoutReads().length;
      check.click();
      await flushMicrotasks();
      expect(findButton("Checking status…").disabled).toBe(true);
      if (status === "failed") {
        expect(findButton("Retry update").disabled).toBe(true);
      }
      check.click();
      pendingStatus.resolve();
      await statusOperation;
      flush();
      expect(modal.textContent).not.toContain("Run status read failed");
      await waitForSolid(() =>
        expect(modal.querySelector('[role="status"]')?.textContent).toContain("Status refreshed."),
      );
      expect(modal.querySelector(".update-run-view")).toBe(view);
      expect(view.textContent).toBe(reportText);
      expect(checkoutReads()).toHaveLength(checkoutReadsBeforeCheck + 1);

      statusResponse = Promise.reject(new Error("Status refresh unavailable"));
      findButton("Check status").click();
      await statusOperation;
      flush();
      expect(modal.textContent).toContain("Couldn’t check for updates. Status refresh unavailable");
      expect(modal.textContent).not.toContain("Status refreshed.");
      await waitForSolid(() => expect(findButton("Check status").disabled).toBe(false));
      expect(modal.querySelector(".update-run-view")).toBe(view);
      expect(view.textContent).toBe(reportText);
      const pendingRetry = createDeferred();
      statusResponse = pendingRetry.promise;
      check.click();
      await flushMicrotasks();
      expect(findButton("Checking status…")).toBe(check);
      expect(check.disabled).toBe(true);
      expect(modal.textContent).toContain("Couldn’t check for updates. Status refresh unavailable");
      expect(modal.textContent).not.toContain("Status refreshed.");
      expect(modal.querySelector(".update-run-view")).toBe(view);
      check.click();
      pendingRetry.resolve();
      await statusOperation;
      flush();
      await waitForSolid(() => expect(findButton("Check status").disabled).toBe(false));
      expect(modal.textContent).not.toContain("Couldn’t check for updates");
      expect(modal.querySelector(".update-run-view")).toBe(view);
      expect(view.textContent).toBe(reportText);
      harness.update({ phase: "connecting", client: null });
      await flushMicrotasks();
      expect(findButton("Check status").disabled).toBe(true);
      expect(modal.textContent).toContain("The Gateway is disconnected.");
      if (status === "failed") {
        expect(findButton("Retry update").disabled).toBe(true);
      }
      findButton("Check status").click();
      expect(checkoutReads()).toHaveLength(checkoutReadsBeforeCheck + 3);
      expect(request.mock.calls.filter(([method]) => method === "update.run")).toHaveLength(
        entry === "started" ? 1 : 0,
      );
    } finally {
      document.body
        .querySelector("openclaw-modal-dialog")
        ?.dispatchEvent(new Event("modal-cancel"));
      await settled;
      await operation;
      overlays.dispose();
    }
  },
);

it("shows a deployment command for a current external refusal with no durable run", async () => {
  const stream = createProgressStream();
  const { settled } = startUpdate({ watchUpdateProgress: stream.watchUpdateProgress });
  const { modal } = await getRenderedModalDialog(document.body);
  findButton("Update and restart").click();
  await stream.push({ busy: true });
  await stream.push({
    busy: false,
    run: null,
    reason: "external-supervisor-update-required",
    failure: "Use the external supervisor to update.",
    externalSupervisorGuidance: {
      version: 1,
      action: "update",
      name: "Deployment host",
      command: "deployctl update",
    },
  });
  expect(modal.querySelector(".external-supervisor-guidance")?.textContent).toContain(
    "deployctl update",
  );
  findButton("Retry update").click();
  await waitForSolid(() => expect(modal.querySelector(".external-supervisor-guidance")).toBeNull());
  findButton("Cancel").click();
  await settled;
});

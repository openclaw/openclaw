/* @vitest-environment jsdom */

import { afterEach, expect, it, vi } from "vitest";
import { openStartDialog, pluginButton } from "./scribe-dialog.js";
import {
  defaultOptions,
  runPrompt,
  scribeById,
  scribeSetup,
  setupPrompt,
} from "./scribes-catalog.js";
import type { PluginReadiness } from "./scribes-state.js";
import { buttonNamed, fixture, reviewJob } from "./scribes-view.test-support.js";

const calendar = scribeById("calendar")!;
const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;

// HTMLDialogElement is incomplete in jsdom.
Object.assign(HTMLDialogElement.prototype, {
  showModal(this: HTMLDialogElement) {
    this.open = true;
  },
  close(this: HTMLDialogElement) {
    this.open = false;
  },
});
afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

const open = (readiness: PluginReadiness = "ready") =>
  openStartDialog({
    scribe: calendar,
    agentName: "Main",
    detection: { plugins: { composio: readiness } },
    canWrite: true,
    canAdmin: true,
    basePath: "/ui",
    start: async () => {},
  });
const startButton = (dialog: HTMLDialogElement) =>
  [...dialog.querySelectorAll("button")].find((button) => button.textContent === "Start")!;

it("says the Composio sign-in and Calendar link are checked by each run, and follows the choices", () => {
  const dialog = open();
  expect(dialog.textContent).toContain(
    "Composio plugin on. This scribe reads through the Composio plugin.",
  );
  expect(dialog.textContent).toContain(
    "Each run first checks the Composio CLI's sign-in and its Google Calendar link",
  );
  const prompt = dialog.querySelector("textarea")!;
  expect(prompt.value).toBe(
    runPrompt(scribeSetup("calendar", "ongoing", defaultOptions("calendar"), timezone)),
  );
  expect(dialog.querySelector<HTMLInputElement>("#scribe-calendar-upcoming")!.checked).toBe(true);
  expect(dialog.querySelector<HTMLInputElement>("#scribe-calendar-others")!.checked).toBe(false);
  dialog.querySelector<HTMLInputElement>("#scribe-calendar-upcoming")!.click();
  dialog.querySelector<HTMLInputElement>("#scribe-calendar-others")!.click();
  const select = dialog.querySelector<HTMLSelectElement>("select")!;
  select.value = "30d";
  select.dispatchEvent(new Event("change"));
  dialog.querySelector<HTMLInputElement>("#scribe-calendar-once")!.click();
  expect(prompt.value).toBe(
    setupPrompt(
      scribeSetup("calendar", "once", { since: "30d", upcoming: false, others: true }, timezone),
    ),
  );
  expect(startButton(dialog).disabled).toBe(false);
});

it("blocks starting until the Composio plugin is installed and on", () => {
  const dialog = open("disabled");
  expect(startButton(dialog).disabled).toBe(true);
  const assign = vi.fn();
  vi.stubGlobal("location", { assign });
  pluginButton("/ui", calendar.plugin!, "missing").click();
  expect(assign.mock.calls).toEqual([["/ui/plugins/composio/composio"]]);
});

it("changes which calendars a started Calendar scribe reads on its automation", async () => {
  const message = (others: boolean) =>
    runPrompt(scribeSetup("calendar", "ongoing", { ...defaultOptions("calendar"), others }, "UTC"));
  const schedule = { kind: "cron", expr: "0 7,17 * * 1-5", tz: "UTC" };
  const { render, ui, calls, page } = fixture({
    sessions: {
      "Scribe · Learn from Calendar": {
        key: "s-calendar",
        displayName: "Scribe · Learn from Calendar",
      },
    },
    jobs: [
      {
        ...reviewJob,
        id: "job-calendar",
        declarationKey: "knowledge:scribe:calendar",
        sessionTarget: "current",
        sessionKey: "s-calendar",
        schedule,
        payload: { kind: "agentTurn", message: message(false) },
      },
    ],
  });
  ui.s.scribe = "calendar";
  const view = await render();
  expect(view.textContent).toContain(
    "SettingsYour primary calendar, upcoming meetings preparedChange…",
  );
  view.querySelector<HTMLButtonElement>('button[aria-label="Change settings"]')!.click();
  const dialog = page.querySelector("dialog")!;
  const others = dialog.querySelector<HTMLInputElement>("#scribe-calendar-others")!;
  const save = buttonNamed(dialog, "Save settings");
  expect([others.checked, save.disabled]).toEqual([false, true]);
  others.click();
  expect(save.disabled).toBe(false);
  save.click();
  await vi.waitFor(() => expect(dialog.open).toBe(false));
  expect(calls.filter(([method]) => method === "cron.update")).toEqual([
    [
      "cron.update",
      {
        id: "job-calendar",
        patch: {
          name: "Knowledge scribe · Learn from Calendar",
          sessionKey: "s-calendar",
          sessionTarget: "current",
          enabled: true,
          schedule,
          payload: { kind: "agentTurn", message: message(true) },
        },
        expectedConfigRevision: "rev-7",
      },
    ],
  ]);
});

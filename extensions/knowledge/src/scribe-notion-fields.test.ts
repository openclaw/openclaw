/* @vitest-environment jsdom */

import { afterEach, expect, it, vi } from "vitest";
import { openStartDialog, pluginButton } from "./scribe-dialog.js";
import { notionFields } from "./scribe-notion-fields.js";
import {
  defaultOptions,
  runPrompt,
  scribeById,
  scribeSetup,
  setupPrompt,
} from "./scribes-catalog.js";
import type { PluginReadiness } from "./scribes-state.js";
import { buttonNamed, fixture, reviewJob } from "./scribes-view.test-support.js";

const notion = scribeById("notion")!;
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
    scribe: notion,
    agentName: "Main",
    detection: { plugins: { notion: readiness } },
    canWrite: true,
    canAdmin: true,
    basePath: "/ui",
    start: async () => {},
  });
const startButton = (dialog: HTMLDialogElement) =>
  [...dialog.querySelectorAll("button")].find((button) => button.textContent === "Start")!;

it("names the shared connection and both choices, and follows them in the prompt", () => {
  const dialog = open();
  const text = dialog.textContent;
  for (const sentence of [
    "Notion connected. This scribe reads through the Notion plugin.",
    "Reads through the Notion plugin’s connection, which belongs to the Gateway: every agent reads Notion as the account that signed in. The scribe only reads: it never changes anything in Notion.",
    "Which pages",
    "Pages you edited",
    "Needs a Notion Business or Enterprise plan. On another plan the run stops and tells you to choose the option below.",
    "Pages you created",
    "Works on every Notion plan. Reads pages you created since the start date and follows each for up to 90 days. It misses pages someone else created that you only edited.",
    "Checks for new and edited pages every day at 6:00 AM.",
    "Works through the pages below, then stops.",
    "Counts from when a page was edited (Pages you edited) or created (Pages you created). Pages already in Knowledge are read again only when they change.",
  ]) {
    expect(text).toContain(sentence);
  }
  const select = dialog.querySelector<HTMLSelectElement>("select")!;
  expect([...select.options].map((option) => option.textContent)).toEqual([
    "The last 7 days",
    "The last 30 days",
    "Today (from the start of today)",
  ]);
  const prompt = dialog.querySelector("textarea")!;
  expect(prompt.value).toBe(
    runPrompt(scribeSetup("notion", "ongoing", defaultOptions("notion"), timezone)),
  );
  dialog.querySelector<HTMLInputElement>("#scribe-notion-created")!.click();
  select.value = "30d";
  select.dispatchEvent(new Event("change"));
  dialog.querySelector<HTMLInputElement>("#scribe-notion-once")!.click();
  expect(prompt.value).toBe(
    setupPrompt(scribeSetup("notion", "once", { coverage: "created", since: "30d" }, timezone)),
  );
  expect(startButton(dialog).disabled).toBe(false);
});

it.each([
  ["missing", "Needs the Notion plugin, which isn’t installed"],
  ["needs-sign-in", "Notion plugin installed, not connected to your Notion account"],
] as const)("blocks starting while the Notion plugin is %s", (readiness, sentence) => {
  const dialog = open(readiness);
  expect(dialog.textContent).toContain(sentence);
  expect(startButton(dialog).disabled).toBe(true);
  const assign = vi.fn();
  vi.stubGlobal("location", { assign });
  pluginButton("/ui", notion.plugin!, readiness).click();
  expect(assign.mock.calls).toEqual([["/ui/plugins/openclaw/notion"]]);
});

it("changes which pages a started Notion scribe reads on its automation", async () => {
  const message = (coverage: "edited" | "created") =>
    runPrompt(scribeSetup("notion", "ongoing", { ...defaultOptions("notion"), coverage }, "UTC"));
  const schedule = { kind: "cron", expr: "0 6 * * *", tz: "UTC" };
  const { render, ui, calls, page } = fixture({
    sessions: {
      "Scribe · Learn from Notion": { key: "s-notion", displayName: "Scribe · Learn from Notion" },
    },
    jobs: [
      {
        ...reviewJob,
        id: "job-notion",
        declarationKey: "knowledge:scribe:notion",
        sessionTarget: "current",
        sessionKey: "s-notion",
        schedule,
        payload: { kind: "agentTurn", message: message("edited") },
      },
    ],
  });
  ui.s.scribe = "notion";
  const view = await render();
  expect(view.textContent).toContain(
    "SettingsPages you edited (Business or Enterprise plan)Change…",
  );
  view.querySelector<HTMLButtonElement>('button[aria-label="Change settings"]')!.click();
  const dialog = page.querySelector("dialog")!;
  const edited = dialog.querySelector<HTMLInputElement>("#scribe-notion-edited")!;
  const created = dialog.querySelector<HTMLInputElement>("#scribe-notion-created")!;
  const save = buttonNamed(dialog, "Save settings");
  expect([edited.checked, created.checked, save.disabled]).toEqual([true, false, true]);
  created.click();
  expect(save.disabled).toBe(false);
  save.click();
  await vi.waitFor(() => expect(dialog.open).toBe(false));
  expect(calls.filter(([method]) => method === "cron.update")).toEqual([
    [
      "cron.update",
      {
        id: "job-notion",
        patch: {
          name: "Knowledge scribe · Learn from Notion",
          sessionKey: "s-notion",
          sessionTarget: "current",
          enabled: true,
          schedule,
          payload: { kind: "agentTurn", message: message("created") },
        },
        expectedConfigRevision: "rev-7",
      },
    ],
  ]);
});

it("starts from the saved coverage and start date", () => {
  const fields = notionFields(() => {}, { coverage: "created", since: "30d" });
  const select = fields.nodes[2]!.querySelector("select")!;
  expect(select.value).toBe("30d");
  expect([...select.options].find((option) => option.selected)?.textContent).toBe(
    "The last 30 days",
  );
  expect(fields.nodes[1]!.querySelector<HTMLInputElement>("#scribe-notion-created")!.checked).toBe(
    true,
  );
  expect(fields.nodes[1]!.querySelector<HTMLInputElement>("#scribe-notion-edited")!.checked).toBe(
    false,
  );
  expect(fields.options()).toEqual({
    coverage: "created",
    since: "30d",
    schedule: defaultOptions("notion").schedule,
  });
});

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
import { buttonNamed, installScribeDialogStub } from "./scribes-view.test-support.js";

const mail = scribeById("mail")!;
const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;

installScribeDialogStub();
afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

const open = (readiness: PluginReadiness = "ready") =>
  openStartDialog({
    scribe: mail,
    agentName: "Main",
    detection: { plugins: { composio: readiness } },
    canWrite: true,
    canAdmin: true,
    basePath: "/ui",
    start: async () => {},
  });

it("says the Composio sign-in and Gmail link are checked by each run, and follows the choices", () => {
  const dialog = open();
  expect(dialog.textContent).toContain(
    "Composio plugin on. This scribe reads through the Composio plugin.",
  );
  expect(dialog.textContent).toContain(
    "Each run first checks the Composio CLI's sign-in and its Gmail link",
  );
  const prompt = dialog.querySelector("textarea")!;
  expect(prompt.value).toBe(
    runPrompt(scribeSetup("mail", "ongoing", defaultOptions("mail"), timezone)),
  );
  dialog.querySelector<HTMLInputElement>("#scribe-mail-sent")!.click();
  const select = dialog.querySelector<HTMLSelectElement>("select")!;
  select.value = "30d";
  select.dispatchEvent(new Event("change"));
  dialog.querySelector<HTMLInputElement>("#scribe-mail-once")!.click();
  expect(prompt.value).toBe(
    setupPrompt(scribeSetup("mail", "once", { since: "30d", sent: false }, timezone)),
  );
  expect(buttonNamed(dialog, "Start").disabled).toBe(false);
});

it("blocks starting until the Composio plugin is installed and on", () => {
  const dialog = open("missing");
  expect(dialog.textContent).toContain("The Composio plugin isn’t installed");
  expect(buttonNamed(dialog, "Start").disabled).toBe(true);
  const assign = vi.fn();
  vi.stubGlobal("location", { assign });
  pluginButton("/ui", mail.plugin!, "missing").click();
  expect(assign.mock.calls).toEqual([["/ui/plugins/composio/composio"]]);
});

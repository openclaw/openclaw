import { render } from "@solidjs/web";
import { flush } from "solid-js";
import { expect, it, onTestFinished, vi } from "vitest";
import type { Params } from "./client.js";
import { Editor, type Control } from "./editor.js";

function mount(selection: Params, mode = "review") {
  const root = document.createElement("div");
  document.body.append(root);
  const run = vi.fn<Control["run"]>().mockResolvedValue();
  const ui: Control = { mode, run, current: () => true, call: vi.fn(), select: vi.fn() };
  const dispose = render(() => Editor({ ui, selection, pending: false }), root);
  onTestFinished(() => {
    dispose();
    root.remove();
  });
  flush();
  function input(name: string) {
    const element = root.querySelector<HTMLInputElement>(`input[name="${name}"]`);
    if (!element) {
      throw new Error("Missing field: " + name);
    }
    return element;
  }
  function state() {
    flush();
    const submit = root.querySelector<HTMLButtonElement>('form button[type="submit"]');
    return { label: submit?.textContent?.trim(), disabled: submit?.disabled };
  }
  return { root, input, state, run };
}

it.each(["review", "observe"])("labels cleanup by its actual effect in %s mode", (mode) => {
  const { input, state, run } = mount({ action: "cleanup" }, mode);
  expect(state()).toEqual({ label: "Run query", disabled: false });
  input("dryRun").click();
  expect(state()).toEqual({ label: "Request approval", disabled: mode === "observe" });
  input("dryRun").click();
  expect(state()).toEqual({ label: "Run query", disabled: false });
  expect(run).not.toHaveBeenCalled();
});

it("switches from listing to requesting a port change without executing it", () => {
  const { input, state, run } = mount({ action: "ports", id: "third" });
  expect(state()).toEqual({ label: "Run query", disabled: false });
  const field = input("publish");
  field.value = "8090";
  field.dispatchEvent(new Event("input", { bubbles: true }));
  expect(state()).toEqual({ label: "Request approval", disabled: false });
  expect(run).not.toHaveBeenCalled();
});

it("preserves background mode in the preview and the actual request", () => {
  const { root, input, state, run } = mount({ action: "version" });
  input("background").click();
  expect(state()).toEqual({ label: "Run query", disabled: false });
  root.querySelector<HTMLButtonElement>(".cb-controls button[type=button]")?.click();
  root.querySelector<HTMLButtonElement>("button[type=submit]")?.click();
  expect(run.mock.calls).toEqual([
    [{ action: "version", preview: true, background: true }],
    [{ action: "version", preview: false, background: true }],
  ]);
});

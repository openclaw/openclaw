import { createSignal, flush } from "solid-js";
import { beforeAll, expect, it, vi } from "vitest";
import type { PluginCredentialInspection } from "../../../../packages/gateway-protocol/src/schema/plugin-credentials.ts";
import { createDeferred } from "../../../../test/helpers/promise.ts";
import "../../lib/toast-host.tsx";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import { REDACTED_SENTINEL } from "../../lib/config-form-utils.ts";
import { createInitialConfigState } from "../../lib/config/config-state-model.ts";
import {
  createConfigCapabilityHarness,
  createDeferredSetServerMock,
} from "../../lib/config/config-test-harness.ts";
import type { GatewayPageBinding } from "../../lib/gateway-page-binding.ts";
import { domProbe } from "../../test-helpers/dom-probe.ts";
import { nextFrame } from "../../test-helpers/modal-dialog.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import {
  PluginCredentialEditor,
  type PluginCredentialEditorContext as Context,
} from "./credential-editor.tsx";

beforeAll(async () => {
  await import("../../lib/toast-view.tsx");
});

const path = ["plugins", "entries", "example", "config", "key"];
const inspectParams = { pluginId: "example", path, baseHash: "revision" };
const descriptor = {
  path,
  label: "Example API key",
  envVars: ["EXAMPLE_KEY"],
  signupUrl: "https://example.com/keys",
  placeholder: "example-…",
};
const reference = (
  source: "env" | "file" = "env",
  id = "ORIGINAL_KEY",
  provider = "default",
  unresolved = false,
): PluginCredentialInspection => ({ kind: "reference", ref: { source, id, provider }, unresolved });
const inspection = (credential: PluginCredentialInspection, baseHash = "revision") => ({
  baseHash,
  credential,
});
const retiredGateway = () =>
  ({
    epoch: 2,
    connected: false,
    capture: () => null,
    isCurrent: () => false,
  }) as unknown as GatewayPageBinding;
const dialogInputs = (editor: Element) =>
  editor.querySelectorAll<HTMLInputElement>(".plugin-credential__dialog input");
const modal = (editor: Element) => editor.querySelector("openclaw-modal-dialog");
const revealButton = (editor: Element, action = "Show") =>
  editor.querySelector<HTMLButtonElement>(`[aria-label="${action} API key: Example API key"]`)!;

async function mount(state: PluginCredentialInspection = { kind: "literal" }, width = 390) {
  const { page } = await import("vitest/browser");
  await page.viewport(width, 844);
  const scope = {
    client: { request: vi.fn().mockResolvedValue(inspection(state)) },
    epoch: 1,
  };
  const gateway = {
    client: scope.client,
    epoch: 1,
    connected: true,
    capture: () => scope,
    isCurrent: (candidate: unknown) => candidate === scope,
  } as unknown as GatewayPageBinding;
  let presentationLifetime = Promise.withResolvers<void>();
  const context: Context = {
    pluginId: "example",
    baseHash: "revision",
    gateway,
    canInspect: true,
    configState: createInitialConfigState(),
    getPresentationLifetime: () => presentationLifetime.promise,
    onCommit: vi.fn().mockResolvedValue(true),
    onDiscard: vi.fn().mockResolvedValue(true),
  };
  const field = {
    path,
    value:
      state.kind === "reference"
        ? { ...state.ref, id: REDACTED_SENTINEL }
        : state.kind === "literal"
          ? REDACTED_SENTINEL
          : undefined,
    disabled: false,
    descriptionId: "credential-help",
  };
  let connectionEpoch = gateway.epoch;
  let connectionClient = gateway.client;
  const [props, setProps] = createSignal({ field: { ...field }, context: { ...context } });
  const { container } = mountSolid(() => (
    <>
      <openclaw-toast-host />
      <p id={field.descriptionId}>Provider-owned credential help.</p>
      <div style={{ padding: "16px", "box-sizing": "border-box", width: "100%" }}>
        <PluginCredentialEditor {...props()} descriptor={descriptor} />
      </div>
    </>
  ));
  const editor = container.querySelector<HTMLElement>("openclaw-plugin-credential-editor")!;
  const toastHost = container.querySelector("openclaw-toast-host")!;
  const update = async (
    contextChanges: Partial<Context> = {},
    fieldChanges: Partial<typeof field> = {},
  ) => {
    const nextGateway = contextChanges.gateway ?? context.gateway;
    if (
      nextGateway.epoch !== connectionEpoch ||
      nextGateway.client !== connectionClient ||
      (contextChanges.gateway && contextChanges.gateway !== context.gateway) ||
      (contextChanges.pluginId && contextChanges.pluginId !== context.pluginId) ||
      contextChanges.canInspect === false ||
      (fieldChanges.path && JSON.stringify(fieldChanges.path) !== JSON.stringify(field.path))
    ) {
      presentationLifetime.resolve();
      presentationLifetime = Promise.withResolvers<void>();
    }
    connectionEpoch = nextGateway.epoch;
    connectionClient = nextGateway.client;
    Object.assign(context, contextChanges);
    Object.assign(field, fieldChanges);
    setProps({ field: { ...field }, context: { ...context } });
    flush();
  };
  flush();
  await vi.waitFor(() => expect(scope.client.request).toHaveBeenCalledOnce());
  await vi.waitFor(() => expect(editor.textContent).not.toContain("Loading"));
  return {
    editor,
    toastHost,
    scope,
    context,
    update,
    click: (label: string) => clickButton(editor, label),
    ...domProbe(editor),
    get input() {
      return editor.querySelector<HTMLInputElement>("input")!;
    },
    committed: (value: unknown) =>
      vi.waitFor(() =>
        expect(context.onCommit).toHaveBeenCalledWith(path, value, expect.any(Function)),
      ),
  };
}
function clickButton(editor: Element, label: string) {
  button(editor, label).click();
  flush();
}
function button(editor: Element, text: string) {
  const result = [...editor.querySelectorAll("button")].find(
    (element) => element.textContent?.trim() === text,
  );
  expect(result, text).toBeDefined();
  return result!;
}
async function open(editor: HTMLElement, text = "Edit reference") {
  const trigger = button(editor, text);
  trigger.focus();
  trigger.click();
  flush();
  const host = modal(editor)!;
  await host.updateComplete;
  const dialog = host.querySelector("dialog")!;
  await vi.waitFor(() => expect(dialog.open).toBe(true));
  await Promise.all(dialog.getAnimations().map((animation) => animation.finished));
  return { dialog, trigger };
}
function identifierInput(editor: Element) {
  return editor.querySelector<HTMLInputElement>('input[aria-label="Identifier"]')!;
}
async function customProviderInput(editor: Element) {
  editor.querySelector<HTMLButtonElement>('button[aria-label^="Provider:"]')!.click();
  let option: HTMLElement | undefined;
  await vi.waitFor(() => {
    option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
      (node) => node.textContent?.trim() === "Enter another provider…",
    );
    expect(option).toBeDefined();
  });
  option!.click();
  await vi.waitFor(() =>
    expect(editor.querySelector('input[aria-label="Custom provider alias"]')).not.toBeNull(),
  );
  return editor.querySelector<HTMLInputElement>('input[aria-label="Custom provider alias"]')!;
}
function editInput(element: HTMLInputElement, value: string) {
  element.value = value;
  element.dispatchEvent(new Event("input", { bubbles: true }));
}

it("preserves literal and reference drafts through same-client reconnects", async () => {
  const { editor, context, update, input } = await mount();
  editInput(input, "synthetic-unsaved-key");
  await open(editor, "Use a secret reference");
  const referenceInput = identifierInput(editor);
  editInput(referenceInput, "DRAFT_KEY");
  const gateway = context.gateway;
  const connectedGateway = { ...gateway };
  Object.assign(gateway, retiredGateway());
  await update({}, { disabled: true });
  expect([input.value, referenceInput.value]).toEqual(["synthetic-unsaved-key", "DRAFT_KEY"]);
  expect(modal(editor)).not.toBeNull();
  expect(button(editor, "Save").disabled).toBe(true);
  Object.assign(gateway, connectedGateway, { epoch: 3 });
  await update({}, { disabled: false });
  await vi.waitFor(() => expect(button(editor, "Save").disabled).toBe(false));
  expect([input.value, referenceInput.value]).toEqual(["synthetic-unsaved-key", "DRAFT_KEY"]);
  expect(context.onCommit).not.toHaveBeenCalled();
  await update({ pluginId: "replacement" });
  expect(input.value).toBe("");
  expect(modal(editor)).toBeNull();
});

it.each(["button", "modal"])("blocks %s dismissal during Save", async (dismissal) => {
  const { editor, context, click } = await mount(reference());
  const pending = createDeferred<boolean>();
  vi.mocked(context.onCommit).mockReturnValue(pending.promise);
  await open(editor);
  click("Save");
  if (dismissal === "button") {
    click("Cancel");
  } else {
    const event = new CustomEvent("modal-cancel", { bubbles: true, cancelable: true });
    modal(editor)!.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
  }
  flush();
  expect(modal(editor)).not.toBeNull();
  await vi.waitFor(() => expect(button(editor, "Cancel").disabled).toBe(true));
  pending.resolve(true);
  await vi.waitFor(() => expect(modal(editor)).toBeNull());
});

it("keeps a successor reference busy when a retired save completes", async () => {
  const { editor, context, scope, toastHost, update, click } = await mount(reference());
  const retired = createDeferred<boolean>();
  const successor = createDeferred<boolean>();
  vi.mocked(context.onCommit)
    .mockReturnValueOnce(retired.promise)
    .mockReturnValueOnce(successor.promise);
  await open(editor);
  click("Save");
  await update({ pluginId: "replacement" });
  await vi.waitFor(() => expect(scope.client.request).toHaveBeenCalledTimes(2));
  await vi.waitFor(() => expect(editor.textContent).not.toContain("Loading"));
  await open(editor);
  const id = identifierInput(editor);
  editInput(id, "SUCCESSOR_KEY");
  flush();
  click("Save");
  expect(context.onCommit).toHaveBeenCalledTimes(2);
  retired.resolve(false);
  await retired.promise;
  await nextFrame();
  flush();
  expect(modal(editor)).not.toBeNull();
  expect(id.value).toBe("SUCCESSOR_KEY");
  expect(button(editor, "Saving…").disabled).toBe(true);
  expect(button(editor, "Cancel").disabled).toBe(true);
  expect(toastHost.toasts).toHaveLength(0);

  successor.resolve(true);
  await vi.waitFor(() => expect(modal(editor)).toBeNull());
});

it("preserves an uncommitted literal across unrelated config revisions", async () => {
  const { editor, context, scope, update, input, committed } = await mount();
  input.focus();
  editInput(input, "synthetic-pending-key");
  const pending = createDeferred<unknown>();
  scope.client.request.mockReturnValueOnce(pending.promise);
  await update({ baseHash: "next-revision" });
  await vi.waitFor(() => expect(editor.textContent).toContain("Loading"));
  expect(input.value).toBe("synthetic-pending-key");
  expect(document.activeElement).toBe(input);
  expect(editor.querySelector("input")).toBe(input);
  expect(context.onCommit).not.toHaveBeenCalled();
  pending.resolve(inspection({ kind: "literal" }, "next-revision"));
  await vi.waitFor(() => expect(editor.textContent).not.toContain("Loading"));
  input.blur();
  await committed("synthetic-pending-key");
});

it("retries a failed inspection without remounting the credential input", async () => {
  const { editor, scope, update, input, click } = await mount();
  const pending = createDeferred<unknown>();
  scope.client.request.mockReturnValueOnce(pending.promise);
  input.focus();
  await update({ baseHash: "next-revision" });
  await vi.waitFor(() => expect(editor.textContent).toContain("Loading"));
  pending.reject(new Error("Inspection unavailable"));
  await vi.waitFor(() => expect(editor.textContent).toContain("Inspection unavailable"));
  expect(editor.querySelector("input")).toBe(input);
  expect(document.activeElement).toBe(input);
  expect(editor.textContent).not.toContain("Loading");
  scope.client.request.mockResolvedValue(inspection({ kind: "literal" }, "next-revision"));
  click("Retry");
  await vi.waitFor(() => expect(scope.client.request).toHaveBeenCalledTimes(3));
  await vi.waitFor(() => expect(editor.textContent).not.toContain("Inspection unavailable"));
  expect(editor.querySelector("input")).toBe(input);
  expect(scope.client.request).toHaveBeenLastCalledWith("plugins.credentials.inspect", {
    ...inspectParams,
    baseHash: "next-revision",
  });
});

it("retries inspection after a saved credential without retaining the command error", async () => {
  const { editor, context, scope, input } = await mount();
  scope.client.request.mockRejectedValueOnce(new Error("Saved key inspection unavailable"));
  editInput(input, "synthetic-saved-ke");
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", keyCode: 229, bubbles: true }));
  editInput(input, "synthetic-saved-key");
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await vi.waitFor(() => expect(editor.textContent).toContain("Saved key inspection unavailable"));
  button(editor, "Retry").click();
  await vi.waitFor(() => expect(scope.client.request).toHaveBeenCalledTimes(3));
  await vi.waitFor(() => expect(editor.querySelector('[role="alert"]')).toBeNull());
  expect(editor.querySelector("input")).toBe(input);
  expect(context.onCommit).toHaveBeenCalledExactlyOnceWith(
    path,
    "synthetic-saved-key",
    expect.any(Function),
  );
});

it("commits when focus leaves for another credential, but not its own reveal button", async () => {
  const first = await mount();
  const second = await mount();
  await second.update({}, { path: [...path.slice(0, -1), "otherKey"] });
  const input = first.input;
  input.focus();
  editInput(input, "synthetic-first-key");
  revealButton(first.editor).focus();
  expect(first.context.onCommit).not.toHaveBeenCalled();
  second.input.focus();
  await vi.waitFor(() => expect(first.context.onCommit).toHaveBeenCalledOnce());
  expect(first.context.onCommit).toHaveBeenCalledWith(
    path,
    "synthetic-first-key",
    expect.any(Function),
  );
  expect(second.context.onCommit).not.toHaveBeenCalled();
});

it("reveals stored literals only on request, without committing, and clears on hide", async () => {
  const { editor, scope, context, input } = await mount();
  const reveal = revealButton(editor);
  expect(input.value).toBe("");
  expect(scope.client.request).toHaveBeenCalledWith("plugins.credentials.inspect", inspectParams);
  expect(reveal.disabled).toBe(false);
  scope.client.request.mockResolvedValue(
    inspection({ kind: "literal", value: "synthetic-stored-key" }),
  );
  reveal.click();
  await vi.waitFor(() =>
    expect(input).toMatchObject({ value: "synthetic-stored-key", type: "text" }),
  );
  expect(scope.client.request).toHaveBeenLastCalledWith("plugins.credentials.inspect", {
    ...inspectParams,
    reveal: true,
  });
  input.focus();
  input.blur();
  expect(context.onCommit).not.toHaveBeenCalled();
  revealButton(editor, "Hide").click();
  flush();
  expect(input).toMatchObject({ value: "", type: "password" });
});

it.each<[string, Partial<Context>, string[]]>([
  ["revision", { baseHash: "new-revision" }, path],
  ["connection", { gateway: retiredGateway() }, path],
  ["permission", { canInspect: false }, path],
  ["field", {}, [...path.slice(0, -1), "otherKey"]],
])("retires reveals on %s", async (_change, contextChanges, fieldPath) => {
  const { editor, scope, context, update, query } = await mount();
  const pending = createDeferred<unknown>();
  scope.client.request
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValue(inspection({ kind: "literal" }, "new-revision"));
  revealButton(editor).click();
  await vi.waitFor(() => expect(scope.client.request).toHaveBeenCalledTimes(2));
  await update(contextChanges, { path: fieldPath });
  pending.resolve(inspection({ kind: "literal", value: "stale-private-key" }));
  await pending.promise;
  flush();
  expect(query<HTMLInputElement>("input")?.value).toBe("");
  expect(editor.innerHTML).not.toContain("stale-private-key");
  expect(context.onCommit).not.toHaveBeenCalled();
});

it("keeps the stored sentinel out of edits and reveals entered drafts locally", async () => {
  const { editor, context, input, committed, attr, query } = await mount();
  expect(attr("input", "aria-describedby")).toBe("credential-help");
  expect(input).toMatchObject({ value: "", placeholder: "••••••••" });
  expect(query("a")?.href).toBe("https://example.com/keys");
  input.focus();
  input.blur();
  expect(context.onCommit).not.toHaveBeenCalled();
  editInput(input, "synthetic-new-key");
  flush();
  revealButton(editor).click();
  flush();
  expect(input).toMatchObject({ type: "text", value: "synthetic-new-key" });
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await committed("synthetic-new-key");
});

it.each(["env", "file"] as const)("edits %s references; Cancel never patches", async (source) => {
  const id = source === "file" ? "/original/key" : "ORIGINAL_KEY";
  const { editor, context, committed, click } = await mount(reference(source, id, "original"));
  const { trigger } = await open(editor);
  expect(trigger.getAttribute("aria-describedby")).toBe("credential-help");
  expect(editor.querySelector<HTMLSelectElement>("select")!.value).toBe(source);
  expect(editor.querySelector('button[aria-label^="Provider:"]')?.textContent).toContain(
    "original",
  );
  expect(identifierInput(editor).value).toBe(id);
  editInput(await customProviderInput(editor), "changed");
  click("Cancel");
  expect(context.onCommit).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(trigger);
  await open(editor);
  expect(editor.querySelector('button[aria-label^="Provider:"]')?.textContent).toContain(
    "original",
  );
  editInput(await customProviderInput(editor), "changed");
  const changedSource = source === "env" ? "file" : "env";
  const changedId = changedSource === "file" ? "/changed/key" : "CHANGED_KEY";
  const select = editor.querySelector<HTMLSelectElement>("select")!;
  select.value = changedSource;
  select.dispatchEvent(new Event("change", { bubbles: true }));
  editInput(identifierInput(editor), changedId);
  flush();
  click("Save");
  await committed({ source: changedSource, provider: "changed", id: changedId });
});

it("toasts once for an unconfirmed reference save and keeps ordinary Save and Cancel", async () => {
  const { editor, context, toastHost, update, click } = await mount(
    reference("env", "ORIGINAL_KEY", "default", true),
  );
  const firstSave = createDeferred<boolean>();
  vi.mocked(context.onCommit)
    .mockImplementationOnce(async (_path, _value, reportUnconfirmed) => {
      reportUnconfirmed("unconfirmed");
      return firstSave.promise;
    })
    .mockResolvedValueOnce(true);
  const { dialog } = await open(editor);
  const id = identifierInput(editor);
  editInput(id, "CHANGED_KEY");
  flush();
  click("Save");
  // A toast can render before the pending operation is presented. Observe both transitions.
  await vi.waitFor(() => expect(button(editor, "Saving…").disabled).toBe(true));
  firstSave.resolve(false);
  await vi.waitFor(() =>
    expect(dialog.textContent).toContain("OpenClaw couldn’t confirm the save."),
  );
  expect(dialog.querySelectorAll('.app-toast[role="alert"]')).toHaveLength(1);
  expect(
    editor.querySelector('.plugin-credential__dialog [role="alert"]:not(.app-toast)'),
  ).toBeNull();
  expect(id.value).toBe("CHANGED_KEY");
  await vi.waitFor(() => expect(button(editor, "Save").disabled).toBe(false));
  expect(button(editor, "Cancel")).toBeDefined();
  const notice = toastHost.toasts[0];
  await update();
  expect(toastHost.toasts.map((toast) => toast.id)).toEqual([notice?.id]);
  editInput(id, "RETRIED_KEY");
  flush();
  expect(vi.mocked(context.onCommit).mock.calls[0]?.[1]).toEqual({
    source: "env",
    provider: "default",
    id: "CHANGED_KEY",
  });
  await vi.waitFor(() => expect(button(editor, "Save").disabled).toBe(false));
  click("Save");
  await vi.waitFor(() => expect(modal(editor)).toBeNull());
  expect(context.onCommit).toHaveBeenCalledTimes(2);
  expect(vi.mocked(context.onCommit).mock.calls[1]?.[1]).toEqual({
    source: "env",
    provider: "default",
    id: "RETRIED_KEY",
  });
});

it("toasts an unconfirmed discard without losing the reference draft", async () => {
  const { editor, context } = await mount(reference());
  const retried = createDeferred<boolean>();
  vi.mocked(context.onCommit).mockImplementationOnce(async (_path, _value, reportUnconfirmed) => {
    reportUnconfirmed("unconfirmed");
    return false;
  });
  vi.mocked(context.onDiscard)
    .mockImplementationOnce(async (reportUnconfirmed) => {
      reportUnconfirmed("unconfirmed");
      return false;
    })
    .mockReturnValueOnce(retried.promise);
  const { dialog } = await open(editor);
  const id = identifierInput(editor);
  editInput(id, "CHANGED_KEY");
  await vi.waitFor(() => expect(button(editor, "Save").disabled).toBe(false));
  button(editor, "Save").click();
  await vi.waitFor(() =>
    expect(dialog.textContent).toContain("OpenClaw couldn’t confirm the save."),
  );
  button(editor, "Cancel").click();
  await vi.waitFor(() => expect(dialog.textContent).toContain("Your draft is kept."));

  button(editor, "Cancel").click();
  await vi.waitFor(() => expect(button(editor, "Cancel").disabled).toBe(true));
  expect(identifierInput(editor)).toBe(id);
  expect(id.value).toBe("CHANGED_KEY");
  expect(modal(editor)).not.toBeNull();
  retried.resolve(true);
  await vi.waitFor(() => expect(modal(editor)).toBeNull());
});

it("keeps environment fallback inspect-only", async () => {
  const { editor, context, query } = await mount({ kind: "environment", envVar: "EXAMPLE_KEY" });
  await open(editor, "View source");
  expect(query(".plugin-credential__dialog input")).toBeNull();
  expect(editor.textContent).toContain("Change that environment variable at its source");
  expect(context.onCommit).not.toHaveBeenCalled();
});

it("keeps controls within a mobile viewport and rejects invalid environment IDs", async () => {
  const width = 390;
  const { editor, toastHost, context } = await mount({ kind: "missing" }, width);
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
  const { dialog } = await open(editor, "Use a secret reference");
  const rect = dialog.getBoundingClientRect();
  expect(rect.left).toBeGreaterThanOrEqual(0);
  expect(rect.right).toBeLessThanOrEqual(width);
  expect(rect.bottom).toBeLessThanOrEqual(844);
  const input = identifierInput(editor);
  editInput(input, "invalid lower-case env id");
  flush();
  expect(button(editor, "Save").disabled).toBe(true);
  expect(context.onCommit).not.toHaveBeenCalled();
  expect(toastHost.toasts).toHaveLength(0);
});

it("keeps an invalid saved value in the field description, not a toast", async () => {
  const { editor, toastHost, update } = await mount({ kind: "invalid" });
  await update({}, { value: { source: "env", provider: "default", id: "invalid value" } });
  const input = editor.querySelector("input")!;
  const descriptions = input.getAttribute("aria-describedby")?.split(" ") ?? [];
  expect(input.getAttribute("aria-invalid")).toBe("true");
  expect(descriptions.map((id) => document.getElementById(id)?.textContent)).toEqual([
    "Provider-owned credential help.",
    "OpenClaw can’t use the saved value. Enter a new value or use a secret reference.",
  ]);
  expect(editor.querySelector('[role="alert"]')).toBeNull();
  expect(toastHost.toasts).toHaveLength(0);
});

it("toasts once on a reported unconfirmed literal save without exposing the draft or adding Retry", async () => {
  const { editor, input, context, toastHost } = await mount();
  const draft = "synthetic-unconfirmed-literal";
  vi.mocked(context.onCommit).mockImplementationOnce(async (_path, _value, reportUnconfirmed) => {
    reportUnconfirmed("unconfirmed");
    return false;
  });
  editInput(input, draft);
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await vi.waitFor(() => expect(toastHost.toasts).toHaveLength(1));
  expect(toastHost.toasts[0]?.options.severity).toBe("error");
  expect(toastHost.toasts[0]?.options.durationMs).toBeUndefined();
  expect(toastHost.toasts[0]?.options.message).toBe(
    "OpenClaw couldn’t confirm the save. Your draft is still here.",
  );
  expect(input.value).toBe(draft);
  expect(editor.textContent).not.toContain("Retry");
  expect(context.onCommit).toHaveBeenCalledExactlyOnceWith(path, draft, expect.any(Function));
});

it("does not resubmit a literal on blur after Enter unless the field was edited again", async () => {
  const { input, context } = await mount();
  const commit = vi.mocked(context.onCommit);
  const pending = createDeferred<boolean>();
  commit.mockImplementationOnce(async (_path, _value, reportFailure) => {
    reportFailure("unconfirmed");
    return pending.promise;
  });
  commit.mockResolvedValueOnce(false);
  const draft = "synthetic-first-edit";
  input.focus();
  editInput(input, draft);
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await vi.waitFor(() => expect(input.disabled).toBe(true));
  pending.resolve(false);
  await vi.waitFor(() => expect(input.disabled).toBe(false));
  expect(input.value).toBe(draft);

  input.focus();
  expect(document.activeElement).toBe(input);
  input.blur();
  expect(commit).toHaveBeenCalledExactlyOnceWith(path, draft, expect.any(Function));

  input.focus();
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  expect(commit).toHaveBeenCalledTimes(2);
  expect(commit).toHaveBeenLastCalledWith(path, draft, expect.any(Function));
  await nextFrame();
  await vi.waitFor(() => expect(input.disabled).toBe(false));
  input.focus();
  editInput(input, "synthetic-second-edit");
  input.blur();
  expect(commit).toHaveBeenCalledTimes(3);
  expect(commit).toHaveBeenLastCalledWith(path, "synthetic-second-edit", expect.any(Function));
});

it("keeps the earlier Settings failure without toasting a queued credential that never sent", async () => {
  const { request, submissions, firstSet } = createDeferredSetServerMock();
  const { runtimeConfig } = createConfigCapabilityHarness(request);
  const { input, context, toastHost } = await mount();
  await runtimeConfig.ensureLoaded();
  vi.mocked(context.onCommit).mockImplementation((fieldPath, value, reportUnconfirmed) => {
    runtimeConfig.patchForm(fieldPath, value);
    return runtimeConfig.flushFormChanges(reportUnconfirmed);
  });
  runtimeConfig.patchForm(["count"], 2);
  const first = runtimeConfig.flushFormChanges();
  const draft = "synthetic-queued-credential";
  try {
    editInput(input, draft);
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await vi.waitFor(() => expect(input.disabled).toBe(true));
    firstSet.reject(
      new GatewayRequestError({ code: "UNAVAILABLE", message: "Earlier Settings write timed out" }),
    );
    await expect(first).resolves.toBe(false);
    await vi.waitFor(() => expect(input.disabled).toBe(false));
    expect(runtimeConfig.state.lastError).toContain("Earlier Settings write timed out");
    expect(submissions).toHaveLength(1);
    expect(submissions[0]?.raw).not.toContain(draft);
    expect(input.value).toBe(draft);
    expect(toastHost.toasts).toHaveLength(0);
  } finally {
    firstSet.resolve({});
    await first;
    runtimeConfig.dispose();
  }
});

it("rejects stale reference edits after config changes and clears on Gateway retirement", async () => {
  const { editor, context, update } = await mount(reference());
  await open(editor);
  await update({ baseHash: "different" });
  expect(editor.textContent).toContain("Configuration changed");
  expect(button(editor, "Save").disabled).toBe(true);
  await update({ gateway: retiredGateway() });
  expect(modal(editor)).toBeNull();
  expect(context.onCommit).not.toHaveBeenCalled();
});

it.each(["plugin", "permission"])("retires private references on %s changes", async (change) => {
  const { editor, context, update, query } = await mount(
    reference("file", "/private/key", "vault"),
  );
  await open(editor);
  await update(change === "plugin" ? { pluginId: "different" } : { canInspect: false });
  expect(modal(editor)).toBeNull();
  expect(query("input")?.value).not.toBe("/private/key");
  expect(context.onCommit).not.toHaveBeenCalled();
});

it("lets an administrator inspect a read-only reference without changing it", async () => {
  const { editor, context, update } = await mount(reference("env", "EXAMPLE_KEY"));
  await update({}, { disabled: true });
  await open(editor);
  expect(button(editor, "Save").disabled).toBe(true);
  expect([...dialogInputs(editor)].every((input) => input.disabled)).toBe(true);
  expect(editor.querySelector<HTMLButtonElement>('button[aria-label^="Provider:"]')?.disabled).toBe(
    true,
  );
  expect(context.onCommit).not.toHaveBeenCalled();
});

it("offers configured providers for the chosen source and preserves an unresolved saved alias", async () => {
  const { editor, context, update, committed } = await mount(
    reference("file", "/service/key", "retired", true),
    1174,
  );
  await update({
    configState: {
      ...createInitialConfigState(),
      configForm: {
        secrets: {
          defaults: { env: "environment", file: "team", exec: "vault" },
          providers: {
            shell: { source: "env" },
            team: { source: "file" },
            "team-backup": { source: "file" },
            vault: { source: "exec" },
          },
        },
      },
    },
  });
  await open(editor);
  const picker = editor.querySelector<HTMLButtonElement>('button[aria-label^="Provider:"]');
  expect(picker).not.toBeNull();
  expect(picker?.textContent).toContain("retired");
  picker!.click();
  await vi.waitFor(() =>
    expect(document.querySelector('[role="option"][data-value="team-backup"]')).not.toBeNull(),
  );
  expect(document.querySelector('[role="option"][data-value="vault"]')).toBeNull();
  document.querySelector<HTMLElement>('[role="option"][data-value="team-backup"]')!.click();
  flush();
  expect(context.onCommit).not.toHaveBeenCalled();
  button(editor, "Save").click();
  await committed({ source: "file", provider: "team-backup", id: "/service/key" });
});

it("uses the configured environment default only for new references", async () => {
  const { editor, context, update, committed } = await mount({ kind: "missing" });
  await update({
    configState: {
      ...createInitialConfigState(),
      configForm: { secrets: { defaults: { env: "shell-env" } } },
    },
  });
  await open(editor, "Use a secret reference");
  expect(editor.querySelector('button[aria-label^="Provider:"]')?.textContent).toContain(
    "shell-env",
  );
  editInput(identifierInput(editor), "SEARCH_API_KEY");
  flush();
  button(editor, "Save").click();
  await committed({ source: "env", provider: "shell-env", id: "SEARCH_API_KEY" });
  expect(context.onCommit).toHaveBeenCalledOnce();
});

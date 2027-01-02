/* @vitest-environment jsdom */

import { createSignal, flush, untrack } from "solid-js";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { registerModelSetupEnglish } from "../../i18n/locales/en-model-setup.ts";
import { registerEnglishCatalog } from "../../lib/reactive/i18n.ts";
import { installDialogPolyfill } from "../../test-helpers/modal-dialog.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { waitForFast } from "../../test-helpers/wait-for.ts";
import { ModelDialogHost } from "./model-dialog.tsx";
import type { ModelSetupWizardState } from "./state.ts";
import { ModelSetupWizard } from "./wizard-view-solid.tsx";

registerEnglishCatalog(registerModelSetupEnglish);

beforeEach(() => onTestFinished(installDialogPolyfill()));
afterEach(() => vi.useRealTimers());

const wizardDefaults = {
  mode: "auth" as const,
  refreshWarning: null,
  onValueChange: () => undefined,
  onAnswer: () => undefined,
  onCancel: () => undefined,
  onClose: () => undefined,
};

type StepState = Extract<ModelSetupWizardState, { phase: "step" }>;
function stepState(step: StepState["step"], busy = false): StepState {
  return { phase: "step", authChoice: "synthetic-provider", step, busy, validationError: null };
}

it("keeps the wizard draft mounted while typing and presenting a pending save", async () => {
  const [draft, setDraft] = createSignal("initial");
  const [saving, setSaving] = createSignal(false);
  const answer = vi.fn();
  const { container } = mountSolid(() => (
    <ModelSetupWizard
      {...wizardDefaults}
      state={stepState({ id: "access-code", type: "text", message: "Access code" })}
      busy={saving()}
      value={draft()}
      onValueChange={(value) => setDraft(String(value))}
      onAnswer={answer}
    />
  ));
  flush();
  const modal = container.querySelector("openclaw-modal-dialog")!;
  await modal.updateComplete;
  await waitForFast(() =>
    expect(container.querySelector("#model-setup-wizard-text-input")).not.toBeNull(),
  );
  const input = container.querySelector<HTMLInputElement>("#model-setup-wizard-text-input")!;
  input.focus();
  input.value = "initial typed";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  flush();

  expect(container.querySelector("openclaw-modal-dialog")).toBe(modal);
  expect(container.querySelector("#model-setup-wizard-text-input")).toBe(input);

  setSaving(true);
  flush();
  expect(container.querySelector("#model-setup-wizard-text-input")).toBe(input);
  expect([input.value, untrack(draft)]).toEqual(["initial typed", "initial typed"]);
  expect(input.disabled).toBe(true);
  expect(container.querySelector('[role="status"][aria-busy="true"]')?.textContent).toContain(
    "Working",
  );
  const cancel = [...container.querySelectorAll("button")].find(
    (button) => button.textContent?.trim() === "Cancel",
  );
  expect(cancel?.disabled).toBe(false);
  cancel?.focus();
  setSaving(false);
  flush();
  expect(input.disabled).toBe(false);
  expect(document.activeElement).toBe(input);

  input.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  expect(answer).toHaveBeenCalledExactlyOnceWith("initial typed");
});

it("shows live sign-in activity and focuses the primary action as each step changes", async () => {
  const [state, setState] = createSignal<ModelSetupWizardState>(
    stepState({
      id: "consent",
      type: "select",
      message: "Runs on this host.\n\nHost permissions apply.",
      options: [{ value: "continue", label: "Continue" }],
    }),
  );
  const [startingChat, setStartingChat] = createSignal(false);
  const startChat = vi.fn();
  const { container } = mountSolid(() => (
    <ModelSetupWizard
      {...wizardDefaults}
      state={state()}
      doneMessage="Provider is connected"
      doneAction={{ label: "Start a new chat", disabled: startingChat(), onClick: startChat }}
      value="continue"
    />
  ));
  flush();
  await container.querySelector("openclaw-modal-dialog")!.updateComplete;
  const wizard = container.querySelector(".model-setup-wizard");
  await waitForFast(() => expect(document.activeElement?.textContent).toContain("Continue"));
  const deviceStep = {
    id: "device-code",
    type: "progress" as const,
    executor: "gateway" as const,
    externalUrl: "https://example.com/sign-in",
    deviceCode: { code: "ABCD-1234" },
  };
  setState(stepState(deviceStep, true));
  flush();
  expect(document.activeElement?.textContent).toContain("Reopen browser tab");
  await waitForFast(() => expect(container.querySelector(".wizard-sign-in__title")).not.toBeNull());
  expect(container.querySelector(".wizard-sign-in__title")?.textContent).toBe(
    "Enter this code in your browser",
  );
  const status = container.querySelector('.wizard-sign-in [role="status"]');
  expect(status?.textContent).toContain("Waiting for sign-in");
  expect(container.querySelector(".wizard-sign-in__ring")).not.toBeNull();
  const code = container.querySelector("code");
  expect(container.querySelector("code")?.textContent).toBe("ABCD-1234");
  const verifyStep = {
    ...deviceStep,
    id: "verify",
    deviceCode: { code: "ABCD-1234" },
    message: "Verifying access…",
    progressMessage: "Verifying access…",
  };
  setState(stepState(verifyStep, true));
  flush();
  expect(container.querySelectorAll(".wizard-sign-in__ring")).toHaveLength(1);
  expect(status?.textContent).toContain("Verifying access…");
  expect(container.querySelector("code")).toBe(code);
  setState({ phase: "done" });
  flush();
  expect(container.querySelectorAll(".model-setup-wizard")).toHaveLength(1);
  expect(container.querySelector(".model-setup-wizard")).toBe(wizard);
  expect(wizard?.textContent).toContain("Provider is connected");
  expect(container.querySelector(".wizard-sign-in")).toBeNull();
  const primary = container.querySelector<HTMLButtonElement>("[data-login-start-chat]")!;
  expect(document.activeElement).toBe(primary);
  expect(container.querySelector(".wizard-step__spinner")).toBeNull();
  primary.click();
  expect(startChat).toHaveBeenCalledOnce();
  setStartingChat(true);
  flush();
  expect([primary.disabled, primary.getAttribute("aria-busy")]).toEqual([true, "true"]);
  expect(primary.querySelector(".btn__spinner")).not.toBeNull();
});

it.each(["error", "cancelled"] as const)(
  "distinguishes retained %s feedback dismissal from closing the provider flow",
  async (phase) => {
    const [state, setState] = createSignal<ModelSetupWizardState>({
      phase,
      message: "Synthetic terminal result",
    });
    const [open, setOpen] = createSignal(true);
    const dismiss = vi.fn(() => setState({ phase: "idle" }));
    const close = vi.fn(() => setOpen(false));
    const { container } = mountSolid(() => (
      <ModelDialogHost open={open()} onClose={close}>
        <ModelSetupWizard {...wizardDefaults} state={state()} value={undefined} onClose={dismiss} />
      </ModelDialogHost>
    ));
    flush();
    await container.querySelector("openclaw-modal-dialog")!.updateComplete;
    const dialog = container.querySelector("openclaw-modal-dialog");
    const feedbackClose = container.querySelector<HTMLButtonElement>(
      "openclaw-modal-actions button",
    );
    expect(feedbackClose?.textContent?.trim()).toBe("Close");
    feedbackClose!.click();
    flush();
    expect(dismiss).toHaveBeenCalledOnce();
    expect(close).not.toHaveBeenCalled();
    expect(container.querySelector("openclaw-modal-dialog")).toBe(dialog);
    setState({ phase, message: "Synthetic terminal result" });
    flush();
    await waitForFast(() =>
      expect(container.querySelector(".model-provider-flow__close")).not.toBeNull(),
    );
    container.querySelector<HTMLButtonElement>(".model-provider-flow__close")!.click();
    flush();
    await waitForFast(() => expect(close).toHaveBeenCalledOnce());
    expect(dismiss).toHaveBeenCalledTimes(2);
  },
);

it.each<StepState["step"]>([
  {
    id: "reuse",
    type: "select",
    message: "How do you want to continue?",
    options: [
      { label: "Reuse my existing account", value: "reuse" },
      { label: "Sign in with a different account", value: "new" },
    ],
  },
  { id: "overwrite", type: "confirm", message: "Replace the saved key?" },
])("leaves cancelling a $type question to the close button", async (step) => {
  const cancel = vi.fn();
  const { container } = mountSolid(() => (
    <ModelSetupWizard
      {...wizardDefaults}
      state={stepState(step)}
      value={undefined}
      onCancel={cancel}
    />
  ));
  flush();
  await container.querySelector("openclaw-modal-dialog")!.updateComplete;
  const answers =
    step.type === "confirm" ? ["No", "Yes"] : step.options!.map((option) => option.label);
  await waitForFast(() =>
    expect(
      Array.from(container.querySelectorAll(".model-setup-wizard__body button"), (button) =>
        button.textContent?.trim(),
      ),
    ).toEqual(answers),
  );
  container.querySelector<HTMLButtonElement>('[aria-label="Cancel"]')!.click();
  expect(cancel).toHaveBeenCalledOnce();
});

const redirectStep = {
  id: "oauth",
  type: "progress" as const,
  executor: "gateway" as const,
  externalUrl: "https://example.com/authorize",
};

it("presents browser sign-in as a provider badge with quiet recovery and corner cancel", async () => {
  vi.useFakeTimers();
  const cancel = vi.fn();
  const { container } = mountSolid(() => (
    <ModelSetupWizard
      {...wizardDefaults}
      state={{ ...stepState(redirectStep, true), authLabel: "Linear" }}
      value={undefined}
      onCancel={cancel}
    />
  ));
  flush();
  await container.querySelector("openclaw-modal-dialog")!.updateComplete;

  expect(container.querySelector(".wizard-sign-in__title")?.textContent).toBe(
    "Continue in your browser",
  );
  await waitForFast(() => expect(container.querySelector(".wizard-sign-in__lead")).not.toBeNull());
  expect(container.querySelector(".wizard-sign-in__lead")?.textContent).toBe(
    "Linear is open in a new tab. Approve access there. This window updates by itself.",
  );
  expect(container.querySelector('.wizard-sign-in [role="status"]')?.textContent).toBe(
    "Waiting for Linear…",
  );
  const link = container.querySelector<HTMLAnchorElement>(".wizard-step__external-link")!;
  expect([link.textContent, link.classList.contains("primary")]).toEqual([
    "Reopen browser tab",
    false,
  ]);
  expect(container.querySelector(".wizard-sign-in__link")?.textContent).toBe("Copy sign-in link");
  expect(container.querySelector(".btn.primary")).toBeNull();
  expect(
    [...container.querySelectorAll("button")].some(
      (button) => button.textContent?.trim() === "Cancel",
    ),
  ).toBe(false);

  container.querySelector<HTMLButtonElement>('[aria-label="Cancel sign-in"]')!.click();
  expect(cancel).toHaveBeenCalledOnce();

  vi.advanceTimersByTime(45_000);
  flush();
  expect(container.querySelector(".wizard-sign-in__callout")?.textContent).toContain(
    "OpenClaw is still waiting for sign-in to finish. If you haven’t approved access, select Try again to reopen the sign-in page.",
  );
  expect([link.textContent, link.classList.contains("primary")]).toEqual(["Try again", true]);
});

it("shows device-code expiry only near the end and retires an expired code", async () => {
  vi.useFakeTimers();
  const { container } = mountSolid(() => (
    <ModelSetupWizard
      {...wizardDefaults}
      state={{
        ...stepState(
          { ...redirectStep, id: "device", deviceCode: { code: "WDJB-MJHT", expiresInMinutes: 7 } },
          true,
        ),
        authLabel: "GitHub",
      }}
      value={undefined}
    />
  ));
  flush();
  await container.querySelector("openclaw-modal-dialog")!.updateComplete;

  expect(container.querySelector(".wizard-sign-in__lead")?.textContent).toBe(
    "GitHub is open in a new tab. Enter the code shown here if prompted, or check that the codes match. After approving, return to this OpenClaw window to see the result.",
  );
  expect(container.querySelector("code")?.textContent).toBe("WDJB-MJHT");
  expect(container.textContent).not.toContain("Expires in");

  vi.advanceTimersByTime(3 * 60_000);
  flush();
  expect(container.textContent).toContain("Expires in 4 minutes");

  vi.advanceTimersByTime(4 * 60_000);
  flush();
  expect(container.querySelector(".wizard-sign-in__ring, .wizard-sign-in code")).toBeNull();
  expect(container.querySelector('[role="alert"]')?.textContent).toContain(
    "The sign-in timer ended. If you haven’t approved access, select Cancel sign-in and start again.",
  );
  expect(container.querySelector(".wizard-sign-in__title, .wizard-sign-in__lead")).toBeNull();
});

it.each([
  ["device_code_expired", "Start sign-in again", "retry"],
  ["consent_denied", "Retry this step", "retry"],
  ["callback_port_busy", "Open settings", "settings"],
  [undefined, "Start sign-in again", "retry"],
  ["rate_limited", undefined, "Wait a few minutes, then start sign-in again."],
  ["admin_blocked", undefined, "Ask your administrator to allow this sign-in."],
] as const)("offers the one recovery core owns for %s", async (reason, button, outcome) => {
  const recovery = { onRetry: vi.fn(), onOpenSettings: vi.fn() };
  const { container } = mountSolid(() => (
    <ModelSetupWizard
      {...wizardDefaults}
      state={{ phase: "error", message: "The provider said no.", reason }}
      busy={false}
      value={undefined}
      recovery={recovery}
    />
  ));
  flush();
  await container.querySelector("openclaw-modal-dialog")!.updateComplete;
  const actions = [...container.querySelectorAll(".model-setup-wizard__footer button")];
  if (!button) {
    expect(actions).toHaveLength(0);
    expect(container.textContent).toContain(outcome);
    return;
  }
  expect(actions.map((action) => action.textContent?.trim())).toEqual(["Close", button]);
  (actions[1] as HTMLButtonElement).click();
  expect(
    outcome === "settings" ? recovery.onOpenSettings : recovery.onRetry,
  ).toHaveBeenCalledOnce();
  expect(container.textContent).not.toMatch(/openclaw models auth login/);
});

it("offers no retry when the page no longer knows which sign-in failed", async () => {
  const { container } = mountSolid(() => (
    <ModelSetupWizard
      {...wizardDefaults}
      state={{ phase: "error", message: "This sign-in session ended." }}
      busy={false}
      value={undefined}
      recovery={{ onOpenSettings: vi.fn() }}
    />
  ));
  flush();
  await container.querySelector("openclaw-modal-dialog")!.updateComplete;
  expect(container.querySelector(".model-setup-wizard__footer")).toBeNull();
  expect(container.querySelector(".oc-dialog__close")).not.toBeNull();
});

it("links the page a failed sign-in sends people to", async () => {
  const { container } = mountSolid(() => (
    <ModelSetupWizard
      {...wizardDefaults}
      state={{ phase: "error", message: "Change them at https://provider.example/privacy." }}
      busy={false}
      value={undefined}
    />
  ));
  flush();
  await container.querySelector("openclaw-modal-dialog")!.updateComplete;
  const text = container.querySelector(".model-setup-wizard__error-text")!;
  expect(text.textContent).toBe("Change them at https://provider.example/privacy.");
  expect(text.querySelector("a")?.getAttribute("href")).toBe("https://provider.example/privacy");
});

it.each([
  ["waiting browser sign-in", "progress", false],
  ["pasted-address sign-in", "text", true],
] as const)("shows why an open %s has not finished", async (_name, type, externalAuthInput) => {
  const message = "Sign-in was not allowed. Go back to the sign-in page and allow access.";
  const { container } = mountSolid(() => (
    <ModelSetupWizard
      {...wizardDefaults}
      state={{
        ...stepState({
          id: "sign-in",
          type,
          executor: type === "progress" ? "gateway" : "client",
          externalUrl: "https://provider.example/sign-in",
          progressMessage: message,
          reason: "consent_denied",
        }),
        externalAuthInput,
      }}
      busy={false}
      value={undefined}
    />
  ));
  flush();
  await container.querySelector("openclaw-modal-dialog")!.updateComplete;
  await waitForFast(() => expect(container.querySelector("[role=alert]")).not.toBeNull());
  const alert = container.querySelector("[role=alert]");
  expect(alert?.textContent).toBe(message);
  expect(container.querySelector(".wizard-sign-in, .wizard-sign-in--paste")?.contains(alert!)).toBe(
    !externalAuthInput,
  );
  if (externalAuthInput) {
    const input = container.querySelector("#model-setup-wizard-text-input")!;
    expect(input.compareDocumentPosition(alert!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  } else {
    expect(container.querySelector(".wizard-step__external-link.primary")).not.toBeNull();
  }
});

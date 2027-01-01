import { createComponent, createSignal } from "solid-js";
import { expect, it, onTestFinished, vi } from "vitest";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import "../../test-helpers/load-styles.ts";
import "../../styles/model-setup.css";
import type { ModelSetupWizardState } from "./state.ts";
import { ModelSetupWizard } from "./wizard-view-solid.tsx";

it.runIf("__vitest_browser__" in globalThis)(
  "fits the dialog to its content and centers the model readiness message",
  async () => {
    const [state, setState] = createSignal<ModelSetupWizardState>({
      phase: "starting",
      authChoice: "meta/muse-code",
      authLabel: "Muse Code",
    });
    const startChat = vi.fn();
    const close = vi.fn();
    const container = document.body.appendChild(document.createElement("div"));
    const view = mountSolid(
      () =>
        createComponent(ModelSetupWizard, {
          mode: "auth",
          get state() {
            return state();
          },
          refreshWarning: null,
          doneMessage: "Muse Code is ready",
          doneDescription: "Muse Spark 1.3 is ready for your agent.",
          doneAction: { label: "Start a new chat with Muse Spark 1.3", onClick: startChat },
          value: undefined,
          onValueChange: () => undefined,
          onAnswer: () => undefined,
          onCancel: () => undefined,
          onClose: close,
        }),
      { container },
    );
    onTestFinished(() => {
      view.unmount();
      container.remove();
    });
    await waitForSolid(() => expect(container.querySelector("dialog")?.open).toBe(true));
    const wizard = container.querySelector<HTMLElement>(".model-setup-wizard")!;
    setState({
      phase: "step",
      authChoice: "meta/muse-code",
      step: {
        id: "reuse",
        type: "select",
        message: "How do you want to continue?",
        options: [
          { label: "Reuse", value: "reuse" },
          { label: "Mit einem anderen, bisher nicht verwendeten Konto ".repeat(3), value: "new" },
        ],
      },
      busy: false,
      validationError: null,
    });
    await waitForSolid(() => {
      const [question, ...answers] = Array.from(
        container.querySelectorAll(".wizard-step__message, .wizard-step__choices button"),
        (item) => item.getBoundingClientRect(),
      );
      expect(answers.map((item) => item.width)).toEqual([question!.width, question!.width]);
      expect(answers[0]!.top - question!.bottom).toBe(12);
      expect(answers[1]!.top - answers[0]!.bottom).toBe(8);
      expect(wizard.getBoundingClientRect().bottom - answers[1]!.bottom).toBe(20);
    });
    setState({ phase: "done", authLabel: "Muse Code" });
    await waitForSolid(() =>
      expect(container.querySelector(".model-setup-wizard__success-title")?.textContent).toBe(
        "Muse Code is ready",
      ),
    );
    const success = container.querySelector<HTMLElement>(".model-setup-wizard__success")!;
    const mark = success.querySelector<HTMLElement>(".model-setup-wizard__success-icon")!;
    const title = success.querySelector<HTMLElement>("h2")!;
    const description = success.querySelector<HTMLElement>("p")!;
    const markBounds = mark.getBoundingClientRect();
    const successBounds = success.getBoundingClientRect();
    expect(markBounds.left + markBounds.width / 2).toBeCloseTo(
      successBounds.left + successBounds.width / 2,
      0,
    );
    expect(title.getBoundingClientRect().top).toBeGreaterThan(markBounds.bottom);
    expect(description.getBoundingClientRect().top).toBeGreaterThan(
      title.getBoundingClientRect().bottom,
    );
    expect(description.textContent).toBe("Muse Spark 1.3 is ready for your agent.");
    const actions = [
      ...container.querySelectorAll<HTMLButtonElement>(".model-setup-wizard__footer button"),
    ];
    expect(actions.map((button) => button.textContent?.trim())).toEqual([
      "Close",
      "Start a new chat with Muse Spark 1.3",
    ]);
    actions[0]!.click();
    actions[1]!.click();
    expect(startChat).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
  },
);

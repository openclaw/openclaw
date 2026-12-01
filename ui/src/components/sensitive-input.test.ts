/* @vitest-environment jsdom */
import { createComponent, createSignal } from "solid-js";
import { expect, it, vi } from "vitest";
import { t } from "../i18n/index.ts";
import { mountSolid } from "../test-helpers/mount-solid.ts";
import { flush } from "../test-helpers/solid-settle.ts";
import { SensitiveInput } from "./sensitive-input.tsx";

type Props = Parameters<typeof SensitiveInput>[0];
function fixture(props: (defaults: Props) => Props = (defaults) => defaults) {
  const defaults = {
    id: "secret",
    value: "secret",
    revealed: false,
    onInput: vi.fn(),
    onToggle: vi.fn(),
  };
  const { container } = mountSolid(() => createComponent(SensitiveInput, props(defaults)));
  return {
    ...defaults,
    input: container.querySelector<HTMLInputElement>("[data-sensitive-value]")!,
    mask: container.querySelector<HTMLElement>(".oc-sensitive-mask[data-sensitive-mask]")!,
    maskText: container.querySelector<HTMLElement>("[data-sensitive-mask-text]")!,
    toggle: container.querySelector<HTMLButtonElement>(".oc-sensitive-toggle")!,
  };
}
it.each([false, true])("handles visibility and mask edits (revealed=%s)", (revealed) => {
  const { input, mask, maskText, toggle, onInput, onToggle } = fixture((defaults) => ({
    ...defaults,
    revealed,
  }));
  expect(input).toMatchObject({ type: revealed ? "text" : "password", value: "secret" });
  expect(mask.hidden).toBe(revealed);
  expect(toggle.dataset.sensitiveIcon).toBe(revealed ? "eye-off" : "eye");
  const label = revealed ? "configForm.hideValue" : "configForm.revealValue";
  expect(toggle.getAttribute("aria-label")).toBe(t(label));
  expect(toggle.getAttribute("aria-pressed")).toBe(String(revealed));
  if (revealed) {
    toggle.click();
    expect(onToggle).toHaveBeenCalledOnce();
    return;
  }
  expect(maskText.textContent).toBe("******");
  input.value = "longer-key";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.scrollLeft = 12;
  input.dispatchEvent(new Event("scroll"));
  expect(onInput).toHaveBeenCalledWith("longer-key");
  expect(maskText).toMatchObject({
    textContent: "**********",
    style: { transform: "translateX(-12px)" },
  });
  input.value = "👨‍👩‍👧‍👦x";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  expect(maskText.textContent).toBe("**");
});

it("keeps a controlled concealed value usable after clearing and restoring it", () => {
  let restore!: (value: string) => void;
  const { input, maskText } = fixture((defaults) => {
    const [value, setValue] = createSignal("secret", { ownedWrite: true });
    restore = setValue;
    return {
      ...defaults,
      get value() {
        return value();
      },
      onInput: setValue,
    };
  });
  input.value = "";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  flush();
  expect(maskText.textContent).toBe("");
  restore("restored");
  flush();
  expect([input.value, maskText.textContent]).toEqual(["restored", "********"]);
});

it("preserves multiline newlines while masking, scrolling, and toggling reveal", () => {
  const pem = "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----";
  const maskedPem = `${"*".repeat(27)}\n***\n${"*".repeat(25)}`;
  let setRevealed!: (value: boolean) => void;
  const onInput = vi.fn();
  const { container } = mountSolid(() => {
    const [revealed, updateRevealed] = createSignal(false, { ownedWrite: true });
    setRevealed = updateRevealed;
    return createComponent(SensitiveInput, {
      id: "pem-secret",
      name: "value",
      multiline: true,
      value: pem,
      get revealed() {
        return revealed();
      },
      onInput,
      onToggle: () => updateRevealed((current) => !current),
    });
  });
  const textarea = container.querySelector<HTMLTextAreaElement>("textarea[data-sensitive-value]")!;
  const mask = container.querySelector<HTMLElement>(".oc-sensitive-mask[data-sensitive-mask]")!;
  const maskText = container.querySelector<HTMLElement>("[data-sensitive-mask-text]")!;
  const toggle = container.querySelector<HTMLButtonElement>(".oc-sensitive-toggle")!;

  expect(textarea).not.toBeNull();
  expect(textarea.hasAttribute("data-1p-ignore")).toBe(true);
  expect(textarea.value).toBe(pem);
  expect(mask.hidden).toBe(false);
  expect(maskText.textContent).toBe(maskedPem);
  expect(toggle.getAttribute("aria-pressed")).toBe("false");

  const updated = "line-one\nline-two\nline-three";
  textarea.value = updated;
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
  textarea.scrollLeft = 8;
  textarea.scrollTop = 24;
  textarea.dispatchEvent(new Event("scroll"));
  expect(onInput).toHaveBeenCalledWith(updated);
  expect(maskText.textContent).toBe("********\n********\n**********");
  expect(maskText.style.transform).toBe("translate(-8px, -24px)");

  setRevealed(true);
  flush();
  expect(mask.hidden).toBe(true);
  expect(textarea.value).toBe(updated);
  expect(toggle.getAttribute("aria-pressed")).toBe("true");
});

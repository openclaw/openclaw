/* @vitest-environment jsdom */

import { flush } from "solid-js";
import { describe, expect, it } from "vitest";
import { mount, props } from "./view.test-support.tsx";

describe("provider API key sensitive input", () => {
  it("masks the API key input with a show/hide toggle and data-1p-ignore", () => {
    const container = mount(
      props({
        keyEditorProvider: "openai",
        keyDraft: "sk-synthetic-123",
      }),
    );
    const provider = container.querySelector('[data-provider-id="openai"]')!;
    const input = provider.querySelector<HTMLInputElement>(".model-providers__inline-form input")!;
    const toggle = provider.querySelector<HTMLButtonElement>(
      ".model-providers__inline-form .oc-sensitive-toggle",
    )!;
    expect(input.type).toBe("password");
    expect(input.hasAttribute("data-1p-ignore")).toBe(true);
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    toggle.click();
    flush();
    expect(input.type).toBe("text");
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    toggle.click();
    flush();
    expect(input.type).toBe("password");
  });
});

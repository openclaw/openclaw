/* @vitest-environment jsdom */

import { afterEach, describe, expect, it } from "vitest";
import { mountFailure } from "../components/login-gate.test-support.ts";
import { createApplicationGatewaySnapshot } from "../test-helpers/application-context-fixtures.ts";
import {
  adoptBootComposer,
  bootDraftAccount,
  bootComposerElement,
  retireBootComposer,
  settleBootComposer,
  takeBootComposer,
} from "./boot-composer.ts";
import { makeBootRecord } from "./bootstrap.test-support.ts";
import { canReloadControlUiDocument } from "./document-reload-guard.ts";

function bootDocument(chat = true) {
  document.documentElement.toggleAttribute("data-openclaw-boot-chat", chat);
  document.body.innerHTML =
    '<main id="frame"><textarea id="openclaw-boot-composer"></textarea></main><div id="next"></div>';
  return document.getElementById("openclaw-boot-composer") as HTMLTextAreaElement;
}

afterEach(() => {
  retireBootComposer();
  document.documentElement.removeAttribute("data-openclaw-boot-chat");
  document.body.replaceChildren();
});

describe("boot composer", () => {
  it.each([
    { viewer: "profile-a", profile: null, scope: "scope-b", expected: "changed" },
    { viewer: undefined, profile: null, scope: "scope-b", expected: "changed" },
    { viewer: "profile-a", profile: { id: "profile-a" }, scope: "scope-b", expected: "matched" },
    { viewer: "profile-a", profile: null, scope: "scope-a", expected: "unknown" },
    { viewer: "profile-b", profile: null, scope: "scope-b", expected: "unknown" },
    { viewer: "profile-a", profile: null, scope: undefined, expected: "pending" },
    { viewer: undefined, profile: null, scope: undefined, expected: "pending" },
    { viewer: "profile-b", profile: null, scope: undefined, expected: "unknown" },
    { viewer: "profile-a", profile: { id: "profile-a" }, scope: undefined, expected: "matched" },
  ])(
    "classifies an unavailable or confirmed viewer after sign-in: $expected",
    ({ viewer, profile, scope, expected }) => {
      const record = makeBootRecord("wss://gateway.example.test", {
        profileId: "profile-a",
        recoveryScope: "scope-a",
      });
      const snapshot = createApplicationGatewaySnapshot({
        phase: "connected",
        selfUser: profile,
        selfProfileFailed: profile === null,
        hello: {
          type: "hello-ok",
          protocol: 1,
          auth: { role: "operator", scopes: [], recoveryScope: scope },
        },
      });
      expect(bootDraftAccount(snapshot, record, viewer)).toBe(expected);
    },
  );

  it.each([false, true])("hands off the boot composer (pairing=%s)", async (pairing) => {
    const textarea = bootDocument();
    textarea.value = "Ship it";
    textarea.setAttribute("data-submit-queued", "");
    textarea.setAttribute("data-focused", "");
    textarea.focus();
    adoptBootComposer(true);
    expect(canReloadControlUiDocument()).toBe(false);

    document.getElementById("frame")!.remove();
    expect(document.activeElement).not.toBe(textarea);
    document.getElementById("next")!.append(bootComposerElement()!);
    settleBootComposer();
    expect(document.activeElement).toBe(textarea);

    if (pairing) {
      const gate = await mountFailure("pairing required", "PAIRING_REQUIRED");
      expect(gate.querySelector("textarea")).toBe(textarea);
      expect(document.activeElement).toBe(textarea);
      expect(gate.textContent).toContain("Queued: sends after reconnecting to the same account");
      const button = gate.querySelector<HTMLButtonElement>("label + button")!;
      expect(button.textContent).toBe("Cancel queued send");
      button.focus();
      button.click();
      await gate.updateComplete;
      expect(document.activeElement).toBe(button);
      expect(textarea.hasAttribute("data-submit-queued")).toBe(false);
      expect(button.textContent).toBe("Queue send");
      for (const text of ["", "Ship it"]) {
        textarea.value = text;
        textarea.dispatchEvent(new Event("input", { bubbles: true }));
        await gate.updateComplete;
        expect(button.disabled).toBe(!text);
      }
      button.click();
      textarea.focus();
    }
    textarea.setSelectionRange(2, 4, "backward");
    expect(takeBootComposer()).toEqual({
      text: "Ship it",
      submit: true,
      focused: true,
      selection: [2, 4, "backward"],
      scroll: [0, 0],
    });
    expect(textarea.isConnected).toBe(false);
    expect(takeBootComposer()).toBeNull();
    expect(canReloadControlUiDocument()).toBe(true);
    document.body.append(textarea);
    retireBootComposer();
    adoptBootComposer(true);
    expect(takeBootComposer()).toBeNull();
  });

  it("captures the connected viewport before a frame move without waiting for scroll events", () => {
    const textarea = bootDocument();
    textarea.value = "First line\nSecond line\nThird line";
    textarea.setAttribute("data-focused", "");
    textarea.scrollLeft = 11;
    textarea.scrollTop = 43;
    adoptBootComposer(true);

    textarea.scrollLeft = 17;
    textarea.scrollTop = 67;
    const moving = bootComposerElement()!;
    document.getElementById("frame")!.remove();
    textarea.scrollLeft = 0;
    textarea.scrollTop = 0;
    expect(bootComposerElement()).toBe(moving);
    document.getElementById("next")!.append(moving);
    settleBootComposer();
    expect([textarea.scrollLeft, textarea.scrollTop]).toEqual([17, 67]);
    expect(document.activeElement).toBe(textarea);

    document.getElementById("next")!.remove();
    textarea.scrollLeft = 0;
    textarea.scrollTop = 0;
    expect(bootComposerElement()).toBe(textarea);
    expect(takeBootComposer()?.scroll).toEqual([17, 67]);
  });

  it("protects current text until cleared and releases browser protection when retired", () => {
    const textarea = bootDocument();
    adoptBootComposer(true);
    expect(canReloadControlUiDocument()).toBe(true);
    textarea.value = "Keep this early input";
    expect(canReloadControlUiDocument(true)).toBe(false);
    expect(document.activeElement).toBe(textarea);
    const blocked = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(blocked);
    expect(blocked.defaultPrevented).toBe(true);
    textarea.value = "";
    expect(canReloadControlUiDocument()).toBe(true);
    textarea.value = "Retired with its linked session";
    retireBootComposer();
    expect(canReloadControlUiDocument()).toBe(true);
    const retired = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(retired);
    expect(retired.defaultPrevented).toBe(false);
  });

  it("does not steal focus the operator moved elsewhere", () => {
    const textarea = bootDocument();
    adoptBootComposer(true);
    settleBootComposer();
    expect(document.activeElement).not.toBe(textarea);
    expect(takeBootComposer()).toMatchObject({ text: "", submit: false, focused: false });
  });

  it("discards early input when history leaves the linked session", () => {
    const textarea = bootDocument();
    adoptBootComposer(true);
    textarea.value = "Not for the next page";
    expect(canReloadControlUiDocument()).toBe(false);
    window.dispatchEvent(new PopStateEvent("popstate"));
    expect(textarea.isConnected).toBe(false);
    expect(takeBootComposer()).toBeNull();
    expect(canReloadControlUiDocument()).toBe(true);
  });

  it.each([
    { name: "outside chat routes", chat: false, application: true },
    { name: "in document views", chat: true, application: false },
  ])("removes the frame's composer $name", ({ chat, application }) => {
    const textarea = bootDocument(chat);
    adoptBootComposer(application);
    expect(textarea.isConnected).toBe(false);
    expect(bootComposerElement()).toBeNull();
  });
});

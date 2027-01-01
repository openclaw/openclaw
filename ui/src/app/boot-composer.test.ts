/* @vitest-environment jsdom */

import { gatewayCredentialScope } from "@openclaw/gateway-client/browser";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CONTROL_UI_BOOTSTRAP_CONFIG_ATTRIBUTE } from "../../../src/gateway/control-ui-bootstrap-contract.js";
import { createStorageMock } from "../test-helpers/storage.ts";
import {
  adoptBootComposer,
  bootComposerElement,
  retireBootComposer,
  settleBootComposer,
  takeBootComposer,
} from "./boot-composer.ts";
import { prepareApplicationStartup } from "./bootstrap-connection.ts";
import { makeBootRecord } from "./bootstrap.test-support.ts";
import { canReloadControlUiDocument } from "./document-reload-guard.ts";
import { loadSettings, patchSettings } from "./settings.ts";

beforeEach(() => {
  vi.stubGlobal("localStorage", createStorageMock());
  vi.stubGlobal("sessionStorage", createStorageMock());
  patchSettings({ gatewayUrl: window.location.origin.replace(/^http/, "ws") });
});

function bootDocument(chat = true) {
  document.documentElement.toggleAttribute("data-openclaw-boot-chat", chat);
  document.body.innerHTML =
    '<main id="frame"><textarea id="openclaw-boot-composer"></textarea></main><div id="next"></div>';
  return document.getElementById("openclaw-boot-composer") as HTMLTextAreaElement;
}

afterEach(() => {
  retireBootComposer();
  document.documentElement.removeAttribute("data-openclaw-boot-chat");
  document.documentElement.removeAttribute(CONTROL_UI_BOOTSTRAP_CONFIG_ATTRIBUTE);
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

describe("boot composer", () => {
  it.each([
    { source: "unknown", current: null, accepted: false },
    { source: "unknown", current: "account-b", accepted: false },
    { source: "cached", current: "account-b", accepted: false },
    { source: "document", current: "account-b", accepted: false },
    { source: "cached", current: "account-a", accepted: true },
    { source: "document", current: "account-a", accepted: true },
  ])("admits a $source startup draft for $current: $accepted", ({ source, current, accepted }) => {
    const gatewayUrl = loadSettings().gatewayUrl;
    const scope = gatewayCredentialScope(gatewayUrl);
    if (source === "cached") {
      localStorage.setItem(
        `openclaw.control.bootRecord.v1:${scope}`,
        JSON.stringify(
          makeBootRecord(scope, {
            authMethod: "trusted-proxy",
            recoveryScope: "account-a-scope",
            credential: "",
            profileId: "account-a",
          }),
        ),
      );
    }
    if (source === "document") {
      document.documentElement.setAttribute(
        CONTROL_UI_BOOTSTRAP_CONFIG_ATTRIBUTE,
        JSON.stringify({ basePath: "", preferences: { profileId: "account-a" } }),
      );
    }
    const textarea = bootDocument();
    textarea.value = "Synthetic private startup draft";
    textarea.setAttribute("data-submit-queued", "");
    adoptBootComposer(prepareApplicationStartup());
    document.documentElement.setAttribute(
      CONTROL_UI_BOOTSTRAP_CONFIG_ATTRIBUTE,
      JSON.stringify({ basePath: "", preferences: { profileId: current } }),
    );
    const result = takeBootComposer(current, gatewayUrl);
    expect(result).toEqual(
      accepted
        ? {
            text: "Synthetic private startup draft",
            submit: source === "document",
            focused: false,
            selection: [31, 31, "none"],
            scroll: [0, 0],
          }
        : null,
    );
    expect(bootComposerElement()).toBeNull();
    expect(canReloadControlUiDocument()).toBe(true);
  });

  it.each([
    { currentScope: "account-a-scope", accepted: true },
    { currentScope: "account-b-scope", accepted: false },
    { currentScope: undefined, accepted: false },
  ])(
    "requires matching recovery scope without a profile: $currentScope",
    ({ currentScope, accepted }) => {
      const gatewayUrl = loadSettings().gatewayUrl;
      const scope = gatewayCredentialScope(gatewayUrl);
      localStorage.setItem(
        `openclaw.control.bootRecord.v1:${scope}`,
        JSON.stringify(
          makeBootRecord(scope, {
            authMethod: "trusted-proxy",
            credential: "",
            profileId: null,
            recoveryScope: "account-a-scope",
          }),
        ),
      );
      const textarea = bootDocument();
      textarea.value = "Synthetic private startup draft";
      textarea.setAttribute("data-submit-queued", "");
      adoptBootComposer(prepareApplicationStartup());
      const result = takeBootComposer(null, gatewayUrl, currentScope);
      expect(result?.text ?? null).toBe(accepted ? textarea.value : null);
      expect(result?.submit ?? false).toBe(false);
      expect(bootComposerElement()).toBeNull();
    },
  );

  it.each(["account-a", "account-b"])(
    "keeps the adopted owner when another tab replaces it: %s",
    (current) => {
      const gatewayUrl = loadSettings().gatewayUrl;
      const scope = gatewayCredentialScope(gatewayUrl);
      const key = `openclaw.control.bootRecord.v1:${scope}`;
      const recordFor = (profileId: string) =>
        JSON.stringify(
          makeBootRecord(scope, {
            authMethod: "trusted-proxy",
            credential: "",
            profileId,
            recoveryScope: `${profileId}-scope`,
          }),
        );
      localStorage.setItem(key, recordFor("account-a"));
      const textarea = bootDocument();
      textarea.value = "Synthetic private startup draft";
      textarea.setAttribute("data-submit-queued", "");
      adoptBootComposer(prepareApplicationStartup());
      localStorage.setItem(key, recordFor("account-b"));
      const result = takeBootComposer(current, gatewayUrl, `${current}-scope`);
      expect(result?.text ?? null).toBe(current === "account-a" ? textarea.value : null);
      expect(result?.submit ?? false).toBe(false);
      expect(bootComposerElement()).toBeNull();
    },
  );

  it("does not move a startup draft to another Gateway", () => {
    const textarea = bootDocument();
    textarea.value = "Synthetic gateway-owned draft";
    adoptBootComposer(prepareApplicationStartup());
    expect(takeBootComposer(null, "wss://other.example.test")).toBeNull();
    expect(bootComposerElement()).toBeNull();
  });

  it("carries the static composer through a frame swap and hands it to one pane", () => {
    document.documentElement.setAttribute(
      CONTROL_UI_BOOTSTRAP_CONFIG_ATTRIBUTE,
      JSON.stringify({ basePath: "", preferences: { profileId: "account-a" } }),
    );
    const textarea = bootDocument();
    textarea.value = "Ship it";
    textarea.setAttribute("data-submit-queued", "");
    textarea.setAttribute("data-focused", "");
    textarea.focus();
    adoptBootComposer(prepareApplicationStartup());
    expect(canReloadControlUiDocument()).toBe(false);

    document.getElementById("frame")!.remove();
    expect(document.activeElement).not.toBe(textarea);
    document.getElementById("next")!.append(bootComposerElement()!);
    settleBootComposer();
    expect(document.activeElement).toBe(textarea);

    textarea.setSelectionRange(2, 4, "backward");
    expect(takeBootComposer("account-a", loadSettings().gatewayUrl)).toEqual({
      text: "Ship it",
      submit: true,
      focused: true,
      selection: [2, 4, "backward"],
      scroll: [0, 0],
    });
    expect(textarea.isConnected).toBe(false);
    expect(takeBootComposer(null, loadSettings().gatewayUrl)).toBeNull();
    expect(canReloadControlUiDocument()).toBe(true);
  });

  it("captures the connected viewport before a frame move without waiting for scroll events", () => {
    document.documentElement.setAttribute(
      CONTROL_UI_BOOTSTRAP_CONFIG_ATTRIBUTE,
      JSON.stringify({ basePath: "", preferences: { profileId: "account-a" } }),
    );
    const textarea = bootDocument();
    textarea.value = "First line\nSecond line\nThird line";
    textarea.setAttribute("data-focused", "");
    textarea.scrollLeft = 11;
    textarea.scrollTop = 43;
    adoptBootComposer(prepareApplicationStartup());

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
    expect(takeBootComposer("account-a", loadSettings().gatewayUrl)?.scroll).toEqual([17, 67]);
  });

  it("protects current text until cleared and releases browser protection when retired", () => {
    const textarea = bootDocument();
    adoptBootComposer(prepareApplicationStartup());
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
    document.documentElement.setAttribute(
      CONTROL_UI_BOOTSTRAP_CONFIG_ATTRIBUTE,
      JSON.stringify({ basePath: "", preferences: { profileId: "account-a" } }),
    );
    const textarea = bootDocument();
    adoptBootComposer(prepareApplicationStartup());
    settleBootComposer();
    expect(document.activeElement).not.toBe(textarea);
    expect(takeBootComposer("account-a", loadSettings().gatewayUrl)).toMatchObject({
      text: "",
      submit: false,
      focused: false,
    });
  });

  it("discards early input when history leaves the linked session", () => {
    const textarea = bootDocument();
    adoptBootComposer(prepareApplicationStartup());
    textarea.value = "Not for the next page";
    expect(canReloadControlUiDocument()).toBe(false);
    window.dispatchEvent(new PopStateEvent("popstate"));
    expect(textarea.isConnected).toBe(false);
    expect(takeBootComposer(null, loadSettings().gatewayUrl)).toBeNull();
    expect(canReloadControlUiDocument()).toBe(true);
  });

  it.each([
    { name: "outside chat routes", chat: false, application: true },
    { name: "in document views", chat: true, application: false },
  ])("removes the frame's composer $name", ({ chat, application }) => {
    const textarea = bootDocument(chat);
    adoptBootComposer({ ...prepareApplicationStartup(), startsApplicationRouter: application });
    expect(textarea.isConnected).toBe(false);
    expect(bootComposerElement()).toBeNull();
  });
});

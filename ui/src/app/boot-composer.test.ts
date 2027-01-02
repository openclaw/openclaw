/* @vitest-environment jsdom */

import { readFile } from "node:fs/promises";
import path from "node:path";
import { gatewayCredentialScope } from "@openclaw/gateway-client/browser";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { CONTROL_UI_BOOTSTRAP_CONFIG_ATTRIBUTE } from "../../../src/gateway/control-ui-bootstrap-contract.js";
import { createStorageMock } from "../test-helpers/storage.ts";
import {
  adoptBootComposer,
  bootComposerElement,
  confirmBootComposer,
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

function identifyDocument(profileId: string | null) {
  document.documentElement.setAttribute(
    CONTROL_UI_BOOTSTRAP_CONFIG_ATTRIBUTE,
    JSON.stringify({ basePath: "", preferences: { profileId } }),
  );
}

function rememberWriter(composerWriter: string) {
  const previous = history.state;
  history.replaceState({ composerWriter }, "");
  return () => history.replaceState(previous, "");
}

function cacheWriter(profileId: string | null) {
  const scope = gatewayCredentialScope(loadSettings().gatewayUrl);
  localStorage.setItem(
    `openclaw.control.bootRecord.v1:${scope}`,
    JSON.stringify(
      makeBootRecord(scope, {
        authMethod: "trusted-proxy",
        credential: "",
        profileId,
        recoveryScope: `${profileId ?? "account-a"}-scope`,
      }),
    ),
  );
}

function adoptStartupDraft(fresh = false) {
  const textarea = bootDocument();
  if (fresh) {
    Object.assign(textarea, { bootInput: true });
  }
  textarea.value = "Synthetic private startup draft";
  textarea.setAttribute("data-submit-queued", "");
  adoptBootComposer(prepareApplicationStartup());
  return textarea;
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
    if (source === "cached") {
      onTestFinished(rememberWriter("account-a"));
      cacheWriter("account-a");
    }
    if (source === "document") {
      identifyDocument("account-a");
    }
    adoptStartupDraft(source === "document");
    identifyDocument(current);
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
      cacheWriter(null);
      onTestFinished(rememberWriter("scope:account-a-scope"));
      adoptStartupDraft();
      const result = takeBootComposer(null, gatewayUrl, currentScope);
      expect(result?.text ?? null).toBe(accepted ? "Synthetic private startup draft" : null);
      expect(result?.submit ?? false).toBe(false);
      expect(bootComposerElement()).toBeNull();
    },
  );

  it.each(["account-a", "account-b"])(
    "keeps the adopted owner when another tab replaces it: %s",
    (current) => {
      const gatewayUrl = loadSettings().gatewayUrl;
      cacheWriter("account-a");
      onTestFinished(rememberWriter("account-a"));
      adoptStartupDraft();
      cacheWriter("account-b");
      const result = takeBootComposer(current, gatewayUrl, `${current}-scope`);
      expect(result?.text ?? null).toBe(
        current === "account-a" ? "Synthetic private startup draft" : null,
      );
      expect(result?.submit ?? false).toBe(false);
      expect(bootComposerElement()).toBeNull();
    },
  );

  it("does not let the next document claim a restored value, but admits its own typing", () => {
    const { gatewayUrl } = loadSettings();
    cacheWriter("account-b");
    identifyDocument("account-b");
    onTestFinished(rememberWriter("account-a"));
    adoptStartupDraft();
    const restored = takeBootComposer("account-b", gatewayUrl, "account-b-scope");
    const field = bootDocument();
    adoptBootComposer(prepareApplicationStartup());
    Object.assign(field, { bootInput: true, value: "Typed here" });
    window.dispatchEvent(new Event("beforeunload", { cancelable: true }));
    expect([
      restored?.text,
      history.state.composerWriter,
      takeBootComposer("account-b", gatewayUrl)?.text,
    ]).toEqual([undefined, "account-b", "Typed here"]);
  });

  it("keeps a blank startup editor local and editable while sign-in is pending", async () => {
    const textarea = bootDocument();
    const hint = document.createElement("small");
    textarea.after(hint);
    onTestFinished(rememberWriter("scope:account-a-scope"));
    const root = process.cwd();
    const html = await readFile(
      path.resolve(root, path.basename(root) === "ui" ? "index.html" : "ui/index.html"),
      "utf8",
    );
    const shell = new DOMParser().parseFromString(html, "text/html");
    const setup = Array.from(shell.scripts).find((script) =>
      script.textContent?.includes("bootInput"),
    );
    if (!setup?.textContent) {
      throw new Error("Missing startup composer script");
    }
    window.eval(setup.textContent);
    const documentName = textarea.name;
    expect(documentName).toBe(String(window.performance.timeOrigin));
    adoptBootComposer(prepareApplicationStartup());
    window.dispatchEvent(new Event("load"));
    const { gatewayUrl } = loadSettings();
    confirmBootComposer(undefined, gatewayUrl);
    expect(bootComposerElement()).toMatchObject({
      name: documentName,
      hidden: false,
      value: "",
    });
    Object.assign(textarea, { bootInput: true, value: "Typed without a writer" });
    confirmBootComposer(undefined, gatewayUrl);
    expect(textarea.hidden).toBe(false);
    expect(hint.isConnected).toBe(true);
    expect(takeBootComposer(null, gatewayUrl, "account-a-scope")).toBeNull();
    expect(hint.isConnected).toBe(false);
    expect(window.dispatchEvent(new Event("beforeunload", { cancelable: true }))).toBe(true);
  });

  it.each(["account-a", "account-b"])(
    "keeps a known writer's note private through lookup failure until %s connects",
    (viewer) => {
      identifyDocument("account-a");
      const { gatewayUrl } = loadSettings();
      const textarea = adoptStartupDraft(true);
      confirmBootComposer(undefined, gatewayUrl, undefined, true);
      expect(bootComposerElement()).toBe(textarea);
      expect(textarea.hidden).toBe(true);
      expect(canReloadControlUiDocument()).toBe(false);
      const draft = takeBootComposer(viewer, gatewayUrl);
      expect(draft?.text ?? null).toBe(
        viewer === "account-a" ? "Synthetic private startup draft" : null,
      );
      expect(canReloadControlUiDocument()).toBe(true);
    },
  );

  it("does not adopt an undone edit for the cached account when Redo restores it", () => {
    const textarea = bootDocument();
    Object.assign(textarea, { bootInput: true, name: "this-document" });
    cacheWriter("account-b");
    onTestFinished(rememberWriter("account-b"));
    adoptBootComposer(prepareApplicationStartup());
    expect(textarea).toMatchObject({ name: "this-document", hidden: false });
    textarea.value = "Restored by Redo";
    textarea.dispatchEvent(new InputEvent("input", { inputType: "historyRedo" }));
    expect(takeBootComposer("account-b", loadSettings().gatewayUrl, "account-b-scope")).toBeNull();
    expect(canReloadControlUiDocument()).toBe(true);
  });

  it.each(["account-a", null])("never attributes later edits to a cached writer: %s", (profile) => {
    cacheWriter(profile);
    const textarea = bootDocument();
    adoptBootComposer(prepareApplicationStartup());
    Object.assign(textarea, { bootInput: true, value: "New page-local edit" });
    textarea.dispatchEvent(new InputEvent("input", { inputType: "insertText" }));
    expect(takeBootComposer(profile, loadSettings().gatewayUrl, "account-a-scope")).toBeNull();
    expect(canReloadControlUiDocument()).toBe(true);
  });

  it("lets the writer wait or discard a hidden draft without disclosing it on reload", () => {
    const discard = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
    vi.stubGlobal("confirm", discard);
    const textarea = adoptStartupDraft();
    confirmBootComposer(undefined, loadSettings().gatewayUrl);
    textarea.remove();
    expect(canReloadControlUiDocument()).toBe(false);
    expect(discard).not.toHaveBeenCalled();
    expect(canReloadControlUiDocument(true)).toBe(false);
    expect(discard).toHaveBeenCalledOnce();
    expect(discard.mock.calls[0][0]).not.toContain(textarea.value);
    expect(bootComposerElement()).toBe(textarea);
    expect(textarea.hidden).toBe(true);
    canReloadControlUiDocument(true);
    expect(bootComposerElement()).toBeNull();
    expect(canReloadControlUiDocument()).toBe(true);
    expect(window.dispatchEvent(new Event("beforeunload", { cancelable: true }))).toBe(true);
  });

  it("keeps an unresolved writer private and releases the guard on terminal lookup failure", () => {
    const textarea = adoptStartupDraft();
    const { gatewayUrl } = loadSettings();
    confirmBootComposer(undefined, gatewayUrl);
    expect(textarea.hidden).toBe(true);
    expect(canReloadControlUiDocument()).toBe(false);
    confirmBootComposer(undefined, gatewayUrl, undefined, true);
    expect(bootComposerElement()).toBeNull();
    expect(canReloadControlUiDocument()).toBe(true);
    expect(window.dispatchEvent(new Event("beforeunload", { cancelable: true }))).toBe(true);
  });

  it("releases the writing surface and reload guard when a different account connects", () => {
    const textarea = bootDocument();
    adoptBootComposer(prepareApplicationStartup());
    textarea.value = "Unsent text";
    const hint = document.createElement("small");
    textarea.after(hint);
    expect(canReloadControlUiDocument(true)).toBe(false);
    expect(document.activeElement).toBe(textarea);
    expect(takeBootComposer("account-b", loadSettings().gatewayUrl, "other-scope")).toBeNull();
    expect(textarea.isConnected).toBe(false);
    expect(hint.isConnected).toBe(false);
    expect(canReloadControlUiDocument(true)).toBe(true);
    expect(window.dispatchEvent(new Event("beforeunload", { cancelable: true }))).toBe(true);
  });

  it("does not move a startup draft to another Gateway", () => {
    const textarea = bootDocument();
    textarea.value = "Synthetic gateway-owned draft";
    adoptBootComposer(prepareApplicationStartup());
    expect(takeBootComposer(null, "wss://other.example.test")).toBeNull();
    expect(bootComposerElement()).toBeNull();
  });

  it("carries the static composer through a frame swap and hands it to one pane", () => {
    identifyDocument("account-a");
    const textarea = bootDocument();
    Object.assign(textarea, { bootInput: true, value: "Ship it" });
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
    identifyDocument("account-a");
    const textarea = bootDocument();
    Object.assign(textarea, { bootInput: true, value: "First line\nSecond line\nThird line" });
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
    identifyDocument("account-a");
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

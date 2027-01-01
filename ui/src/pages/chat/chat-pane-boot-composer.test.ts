/* @vitest-environment jsdom */

import { gatewayCredentialScope } from "@openclaw/gateway-client/browser";
import { createRoot, flush } from "solid-js";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { CONTROL_UI_BOOTSTRAP_CONFIG_ATTRIBUTE } from "../../../../src/gateway/control-ui-bootstrap-contract.js";
import {
  adoptBootComposer,
  bootComposerElement,
  retireBootComposer,
} from "../../app/boot-composer.ts";
import { prepareApplicationStartup } from "../../app/bootstrap-connection.ts";
import { makeBootRecord } from "../../app/bootstrap.test-support.ts";
import { loadSettings, patchSettings } from "../../app/settings.ts";
import { createStorageMock } from "../../test-helpers/storage.ts";
import { adoptBootComposer as adoptPaneBootComposer } from "./chat-pane-boot-composer.ts";
import { createTestChatPane } from "./chat-pane.test-support.ts";
import { getChatComposerState, resetChatComposerState } from "./components/chat-composer-state.ts";

it.each([
  { currentScope: "account-a-scope", staleScope: "account-b-scope", accepted: true },
  { currentScope: "account-b-scope", staleScope: "account-a-scope", accepted: false },
])(
  "uses the current client scope without a profile: $currentScope",
  ({ currentScope, staleScope, accepted }) => {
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
    document.documentElement.setAttribute("data-openclaw-boot-chat", "");
    const textarea = document.createElement("textarea");
    textarea.id = "openclaw-boot-composer";
    textarea.value = "Synthetic private startup draft";
    textarea.setAttribute("data-submit-queued", "");
    document.body.append(textarea);
    adoptBootComposer(prepareApplicationStartup());

    const { pane, state } = createTestChatPane();
    const currentClient = pane.context.gateway.snapshot.client!;
    const staleClient = createTestChatPane().pane.context.gateway.snapshot.client!;
    vi.spyOn(currentClient, "offlineRecoveryScope", "get").mockReturnValue(staleScope);
    vi.spyOn(currentClient, "recoveryScope", "get").mockReturnValue(currentScope);
    let scopeReady = false;
    vi.spyOn(currentClient, "recoveryScopeReady", "get").mockImplementation(() => scopeReady);
    vi.spyOn(staleClient, "offlineRecoveryScope", "get").mockReturnValue(staleScope);
    const draftChanged = vi.fn();
    const context = {
      ...pane.context,
      gateway: {
        ...pane.context.gateway,
        connection: { ...pane.context.gateway.connection, gatewayUrl },
      },
    };
    context.gateway.snapshot.phase = "connected";
    context.gateway.snapshot.selfUser = null;
    const composer = createRoot((dispose) => {
      onTestFinished(dispose);
      return getChatComposerState("startup-handoff");
    });
    const handoff = {
      ownsRouteComposer: true,
      presentationId: "startup-handoff",
      context,
      state: { ...state, client: staleClient, handleChatDraftChange: draftChanged },
      awaitDomCommit: pane.awaitDomCommit.bind(pane),
    };
    adoptPaneBootComposer(handoff);
    expect(bootComposerElement()).toBe(textarea);
    expect(draftChanged).not.toHaveBeenCalled();
    scopeReady = true;
    adoptPaneBootComposer(handoff);
    flush();
    if (accepted) {
      expect(draftChanged).toHaveBeenCalledExactlyOnceWith(textarea.value, []);
    } else {
      expect(draftChanged).not.toHaveBeenCalled();
    }
    expect(composer.presentation.queuedSubmit).toBeNull();
    expect(bootComposerElement()).toBeNull();
  },
);

let originalStyle: string | null;

beforeEach(() => {
  originalStyle = document.documentElement.getAttribute("style");
  vi.stubGlobal("localStorage", createStorageMock());
  vi.stubGlobal("sessionStorage", createStorageMock());
  patchSettings({ gatewayUrl: window.location.origin.replace(/^http/, "ws") });
});

afterEach(() => {
  retireBootComposer();
  resetChatComposerState("startup-handoff");
  document.documentElement.removeAttribute("data-openclaw-boot-chat");
  document.documentElement.removeAttribute(CONTROL_UI_BOOTSTRAP_CONFIG_ATTRIBUTE);
  document.body.replaceChildren();
  if (originalStyle === null) {
    document.documentElement.removeAttribute("style");
  } else {
    document.documentElement.setAttribute("style", originalStyle);
  }
  vi.unstubAllGlobals();
});

it.each([
  { identified: false, current: "account-b", accepted: false },
  { identified: true, current: "account-b", accepted: false },
  { identified: true, current: "account-a", accepted: true },
])(
  "holds the startup draft until admission ($identified, $current)",
  ({ identified, current, accepted }) => {
    if (identified) {
      document.documentElement.setAttribute(
        CONTROL_UI_BOOTSTRAP_CONFIG_ATTRIBUTE,
        JSON.stringify({ basePath: "", preferences: { profileId: "account-a" } }),
      );
    }
    document.documentElement.setAttribute("data-openclaw-boot-chat", "");
    const gatewayUrl = loadSettings().gatewayUrl;
    const textarea = document.createElement("textarea");
    textarea.id = "openclaw-boot-composer";
    textarea.value = "Synthetic private startup draft";
    textarea.setAttribute("data-submit-queued", "");
    document.body.append(textarea);
    adoptBootComposer(prepareApplicationStartup());

    const { pane, state } = createTestChatPane();
    const draftChanged = vi.fn();
    state.handleChatDraftChange = draftChanged;
    vi.spyOn(pane.context.gateway.snapshot.client!, "recoveryScopeReady", "get").mockReturnValue(
      true,
    );
    const context = {
      ...pane.context,
      gateway: {
        ...pane.context.gateway,
        connection: { ...pane.context.gateway.connection, gatewayUrl },
      },
    };
    const handoff = {
      ownsRouteComposer: true,
      presentationId: "startup-handoff",
      context,
      state,
      awaitDomCommit: pane.awaitDomCommit.bind(pane),
    };
    const composer = createRoot((dispose) => {
      onTestFinished(dispose);
      return getChatComposerState("startup-handoff");
    });
    context.gateway.snapshot.phase = "connecting";
    context.gateway.snapshot.selfUser = { id: current };
    adoptPaneBootComposer(handoff);
    expect(bootComposerElement()).toBe(textarea);
    expect(draftChanged).not.toHaveBeenCalled();

    context.gateway.snapshot.phase = "connected";
    context.gateway.snapshot.selfUser = undefined;
    adoptPaneBootComposer(handoff);
    expect(bootComposerElement()).toBe(textarea);
    expect(draftChanged).not.toHaveBeenCalled();
    expect(composer.presentation.queuedSubmit).toBeNull();

    context.gateway.snapshot.selfUser = { id: current };
    adoptPaneBootComposer(handoff);
    flush();
    expect(bootComposerElement()).toBeNull();
    if (accepted) {
      expect(draftChanged).toHaveBeenCalledExactlyOnceWith("Synthetic private startup draft", []);
      expect(composer.presentation.queuedSubmit).toBe("Synthetic private startup draft");
    } else {
      expect(draftChanged).not.toHaveBeenCalled();
      expect(composer.presentation.queuedSubmit).toBeNull();
    }
  },
);

/* @vitest-environment jsdom */

import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectErrorDetailCodes as Codes } from "../../../packages/gateway-protocol/src/connect-error-details.js";
import { registerControlUiReloadGuard } from "../app/document-reload-guard.ts";
import { showToast } from "../lib/toast.ts";
import { gatePart as part, mountFailure } from "./login-gate.test-support.ts";

function expectText(root: ParentNode | null | undefined, selector: string, trim = false) {
  const text = root?.querySelector(
    selector.startsWith(".") ? selector : `.login-gate__${selector}`,
  )?.textContent;
  return expect(trim ? text?.trim() : text);
}
function clipboard(writeText = vi.fn().mockResolvedValue(undefined), fallback = false) {
  const execCommand = vi.fn(() => false);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  if (fallback) {
    Object.defineProperty(document, "execCommand", { configurable: true, value: execCommand });
  }
  return { writeText, execCommand };
}
function copyControls(element: HTMLElement) {
  const command = part(element, "command");
  return {
    command,
    button: command.querySelector<HTMLButtonElement>(".chat-copy-btn")!,
    status: command.querySelector<HTMLElement>('[role="status"]')!,
  };
}

afterEach(() => {
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Reflect.deleteProperty(document, "execCommand");
});

describe("login gate failure recovery", () => {
  it.each([
    [Codes.AUTH_DEVICE_TOKEN_STALE, "The Gateway secret changed"],
    [Codes.AUTH_DEVICE_TOKEN_LEGACY, "This browser’s pairing is out of date"],
  ])("offers browser pairing rather than token rotation for %s", async (code, title) => {
    const element = await mountFailure("Pair this browser again.", code);
    element.props = { ...element.props, gatewayUrl: `ws://${window.location.host}` };
    await element.updateComplete;
    expect(element.textContent).toContain(title);
    expect(element.textContent).toContain("Pair this browser again to reconnect.");
    expect(element.textContent).not.toContain("openclaw devices rotate");
    expect(element.textContent).not.toContain("openclaw doctor --generate-gateway-token");
    const pair = Array.from(element.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("Pair with a code instead"),
    );
    expect(pair).toBeDefined();
    pair!.click();
    await import("./login-gate-browser-pair.tsx");
    await element.updateComplete;
    await vi.waitFor(() => expect(element.textContent).toContain("Get a code"));
  });

  const setupCode = btoa(
    JSON.stringify({
      url: "wss://gateway.example",
      bootstrapToken: "synthetic-bootstrap-token",
    }),
  ).replace(/[=]+$/g, "");

  it("pauses the busy countdown while hidden and catches up on return and reconnect", async () => {
    vi.useFakeTimers();
    let visibility: DocumentVisibilityState = "visible";
    vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
    const element = await mountFailure("Gateway busy", "GATEWAY_BUSY");
    element.props = { ...element.props, reconnectPending: true, reconnectAt: Date.now() + 5_000 };
    await element.updateComplete;
    expectText(element, "failure-title").toBe("Gateway is busy");
    const countdown = () => element.querySelector(".login-gate__retry")?.textContent;
    expect(countdown()).toBe("Retrying in 5s…");

    await vi.advanceTimersByTimeAsync(1_000);
    expect(countdown()).toBe("Retrying in 4s…");
    visibility = "hidden";
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(countdown()).toBe("Retrying in 4s…");
    visibility = "visible";
    document.dispatchEvent(new Event("visibilitychange"));
    await element.updateComplete;
    expect(countdown()).toBe("Retrying in 2s…");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(countdown()).toBe("Retrying now…");

    element.props = { ...element.props, reconnectAt: Date.now() + 5_000 };
    await element.updateComplete;
    expect(countdown()).toBe("Retrying in 5s…");
    element.remove();
    await vi.advanceTimersByTimeAsync(1_000);
    document.body.append(element);
    await element.updateComplete;
    expect(countdown()).toBe("Retrying in 4s…");
  });

  it("drags only the empty native background and preserves login recovery controls", async () => {
    const postMessage = vi.fn();
    vi.stubGlobal("webkit", { messageHandlers: { openclawWindowDrag: { postMessage } } });
    const element = await mountFailure("unauthorized", Codes.AUTH_TOKEN_MISSING);
    const onOpenGatewaySettings = vi.fn();
    element.props = { ...element.props, onOpenGatewaySettings };
    await element.updateComplete;
    const press = (target: Element) => {
      const event = new MouseEvent("mousedown", {
        bubbles: true,
        cancelable: true,
        composed: true,
        button: 0,
      });
      target.dispatchEvent(event);
      return event;
    };

    expect(press(element.querySelector(".login-gate")!).defaultPrevented).toBe(true);
    expect(postMessage).toHaveBeenCalledExactlyOnceWith({ type: "window-drag" });

    for (const selector of [
      ".login-gate__card",
      ".login-gate__failure-title",
      ".login-gate__failure-summary",
      "#login-gate-url",
      ".login-gate__connect",
      ".login-gate__recovery button",
    ]) {
      expect(press(element.querySelector(selector)!).defaultPrevented).toBe(false);
    }
    expect(postMessage).toHaveBeenCalledOnce();

    part(element, "recovery button").click();
    expect(onOpenGatewaySettings).toHaveBeenCalledOnce();
    part(element, "connect").click();
    expect(element.props.onConnect).toHaveBeenCalledOnce();
  });

  it("shows the native admission wait without browser connections or pairing", async () => {
    const element = await mountFailure("", null);
    element.props = {
      ...element.props,
      gatewayUrl: `ws://${window.location.host}`,
      nativeAdmission: "pending",
    };
    await element.updateComplete;
    expectText(element, "failure-title", true).toContain("Connecting from the OpenClaw app");
    expect(element.querySelector(".login-gate__connect")).toBeNull();
    expect(element.querySelector(".login-gate__browser-pair-start")).toBeNull();
  });

  it("offers Browser sign-in only after a recovery request", async () => {
    const element = await mountFailure("", null);
    const onNativeRecovery = vi.fn();
    element.props = {
      ...element.props,
      nativeAdmission: "pending",
      onNativeRecovery,
      onConnect: vi.fn(),
    };
    await element.updateComplete;
    const help = Array.from(element.querySelectorAll("button")).find(
      (button) => button.textContent?.trim() === "Having trouble?",
    );
    expect(help).toBeDefined();
    help?.click();
    expect(onNativeRecovery).toHaveBeenCalledOnce();
    expect(element.props.onConnect).not.toHaveBeenCalled();
    element.props = { ...element.props, nativeAdmission: "recovery" };
    element.props = {
      ...element.props,
      gatewayUrl: `ws://${window.location.host}`,
      onConnect: vi.fn(),
    };
    await element.updateComplete;
    const connect = element.querySelector<HTMLButtonElement>(".login-gate__connect")!;
    expect(connect.textContent?.trim()).toBe("Browser sign-in");
    expect(element.querySelector(".login-gate__browser-pair-start")).toBeNull();
    const credential = element.querySelector<HTMLInputElement>("#login-gate-credential")!;
    credential.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(element.props.onConnect).not.toHaveBeenCalled();
    connect.click();
    expect(element.props.onConnect).toHaveBeenCalledOnce();
  });

  it("explains setup codes instead of generic mismatch copy", async () => {
    const element = await mountFailure("unauthorized", Codes.AUTH_TOKEN_MISMATCH, setupCode);
    expectText(element, "failure-summary", true).toBe(
      element.querySelector("#login-gate-secret-hint")?.textContent?.trim(),
    );
    expectText(element, "failure-summary").toContain(
      "Paste it in the app's Gateway settings instead",
    );
  });

  it("preserves unrelated failure summaries with a setup code entered", async () => {
    const element = await mountFailure("rate limit", Codes.AUTH_RATE_LIMITED, setupCode);
    expect(part(element, "failure").dataset.kind).toBe("auth-rate-limited");
    expectText(element, "failure-summary").not.toContain("device setup code");
    expect(
      Array.from(part(element, "failure-steps").querySelectorAll("li"), (step) => step.textContent),
    ).toEqual([
      "Stop retrying from this tab for a moment.",
      "After waiting, choose Connect to try again.",
      "If you manage other apps or devices that connect to this Gateway, check whether they’re also failing to sign in.",
    ]);
    expectText(element, "connect").toBe("Connect");
  });

  it("explains how to reconnect with a verified user identity", async () => {
    const element = await mountFailure("unauthorized", Codes.AUTH_VERIFIED_USER_REQUIRED);
    expect(part(element, "failure").dataset.kind).toBe("verified-user-required");
    expectText(element, "failure-title").toBe("Verified identity required");
    expectText(element, "failure-summary").toBe(
      "This Gateway requires a verified sign-in for this connection. Device and setup tokens don’t identify a person.",
    );
    expect(
      Array.from(part(element, "failure-steps").querySelectorAll("li"), (step) => step.textContent),
    ).toEqual([
      "Open OpenClaw through your sign-in proxy or Tailscale Serve, if your Gateway is set up for it.",
      "If you’re authorized to administer this Gateway and it accepts a shared token or password, open Change, enter it in Gateway secret, and choose Connect.",
    ]);
    expect(part(element, "failure-docs").getAttribute("href")).toBe(
      "https://docs.openclaw.ai/gateway/operator-scopes",
    );
  });

  it("explains missing identity headers even with credentials entered", async () => {
    const element = await mountFailure(
      "unauthorized",
      Codes.AUTH_IDENTITY_HEADER_REQUIRED,
      "secret",
    );
    const failure = part(element, "failure");
    const steps = part(failure, "failure-steps").textContent;
    expect(failure.dataset.kind).toBe("trusted-proxy");
    expectText(failure, "failure-title").toBe("Proxy sign-in failed");
    expectText(failure, "failure-summary").toBe(
      "The Gateway didn’t accept this connection. If you’re already using the sign-in proxy or need its address, ask an admin for help.",
    );
    expectText(failure, "failure-raw").toBe("unauthorized");
    expect(failure.querySelectorAll(".login-gate__failure-steps code")).toHaveLength(0);
    expect(steps).toContain("Open OpenClaw through the sign-in proxy");
    expect(part(failure, "failure-docs").getAttribute("href")).toBe(
      "https://docs.openclaw.ai/gateway/trusted-proxy-auth",
    );
    const details = failure.querySelector<HTMLDetailsElement>(".login-gate__failure-detail");
    expect(details?.open).toBe(false);
    expect(details?.querySelector("summary")?.textContent).toBe("Show details");
    expect(details?.querySelector("p")?.textContent).toBe(
      "Ask an admin to check your account access and whether the Gateway trusts the proxy. The proxy must forward the identity header and any other required headers on WebSocket upgrade requests.",
    );
    expect(steps).not.toMatch(/headers|WebSocket/iu);
    expect(steps).not.toMatch(/generate.*?token|replace.*?(?:token|password)|Gateway is running/iu);
  });

  it("explains profile verification failures without credential or network recovery", async () => {
    const error = "Profile verification unavailable";
    const element = await mountFailure(error, Codes.AUTHENTICATED_PROFILE_UNAVAILABLE);
    expect(part(element, "failure").dataset.kind).toBe("profile-unavailable");
    expectText(element, "failure-title").toBe("Couldn’t verify your account");
    expectText(element, "failure-summary").toBe(
      "OpenClaw can’t connect this browser until it verifies your account.",
    );
    expectText(element, "failure-steps").toContain("Wait a moment, then choose Connect.");
    expectText(element, "failure-steps").toContain(
      "If you still can’t connect, ask a Gateway admin to check what’s blocking account verification.",
    );
    expect(part(element, "failure-steps").querySelectorAll("code")).toHaveLength(0);
    expectText(element, "failure-raw").toBe(error);
  });

  it("explains operator access denial without credential or network recovery", async () => {
    const element = await mountFailure("access denied", Codes.OPERATOR_ACCESS_DENIED);
    const failure = part(element, "failure");
    expect(failure.dataset).toMatchObject({ kind: "access-denied", tone: "warn" });
    expectText(failure, "failure-title").toBe("No access to this Gateway");
    expectText(failure, "failure-steps").toContain("Ask an admin to grant or restore your access.");
    const details = failure.querySelector<HTMLDetailsElement>(".login-gate__failure-detail");
    expect(details?.open).toBe(false);
    expect(details?.textContent).toContain("openclaw users list --json");
    expect(details?.textContent).toContain("users.setRole");
    expectText(failure, "failure-steps").not.toMatch(/users.list|users.setRole/u);
    expect(part(failure, "failure-docs").getAttribute("href")).toBe(
      "https://docs.openclaw.ai/gateway/operator-scopes#named-operator-roles",
    );
    expect(failure.textContent).not.toMatch(/openclaw gateway run|Gateway connection failed/u);
    expectText(failure, "failure-steps").toContain(
      "Sign in with a different account, or choose Connect after an admin grants access.",
    );
    expectText(failure, "failure-steps").not.toMatch(
      /Gateway is running|Gateway URL|token|password/iu,
    );
  });

  it("recovers an invalid one-time pairing link without blaming the Gateway secret", async () => {
    const element = await mountFailure(
      "unauthorized: bootstrap token invalid",
      Codes.AUTH_BOOTSTRAP_TOKEN_INVALID,
    );
    element.props = { ...element.props, gatewayUrl: "wss://home.example.test" };
    await element.updateComplete;
    const failure = part(element, "failure");
    expectText(failure, "hero-label", true).toBe("Run on the computer running OpenClaw");
    expectText(failure, "failure-title", true).toBe("Pairing link is no longer valid");
    expectText(failure, "failure-summary").toMatch(/expired|already been used/);
    expectText(failure, "command--hero code", true).toBe("openclaw dashboard");
    const steps = part(failure, "failure-steps");
    expect(steps?.textContent).toContain("browserUrl");
    expect(steps.querySelector("code")?.textContent?.trim()).toBe(
      "openclaw dashboard --json --browser-only",
    );
    expect(failure?.textContent).not.toMatch(/Gateway secret rejected|Replace the Gateway secret/);
    expect(element.props.onConnect).not.toHaveBeenCalled();
  });

  it("edits and reveals one Gateway secret without choosing a credential type", async () => {
    const element = await mountFailure("", null, "old-secret");
    expectText(element, "lede").toContain("on the computer running OpenClaw");
    const input = element.querySelector<HTMLInputElement>("#login-gate-credential")!;
    expect(element.querySelector('label[for="login-gate-credential"]')?.textContent).toBe(
      "Gateway secret",
    );
    expect(input).toMatchObject({ type: "password", value: "old-secret" });
    expect(input.placeholder).toBe("Paste the token or type the password");
    expect(element.querySelector('[role="radiogroup"]')).toBeNull();
    input.value = "";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    element.props = { ...element.props, secret: "" };
    await element.updateComplete;
    input.value = "replacement-secret";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    expect(element.props.onSecretChange).toHaveBeenNthCalledWith(1, "");
    expect(element.props.onSecretChange).toHaveBeenNthCalledWith(2, "replacement-secret");
    element
      .querySelector<HTMLButtonElement>('[aria-label="Toggle Gateway secret visibility"]')
      ?.click();
    expect(element.props.onToggleGatewaySecret).toHaveBeenCalledOnce();
    element.props = { ...element.props, secret: "replacement-secret", showGatewaySecret: true };
    await element.updateComplete;
    expect(input).toMatchObject({ type: "text", value: "replacement-secret" });
    for (const isComposing of [true, false]) {
      input.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, isComposing }),
      );
    }
    expect(element.props.onConnect).toHaveBeenCalledOnce();
  });

  it("explains a password mismatch without changing the input or suggesting token recovery", async () => {
    const element = await mountFailure(
      "unauthorized",
      Codes.AUTH_PASSWORD_MISMATCH,
      "entered-secret",
    );
    expect(part(element, "failure").dataset.kind).toBe("auth-failed");
    expectText(element, "failure-title", true).toBe("This Gateway expects its password");
    expectText(element, "failure-steps").toContain(
      "Type the configured Gateway password into Gateway secret.",
    );
    expect(element.querySelector<HTMLInputElement>("#login-gate-credential")?.value).toBe(
      "entered-secret",
    );
    expectText(element, "failure-steps").not.toMatch(/auth-token|generate-gateway-token|auth mode/);
    expect(element.querySelector('[role="radiogroup"]')).toBeNull();
  });

  it("offers page refresh and cache-busts only after the Gateway answers", async () => {
    const element = await mountFailure("protocol mismatch", Codes.PROTOCOL_MISMATCH);
    const replace = vi.fn();
    vi.stubGlobal("window", { location: { href: "https://gateway.example/chat", replace } });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response()));

    const failure = part(element, 'failure[data-kind="protocol-mismatch"]');
    const refresh = part(failure, "failure-refresh");

    expect(refresh?.textContent?.trim()).toBe("Refresh page");
    expect(part(failure, "failure-steps")).not.toBeNull();
    expect(part(failure, "failure-docs")).not.toBeNull();

    refresh?.click();
    await vi.waitFor(() => expect(replace).toHaveBeenCalledOnce());
    expect(replace).toHaveBeenCalledWith(
      expect.stringMatching(/^https:\/\/gateway\.example\/chat\?openclaw_mount_recovery=\d+$/),
    );
  });

  it("shows an explicit recovery choice when reconnect leaves unsaved starts behind the login gate", async () => {
    const element = await mountFailure("protocol mismatch", Codes.PROTOCOL_MISMATCH);
    const reload = vi.fn();
    const discard = vi.fn();
    vi.stubGlobal("window", { location: { reload } });
    const release = registerControlUiReloadGuard(
      () => false,
      () => {
        showToast({
          severity: "error",
          message: "Recovery needs a reload. Unsaved starts will be lost.",
          actionLabel: "Discard unsaved starts and reload",
          onAction: discard,
        });
      },
    );
    try {
      part(element, "failure-refresh").click();
      expect(reload).not.toHaveBeenCalled();
      await vi.dynamicImportSettled();
      await vi.waitFor(() => {
        expectText(element, ".app-toast__description").toContain("Unsaved starts will be lost.");
      });
      const action = element.querySelector<HTMLButtonElement>(".app-toast__action");
      expect(action?.textContent?.trim()).toBe("Discard unsaved starts and reload");
      expect(discard).not.toHaveBeenCalled();
      action?.click();
      expect(discard).toHaveBeenCalledOnce();
    } finally {
      release();
    }
  });

  it("shows automatic pairing recovery only while reconnect is pending", async () => {
    const element = await mountFailure("pairing required", Codes.PAIRING_REQUIRED);
    element.props = { ...element.props, reconnectPending: true };
    await element.updateComplete;

    expect(element.textContent).toContain(
      "Waiting for approval… This page connects automatically once approved.",
    );
    expect(element.textContent).not.toContain("Once approved, choose Connect.");
    expect(element.querySelector('[aria-hidden="true"].session-run-spinner')).not.toBeNull();
    const checkNow = part(element, "connect");
    expect(checkNow.textContent?.trim()).toBe("Check now");
    checkNow.click();
    expect(element.props.onConnect).toHaveBeenCalledOnce();

    element.props = { ...element.props, reconnectPending: false };
    await element.updateComplete;
    expect(element.textContent).toContain("Once approved, choose Connect.");
    expect(element.textContent).not.toContain("Waiting for approval…");
    expect(element.querySelector(".session-run-spinner")).toBeNull();
    expect(checkNow.textContent?.trim()).toBe("Connect");
  });

  it("offers a connection retry without claiming approval after the request expires", async () => {
    const element = await mountFailure("pairing expired", Codes.PAIRING_EXPIRED);
    expectText(element, "failure-summary").toBe(
      "Couldn’t connect because this browser’s access request expired. Choose Request again to try connecting.",
    );
    expectText(element, "connect", true).toBe("Request again");
  });

  it("limits the Dashboard handoff guidance to intended administrator access", async () => {
    const element = await mountFailure(
      "pairing required (requestId: req-123)",
      Codes.PAIRING_REQUIRED,
    );
    const handoff = Array.from(part(element, "failure-steps").querySelectorAll("li")).find((step) =>
      step.textContent?.includes("openclaw dashboard"),
    );
    expect(handoff?.textContent).toBe(
      "If you manage this Gateway and intend to give this browser admin access, run openclaw dashboard on the computer running OpenClaw. Open the one-time link in this browser.",
    );
  });

  it.each([
    {
      requested: ["operator.read", "operator.write"],
      approvedRoles: ["operator"],
      title: "Approve this browser again",
      summary:
        "This browser’s operator access to 127.0.0.1:18789 isn’t active. The request doesn’t add access. Have someone with device approval access approve it on the computer running OpenClaw.",
    },
    {
      requested: ["operator.read", "operator.admin"],
      approvedRoles: ["operator"],
      title: "Approve the new access level",
      summary: "asking for more access: operator.admin.",
    },
    {
      requested: ["operator.read"],
      approvedRoles: ["node"],
      title: "Approve the new role",
      summary: "asking for the operator role",
    },
  ])("titles a role request by what it adds: $title", async (pairing) => {
    const element = await mountFailure(
      "role upgrade pending approval (requestId: req-123)",
      Codes.PAIRING_REQUIRED,
    );
    element.props = {
      ...element.props,
      lastErrorPairing: {
        code: Codes.PAIRING_REQUIRED,
        reason: "role-upgrade",
        requestedRole: "operator",
        requestedScopes: pairing.requested,
        approvedRoles: pairing.approvedRoles,
        approvedScopes: ["operator.read", "operator.write"],
      },
    };
    await element.updateComplete;

    expectText(element, "failure-title").toBe(pairing.title);
    expect(element.textContent).toContain(pairing.summary);
  });

  function expectProfileExample(element: HTMLElement, instruction: string) {
    const steps = part(element, "failure-steps");
    const example = Array.from(steps.querySelectorAll("li")).find((step) =>
      step.textContent?.includes("--profile"),
    );
    expect(example?.textContent).toBe(instruction);
    expect(example?.querySelector('button, [role="button"]')).toBeNull();
  }

  it.each([Codes.AUTH_TOKEN_MISSING, Codes.AUTH_TOKEN_MISMATCH])(
    "shows both default and named-profile token recovery for %s",
    async (code) => {
      const element = await mountFailure("unauthorized", code);
      const commands = Array.from(
        part(element, "failure-steps").querySelectorAll("code"),
        (node) => node.textContent,
      );
      expect(commands).toContain("openclaw gateway auth-token --show");
      expectProfileExample(
        element,
        "Example for the work profile: openclaw --profile work gateway auth-token --show",
      );
    },
  );

  it("renders only a normalized pairing request in the approve command", async () => {
    const safe = await mountFailure(
      "scope upgrade pending approval (requestId: req-123)",
      Codes.PAIRING_REQUIRED,
    );

    expectText(safe, "failure-title").toBe("Approve the new access level");
    expectText(safe, "command--hero code", true).toBe("openclaw devices approve req-123");
    expectProfileExample(
      safe,
      "If the Gateway uses a named profile, use that profile. For example: openclaw --profile work devices approve req-123",
    );
    expect(safe.querySelectorAll(".login-gate__failure-steps li")).toHaveLength(3);
    safe.remove();

    const unsafe = await mountFailure(
      "scope upgrade pending approval (requestId: req-123;touch-owned)",
      Codes.PAIRING_REQUIRED,
    );

    expectText(unsafe, "command--hero code", true).toBe("openclaw devices approve --latest");
    expectProfileExample(
      unsafe,
      "If the Gateway uses a named profile, use that profile. For example: openclaw --profile work devices approve --latest",
    );
    expectText(unsafe, "failure-steps").toContain("if the device matches this browser");
    expectText(unsafe, "hero").not.toContain("touch-owned");
    expectText(unsafe, "failure-steps").not.toContain("touch-owned");
  });

  it("shows neutral connection advice and keeps the recovery commands in order", async () => {
    const element = await mountFailure("Handshake did not complete", null);
    expect(element.querySelector(".login-gate__failure-refresh")).toBeNull();
    expectText(element, "failure-title").toBe("Gateway connection failed");
    expectText(element, "failure-summary").toBe(
      "Couldn’t connect to 127.0.0.1:18789. Check the Gateway URL and your network connection.",
    );
    expect(
      Array.from(part(element, "failure-steps").querySelectorAll("li"), (step) => step.textContent),
    ).toEqual([
      "If you manage the Gateway, run openclaw status on the computer running OpenClaw. If you normally run the Gateway in a terminal and it’s stopped, start it with openclaw gateway run.",
      "If you reach this Gateway over HTTPS, including through Tailscale Serve, use its wss:// address in Gateway URL.",
      "If you manage the Gateway, run openclaw dashboard --no-open on the computer running OpenClaw. On success, it prints the local Control UI address and tries to copy a one-time pairing link.",
    ]);

    expect(
      Array.from(element.querySelectorAll(".login-gate__failure-steps code"), (entry) =>
        entry.textContent?.trim(),
      ),
    ).toEqual(["openclaw status", "openclaw gateway run", "openclaw dashboard --no-open"]);
  });

  it("keeps the Gateway URL editable when the browser blocks the connection", async () => {
    const reason = "Browser refused the Gateway WebSocket for security reasons.";
    const element = await mountFailure(reason, "BROWSER_WEBSOCKET_SECURITY_ERROR");
    expectText(element, "failure-summary").toContain("wss://");
    const url = element.querySelector<HTMLInputElement>("#login-gate-url")!;
    expect(url.closest("details:not([open])")).toBeNull();
    expectText(element, "failure-raw", true).toBe(reason);
  });

  it("does not mark a secure Gateway URL invalid when the browser refuses it", async () => {
    const reason = "Check the Gateway WebSocket URL and browser security policy.";
    const element = await mountFailure(reason, "BROWSER_WEBSOCKET_SECURITY_ERROR");
    element.props = { ...element.props, gatewayUrl: "wss://gateway.example" };
    await element.updateComplete;

    const url = element.querySelector<HTMLInputElement>("#login-gate-url")!;
    expect(url.value).toBe("wss://gateway.example");
    expect(url.getAttribute("aria-invalid")).not.toBe("true");
    expectText(element, "failure-summary").toContain("open Show details");
    expectText(part(element, "failure-detail"), "failure-raw", true).toBe(reason);
  });

  it("offers only supported recovery for an insecure browser context", async () => {
    const element = await mountFailure(
      "device identity required",
      Codes.CONTROL_UI_DEVICE_IDENTITY_REQUIRED,
    );
    expect(element.querySelector(".login-gate__failure-refresh")).toBeNull();
    expectText(element, "failure-title").toBe("Secure access requirements");
    expectText(element, "failure-summary").toBe(
      "Couldn’t connect because the Gateway requires this browser to identify itself.",
    );

    const steps = Array.from(
      element.querySelectorAll<HTMLElement>(".login-gate__failure-steps li"),
      (entry) => entry.textContent?.trim(),
    );
    expect(steps).toEqual([
      "If this page isn’t secure, use the Control UI’s HTTPS address (for example, through Tailscale Serve) or, on the computer running OpenClaw, this Gateway’s loopback address (localhost).",
      "Changing the Gateway secret won’t help this browser identify itself. Use HTTPS instead of a remote HTTP address.",
    ]);
  });

  it("surfaces denied gateway-command copying from the Space key", async () => {
    const { writeText, execCommand } = clipboard(
      vi.fn().mockRejectedValue(new DOMException("Clipboard access denied")),
      true,
    );
    const element = await mountFailure("WebSocket connection failed", null);
    const { command, button, status } = copyControls(element);
    command.dispatchEvent(
      new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: " " }),
    );

    await vi.waitFor(() =>
      expect(button?.getAttribute("aria-label")).toBe("Couldn’t copy. Try again."),
    );
    expect(status.textContent).toBe("Couldn’t copy. Try again.");
    expect(writeText).toHaveBeenCalledExactlyOnceWith("openclaw status");
    expect(execCommand).toHaveBeenCalledOnce();
  });

  it("keeps recovery command copy state isolated per button", async () => {
    const { writeText } = clipboard();
    const element = await mountFailure("WebSocket connection failed", null);
    const buttons = Array.from(
      element.querySelectorAll<HTMLButtonElement>(
        ".login-gate__failure-steps .login-gate__command .chat-copy-btn",
      ),
    );

    buttons[0]?.click();
    buttons[1]?.click();

    await vi.waitFor(() => {
      expect(buttons[0]?.getAttribute("aria-label")).toBe("Copied");
      expect(buttons[1]?.getAttribute("aria-label")).toBe("Copied");
    });
    expect(writeText.mock.calls).toEqual([["openclaw status"], ["openclaw gateway run"]]);
    expect(buttons[2]?.getAttribute("aria-label")).toBe("Copy command");
    element.props = { ...element.props, showGatewaySecret: true };
    await element.updateComplete;
    const retained = element.querySelectorAll<HTMLButtonElement>(
      ".login-gate__failure-steps .login-gate__command .chat-copy-btn",
    );
    for (const [index, button] of buttons.slice(0, 2).entries()) {
      expect(retained[index]).toBe(button);
      expect(retained[index]?.getAttribute("aria-label")).toBe("Copied");
    }
  });

  it("keeps the latest command-copy feedback until its own reset", async () => {
    const { promise, resolve: finishCopy } = Promise.withResolvers<void>();
    const writeText = vi
      .fn()
      .mockRejectedValueOnce(new DOMException("Clipboard access denied"))
      .mockReturnValueOnce(promise);
    const { execCommand } = clipboard(writeText, true);
    const schedule = vi.spyOn(window, "setTimeout");
    const element = await mountFailure("WebSocket connection failed", null);
    const { command, button, status } = copyControls(element);

    command?.click();
    await vi.waitFor(() =>
      expect(button?.getAttribute("aria-label")).toBe("Couldn’t copy. Try again."),
    );
    const failedReset = schedule.mock.calls.find(([, delay]) => delay === 2_000)?.[0];
    if (typeof failedReset !== "function") {
      throw new Error("Expected the failed copy feedback to schedule its reset");
    }

    command?.click();
    expect(button?.disabled).toBe(true);
    expect(button?.getAttribute("aria-label")).toBe("Copy command");
    expect(status.hidden).toBe(true);
    failedReset();
    expect(status.hidden).toBe(true);
    finishCopy();
    await vi.waitFor(() => expect(button?.getAttribute("aria-label")).toBe("Copied"));
    expect(status.hidden).toBe(false);

    failedReset();
    expect(button?.getAttribute("aria-label")).toBe("Copied");
    expect(status.textContent).toBe("Copied");

    const successfulReset = schedule.mock.calls.find(([, delay]) => delay === 1_500)?.[0];
    if (typeof successfulReset !== "function") {
      throw new Error("Expected the successful copy feedback to schedule its reset");
    }
    successfulReset();

    expect(button?.getAttribute("aria-label")).toBe("Copy command");
    expect(status.hidden).toBe(true);
    expect(writeText).toHaveBeenCalledTimes(2);
    expect(execCommand).toHaveBeenCalledOnce();
  });
});

/* @vitest-environment jsdom */
import { gatewayCredentialScope } from "@openclaw/gateway-client/browser";
import { expectDefined } from "@openclaw/normalization-core";
import type { JSX } from "@solidjs/web";
import { createSignal, flush } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { CONTROL_UI_BOOTSTRAP_CONFIG_ATTRIBUTE } from "../../../src/gateway/control-ui-bootstrap-contract.js";
import type { GatewayHelloOk } from "../api/gateway.ts";
import type { BoardDocumentProps } from "../components/board/board-document.tsx";
import type { LoginGateProps } from "../components/login-gate-solid.tsx";
import "../components/login-gate-solid.tsx";
import type { TerminalInputs } from "../components/terminal/terminal-panel-session-types.ts";
import { i18n } from "../i18n/index.ts";
import { storeDeviceAuthToken } from "../lib/nodes/index.ts";
import { loadChatRoute, type ChatRouteData } from "../pages/chat/route-loader.ts";
import { requestApplicationContext } from "../test-helpers/application-context.ts";
import { createTestGatewayClient } from "../test-helpers/gateway-client.ts";
import { mountSolid } from "../test-helpers/mount-solid.ts";
import { createStorageMock } from "../test-helpers/storage.ts";
import { createLegacyFocusEscape } from "./app-root-lit.ts";
import { mountOpenClawApp } from "./app-root.tsx";
import type { BootRecord } from "./boot-record.ts";
import { bootstrapApplication, type ApplicationRuntime } from "./bootstrap.ts";
import { loadSettings, persistSessionToken } from "./settings.ts";

// mock-isolation: root admission tests isolate shell rendering while exercising the real bootstrap owner.
vi.mock("./app-host.tsx", () => ({
  OpenClawShell: () => document.createElement("openclaw-app-shell"),
}));

type NativeProps<Props> = Props & { ref?: JSX.Ref<HTMLElement> };

// mock-isolation: exercise root-to-panel inputs without board RPCs or terminal emulator custody.
vi.mock("../components/board/board-document.tsx", () => ({
  OpenClawBoardDocument: (props: NativeProps<BoardDocumentProps>) => (
    <openclaw-board-document ref={props.ref} prop:sessionKey={props.sessionKey} />
  ),
}));
// mock-isolation: root panel inputs do not require an emulator or terminal session owner.
vi.mock("../components/terminal/terminal-panel-registration.tsx", () => ({
  TerminalPanelHost: (props: NativeProps<Partial<TerminalInputs>>) => (
    <openclaw-terminal-panel
      ref={props.ref}
      prop:client={props.client}
      prop:gatewayConnected={props.gatewayConnected}
      prop:available={props.available}
    />
  ),
}));

vi.mock("../pages/chat/route-loader.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../pages/chat/route-loader.ts")>()),
  loadChatRoute: vi.fn(),
}));

const BOOT_RECORD_PREFIX = "openclaw.control.bootRecord.v1:";
const focusSource = "/dashboard/main/12345678";
const focusDestination = "/dashboard/main/deploy-12345678";
const focusedSession: ChatRouteData = {
  kind: "session",
  face: "dashboard",
  sessionKey: "agent:main:12345678-0000-4000-8000-000000000000",
  agentId: "main",
  canonicalLocationSource: { pathname: focusSource, search: "", hash: "" },
  canonicalLocation: { pathname: focusDestination, search: "", hash: "" },
};
let runtime: ApplicationRuntime | undefined;
let dispose: (() => void) | undefined;
let host: HTMLElement | undefined;
let previousUrl: string;

beforeEach(async () => {
  vi.stubGlobal("localStorage", createStorageMock());
  vi.stubGlobal("sessionStorage", createStorageMock());
  persistSessionToken(loadSettings().gatewayUrl, "test-token");
  previousUrl = window.location.href;
  window.history.replaceState({}, "", "/chat/main");
  await i18n.setLocale("en");
});
afterEach(() => {
  disposeApp();
  runtime?.stop();
  runtime = undefined;
  host?.remove();
  host = undefined;
  window.history.replaceState({}, "", previousUrl);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function disposeApp() {
  dispose?.();
  dispose = undefined;
}

async function settleRootContent(): Promise<void> {
  flush();
  await Promise.resolve();
  flush();
}

async function settleImports() {
  await vi.dynamicImportSettled();
  await settleRootContent();
}

function expectSurface(present: string[], absent: string[] = []) {
  expect(present.map((selector) => host!.querySelector(selector))).not.toContain(null);
  expect(absent.map((selector) => host!.querySelector(selector))).toEqual(absent.map(() => null));
}

async function createWarmSurface(warm = true, startup?: Promise<void>, authMethod = "token") {
  if (warm) {
    const scope = gatewayCredentialScope(loadSettings().gatewayUrl);
    const record: BootRecord = {
      version: 2,
      authMethod,
      credential: "9d17676d",
      savedAt: Date.now(),
      scope,
      profileId: null,
      agents: { defaultId: "main", mainKey: "main", scope: "per-sender", agents: [{ id: "main" }] },
      groups: [],
      sectionOrder: [],
    };
    localStorage.setItem(BOOT_RECORD_PREFIX + scope, JSON.stringify(record));
  }
  runtime = bootstrapApplication();
  const start = vi.spyOn(runtime, "start").mockReturnValue(startup ?? Promise.resolve());
  const rosterSubscriptions = vi.spyOn(runtime.context.sessions, "subscribe");
  const snapshot = runtime.context.gateway.snapshot;
  snapshot.phase = startup ? "stopped" : "connecting";
  snapshot.lastError = null;
  const listeners = new Set<(current: typeof snapshot) => void>();
  vi.spyOn(runtime.context.gateway, "subscribe").mockImplementation((listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  });
  host = document.createElement("openclaw-app");
  host.innerHTML = '<main id="openclaw-boot-shell">Loading…</main>';
  document.body.append(host);
  dispose = mountOpenClawApp(host, runtime);
  const publish = () => {
    for (const listener of listeners) {
      listener(snapshot);
    }
  };
  const draw = async (patch: Partial<typeof snapshot> = {}) => {
    Object.assign(snapshot, patch);
    publish();
    await settleImports();
  };
  await settleImports();
  return { snapshot, container: host, publish, draw, start, rosterSubscriptions };
}

type LoginGateElement = HTMLElement & { props: LoginGateProps };

function loginGate(container: HTMLElement) {
  return expectDefined(
    container.querySelector<LoginGateElement>("openclaw-login-gate"),
    "login gate",
  );
}

async function createOfflineSurface(warm = false) {
  const surface = await createWarmSurface(warm);
  await surface.draw({ phase: "offline", lastError: "Connect to continue" });
  return surface;
}

describe("warm boot app root", () => {
  it("renders an admitted warm shell without waiting for cold construction", async () => {
    const yielding = Promise.withResolvers<void>();
    vi.stubGlobal("chrome", {});
    vi.stubGlobal("scheduler", { yield: () => yielding.promise });
    vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    onTestFinished(() => yielding.resolve());

    const { container } = await createWarmSurface();
    expect(runtime!.warmBoot).toBe(true);
    expect(container.querySelector("openclaw-app-shell")).not.toBeNull();
  });

  it("loads a focused dashboard after startup and reports its committed result to automation", async () => {
    window.history.replaceState({}, "", `/focus${focusSource}`);
    const starting = Promise.withResolvers<void>();
    const loading = Promise.withResolvers<ChatRouteData>();
    vi.mocked(loadChatRoute).mockReturnValue(loading.promise);
    const { container, start } = await createWarmSurface(false, starting.promise);
    expect(container.querySelector(".connect-splash")).not.toBeNull();
    expect(loadChatRoute).not.toHaveBeenCalled();

    expect(window.openclawControlUi).toBeUndefined();
    await settleImports();
    const readiness = expectDefined(window.openclawControlUi, "focus readiness");
    starting.resolve();
    await settleImports();
    expect(start).toHaveBeenCalledOnce();
    expect(loadChatRoute).toHaveBeenCalledOnce();
    expectSurface([".connect-splash"], ["openclaw-board-document"]);
    const generation = readiness.snapshot().generation;

    loading.resolve(focusedSession);
    await settleImports();
    const board = expectDefined(container.querySelector("openclaw-board-document"), "dashboard");
    expect(board.sessionKey).toBe(focusedSession.sessionKey);
    expect(window.location.pathname).toBe(`/focus${focusDestination}`);
    expect(readiness.snapshot().generation).toBeGreaterThan(generation);
    expect(readiness.snapshot()).toMatchObject({ booted: true, ready: true });
  });

  it("retires a pending focus dashboard read before it can render or canonicalize", async () => {
    window.history.replaceState({}, "", `/focus${focusSource}`);
    const loading = Promise.withResolvers<ChatRouteData>();
    vi.mocked(loadChatRoute).mockClear().mockReturnValue(loading.promise);
    const { container } = await createWarmSurface(false);
    await settleImports();
    const signal = expectDefined(vi.mocked(loadChatRoute).mock.calls[0]?.[3], "focus abort signal");
    disposeApp();
    expect(signal.aborted).toBe(true);
    loading.resolve(focusedSession);
    await settleImports();
    expect(container.querySelector("openclaw-board-document")).toBeNull();
    expect(window.location.pathname).toBe(`/focus${focusSource}`);
    expect(window.openclawControlUi).toBeUndefined();
  });

  it("retains the focused Terminal client across transport loss while disabling live actions", async () => {
    window.history.replaceState({}, "", "/focus/terminal");
    document.documentElement.setAttribute(
      CONTROL_UI_BOOTSTRAP_CONFIG_ATTRIBUTE,
      JSON.stringify({ basePath: "", terminalEnabled: true }),
    );
    onTestFinished(() => {
      document.documentElement.removeAttribute(CONTROL_UI_BOOTSTRAP_CONFIG_ATTRIBUTE);
    });
    const { container, draw } = await createWarmSurface(false);
    const client = createTestGatewayClient(vi.fn());
    const hello = {
      type: "hello-ok",
      protocol: 1,
      features: { methods: ["terminal.open"] },
      auth: { role: "operator", scopes: ["operator.admin"], recoveryScope: client.recoveryScope },
    } satisfies GatewayHelloOk;
    await draw({ phase: "connected", client, hello });
    const panel = expectDefined(
      container.querySelector("openclaw-terminal-panel"),
      "focused Terminal panel",
    );
    const replacement = createTestGatewayClient(vi.fn());
    for (const [patch, owner, connected, available] of [
      [undefined, client, true, true],
      [{ phase: "reconnecting", hello: null }, client, false, true],
      [{ phase: "connected", hello }, client, true, true],
      [{ client: replacement }, replacement, true, true],
      [{ phase: "stopped", client: null, hello: null }, null, false, false],
    ] as const) {
      if (patch) {
        await draw(patch);
      }
      expect(container.querySelector("openclaw-terminal-panel")).toBe(panel);
      expect(panel.client).toBe(owner);
      expect(panel).toMatchObject({ gatewayConnected: connected, available });
    }
  });

  it("pins embedded ingress to its serving Gateway and never offers a shared-credential login", async () => {
    document.documentElement.dataset.openclawRemoteIngress = "true";
    vi.stubGlobal("OPENCLAW_UI_DEV_GATEWAY", {
      gatewayUrl: "wss://dev-gateway.example",
      proxyPath: "/dev-gateway",
    });
    window.history.replaceState(
      {},
      "",
      "/chat/main#gatewayUrl=wss%3A%2F%2Fother.example&token=synthetic-token&bootstrapToken=synthetic-bootstrap&nativeControlAuth=wss%3A%2F%2Fother.example",
    );
    window["__OPENCLAW_NATIVE_CONTROL_AUTH__"] = {
      gatewayUrl: "wss://other.example",
      token: "synthetic-native-token",
    };
    onTestFinished(() => {
      delete document.documentElement.dataset.openclawRemoteIngress;
      delete window["__OPENCLAW_NATIVE_CONTROL_AUTH__"];
    });
    localStorage.setItem(
      "openclaw-device-identity-v1",
      JSON.stringify({
        version: 1,
        deviceId: "previous-visitor",
        publicKey: "AA",
        privateKey: "AA",
        createdAtMs: 1,
      }),
    );
    storeDeviceAuthToken({
      deviceId: "previous-visitor",
      role: "operator",
      gatewayUrl: `ws://${window.location.host}`,
      token: "test-token",
      scopes: ["operator.admin", "operator.read"],
    });
    const { container, draw } = await createWarmSurface(true, undefined, "device-token");
    expect(runtime!.warmBoot).toBe(false);
    expect(runtime!.context.gateway.hasStoredDeviceToken?.()).toBe(false);
    expect(runtime!.context.gateway.forgetDeviceToken?.()).toBe(false);
    expect(runtime!.context.gateway.connection).toMatchObject({
      gatewayUrl: `ws://${window.location.host}`,
      token: "",
      bootstrapToken: "",
    });
    expect(runtime!.pendingGatewayConnection).toBeNull();
    await draw();
    expect(container.querySelector("openclaw-login-gate")).toBeNull();
    await draw({
      phase: "offline",
      lastError: "Ingress unavailable",
      lastErrorCode: "AUTH_DEVICE_TOKEN_MISMATCH",
    });
    expect(container.querySelector("openclaw-login-gate")).toBeNull();
    await settleImports();
    expect(container.querySelector("openclaw-app-shell")).not.toBeNull();
  });

  it("preserves browser escape focus when the document rerenders its label", () => {
    host = document.createElement("div");
    document.body.append(host);
    const close = vi.fn();
    const renderEscape = createLegacyFocusEscape(close);
    const [label, setLabel] = createSignal("Back");
    dispose = mountSolid(() => <>{renderEscape(label())}</>, { container: host }).unmount;
    flush();
    const button = expectDefined(host.querySelector("button"), "escape button");
    button.focus();

    setLabel("Close");
    flush();
    expect(document.activeElement).toBe(button);
    expect(button.textContent).toBe("Close");
    button.click();
    expect(close).toHaveBeenCalledOnce();
  });

  it("replaces the static frame with the normal shell, admitting login only after startup", async () => {
    const starting = Promise.withResolvers<void>();
    const { container, start } = await createWarmSurface(false, starting.promise);
    expect(start).toHaveBeenCalledOnce();
    expect(container.querySelector("#openclaw-boot-shell")).toBeNull();
    expect(container.querySelectorAll("openclaw-app-shell")).toHaveLength(1);
    expectSurface(["openclaw-app-shell"], [".connect-splash", "openclaw-login-gate"]);
    starting.resolve();
    await starting.promise;
    await settleImports();
    expect(container.querySelector("openclaw-login-gate")).not.toBeNull();
  });

  it("shows one no-access state instead of the shell for a connection without read access", async () => {
    const { container, draw } = await createWarmSurface();
    const hello = (scopes: string[]) => ({ auth: { role: "operator", scopes } }) as GatewayHelloOk;
    await draw({ phase: "connected", hello: hello([]) });
    expectSurface([".connect-splash[role='alert']"], ["openclaw-app-shell", "openclaw-login-gate"]);
    expect(container.textContent).toContain(
      "Your account can’t view anything on this Gateway. Ask an admin for access.",
    );
    const navigation = vi.spyOn(runtime!.router, "navigate");
    host!.querySelector<HTMLButtonElement>(".connect-splash button")!.click();
    await expectDefined(navigation.mock.results[0], "Gateway settings navigation").value;
    navigation.mockRestore();
    expect(runtime!.context.router.getState().matches[0]?.routeId).toBe("connection");
    await draw();
    expectSurface(["openclaw-app-shell"], [".connect-splash"]);
  });

  it("keeps the credential-scoped warm shell after an unreachable connection retries", async () => {
    const { container, draw } = await createWarmSurface();
    await settleImports();
    const shell = container.querySelector("openclaw-app-shell");
    expect(shell).not.toBeNull();
    expectSurface([], [".connect-splash", "openclaw-login-gate"]);
    await draw({ lastError: "Connection interrupted; retrying", lastErrorCode: null });
    expect(container.querySelector("openclaw-app-shell")).toBe(shell);
    expect(container.querySelector("openclaw-login-gate")).toBeNull();
    vi.spyOn(runtime!.context.gateway, "connectionRevision", "get").mockReturnValue(1);
    await draw();
    expect(container.querySelector("openclaw-app-shell")).toBeNull();
  });

  it("keeps saved-sign-in recovery reachable after auth fails without admitting other routes", async () => {
    const { container, draw } = await createWarmSurface();
    await settleImports();
    expect(container.querySelector("openclaw-app-shell")).not.toBeNull();
    const gateway = runtime!.context.gateway;
    let stored = true;
    gateway.hasStoredDeviceToken = () => stored;
    await draw({
      phase: "offline",
      lastError: "Authentication rejected",
      lastErrorCode: "AUTH_TOKEN_MISMATCH",
    });
    const gate = loginGate(container);
    expect(container.querySelector("openclaw-app-shell")).toBeNull();
    const navigation = vi.spyOn(runtime!.router, "navigate");
    gate.props.onOpenGatewaySettings?.();
    await expectDefined(navigation.mock.results[0], "Gateway settings navigation").value;
    navigation.mockRestore();
    expect(runtime!.context.router.getState().matches[0]?.routeId).toBe("connection");
    await draw();
    expectSurface(["openclaw-app-shell"], ["openclaw-login-gate"]);
    stored = false;
    await draw();
    expect(container.querySelector("openclaw-login-gate")).not.toBeNull();
  });

  it.each([
    ["cold connection", false, null, null, "openclaw-app-shell"],
    ["pairing rejection", true, "Pairing required", "PAIRING_REQUIRED", "openclaw-login-gate"],
  ] as const)("selects the correct surface for %s", async (_name, warm, error, code, surface) => {
    const { draw } = await createWarmSurface(warm);
    await draw({ lastError: error, lastErrorCode: code });
    expectSurface(
      [surface],
      [surface === "openclaw-app-shell" ? ".connect-splash" : "openclaw-app-shell"],
    );
  });

  it("retains the cold shell during automatic retries but still admits genuine auth failures", async () => {
    const { container, draw } = await createWarmSurface(false);
    await draw();
    const shell = container.querySelector("openclaw-app-shell");
    expect(shell).not.toBeNull();
    await draw({
      phase: "offline",
      lastError: "Connection interrupted",
      lastErrorCode: null,
      reconnectAt: Date.now() + 1000,
    });
    expect(container.querySelector("openclaw-app-shell")).toBe(shell);
    expect(container.querySelector("openclaw-login-gate")).toBeNull();
    await draw({ phase: "connecting", reconnectAt: undefined });
    expect(container.querySelector("openclaw-app-shell")).toBe(shell);
    await draw({
      phase: "offline",
      lastError: "Invalid token",
      lastErrorCode: "AUTH_TOKEN_MISMATCH",
      reconnectAt: undefined,
    });
    expectSurface(["openclaw-login-gate"], ["openclaw-app-shell"]);
  });

  it.each(["UNAVAILABLE", "AUTHENTICATED_PROFILE_UNAVAILABLE"])(
    "keeps %s failures in the shell while the next handshake is pending",
    async (lastErrorCode) => {
      const { container, draw } = await createWarmSurface(false);
      const shell = container.querySelector("openclaw-app-shell");
      expect(shell).not.toBeNull();
      await draw({
        phase: "connecting",
        lastError: "Temporarily unavailable",
        lastErrorCode,
        reconnectAt: Date.now() + 1000,
      });
      expect(container.querySelector("openclaw-app-shell")).toBe(shell);
      await draw({ reconnectAt: undefined });
      expect(container.querySelector("openclaw-app-shell")).toBe(shell);
      expect(container.querySelector("openclaw-login-gate")).toBeNull();
    },
  );

  it("pins a manual login attempt and releases it only after connection admission", async () => {
    const { snapshot, container, publish, draw } = await createOfflineSurface(true);
    const connect = vi.spyOn(runtime!.context.gateway, "connect").mockImplementation(() => {
      void draw({ phase: "connecting", lastError: null });
    });
    loginGate(container).props.onConnect();
    await settleRootContent();
    expect(connect).toHaveBeenCalledOnce();
    expectSurface(["openclaw-login-gate"], ["openclaw-app-shell"]);
    await draw({ phase: "starting" });
    expect(container.querySelector("openclaw-app-shell")).not.toBeNull();
    snapshot.phase = "connected";
    publish();
    const nested = document.createElement("div");
    container.append(nested);
    // A descendant can mount another Solid root while Gateway admission is queued.
    const nestedView = mountSolid(() => <span />, { container: nested });
    await settleRootContent();
    nestedView.unmount();
    nested.remove();
    await settleImports();
    expect(container.querySelector("openclaw-app-shell")).not.toBeNull();
  });

  it("hides revealed login credentials when the application epoch is replaced", async () => {
    const first = await createOfflineSurface();
    loginGate(first.container).props.onToggleGatewaySecret();
    await settleRootContent();
    expect(loginGate(first.container).props.showGatewaySecret).toBe(true);
    disposeApp();
    first.container.remove();
    const second = await createOfflineSurface();
    expect(loginGate(second.container).props.showGatewaySecret).toBe(false);
  });

  it("connects a paired browser to the Gateway that issued its approval", async () => {
    const { container } = await createOfflineSurface();
    const gate = loginGate(container);
    const connect = vi.spyOn(runtime!.context.gateway, "connect").mockImplementation(() => {});
    gate.props.onGatewayUrlChange("wss://edited.example");
    gate.props.onBrowserPaired("wss://issuing.example");
    // No session credentials, so the stored device token for that Gateway is selected.
    expect(connect).toHaveBeenCalledWith({
      gatewayUrl: "wss://issuing.example",
      token: "",
      password: "",
      bootstrapToken: "",
    });
  });

  it("keeps credential drafts until the Gateway client changes", async () => {
    const { container, draw } = await createOfflineSurface();
    const gate = loginGate(container);
    gate.props.onGatewayUrlChange("wss://draft.example");
    gate.props.onSecretChange("draft-secret");
    gate.props.onToggleGatewaySecret();
    await draw();
    expect(gate.props).toMatchObject({
      gatewayUrl: "wss://draft.example",
      secret: "draft-secret",
      showGatewaySecret: true,
    });
    const connection = runtime!.context.gateway.connection;
    Object.assign(connection, {
      gatewayUrl: "wss://replacement.example",
      token: "replacement-token",
      password: "",
    });
    await draw({ client: createTestGatewayClient(vi.fn()) });
    expect(gate.props).toMatchObject({
      gatewayUrl: "wss://replacement.example",
      secret: "replacement-token",
      showGatewaySecret: false,
    });
  });

  it("provides the same ApplicationContext to native descendants and retires it on disposal", async () => {
    const { container } = await createWarmSurface();
    await settleImports();
    const descendant = document.createElement("span");
    container.querySelector("openclaw-app-shell")!.append(descendant);
    const received = vi.fn();
    requestApplicationContext(descendant, received, true);
    expect(received.mock.calls[0]?.[0]).toBe(runtime!.context);
    disposeApp();
    received.mockClear();
    container.append(descendant);
    requestApplicationContext(descendant, received, true);
    expect(received).not.toHaveBeenCalled();
  });

  it("loads readiness only on its first read and catches up without remounting login", async () => {
    const { container, start, rosterSubscriptions } = await createOfflineSurface();
    const gate = loginGate(container);
    expect(rosterSubscriptions).not.toHaveBeenCalled();
    expect(container.hasAttribute("data-openclaw-ready")).toBe(false);

    expect(window.openclawControlUi).toBeUndefined();
    await settleImports();
    const hook = window.openclawControlUi;
    expect(hook?.snapshot()).toMatchObject({ booted: true, ready: true, gatewayPhase: "offline" });
    expect(rosterSubscriptions).toHaveBeenCalledOnce();
    expect(window.openclawControlUi).toBe(hook);
    expect(loginGate(container)).toBe(gate);
    expect(start).toHaveBeenCalledOnce();

    disposeApp();
    expect(Object.getOwnPropertyDescriptor(window, "openclawControlUi")).toBeUndefined();
  });

  it("does not install requested readiness after the application is disposed", async () => {
    const { rosterSubscriptions } = await createOfflineSurface();
    expect(window.openclawControlUi).toBeUndefined();
    disposeApp();
    await settleImports();
    expect(rosterSubscriptions).not.toHaveBeenCalled();
    expect(Object.getOwnPropertyDescriptor(window, "openclawControlUi")).toBeUndefined();
  });

  it("releases the keyboard viewport when the mounted application is disposed", async () => {
    vi.stubGlobal(
      "visualViewport",
      Object.assign(new EventTarget(), { height: 300, offsetTop: 0, scale: 1 }),
    );
    const input = document.createElement("input");
    document.body.append(input);
    input.focus();
    try {
      await createWarmSurface();
      const style = document.documentElement.style;
      expect(style.getPropertyValue("--shell-viewport-height")).toBe("300px");
      expect(style.getPropertyValue("--shell-safe-area-bottom")).toBe("0px");
      disposeApp();
      expect(style.getPropertyValue("--shell-viewport-height")).toBe("");
      expect(style.getPropertyValue("--shell-safe-area-bottom")).toBe("");
    } finally {
      input.remove();
    }
  });
});

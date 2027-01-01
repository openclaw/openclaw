import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  GATEWAY_CLIENT_IDS,
  GATEWAY_CLIENT_MODES,
} from "../../packages/gateway-protocol/src/client-info.js";
import { createWizardPrompter } from "../../test/helpers/wizard-prompter.js";
import * as gatewayCall from "../gateway/call.js";
import * as uiLinks from "../gateway/control-ui-links.js";
import { resolveLeastPrivilegeOperatorScopesForMethod } from "../gateway/method-scopes.js";
import { createPresenceRecipientProjection } from "../gateway/presence-projection.js";
import * as browserHandoff from "../infra/browser-handoff.js";
import * as browserOpen from "../infra/browser-open.js";
import * as browserChoice from "../infra/control-ui-browser.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import * as handoff from "./control-ui-handoff.js";
import { runBrowserHatchHandoff } from "./onboard-browser-handoff.js";

function createMocks() {
  return {
    callGateway: vi.spyOn(gatewayCall, "callGateway"),
    waitForControlUiDocument: vi.spyOn(handoff, "waitForControlUiDocument"),
    issueControlUiBrowserHandoff: vi.spyOn(handoff, "issueControlUiBrowserHandoff"),
    hasVerifiedControlUiLoopbackAlias: vi.spyOn(handoff, "hasVerifiedControlUiLoopbackAlias"),
    detectBrowserOpenSupport: vi.spyOn(browserOpen, "detectBrowserOpenSupport"),
    openUrlPrivately: vi.spyOn(browserHandoff, "openUrlPrivately"),
    resolveControlUiBrowser: vi.spyOn(browserChoice, "resolveControlUiBrowser"),
    resolveAdvertisedControlUiLinks: vi.spyOn(uiLinks, "resolveAdvertisedControlUiLinks"),
  };
}
let sharedMocks: ReturnType<typeof createMocks>;

const connectedControlUiPresence = {
  host: GATEWAY_CLIENT_IDS.CONTROL_UI,
  mode: GATEWAY_CLIENT_MODES.WEBCHAT,
  reason: "connect",
  deviceId: "same-device",
  instanceId: "existing-tab",
  ts: 1,
};
const links = { httpUrl: "http://127.0.0.1:18789/", wsUrl: "ws://127.0.0.1:18789" };
const browserUrl = `${links.httpUrl}#bootstrapToken=one-time-bootstrap&gatewayUrl=${encodeURIComponent(links.wsUrl)}`;
let prompter: ReturnType<typeof createWizardPrompter>;

beforeEach(async () => {
  sharedMocks = createMocks();
  prompter = createWizardPrompter();
  await Promise.all([import("../agents/utility-model.js"), import("./onboard-agent-target.js")]);
  vi.useFakeTimers({ now: 0, toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
  for (const name of [
    "OPENCLAW_GATEWAY_TOKEN",
    "OPENCLAW_GATEWAY_PASSWORD",
    "OPENCLAW_GATEWAY_PORT",
    "SSH_CLIENT",
    "SSH_TTY",
    "SSH_CONNECTION",
    "REMOTE_CONTAINERS",
    "CODESPACES",
  ]) {
    vi.stubEnv(name, "");
  }
  vi.stubEnv("OPENCLAW_LOCALE", "en");
  sharedMocks.callGateway.mockResolvedValueOnce([]).mockResolvedValue([connectedControlUiPresence]);
  sharedMocks.waitForControlUiDocument.mockResolvedValue({ ready: true });
  sharedMocks.hasVerifiedControlUiLoopbackAlias.mockResolvedValue(true);
  sharedMocks.issueControlUiBrowserHandoff.mockImplementation(async (target: typeof links) => ({
    browserUrl: `${target.httpUrl}#bootstrapToken=one-time-bootstrap&gatewayUrl=${encodeURIComponent(target.wsUrl)}`,
    expiresAtMs: 123_456,
  }));
  sharedMocks.detectBrowserOpenSupport.mockResolvedValue({ ok: false });
  sharedMocks.openUrlPrivately.mockResolvedValue(true);
  sharedMocks.resolveControlUiBrowser.mockResolvedValue({ canOpen: true });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function displayedNotes() {
  const notes = vi.mocked(prompter.note).mock.calls;
  return notes.map(([text]) => text).join("\n");
}

async function runHandoff(
  params: Partial<Parameters<typeof runBrowserHatchHandoff>[0]>,
  advanceMs = 0,
) {
  const result = runBrowserHatchHandoff({ config: {}, prompter, ...params });
  return (await Promise.all([result, vi.advanceTimersByTimeAsync(advanceMs)]))[0];
}

it.each(["", "/control"])(
  "opens the returned chat through the protected entry under %s",
  async (basePath) => {
    sharedMocks.detectBrowserOpenSupport.mockResolvedValue({ ok: true });
    expect(
      await runHandoff({
        sessionKey: "agent:ada:dashboard:saved-welcome",
        config: { gateway: { controlUi: { basePath } } },
      }),
    ).toBe(true);
    const url = new URL(sharedMocks.openUrlPrivately.mock.calls[0]![0]);
    expect(url.pathname).toBe(`${basePath}/__openclaw__/session-entry`);
    expect(url.searchParams.get("path")).toBe(
      `${basePath}/chat/ada/dashboard/saved-welcome?__openclawComposerFocus=1`,
    );
    expect(url.search).not.toContain("one-time-bootstrap");
    expect(url.hash).toContain("bootstrapToken=one-time-bootstrap");
  },
);

it("opens utility-only setup on the custodian route", async () => {
  sharedMocks.detectBrowserOpenSupport.mockResolvedValue({ ok: true });
  const result = await runHandoff({
    config: {
      meta: { migrations: { utilityModelSeparation: true } },
      agents: { defaults: { utilityModel: "fixture/small" } },
    },
  });
  expect(result).toBe(true);
  const url = new URL(sharedMocks.openUrlPrivately.mock.calls[0]![0]);
  expect(url).toMatchObject({ pathname: "/custodian", search: "?onboarding=1" });
  expect(url.hash).toContain("bootstrapToken=one-time-bootstrap");
});

it("acknowledges a new dashboard connection through the Gateway presence projection", async () => {
  sharedMocks.detectBrowserOpenSupport.mockResolvedValue({ ok: true });
  let opened = false;
  sharedMocks.openUrlPrivately.mockImplementation(async () => {
    opened = true;
    return true;
  });
  sharedMocks.callGateway.mockReset().mockImplementation(async (options) => {
    const scopes =
      options.scopes ??
      resolveLeastPrivilegeOperatorScopesForMethod(options.method, options.params);
    return createPresenceRecipientProjection({
      cfg: {},
      presence: opened ? [{ ...connectedControlUiPresence, text: "" }] : [],
    })({
      connect: {
        minProtocol: 1,
        maxProtocol: 1,
        role: "operator",
        scopes,
        client: { id: "cli", version: "test", platform: "test", mode: "cli" },
      },
    });
  });

  expect(await runHandoff({}, 60_000)).toBe(true);
  expect(displayedNotes()).toContain("Dashboard connected — continuing in your browser.");
});

it.each(["heartbeat", "disconnect", "new-tab"] as const)(
  "uses connection identity rather than presence freshness: %s",
  async (change) => {
    sharedMocks.detectBrowserOpenSupport.mockResolvedValue({ ok: true });
    sharedMocks.callGateway
      .mockReset()
      .mockResolvedValueOnce([connectedControlUiPresence])
      .mockImplementation(async () => [
        {
          ...connectedControlUiPresence,
          ts: Date.now(),
          ...(change === "disconnect" ? { reason: "disconnect" } : {}),
          ...(change === "new-tab" ? { instanceId: "new-tab" } : {}),
        },
      ]);
    expect(await runHandoff({}, change === "new-tab" ? 0 : 60_000)).toBe(change === "new-tab");
    expect(Date.now()).toBe(change === "new-tab" ? 0 : 60_000);
    if (change !== "new-tab") {
      expect(prompter.note).not.toHaveBeenCalledWith(
        "Dashboard connected — continuing in your browser.",
        expect.anything(),
      );
    }
  },
);

it("prints the coordinator's HTTPS tunnel destination for a headless loopback TLS Gateway", async () => {
  expect(
    await runHandoff({
      agentId: "coordinator",
      config: {
        gateway: {
          bind: "loopback",
          controlUi: { basePath: "/control" },
          tls: { enabled: true },
        },
      },
    }),
  ).toBe(true);
  const displayed = displayedNotes();
  expect(displayed).toContain("?session=agent%3Acoordinator%3Amain#");
  expect(displayed).toContain("https://localhost:18789/control/");
  expect(displayed).not.toContain("http://localhost:18789/control/");
  expect(displayed).toContain("#bootstrapToken=one-time-bootstrap");
});

it("falls back to the SSH hint and manual timeout when the browser opener rejects", async () => {
  sharedMocks.detectBrowserOpenSupport.mockResolvedValue({ ok: true });
  sharedMocks.openUrlPrivately.mockRejectedValue(new Error("browser command failed"));
  sharedMocks.callGateway.mockReset().mockResolvedValue([]);
  vi.stubEnv("SSH_CONNECTION", "192.0.2.1 12345 192.0.2.2 22");
  const result = runBrowserHatchHandoff({ config: {}, prompter, continuesInTerminal: true });
  await vi.advanceTimersByTimeAsync(0);
  expect(displayedNotes()).toContain(
    "Waiting up to 5 minutes for the dashboard, then setup continues in this terminal.",
  );
  await vi.advanceTimersByTimeAsync(300_000);
  expect(await result).toBe(false);
  expect(Date.now()).toBe(300_000);
  expect(sharedMocks.openUrlPrivately).toHaveBeenCalledWith(browserUrl);
  expect(displayedNotes()).toContain("ssh -N -L 18789:127.0.0.1:18789");
  expect(displayedNotes()).toContain("#bootstrapToken=one-time-bootstrap");
});

it("keeps SSH tunnel advice when only the Windows opener was available and it failed", async () => {
  sharedMocks.detectBrowserOpenSupport.mockImplementation(async (options) => ({
    ok: options?.localFile === true,
  }));
  sharedMocks.openUrlPrivately.mockResolvedValue(false);
  await runHandoff({});
  expect(sharedMocks.openUrlPrivately).toHaveBeenCalledOnce();
  expect(displayedNotes()).toContain("ssh -N -L 18789:127.0.0.1:18789");
});

it.each([false, true])(
  "leads back to the pairing link after an unconfirmed Windows browser launch (Linux opener=%s)",
  async (linuxOpener) => {
    sharedMocks.detectBrowserOpenSupport.mockImplementation(async (options) => ({
      ok: linuxOpener || options?.localFile === true,
    }));
    sharedMocks.openUrlPrivately.mockResolvedValue("unconfirmed");
    sharedMocks.callGateway.mockReset().mockResolvedValue([]);
    const result = runBrowserHatchHandoff({ config: {}, prompter, continuesInTerminal: true });
    await vi.advanceTimersByTimeAsync(300_000);
    expect(await result).toBe(false);
    expect(Date.now()).toBe(300_000);
    expect(sharedMocks.openUrlPrivately).toHaveBeenCalledOnce();
    const displayed = displayedNotes();
    expect(displayed).toContain("Opening the Control UI dashboard");
    expect(displayed).toContain("If no page opened, use the link below.");
    expect(displayed).toContain(links.httpUrl);
    expect(displayed).toContain("#bootstrapToken=one-time-bootstrap");
    expect(displayed).toContain(
      "Waiting up to 5 minutes for the dashboard, then setup continues in this terminal.",
    );
    expect(displayed).toContain(
      "ssh -N -L 18789:127.0.0.1:18789 <user>@<host>\nThen open the link above again.",
    );
    expect(displayed).not.toContain("http://localhost:18789");
    expect(displayed).not.toContain("No GUI detected");
  },
);

it.each([
  { host: "127.0.0.1", opened: false, tunnel: true },
  { host: "127.0.0.1", opened: true, tunnel: true },
  { host: "127.0.0.2", opened: false, tunnel: false },
  { host: "127.0.0.2", opened: true, tunnel: false },
])("offers a tunnel only when the pairing link goes through it (%o)", async (testCase) => {
  const { host, opened, tunnel } = testCase;
  sharedMocks.detectBrowserOpenSupport.mockImplementation(async (options) => ({
    ok: options?.localFile === true,
  }));
  sharedMocks.openUrlPrivately.mockResolvedValue(opened && "unconfirmed");
  await runHandoff({
    config: { gateway: { bind: "custom", customBindHost: host, tls: { enabled: true } } },
  });
  const displayed = displayedNotes();
  expect(displayed).toContain(`https://${host}:18789/`);
  expect(displayed.includes("ssh -N -L 18789:127.0.0.1:18789")).toBe(tunnel);
});

it.each([false, true])("uses secure headless custom-bind links (TLS=%s)", async (tls) => {
  const host = "10.211.55.4";
  await runHandoff({
    config: {
      gateway: {
        bind: "custom",
        customBindHost: host,
        controlUi: { basePath: "/dashboard" },
        ...(tls ? { tls: { enabled: true } } : {}),
        auth: { token: "test-token" },
      },
    },
  });
  const displayed = displayedNotes();
  for (const secret of ["test-token", "#token=", "openclaw devices approve <requestId>"]) {
    expect(displayed).not.toContain(secret);
  }
  expect(displayed).toContain("#bootstrapToken=one-time-bootstrap");
  if (tls) {
    expect(displayed).toContain(
      `https://${host}:18789/dashboard/#bootstrapToken=one-time-bootstrap`,
    );
    expect(displayed).toContain(
      `gatewayUrl=${encodeURIComponent(`wss://${host}:18789/dashboard`)}`,
    );
    expect(displayed).not.toContain("ssh -N -L");
  } else {
    for (const hint of [
      "http://127.0.0.1:18789/dashboard/",
      "ssh -N -L 18789:127.0.0.1:18789",
      "http://localhost:18789/dashboard/",
    ]) {
      expect(displayed).toContain(hint);
    }
    expect(displayed).not.toContain(`http://${host}:18789`);
    expect(sharedMocks.resolveAdvertisedControlUiLinks).not.toHaveBeenCalled();
    expect(sharedMocks.issueControlUiBrowserHandoff).toHaveBeenCalledWith({
      httpUrl: "http://127.0.0.1:18789/dashboard/",
      wsUrl: "ws://127.0.0.1:18789/dashboard",
    });
  }
});

it("keeps resolved password SecretRefs inside the Gateway presence request", async () => {
  const gatewayPassword = ["private", "password"].join("-");
  vi.stubEnv("DASHBOARD_TEST_PASSWORD", gatewayPassword);
  await runHandoff({
    config: {
      secrets: { providers: { default: { source: "env" } }, defaults: { env: "default" } },
      gateway: {
        auth: {
          mode: "password",
          password: { source: "env", provider: "default", id: "DASHBOARD_TEST_PASSWORD" },
        },
      },
    },
  });
  const passwords = sharedMocks.callGateway.mock.calls.map(([options]) => options.password);
  expect(passwords).toEqual([gatewayPassword, gatewayPassword]);
  expect(displayedNotes()).not.toContain(gatewayPassword);
  expect(displayedNotes()).toContain("#bootstrapToken=one-time-bootstrap");
  expect(sharedMocks.issueControlUiBrowserHandoff).toHaveBeenCalledWith(links);
});

it.each(["suppressed", "disabled", "document", "abort", "presence", "bootstrap"] as const)(
  "does not open browser credentials after a %s gate failure",
  async (reason) => {
    const scope = new AsyncWorkScope();
    if (reason === "document" || reason === "abort") {
      sharedMocks.waitForControlUiDocument.mockImplementation(async ({ onPending }) => {
        onPending?.();
        if (reason === "abort") {
          scope.beginClose();
        }
        return { ready: false, reason: "Control UI build failed." };
      });
    } else if (reason === "presence") {
      sharedMocks.callGateway.mockReset().mockRejectedValue(new Error("gateway unavailable"));
    } else if (reason === "bootstrap") {
      sharedMocks.detectBrowserOpenSupport.mockResolvedValue({ ok: true });
      sharedMocks.issueControlUiBrowserHandoff.mockRejectedValue(new Error("state unavailable"));
    }
    const run = () =>
      runHandoff({
        config: reason === "disabled" ? { gateway: { controlUi: { enabled: false } } } : {},
        suppressTokenOutput: reason === "suppressed",
      });
    await (reason === "abort"
      ? expect(scope.run(run)).rejects.toThrow()
      : expect(run()).resolves.toBe(false));
    expect(sharedMocks.openUrlPrivately).not.toHaveBeenCalled();
    if (reason === "suppressed" || reason === "disabled") {
      expect(sharedMocks.detectBrowserOpenSupport).not.toHaveBeenCalled();
      expect(sharedMocks.waitForControlUiDocument).not.toHaveBeenCalled();
    }
    if (reason === "document" || reason === "abort") {
      expect(sharedMocks.callGateway).not.toHaveBeenCalled();
      expect(prompter.progress).toHaveBeenCalledWith("Preparing the Control UI…");
      expect(vi.mocked(prompter.progress).mock.results[0]?.value.stop).toHaveBeenCalledOnce();
    }
    if (reason === "bootstrap") {
      expect(prompter.note).not.toHaveBeenCalled();
    } else {
      expect(sharedMocks.issueControlUiBrowserHandoff).not.toHaveBeenCalled();
    }
  },
);

it("uses the selected browser while retaining the connected-client proof", async () => {
  const openOptions = { browserCommand: ["/usr/bin/firefox"] };
  sharedMocks.detectBrowserOpenSupport.mockResolvedValue({ ok: true });
  sharedMocks.resolveControlUiBrowser.mockResolvedValue({
    canOpen: true,
    openOptions,
    notice: "Opening Firefox for this session.",
  });
  expect(await runHandoff({})).toBe(true);
  expect(sharedMocks.openUrlPrivately).toHaveBeenCalledWith(browserUrl, openOptions);
  expect(displayedNotes()).toContain("Dashboard connected");
});

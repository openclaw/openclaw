/* @vitest-environment jsdom */
import { expectDefined } from "@openclaw/normalization-core";
import { createComponent } from "solid-js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDeferred as deferred } from "../../../test/helpers/promise.js";
import { GatewayBrowserClient } from "../api/gateway.ts";
import type { WizardNextResult } from "../api/types.ts";
import { createAgentSelectionCapability } from "../app/agent-selection.ts";
import type { ApplicationContext } from "../app/context.ts";
import { i18n } from "../i18n/index.ts";
import type { ConfigPatchOptions } from "../lib/config/config-gateway-operations.ts";
import { configSnapshot } from "../lib/config/config-snapshot.test-support.ts";
import { createConfigCapabilityHarness } from "../lib/config/config-test-harness.ts";
import { resolveReadMcpServerRuntime, type McpToolsRead } from "../lib/config/mcp-server-status.ts";
import type { RuntimeConfigCapability } from "../lib/config/runtime-config-capability.ts";
import * as uuid from "../lib/uuid.ts";
import { createApplicationGatewaySnapshot } from "../test-helpers/application-context-fixtures.ts";
import { gatewayHelloForMethods } from "../test-helpers/gateway-methods.ts";
import { cleanupSolid, mountSolid } from "../test-helpers/mount-solid.ts";
import {
  createApplicationGateway,
  createSolidApplicationContextProvider,
} from "../test-helpers/solid-application-context.tsx";
import { flush, waitForSolid as waitForFast } from "../test-helpers/solid-settle.ts";
import { showConfirmDialog } from "./confirm-dialog.ts";
import { McpServersCard } from "./mcp-servers-card.tsx";

vi.mock("./confirm-dialog.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./confirm-dialog.ts")>()),
  showConfirmDialog: vi.fn(),
}));
type ConfigPatchBuilder = Parameters<RuntimeConfigCapability["patchFromSnapshot"]>[0];
function createRuntimeConfig(config: Record<string, unknown>) {
  const ensureLoaded = vi.fn<() => Promise<void>>(async () => undefined);
  const patch = vi.fn<(options: ConfigPatchOptions) => Promise<boolean>>(async () => true);
  const state = {
    configSnapshot: { sourceConfig: config, hash: "base" },
    lastError: null as string | null,
  };
  const runtimeConfig = {
    state,
    ensureLoaded,
    async patchFromSnapshot(build: ConfigPatchBuilder) {
      const built = build(config);
      if ("error" in built) {
        state.lastError = built.error;
        return false;
      }
      return patch(built.options);
    },
    subscribe: () => () => undefined,
  } as unknown as ApplicationContext["runtimeConfig"];
  return { runtimeConfig, ensureLoaded, patch };
}
async function mountCard(
  options: {
    servers?: Record<string, unknown>;
    client?: GatewayBrowserClient;
    admin?: boolean;
    methods?: string[];
    runtimeConfig?: RuntimeConfigCapability;
    initialLoad?: Promise<void>;
  } = {},
) {
  const harness = createRuntimeConfig(configWith(options.servers ?? {}));
  if (options.initialLoad) {
    harness.ensureLoaded.mockReturnValueOnce(options.initialLoad);
  }
  const connection = createApplicationGateway(
    createApplicationGatewaySnapshot({
      client: options.client ?? null,
      phase: "connected",
      assistantAgentId: "main",
      sessionKey: "main",
      hello: gatewayHelloForMethods(
        options.methods ?? [],
        options.admin === false ? ["operator.read"] : ["operator.read", "operator.admin"],
      ),
    }),
  );
  const { gateway } = connection;
  const context = {
    gateway,
    agentSelection: createAgentSelectionCapability(gateway, {
      state: { agentsList: null },
      subscribe: () => () => undefined,
    }),
    runtimeConfig: options.runtimeConfig ?? harness.runtimeConfig,
    basePath: "",
  } as unknown as ApplicationContext;
  const { container } = mountSolid(
    () =>
      createComponent(McpServersCard, {
        docsUrl: "https://docs.openclaw.ai/tools/mcp",
      }),
    { wrapper: createSolidApplicationContextProvider(context).wrapper },
  );
  flush();
  const card = expectDefined(
    container.querySelector<HTMLElement>("openclaw-mcp-servers-card"),
    "MCP servers card",
  );
  return { card, context, harness, connection };
}
function actionButton(container: Element, label: string): HTMLButtonElement {
  const button = [...container.querySelectorAll<HTMLButtonElement>("button")].find((candidate) =>
    (candidate.getAttribute("aria-label") ?? candidate.textContent ?? "").includes(label),
  );
  return expectDefined(button, `${label} button`);
}
function openRow(card: HTMLElement, name: string) {
  expectDefined(
    card.querySelector<HTMLButtonElement>(`[data-mcp-name="${name}"] .mcp-server-row__summary`),
    `${name} row`,
  ).click();
  flush();
}
function enabledSwitch(card: HTMLElement, name: string): HTMLInputElement {
  return expectDefined(
    card.querySelector<HTMLInputElement>(`input[role="switch"][aria-label="${name}"]`),
    `${name} switch`,
  );
}
async function submitAddForm(
  card: HTMLElement,
  name: string,
  target: string,
  transport: "streamable-http" | "sse" | "stdio" = "streamable-http",
) {
  expect(card.querySelector(".mcp-server-form")).toBeNull();
  actionButton(card, "Add server").click();
  flush();
  const form = expectDefined(card.querySelector<HTMLFormElement>(".mcp-server-form"), "MCP form");
  const field = (fieldName: string) =>
    expectDefined(
      form.querySelector<HTMLInputElement>(`[name="mcp-${fieldName}"]`),
      `${fieldName} field`,
    );
  field("name").value = name;
  expectDefined(
    form.querySelector<HTMLInputElement>(`input[type="radio"][value="${transport}"]`),
    "transport option",
  ).click();
  flush();
  field("target").value = target;
  form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
}
const configWith = (servers: Record<string, unknown>) => ({ mcp: { servers } });
const localServer = { command: "node" };
const docsServer = { url: "https://mcp.example.com/mcp" };
const httpTransport = "streamable-http";
const httpSseUrl = "https://mcp.test/sse";
const eventsUrl = "https://mcp.test/events?token=test";
const loginCommand = "openclaw mcp login docs";
function message(card: HTMLElement, role: "alert" | "status" = "status") {
  return card.querySelector(`[role="${role}"]`)?.textContent;
}
function waitMessage(card: HTMLElement, text: string, role: "alert" | "status" = "status") {
  return waitForFast(() => expect(message(card, role)).toBe(text));
}
function expectNamedAction(card: HTMLElement, name: string, label: string) {
  const button = card.querySelector<HTMLButtonElement>(`[aria-label="${name}"]`);
  expect(button?.textContent?.trim()).toBe(label);
}
const loginSessionId = "00000000-0000-4000-8000-000000000001";
const loginUrl = "https://provider.example/authorize";
const oauthServer = { url: "https://mcp.example.com/mcp", auth: "oauth" };
const browserStep = {
  done: false,
  status: "running",
  step: { id: "browser", type: "text", externalUrl: loginUrl },
} satisfies WizardNextResult;
const signedOut = { serverName: "docs", state: "unauthenticated" };
const partialGrant = { serverName: "docs", state: "authorized", missingAllowedScopes: true };
async function mountLoginCard(
  options: {
    admin?: boolean;
    methods?: string[];
    server?: Record<string, unknown>;
    grant?: typeof signedOut;
  } = {},
) {
  vi.spyOn(uuid, "generateUUID").mockReturnValue(loginSessionId);
  const open = vi.spyOn(window, "open").mockReturnValue(null);
  const client = new GatewayBrowserClient({ url: "ws://gateway-a.example.test" });
  const request = vi.spyOn(client, "request").mockImplementation(async (method) => {
    if (method === "mcp.authStatus") {
      return { servers: [options.grant ?? signedOut] };
    }
    throw new Error(`Unexpected request: ${method}`);
  });
  const mounted = await mountCard({
    client,
    admin: options.admin,
    methods: options.methods ?? ["mcp.authLogin", "mcp.authStatus"],
    servers: { docs: options.server ?? oauthServer },
  });
  return { ...mounted, request, open };
}
beforeEach(async () => {
  await i18n.setLocale("en");
  vi.mocked(showConfirmDialog).mockReset().mockResolvedValue(true);
});
afterEach(() => {
  cleanupSolid();
  vi.restoreAllMocks();
});
it.each(["initial", "load", "patch refusal"])(
  "recovers from %s without racing mutations or old reads",
  async (stage) => {
    const initialLoad = deferred();
    const { card, harness } = await mountCard({
      servers: {
        local: localServer,
        other: { ...localServer, enabled: false },
      },
      initialLoad: initialLoad.promise,
    });
    const failure = new Error("Mutation failed");
    if (stage === "initial") {
      initialLoad.reject(failure);
    } else {
      if (stage === "load") {
        harness.ensureLoaded.mockRejectedValueOnce(failure);
      } else {
        harness.runtimeConfig.state.lastError = failure.message;
        harness.patch.mockResolvedValueOnce(false);
      }
      enabledSwitch(card, "local").click();
    }
    await waitMessage(card, failure.message, "alert");
    const local = enabledSwitch(card, "local");
    expect(local.disabled).toBe(false);
    expect(local.checked).toBe(true);
    harness.patch.mockClear();
    const completion = deferred<boolean>();
    harness.patch.mockReturnValueOnce(completion.promise);
    expect(enabledSwitch(card, "other").checked).toBe(false);
    openRow(card, "local");
    local.click();
    actionButton(card, "Remove local").click();
    await waitForFast(() => expect(harness.patch).toHaveBeenCalledOnce());
    expect(harness.patch.mock.calls[0]?.[0].raw).toEqual(configWith({ local: { enabled: false } }));
    expect(card.querySelector('[role="alert"]')).toBeNull();
    expect(local.getAttribute("aria-disabled")).toBe("true");
    expect(actionButton(card, "Add server").disabled).toBe(true);
    expect(enabledSwitch(card, "other").getAttribute("aria-disabled")).toBe("true");
    completion.resolve(true);
    await waitForFast(() => {
      expect(local.getAttribute("aria-disabled")).toBeNull();
      expect(message(card)).toBe("Disabled MCP server local.");
    });
    if (stage !== "initial") {
      initialLoad.reject(new Error("Earlier read failed"));
      await initialLoad.promise.catch(() => {});
      await waitForFast(() => {
        expect(card.querySelector('[role="alert"]')).toBeNull();
        expect(message(card)).toBe("Disabled MCP server local.");
      });
    }
    enabledSwitch(card, "other").click();
    await waitForFast(() => expect(harness.patch).toHaveBeenCalledTimes(2));
    expect(harness.patch.mock.calls[1]?.[0].raw).toEqual(configWith({ other: { enabled: null } }));
  },
);
it("starts the selected connector and keeps a usable link when the popup is blocked", async () => {
  const { card, request, open, connection } = await mountLoginCard();
  request.mockImplementation(async (method) => {
    switch (method) {
      case "mcp.authStatus":
        return { servers: [{ serverName: "docs", state: "unauthenticated" }] };
      case "mcp.authLogin":
        return { done: false, status: "running" };
      case "wizard.next":
        return browserStep;
      case "wizard.cancel":
      case "wizard.status":
        return { status: "cancelled" };
      default:
        throw new Error(`Unexpected request: ${method}`);
    }
  });
  expect(request.mock.calls.map(([method]) => method)).toEqual(["mcp.authStatus"]);
  expect(open).not.toHaveBeenCalled();
  expect(card.querySelector('[aria-label="Sign in to docs"]')).toBeNull();
  openRow(card, "docs");
  await waitForFast(() => expectNamedAction(card, "Sign in to docs", "Sign in"));
  expect(card.textContent).toContain("Anyone allowed to use this Gateway connection");
  actionButton(card, "Sign in").click();
  await waitForFast(() =>
    expect(open).toHaveBeenCalledWith(loginUrl, "_blank", "noopener,noreferrer"),
  );
  await vi.dynamicImportSettled();
  flush();
  expect(request).toHaveBeenCalledWith(
    "mcp.authLogin",
    { sessionId: loginSessionId, serverName: "docs" },
    expect.anything(),
  );
  const link = expectDefined(
    card.querySelector<HTMLAnchorElement>(".wizard-step__external-link"),
    "browser sign-in recovery link",
  );
  expect(link).toMatchObject({ href: loginUrl, target: "_blank" });
  connection.publish({
    ...connection.gateway.snapshot,
    lastError: "Unrelated connection notice",
  });
  flush();
  expect(card.querySelector(".wizard-step__external-link")).toBe(link);
  actionButton(card, "Cancel").click();
  await waitForFast(() => expect(card.querySelector("openclaw-modal-dialog")).toBeNull());
  await waitForFast(() => expect(actionButton(card, "Sign in").disabled).toBe(false));
});
it("signs in again for a saved grant that lacks an allowed scope", async () => {
  const { card, request } = await mountLoginCard({ grant: partialGrant });
  const finished = deferred<WizardNextResult>();
  const steps: (WizardNextResult | Promise<WizardNextResult>)[] = [browserStep, finished.promise];
  request.mockImplementation(async (method) => {
    switch (method) {
      case "mcp.authStatus":
        return { servers: [partialGrant] };
      case "mcp.authLogin":
        return { done: false, status: "running" };
      case "wizard.next":
        return expectDefined(steps.shift(), "sign-in step");
      default:
        throw new Error(`Unexpected request: ${method}`);
    }
  });
  const docsRow = () => card.querySelector('[data-mcp-name="docs"]')?.textContent;
  const expectOffer = () => {
    expectNamedAction(card, "Sign in to docs", "Sign in");
    expect(actionButton(card, "Sign in to docs").disabled).toBe(false);
    expect(docsRow()).toContain("Signed in");
    expect(docsRow()).toContain("This sign-in doesn’t include every allowed scope.");
  };
  openRow(card, "docs");
  await waitForFast(expectOffer);
  expect(request.mock.calls.map(([method]) => method)).toEqual(["mcp.authStatus"]);

  actionButton(card, "Sign in to docs").click();
  await waitForFast(() =>
    expect(request).toHaveBeenCalledWith(
      "mcp.authLogin",
      { sessionId: loginSessionId, serverName: "docs" },
      expect.anything(),
    ),
  );
  await waitForFast(() => expect(card.querySelector(".wizard-step__external-link")).not.toBeNull());
  expect(docsRow()).toContain("Signed in");

  finished.resolve({ done: true, status: "done" });
  await waitForFast(() => expect(card.querySelector(".wizard-step__external-link")).toBeNull());
  actionButton(card, "Close").click();
  await waitForFast(() => expect(card.querySelector("openclaw-modal-dialog")).toBeNull());
  await waitForFast(expectOffer);
  expect(card.querySelector('[role="alert"]')).toBeNull();
  expect(request.mock.calls.filter(([method]) => method === "mcp.authLogin")).toHaveLength(1);
});
it("keeps the offer for more scopes in place while the saved grant is checked again", async ({
  onTestFinished,
}) => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const { card, request } = await mountLoginCard({ grant: partialGrant });
  openRow(card, "docs");
  await waitForFast(() => expectNamedAction(card, "Sign in to docs", "Sign in"));
  const button = actionButton(card, "Sign in to docs");
  const recheck = deferred<unknown>();
  request.mockReturnValueOnce(recheck.promise);
  await vi.advanceTimersByTimeAsync(15_000);
  await waitForFast(() => expect(button.disabled).toBe(true));
  expect(button.isConnected).toBe(true);
  button.click();
  recheck.resolve({ servers: [{ serverName: "docs", state: "authorized" }] });
  await waitForFast(() => expect(card.querySelector('[aria-label="Sign in to docs"]')).toBeNull());
  expect(card.textContent).toContain("Signed in");
  expect(request.mock.calls.map(([method]) => method)).toEqual([
    "mcp.authStatus",
    "mcp.authStatus",
  ]);
});
it("offers sign-in on the open card after a saved grant is cleared elsewhere", async ({
  onTestFinished,
}) => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const client = new GatewayBrowserClient({ url: "ws://gateway-a.example.test" });
  const request = vi.spyOn(client, "request").mockResolvedValue({
    servers: [{ serverName: "docs", state: "authorized" }],
  });
  const { card } = await mountCard({
    client,
    methods: ["mcp.authLogin", "mcp.authStatus"],
    servers: { docs: oauthServer },
  });
  openRow(card, "docs");
  await waitForFast(() => expect(card.textContent).toContain("Signed in"));
  request.mockResolvedValue({ servers: [{ serverName: "docs", state: "unauthenticated" }] });
  await vi.advanceTimersByTimeAsync(15_000);
  await waitForFast(() => expectNamedAction(card, "Sign in to docs", "Sign in"));
  expect(card.textContent).not.toContain("Signed in");
  request.mockClear();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(request).not.toHaveBeenCalled();
});
it("shows a failed grant read and the saved sign-in on retry", async () => {
  const client = new GatewayBrowserClient({ url: "ws://gateway-a.example.test" });
  vi.spyOn(client, "request")
    .mockRejectedValueOnce(new Error("unknown method: mcp.authStatus"))
    .mockResolvedValue({
      servers: [
        { serverName: "calendar", state: "authorized" },
        { serverName: "docs", state: "requires-authorization" },
      ],
    });
  const { card } = await mountCard({
    client,
    methods: ["mcp.authLogin"],
    servers: { calendar: oauthServer, docs: oauthServer },
  });
  openRow(card, "calendar");
  await waitForFast(() => expect(card.textContent).toContain("unknown method: mcp.authStatus"));
  expect(card.querySelector('[aria-label="Sign in to calendar"]')).toBeNull();
  actionButton(card, "Retry").click();
  await waitForFast(() => {
    expect(card.querySelector('[data-mcp-name="calendar"]')?.textContent).toContain("Signed in");
    expect(card.querySelector('[aria-label="Sign in to calendar"]')).toBeNull();
    expect(card.textContent).not.toContain("once you have signed in");
  });
  openRow(card, "docs");
  expectNamedAction(card, "Sign in to docs", "Sign in");
});
const unavailableLoginCases: [NonNullable<Parameters<typeof mountLoginCard>[0]>, string][] = [
  [{ methods: [] }, loginCommand],
  [{ admin: false }, loginCommand],
  [{ server: { ...oauthServer, enabled: false } }, loginCommand],
  [
    { server: { ...oauthServer, oauth: { identity: "per-requester" } } },
    "Each person signs in to this MCP server in Chat.",
  ],
  [
    { server: { ...oauthServer, oauth: { authProfileId: "linked-account" } } },
    "Sign in through the linked account in Models.",
  ],
];
it.each([
  ...unavailableLoginCases,
  ...unavailableLoginCases.map(([options, alternative]): (typeof unavailableLoginCases)[number] => [
    { ...options, grant: partialGrant },
    alternative,
  ]),
])("withholds native login for %j and shows %s", async (options, alternative) => {
  const { card, request, open, harness } = await mountLoginCard(options);
  openRow(card, "docs");
  await flushPromises();
  expect(card.querySelector('[aria-label="Sign in to docs"]')).toBeNull();
  expect(card.textContent).toContain(alternative);
  if (options.admin === false) {
    const controls = [
      ...card.querySelectorAll<HTMLButtonElement>(
        "button:not(.mcp-server-row__summary, .chat-copy-btn, .settings-section__help-button)",
      ),
    ];
    expect(controls.length).toBeGreaterThan(0);
    expect(controls.every((button) => button.disabled)).toBe(true);
    expect(
      controls.every(
        (button) =>
          button.title === "Only admins can change MCP servers. Ask an admin to make the change.",
      ),
    ).toBe(true);
    expect(enabledSwitch(card, "docs").disabled).toBe(true);
    enabledSwitch(card, "docs").click();
    expect(harness.patch).not.toHaveBeenCalled();
  }
  expect(card.querySelector("openclaw-modal-dialog")).toBeNull();
  expect(request.mock.calls.map(([method]) => method)).toEqual(["mcp.authStatus"]);
  expect(open).not.toHaveBeenCalled();
});
it.each(["target replacement", "agent selection", "disconnect", "capability drop"] as const)(
  "cancels on the initiating client and hides late success after %s",
  async (change) => {
    const { card, context, connection, request } = await mountLoginCard();
    const lateNext = deferred<WizardNextResult>();
    const nextRequested = deferred();
    request
      .mockResolvedValueOnce({ done: false, status: "running" })
      .mockImplementationOnce(() => {
        nextRequested.resolve();
        return lateNext.promise;
      })
      .mockImplementation(async (method) =>
        method === "mcp.authStatus" ? { servers: [] } : { status: "cancelled" },
      );
    const replacement = new GatewayBrowserClient({ url: "ws://gateway-b.example.test" });
    const replacementRequest = vi.spyOn(replacement, "request").mockResolvedValue({ servers: [] });
    openRow(card, "docs");
    await waitForFast(() => expectNamedAction(card, "Sign in to docs", "Sign in"));
    actionButton(card, "Sign in").click();
    await nextRequested.promise;
    const snapshot = connection.gateway.snapshot;
    const hello = expectDefined(snapshot.hello, "connected Gateway hello");
    if (change === "agent selection") {
      context.agentSelection.set("another-agent");
    } else if (change === "disconnect") {
      connection.publish({ ...snapshot, phase: "reconnecting", client: null, hello: null });
    } else {
      connection.publish({
        ...snapshot,
        client: change === "target replacement" ? replacement : snapshot.client,
        hello: {
          ...hello,
          features: {
            methods: change === "capability drop" ? [] : ["mcp.authLogin", "mcp.authStatus"],
          },
        },
      });
    }
    await waitForFast(() =>
      expect(request).toHaveBeenCalledWith(
        "wizard.cancel",
        { sessionId: loginSessionId, closeInput: true },
        expect.any(Object),
      ),
    );
    lateNext.resolve({ done: true, status: "done" });
    await lateNext.promise;
    flush();
    expect(card.querySelector("openclaw-modal-dialog")).toBeNull();
    expect(card.textContent).not.toContain("Signed in");
    expect(replacementRequest.mock.calls.map(([method]) => method)).toEqual(
      change === "target replacement" ? ["mcp.authStatus"] : [],
    );
  },
);
it("shows the missing target fallback only when the row has no URL or command to display", async () => {
  const { card, harness } = await mountCard({
    servers: {
      draft: { transport: "streamable-http" },
      http: { url: "https://spruce.example.invalid/catalog" },
      local: { command: "birch-fixture-tool", args: ["sample-leaf-label"] },
      private: { url: "__OPENCLAW_REDACTED__", transport: "streamable-http" },
    },
  });
  const target = (name: string) =>
    card.querySelector(`[data-mcp-name="${name}"] .mcp-server-row__target`)?.textContent?.trim();
  expect(target("draft")).toBe("No URL or command");
  expect(target("http")).toBe("https://spruce.example.invalid/catalog");
  expect(target("local")).toBe("birch-fixture-tool");
  expect(target("private")).toBe("__OPENCLAW_REDACTED__");
  openRow(card, "draft");
  expect(target("draft")).toBe("No URL or command");
  expect(harness.patch).not.toHaveBeenCalled();
});
it.each([
  [
    "docs",
    {
      url: "https://m.test/?keep=y&token=secret",
      auth: "oauth",
      toolFilter: {},
      sslVerify: false,
    },
    ["https://m.test/?keep=y&token=***", "Tool filter · TLS verification off"],
    ["secret"],
  ],
  [
    "local",
    {
      command: "node",
      args: ["server.js", "secret"],
      enabled: false,
      supportsParallelToolCalls: true,
      clientCert: "client.pem",
    },
    ["node", "Parallel · mTLS"],
    ["server.js", "secret"],
  ],
  [
    "mixed",
    { command: "node", url: "https://m.test/?token=secret", transport: httpTransport },
    ["node"],
    ["m.test", "secret"],
  ],
  ["docs; echo unsafe", docsServer, ["openclaw mcp probe 'docs; echo unsafe'"], []],
] satisfies [string, Record<string, unknown>, string[], string[]][])(
  "renders %s without exposing credentials or unsafe shell commands",
  async (name, server, visible, hidden) => {
    const { card } = await mountCard({ servers: { [name]: server } });
    openRow(card, name);
    const row = expectDefined(card.querySelector(`[data-mcp-name="${name}"]`), name);
    for (const text of visible) {
      expect(row.textContent).toContain(text);
    }
    for (const text of hidden) {
      expect(row.textContent).not.toContain(text);
    }
  },
);
it.each([
  [httpTransport, httpSseUrl, { url: httpSseUrl, transport: httpTransport }],
  ["sse", eventsUrl, { url: eventsUrl, transport: "sse" }],
  ["stdio", 'npx mcp "/My Files"', { command: "npx", args: ["mcp", "/My Files"] }],
  ["stdio", '"\\\\host\\share\\mcp" -s', { command: "\\\\host\\share\\mcp", args: ["-s"] }],
  ["stdio", 'mcp "C:\\My Files\\\\"', { command: "mcp", args: ["C:\\My Files\\"] }],
] as const)("adds a %s server from %s", async (transport, target, expected) => {
  const { card, harness } = await mountCard();
  expect(card.querySelector(".settings-empty")?.textContent).toContain("No MCP servers yet.");
  const setupLink = card.querySelector<HTMLAnchorElement>(".settings-empty a");
  expect(setupLink).toMatchObject({
    href: "https://docs.openclaw.ai/tools/mcp",
    target: "_blank",
    rel: "noopener noreferrer",
  });
  await submitAddForm(card, "context7", target, transport);
  await waitMessage(card, "Added MCP server context7.");
  expect(harness.patch.mock.calls[0]?.[0].raw).toEqual(configWith({ context7: expected }));
  expect(harness.patch.mock.calls[0]?.[0]).not.toHaveProperty("replacePaths");
  expect(card.querySelector(".mcp-server-form")).toBeNull();
});
const invalidTargetMessage =
  "For Streamable HTTP or SSE, enter an HTTP or HTTPS URL. For Stdio, enter a command line with matching quotes if needed.";
it.each([
  [
    "bad name!",
    httpTransport,
    docsServer.url,
    "Start the name with A–Z, a–z, or 0–9. After that, you can also use dots, dashes, and underscores.",
  ],
  ["new", "stdio", docsServer.url, invalidTargetMessage],
  ["new", httpTransport, "npx mcp", invalidTargetMessage],
  ["new", "stdio", 'npx mcp "unfinished', invalidTargetMessage],
  [
    "docs",
    httpTransport,
    httpSseUrl,
    "An MCP server named “docs” already exists. Choose an unused name.",
  ],
] as const)("rejects %s / %s / %s before patching", async (name, transport, target, error) => {
  const { card, harness } = await mountCard({ servers: { docs: docsServer } });
  await submitAddForm(card, name, target, transport);
  await waitForFast(() => expect(message(card, "alert")).toContain(error));
  expect(harness.patch).not.toHaveBeenCalled();
});
it("keeps the parent server closed when the manually opened server disappears", async () => {
  const request = vi
    .fn()
    .mockResolvedValue(configSnapshot(configWith({ docs: localServer }), "next"));
  request.mockResolvedValueOnce(
    configSnapshot(configWith({ docs: localServer, "docs.v2": localServer }), "first"),
  );
  const { runtimeConfig } = createConfigCapabilityHarness(request);
  try {
    await runtimeConfig.ensureLoaded();
    const { card } = await mountCard({ runtimeConfig });
    openRow(card, "docs.v2");
    expect(card.querySelector(".mcp-server-row--open")?.getAttribute("data-mcp-name")).toBe(
      "docs.v2",
    );
    await runtimeConfig.refresh();
    flush();
    expect(
      card
        .querySelector('[data-mcp-name="docs"] .mcp-server-row__summary')
        ?.getAttribute("aria-expanded"),
    ).toBe("false");
  } finally {
    runtimeConfig.dispose();
  }
});
it("retries removal confirmation and removes arrays after queued writes settle", async () => {
  const retained = { command: "node", args: ["retained.mjs"], opaque: null };
  const updated = {
    command: "node",
    args: ["updated.mjs"],
    toolFilter: { include: ["search"], exclude: ["admin_*"] },
  };
  const configs = [
    configWith({ docs: { ...localServer, args: ["initial.mjs"] }, retained }),
    configWith({ docs: updated, retained }),
    configWith({ retained }),
  ];
  let revision = 0;
  const gate = deferred();
  const patches: unknown[] = [];
  const request = vi.fn(async (method: string, params?: unknown) => {
    if (method === "config.get") {
      return configSnapshot(expectDefined(configs[revision], "config"), `hash-${revision}`);
    }
    if (method !== "config.patch") {
      throw new Error(`Unexpected request ${method}`);
    }
    patches.push(params);
    if (revision === 0) {
      await gate.promise;
    }
    revision += 1;
    return { ok: true, config: configs[revision], hash: `hash-${revision}` };
  });
  const { runtimeConfig } = createConfigCapabilityHarness(
    request as GatewayBrowserClient["request"],
  );
  try {
    await runtimeConfig.ensureLoaded();
    const { card } = await mountCard({ runtimeConfig });
    openRow(card, "docs");
    vi.mocked(showConfirmDialog).mockRejectedValueOnce(new Error("Confirmation failed"));
    actionButton(card, "Remove docs").click();
    await waitMessage(card, "Confirmation failed", "alert");
    vi.mocked(showConfirmDialog).mockResolvedValueOnce(false);
    actionButton(card, "Remove docs").click();
    await waitForFast(() => expect(card.querySelector('[role="alert"]')).toBeNull());
    expect(patches).toEqual([]);
    expect(card.querySelector('[data-mcp-name="docs"]')).not.toBeNull();
    expect(showConfirmDialog).toHaveBeenCalledWith({
      title: "Remove docs?",
      message: expect.stringContaining("saved command"),
      confirmLabel: "Remove",
      danger: true,
    });
    const priorWrite = runtimeConfig.patch({
      raw: configWith({ docs: updated }),
      note: "update server",
      replacePaths: ["mcp.servers.docs.args"],
    });
    const confirmation = deferred<boolean>();
    vi.mocked(showConfirmDialog).mockReturnValueOnce(confirmation.promise);
    actionButton(card, "Remove docs").click();
    await waitForFast(() => expect(patches).toHaveLength(1));
    confirmation.resolve(true);
    await confirmation.promise;
    gate.resolve();
    await expect(priorWrite).resolves.toBe(true);
    await waitMessage(card, "Removed MCP server docs.");
    expect(patches).toHaveLength(2);
    const removal = expectDefined(patches[1], "removal patch");
    expect(removal).toMatchObject({
      baseHash: "hash-1",
      raw: JSON.stringify({ mcp: { servers: { docs: null } } }),
      replacePaths: [
        "mcp.servers.docs.args",
        "mcp.servers.docs.toolFilter.include",
        "mcp.servers.docs.toolFilter.exclude",
      ],
    });
    expect(runtimeConfig.state.configSnapshot?.sourceConfig).toEqual(configWith({ retained }));
  } finally {
    gate.resolve();
    runtimeConfig.dispose();
  }
});
const mcpTool = (server: string, name: string, description = "") => ({
  id: `${server}__${name}`,
  label: name,
  description,
  rawDescription: description,
  source: "mcp",
  mcpServer: server,
  mcpToolName: name,
});
async function mountStatusCard(result: unknown, servers: Record<string, unknown>) {
  const client = new GatewayBrowserClient({ url: "ws://gateway-a.example.test" });
  const request = vi.spyOn(client, "request");
  request.mockImplementation(async (method) => {
    if (method === "mcp.authStatus") {
      return { servers: [] };
    }
    if (result instanceof Error) {
      throw result;
    }
    return result;
  });
  const mounted = await mountCard({
    client,
    methods: ["tools.effective", "mcp.authLogin", "mcp.authStatus"],
    servers,
  });
  await waitForFast(() =>
    expect(request).toHaveBeenCalledWith("tools.effective", { sessionKey: "main" }),
  );
  await flushPromises();
  return { ...mounted, request };
}
const flushPromises = async () => {
  await Promise.resolve();
  await Promise.resolve();
  flush();
};
const rowStatus = (card: HTMLElement, name: string) =>
  card.querySelector(`[data-mcp-name="${name}"] .mcp-server-row__status`)?.textContent?.trim();
it("clears session tools on selection changes and ignores an earlier session's response", async () => {
  const result = (name: string) => ({
    agentId: "main",
    profile: "full",
    groups: [{ id: "mcp", label: "MCP", source: "mcp", tools: [mcpTool("docs", name)] }],
  });
  const { card, context, connection, request } = await mountStatusCard(result("initial"), {
    docs: docsServer,
  });
  openRow(card, "docs");
  expect(card.querySelector(".mcp-server-tools")?.textContent).toContain("initial");

  const pending = deferred<unknown>();
  request.mockReturnValueOnce(pending.promise);
  connection.publish({ ...context.gateway.snapshot, sessionKey: "second" });
  flush();
  expect(card.querySelector(".mcp-server-tools")).toBeNull();
  expect(rowStatus(card, "docs")).toBe("");
  expect(request).toHaveBeenLastCalledWith("tools.effective", { sessionKey: "second" });

  request.mockResolvedValueOnce(result("current"));
  connection.publish({ ...context.gateway.snapshot, sessionKey: "third" });
  await waitForFast(() =>
    expect(card.querySelector(".mcp-server-tools")?.textContent).toContain("current"),
  );
  pending.resolve(result("stale"));
  await flushPromises();
  expect(card.querySelector(".mcp-server-tools code")?.textContent).toBe("current");
  expect(request.mock.calls.map(([method]) => method).toSorted()).toEqual([
    "mcp.authStatus",
    "tools.effective",
    "tools.effective",
    "tools.effective",
  ]);
});

it("labels a matching session diagnostic without marking other or disabled servers", async () => {
  const detail = "The cached catalog could not list notes for this session.";
  const { card } = await mountStatusCard(
    {
      agentId: "main",
      profile: "full",
      groups: [],
      notices: ["docs", "off"].map((serverName) => ({
        id: `mcp-server-diagnostic:${serverName}`,
        severity: "warning",
        message: `MCP server "${serverName}": ${detail}`,
        servers: [serverName],
      })),
    },
    { docs: docsServer, other: docsServer, off: { ...docsServer, enabled: false } },
  );
  await waitForFast(() => expect(rowStatus(card, "docs")).toBe("Issue reported"));
  expect(rowStatus(card, "other")).toBe("No tools in this session");
  expect(rowStatus(card, "off")).toBe("");
  openRow(card, "docs");
  expect(card.querySelector(".mcp-server-row__note")?.textContent?.trim()).toBe(detail);
});

it("does not call an unused server failing before a session has connected it", async () => {
  const { card, request } = await mountStatusCard(
    {
      agentId: "main",
      profile: "full",
      groups: [],
      notices: [
        {
          id: "mcp-not-yet-connected",
          severity: "info",
          message: "not connected",
          servers: ["docs"],
        },
      ],
    },
    { docs: docsServer, login: oauthServer },
  );
  await waitForFast(() => expect(rowStatus(card, "docs")).toBe("Not connected yet"));
  expect(rowStatus(card, "login")).toBe("No tools in this session");
  expect(card.querySelector(".settings-status--danger")).toBeNull();
  expect(card.querySelector(".settings-section__desc")).toBeNull();
  expect(card.querySelector(".settings-section__help-button")).not.toBeNull();
  expect(card.querySelector(".settings-section__help-panel")?.textContent).toContain(
    "connections rebuild on next use",
  );
  expect(request.mock.calls.filter(([method]) => method === "tools.effective")).toHaveLength(1);
});
it("states nothing about a server saved differently since the session's tools were read", () => {
  const read = {
    result: {
      agentId: "main",
      profile: "full",
      groups: [{ id: "mcp", label: "MCP", source: "mcp", tools: [mcpTool("docs", "search_docs")] }],
    },
    servers: { docs: docsServer },
  } as unknown as McpToolsRead;
  expect(resolveReadMcpServerRuntime(read, "docs", { ...docsServer }).kind).toBe("connected");
  expect(resolveReadMcpServerRuntime(read, "docs", { url: "https://other.test" }).kind).toBe(
    "unknown",
  );
  expect(resolveReadMcpServerRuntime(read, "added", docsServer).kind).toBe("unknown");
});
it("states nothing when the session's tools cannot be read", async () => {
  const { card } = await mountStatusCard(new Error('unknown session key "main"'), {
    docs: docsServer,
  });
  expect(rowStatus(card, "docs")).toBe("");
  expect(card.querySelector('[role="alert"]')).toBeNull();
});

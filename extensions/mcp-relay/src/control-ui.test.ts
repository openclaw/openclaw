/* @vitest-environment jsdom */

import type * as UI from "openclaw/plugin-sdk/control-ui";
import { expect, it, onTestFinished, vi } from "vitest";
import plugin from "./control-ui.js";

vi.mock(import("./i18n/locales/translated.json"), async (importOriginal) => {
  const catalog = await importOriginal();
  return {
    ...catalog,
    default: {
      ...catalog.default,
      "es-x-fixture": { mcpRelay: { connectedApps: { title: "Apps conectadas" } } },
    },
  };
});

const caller = {
  principal: { kind: "person", profileId: "person-alex" },
  principalLabel: "Alex",
  ceiling: ["operator.read", "operator.write"],
  canAdmin: false,
  canPair: true,
};
const grants = { grants: [], caller, relayUrl: "https://relay.example" };
const grant = {
  grantId: "grant-owned",
  clientName: "Personal app",
  principal: caller.principal,
  ceiling: ["operator.read"],
  createdAt: 1_800_000_000_000,
};
const ownedGrants = { ...grants, grants: [grant] };
const pairing = { code: "PAIR-CODE", expiresAt: 0, mcpUrl: "https://relay.test/mcp" };
const consent = { kind: "oauth", redirectHost: "app.test", expiresAt: 0, caller };
const body = () => document.body.textContent!;
const shows = (text: string) => vi.waitFor(() => expect(body()).toContain(text));
const button = (label: string) =>
  [...document.querySelectorAll("button")].find((node) => node.textContent === label);
const click = (label: string) => button(label)!.click();

function fixture(responses: unknown[], props: Record<string, string> = {}) {
  const subscribers = new Set<() => void>();
  const request = vi.fn(async (_method: string, _params?: Record<string, unknown>) =>
    responses.shift(),
  );
  const registerPage = vi.fn<(page: UI.ControlUiPage) => () => void>(() => () => {});
  const controller = new AbortController();
  const host = {
    locale: "en",
    signal: controller.signal,
    connection: { connected: true, canRead: true, canWrite: true, canAdmin: false },
    redact: (text: string) => text,
    request,
    subscribe: (listener: () => void) => {
      subscribers.add(listener);
      return () => subscribers.delete(listener);
    },
    ui: { registerPage },
    components: {
      mountDialog: (container: HTMLElement, { content }: UI.ControlUiDialogProps) => {
        container.append(content);
        return { dispose: () => content.remove(), update: () => {} };
      },
    },
  } as unknown as UI.ControlUiHost;
  void plugin.activate(host);
  const [page] = registerPage.mock.calls[0]!;
  const context: UI.ControlUiViewContext = {
    host,
    props,
    signal: controller.signal,
    presented: true,
    mountDefault: () => () => {},
  };
  const view = page.mount(document.body, context);
  onTestFinished(() => {
    controller.abort();
    view?.dispose?.();
    document.body.replaceChildren();
  });
  return {
    request,
    connection: host.connection,
    dispose: () => view?.dispose?.(),
    locale: (locale: string) => {
      Object.assign(host, { locale });
      subscribers.forEach((listener) => listener());
    },
    publish: () => subscribers.forEach((listener) => listener()),
    navigate: (requestId: string) => view?.update?.({ ...context, props: { request: requestId } }),
  };
}

it("renders the host locale without reloading grants and keeps untranslated English copy", async () => {
  const { locale, request } = fixture([ownedGrants]);
  await shows("Personal app");
  locale("es-x-fixture");
  await vi.dynamicImportSettled();
  await shows("Apps conectadas");
  expect(button("Revoke")).toBeDefined();
  expect(request).toHaveBeenCalledExactlyOnceWith("mcp-relay.grants", {});
});

it("retains focused grant controls on unrelated host updates and applies permission changes", async () => {
  const { connection, publish, request } = fixture([ownedGrants]);
  await shows("Personal app");
  const revoke = button("Revoke")!;
  revoke.focus();
  publish();
  expect(document.activeElement).toBe(revoke);
  expect(request).toHaveBeenCalledTimes(1);

  connection.canWrite = false;
  publish();
  expect(button("Revoke")).toBeUndefined();
  expect(body()).toContain("Personal app");

  connection.connected = false;
  publish();
  expect(body()).toContain("Connect to the Gateway to manage connected apps.");
  connection.connected = true;
  connection.canRead = false;
  publish();
  expect(body()).toContain("You need read access to view connected apps.");
});

it.each([true, false])(
  "matches empty-state guidance to pairing permission: %s",
  async (canPair) => {
    const { request } = fixture([{ ...grants, caller: { ...caller, canPair } }]);
    await shows("No connected apps yet");
    expect(Boolean(button("Pair with code"))).toBe(canPair);
    expect(body()).toContain(
      canPair
        ? "Sign in with your Gateway from an app, or pair with a single-use code."
        : "You don’t have access to connect apps. Ask your Gateway admin about access.",
    );
    expect(request).toHaveBeenCalledExactlyOnceWith("mcp-relay.grants", {});
  },
);

it.each([true, false])("renders the approval hint for pairing eligibility: %s", async (canPair) => {
  const consentCaller = {
    ...caller,
    ceiling: canPair ? caller.ceiling : ["operator.read"],
    canPair,
  };
  const { request } = fixture(
    [
      { ...grants, caller: consentCaller },
      { ...consent, clientName: "Personal app", caller: consentCaller },
    ],
    { request: "one" },
  );
  await shows("Connect Personal app?");

  expect(button("Allow")?.disabled).toBe(!canPair);
  const panel = document.querySelector(".mcp-connected-apps__consent")!;
  const approvalHint = "You don’t have access to approve this connection request.";
  expect(
    panel.querySelector(".mcp-connected-apps__actions")?.nextElementSibling?.textContent ?? null,
  ).toBe(canPair ? null : approvalHint);
  expect(request.mock.calls).toEqual([
    ["mcp-relay.grants", {}],
    ["mcp-relay.authorize.describe", { requestId: "one" }],
  ]);
});

it("keeps pairing actions together while respecting the caller's ceiling", async () => {
  const pending = Promise.withResolvers<unknown>();
  const { request } = fixture([grants, pending.promise, pairing]);
  await shows("Pair with code");
  click("Pair with code");
  expect(body()).not.toContain("Full role access");
  const dialog = document.querySelector(".mcp-connected-apps__dialog")!;
  const actions = () => dialog.querySelector("openclaw-modal-actions")!;
  const labels = () => [...actions().querySelectorAll("button")].map((node) => node.textContent);
  expect(actions()).not.toBeNull();
  expect(labels()).toEqual(["Cancel", "Create pairing code"]);
  expect(dialog.lastElementChild).toBe(actions());
  click("Create pairing code");
  expect(labels()).toEqual(["Cancel", "Creating code"]);
  expect(dialog.querySelectorAll("button:enabled, input:enabled")).toHaveLength(0);
  pending.reject(new Error("Pairing failed. Try again."));
  await shows("Couldn’t get a pairing code. Select Create pairing code to try again.");
  expect(dialog.querySelector('[role="alert"]')?.nextElementSibling).toBe(actions());
  expect(dialog.lastElementChild).toBe(actions());
  expect(labels()).toEqual(["Cancel", "Create pairing code"]);
  click("Create pairing code");
  await shows("PAIR-CODE");
  expect(labels()).toEqual(["Done"]);
  expect(dialog.lastElementChild).toBe(actions());
  expect(request).toHaveBeenLastCalledWith("mcp-relay.pair", {
    ceiling: ["operator.read", "operator.write"],
  });
  expect(body()).toContain("https://relay.test/mcp");
});

it("empties retained view roots and ignores detached controls and pending replies after disposal", async () => {
  const pending = Promise.withResolvers<unknown>();
  const { request, dispose, publish } = fixture([ownedGrants, pending.promise]);
  await shows("Personal app");
  const page = document.querySelector(".mcp-connected-apps")!;
  const overlay = page.nextElementSibling!;
  const pair = button("Pair with code")!;
  const revoke = button("Revoke")!;
  pair.click();
  const dialog = overlay.firstElementChild!;
  click("Create pairing code");
  expect(request).toHaveBeenCalledTimes(2);
  const pairingReply = request.mock.results[1]?.value;

  dispose();
  expect([page.childNodes.length, overlay.childNodes.length]).toEqual([0, 0]);
  expect(document.body.contains(page)).toBe(false);
  pair.click();
  revoke.click();
  publish();
  expect([page.childNodes.length, overlay.childNodes.length]).toEqual([0, 0]);

  pending.resolve(pairing);
  await pairingReply;
  expect(dialog.textContent).not.toContain("PAIR-CODE");
  expect(overlay.childNodes).toHaveLength(0);
  expect(request).toHaveBeenCalledTimes(2);
});

it.each([undefined, ownedGrants])(
  "keeps Refresh available for keyboard retry without stealing focus (%#)",
  async (snapshot) => {
    const initial = Promise.withResolvers<unknown>();
    const retry = Promise.withResolvers<unknown>();
    const { request } = fixture([initial.promise, retry.promise, grants]);
    if (snapshot) {
      initial.resolve(snapshot);
      await shows("Personal app");
    } else {
      initial.reject(new Error("Unavailable"));
      await shows("Couldn’t load connected apps");
    }
    const refresh = button("Refresh")!;
    refresh.focus();
    refresh.click();
    expect(document.activeElement).toBe(refresh);
    expect(refresh.getAttribute("aria-disabled")).toBe("true");
    refresh.click();
    expect(request).toHaveBeenCalledTimes(2);
    retry.reject(new Error("Unavailable"));
    await shows("Couldn’t load connected apps");
    expect(document.activeElement).toBe(button("Refresh"));
    click("Refresh");
    const outside = document.createElement("button");
    document.body.append(outside);
    outside.focus();
    await shows("No connected apps yet");
    expect(document.activeElement).toBe(outside);
  },
);

it("retains rows while refreshing and renders the authoritative reply on settlement", async () => {
  const pending = Promise.withResolvers<unknown>();
  const { request } = fixture([ownedGrants, pending.promise, grants]);
  await shows("Personal app");
  const row = document.querySelector(".mcp-connected-apps__grant");
  click("Refresh");
  expect(document.querySelector(".mcp-connected-apps__grant")).toBe(row);
  expect(document.querySelector('[role="status"]')?.textContent).toBe("Loading connected apps");
  expect(document.querySelectorAll("button:enabled, input:enabled")).toHaveLength(0);
  click("Revoke");
  expect(request).toHaveBeenCalledTimes(2);
  pending.reject(new Error("socket closed"));
  await shows("Couldn’t load connected apps. Select Refresh to update the list.");
  expect(body()).not.toContain("socket closed");
  click("Refresh");
  expect(document.querySelector('[role="alert"]')).toBeNull();
  await shows("No connected apps yet");
  expect(document.querySelector(".mcp-connected-apps__grant")).toBeNull();
  expect(button("Refresh")?.disabled).toBe(false);
});

it("escapes app labels and rejects foreign relay continuations", async () => {
  const clientName = '<img src=x onerror="alert(1)">';
  const { request } = fixture(
    [
      grants,
      { ...consent, clientName },
      { continueUrl: "https://foreign.example/oauth/continue?request=one" },
    ],
    { request: "one", relay: "https://foreign.example" },
  );
  await vi.waitFor(() => expect(button("Allow")?.disabled).toBe(false));
  expect(document.querySelector("img")).toBeNull();
  expect(body()).toContain(clientName);
  expect(body()).toContain("app.test");
  expect(body()).toContain(
    "View sessions, read chat history, and send messages within your access.",
  );
  click("Allow");
  await shows("OpenClaw accepted your choice but couldn’t return you to");
  expect(body()).not.toContain("https://foreign.example");
  expect(request).toHaveBeenLastCalledWith("mcp-relay.authorize.approve", {
    requestId: "one",
    ceiling: ["operator.read", "operator.write"],
  });
});

it.each([
  {
    choice: "Allow",
    method: "mcp-relay.authorize.approve",
    params: { requestId: "one", ceiling: caller.ceiling },
    copy: "OpenClaw couldn’t confirm that it approved Paper Notebook’s connection request.",
  },
  {
    choice: "Deny",
    method: "mcp-relay.authorize.deny",
    params: { requestId: "one" },
    copy: "OpenClaw couldn’t confirm that it denied Paper Notebook’s connection request.",
  },
])(
  "names an unconfirmed $choice without claiming a decision",
  async ({ choice, method, params, copy }) => {
    const { request } = fixture([grants, { ...consent, clientName: "Paper Notebook" }], {
      request: "one",
    });
    await shows("Connect Paper Notebook?");
    request.mockRejectedValueOnce(new Error("Synthetic unconfirmed decision"));
    click(choice);
    await vi.waitFor(() =>
      expect(document.querySelector('[role="alert"]')?.textContent).toBe(copy),
    );
    expect(request).toHaveBeenCalledTimes(3);
    expect(request).toHaveBeenLastCalledWith(method, params);
  },
);

it("ignores stale consent responses after navigation", async () => {
  const previous = Promise.withResolvers<unknown>();
  const { request, navigate } = fixture(
    [grants, previous.promise, grants, { ...consent, clientName: "Current app" }],
    { request: "old" },
  );
  await vi.waitFor(() =>
    expect(request).toHaveBeenCalledWith("mcp-relay.authorize.describe", { requestId: "old" }),
  );
  navigate("new");
  await shows("Connect Current app?");
  previous.resolve({ ...consent, clientName: "Old app" });
  await previous.promise;
  expect(body()).toContain("Connect Current app?");
  expect(body()).not.toContain("Old app");
});

it("revokes another person's grant as admin and shows the authoritative result", async () => {
  const otherGrant = {
    ...grant,
    grantId: "grant-other",
    clientName: "Team app",
    principal: { kind: "person", profileId: "person-other" },
    principalLabel: "Jordan Example",
  };
  const snapshot = { ...grants, grants: [otherGrant], caller: { ...caller, canAdmin: true } };
  const { request } = fixture([snapshot, { revoked: true }, { ...snapshot, grants: [] }]);
  await shows("Jordan Example");
  click("Revoke");
  await shows("Its MCP and embedded UI access has ended.");
  expect(request).toHaveBeenCalledWith("mcp-relay.revoke", { grantId: "grant-other" });
  expect(document.querySelector(".mcp-connected-apps__grant")).toBeNull();
  expect(document.querySelector('[role="status"]')?.textContent).toContain("Team app revoked.");
});

it("rereads the list without repeating an unconfirmed revocation", async () => {
  const { request } = fixture([ownedGrants, grants]);
  await shows("Personal app");
  request.mockRejectedValueOnce(new Error("Synthetic unconfirmed revocation"));
  click("Revoke");
  await vi.waitFor(() =>
    expect(document.querySelector('[role="alert"]')?.textContent).toBe(
      "OpenClaw couldn’t confirm it removed this connection for Personal app. Select Refresh to check the list.",
    ),
  );
  expect(button("Revoke")).toBeDefined();
  expect(document.querySelector('[role="status"]')?.textContent).toBe("");
  click("Refresh");
  await shows("No connected apps yet");
  expect(document.querySelector('[role="alert"]')).toBeNull();
  expect(request.mock.calls).toEqual([
    ["mcp-relay.grants", {}],
    ["mcp-relay.revoke", { grantId: grant.grantId }],
    ["mcp-relay.grants", {}],
  ]);
});

it("keeps keyboard retry on the exact rejected revoke without stealing focus", async () => {
  const first = Promise.withResolvers<unknown>();
  const second = Promise.withResolvers<unknown>();
  const { request } = fixture([
    { ...grants, grants: [grant, { ...grant, grantId: "grant-second" }] },
    first.promise,
    second.promise,
  ]);
  await shows("Personal app");
  const revoke = () => document.querySelectorAll<HTMLButtonElement>("article button")[1]!;
  revoke().focus();
  revoke().click();
  first.reject(new Error("Synthetic rejection"));
  await shows("OpenClaw couldn’t confirm it removed this connection for Personal app.");
  expect(document.activeElement).toBe(revoke());

  revoke().click();
  const outside = document.createElement("button");
  document.body.append(outside);
  outside.focus();
  second.reject(new Error("Synthetic rejection"));
  await shows("OpenClaw couldn’t confirm it removed this connection for Personal app.");
  expect(document.activeElement).toBe(outside);
  expect(request.mock.calls.slice(1)).toEqual([
    ["mcp-relay.revoke", { grantId: "grant-second" }],
    ["mcp-relay.revoke", { grantId: "grant-second" }],
  ]);
});

it("preserves a confirmed revocation when only the following refresh fails", async () => {
  const pendingRefresh = Promise.withResolvers<unknown>();
  const { request } = fixture([ownedGrants, { revoked: true }, pendingRefresh.promise, grants]);
  await shows("Personal app");
  click("Revoke");
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(3));
  pendingRefresh.reject(new Error("Relay connection details"));
  await shows("Couldn’t load connected apps. Select Refresh to update the list.");
  expect(document.querySelector('[role="status"]')?.textContent).toContain("Personal app revoked.");
  expect(button("Revoke")).toBeUndefined();
  expect(body()).not.toContain("Relay connection details");
  click("Refresh");
  await shows("No connected apps yet");
  expect(document.querySelector('[role="alert"]')).toBeNull();
  expect(request.mock.calls.map(([method]) => method)).toEqual([
    "mcp-relay.grants",
    "mcp-relay.revoke",
    "mcp-relay.grants",
    "mcp-relay.grants",
  ]);
});

it("asks for a new connection when the Gateway says the request is gone", async () => {
  const response = Promise.withResolvers<unknown>();
  const { request } = fixture([grants, response.promise], { request: "expired" });
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
  response.reject(
    Object.assign(new Error("Internal relay response"), { details: { code: "not_found" } }),
  );
  await shows("This connection request isn’t available. Start a new connection from the app.");
  expect(body()).not.toContain("Internal relay response");
  expect(button("Allow")).toBeUndefined();
});

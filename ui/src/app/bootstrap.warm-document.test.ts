import { gatewayCredentialScope } from "@openclaw/gateway-client/browser";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import * as browserGateway from "../api/gateway.ts";
import type { GatewayBrowserClientOptions } from "../api/gateway.ts";
import * as nodes from "../lib/nodes/index.ts";
import { createStorageMock } from "../test-helpers/storage.ts";
import * as boot from "./boot-composer.ts";
import { clearBootRecords, readBootRecord } from "./boot-record.ts";
import { prepareApplicationStartup } from "./bootstrap-connection.ts";
import { makeBootRecord } from "./bootstrap.test-support.ts";
import { bootstrapApplication, type ApplicationRuntime } from "./bootstrap.ts";
import { captureGatewayClients } from "./gateway-store.test-support.ts";
import { loadSettings, persistSessionToken } from "./settings.ts";

const originalUrl = window.location.href;
const runtimes: ApplicationRuntime[] = [];
let connections: GatewayBrowserClientOptions[];
let key: string;
let bytes: string;
const mainRecord = () =>
  makeBootRecord(gatewayCredentialScope(loadSettings().gatewayUrl), {
    recoveryScope: "main-device",
    profileId: "same-profile",
    groups: [{ name: "Main private group", position: 0 }],
    sectionOrder: ["Main private group"],
  });
const replies = new Map<string, () => unknown>([
  ["agents.list", () => mainRecord().agents],
  ["sessions.list", () => ({ sessions: [] })],
  ["sessions.groups.list", () => ({ groups: [], sectionOrder: [] })],
  ["sessions.groups.defaults", () => ({ defaults: {} })],
]);

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("localStorage", createStorageMock());
  vi.stubGlobal("sessionStorage", createStorageMock());
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("{}", { status: 200 })),
  );
  persistSessionToken(loadSettings().gatewayUrl, "test-token");
  const record = mainRecord();
  key = "openclaw.control.bootRecord.v1:" + record.scope;
  bytes = JSON.stringify(record);
  localStorage.setItem(key, bytes);
  connections = [];
  const NativeClient = browserGateway.GatewayBrowserClient;
  vi.spyOn(NativeClient.prototype, "start").mockImplementation(() => {});
  vi.spyOn(NativeClient.prototype, "request").mockImplementation(
    async (method) => replies.get(method)?.() ?? {},
  );
  captureGatewayClients((_client, options) => connections.push(options));
});
afterEach(async () => {
  runtimes.splice(0).forEach((runtime) => runtime.stop());
  boot.retireBootComposer();
  document.documentElement.removeAttribute("data-openclaw-boot-chat");
  clearBootRecords();
  await vi.dynamicImportSettled();
  window.history.replaceState({}, "", originalUrl);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
function open(path: string) {
  window.history.replaceState({}, "", path);
  const runtime = bootstrapApplication();
  runtimes.push(runtime);
  runtime.context.gateway.connect();
  return { runtime, opts: connections.at(-1)! };
}

type HelloSnapshot = Parameters<NonNullable<GatewayBrowserClientOptions["onHello"]>>[0]["snapshot"];
function admit(
  opts: GatewayBrowserClientOptions,
  recoveryScope: string,
  deviceToken?: string,
  snapshot?: HelloSnapshot,
) {
  opts.onHello?.({
    type: "hello-ok",
    protocol: 1,
    auth: {
      role: "operator",
      scopes: [],
      recoveryScope,
      method: deviceToken ? "bootstrap-token" : "token",
      ...(deviceToken ? { deviceToken } : {}),
    },
    ...(snapshot ? { snapshot } : {}),
  });
}

function reject(opts: GatewayBrowserClientOptions, message: string) {
  opts.onClose?.({
    code: 4008,
    reason: "rejected",
    willRetry: false,
    error: { code: "PAIRING_REQUIRED", message },
  });
}

function queueDraft() {
  document.documentElement.dataset.openclawBootChat = "";
  document.body.innerHTML =
    '<textarea id="openclaw-boot-composer" data-submit-queued>Send later</textarea>';
  boot.adoptBootComposer(true);
  const draft = boot.bootComposerElement();
  expect(draft?.value).toBe("Send later");
  return draft;
}

it.each([{ token: "another-sign-in" }, { gatewayUrl: "wss://other.example.test" }])(
  "discards a cold startup draft only when the connection changes: %o",
  (change) => {
    localStorage.removeItem(key);
    const { gateway } = open("/chat/main").runtime.context;
    const draft = queueDraft();
    gateway.connect();
    expect(boot.bootComposerElement()).toBe(draft);
    gateway.connect(change);
    expect(boot.takeBootComposer()).toBeNull();
  },
);

it("does not transfer queued text when another tab replaces the profile in the same scope", () => {
  window.history.replaceState({}, "", "/chat/main");
  persistSessionToken(loadSettings().gatewayUrl, "");
  const record = { ...mainRecord(), authMethod: "trusted-proxy", credential: "" };
  localStorage.setItem(key, JSON.stringify(record));
  const initial = prepareApplicationStartup();
  initial.prewarmChatSnapshot();
  const draft = queueDraft();
  const user = { id: "other-profile" };
  localStorage.setItem(key, JSON.stringify({ ...record, profileId: user.id }));
  const runtime = bootstrapApplication(initial);
  runtimes.push(runtime);
  runtime.context.gateway.connect();
  const opts = connections.at(-1)!;
  admit(opts, "main-device", undefined, {
    presence: [{ ts: 0, instanceId: opts.instanceId, user }],
  });
  expect(runtime.context.gateway.snapshot.selfUser?.id).toBe(user.id);
  expect(runtime.context.bootDraftAccount).toBe("changed");
  expect(draft?.isConnected).toBe(false);
  expect(boot.takeBootComposer()).toBeNull();
});

it("keeps new text for review without admitting a legacy cache when the profile is unavailable", () => {
  persistSessionToken(loadSettings().gatewayUrl, "");
  vi.spyOn(nodes, "loadCurrentDeviceAuthToken").mockReturnValue({ token: "test-token" });
  const record = {
    ...mainRecord(),
    authMethod: "device-token",
    recoveryScope: undefined,
    proxy: true,
  };
  localStorage.setItem(key, JSON.stringify(record));
  const { runtime, opts } = open("/chat/main");
  const draft = queueDraft();
  admit(opts, "main-device");
  expect(runtime.context.gateway.snapshot.selfUser).toBeNull();
  expect(runtime.warmBoot).toBe(false);
  expect(runtime.context.sessions.state.groupSettings).toEqual([]);
  expect(runtime.context.bootDraftAccount).toBe("unknown");
  expect(boot.bootComposerElement()).toBe(draft);
  expect(draft?.value).toBe("Send later");
});

it.each([
  { scope: "main-device", expected: "unknown" },
  { scope: "", expected: "unknown" },
  { scope: "other-device", expected: "changed" },
])(
  "holds a known draft until the unavailable profile's scope resolves: $expected",
  async ({ scope, expected }) => {
    localStorage.setItem(key, JSON.stringify({ ...mainRecord(), proxy: true }));
    const ready = vi
      .spyOn(browserGateway.GatewayBrowserClient.prototype, "recoveryScopeReady", "get")
      .mockReturnValue(false);
    const currentScope = vi
      .spyOn(browserGateway.GatewayBrowserClient.prototype, "recoveryScope", "get")
      .mockReturnValue("");
    const self = createDeferred<unknown>();
    replies.set("users.self", () => self.promise);
    try {
      const { runtime, opts } = open("/chat/main");
      const draft = queueDraft();
      opts.onHello?.({
        type: "hello-ok",
        protocol: 1,
        auth: { role: "operator", scopes: ["operator.read"], method: "token" },
        snapshot: { authMode: "token", presence: [] },
      });
      const loaded = runtime.context.gateway.loadSelfProfile();
      self.reject(new Error("Profile unavailable"));
      await expect(loaded).rejects.toThrow("Profile unavailable");
      await vi.advanceTimersByTimeAsync(0);
      expect(runtime.context.gateway.snapshot.selfProfileFailed).toBe(true);
      expect(runtime.context.bootDraftAccount).toBe("pending");
      expect(boot.bootComposerElement()).toBe(draft);
      ready.mockReturnValue(true);
      currentScope.mockReturnValue(scope);
      opts.onRecoveryScopeChange?.();
      expect(runtime.context.bootDraftAccount).toBe(expected);
    } finally {
      self.resolve({});
      replies.delete("users.self");
    }
  },
);

it.each(["main-device", "other-device"])("settles a pairing draft for %s", (scope) => {
  const { opts } = open("/chat/main");
  const draft = queueDraft();
  const details = { code: "PAIRING_REQUIRED", requestId: "request", deviceId: "device" };
  const error = { code: "NOT_PAIRED", message: "Pairing", details };
  opts.onClose?.({ code: 1008, reason: "Pairing", willRetry: true, error });
  expect(boot.bootComposerElement()).toBe(draft);
  expect(readBootRecord(mainRecord().scope, () => "test-token")).toBeNull();
  admit(opts, scope);
  expect(boot.takeBootComposer()?.submit).toBe(scope === "main-device" ? true : undefined);
});

it.each(["same-profile", "other-profile"])(
  "starts a fresh approval without carrying an expired send into %s",
  (id) => {
    persistSessionToken(loadSettings().gatewayUrl, "");
    vi.spyOn(nodes, "loadCurrentDeviceAuthToken").mockReturnValue({ token: "test-token" });
    localStorage.setItem(key, JSON.stringify({ ...mainRecord(), authMethod: "device-token" }));
    const { runtime, opts } = open("/chat/main");
    const draft = queueDraft();
    const pair = { requestId: "approval", deviceId: "device" };
    for (const code of ["PAIRING_REQUIRED", "PAIRING_EXPIRED"]) {
      opts.onClose?.({
        code: 1008,
        reason: "Pairing",
        willRetry: code === "PAIRING_REQUIRED",
        error: { code: "NOT_PAIRED", message: "Pairing", details: { ...pair, code } },
      });
    }
    expect(runtime.warmBoot).toBe(false);
    expect(localStorage.getItem(key)).toBeNull();
    expect(boot.bootComposerElement()).toBe(draft);
    expect(draft?.hasAttribute("data-submit-queued")).toBe(false);
    runtime.context.gateway.connect();
    const retry = connections.at(-1)!;
    admit(retry, "renewed-device", undefined, {
      presence: [{ ts: 0, instanceId: retry.instanceId, user: { id } }],
    });
    const recovered = boot.takeBootComposer();
    if (id === "same-profile") {
      expect(recovered).toMatchObject({ text: "Send later", submit: false });
    } else {
      expect(recovered).toBeNull();
    }
  },
);

it("keeps a queued first-paint draft available through offline pairing", () => {
  const { runtime, opts } = open("/chat/main");
  const draft = queueDraft();
  expect(runtime.context.bootDraftAccount).toBe("pending");
  const details = { code: "PAIRING_REQUIRED", requestId: "request", deviceId: "device" };
  opts.onClose?.({
    code: 1008,
    reason: "Pairing",
    willRetry: true,
    error: { code: "NOT_PAIRED", message: "Pairing", details },
  });
  expect(boot.bootComposerElement()).toBe(draft);
  admit(opts, "main-device", undefined, {
    presence: [{ ts: 0, instanceId: opts.instanceId, user: { id: "same-profile" } }],
  });
  expect(runtime.context.bootDraftAccount).toBe("matched");
  expect(boot.takeBootComposer()).toMatchObject({ text: "Send later", submit: true });
});

function checkRetry(legacy: boolean, pairing: boolean, reason: object, result: string) {
  persistSessionToken(loadSettings().gatewayUrl, "");
  const account = legacy
    ? { authMethod: "device-token", recoveryScope: undefined, proxy: true }
    : { authMethod: "trusted-proxy", credential: "" };
  if (legacy) {
    vi.spyOn(nodes, "loadCurrentDeviceAuthToken").mockReturnValue({ token: "test-token" });
  }
  localStorage.setItem(key, JSON.stringify({ ...mainRecord(), ...account }));
  const { runtime, opts } = open("/chat/main");
  const { gateway, sessions } = runtime.context;
  const draft = queueDraft();
  if (legacy) {
    const auth = { role: "operator", scopes: ["operator.read"], recoveryScope: "main-device" };
    opts.onHello?.({ type: "hello-ok", protocol: 1, auth });
    expect(gateway.snapshot.client?.offlineRecoveryPending).toBe(true);
    opts.onClose?.({ code: 1006, reason: "Restart", willRetry: true });
  }

  const close = (code: string, details: object, willRetry = true) => {
    const error = { code, message: "Retry", retryable: willRetry, details };
    connections.at(-1)!.onClose?.({ code: 1013, reason: error.message, willRetry, error });
  };
  close("UNAVAILABLE", reason);
  expect(gateway.snapshot.lastError).toBeNull();
  expect(boot.bootComposerElement()).toBe(draft);
  expect(sessions.state.groupSettings).toEqual([]);
  const approval = { code: "PAIRING_REQUIRED", requestId: "request", deviceId: "device" };
  if (pairing) {
    for (const code of ["NOT_PAIRED", "PAIRING_REQUIRED"]) {
      for (const waitForResolution of [true, false]) {
        close(code, { ...approval, waitForResolution, pauseReconnect: false });
        expect(gateway.snapshot.lastErrorPairing?.waitForResolution).toBe(waitForResolution);
        expect(boot.bootComposerElement()).toBe(draft);
      }
    }
    expect(sessions.state.groupSettings).toEqual([]);
  }

  if (result === "rejected") {
    reject(opts, "Sign-in rejected");
  } else if (result === "stopped") {
    gateway.stop();
  } else if (result === "expired") {
    close("NOT_PAIRED", { code: "PAIRING_EXPIRED" }, false);
  } else if (result === "denied") {
    close("NOT_PAIRED", { ...approval, authReason: "trusted_proxy_user_not_allowed" });
  } else {
    const same = result === "same";
    const user = { id: same ? "same-profile" : "other-profile" };
    const scope = legacy || same ? "main-device" : "other-device";
    const acceptRetry = () => {
      const current = connections.at(-1)!;
      const presence = [{ ts: 0, instanceId: current.instanceId, user }];
      admit(current, scope, undefined, legacy || pairing ? { presence } : undefined);
    };
    acceptRetry();
    if (legacy) {
      expect(gateway.snapshot.accessLost).toBe(true);
      expect(connections.at(-1)).not.toBe(opts);
      expect(gateway.snapshot.client?.offlineRecoveryPending).toBe(true);
      expect(runtime.context.bootDraftAccount).toBe("pending");
      expect(sessions.state.groupSettings).toEqual([]);
      expect(boot.bootComposerElement()).toBe(draft);
      acceptRetry();
    }
    expect(gateway.snapshot.client?.offlineRecoveryPending).toBe(false);
    if (same) {
      expect(boot.takeBootComposer()).toMatchObject({ text: "Send later", submit: true });
      close("PAIRING_REQUIRED", approval);
      expect(gateway.snapshot.phase).toBe("connecting");
    }
  }
  expect(boot.takeBootComposer()).toBeNull();
}

it.each([
  { id: "same-profile", delayed: false },
  { id: "same-profile", delayed: true },
  { id: "other-profile", delayed: true },
  { id: "other-profile", delayed: true, sameScope: true },
])(
  "keeps a pairing draft until the renewed device identifies $id (delayed: $delayed)",
  async ({ id, delayed, sameScope }) => {
    persistSessionToken(loadSettings().gatewayUrl, "");
    vi.spyOn(nodes, "loadCurrentDeviceAuthToken").mockReturnValue({
      token: "test-token",
      confirmOnBoot: true,
    });
    localStorage.setItem(
      key,
      JSON.stringify({ ...mainRecord(), authMethod: "device-token", proxy: true }),
    );
    const self = createDeferred<unknown>();
    if (delayed) {
      replies.set("users.self", () => self.promise);
    }
    try {
      const { runtime, opts } = open("/chat/main");
      const draft = queueDraft();
      const details = { code: "PAIRING_REQUIRED", requestId: "request", deviceId: "device" };
      opts.onClose?.({
        code: 1008,
        reason: "Pairing",
        willRetry: true,
        error: { code: "NOT_PAIRED", message: "Pairing", details },
      });
      expect(boot.bootComposerElement()).toBe(draft);
      opts.onHello?.({
        type: "hello-ok",
        protocol: 1,
        auth: {
          role: "operator",
          scopes: ["operator.read"],
          method: "device-token",
          deviceToken: "renewed-token",
          recoveryScope: sameScope ? "main-device" : "renewed-device",
        },
        snapshot: {
          presence: delayed ? [] : [{ ts: 0, instanceId: opts.instanceId, user: { id } }],
        },
      });
      if (delayed) {
        expect(runtime.context.bootDraftAccount).toBe("pending");
        expect(boot.bootComposerElement()).toBe(draft);
        const loaded = runtime.context.gateway.loadSelfProfile();
        self.resolve({ profile: { id, displayName: id, emails: [], updatedAt: 1 } });
        await loaded;
      }
      if (id === "same-profile") {
        expect(runtime.context.bootDraftAccount).toBe("matched");
        expect(boot.takeBootComposer()).toMatchObject({ text: "Send later", submit: true });
      } else {
        expect(runtime.context.bootDraftAccount).toBe("changed");
        expect(boot.takeBootComposer()).toBeNull();
      }
    } finally {
      self.resolve({});
      replies.delete("users.self");
    }
  },
);

const outcomes = ["same", "changed", "rejected", "stopped", "expired", "denied"] as const;
const retries = [
  ["operator access", { code: "OPERATOR_ACCESS_UNAVAILABLE" }],
  ["restart", { reason: "gateway-restarting" }],
  ["suspension", { reason: "gateway-suspending", phase: "prepared" }],
] as const;
for (const legacy of [false, true]) {
  const stage = legacy ? "after hello" : "at startup";
  for (const pairing of [false, true]) {
    for (const [retry, details] of retries) {
      const title = `keeps a queued draft through ${retry} ${stage} (pairing=${pairing})`;
      it.each(outcomes)(`${title}: %s`, (result) => checkRetry(legacy, pairing, details, result));
    }
  }
}

it.each([false, true])(
  "keeps the device confirmation requirement across an account change (protected: %s)",
  async (protectedDevice) => {
    persistSessionToken(loadSettings().gatewayUrl, "");
    vi.spyOn(nodes, "loadCurrentDeviceAuthToken").mockReturnValue({ token: "test-token" });
    const saved = {
      ...mainRecord(),
      authMethod: "device-token",
      proxy: protectedDevice || undefined,
    };
    localStorage.setItem(key, JSON.stringify(saved));
    const { runtime, opts } = open("/chat/main");
    const auth = { role: "operator", scopes: ["operator.read"], recoveryScope: "other-device" };
    const presence = [{ ts: 0, instanceId: opts.instanceId, user: { id: "other-profile" } }];
    opts.onHello?.({
      type: "hello-ok",
      protocol: 1,
      auth: { ...auth, method: "device-token", deviceToken: "test-token" },
      snapshot: { presence },
    });
    await runtime.context.agents.ensureList();
    await runtime.context.sessions.groupsLoad();
    window.dispatchEvent(new Event("pagehide"));
    const next = readBootRecord(saved.scope, () => "test-token", {});
    expect(next).toMatchObject({ profileId: "other-profile", recoveryScope: "other-device" });
    expect(Boolean(next?.proxy)).toBe(protectedDevice);
  },
);

it.each([false, true])("handles peer boot retirement with Loader transport=%s", (loader) => {
  const root = document.documentElement;
  const attributes = ["data-openclaw-id-enabled", "data-openclaw-control-ui-base-path"] as const;
  const previous = attributes.map((name) => ({ name, value: root.getAttribute(name) }));
  root.setAttribute(attributes[0], "true");
  root.setAttribute(attributes[1], "");
  if (loader) {
    vi.stubGlobal("__openclawTransport", { createWebSocket: () => undefined });
  }
  try {
    persistSessionToken(loadSettings().gatewayUrl, "");
    bytes = JSON.stringify({ ...mainRecord(), authMethod: "trusted-proxy", credential: "" });
    localStorage.setItem(key, bytes);
    const { runtime, opts } = open("/chat/main");
    expect(root.getAttribute("data-openclaw-remote-ingress")).toBeNull();
    expect(runtime.warmBoot).toBe(!loader);
    expect(opts.offlineRecoveryScope).toBe(loader ? undefined : "main-device");
    expect(runtime.context.sessions.state.groupSettings).toEqual([]);
    window.dispatchEvent(new StorageEvent("storage", { key, oldValue: bytes, newValue: null }));
    expect(runtime.context.gateway.snapshot.phase).toBe(loader ? "connecting" : "stopped");
    if (loader) {
      const draft = queueDraft();
      admit(opts, "returning-owner-device", undefined, { authMode: "token" });
      expect(runtime.context.gateway.snapshot.phase).toBe("connected");
      expect(boot.bootComposerElement()).toBe(draft);
      runtime.context.gateway.connect({ token: "another-sign-in" });
      expect(boot.takeBootComposer()).toBeNull();
    }
  } finally {
    previous.forEach(({ name, value }) => {
      if (value === null) {
        root.removeAttribute(name);
      } else {
        root.setAttribute(name, value);
      }
    });
  }
});

it.each(["pagehide", "hidden"])(
  "preserves a peer's sidebar profile while self discovery is pending at %s",
  async (boundary) => {
    const self = createDeferred<unknown>();
    replies.set("users.self", () => self.promise);
    try {
      const { runtime, opts } = open("/chat/main");
      opts.onHello?.({
        type: "hello-ok",
        protocol: 1,
        auth: {
          role: "operator",
          scopes: ["operator.read"],
          method: "token",
          recoveryScope: "main-device",
        },
        snapshot: { authMode: "token", presence: [] },
      });
      await runtime.context.agents.ensureList();
      await runtime.context.sessions.groupsLoad();
      expect(runtime.context.gateway.snapshot.selfUser).toBeUndefined();
      if (boundary === "pagehide") {
        window.dispatchEvent(new Event("pagehide"));
      } else {
        vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
        document.dispatchEvent(new Event("visibilitychange"));
      }
      expect(localStorage.getItem(key)).toBe(bytes);
      expect(localStorage.getItem(`${key}#token`)).toBeNull();

      const loaded = runtime.context.gateway.loadSelfProfile();
      self.resolve({
        profile: {
          id: "same-profile",
          displayName: "Riley",
          emails: [],
          avatarMime: null,
          hasAvatar: false,
          githubIdentity: null,
          mergedInto: null,
          createdAt: 1,
          updatedAt: 2,
        },
      });
      await loaded;
      window.dispatchEvent(new Event("pagehide"));
      expect(JSON.parse(localStorage.getItem(`${key}#token`)!)).toMatchObject({
        recoveryScope: "main-device",
        profileId: "same-profile",
        groups: [],
      });
    } finally {
      self.resolve({});
      replies.delete("users.self");
    }
  },
);

it.each(["/focus/terminal", "/approve/exec%3A1", "/ask/question-1"])(
  "keeps shellless %s out of main admission reads, publication, and retirement",
  async (route) => {
    const reads = vi.spyOn(localStorage, "getItem");
    const { runtime, opts } = open(route + "#bootstrapToken=synthetic-independent-handoff");
    expect(reads.mock.calls.filter(([readKey]) => readKey === key)).toEqual([]);
    expect(runtime.warmBoot).toBe(false);
    expect(opts.offlineRecoveryScope).toBeUndefined();
    expect(runtime.context.sessions.state.groupSettings).toEqual([]);
    admit(opts, "independent-device", "independent-device-grant", {
      presence: [{ ts: 0, instanceId: opts.instanceId, user: { id: "same-profile" } }],
    });
    await runtime.context.agents.ensureList();
    await runtime.context.sessions.groupsLoad();
    window.dispatchEvent(new Event("pagehide"));
    expect(localStorage.getItem(key)).toBe(bytes);
    window.dispatchEvent(new StorageEvent("storage", { key, oldValue: bytes, newValue: null }));
    expect(runtime.context.gateway.snapshot.phase).toBe("connected");
    runtime.context.gateway.connect({ password: "independent-password" });
    reject(connections.at(-1)!, "Independent rejection");
    expect(localStorage.getItem(key)).toBe(bytes);
  },
);

it.each(["accepted", "rejected"])(
  "keeps an admitted Chat beside a fresh %s bootstrap document",
  async (outcome) => {
    const chat = open("/chat/main");
    admit(chat.opts, "main-device", undefined, { authMode: "token" });
    const writes = vi.spyOn(localStorage, "removeItem");
    const peer = open("/activity?view=run&run=synthetic#bootstrapToken=synthetic-fresh-handoff");
    expect(peer.runtime.warmBoot).toBe(false);
    if (outcome === "rejected") {
      reject(peer.opts, "Rejected synthetic handoff");
    } else {
      admit(peer.opts, "main-device", "test-token");
      await peer.runtime.context.agents.ensureList();
      await peer.runtime.context.sessions.groupsLoad();
      window.dispatchEvent(new Event("pagehide"));
    }
    expect(writes.mock.calls.filter(([removed]) => removed === key)).toEqual([]);
    expect(chat.runtime.context.gateway.snapshot.phase).toBe("connected");
    expect(chat.runtime.warmBoot).toBe(true);
    const stored = JSON.parse(localStorage.getItem(key)!);
    expect(stored.recoveryScope).toBe("main-device");
    if (outcome === "accepted") {
      expect(stored).toMatchObject({ authMethod: "device-token", credential: "9d17676d" });
      expect(JSON.stringify(stored)).not.toContain("synthetic-fresh-handoff");
    }
  },
);

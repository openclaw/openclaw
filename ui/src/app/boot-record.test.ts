/* @vitest-environment jsdom */
import { gatewayCredentialScope } from "@openclaw/gateway-client/browser";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CONTROL_UI_BOOTSTRAP_CONFIG_ATTRIBUTE } from "../../../src/gateway/control-ui-bootstrap-contract.js";
import { createAgentCapability } from "../lib/agents/index.ts";
import {
  createTestSessionCapability,
  sessionsResult,
} from "../lib/sessions/session-capability.test-support.ts";
import { chatConnectionPendingReason } from "../pages/chat/chat-send-support.ts";
import * as errors from "../test-helpers/gateway-errors.test-support.ts";
import { createStorageMock } from "../test-helpers/storage.ts";
import {
  bootDocumentProfile,
  clearBootRecords,
  persistBootRecord,
  readBootRecord,
  readBootRecordProfileId,
  readBootWriterScope,
  resolveBootRecordAuth,
  selectBootRecordSignIn,
  subscribeBootRecordChanges,
  type BootRecord,
} from "./boot-record.ts";
import {
  subscribeBootRecordPersistence,
  subscribeWarmBootConnection,
} from "./bootstrap-warm-boot.ts";
import { makeBootRecord, makeBootRoster } from "./bootstrap.test-support.ts";
import { createGatewayCredentials } from "./gateway-store.credentials.ts";
import { createGatewayStoreTestStore } from "./gateway-store.test-support.ts";

const credential = () => "test-token";
const recordScope = "https://gateway.example";
const recordKey = `openclaw.control.bootRecord.v1:${recordScope}#token`;
const record = (overrides: Partial<BootRecord> = {}) =>
  makeBootRecord(recordScope, {
    groups: [{ name: "Work", position: 0 }],
    sectionOrder: ["category:Work", "ungrouped"],
    ...overrides,
  });

const settleWrite = () => vi.advanceTimersByTimeAsync(500);

async function write(saved = record()): Promise<void> {
  persistBootRecord(saved);
  await settleWrite();
}

let connection: ReturnType<typeof createGatewayStoreTestStore> | undefined;
const disposers: Array<() => void> = [];
function createConnection() {
  connection = createGatewayStoreTestStore();
  const scope = gatewayCredentialScope(connection.gateway.connection.gatewayUrl);
  return {
    ...connection,
    scope,
    key: "openclaw.control.bootRecord.v1:" + scope,
    rejected: vi.fn(),
  };
}

const accountRecord = (scope: string, recoveryScope = "account-a") =>
  makeBootRecord(scope, { authMethod: "trusted-proxy", credential: "", recoveryScope });

function storageChange(key: string | null, oldRecord: BootRecord | null, next: BootRecord | null) {
  window.dispatchEvent(
    new StorageEvent("storage", {
      key,
      oldValue: oldRecord ? JSON.stringify(oldRecord) : null,
      newValue: next ? JSON.stringify(next) : null,
    }),
  );
}
function hello(
  source: ReturnType<ReturnType<typeof createGatewayStoreTestStore>["current"]>,
  method: "trusted-proxy" | "token" | "password" = "trusted-proxy",
) {
  source.testOptions.onHello?.({
    type: "hello-ok",
    protocol: 1,
    auth: { role: "operator", scopes: [], method, recoveryScope: "account-a" },
    snapshot: { presence: [{ ts: 0, instanceId: source.instanceId, user: { id: "profile-a" } }] },
  });
}

describe("Control UI boot record", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("localStorage", createStorageMock());
    vi.stubGlobal("sessionStorage", createStorageMock());
  });
  afterEach(() => {
    disposers.splice(0).forEach((dispose) => dispose());
    connection?.gateway.stop();
    connection = undefined;
    clearBootRecords();
    selectBootRecordSignIn(undefined);
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("recognizes the document viewer only for its matching HTTP or WebSocket endpoint", () => {
    const attr = CONTROL_UI_BOOTSTRAP_CONFIG_ATTRIBUTE;
    const root = document.documentElement;
    const page = { basePath: "/demo", preferences: { profileId: "demo" } };
    root.setAttribute(attr, JSON.stringify(page));
    try {
      const http = window.location.origin + page.basePath;
      const ws = http.replace(/^http/u, "ws");
      const first = http + "?one=1";
      expect(bootDocumentProfile(first)).toBe("demo");
      expect(bootDocumentProfile(ws + "?two=2")).toBe("demo");
      expect(bootDocumentProfile(http + "/other")).toBeUndefined();
      expect(bootDocumentProfile("https://other.example.test/demo")).toBeUndefined();
      expect(gatewayCredentialScope(first)).not.toBe(gatewayCredentialScope(http + "?two=2"));
      expect(gatewayCredentialScope(http)).not.toBe(gatewayCredentialScope(ws));
    } finally {
      root.removeAttribute(attr);
    }
  });

  it.each([
    ["trusted-proxy", "unchanged"],
    ["password", "unchanged"],
    ["password", "new credential"],
    ["trusted-proxy", "access lost"],
    ["trusted-proxy", "different account"],
    ["trusted-proxy", "retired"],
    ["trusted-proxy", "new credential"],
  ] as const)(
    "keeps offline queueing only for a confirmed protected tab on retry (%s, %s)",
    async (method, state) => {
      const { gateway, current, scope } = createConnection();
      const password = method === "password";
      if (!password) {
        await write(accountRecord(scope));
      }
      gateway.connect(password ? { password: "test-password" } : {});
      const first = current();
      const pending = () => chatConnectionPendingReason({ client: current(), connected: false });
      expect(first.offlineRecoveryScope).toBeUndefined();
      expect(pending()).not.toBeNull();
      first.testOptions.offlineRecoveryScope = "account-a";
      hello(first, method);
      expect(gateway.snapshot.selfUser?.id).toBe("profile-a");
      first.testOptions.onClose?.({
        code: state === "access lost" ? 4001 : 1006,
        reason: "disconnected",
        willRetry: false,
      });
      if (state === "different account") {
        await write(accountRecord(scope, "account-b"));
      } else if (state === "retired") {
        first.retireOfflineRecoveryScope();
      }
      const changed = password ? { password: "changed" } : { token: "replacement" };
      gateway.connect(state === "new credential" ? changed : {});
      expect(current()).not.toBe(first);
      if (state === "unchanged") {
        expect(current().offlineRecoveryScope).toBe("account-a");
        expect(pending()).toBeNull();
        const retry = current();
        gateway.connect({ sessionKey: gateway.snapshot.sessionKey });
        expect(current()).not.toBe(retry);
        expect(pending()).toBeNull();
      } else {
        expect(current().offlineRecoveryScope).toBeUndefined();
        expect(pending()).not.toBeNull();
      }
    },
  );

  it("keeps a reusable token gated across retries after access loss until a new hello", async () => {
    const { gateway, current, scope } = createConnection();
    gateway.connect({ token: credential() });
    const confirm = () => {
      current().testOptions.offlineRecoveryScope = "account-a";
      hello(current(), "token");
    };
    confirm();
    await write(makeBootRecord(scope, { recoveryScope: "account-a" }));
    current().testOptions.onClose?.({ code: 4001, reason: "access lost", willRetry: true });
    expect(gateway.snapshot.accessLost).toBe(true);
    for (let attempt = 0; attempt < 2; attempt++) {
      const old = current();
      gateway.connect({ sessionKey: gateway.snapshot.sessionKey });
      expect(current()).not.toBe(old);
      expect(readBootRecord(scope, credential)?.recoveryScope).toBe("account-a");
      expect(current().offlineRecoveryScope).toBeUndefined();
    }
    confirm();
    gateway.connect({ sessionKey: gateway.snapshot.sessionKey });
    expect(current().offlineRecoveryScope).toBe("account-a");
  });

  it.each(["protected", "expired", "missing"])(
    "withholds recovery for a %s record",
    async (state) => {
      const saved = accountRecord(recordScope);
      if (state !== "missing") {
        await write(saved);
      }
      if (state === "expired") {
        vi.setSystemTime(saved.savedAt + 31 * 86_400_000);
      }
      const settings = { gatewayUrl: recordScope, token: "", password: "", bootstrapToken: "" };
      const previous = { offlineRecoveryScope: saved.recoveryScope };
      const result = createGatewayCredentials(true).prepare(settings, false, previous);
      expect(result.offlineRecoveryScope).toBeUndefined();
      expect(result.offlineRecoveryAuth?.credential).toBe(state === "protected" ? "" : undefined);
    },
  );

  it.each(["debounce", "pagehide", "hidden"])(
    "flushes the latest pending record on %s",
    async (event) => {
      persistBootRecord(record());
      const saved = record({ sectionOrder: ["ungrouped", "category:Work"] });
      saved.agents.agents = [
        { id: "main", identity: { name: "Main", avatar: "private", avatarUrl: "/avatar" } },
      ];
      persistBootRecord(saved);
      expect(readBootRecord(recordScope, credential)).toBeNull();

      if (event === "debounce") {
        await settleWrite();
      } else if (event === "pagehide") {
        window.dispatchEvent(new Event("pagehide"));
      } else {
        const visibility = vi.spyOn(document, "visibilityState", "get");
        visibility.mockReturnValue("visible");
        document.dispatchEvent(new Event("visibilitychange"));
        expect(readBootRecord(recordScope, credential)).toBeNull();
        visibility.mockReturnValue("hidden");
        document.dispatchEvent(new Event("visibilitychange"));
      }

      expect(readBootRecord(recordScope, credential)).toEqual({
        ...saved,
        agents: { ...saved.agents, agents: [{ id: "main", identity: { name: "Main" } }] },
      });
      expect(readBootRecord("https://another.example", credential)).toBeNull();
    },
  );

  it("preserves boot write deadlines across row and Gateway updates and catalog changes", async () => {
    const { gateway, current, scope } = createConnection();
    gateway.connect();
    const client = current();
    let groups: readonly BootRecord["groups"][number][] = [{ name: "Work", position: 0 }];
    let sectionOrder: readonly string[] = ["category:Work", "ungrouped"];
    client.request.mockImplementation(async (method) => {
      switch (method) {
        case "agents.list":
          return makeBootRoster();
        case "sessions.groups.list":
          return { groups, sectionOrder };
        case "sessions.groups.update":
          return { defaults: [{ name: "Work", cwd: "/work", worktree: true }] };
        case "sessions.list":
          return sessionsResult([{ key: "agent:main:main", kind: "direct", updatedAt: 1 }]);
        default:
          throw new Error(`Unexpected request: ${method}`);
      }
    });
    client.testOptions.onHello?.({
      type: "hello-ok",
      protocol: 1,
      auth: {
        role: "operator",
        scopes: ["operator.read", "operator.write"],
        method: "trusted-proxy",
        recoveryScope: "account-a",
      },
      features: {
        methods: ["agents.list", "sessions.list", "sessions.groups.list", "sessions.groups.update"],
      },
      snapshot: { presence: [{ ts: 0, instanceId: client.instanceId, user: { id: "profile-a" } }] },
    });
    const agents = createAgentCapability(gateway);
    const sessions = createTestSessionCapability(gateway);
    await agents.ensureList();
    await sessions.groupsLoad();
    const persistence = subscribeBootRecordPersistence({ gateway, agents, sessions }, null);
    disposers.push(persistence.dispose, sessions.dispose, () => agents.dispose());

    await sessions.refresh({ agentId: "main", force: true });
    await vi.advanceTimersByTimeAsync(400);
    gateway.setSessionKey("agent:main:other");
    await sessions.refresh({ agentId: "main", force: true });
    await vi.advanceTimersByTimeAsync(100);
    expect(readBootRecord(scope, () => "")?.groups).toEqual(groups);

    await sessions.groupsUpdate("Work", { cwd: "/work", worktree: true });
    await settleWrite();
    expect(readBootRecord(scope, () => "")?.groups).toEqual([
      { name: "Work", position: 0, cwd: "/work", worktree: true },
    ]);

    groups = sessions.state.groupSettings;
    sectionOrder = sessions.state.sectionOrder;
    const savedAt = readBootRecord(scope, () => "")?.savedAt;
    sessions.groupsInvalidate();
    await sessions.groupsLoad();
    await settleWrite();
    expect(readBootRecord(scope, () => "")?.savedAt).toBeGreaterThan(savedAt!);

    sectionOrder = ["ungrouped", "category:Work"];
    sessions.groupsInvalidate();
    await sessions.groupsLoad();
    await settleWrite();
    expect(readBootRecord(scope, () => "")?.sectionOrder).toEqual(sectionOrder);
  });

  it.each([
    ["invalid JSON", "{"],
    ["version-1 record", { ...record(), version: 1 }],
    ["missing method", { ...record(), authMethod: undefined }],
    ["proxy method", { ...record(), authMethod: "trusted-proxy" }],
    ["missing fingerprint", { ...record(), credential: undefined }],
    ["wrong scope", { ...record(), scope: "https://another.example" }],
    ["invalid agent roster", { ...record(), agents: { defaultId: 42 } }],
    ["invalid group", { ...record(), groups: [{ name: "Work", position: "first" }] }],
    ["old record", { ...record(), savedAt: Date.now() - 30 * 24 * 60 * 60 * 1000 - 1 }],
    ["oversized record", { ...record(), sectionOrder: ["x".repeat(64 * 1024)] }],
  ])("removes %s without blocking startup", (_name, value) => {
    localStorage.setItem(recordKey, typeof value === "string" ? value : JSON.stringify(value));
    expect(readBootRecord(recordScope, credential)).toBeNull();
    expect(localStorage.getItem(recordKey)).toBeNull();
  });

  const byteLength = (json: string) => new TextEncoder().encode(json).length;
  function sizedRecord(bytes: number, confirmOnBoot?: boolean, authMethod = "token") {
    const saved = record({
      authMethod,
      recoveryScope: "account-a",
      sectionOrder: ["é"],
      confirmOnBoot,
    });
    saved.sectionOrder[0] += "x".repeat(bytes - byteLength(JSON.stringify(saved)));
    expect(byteLength(JSON.stringify(saved))).toBe(bytes);
    return saved;
  }

  it("preserves a 65,520-byte v2 boot record through upgrade, quota failure, and rollback", async () => {
    const key = `openclaw.control.bootRecord.v1:${recordScope}`;
    const saved = sizedRecord(65_520, undefined, "device-token");
    const original = JSON.stringify(saved);
    localStorage.setItem(key, original);
    expect(readBootRecord(recordScope, credential)).toEqual(saved);
    const protectedRecord = { ...saved, confirmOnBoot: true };
    expect(byteLength(JSON.stringify(protectedRecord))).toBe(65_541);
    expect(readBootWriterScope(recordScope, "profile-a")).toBe("account-a");
    expect(readBootWriterScope(recordScope, "other")).toBeUndefined();
    const set = vi.spyOn(localStorage, "setItem").mockImplementationOnce(() => {
      throw new DOMException("Full", "QuotaExceededError");
    });
    const changed = vi.fn();
    disposers.push(subscribeBootRecordChanges(changed));
    await write(protectedRecord);
    expect(set).toHaveBeenCalledOnce();
    expect(changed).not.toHaveBeenCalled();
    expect(localStorage.getItem(key)).toBe(original);
    expect(readBootRecord(recordScope, credential)).toEqual(saved);

    for (const confirmOnBoot of [true, false]) {
      await write({ ...saved, confirmOnBoot });
      const stored = localStorage.getItem(key)!;
      expect(byteLength(stored)).toBeLessThanOrEqual(65_536);
      expect(JSON.parse(stored)).toMatchObject(JSON.parse(original));
      expect(stored).not.toBe(original);
      expect(readBootRecord(recordScope, credential)).toEqual({ ...saved, confirmOnBoot });
      expect(readBootRecordProfileId(recordScope, "account-a")).toBe(saved.profileId);
    }
  });

  it.each([undefined, true, false])(
    "enforces the complete v2 byte limit with confirmation %s",
    async (flag) => {
      const exact = sizedRecord(65_536, flag);
      await write(exact);
      expect(readBootRecord(recordScope, credential)).toEqual(exact);
      const tooLarge = sizedRecord(65_537, flag);
      localStorage.setItem(recordKey, JSON.stringify(tooLarge));
      expect(readBootRecordProfileId(recordScope, "account-a")).toBeUndefined();
      expect(readBootRecord(recordScope, credential)).toBeNull();
      expect(localStorage.getItem(recordKey)).toBeNull();
    },
  );

  it("keeps a full v2 record if even compact metadata would exceed the limit", async () => {
    const full = sizedRecord(65_536);
    await write(full);
    await write({ ...full, confirmOnBoot: true });
    expect(localStorage.getItem(recordKey)).toBe(JSON.stringify(full));
    expect(readBootRecord(recordScope, credential)).toEqual(full);
  });

  it.each([
    { confirmOnBoot: null },
    { confirmOnBoot: "false" },
    { confirmOnBoot: 0 },
    { confirm: "true" },
    { confirm: false, confirmOnBoot: true },
  ])("rejects invalid confirmation metadata %j", (metadata) => {
    localStorage.setItem(recordKey, JSON.stringify({ ...record(), ...metadata }));
    expect(readBootRecord(recordScope, credential)).toBeNull();
    expect(localStorage.getItem(recordKey)).toBeNull();
  });

  it("binds boot admission to the accepted reusable credential", () => {
    const cases = [
      ["password", "test-token", "test-token", null],
      [undefined, "test-token", "test-token", null],
      ["token", "other-token", " test-token ", "token"],
      ["device-token", "test-token", "rejected-token", "device-token"],
      ["token", "test-token", "", null],
      ["device-token", undefined, "test-token", null],
      ["bootstrap-token", "test-token", "bootstrap-secret", "device-token"],
      ["bootstrap-token", undefined, "bootstrap-secret", null],
    ] as const;
    for (const [method, deviceToken, token, authMethod] of cases) {
      expect(resolveBootRecordAuth({ method, deviceToken }, token), method).toEqual(
        authMethod ? { authMethod, credential: "9d17676d" } : null,
      );
    }
  });

  it.each([
    ["oversized", true],
    ["oversized", false],
    ["quota", false],
  ] as const)(
    "evicts only the publishing owner after %s failure (same owner: %s)",
    async (failure, sameOwner) => {
      const peer = record(sameOwner ? {} : { recoveryScope: "peer-account" });
      await write(peer);
      const bytes = localStorage.getItem(recordKey);
      expect(readBootRecord(recordScope, credential)).toEqual(peer);
      if (failure === "quota") {
        vi.spyOn(localStorage, "setItem").mockImplementation(() => {
          throw new DOMException("quota exceeded", "QuotaExceededError");
        });
      }
      await write(
        record({
          ...(sameOwner ? {} : { recoveryScope: "new-account" }),
          ...(failure === "oversized" ? { sectionOrder: ["🦞".repeat((64 * 1024) / 3)] } : {}),
        }),
      );
      expect(localStorage.getItem(recordKey)).toBe(sameOwner ? null : bytes);
      expect(readBootRecord(recordScope, credential)).toEqual(sameOwner ? null : peer);
    },
  );

  it("clears all scopes and fences pending writes even on pagehide", async () => {
    await write();
    await write(record({ scope: "https://another.example" }));
    localStorage.setItem("unrelated", "keep");
    persistBootRecord(record());
    clearBootRecords();
    window.dispatchEvent(new Event("pagehide"));
    await settleWrite();
    expect(localStorage.length).toBe(1);
    expect(localStorage.getItem("unrelated")).toBe("keep");
  });

  it("tolerates unavailable storage", async () => {
    vi.stubGlobal("localStorage", null);
    await write();
    expect(readBootRecord(recordScope, credential)).toBeNull();
    expect(clearBootRecords).not.toThrow();
  });
  it.each(["trusted-proxy", "tailscale", "password"])(
    "retains %s storage identity without a credential",
    async (method) => {
      const auth = resolveBootRecordAuth({ method, recoveryScope: "account-a" });
      expect(auth).toEqual({ authMethod: method, credential: "" });
      await write(record({ ...auth!, recoveryScope: "account-a" }));
      expect(readBootRecord(recordScope, () => "")?.recoveryScope).toBe("account-a");
      clearBootRecords(recordScope);
      window.dispatchEvent(new Event("pagehide"));
      expect(readBootRecord(recordScope, () => "")).toBeNull();
    },
  );
  it.each([
    { name: "different account", previous: "account-a", next: "account-b", retires: true },
    { name: "removal", previous: "account-a", retires: true },
    { name: "other owner removal", previous: "account-b", pending: true },
    { name: "other owner refresh", previous: "account-b", next: "account-b", pending: true },
    { name: "other owner replacement", previous: "account-b", next: "account-c", pending: true },
    { name: "site clear", clearAll: true, pending: true, retires: true },
    {
      name: "pending new profile",
      previous: "account-a",
      next: "account-a",
      profileId: "profile-b",
      pending: true,
    },
    { name: "cold save", next: "account-a", cold: true },
  ] satisfies Array<{
    name: string;
    previous?: string;
    next?: string;
    profileId?: string;
    retires?: boolean;
    pending?: boolean;
    clearAll?: boolean;
    cold?: boolean;
  }>)(
    "scopes peer $name to the admitted owner",
    ({ previous, next, profileId, retires, pending, clearAll, cold }) => {
      const { gateway, current, scope, key, rejected } = createConnection();
      gateway.connect();
      if (!cold) {
        hello(current());
      }
      disposers.push(subscribeWarmBootConnection(gateway, null, rejected));
      const saved = accountRecord(scope);
      const replacement = next
        ? { ...accountRecord(scope, next), profileId: profileId ?? "profile-a" }
        : null;
      if (pending) {
        persistBootRecord(saved);
        if (replacement) {
          localStorage.setItem(key, JSON.stringify(replacement));
        }
      }
      storageChange(
        clearAll ? null : key,
        previous ? accountRecord(scope, previous) : null,
        replacement,
      );
      expect(gateway.snapshot.phase).toBe(retires ? "stopped" : cold ? "connecting" : "connected");
      expect(rejected).toHaveBeenCalledTimes(retires ? 1 : 0);
      if (cold) {
        expect(gateway.snapshot.hello).toBeNull();
      }
      if (pending) {
        window.dispatchEvent(new Event("pagehide"));
        const stored = localStorage.getItem(key);
        expect(stored && JSON.parse(stored)).toEqual(retires ? null : saved);
      }
    },
  );

  it.each(["token", "tailscale"] as const)(
    "keeps a %s tab connected beside the other sign-in until the browser is forgotten",
    async (method) => {
      const { gateway, current, scope, key: ordinaryKey, rejected } = createConnection();
      const tokenKey = `${ordinaryKey}#token`;
      const [ownKey, peerKey] =
        method === "token" ? [tokenKey, ordinaryKey] : [ordinaryKey, tokenKey];
      const own = accountRecord(scope);
      const peer = accountRecord(scope, "account-b");
      gateway.connect();
      current().testOptions.onHello?.({
        type: "hello-ok",
        protocol: 1,
        auth: { role: "operator", scopes: [], method, recoveryScope: "account-a" },
      });
      disposers.push(subscribeWarmBootConnection(gateway, null, rejected));
      await write({ ...own, authMethod: method });
      localStorage.setItem(peerKey, JSON.stringify(peer));

      storageChange(peerKey, null, peer);
      storageChange(peerKey, peer, null);
      expect(gateway.snapshot.phase).toBe("connected");
      expect(rejected).not.toHaveBeenCalled();

      clearBootRecords(scope);
      expect(localStorage.getItem(peerKey)).toBeNull();
      expect(localStorage.getItem(ownKey)).toBeNull();
      storageChange(ownKey, own, null);
      expect(gateway.snapshot.phase).toBe("stopped");
    },
  );

  it.each([
    { name: "forgotten", stops: true },
    { name: "forgotten after this tab saved its own", saved: true, stops: true },
    { name: "replaced by another account", next: "account-b", stops: true },
    { name: "replaced after this tab saved its own", next: "account-b", saved: true, stops: false },
    { name: "forgotten by a saved-token tab", peer: "device-token", stops: true },
    { name: "forgotten by a shared-token tab", savedToken: true, stops: true },
    { name: "replaced by a shared-token tab", savedToken: true, next: "account-b", stops: true },
    { name: "an expired copy cleared after this tab saved its own", saved: true, expired: true },
  ])(
    "follows its account's record under the other sign-in when it is $name",
    async ({ savedToken, peer = "token", next, saved, expired, stops = false }) => {
      const { gateway, current, scope, key, rejected } = createConnection();
      const method = savedToken ? "device-token" : "token";
      const tokenKey = `${key}#token`;
      const [ownKey, peerKey] = savedToken ? [key, tokenKey] : [tokenKey, key];
      const own = { ...accountRecord(scope), authMethod: method };
      gateway.connect();
      current().testOptions.onHello?.({
        type: "hello-ok",
        protocol: 1,
        auth: { role: "operator", scopes: [], method, recoveryScope: "account-a" },
      });
      disposers.push(subscribeWarmBootConnection(gateway, null, rejected));
      if (saved) {
        await write(own);
      } else {
        persistBootRecord(own);
      }

      const earlier = { ...own, authMethod: peer, ...(expired && { savedAt: 0 }) };
      storageChange(peerKey, earlier, next ? accountRecord(scope, next) : null);
      window.dispatchEvent(new Event("pagehide"));
      expect(gateway.snapshot.phase).toBe(stops ? "stopped" : "connected");
      expect(rejected).toHaveBeenCalledTimes(stops ? 1 : 0);
      expect(localStorage.getItem(ownKey) !== null).toBe(saved === true);
    },
  );

  it.each([
    { name: "another shared-token account", method: "token", account: "account-b", kept: false },
    { name: "the same shared-token account", method: "token", account: "account-a", kept: true },
    { name: "a personal account", method: "tailscale", account: "account-b", kept: true },
  ])("saves a shared-token record beside $name", async ({ method, account, kept }) => {
    const key = `openclaw.control.bootRecord.v1:${recordScope}`;
    const earlier = { ...accountRecord(recordScope, account), authMethod: method };
    localStorage.setItem(key, JSON.stringify(earlier));

    await write({ ...accountRecord(recordScope), authMethod: "token" });
    expect(localStorage.getItem(key) !== null).toBe(kept);
  });

  it.each(["local", "external"])(
    "isolates a throwing %s retirement observer without keeping boot access",
    (source) => {
      const scope = "ws://test.invalid";
      const key = "openclaw.control.bootRecord.v1:" + scope;
      localStorage.setItem(key, JSON.stringify(accountRecord(scope)));
      persistBootRecord(accountRecord(scope));
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      disposers.push(
        subscribeBootRecordChanges(() => {
          throw new Error("synthetic observer failure");
        }),
      );
      const observed = vi.fn();
      disposers.push(subscribeBootRecordChanges(observed));
      if (source === "local") {
        expect(() => clearBootRecords(scope)).not.toThrow();
      } else {
        localStorage.removeItem(key);
        storageChange(key, accountRecord(scope), null);
      }
      window.dispatchEvent(new Event("pagehide"));
      expect(localStorage.getItem(key)).toBeNull();
      expect(observed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ scope }));
      expect(error).toHaveBeenCalledOnce();
    },
  );
  it.each(["timeout", "removal", "first save"])("settles pending identity: %s", async (end) => {
    const { gateway, current, scope, key, rejected } = createConnection();
    const saved = makeBootRecord(scope, { authMethod: "device-token" });
    localStorage.setItem(key, JSON.stringify(saved));
    disposers.push(subscribeWarmBootConnection(gateway, saved, rejected));
    gateway.connect();
    const client = current();
    client.request
      .mockRejectedValueOnce(errors.retryableGatewayError())
      .mockRejectedValueOnce(errors.gatewayRequestError("CLIENT_TIMEOUT", "Profile timeout"));
    const auth = { role: "operator", scopes: ["operator.read"], recoveryScope: "account-b" };
    client.testOptions.onHello?.({ type: "hello-ok", protocol: 1, auth });
    await vi.advanceTimersByTimeAsync(29_999);
    expect(rejected).not.toHaveBeenCalled();
    expect(localStorage.getItem(key)).not.toBeNull();
    const peer = makeBootRecord(scope, { recoveryScope: "account-b" });
    localStorage.setItem(key + "#token", JSON.stringify(peer));
    const previous = end === "first save" ? null : { ...peer, savedAt: peer.savedAt - 1 };
    storageChange(key + "#token", previous, peer);
    if (end !== "timeout") {
      localStorage.removeItem(key);
      storageChange(key, saved, null);
      expect(gateway.snapshot.phase).toBe("stopped");
      return;
    }
    await vi.advanceTimersByTimeAsync(1);
    const methods = client.request.mock.calls.map(([method]) => method);
    expect(methods).toEqual(["users.self", "users.self"]);
    expect(rejected).toHaveBeenCalledOnce();
    expect(localStorage.getItem(key)).toBeNull();
    expect(localStorage.getItem(key + "#token")).toBe(JSON.stringify(peer));
    expect(gateway.snapshot.phase).toBe("connected");
    expect(gateway.snapshot.selfUser).toBeUndefined();
    expect(client.offlineRecoveryRetired).toBe(false);
  });
  it.each(["unreplaced", "local replacement", "peer replacement"])(
    "tracks captured legacy admission after hello until %s",
    (publication) => {
      const { gateway, current, scope, key, rejected } = createConnection();
      const legacy: BootRecord = {
        ...accountRecord(scope),
        recoveryScope: undefined,
        authMethod: "token",
        credential: "legacy-fingerprint",
      };
      localStorage.setItem(key, JSON.stringify(legacy));
      disposers.push(subscribeWarmBootConnection(gateway, legacy, rejected));
      gateway.connect();
      hello(current());
      const next = accountRecord(scope);
      if (publication === "peer replacement") {
        localStorage.setItem(key, JSON.stringify(next));
        storageChange(key, legacy, next);
      } else {
        persistBootRecord(next);
        if (publication === "local replacement") {
          window.dispatchEvent(new Event("pagehide"));
        }
      }
      storageChange(key, accountRecord(scope, "account-b"), accountRecord(scope, "account-b"));
      storageChange(key, { ...legacy, credential: "foreign-fingerprint" }, null);
      expect(gateway.snapshot.phase).toBe("connected");
      expect(rejected).not.toHaveBeenCalled();
      storageChange(key, legacy, null);
      const retired = publication === "unreplaced";
      expect(gateway.snapshot.phase).toBe(retired ? "stopped" : "connected");
      expect(rejected).toHaveBeenCalledTimes(retired ? 1 : 0);
      if (retired) {
        localStorage.removeItem(key);
        window.dispatchEvent(new Event("pagehide"));
        expect(localStorage.getItem(key)).toBeNull();
      } else {
        storageChange(key, accountRecord(scope), null);
        expect(gateway.snapshot.phase).toBe("stopped");
        expect(rejected).toHaveBeenCalledOnce();
      }
    },
  );
});

import { gatewayCredentialScope } from "@openclaw/gateway-client/browser";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { GatewayBrowserClient } from "../api/gateway.ts";
import type { AgentsListResult } from "../api/types.ts";
import { createPageState } from "../pages/chat/chat-state-page.ts";
import { applyChatAgentOwnerTransition } from "../pages/chat/chat-state-refresh.ts";
import { loadChatRoute } from "../pages/chat/route-loader.ts";
import * as snapshots from "../pages/chat/session-snapshot-invalidation.ts";
import { createTestGatewayClient } from "../test-helpers/gateway-client.ts";
import { createStorageMock } from "../test-helpers/storage.ts";
import { clearBootRecords, type BootRecord } from "./boot-record.ts";
import { makeBootRecord, makeBootRoster, makeLocation } from "./bootstrap.test-support.ts";
import { bootstrapApplication as createApplication } from "./bootstrap.ts";
import { createGatewayStoreTestStore } from "./gateway-store.test-support.ts";
import * as gatewayStore from "./gateway-store.ts";
import type { ApplicationGatewaySnapshot } from "./gateway.ts";
import { loadSettings, persistSessionToken } from "./settings.ts";

let activeRuntime: ReturnType<typeof createApplication> | undefined;
let previousUrl: string;
function bootstrapApplication() {
  return (activeRuntime = createApplication());
}
function captureGatewayConnection(fields: () => object, revision?: () => number) {
  const listeners = new Set<(snapshot: ApplicationGatewaySnapshot) => void>();
  const createGateway = gatewayStore.createApplicationGateway;
  let current: ReturnType<typeof createGateway>;
  vi.spyOn(gatewayStore, "createApplicationGateway").mockImplementation((...args) => {
    const gateway = createGateway(...args);
    current = gateway;
    if (revision) {
      vi.spyOn(gateway, "connectionRevision", "get").mockImplementation(revision);
    }
    vi.spyOn(gateway, "subscribe").mockImplementation((listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    });
    return gateway;
  });
  return (phase: ApplicationGatewaySnapshot["phase"]) => {
    const snapshot = Object.assign(current.snapshot, fields(), { phase });
    listeners.forEach((listener) => listener(snapshot));
  };
}

const BOOT_RECORD_PREFIX = "openclaw.control.bootRecord.v1:";

function seedBootRecord(overrides: Partial<BootRecord> = {}): BootRecord {
  const record = makeBootRecord(gatewayCredentialScope(loadSettings().gatewayUrl), overrides);
  localStorage.setItem(BOOT_RECORD_PREFIX + record.scope, JSON.stringify(record));
  return record;
}
function captureRecoveryAccount(read: () => { scope?: string; profile?: string | null }) {
  const client = createTestGatewayClient(async (method) => {
    if (method === "agents.list") {
      return makeBootRoster();
    }
    if (method === "sessions.list") {
      return { sessions: [] };
    }
    return { valid: true, config: {} };
  });
  const publish = captureGatewayConnection(() => {
    const { scope, profile } = read();
    return {
      client,
      hello: { type: "hello-ok", protocol: 1, auth: { method: "token", recoveryScope: scope } },
      selfUser: profile === undefined || profile === null ? profile : { id: profile },
    };
  });
  return { client, publish, retireClient: vi.spyOn(client, "retireOfflineRecoveryScope") };
}
function expectDefaults(
  runtime: ReturnType<typeof createApplication>,
  scope = "per-sender",
  homeRequiresConfirmation = false,
) {
  expect(runtime.context.offlineSessionDefaults).toEqual({
    mainKey: "workspace",
    scope,
    homeRequiresConfirmation,
  });
}

describe("warm boot profile validation", () => {
  beforeEach(() => {
    previousUrl = window.location.href;
    vi.stubGlobal("localStorage", createStorageMock());
    vi.stubGlobal("sessionStorage", createStorageMock());
    persistSessionToken(loadSettings().gatewayUrl, "test-token");
  });
  afterEach(() => {
    activeRuntime?.stop();
    activeRuntime = undefined;
    window.history.replaceState({}, "", previousUrl);
    clearBootRecords();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("asks Home for confirmation when the saved account had a restricted session cap", () => {
    window.history.replaceState({}, "", "/chat/main");
    persistSessionToken(loadSettings().gatewayUrl, "");
    seedBootRecord({
      authMethod: "trusted-proxy",
      credential: "",
      recoveryScope: "account-a",
      sessionCap: "invited",
      agents: makeBootRoster({ mainKey: "workspace" }),
    });
    const runtime = bootstrapApplication();
    runtime.context.gateway.snapshot.client = new GatewayBrowserClient({
      url: loadSettings().gatewayUrl,
      offlineRecoveryScope: "account-a",
    });

    expectDefaults(runtime, "per-sender", true);
  });

  it("admits a previously signed-in trusted-proxy account before server connection", async () => {
    window.history.replaceState({}, "", "/chat/main");
    persistSessionToken(loadSettings().gatewayUrl, "");
    seedBootRecord({
      authMethod: "trusted-proxy",
      credential: "",
      recoveryScope: "account-a",
      agents: makeBootRoster({
        mainKey: "workspace",
        agents: [
          { id: "main", name: "Main roster label", identity: { name: "Harbor", emoji: "⚓" } },
          { id: "other", name: "Observatory" },
        ],
      }),
    });
    const runtime = bootstrapApplication();
    expect(runtime.warmBoot).toBe(true);
    const { gateway, agents } = runtime.context;
    expect(gateway.snapshot).toMatchObject({ phase: "stopped", hello: null });
    const client = new GatewayBrowserClient({
      url: loadSettings().gatewayUrl,
      offlineRecoveryScope: "account-a",
    });
    const request = vi.spyOn(client, "request");
    gateway.snapshot.client = client;
    const create = (sessionKey: string) =>
      createPageState(
        runtime.context,
        { afterCommit: () => () => {} },
        { sessionKey, dispatchEvent: () => true },
      );
    expect(create("agent:main:topic")).toMatchObject({
      assistantName: "Harbor",
      assistantAvatar: "⚓",
    });
    expect(create("agent:other:topic").assistantName).toBe("Observatory");
    expect(create("agent:unknown:topic").assistantName).not.toBe("Harbor");
    const global = create("global");
    applyChatAgentOwnerTransition(global, "other");
    expect(global.assistantName).toBe("Observatory");
    expect(global.assistantAvatar).toBeNull();
    expect(agents.state.agentsList).toBeNull();
    expectDefaults(runtime);
    const signal = new AbortController().signal;
    await expect(
      loadChatRoute(runtime.context, makeLocation("/chat/main"), "chat", signal),
    ).resolves.toMatchObject({ kind: "session", sessionKey: "agent:main:workspace" });
    expect(request).not.toHaveBeenCalled();
    expect(agents.state.agentsList).toBeNull();
    gateway.snapshot.phase = "connected";
    expect(runtime.context.offlineSessionDefaults).toBeNull();
    expect(runtime.context.agentIdentity.get("main")).toBeNull();
    gateway.snapshot.phase = "reconnecting";
    gateway.snapshot.client = new GatewayBrowserClient({
      url: loadSettings().gatewayUrl,
      offlineRecoveryScope: "another-account",
    });
    expect(runtime.context.offlineSessionDefaults).toBeNull();
    expect(create("agent:main:topic").assistantName).not.toBe("Harbor");
    gateway.snapshot.client = client;
    expect(create("agent:main:topic").assistantName).toBe("Harbor");
    const revision = vi
      .spyOn(gateway, "connectionRevision", "get")
      .mockReturnValue(gateway.connectionRevision + 1);
    expect(create("agent:main:topic").assistantName).not.toBe("Harbor");
    revision.mockRestore();
    client.retireOfflineRecoveryScope();
    expect(runtime.context.offlineSessionDefaults).toBeNull();
    expect(create("agent:main:topic").assistantName).not.toBe("Harbor");
  });

  it("does not revive warm admission after pairing rejection followed by network loss", () => {
    window.history.replaceState({}, "", "/chat");
    const { scope } = seedBootRecord({ profileId: null });
    sessionStorage.setItem("retained-draft", "Keep this draft");
    const fixture = createGatewayStoreTestStore();
    vi.spyOn(gatewayStore, "createApplicationGateway").mockReturnValue(fixture.gateway);
    const runtime = bootstrapApplication();
    expect(runtime.warmBoot).toBe(true);
    fixture.gateway.connect();
    fixture.current().testOptions.onClose?.({
      code: 4008,
      reason: "pairing required",
      willRetry: true,
      error: { code: "PAIRING_REQUIRED", message: "Pairing required" },
    });
    expect(runtime.warmBoot).toBe(false);
    fixture
      .current()
      .testOptions.onClose?.({ code: 1006, reason: "network unavailable", willRetry: true });
    expect(fixture.gateway.snapshot.lastErrorCode).toBeNull();
    expect(runtime.warmBoot).toBe(false);
    expect(localStorage.getItem(BOOT_RECORD_PREFIX + scope)).toBeNull();
    expect(sessionStorage.getItem("retained-draft")).toBe("Keep this draft");
  });

  it("keeps a version2 roster private until live discovery and retains that discovery on reconnect failure", async () => {
    const record = seedBootRecord({
      recoveryScope: "test-recovery-scope",
      agents: makeBootRoster({
        defaultId: "private",
        agents: [
          { id: "private", name: "Private agent" },
          { id: "shared", name: "Old shared" },
        ],
      }),
      groups: [{ name: "Personal", position: 0 }],
      sectionOrder: ["Personal"],
    });
    const discovery = createDeferred<AgentsListResult>();
    const discover = vi.fn(() => discovery.promise);
    const request = vi.fn(async (method: string) => (method === "agents.list" ? discover() : {}));
    const client = createTestGatewayClient(request);
    const publish = captureGatewayConnection(() => ({
      client,
      selfUser: { id: "profile-a" },
      hello: {
        type: "hello-ok",
        protocol: 4,
        auth: { method: "token", recoveryScope: "test-recovery-scope" },
      },
    }));
    const runtime = bootstrapApplication();
    const agents = runtime.context.agents;
    expect(agents.state.agentsList).toBeNull();
    expect(runtime.context.sessions.state.groupSettings).toEqual(record.groups);
    expect(runtime.context.sessions.state.sectionOrder).toEqual(record.sectionOrder);
    publish("connected");
    const pending = agents.ensureList();
    expect(agents.state.agentsList).toBeNull();
    discovery.resolve({
      ...record.agents,
      mainKey: "workspace",
      scope: "global",
      agents: [{ id: "shared", name: "Renamed shared" }],
    });
    await pending;
    expect(agents.state.agentsList?.agents).toEqual([{ id: "shared", name: "Renamed shared" }]);
    const confirmed = agents.state.agentsList;

    publish("reconnecting");
    expect(agents.state.agentsList).toBe(confirmed);
    expectDefaults(runtime, "global");
    expect(runtime.context.agentIdentity.get("shared")?.name).toBe("Renamed shared");
    expect(runtime.context.agentIdentity.get("private")).toBeNull();
    discover.mockRejectedValue(new Error("roster unavailable"));
    publish("connected");
    await agents.ensureList();
    expect(agents.state.agentsList).toBe(confirmed);
    expect(agents.state.agentsError).toContain("roster unavailable");
  });

  it.each([
    { profileId: "profile-b", clears: 1, credentialsChanged: false },
    { profileId: "profile-a", clears: 0, credentialsChanged: false },
    { profileId: "profile-b", clears: 0, credentialsChanged: true },
  ])(
    "clears $clears times for connected $profileId (credential change: $credentialsChanged)",
    async ({ profileId, clears, credentialsChanged }) => {
      window.history.replaceState({}, "", "/chat");
      const { scope } = seedBootRecord({ recoveryScope: "cached-account" });
      const clearSnapshots = vi.spyOn(snapshots, "clearStoredChatSnapshots").mockResolvedValue();
      let connectionRevision = 0;
      const publish = captureGatewayConnection(
        () => ({
          hello: {
            type: "hello-ok",
            protocol: 1,
            auth: {
              method: "token",
              recoveryScope: profileId === "profile-a" ? "cached-account" : "replacement-account",
            },
          },
          selfUser: { id: profileId },
        }),
        () => connectionRevision,
      );
      const runtime = bootstrapApplication();
      expect(runtime.warmBoot).toBe(true);
      if (credentialsChanged) {
        connectionRevision += 1;
      }
      publish("connecting");
      expect(clearSnapshots).not.toHaveBeenCalled();

      publish("connected");
      expect(clearSnapshots).toHaveBeenCalledTimes(clears);
      if (clears > 0) {
        expect(localStorage.getItem(BOOT_RECORD_PREFIX + scope)).toBeNull();
        expect(clearSnapshots).toHaveBeenCalledWith(
          `scope:${JSON.stringify([scope, "cached-account"])}\u0000`,
        );
      } else {
        expect(localStorage.getItem(BOOT_RECORD_PREFIX + scope)).not.toBeNull();
      }
      await vi.dynamicImportSettled();

      publish("connected");
      publish("reconnecting");
      publish("connected");
      await vi.dynamicImportSettled();
      expect(clearSnapshots).toHaveBeenCalledTimes(clears);
    },
  );

  it("retires each last confirmed account across same-credential A to B to C reconnects", () => {
    window.history.replaceState({}, "", "/chat");
    const { scope } = seedBootRecord({ recoveryScope: "account-a", profileId: "account-a" });
    const clearSnapshots = vi.spyOn(snapshots, "clearStoredChatSnapshots").mockResolvedValue();
    let account = "account-a";
    const { client, publish, retireClient } = captureRecoveryAccount(() => ({
      scope: account,
      profile: account,
    }));
    Object.defineProperty(client, "recoveryScopeReady", { value: false });
    const runtime = bootstrapApplication();
    publish("connected");
    expect(runtime.warmBoot).toBe(true);
    const peerKey = BOOT_RECORD_PREFIX + scope;
    const peer = JSON.stringify(
      makeBootRecord(scope, {
        authMethod: "trusted-proxy",
        credential: "",
        recoveryScope: account,
      }),
    );
    localStorage.setItem(peerKey, peer);
    publish("reconnecting");
    account = "account-b";
    publish("connected");
    expect(runtime.warmBoot).toBe(false);
    expect(localStorage.getItem(peerKey)).toBe(peer);
    expect(clearSnapshots).toHaveBeenCalledTimes(1);
    expect(clearSnapshots).toHaveBeenCalledWith(
      `scope:${JSON.stringify([scope, "account-a"])}\u0000`,
    );
    publish("connected");
    publish("reconnecting");
    publish("connected");
    expect(clearSnapshots).toHaveBeenCalledTimes(1);
    publish("reconnecting");
    account = "account-c";
    publish("connected");
    expect(clearSnapshots).toHaveBeenCalledTimes(2);
    expect(clearSnapshots).toHaveBeenNthCalledWith(
      2,
      `scope:${JSON.stringify([scope, "account-b"])}\u0000`,
    );
    publish("reconnecting");
    publish("connected");
    expect(clearSnapshots).toHaveBeenCalledTimes(2);
    expect(retireClient).not.toHaveBeenCalled();
  });

  it("waits until the client resolves an omitted scope before retiring the saved account", () => {
    window.history.replaceState({}, "", "/chat");
    const { scope } = seedBootRecord({ recoveryScope: "account-a" });
    const clear = vi.spyOn(snapshots, "clearStoredChatSnapshots").mockResolvedValue();
    let profile = "profile-a";
    const { client, publish } = captureRecoveryAccount(() => ({ profile }));
    let resolved: string | undefined;
    Object.defineProperties(client, {
      recoveryScopeReady: { get: () => resolved !== undefined },
      recoveryScope: { get: () => resolved ?? "" },
    });
    const runtime = bootstrapApplication();
    publish("connected");
    resolved = "account-a";
    publish("connected");
    expect(runtime.warmBoot).toBe(true);
    publish("reconnecting");
    resolved = undefined;
    profile = "provisional-profile";
    publish("connected");
    publish("reconnecting");
    expect(runtime.warmBoot).toBe(true);
    expect(clear).not.toHaveBeenCalled();
    profile = "profile-a";
    publish("connected");
    resolved = "account-b";
    publish("connected");
    expect(runtime.warmBoot).toBe(false);
    expect(clear).toHaveBeenCalledExactlyOnceWith(
      `scope:${JSON.stringify([scope, "account-a"])}\u0000`,
    );
    expect(client.offlineRecoveryRetired).toBe(false);
  });

  it("tracks a cold-start owner and waits for the replacement profile without retiring it twice", () => {
    window.history.replaceState({}, "", "/chat");
    const scope = gatewayCredentialScope(loadSettings().gatewayUrl);
    const clearSnapshots = vi.spyOn(snapshots, "clearStoredChatSnapshots").mockResolvedValue();
    let account = "account-a";
    let profile: string | undefined = "profile-a";
    const { publish, retireClient } = captureRecoveryAccount(() => ({ scope: account, profile }));
    bootstrapApplication();
    publish("connected");
    publish("reconnecting");
    account = "account-b";
    profile = undefined;
    publish("connected");
    expect(clearSnapshots).toHaveBeenCalledTimes(1);
    expect(clearSnapshots).toHaveBeenCalledWith(
      `scope:${JSON.stringify([scope, "account-a"])}\u0000`,
    );
    profile = "profile-b";
    publish("connected");
    publish("reconnecting");
    publish("connected");
    expect(clearSnapshots).toHaveBeenCalledTimes(1);
    expect(retireClient).not.toHaveBeenCalled();
  });

  it.each([
    [false, "current-profile"],
    [true, "current-profile"],
    [true, null],
  ] as const)(
    "keeps the replacement cache when a legacy profile is rejected (delayed: %s, profile: %s)",
    (delayed, resolved) => {
      window.history.replaceState({}, "", "/chat");
      const { scope } = seedBootRecord({ profileId: "legacy-profile" });
      const clearSnapshots = vi.spyOn(snapshots, "clearStoredChatSnapshots").mockResolvedValue();
      let profile: string | null | undefined = delayed ? undefined : resolved;
      const { publish } = captureRecoveryAccount(() => ({ scope: "current-account", profile }));
      const runtime = bootstrapApplication();
      expect(runtime.warmBoot).toBe(true);
      publish("connected");
      if (delayed) {
        expect(runtime.warmBoot).toBe(true);
        profile = resolved;
        publish("connected");
      }
      expect(runtime.warmBoot).toBe(false);
      expect(localStorage.getItem(BOOT_RECORD_PREFIX + scope)).toBeNull();
      expect(clearSnapshots).not.toHaveBeenCalled();
    },
  );

  it.each([false, true])(
    "keeps the chat and peer sign-in on a same-account profile refresh (legacy: %s)",
    (legacy) => {
      window.history.replaceState({}, "", "/chat");
      const record = seedBootRecord({
        recoveryScope: legacy ? undefined : "shared-scope",
        profileId: "profile-a",
      });
      const { scope } = record;
      const clearSnapshots = vi.spyOn(snapshots, "clearStoredChatSnapshots").mockResolvedValue();
      let profile = "profile-a";
      const { publish, retireClient } = captureRecoveryAccount(() => ({
        scope: "shared-scope",
        profile,
      }));
      const runtime = bootstrapApplication();
      publish("connected");
      expect(runtime.warmBoot).toBe(true);
      publish("reconnecting");
      profile = "profile-b";
      const key = BOOT_RECORD_PREFIX + scope;
      const peer = JSON.stringify(legacy ? record : { ...record, profileId: profile });
      if (!legacy) {
        localStorage.setItem(key, peer);
      }
      publish("connected");
      publish("connected");
      expect(localStorage.getItem(key)).toBe(peer);
      expect(clearSnapshots).not.toHaveBeenCalled();
      expect(runtime.warmBoot).toBe(true);
      expect(retireClient).not.toHaveBeenCalled();
      localStorage.removeItem(key);
      window.dispatchEvent(new StorageEvent("storage", { key, oldValue: peer, newValue: null }));
      expect(retireClient).toHaveBeenCalledOnce();
    },
  );
});

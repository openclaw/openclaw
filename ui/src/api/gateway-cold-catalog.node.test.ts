import { beforeEach, expect, it, vi } from "vitest";
import {
  projectHelloFeatures,
  takeHelloFeatureCatalogOffer,
} from "../../../src/gateway/server/ws-connection/hello-feature-catalog.js";
import { clearBootRecords, persistBootRecord, resolveBootRecordAuth } from "../app/boot-record.ts";
import {
  createGatewayCredentials,
  readCredentialBootRecord,
} from "../app/gateway-store.credentials.ts";
import {
  isGatewayCapabilityAdvertised,
  isGatewayMethodAdvertised,
} from "../lib/gateway-methods.ts";
import { gatewaySuccessFrame } from "../test-helpers/gateway-frames.test-support.ts";
import { createStorageMock } from "../test-helpers/storage.ts";
import { useHandshakeHarness } from "./gateway-handshake.test-support.ts";
import { getLatestWebSocket, stubWindowGlobals } from "./gateway-socket.test-support.ts";
import type { GatewayBrowserClientOptions } from "./gateway.ts";

const webCrypto = crypto;
const createClient = useHandshakeHarness({ randomUUID: () => "request", subtle: crypto.subtle });
const url = "wss://gateway.example.test/team";
const origin = "https://ui.example.test";
const owner = "a".repeat(43);
const connection = {
  gatewayUrl: url,
  token: "sample-credential",
  password: "",
  bootstrapToken: "",
};
const auth = { role: "operator", scopes: ["operator.read"], method: "token", recoveryScope: owner };
const catalog = {
  methods: ["chat.history", "models.list"],
  events: ["chat", "models.snapshot"],
  capabilities: ["session-scoped-model-catalog"],
};
const target = { agentId: "main", sessionKey: "agent:main:dashboard:sample" };
const challenge = ["model-catalog-snapshot", "model-catalog-revision"];

beforeEach(() => {
  vi.stubGlobal("location", new URL(origin));
});

async function boot() {
  persistBootRecord({
    version: 2,
    ...resolveBootRecordAuth(auth, connection.token)!,
    recoveryScope: owner,
    savedAt: Date.now(),
    scope: url,
    profileId: null,
    agents: { defaultId: "main", mainKey: "main", scope: "per-sender", agents: [] },
    groups: [],
    sectionOrder: [],
  });
  await vi.advanceTimersByTimeAsync(501);
}

async function open(
  options: Partial<GatewayBrowserClientOptions> = {},
  caps = challenge,
  fresh = false,
) {
  const { GatewayBrowserClient } = await import("./gateway.ts");
  const create = fresh
    ? (settings: GatewayBrowserClientOptions) => new GatewayBrowserClient(settings)
    : createClient;
  const client = create({
    ...createGatewayCredentials(true).prepare(connection, false, null),
    modelCatalog: target,
    ...options,
  });
  client.start();
  const ws = getLatestWebSocket();
  ws.emitOpen();
  ws.emitConnectChallenge({ nonce: "challenge", ts: 1_800_000_000_000, capabilities: caps });
  await client.connectSent;
  const frame: { id: string; params: Parameters<typeof takeHelloFeatureCatalogOffer>[0] } =
    JSON.parse(ws.sent[0]!);
  const offered = takeHelloFeatureCatalogOffer(frame.params);
  async function reply(
    features = projectHelloFeatures(offered, catalog),
    identity: unknown = auth,
  ) {
    ws.emitMessage(
      gatewaySuccessFrame(frame.id, {
        type: "hello-ok",
        protocol: 4,
        auth: identity,
        features,
        snapshot: { presence: [{ host: "private.example.test" }] },
        pluginSurfaceUrls: { hidden: "https://private.example.test" },
        policy: { tickIntervalMs: 30_000, maxPayload: 1_000_000 },
      }),
    );
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(0);
    return features;
  }
  return { client, offered, ws, reply, params: frame.params };
}

async function seed() {
  const first = await open();
  expect(first.offered).toBe("");
  const full = await first.reply();
  first.client.stop();
  await boot();
  return full;
}

it("offers only the stored, verified feature revision on the first connect after a cold reopen", async () => {
  const full = await seed();
  const next = await open();
  expect(next.client.hello).toBeNull();
  expect(next.offered).toBe(full.catalogRevision);
  expect(next.params.knownModelCatalogRevision).toBeUndefined();
  expect(next.params.modelCatalog).toEqual(target);
  expect((await next.reply()).catalogUnchanged).toBe(true);
  expect(next.client.hello?.features).toEqual(full);
  expect(isGatewayMethodAdvertised(next.client, "models.list")).toBe(true);
  expect(isGatewayCapabilityAdvertised(next.client, "session-scoped-model-catalog")).toBe(true);
});

function saved() {
  const key = Array.from({ length: localStorage.length }, (_, index) =>
    localStorage.key(index),
  ).find((candidate) => candidate?.startsWith("openclaw.control.helloFeatures."));
  if (!key) {
    throw new Error("expected storage after admitted full hello");
  }
  const record: { owner: string; features: typeof catalog; savedAt: number } = JSON.parse(
    localStorage.getItem(key)!,
  );
  return { key, record };
}

it("retains only bounded feature identifiers, never authentication, plugin URLs or presence", async () => {
  const full = await seed();
  const { key, record } = saved();
  expect(record).toEqual({
    owner,
    binding: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
    savedAt: expect.any(Number),
    features: full,
  });
  expect(key).toMatch(/^openclaw[.]control[.]helloFeatures[.]v1:[A-Za-z0-9_-]{43}$/);
  const next = await open();
  const unsafe = projectHelloFeatures(next.offered, {
    ...catalog,
    methods: ["https://private.example.test/path"],
  });
  await next.reply(unsafe);
  expect(localStorage.getItem(key)).toBeNull();
});

it("isolates browser origins, exact gateway endpoints, principals and clients without evicting the original", async () => {
  const full = await seed();
  for (const options of [
    { url: url + "/another" },
    { url: url + "/" },
    { url: url + "?route=sample" },
    { url: "wss://another.example.test/team" },
    { url: "wss://user@gateway.example.test/team" },
    { offlineRecoveryScope: "b".repeat(43) },
    { offlineRecoveryScope: undefined },
    { token: "changed-after-boot" },
    { scopes: ["operator.sessions.read"] },
    { clientBuildId: "different" },
    { clientVersion: "changed" },
    createGatewayCredentials(true).prepare({ ...connection, token: "other" }, false, null),
  ]) {
    const next = await open(options);
    expect(next.offered).toBe("");
    next.client.stop();
  }
  vi.stubGlobal("location", new URL("https://other.example.test"));
  expect((await open()).offered).toBe("");
  vi.stubGlobal("location", new URL(origin));
  expect((await open()).offered).toBe(full.catalogRevision);
});

it("isolates a real account switch across single-slot eviction and full fallback", async () => {
  const aFull = await seed();
  const { key, record: aRecord } = saved();
  expect(aRecord.owner).toBe(owner);
  expect(aRecord.features).toEqual(aFull);

  const bOwner = "b".repeat(43);
  const bAuth = { ...auth, recoveryScope: bOwner };
  const bConnection = { ...connection, token: "other-sample-credential" };
  const bCatalog = { ...catalog, methods: ["health"], events: ["tick"] };
  persistBootRecord({
    version: 2,
    ...resolveBootRecordAuth(bAuth, bConnection.token)!,
    recoveryScope: bOwner,
    savedAt: Date.now(),
    scope: url,
    profileId: null,
    agents: { defaultId: "main", mainKey: "main", scope: "per-sender", agents: [] },
    groups: [],
    sectionOrder: [],
  });
  await vi.advanceTimersByTimeAsync(501);

  const bOptions = () => createGatewayCredentials(true).prepare(bConnection, false, null);
  const bFirst = await open(bOptions());
  expect(bFirst.offered).toBe("");
  expect(bFirst.client.hello).toBeNull();
  const bFull = await bFirst.reply(projectHelloFeatures(bFirst.offered, bCatalog), bAuth);
  expect(bFull.catalogUnchanged).not.toBe(true);
  expect(bFull.catalogRevision).not.toBe(aFull.catalogRevision);
  expect(bFirst.client.hello?.features).toEqual(bFull);
  expect(saved()).toMatchObject({ key, record: { owner: bOwner, features: bFull } });
  bFirst.client.stop();

  const bReopen = await open(bOptions());
  expect(bReopen.offered).toBe(bFull.catalogRevision);
  expect(
    (await bReopen.reply(projectHelloFeatures(bReopen.offered, bCatalog), bAuth)).catalogUnchanged,
  ).toBe(true);
  expect(bReopen.client.hello?.features).toEqual(bFull);
  bReopen.client.stop();

  await boot();
  const aReturn = await open();
  expect(aReturn.offered).toBe("");
  expect(aReturn.client.hello).toBeNull();
  expect(saved()).toMatchObject({ key, record: { owner: bOwner, features: bFull } });
  const aReturnedFull = await aReturn.reply();
  expect(aReturnedFull.catalogUnchanged).not.toBe(true);
  expect(aReturnedFull).toEqual(aFull);
  expect(aReturn.client.hello?.features).toEqual(aFull);
  expect(saved()).toMatchObject({ key, record: { owner, features: aFull } });
});

it("keeps separate saved projections when switching endpoints and returning", async () => {
  const primaryFull = await seed();
  const { key: primaryKey, record: primaryRecord } = saved();
  const otherUrl = `${url}/another`;
  const otherConnection = { ...connection, gatewayUrl: otherUrl };
  const otherCatalog = { ...catalog, methods: ["health"], events: ["tick"] };
  const otherOptions = () => createGatewayCredentials(true).prepare(otherConnection, false, null);
  const otherFirst = await open(otherOptions());
  expect(otherFirst.offered).toBe("");
  const otherFull = await otherFirst.reply(projectHelloFeatures(otherFirst.offered, otherCatalog));
  expect(otherFull.catalogUnchanged).not.toBe(true);
  expect(otherFull.catalogRevision).not.toBe(primaryFull.catalogRevision);
  expect(otherFirst.client.hello?.features).toEqual(otherFull);
  expect(JSON.parse(localStorage.getItem(primaryKey)!)).toEqual(primaryRecord);
  const otherKey = Array.from({ length: localStorage.length }, (_, index) =>
    localStorage.key(index),
  ).find((key) => key?.startsWith("openclaw.control.helloFeatures.") && key !== primaryKey);
  expect(otherKey).toBeDefined();
  expect(JSON.parse(localStorage.getItem(otherKey!)!)).toMatchObject({
    owner,
    features: otherFull,
  });
  otherFirst.client.stop();

  persistBootRecord({
    version: 2,
    ...resolveBootRecordAuth(auth, otherConnection.token)!,
    recoveryScope: owner,
    savedAt: Date.now(),
    scope: otherUrl,
    profileId: null,
    agents: { defaultId: "main", mainKey: "main", scope: "per-sender", agents: [] },
    groups: [],
    sectionOrder: [],
  });
  await vi.advanceTimersByTimeAsync(501);
  const otherReopen = await open(otherOptions());
  expect(otherReopen.offered).toBe(otherFull.catalogRevision);
  expect(
    (await otherReopen.reply(projectHelloFeatures(otherReopen.offered, otherCatalog)))
      .catalogUnchanged,
  ).toBe(true);
  expect(otherReopen.client.hello?.features).toEqual(otherFull);
  otherReopen.client.stop();

  const primaryReturn = await open();
  expect(primaryReturn.offered).toBe(primaryFull.catalogRevision);
  expect((await primaryReturn.reply()).catalogUnchanged).toBe(true);
  expect(primaryReturn.client.hello?.features).toEqual(primaryFull);
});

it("rejects malformed, expired, oversized and digest-inconsistent records before sending any revision", async () => {
  await seed();
  const { key, record } = saved();
  for (const raw of [
    "{",
    " ".repeat(65536) + JSON.stringify(record),
    JSON.stringify({ ...record, savedAt: 0 }),
    JSON.stringify({ ...record, version: 0 }),
    JSON.stringify({ ...record, features: { ...record.features, catalogUnchanged: true } }),
    JSON.stringify({ ...record, savedAt: Date.now() + 50000 }),
    JSON.stringify({ ...record, features: { ...record.features, methods: null } }),
    JSON.stringify({
      ...record,
      features: { ...record.features, capabilities: ["not-advertised"] },
    }),
    JSON.stringify({ ...record, features: { ...record.features, events: [] } }),
    JSON.stringify({ ...record, features: { ...record.features, methods: ["added"] } }),
    JSON.stringify({
      ...record,
      features: { ...record.features, catalogRevision: "b".repeat(43) },
    }),
  ]) {
    localStorage.setItem(key, raw);
    const next = await open();
    expect(next.offered).toBe("");
    next.client.stop();
  }
});

it("does not use or overwrite storage on incognito connections", async () => {
  await seed();
  const { key, record } = saved();
  const next = await open({
    modelCatalog: { ...target, sessionKey: "agent:main:dashboard:incognito-sample" },
  });
  expect(next.offered).toBe("");
  await next.reply(projectHelloFeatures(next.offered, { ...catalog, methods: ["private"] }));
  expect(JSON.parse(localStorage.getItem(key)!)).toEqual(record);
});

it.each(["account", "guest", "no-proof", "revision", "invalid-echo"])(
  "rejects %s mismatch before publishing capabilities and retries full",
  async (kind) => {
    const full = await seed();
    const onHello = vi.fn();
    const next = await open({ onHello });
    expect(next.offered).toBe(full.catalogRevision);
    const identity =
      kind === "guest"
        ? { ...auth, scopes: ["operator.sessions.read"], sessionCap: "view" }
        : kind === "account"
          ? { ...auth, recoveryScope: "b".repeat(43) }
          : kind === "no-proof"
            ? null
            : auth;
    await next.reply(
      {
        ...projectHelloFeatures(next.offered, catalog),
        ...(kind === "revision" ? { catalogRevision: "b".repeat(43) } : {}),
        ...(kind === "invalid-echo" ? { methods: ["unexpected"] } : {}),
      },
      identity,
    );
    expect(onHello).not.toHaveBeenCalled();
    expect(next.client.hello).toBeNull();
    expect(next.ws.lastClose).not.toBeNull();
    next.ws.emitClose(next.ws.lastClose!.code, next.ws.lastClose!.reason);
    await vi.advanceTimersByTimeAsync(2_000);
    const retry = getLatestWebSocket();
    expect(retry).not.toBe(next.ws);
    retry.emitOpen();
    retry.emitConnectChallenge({ nonce: "retry", ts: 1_800_000_000_000, capabilities: challenge });
    await next.client.connectSent;
    const frame: { id: string; params: Parameters<typeof takeHelloFeatureCatalogOffer>[0] } =
      JSON.parse(retry.sent[0]!);
    expect(takeHelloFeatureCatalogOffer(frame.params)).toBeUndefined();
    retry.emitMessage(
      gatewaySuccessFrame(frame.id, { type: "hello-ok", protocol: 4, auth, features: catalog }),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(next.client.hello?.features).toEqual(catalog);
  },
);

it.each(["view", "none"] as const)(
  "rejects a cold compact restore when the current authenticated cap is %s, then retries full",
  async (sessionCap) => {
    const full = await seed();
    const { key } = saved();
    const onHello = vi.fn();
    const next = await open({ onHello });
    expect(next.offered).toBe(full.catalogRevision);
    const identity = { ...auth, sessionCap };
    await next.reply(projectHelloFeatures(next.offered, catalog), identity);
    expect(onHello).not.toHaveBeenCalled();
    expect(next.client.hello).toBeNull();
    expect(localStorage.getItem(key)).toBeNull();
    expect(next.ws.lastClose).not.toBeNull();
    next.ws.emitClose(next.ws.lastClose!.code, next.ws.lastClose!.reason);
    await vi.advanceTimersByTimeAsync(2_000);
    const retry = getLatestWebSocket();
    retry.emitOpen();
    retry.emitConnectChallenge({ nonce: "retry", ts: 1_800_000_000_000, capabilities: challenge });
    await next.client.connectSent;
    const frame: { id: string; params: Parameters<typeof takeHelloFeatureCatalogOffer>[0] } =
      JSON.parse(retry.sent[0]!);
    expect(takeHelloFeatureCatalogOffer(frame.params)).toBeUndefined();
    retry.emitMessage(
      gatewaySuccessFrame(frame.id, {
        type: "hello-ok",
        protocol: 4,
        auth: identity,
        features: full,
      }),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(next.client.hello?.features).toEqual(full);
    expect(localStorage.getItem(key)).toBeNull();
  },
);

it.each(["view", "none"] as const)(
  "does not persist a full hello when the current authenticated cap is %s",
  async (sessionCap) => {
    const full = await seed();
    const { key } = saved();
    const next = await open();
    expect(next.offered).toBe(full.catalogRevision);
    const changed = projectHelloFeatures(next.offered, { ...catalog, methods: ["health"] });
    await next.reply(changed, { ...auth, sessionCap });
    expect(next.client.hello?.features).toEqual(changed);
    expect(localStorage.getItem(key)).toBeNull();
    next.ws.emitClose(1006, "connection lost");
    await vi.advanceTimersByTimeAsync(2_000);
    const reconnect = getLatestWebSocket();
    expect(reconnect).not.toBe(next.ws);
    reconnect.emitOpen();
    reconnect.emitConnectChallenge({
      nonce: "reconnect",
      ts: 1_800_000_000_000,
      capabilities: challenge,
    });
    await next.client.connectSent;
    const frame: { id: string; params: Parameters<typeof takeHelloFeatureCatalogOffer>[0] } =
      JSON.parse(reconnect.sent[0]!);
    const offered = takeHelloFeatureCatalogOffer(frame.params);
    expect(offered).toBe(changed.catalogRevision);
    reconnect.emitMessage(
      gatewaySuccessFrame(frame.id, {
        type: "hello-ok",
        protocol: 4,
        auth: { ...auth, sessionCap },
        features: projectHelloFeatures(offered, { ...catalog, methods: ["health"] }),
      }),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(next.client.hello?.features).toEqual(changed);
    const cold = await open();
    expect(cold.offered).toBe("");
  },
);

it("persists and restores features without Uint8Array.prototype.toBase64", async () => {
  const original = Uint8Array;
  class Uint8ArrayWithoutBase64 extends Uint8Array {}
  Object.defineProperty(Uint8ArrayWithoutBase64.prototype, "toBase64", { value: undefined });
  vi.stubGlobal("Uint8Array", Uint8ArrayWithoutBase64);
  try {
    const full = await seed();
    const next = await open();
    expect(next.offered).toBe(full.catalogRevision);
    await next.reply();
    expect(next.client.hello?.features).toEqual(full);
  } finally {
    vi.stubGlobal("Uint8Array", original);
  }
});

it("uses a changed full catalog immediately, then retires it on a legacy reply", async () => {
  const old = await seed();
  const next = await open();
  const changed = projectHelloFeatures(next.offered, { ...catalog, methods: ["health"] });
  expect(changed.catalogRevision).not.toBe(old.catalogRevision);
  await next.reply(changed);
  expect(isGatewayMethodAdvertised(next.client, "models.list")).toBe(false);
  const legacy = await open();
  expect(legacy.offered).toBe(changed.catalogRevision);
  await legacy.reply(catalog);
  expect(legacy.client.hello?.features).toEqual(catalog);
  expect((await open()).offered).toBe("");
  const oldPeer = await open({}, []);
  expect(oldPeer.params.modelCatalog).toBeUndefined();
  expect(oldPeer.offered).toBe("");
});

it("still connects with a full catalog when storage is blocked", async () => {
  await seed();
  const credentials = createGatewayCredentials(true).prepare(connection, false, null);
  const deny = () => {
    throw new Error("storage blocked");
  };
  vi.spyOn(localStorage, "getItem").mockImplementation(deny);
  vi.spyOn(localStorage, "setItem").mockImplementation(deny);
  const next = await open(credentials);
  expect(next.offered).toBe("");
  const full = await next.reply();
  expect(next.client.hello?.features).toEqual(full);
});

it("can restore features on an explicit chat without a model request but never on an incognito route", async () => {
  const full = await seed();
  vi.stubGlobal("location", new URL("/chat/main", origin));
  const next = await open({ modelCatalog: undefined });
  expect(next.offered).toBe(full.catalogRevision);
  expect(next.params.modelCatalog).toBeUndefined();
  await next.reply();
  expect(next.client.hello?.features).toEqual(full);
  vi.stubGlobal("location", new URL("/chat/main/dashboard/incognito-sample", origin));
  expect((await open({ modelCatalog: undefined })).offered).toBe("");
});

it.each([
  { ...auth, method: "none" },
  { ...auth, recoveryScope: undefined },
  { ...auth, scopes: [] },
  { ...auth, scopes: ["operator.sessions.read"], sessionCap: "view" },
])("does not seed from an unbound or restricted full hello", async (identity) => {
  const next = await open();
  await next.reply(undefined, identity);
  await boot();
  expect((await open()).offered).toBe("");
});

it("does not trust the stored owner alone after the boot record is retired", async () => {
  await seed();
  const options = createGatewayCredentials(true).prepare(connection, false, null);
  expect(options.offlineRecoveryScope).toBe(owner);
  clearBootRecords(url, { recoveryScope: owner });
  expect(readCredentialBootRecord(connection)).toBeNull();
  expect(saved().record.owner).toBe(owner);
  expect((await open(options)).offered).toBe("");
});

it("restores across a fresh module graph from serialized storage, not after a device replacement", async () => {
  const full = await seed();
  const storage = createStorageMock();
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i)!;
    storage.setItem(key, localStorage.getItem(key)!);
  }
  localStorage.clear();
  vi.stubGlobal("localStorage", storage);
  stubWindowGlobals(storage);
  vi.stubGlobal("window", Object.assign(new EventTarget(), window));
  vi.resetModules();
  const cold = await open({}, challenge, true);
  try {
    expect(cold.offered).toBe(full.catalogRevision);
    await cold.reply();
    expect(cold.client.hello?.features).toEqual(full);
  } finally {
    cold.client.stop();
  }
  vi.stubGlobal("crypto", webCrypto);
  const replaced = await open({}, challenge, true);
  try {
    expect(replaced.params.device?.id).toBeTruthy();
    expect(replaced.offered).toBe("");
  } finally {
    replaced.client.stop();
  }
});

it("never offers a cold model revision when reusing features without model rows", async () => {
  const full = await seed();
  const next = await open({ knownModelCatalogRevision: "" });
  expect(next.offered).toBe(full.catalogRevision);
  expect(next.params.modelCatalog).toEqual(target);
  expect(next.params.knownModelCatalogRevision).toBe("");
  await next.reply();
  expect(next.client.hello?.features).toEqual(full);
});

it("falls back to a full hello if restoring a saved feature list stalls", async () => {
  const full = await seed();
  const loading = Promise.withResolvers<void>();
  const requested = Promise.withResolvers<void>();
  vi.doMock("./gateway-hello-feature-catalog.ts", async (original) => {
    requested.resolve();
    await loading.promise;
    return original();
  });
  try {
    const opening = open();
    await requested.promise;
    const ws = getLatestWebSocket();
    expect(ws.sent).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(100);
    const next = await opening;
    expect(next.offered).toBe("");
    const changed = projectHelloFeatures(next.offered, { ...catalog, methods: ["health"] });
    expect(changed.catalogRevision).not.toBe(full.catalogRevision);
    loading.resolve();
    await next.reply(changed);
    expect(next.client.hello?.features).toEqual(changed);
  } finally {
    loading.resolve();
    vi.doUnmock("./gateway-hello-feature-catalog.ts");
  }
});

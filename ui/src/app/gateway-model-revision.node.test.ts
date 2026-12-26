import { execFileSync } from "node:child_process";
import { basename, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { GatewayBrowserClient, type GatewayHelloOk } from "../api/gateway.ts";
import { clearModelCatalogCache } from "../lib/model-catalog-cache.ts";
import { loadModelCatalog, peekModelCatalog } from "../lib/model-catalog-store.ts";
import { createApplicationGatewaySnapshot } from "../test-helpers/application-context-fixtures.ts";
import { createStorageMock } from "../test-helpers/storage.ts";
import { readModelRevision } from "./gateway-model-revision.ts";
import { createGatewayMetadataObserver } from "./gateway-observers.ts";

const gateway = "wss://gateway.example.test/team";
const principal = "a".repeat(43);
const revision = "b".repeat(43);
const selected = { agentId: "main", sessionKey: "agent:main:dashboard:sample" };
const sample = { models: [{ id: "private-model", name: "Private model", provider: "example" }] };

beforeEach(() => {
  vi.stubGlobal("location", new URL("https://ui.example.test/"));
  vi.stubGlobal("localStorage", createStorageMock());
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function open({
  owner = principal,
  url = gateway,
  target = selected,
  method = "token",
  scopes = ["operator.read"],
  sessionCap,
}: {
  owner?: string;
  url?: string;
  target?: typeof selected;
  method?: NonNullable<GatewayHelloOk["auth"]>["method"];
  scopes?: string[];
  sessionCap?: NonNullable<GatewayHelloOk["auth"]>["sessionCap"];
} = {}) {
  const client = new GatewayBrowserClient({ url, offlineRecoveryScope: owner });
  const request = vi.spyOn(client, "request").mockResolvedValue({ models: [] });
  const observer = createGatewayMetadataObserver(() => true);
  const previous = createApplicationGatewaySnapshot({ client, phase: "connecting", hello: null });
  observer.captureTarget(target);
  const hint = observer.knownRevision(client) || readModelRevision(client, target);
  const auth = { role: "operator", method, scopes, recoveryScope: owner, sessionCap };
  const hello: GatewayHelloOk = { type: "hello-ok", protocol: 4, auth };
  vi.spyOn(client, "auth", "get").mockReturnValue(auth);
  const host = createApplicationGatewaySnapshot({ client, phase: "connected", hello });
  observer.synchronize(previous, host);
  onTestFinished(() => clearModelCatalogCache(client));
  const publish = (payload: object) =>
    observer.receive(
      {
        type: "event",
        event: "models.snapshot",
        payload: { target, scope: target, ...payload },
      },
      host,
    );
  return { client, request, publish, hint };
}

async function seed(options?: Parameters<typeof open>[0]) {
  const first = open(options);
  expect(first.hint).toBe("");
  expect(first.publish({ catalog: sample, revision })).toBeDefined();
  await vi.dynamicImportSettled();
}

it("offers a scoped model revision from a fresh application without promoting stored model data", async () => {
  await seed();
  expect(localStorage.length).toBe(1);
  const key = localStorage.key(0) ?? "";
  const raw = key + localStorage.getItem(key);
  for (const field of [principal, gateway, selected.sessionKey, "private-model", "Private model"]) {
    expect(raw).not.toContain(field);
  }
  const cold = open();
  expect(cold.hint).toBe(revision);
  expect(cold.publish({ unchanged: true, revision })).toBeUndefined();
  expect(peekModelCatalog(cold.client, selected)).toBeUndefined();
  expect(cold.request).not.toHaveBeenCalled();
  await expect(loadModelCatalog(cold.client, selected)).resolves.toEqual({ models: [] });
  expect(cold.request).toHaveBeenCalledExactlyOnceWith("models.list", {
    ...selected,
    view: "configured",
  });
});

it("retains a scoped revision when URL.parse is unavailable", async () => {
  vi.stubGlobal(
    "URL",
    new Proxy(URL, {
      get(target, property, receiver) {
        return property === "parse" ? undefined : Reflect.get(target, property, receiver);
      },
    }),
  );
  await seed();
  expect(localStorage.length).toBe(1);
  expect(open().hint).toBe(revision);
  expect(open({ owner: "d".repeat(43) }).hint).toBe("");
  expect(open({ url: gateway + "?route=other" }).hint).toBe("");
});

it("retains a scoped revision when native byte-to-hex is unavailable at initialization", () => {
  const root = resolve(process.cwd(), basename(process.cwd()) === "ui" ? ".." : ".");
  const output = execFileSync(
    process.execPath,
    [
      "--import",
      resolve(root, "scripts/tsx.mjs"),
      "--input-type=module",
      "--eval",
      `
        Reflect.deleteProperty(Uint8Array.prototype, "toHex");
        const { readModelRevision, saveModelRevision } = await import(process.argv[1]);
        const store = new Map();
        globalThis.location = new URL("https://ui.example.test/");
        Object.defineProperty(globalThis, "localStorage", {
          configurable: true,
          value: {
            getItem: (key) => store.get(key) ?? null,
            setItem: (key, value) => store.set(key, value),
          },
        });
        const owner = "a".repeat(43);
        const revision = "b".repeat(43);
        const client = {
          gatewayUrl: "wss://gateway.example.test/team",
          offlineRecoveryScope: owner,
          auth: { role: "operator", method: "token", scopes: ["operator.read"], recoveryScope: owner },
        };
        const target = { agentId: "main", sessionKey: "agent:main:dashboard:sample" };
        saveModelRevision(client, target, revision);
        console.log(JSON.stringify({ native: typeof Uint8Array.prototype.toHex, count: store.size, hint: readModelRevision(client, target) }));
      `,
      pathToFileURL(resolve(root, "ui/src/app/gateway-model-revision.ts")).href,
    ],
    { cwd: root, encoding: "utf8", timeout: 30_000 },
  );
  expect(JSON.parse(output)).toEqual({ native: "undefined", count: 1, hint: revision });
});

it.each([
  { scope: "account", options: { owner: "d".repeat(43) }, target: selected },
  {
    scope: "target",
    options: { target: { ...selected, sessionKey: "agent:main:dashboard:other" } },
    target: { ...selected, sessionKey: "agent:main:dashboard:other" },
  },
  { scope: "endpoint", options: { url: gateway + "/other" }, target: selected },
])("falls back to a full catalog after switching $scope", async ({ options, target }) => {
  await seed();
  const other = open(options);
  expect(other.hint).toBe("");
  expect(peekModelCatalog(other.client, target)).toBeUndefined();
  const otherRevision = "c".repeat(43);
  const otherCatalog = {
    models: [{ id: "other-model", name: "Other model", provider: "example" }],
  };
  expect(other.publish({ catalog: otherCatalog, revision: otherRevision })).toBeDefined();
  expect(peekModelCatalog(other.client, target)).toEqual(otherCatalog);
  await vi.dynamicImportSettled();
  expect(open(options).hint).toBe(otherRevision);

  const reopened = open();
  expect(reopened.hint).toBe("");
  expect(peekModelCatalog(reopened.client, selected)).toBeUndefined();
  expect(reopened.publish({ catalog: sample, revision })).toBeDefined();
  expect(peekModelCatalog(reopened.client, selected)).toEqual(sample);
});

it.each(["view", "none"] as const)(
  "retains an admitted snapshot when the authenticated session cap is %s",
  async (sessionCap) => {
    await seed({ sessionCap });
    expect(open({ sessionCap }).hint).toBe(revision);
  },
);

it.each([
  "not a URL",
  "https://gateway.example.test/team",
  "wss://user:password@gateway.example.test/team",
  gateway + "?route=private",
  gateway + "#private",
])("does not retain a revision for an unsafe gateway URL: %s", async (url) => {
  await seed({ url });
  expect(localStorage.length).toBe(0);
  expect(open({ url }).hint).toBe("");
});

it("replaces a stale revision only after the full new scoped snapshot publishes", async () => {
  await seed();
  const cold = open();
  expect(cold.hint).toBe(revision);
  const next = "c".repeat(43);
  cold.publish({ revision: next, catalog: { models: [] } });
  expect(peekModelCatalog(cold.client, selected)).toEqual({ models: [] });
  await vi.dynamicImportSettled();
  expect(open().hint).toBe(next);
});

it("does not offer a revision across browser origins, endpoints, accounts or targets", async () => {
  await seed();
  expect(open().hint).toBe(revision);
  expect(open({ owner: "d".repeat(43) }).hint).toBe("");
  expect(open({ owner: "" }).hint).toBe("");
  expect(open({ url: gateway + "/other" }).hint).toBe("");
  expect(open({ url: gateway + "?route=other" }).hint).toBe("");
  expect(open({ target: { ...selected, sessionKey: "agent:main:other" } }).hint).toBe("");
  expect(open({ target: { ...selected, agentId: "other" } }).hint).toBe("");
  vi.stubGlobal("location", new URL("https://another.example.test/"));
  expect(open().hint).toBe("");
});

it("never retains private session, ambiguous principal or query-bearing connection receipts", async () => {
  await seed({ target: { ...selected, sessionKey: "agent:main:dashboard:incognito-sample" } });
  await seed({ owner: "" });
  await seed({ method: "trusted-proxy" });
  await seed({ url: gateway + "?route=private" });
  expect(localStorage.length).toBe(0);
});

it("keeps full snapshots available when storage is blocked or a receipt is corrupted", async () => {
  await seed();
  const key = localStorage.key(0) ?? "";
  const stored = localStorage.getItem(key) ?? "";
  expect(stored).toContain(revision);
  localStorage.setItem(key, stored.replace(revision, "e".repeat(43)));
  expect(open().hint).toBe("");
  vi.spyOn(localStorage, "getItem").mockImplementation(() => {
    throw new Error("blocked");
  });
  vi.spyOn(localStorage, "setItem").mockImplementation(() => {
    throw new Error("blocked");
  });
  await seed();
});

it("expires a cold model hint and rejects mismatched snapshot targets", async () => {
  vi.useFakeTimers();
  const first = open();
  first.publish({ target: { agentId: "other" }, revision, catalog: sample });
  expect(localStorage.length).toBe(0);
  await seed();
  expect(open().hint).toBe(revision);
  vi.setSystemTime(Date.now() + 31 * 86_400_000);
  expect(open().hint).toBe("");
});

it("requires an authenticated operator read grant before retaining a model revision", async () => {
  await seed({ scopes: ["operator.sessions.read"] });
  await seed({ method: "password" });
  expect(localStorage.length).toBe(0);
});

it.each([
  { modelSelectionPolicy: { restricted: true, defaultModel: null } },
  { pendingProviders: ["sample"] },
  { refreshFailed: true },
])(
  "keeps a full handshake after a restricted or incomplete model publication: %j",
  async (fields) => {
    const first = open();
    first.publish({ catalog: { ...sample, ...fields }, revision });
    await vi.dynamicImportSettled();
    expect(open().hint).toBe("");
    expect(localStorage.length).toBe(0);
  },
);

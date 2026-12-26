import { afterEach, expect, it, vi } from "vitest";
import { GatewayBrowserClient, type GatewayHelloOk } from "../api/gateway.ts";
import { clearModelCatalogCache } from "../lib/model-catalog-cache.ts";
import { loadModelCatalog } from "../lib/model-catalog-store.ts";
import { createApplicationGatewaySnapshot } from "../test-helpers/application-context-fixtures.ts";
import { createStorageMock } from "../test-helpers/storage.ts";
import { createGatewayMetadataObserver } from "./gateway-observers.ts";

const gateway = "wss://gateway.example.test/team";
const principal = "a".repeat(43);
const revision = "b".repeat(43);
const selected = { agentId: "main", sessionKey: "agent:main:dashboard:sample" };
const sample = { models: [{ id: "private-model", name: "Private model", provider: "example" }] };

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("publishes a full cold snapshot without persisting a model hint or requesting models.list", async () => {
  vi.stubGlobal("location", new URL("https://ui.example.test/"));
  vi.stubGlobal("localStorage", createStorageMock());
  const client = new GatewayBrowserClient({ url: gateway, offlineRecoveryScope: principal });
  const request = vi.spyOn(client, "request").mockResolvedValue({ models: [] });
  const observer = createGatewayMetadataObserver(() => true);
  const previous = createApplicationGatewaySnapshot({ client, phase: "connecting", hello: null });
  observer.captureTarget(selected);
  expect(observer.knownRevision(client)).toBe("");
  const auth: NonNullable<GatewayHelloOk["auth"]> = {
    role: "operator",
    method: "token",
    scopes: ["operator.read"],
    recoveryScope: principal,
  };
  const hello: GatewayHelloOk = { type: "hello-ok", protocol: 4, auth };
  vi.spyOn(client, "auth", "get").mockReturnValue(auth);
  const host = createApplicationGatewaySnapshot({ client, phase: "connected", hello });
  observer.synchronize(previous, host);
  try {
    expect(
      observer.receive(
        {
          type: "event",
          event: "models.snapshot",
          payload: { target: selected, scope: selected, catalog: sample, revision },
        },
        host,
      ),
    ).toBeDefined();
    await vi.dynamicImportSettled();
    await expect(loadModelCatalog(client, selected)).resolves.toEqual(sample);
    expect(request).not.toHaveBeenCalled();
    expect(localStorage.length).toBe(0);
    observer.close(true);
    observer.captureTarget(selected);
    expect(observer.knownRevision(client)).toBe(revision);
    const fresh = new GatewayBrowserClient({ url: gateway, offlineRecoveryScope: principal });
    observer.captureTarget(selected);
    expect(observer.knownRevision(fresh)).toBe("");
  } finally {
    clearModelCatalogCache(client);
  }
});

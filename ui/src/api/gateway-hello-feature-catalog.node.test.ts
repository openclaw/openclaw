import {
  MIN_CLIENT_PROTOCOL_VERSION,
  PROTOCOL_VERSION,
  type ConnectParams,
} from "@openclaw/gateway-client/browser";
import { describe, expect, it } from "vitest";
import type { GatewayHelloOk } from "./gateway-connect-plan.ts";
import { GatewayHelloFeatureCatalog } from "./gateway-hello-feature-catalog.ts";

function connectParams(caps: string[]): ConnectParams {
  return {
    minProtocol: MIN_CLIENT_PROTOCOL_VERSION,
    maxProtocol: PROTOCOL_VERSION,
    client: { id: "openclaw-control-ui", mode: "webchat", platform: "web", version: "test" },
    caps,
  };
}

describe("browser hello feature catalog", () => {
  const revision = "a".repeat(43);
  const full = { methods: ["chat.history"], events: ["chat"], catalogRevision: revision };
  const compact = (): GatewayHelloOk => ({
    type: "hello-ok",
    protocol: PROTOCOL_VERSION,
    auth: { role: "operator", scopes: ["operator.read"] },
    features: { methods: [], events: [], catalogRevision: revision, catalogUnchanged: true },
  });

  it("hydrates the catalog while keeping current auth and snapshot", () => {
    const cache = new GatewayHelloFeatureCatalog();
    const hello = { ...compact(), features: structuredClone(full) };
    cache.accept(hello, connectParams(cache.offer(undefined)));
    hello.features.methods.push("not-in-hello");
    const next: GatewayHelloOk = {
      ...compact(),
      auth: { role: "operator", scopes: ["operator.sessions.read"] },
      snapshot: { authMode: "token" },
    };
    cache.accept(next, connectParams(cache.offer([])));
    expect(next.features).toEqual(full);
    expect(next.auth).toEqual({ role: "operator", scopes: ["operator.sessions.read"] });
    expect(next.snapshot).toEqual({ authMode: "token" });
  });

  it("rejects unsolicited or unknown compact hellos, then disables catalog negotiation", () => {
    const cache = new GatewayHelloFeatureCatalog();
    cache.accept({ ...compact(), features: full }, connectParams(cache.offer([])));
    expect(() => cache.accept(compact(), connectParams([]))).toThrow(
      "unknown hello feature catalog",
    );
    expect(cache.offer(["other", ...cache.offer(undefined)])).toEqual(["other"]);
  });

  it("does not duplicate negotiation tokens", () => {
    const cache = new GatewayHelloFeatureCatalog();
    cache.accept({ ...compact(), features: full }, connectParams(cache.offer([])));
    const caps = cache.offer(["other"]);
    expect(cache.offer(caps)).toEqual(caps);
  });

  it("clears the cache on receiving a legacy hello", () => {
    const cache = new GatewayHelloFeatureCatalog();
    cache.accept({ ...compact(), features: full }, connectParams(cache.offer([])));
    cache.accept(
      { ...compact(), features: { methods: [], events: [] } },
      connectParams(cache.offer([])),
    );
    expect(cache.offer([])).toHaveLength(1);
  });
});

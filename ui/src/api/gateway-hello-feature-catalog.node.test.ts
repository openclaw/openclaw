import { describe, expect, it } from "vitest";
import type { GatewayHelloOk } from "./gateway-connect-plan.ts";
import { GatewayHelloFeatureCatalog } from "./gateway-hello-feature-catalog.ts";

describe("browser hello feature catalog", () => {
  const revision = "a".repeat(43);
  const full = { methods: ["chat.history"], events: ["chat"], catalogRevision: revision };
  const compact = (): GatewayHelloOk => ({
    ...({} as GatewayHelloOk),
    features: { methods: [], events: [], catalogRevision: revision, catalogUnchanged: true },
  });

  it("hydrates the catalog while keeping current auth and snapshot", () => {
    const cache = new GatewayHelloFeatureCatalog();
    const hello = { ...compact(), features: structuredClone(full) };
    cache.accept(hello, cache.offer(undefined));
    hello.features.methods.push("not-in-hello");
    const next = { ...compact(), snapshot: { authMode: "token" as const } };
    cache.accept(next, cache.offer([]));
    expect(next.features).toEqual(full);
    expect(next.snapshot).toEqual({ authMode: "token" });
  });

  it("rejects unsolicited or unknown compact hellos, then disables catalog negotiation", () => {
    const cache = new GatewayHelloFeatureCatalog();
    cache.accept({ ...compact(), features: full }, cache.offer([]));
    expect(() => cache.accept(compact(), [])).toThrow("unknown hello feature catalog");
    expect(cache.offer(["other", ...cache.offer(undefined)])).toEqual(["other"]);
  });

  it("does not duplicate negotiation tokens", () => {
    const cache = new GatewayHelloFeatureCatalog();
    cache.accept({ ...compact(), features: full }, cache.offer([]));
    const caps = cache.offer(["other"]);
    expect(cache.offer(caps)).toEqual(caps);
  });

  it("clears the cache on receiving a legacy hello", () => {
    const cache = new GatewayHelloFeatureCatalog();
    cache.accept({ ...compact(), features: full }, cache.offer([]));
    cache.accept({ ...compact(), features: { methods: [], events: [] } }, cache.offer([]));
    expect(cache.offer([])).toHaveLength(1);
  });
});

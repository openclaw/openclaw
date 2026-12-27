import { describe, expect, it } from "vitest";
import type { ApplicationGateway, ApplicationGatewaySnapshot } from "./gateway.ts";
import { createPageGateway, subscribeGatewayReconnect } from "./page-gateway.ts";

function hello(scopes: string[]) {
  return {
    type: "hello-ok",
    protocol: 4,
    auth: { role: "operator", scopes, recoveryScope: "account-a" },
    features: { methods: ["sessions.list"] },
    server: { version: "1" },
  } as unknown as NonNullable<ApplicationGatewaySnapshot["hello"]>;
}

function sourceGateway() {
  const listeners = new Set<(snapshot: ApplicationGatewaySnapshot) => void>();
  const client = {} as NonNullable<ApplicationGatewaySnapshot["client"]>;
  let snapshot = {
    client,
    phase: "connected",
    hello: hello(["operator.read"]),
  } as ApplicationGatewaySnapshot;
  const gateway = {
    connectionRevision: 0,
    get snapshot() {
      return snapshot;
    },
    subscribe(listener: (next: ApplicationGatewaySnapshot) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as ApplicationGateway;
  const publish = (patch: Partial<ApplicationGatewaySnapshot>) => {
    snapshot = { ...snapshot, ...patch };
    listeners.forEach((listener) => listener(snapshot));
  };
  return { gateway, publish };
}

describe("page gateway", () => {
  it("holds the connected page through a reconnect of the same person and announces the return", () => {
    const { gateway, publish } = sourceGateway();
    const page = createPageGateway(gateway);
    const phases: string[] = [];
    let reconnects = 0;
    page.subscribe((snapshot) => phases.push(snapshot.phase));
    subscribeGatewayReconnect(page, () => (reconnects += 1));

    publish({ phase: "reconnecting" });
    expect(page.snapshot.phase).toBe("connected");
    publish({ phase: "connected", hello: hello(["operator.read"]) });

    expect(phases).toEqual(["connected"]);
    expect(reconnects).toBe(1);
  });

  it.each([
    ["access is lost", { phase: "reconnecting", accessLost: true }],
    ["the person loses a scope", { phase: "connected", hello: hello([]) }],
  ] as const)("passes the change through when %s", (_, patch) => {
    const { gateway, publish } = sourceGateway();
    const page = createPageGateway(gateway);
    let reconnects = 0;
    subscribeGatewayReconnect(page, () => (reconnects += 1));

    if (patch.phase === "connected") {
      publish({ phase: "reconnecting" });
    }
    publish(patch);

    expect(page.snapshot.phase).toBe(patch.phase);
    expect(page.snapshot.hello?.auth?.scopes).toEqual(
      patch.phase === "connected" ? [] : ["operator.read"],
    );
    expect(reconnects).toBe(0);
  });
});

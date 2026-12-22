import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import type { HelloOk } from "../../packages/gateway-protocol/src/schema/frames.js";
import { closeGatewayTestWebSocket } from "../../test/helpers/gateway-websocket.js";
import {
  connectReq,
  installGatewayTestHooks,
  openWs,
  withGatewayServer,
} from "./server.auth.test-helpers.js";

installGatewayTestHooks({ scope: "suite" });

it("confirms only identical feature lists when reconnecting with fewer operator scopes", async () => {
  await withGatewayServer(async ({ port }) => {
    const cap = "hello-feature-catalog-v1";
    const connect = async (scopes: string[], revision?: string) => {
      const ws = await openWs(port);
      try {
        const res = await connectReq(ws, {
          scopes,
          caps: revision ? [cap, cap + ":" + revision] : [cap],
        });
        expect(res.ok).toBe(true);
        return res.payload as HelloOk;
      } finally {
        await closeGatewayTestWebSocket(ws);
      }
    };
    const initial = await connect(["operator.read", "operator.write"]);
    const { methods, events, capabilities, catalogRevision } = initial.features;
    const repeat = await connect(["operator.read"], catalogRevision);
    expect(initial.auth.scopes).toContain("operator.write");
    expect(repeat.auth.scopes).toEqual(["operator.read"]);
    expect(repeat.server.connId).not.toBe(initial.server.connId);
    expect(repeat.snapshot).toBeDefined();
    expect(repeat.policy.tickIntervalMs).toBeGreaterThan(0);
    expect(repeat.features.catalogUnchanged).toBe(true);
    expect(catalogRevision).toBe(
      createHash("sha256")
        .update(JSON.stringify([methods, events, capabilities]))
        .digest("base64url"),
    );
    expect(repeat.features).toEqual({
      methods: [],
      events: [],
      catalogRevision,
      catalogUnchanged: true,
    });
    const miss = await connect(["operator.read"], "!invalid");
    expect(miss.features).toEqual(initial.features);
  });
});

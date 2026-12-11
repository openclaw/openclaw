import { expect, it } from "vitest";
import type { HelloOk } from "../../../../packages/gateway-protocol/src/index.js";
import { projectSlimHello } from "./slim-hello.prototype.js";

it("keeps credential-bearing fields out of the deferred bootstrap projection", () => {
  const hello = {
    type: "hello-ok",
    protocol: 4,
    server: { version: "test", connId: "proof" },
    auth: { role: "operator", scopes: ["operator.read"], deviceToken: "test-token" },
    policy: { maxPayload: 1, maxBufferedBytes: 1, tickIntervalMs: 1 },
    features: { methods: ["health"], events: [] },
    snapshot: {},
    pluginSurfaceUrls: { proof: "https://example.test/capability" },
  } as HelloOk;
  const { authorization, bootstrap } = projectSlimHello(hello);
  expect(authorization).toMatchObject({
    auth: hello.auth,
    pluginSurfaceUrls: hello.pluginSurfaceUrls,
    bootstrapPending: true,
  });
  expect(bootstrap).toEqual({ features: hello.features, snapshot: hello.snapshot });
  expect(hello).not.toHaveProperty("bootstrapPending");
});

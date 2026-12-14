import { expectDefined } from "@openclaw/normalization-core";
import { expect, test, vi } from "vitest";
import { withPluginRuntimeGatewayRequestScope } from "../plugins/runtime/gateway-request-scope.js";
import { trackAsyncWork } from "../shared/async-work-scope.js";
import { makeContext } from "./server-methods/system-agent.test-support.js";
import type { GatewayRequestOptions } from "./server-methods/types.js";
import { createProviderAuthNodes } from "./server-plugins.js";

const handleGatewayRequest = vi.hoisted(() =>
  vi.fn(async (options: GatewayRequestOptions) => {
    options.respond(true, options.req.method === "node.list" ? { nodes: [] } : {});
  }),
);
vi.mock("./server-methods.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./server-methods.js")>()),
  handleGatewayRequest,
}));

test("provider sign-in nodes keep the scoped caller and stop on cancellation", async () => {
  const controller = new AbortController();
  const assertCurrent = vi.fn();
  expect(createProviderAuthNodes(controller.signal, assertCurrent)).toBeUndefined();
  const client: NonNullable<GatewayRequestOptions["client"]> = {
    connId: "oauth-wizard",
    connect: {
      minProtocol: 1,
      maxProtocol: 1,
      role: "operator",
      scopes: ["operator.admin"],
      client: { id: "cli", version: "test", platform: "test", mode: "cli" },
    },
  };
  await withPluginRuntimeGatewayRequestScope(
    {
      context: { ...makeContext(new Map()), trackExecution: trackAsyncWork },
      client,
      isWebchatConnect: () => false,
    },
    async () => {
      const nodes = expectDefined(
        createProviderAuthNodes(controller.signal, assertCurrent),
        "provider-auth node binding",
      );
      await expect(nodes.list({ connected: true })).resolves.toEqual({ nodes: [] });
      await nodes.invoke({ nodeId: "fixture-node", command: "google.oauth.loopback" });
      expect(
        handleGatewayRequest.mock.calls.map(([call]) => [
          call.req.method,
          call.client?.connId,
          call.client?.connect.scopes,
        ]),
      ).toEqual([
        ["node.list", "oauth-wizard", ["operator.admin"]],
        ["node.invoke", "oauth-wizard", ["operator.admin"]],
      ]);
      expect(assertCurrent).toHaveBeenCalledTimes(2);
      controller.abort();
      await expect(nodes.list()).rejects.toMatchObject({ name: "AbortError" });
      expect(handleGatewayRequest).toHaveBeenCalledTimes(2);
    },
  );
});

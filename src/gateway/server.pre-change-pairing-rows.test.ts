import { randomBytes } from "node:crypto";
import { expect, test } from "vitest";
import {
  loadOrCreateDeviceIdentity,
  publicKeyRawBase64UrlFromPem,
} from "../infra/device-identity.js";
import { persistDevicePairingStoreState } from "../infra/device-pairing-store.js";
import type { PairedDevice } from "../infra/device-pairing.types.js";
import { GATEWAY_CLIENT_MODES, GATEWAY_CLIENT_NAMES } from "../utils/message-channel.js";
import { useAuthIdentityFixture } from "./server.auth.identity-fixture.test-support.js";
import { connectGatewayClient } from "./test-helpers.e2e.js";
import { installGatewayTestHooks, withGatewayServer } from "./test-helpers.js";

installGatewayTestHooks({ scope: "suite" });

const makeIdentityPath = useAuthIdentityFixture();

test("loads pairing rows written before personal ownership and keeps them working", async () => {
  const now = Date.now() - 60_000;
  const node = loadOrCreateDeviceIdentity({ path: makeIdentityPath("pre-change-node.sqlite") });
  const operator = loadOrCreateDeviceIdentity({
    path: makeIdentityPath("pre-change-operator.sqlite"),
  });
  const nodeToken = randomBytes(32).toString("base64url");
  const operatorToken = randomBytes(32).toString("base64url");
  const operatorScopes = ["operator.admin", "operator.read", "operator.write"];
  const sharedNode: PairedDevice = {
    deviceId: node.deviceId,
    publicKey: publicKeyRawBase64UrlFromPem(node.publicKeyPem),
    displayName: "pre-change phone",
    platform: "ios",
    clientId: GATEWAY_CLIENT_NAMES.NODE_HOST,
    clientMode: GATEWAY_CLIENT_MODES.NODE,
    role: "node",
    roles: ["node"],
    scopes: [],
    approvedScopes: [],
    tokens: {
      node: { token: nodeToken, role: "node", scopes: [], createdAtMs: now },
    },
    approvedVia: "owner",
    nodeSurface: {
      displayName: "pre-change phone",
      commands: ["system.notify"],
      createdAtMs: now,
      approvedAtMs: now,
    },
    createdAtMs: now,
    approvedAtMs: now,
  };
  const operatorDevice: PairedDevice = {
    deviceId: operator.deviceId,
    publicKey: publicKeyRawBase64UrlFromPem(operator.publicKeyPem),
    displayName: "pre-change operator",
    platform: "darwin",
    clientId: GATEWAY_CLIENT_NAMES.CLI,
    clientMode: GATEWAY_CLIENT_MODES.CLI,
    role: "operator",
    roles: ["operator"],
    scopes: operatorScopes,
    approvedScopes: operatorScopes,
    tokens: {
      operator: {
        token: operatorToken,
        role: "operator",
        scopes: operatorScopes,
        createdAtMs: now,
      },
    },
    approvedVia: "owner",
    createdAtMs: now,
    approvedAtMs: now,
  };
  persistDevicePairingStoreState(
    {
      pendingById: {},
      pairedByDeviceId: { [node.deviceId]: sharedNode, [operator.deviceId]: operatorDevice },
    },
    undefined,
    "both",
  );

  await withGatewayServer(async ({ port }) => {
    const url = `ws://127.0.0.1:${port}`;
    let nodeHello: unknown;
    const invoked: { id: string; nodeId: string; command: string }[] = [];
    const nodeClient = await connectGatewayClient({
      url,
      deviceToken: nodeToken,
      role: "node",
      clientName: GATEWAY_CLIENT_NAMES.NODE_HOST,
      clientDisplayName: "pre-change phone",
      mode: GATEWAY_CLIENT_MODES.NODE,
      platform: "ios",
      commands: ["system.notify"],
      scopes: [],
      deviceIdentity: node,
      onHelloOk: (hello: unknown) => {
        nodeHello = hello;
      },
      onEvent: (event) => {
        if (event.event === "node.invoke.request") {
          const frame = event.payload as { id: string; nodeId: string; command: string };
          invoked.push(frame);
          void nodeClient.request("node.invoke.result", {
            id: frame.id,
            nodeId: frame.nodeId,
            ok: true,
            payloadJSON: JSON.stringify({ delivered: true }),
          });
        }
      },
    });
    const operatorClient = await connectGatewayClient({
      url,
      deviceToken: operatorToken,
      role: "operator",
      platform: operatorDevice.platform,
      scopes: operatorScopes,
      deviceIdentity: operator,
    });
    try {
      expect(JSON.stringify(nodeHello)).not.toContain("personalNode");
      const listed = await operatorClient.request<{
        nodes: { nodeId: string; paired?: boolean; connected?: boolean }[];
      }>("node.list", {});
      expect(listed.nodes.find((entry) => entry.nodeId === node.deviceId)).toMatchObject({
        paired: true,
        connected: true,
      });
      const result = await operatorClient.request("node.invoke", {
        nodeId: node.deviceId,
        command: "system.notify",
        params: { title: "pre-change", body: "still works" },
        idempotencyKey: "pre-change-invoke",
      });
      expect(result).toMatchObject({ ok: true });
      expect(invoked).toEqual([
        expect.objectContaining({ nodeId: node.deviceId, command: "system.notify" }),
      ]);
    } finally {
      await operatorClient.stopAndWait();
      await nodeClient.stopAndWait();
    }
  });
});

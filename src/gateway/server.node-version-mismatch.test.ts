import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { WebSocket } from "../../packages/gateway-client/src/websocket.test-support.js";
import { ConnectErrorDetailCodes } from "../../packages/gateway-protocol/src/connect-error-details.js";
import { ErrorCodes, PROTOCOL_VERSION } from "../../packages/gateway-protocol/src/index.js";
import {
  loadOrCreateDeviceIdentity,
  publicKeyRawBase64UrlFromPem,
  type DeviceIdentity,
} from "../infra/device-identity.js";
import { approveDevicePairing } from "../infra/device-pairing-approval.js";
import {
  approveNodePairing,
  listNodePairing,
  requestNodePairing,
} from "../infra/device-pairing-node.js";
import { requestDevicePairing } from "../infra/device-pairing.js";
import { configureNodeHost } from "../node-host/config.js";
import type { NodeListNode } from "../shared/node-list-types.js";
import { withEnvAsync } from "../test-utils/env.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { GATEWAY_CLIENT_MODES, GATEWAY_CLIENT_NAMES } from "../utils/message-channel.js";
import { resolveRuntimeServiceVersion } from "../version.js";
import { connectGatewayClient } from "./test-helpers.e2e.js";
import { installGatewayTestHooks, startServer } from "./test-helpers.js";

installGatewayTestHooks({ scope: "suite" });

const gatewayVersion = resolveRuntimeServiceVersion(process.env);
const pairingScopes = { callerScopes: ["operator.pairing", "operator.write"] };
const nodePlatform = { platform: "macos", deviceFamily: "Mac" };
const stopClient = (client: Awaited<ReturnType<typeof connectGatewayClient>>) =>
  client.stopAndWait({ timeoutMs: 2_000 });

describe("node host version mismatch guard", () => {
  let port: number;
  let server: Awaited<ReturnType<typeof startServer>>["server"];
  let localIdentity: DeviceIdentity;
  let instanceId: string;

  async function pairSurface(identity: DeviceIdentity, commands: string[] = []) {
    const { request } = await requestNodePairing({
      nodeId: identity.deviceId,
      ...nodePlatform,
      commands,
    });
    return approveNodePairing(request.requestId, pairingScopes);
  }

  async function pairNode(identity: DeviceIdentity) {
    const request = await requestDevicePairing({
      deviceId: identity.deviceId,
      publicKey: publicKeyRawBase64UrlFromPem(identity.publicKeyPem),
      role: "node",
      scopes: [],
      clientId: GATEWAY_CLIENT_NAMES.NODE_HOST,
      clientMode: GATEWAY_CLIENT_MODES.NODE,
      ...nodePlatform,
    });
    const approved = await approveDevicePairing(request.request.requestId, { callerScopes: [] });
    expect(approved?.status).toBe("approved");
    const node = await pairSurface(identity);
    expect(node && "node" in node).toBe(true);
  }

  function connectNode(overrides: Partial<Parameters<typeof connectGatewayClient>[0]> = {}) {
    return connectGatewayClient({
      url: `ws://127.0.0.1:${port}`,
      token: "secret",
      role: "node",
      clientName: GATEWAY_CLIENT_NAMES.NODE_HOST,
      clientDisplayName: "test-node",
      clientVersion: gatewayVersion,
      instanceId,
      ...nodePlatform,
      mode: GATEWAY_CLIENT_MODES.NODE,
      scopes: [],
      commands: [],
      deviceIdentity: localIdentity,
      ...overrides,
    });
  }

  async function pendingNode() {
    return (await listNodePairing()).pending.find(
      (entry) => entry.nodeId === localIdentity.deviceId,
    );
  }

  beforeAll(async () => {
    const config = await configureNodeHost({ fallbackDisplayName: "test-node", gateway: {} });
    instanceId = config.nodeId;
    localIdentity = loadOrCreateDeviceIdentity();
    expect(instanceId).not.toBe(localIdentity.deviceId);
    await pairNode(localIdentity);
    const started = await startServer("secret");
    port = started.port;
    server = started.server;
  });

  afterAll(async () => {
    await server?.close();
  });

  test.each([
    [gatewayVersion, "dev"],
    ["2026.9.4", "2026.9.5"],
  ])(
    "Gateway %s accepts same-install node version %s",
    async (serverVersion, clientVersion) =>
      await withEnvAsync({ OPENCLAW_VERSION: serverVersion }, async () => {
        let helloProtocol: number | undefined;
        const client = await connectNode({
          clientVersion,
          onHelloOk: (hello) => {
            helloProtocol = hello.protocol;
          },
        });
        try {
          expect(helloProtocol).toBe(PROTOCOL_VERSION);
        } finally {
          await stopClient(client);
        }
      }),
  );

  test("list and describe mark only the same-install device despite copied instance metadata", async () => {
    const independent = await createOpenClawTestState({
      label: "node-independent",
      applyEnv: false,
    });
    const clients: Awaited<ReturnType<typeof connectGatewayClient>>[] = [];
    try {
      const identity = loadOrCreateDeviceIdentity({ env: independent.env });
      expect(identity.deviceId).not.toBe(localIdentity.deviceId);
      await pairNode(identity);
      clients.push(await connectNode());
      const remoteClient = await connectNode({
        deviceIdentity: identity,
        clientVersion: "2020.1.1",
      });
      clients.push(remoteClient);
      const operator = await connectGatewayClient({
        url: `ws://127.0.0.1:${port}`,
        token: "secret",
        scopes: ["operator.read"],
      });
      clients.push(operator);
      const localNode = {
        nodeId: localIdentity.deviceId,
        gatewayLocal: true,
        paired: true,
        connected: true,
      };
      const list = await operator.request<{ nodes: NodeListNode[] }>("node.list", {});
      expect(list.nodes.filter((node) => node.gatewayLocal)).toEqual([
        expect.objectContaining(localNode),
      ]);
      const remote = list.nodes.find((node) => node.nodeId === identity.deviceId);
      expect(remote).toMatchObject({ paired: true, connected: true, displayName: "test-node" });
      expect(remote).not.toHaveProperty("gatewayLocal");
      await expect(
        operator.request("node.describe", { nodeId: localIdentity.deviceId }),
      ).resolves.toMatchObject(localNode);
      const described = await operator.request("node.describe", { nodeId: identity.deviceId });
      expect(described).toMatchObject({ nodeId: identity.deviceId, paired: true, connected: true });
      expect(described).not.toHaveProperty("gatewayLocal");
      clients.splice(clients.indexOf(remoteClient), 1);
      await stopClient(remoteClient);
      await vi.waitFor(
        async () => {
          const offline = await operator.request<{ nodes: NodeListNode[] }>("node.list", {});
          expect(offline.nodes.find((node) => node.nodeId === identity.deviceId)).toMatchObject({
            connected: false,
            version: "2020.1.1",
          });
        },
        { timeout: 5_000 },
      );
    } finally {
      try {
        await Promise.all(clients.map(stopClient));
      } finally {
        await independent.cleanup();
      }
    }
  });

  test("rejected local reconnects preserve the active node pending reapproval", async () => {
    await pairSurface(localIdentity, ["screen.snapshot"]);

    const upgraded = await connectNode({ commands: ["screen.snapshot", "system.run"] });
    try {
      const onHelloOk = vi.fn();
      const connectReverted = async (clientVersion: string, clientDisplayName: string) =>
        await connectNode({
          clientDisplayName,
          clientVersion,
          onHelloOk,
          instanceId: "reconnect-instance-override",
          commands: ["screen.snapshot"],
          timeoutMs: 5_000,
          timeoutMessage: "expected rejected reconnect",
        }).then(async (client) => {
          await stopClient(client);
          return "connected";
        });
      const pendingBefore = await pendingNode();
      expect(pendingBefore?.commands).toEqual(["screen.snapshot", "system.run"]);

      await expect(connectReverted("2020.1.1", "test-node-reverted-stale")).rejects.toMatchObject({
        code: ErrorCodes.INVALID_REQUEST,
        message: "client version mismatch",
        details: {
          code: ConnectErrorDetailCodes.CLIENT_VERSION_MISMATCH,
          clientVersion: "2020.1.1",
          gatewayVersion,
        },
      });
      expect(onHelloOk).not.toHaveBeenCalled();

      const expectPendingUnchanged = async () => {
        expect(await pendingNode()).toMatchObject({
          requestId: pendingBefore?.requestId,
          commands: ["screen.snapshot", "system.run"],
        });
      };
      await expectPendingUnchanged();

      const originalSend = Reflect.get(WebSocket.prototype, "send");
      let failNextHelloOk = true;
      const sendSpy = vi.spyOn(WebSocket.prototype, "send").mockImplementation(function (
        this: WebSocket,
        ...args: Parameters<WebSocket["send"]>
      ) {
        if (failNextHelloOk && typeof args[0] === "string" && args[0].includes('"hello-ok"')) {
          failNextHelloOk = false;
          const callback = args.findLast((arg) => typeof arg === "function");
          if (typeof callback === "function") {
            callback(new Error("test hello-ok send failure"));
          }
          return;
        }
        Reflect.apply(originalSend, this, args);
      });
      try {
        await expect(
          connectReverted(gatewayVersion, "test-node-reverted-hello-failure"),
        ).rejects.toThrow(
          /gateway closed(?: during connect)? \(1011\): gateway hello delivery failed/i,
        );
        expect(failNextHelloOk).toBe(false);
      } finally {
        sendSpy.mockRestore();
      }

      await expectPendingUnchanged();
    } finally {
      await stopClient(upgraded);
    }
  });
});

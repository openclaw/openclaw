// Two nodes started from one copied state directory share a device identity.
// A second live connection that would change the device's pinned metadata must
// be refused with a report naming both, rather than filing a metadata change
// that evicts the first node and is then filed back the other way.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { GatewayClientId } from "../../packages/gateway-protocol/src/client-info.js";
import { ConnectErrorDetailCodes } from "../../packages/gateway-protocol/src/connect-error-details.js";
import {
  loadOrCreateDeviceIdentity,
  publicKeyRawBase64UrlFromPem,
  type DeviceIdentity,
} from "../infra/device-identity.js";
import { approveDevicePairing } from "../infra/device-pairing-approval.js";
import { approveNodePairing, requestNodePairing } from "../infra/device-pairing-node.js";
import {
  getPairedDevice,
  listDevicePairing,
  requestDevicePairing,
} from "../infra/device-pairing.js";
import type { NodeListNode } from "../shared/node-list-types.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { GATEWAY_CLIENT_MODES, GATEWAY_CLIENT_NAMES } from "../utils/message-channel.js";
import { resolveRuntimeServiceVersion } from "../version.js";
import { connectGatewayClient } from "./test-helpers.e2e.js";
import { installGatewayTestHooks, startServer } from "./test-helpers.js";

installGatewayTestHooks({ scope: "suite" });

type Client = Awaited<ReturnType<typeof connectGatewayClient>>;
type Platform = { platform: string; deviceFamily?: string };
const gatewayVersion = resolveRuntimeServiceVersion(process.env);
const linuxNode: Platform = { platform: "linux", deviceFamily: "Linux" };
const macNode: Platform = { platform: "macos", deviceFamily: "Mac" };

describe("one device identity, two live nodes", () => {
  let port: number;
  let server: Awaited<ReturnType<typeof startServer>>["server"];
  const clients: Client[] = [];
  const cleanups: (() => Promise<void>)[] = [];

  async function sharedIdentity(
    label: string,
    pin: Platform = linuxNode,
    clientId: GatewayClientId = GATEWAY_CLIENT_NAMES.NODE_HOST,
  ) {
    const state = await createOpenClawTestState({ label, applyEnv: false });
    cleanups.push(state.cleanup);
    const identity = loadOrCreateDeviceIdentity({ env: state.env });
    const request = await requestDevicePairing({
      deviceId: identity.deviceId,
      publicKey: publicKeyRawBase64UrlFromPem(identity.publicKeyPem),
      role: "node",
      scopes: [],
      clientId,
      clientMode: GATEWAY_CLIENT_MODES.NODE,
      ...pin,
    });
    await approveDevicePairing(request.request.requestId, { callerScopes: [] });
    const { request: nodeRequest } = await requestNodePairing({
      nodeId: identity.deviceId,
      ...pin,
      commands: [],
    });
    await approveNodePairing(nodeRequest.requestId, {
      callerScopes: ["operator.pairing", "operator.write"],
    });
    return identity;
  }

  async function connectNode(
    identity: DeviceIdentity,
    displayName: string,
    platform: Platform,
    clientName: GatewayClientId = GATEWAY_CLIENT_NAMES.NODE_HOST,
  ) {
    const client = await connectGatewayClient({
      url: `ws://127.0.0.1:${port}`,
      token: "secret",
      role: "node",
      clientName,
      clientDisplayName: displayName,
      clientVersion: gatewayVersion,
      // A copied state directory copies the node id the host reports as its instance.
      instanceId: identity.deviceId,
      ...platform,
      mode: GATEWAY_CLIENT_MODES.NODE,
      scopes: [],
      commands: [],
      deviceIdentity: identity,
      timeoutMs: 5_000,
    });
    clients.push(client);
    return client;
  }

  async function connectedNode(nodeId: string) {
    const operator = await connectGatewayClient({
      url: `ws://127.0.0.1:${port}`,
      token: "secret",
      scopes: ["operator.read"],
    });
    try {
      const list = await operator.request<{ nodes: NodeListNode[] }>("node.list", {});
      return list.nodes.find((node) => node.nodeId === nodeId && node.connected);
    } finally {
      await operator.stopAndWait({ timeoutMs: 2_000 });
    }
  }

  async function approve(requestId: string) {
    const admin = await connectGatewayClient({
      url: `ws://127.0.0.1:${port}`,
      token: "secret",
      scopes: ["operator.admin"],
    });
    try {
      return await admin.request("device.pair.approve", { requestId });
    } finally {
      await admin.stopAndWait({ timeoutMs: 2_000 });
    }
  }

  async function pendingFor(deviceId: string) {
    return (await listDevicePairing()).pending.filter((entry) => entry.deviceId === deviceId);
  }

  async function waitDisconnected(deviceId: string) {
    await expect
      .poll(async () => (await connectedNode(deviceId))?.connected ?? false, {
        timeout: 5_000,
        interval: 20,
      })
      .toBe(false);
  }

  function expectIdentityInUse(deviceId: string, holder: string, refused: string) {
    return expect.objectContaining({
      // The holder's address, connection id and connection time stay in the Gateway log.
      message: expect.stringMatching(
        new RegExp(
          `^(?!.*(?: ip=| conn=| since=))device identity already in use.*device=${deviceId}.*holder=\\[name=${holder} .*refused=\\[name=${refused} `,
        ),
      ),
      details: expect.objectContaining({
        code: ConnectErrorDetailCodes.DEVICE_IDENTITY_IN_USE,
        deviceId,
      }),
    });
  }

  beforeAll(async () => {
    const started = await startServer("secret");
    port = started.port;
    server = started.server;
  });

  afterEach(async () => {
    await Promise.allSettled(clients.splice(0).map((c) => c.stopAndWait({ timeoutMs: 2_000 })));
    for (const cleanup of cleanups.splice(0)) {
      await cleanup();
    }
  });

  afterAll(async () => {
    await server?.close();
  });

  test("a matching second connection still replaces the first, as one node reconnecting does", async () => {
    const identity = await sharedIdentity("copied-same-platform");
    await connectNode(identity, "node-a", linuxNode);

    await connectNode(identity, "node-a-replacement", linuxNode);
    expect((await connectedNode(identity.deviceId))?.displayName).toBe("node-a-replacement");
  });

  test("a reconnect the approved pin admits replaces the holder, even when the holder reported more", async () => {
    // The iOS pairing pinned no device family; the holder reports one and the reconnect omits it.
    const ios = GATEWAY_CLIENT_NAMES.IOS_APP;
    const identity = await sharedIdentity("unpinned-family", { platform: "iOS 18.1" }, ios);
    await connectNode(identity, "node-a", { platform: "iOS 18.1", deviceFamily: "iPhone" }, ios);

    await connectNode(identity, "node-a-replacement", { platform: "iOS 18.1" }, ios);
    expect((await connectedNode(identity.deviceId))?.displayName).toBe("node-a-replacement");
  });

  test("a second live node on another platform is refused and files no metadata change", async () => {
    const identity = await sharedIdentity("copied-cross-platform");
    await connectNode(identity, "node-a", linuxNode);

    await expect(connectNode(identity, "node-b", macNode)).rejects.toEqual(
      expectIdentityInUse(identity.deviceId, "node-a", "node-b"),
    );
    const pending = (await listDevicePairing()).pending.filter(
      (entry) => entry.deviceId === identity.deviceId,
    );
    expect(pending).toEqual([]);
    expect((await getPairedDevice(identity.deviceId))?.platform).toBe("linux");
    expect((await connectedNode(identity.deviceId))?.displayName).toBe("node-a");
  });

  test("a change filed while the holder was stopped is not approved once it is back, then hands over", async () => {
    const identity = await sharedIdentity("outstanding-approval");
    // node-b connects while node-a is stopped, so its metadata change is filed.
    await expect(connectNode(identity, "node-b", macNode)).rejects.toBeDefined();
    const [request] = await pendingFor(identity.deviceId);
    expect(request?.platform).toBe("macos");
    const holder = await connectNode(identity, "node-a", linuxNode);

    await expect(approve(request!.requestId)).rejects.toEqual(
      expect.objectContaining({
        message: expect.stringMatching(
          /^(?!.*(?: ip=| conn=| since=))device metadata change not approved.*holder=\[name=node-a .*requested=\[name=node-b /,
        ),
        details: expect.objectContaining({
          code: ConnectErrorDetailCodes.DEVICE_IDENTITY_IN_USE,
          deviceId: identity.deviceId,
        }),
      }),
    );
    expect((await pendingFor(identity.deviceId)).map((entry) => entry.requestId)).toEqual([
      request!.requestId,
    ]);
    expect((await getPairedDevice(identity.deviceId))?.platform).toBe("linux");
    expect((await connectedNode(identity.deviceId))?.displayName).toBe("node-a");

    // Once the holder stops, approving the same request is the deliberate handover.
    await holder.stopAndWait({ timeoutMs: 2_000 });
    await waitDisconnected(identity.deviceId);
    await approve(request!.requestId);
    expect((await getPairedDevice(identity.deviceId))?.platform).toBe("macos");
  });

  test("once the holder disconnects, the same identity connects normally", async () => {
    const identity = await sharedIdentity("copied-handover");
    const first = await connectNode(identity, "node-a", linuxNode);
    await first.stopAndWait({ timeoutMs: 2_000 });
    await expect
      .poll(async () => (await connectedNode(identity.deviceId))?.connected ?? false, {
        timeout: 5_000,
        interval: 20,
      })
      .toBe(false);

    await connectNode(identity, "node-a-restarted", linuxNode);
    expect((await connectedNode(identity.deviceId))?.displayName).toBe("node-a-restarted");
  });
});

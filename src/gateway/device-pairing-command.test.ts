import { expect, it, vi } from "vitest";
import { createAdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
import { approveNodePairing, requestNodePairing } from "../infra/device-pairing-node.js";
import {
  getPairedDevice,
  getPendingDevicePairing,
  requestDevicePairing,
} from "../infra/device-pairing.js";
import {
  onInternalDiagnosticEvent,
  type DiagnosticEventPayload,
} from "../infra/diagnostic-events.js";
import { createPluginRuntimeMock } from "../plugin-sdk/test-helpers/plugin-runtime-mock.js";
import { registerPluginCommandInRegistry } from "../plugins/command-registration.js";
import { createPluginRecord } from "../plugins/loader-records.js";
import { createPluginCommandRuntime } from "../plugins/plugin-command-runtime.js";
import type { PluginCommandDevicePairingV1 } from "../plugins/plugin-command.types.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { bindPluginRegistryRuntime } from "../plugins/registry-runtime-binding.js";
import {
  captureActivePluginRegistrySnapshot,
  rollbackStagedPluginRegistry,
  setActivePluginRegistry,
} from "../plugins/runtime.js";
import { bindGatewayContextResolver } from "../plugins/runtime/gateway-context-binding.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { loadDeviceIdentity } from "./device-authz.test-helpers.js";
import { createCommandDevicePairing } from "./device-pairing-command.js";
import { decideTurnGrant } from "./operator-admission.js";
import { createDirectChatContext } from "./server-chat.agent-events.test-helpers.js";
import type { GatewayRequestContext } from "./server-methods/types.js";

it("preserves manual pairing authorization, scope ceiling, and lifecycle for commands", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const callerScopes = ["operator.read", "operator.write", "operator.pairing"];
    const self = loadDeviceIdentity("command-self");
    const node = loadDeviceIdentity("command-node");
    const other = loadDeviceIdentity("command-other");
    const request = async (identity: typeof self, role: "node" | "operator", scopes: string[]) =>
      (
        await requestDevicePairing({
          deviceId: identity.identity.deviceId,
          publicKey: identity.publicKey,
          role,
          scopes,
        })
      ).request.requestId;
    const nodeId = await request(node, "node", []);
    const otherId = await request(other, "operator", ["operator.read"]);
    const selfId = await request(self, "operator", callerScopes);
    const context = createDirectChatContext({
      invalidateClientsForDevice: vi.fn(),
      disconnectClientsForDevice: vi.fn(),
    });
    let open = true;
    const assertCurrent = () => {
      if (!open) {
        throw new Error("command closed");
      }
    };
    const create = (scopes: string[], deviceToken = false) => {
      const operatorAuthority = createAdmittedRunOperatorAuthority({
        profileId: "command-caller",
        canonicalIdentity: null,
        scopes,
        grant: decideTurnGrant(scopes),
        authPolicy: {
          grantGeneration: "test",
          authMethod: deviceToken ? "device-token" : "trusted-proxy",
        },
        device: { deviceId: self.identity.deviceId, key: "accepted-token-generation" },
      });
      const pairing = createCommandDevicePairing({
        operatorAuthority,
        resolveGatewayContext: () => context,
        assertCurrent,
      });
      if (!pairing) {
        throw new Error("Expected pairing capability");
      }
      return pairing;
    };
    const device = create(callerScopes, true);
    const shared = create(callerScopes);
    const admin = create(["operator.admin"], true);
    const events: Extract<DiagnosticEventPayload, { type: "security.event" }>[] = [];
    const stop = onInternalDiagnosticEvent((event, metadata) => {
      if (metadata.trusted && event.type === "security.event") {
        events.push(event);
      }
    });
    try {
      expect((await device.list()).pending.map((entry) => entry.requestId)).toEqual([selfId]);
      await expect(device.approve(otherId)).rejects.toThrow("device pairing approval denied");
      await expect(device.reject(otherId)).rejects.toThrow("device pairing rejection denied");
      await expect(shared.approve(nodeId)).rejects.toThrow("device pairing approval denied");
      expect(await getPairedDevice(node.identity.deviceId)).toBeNull();
      expect(await getPendingDevicePairing(otherId)).not.toBeNull();
      await expect(device.approve(selfId)).resolves.toMatchObject({
        device: { deviceId: self.identity.deviceId },
      });
      await expect(shared.approve(otherId)).resolves.toMatchObject({
        device: { deviceId: other.identity.deviceId },
      });
      const elevated = await request(self, "operator", ["operator.admin"]);
      await expect(device.approve(elevated)).rejects.toThrow("missing scope: operator.admin");
      const priorRegistry = captureActivePluginRegistrySnapshot();
      const registry = createEmptyPluginRegistry();
      const record = createPluginRecord({
        id: "pairing-probe",
        source: "/plugins/pairing-probe/index.js",
        origin: "config",
        enabled: true,
        configSchema: true,
      });
      record.status = "loaded";
      registry.plugins.push(record);
      const runtime = createPluginRuntimeMock();
      bindGatewayContextResolver(runtime, () => context);
      bindPluginRegistryRuntime(registry, runtime);
      let retained: PluginCommandDevicePairingV1 | undefined;
      expect(
        registerPluginCommandInRegistry(registry, record.id, {
          name: "pairingprobe",
          description: "Pairing probe",
          requiredScopes: ["operator.pairing"],
          handler: async (ctx) => {
            retained = ctx.runtimeContext?.devicePairingV1;
            if (!retained) {
              throw new Error("Native pairing capability missing");
            }
            await expect(retained.approve(elevated)).rejects.toThrow(
              "missing scope: operator.admin",
            );
            await expect(retained.approve(nodeId)).resolves.toMatchObject({
              device: { roles: ["node"] },
            });
            return { text: "paired" };
          },
        }),
      ).toEqual({ ok: true });
      try {
        setActivePluginRegistry(registry);
        const dispatch = createPluginCommandRuntime()
          .listNativeCandidates("telegram")[0]!
          .prepareDispatch();
        if (dispatch.kind !== "plugin") {
          throw new Error("Expected native pairing command");
        }
        await expect(
          dispatch.execute({
            channel: "telegram",
            senderIsOwner: true,
            isAuthorizedSender: true,
            commandBody: "/pairingprobe",
            config: {},
          }),
        ).resolves.toEqual({ text: "paired" });
        await expect(retained!.list()).rejects.toThrow();
      } finally {
        rollbackStagedPluginRegistry(priorRegistry);
      }
      const pendingNode = await requestNodePairing({
        nodeId: node.identity.deviceId,
        platform: "darwin",
        commands: [],
      });
      await approveNodePairing(pendingNode.request.requestId, {
        callerScopes: ["operator.pairing", "operator.admin"],
      });
      const reapproveNode = await request(node, "node", []);
      await admin.approve(reapproveNode);
      expect(context.invalidateClientsForDevice).toHaveBeenCalledWith(node.identity.deviceId, {
        role: "node",
        reason: "device-pairing-reapproved",
      });
      expect(context.disconnectClientsForDevice).toHaveBeenCalledWith(node.identity.deviceId, {
        role: "node",
      });
      await admin.reject(elevated);
      expect(events.map((event) => event.action)).toEqual(
        expect.arrayContaining([
          "device.pairing.denied",
          "device.pairing.approved",
          "device.pairing.rejected",
        ]),
      );
      expect(context.broadcast).toHaveBeenCalledWith(
        "device.pair.resolved",
        expect.objectContaining({ requestId: reapproveNode, decision: "approved" }),
        { dropIfSlow: true },
      );
      open = false;
      await expect(shared.list()).rejects.toThrow("command closed");
    } finally {
      stop();
    }
  });
});

it("returns the typed live-holder refusal to a channel owner approving a node metadata change", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const node = loadDeviceIdentity("command-holder");
    const deviceId = node.identity.deviceId;
    const request = async (platform: string, deviceFamily: string) =>
      (
        await requestDevicePairing({
          deviceId,
          publicKey: node.publicKey,
          role: "node",
          scopes: [],
          platform,
          deviceFamily,
        })
      ).request.requestId;
    const holder = {
      nodeId: deviceId,
      connId: "conn-a",
      displayName: "node-a",
      platform: "linux",
      deviceFamily: "Linux",
      remoteIp: "192.0.2.10",
      connectedAtMs: 1,
    };
    const nodeRegistry = {
      get: vi.fn((id: string) => (id === deviceId ? holder : undefined)),
      checkConnectivity: vi.fn(async () => ({ ok: true as const })),
    } as unknown as GatewayRequestContext["nodeRegistry"];
    const context = createDirectChatContext({
      nodeRegistry,
      invalidateClientsForDevice: vi.fn(),
      disconnectClientsForDevice: vi.fn(),
    });
    // The bundled /pair command runs as the channel owner against the live Gateway context.
    const pairing = createCommandDevicePairing({
      channelOwner: true,
      resolveGatewayContext: () => context,
      assertCurrent: () => {},
    });
    if (!pairing) {
      throw new Error("Expected pairing capability");
    }
    await pairing.approve(await request("linux", "Linux"));
    const change = await request("macos", "Mac");

    const refusal = await pairing.approve(change).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(refusal).toMatchObject({
      name: "GatewayClientRequestError",
      gatewayCode: "UNAVAILABLE",
      details: { code: "DEVICE_IDENTITY_IN_USE", deviceId },
      message: expect.stringContaining("stop the holder first"),
    });
    expect((refusal as Error).message).not.toContain("192.0.2.10");
    expect(await getPendingDevicePairing(change)).not.toBeNull();
    expect((await getPairedDevice(deviceId))?.platform).toBe("linux");
  });
});

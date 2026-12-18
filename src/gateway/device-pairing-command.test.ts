import { expect, it, vi } from "vitest";
import { createAdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
import { approveDevicePairing } from "../infra/device-pairing-approval.js";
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

it("keeps another person's personal device out of a non-admin pairing command", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const phone = loadDeviceIdentity("command-personal-phone");
    const enrollment = await requestDevicePairing({
      deviceId: phone.identity.deviceId,
      publicKey: phone.publicKey,
      role: "node",
      scopes: [],
    });
    await expect(
      approveDevicePairing(enrollment.request.requestId, {
        callerScopes: ["operator.read", "operator.write"],
        personalNode: {
          profileId: "phone-owner",
          deviceId: phone.identity.deviceId,
          publicKey: phone.publicKey,
        },
      }),
    ).resolves.toMatchObject({ status: "approved" });
    const upgrade = (
      await requestDevicePairing({
        deviceId: phone.identity.deviceId,
        publicKey: phone.publicKey,
        role: "operator",
        scopes: ["operator.read"],
      })
    ).request.requestId;
    const context = createDirectChatContext();
    const create = (profileId: string, scopes: string[], channelOwner = false) => {
      const pairing = createCommandDevicePairing({
        operatorAuthority: createAdmittedRunOperatorAuthority({
          profileId,
          canonicalIdentity: null,
          scopes,
          grant: decideTurnGrant(scopes),
          authPolicy: { grantGeneration: "test", authMethod: "trusted-proxy" },
        }),
        channelOwner,
        resolveGatewayContext: () => context,
        assertCurrent: () => {},
      });
      if (!pairing) {
        throw new Error("Expected pairing capability");
      }
      return pairing;
    };
    const lists = async (pairing: PluginCommandDevicePairingV1) => {
      const listed = await pairing.list();
      return {
        pending: listed.pending.some((entry) => entry.requestId === upgrade),
        paired: listed.paired.some((entry) => entry.deviceId === phone.identity.deviceId),
      };
    };
    const manager = create("pairing-manager", ["operator.read", "operator.pairing"]);
    expect(await lists(manager)).toEqual({ pending: false, paired: false });
    await expect(manager.approve(upgrade)).rejects.toThrow("device pairing approval denied");
    await expect(manager.reject(upgrade)).rejects.toThrow("device pairing rejection denied");
    expect(await getPendingDevicePairing(upgrade)).not.toBeNull();
    expect(await lists(create("phone-owner", ["operator.read", "operator.pairing"]))).toEqual({
      pending: true,
      paired: true,
    });
    expect(await lists(create("an-admin", ["operator.admin"]))).toEqual({
      pending: true,
      paired: true,
    });
    const unadmitted = (
      operatorAuthority?: Parameters<typeof createCommandDevicePairing>[0]["operatorAuthority"],
    ) =>
      createCommandDevicePairing({
        operatorAuthority,
        resolveGatewayContext: () => context,
        assertCurrent: () => {},
      });
    expect(unadmitted()).toBeUndefined();
    expect(
      unadmitted(
        createAdmittedRunOperatorAuthority({
          profileId: "reader",
          canonicalIdentity: null,
          scopes: ["operator.read"],
          grant: decideTurnGrant(["operator.read"]),
          authPolicy: { grantGeneration: "test", authMethod: "trusted-proxy" },
        }),
      ),
    ).toBeUndefined();
    const owner = create("channel-owner", ["operator.read"], true);
    expect(await lists(owner)).toEqual({ pending: true, paired: true });
    await expect(owner.reject(upgrade)).resolves.toMatchObject({ requestId: upgrade });
    expect(await getPendingDevicePairing(upgrade)).toBeNull();
  });
});

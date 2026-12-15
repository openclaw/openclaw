import type { WorkerOperationHandlers } from "../state/worker-operation-registry.js";
import * as approval from "./device-pairing-approval.kernel.js";
import {
  cancelBrowserPairRequestInWorker,
  collectBrowserPairRequestInWorker,
  decideBrowserPairRequestInWorker,
  inspectBrowserPairRequestInWorker,
  startBrowserPairRequestInWorker,
} from "./device-pairing-browser-code.worker.js";
import * as core from "./device-pairing-core.kernel.js";
import { devicePairingMutation } from "./device-pairing-dispatch.worker.js";
import {
  registerDevicePairingJoinCodeInWorker,
  redeemDevicePairingJoinCodeInWorker,
} from "./device-pairing-join-code.worker.js";
import {
  approveOpenClawIdNodeInWorker,
  consumeOpenClawIdNodePairingInWorker,
  removeOpenClawIdNodePairingsInWorker,
  setOpenClawIdMemberOperatorGrantInWorker,
} from "./device-pairing-openclaw-id.worker.js";
import * as tokens from "./device-pairing-tokens.kernel.js";

export const devicePairingOperations = {
  "devicePairing.approveOpenClawIdNode": devicePairingMutation(
    (input: Parameters<typeof approveOpenClawIdNodeInWorker>[1], { database }) =>
      approveOpenClawIdNodeInWorker(database.db, input),
  ),
  "devicePairing.removeOpenClawIdNodes": devicePairingMutation(
    removeOpenClawIdNodePairingsInWorker,
  ),
  "devicePairing.setOpenClawIdMemberGrant": devicePairingMutation(
    setOpenClawIdMemberOperatorGrantInWorker,
  ),
  "devicePairing.registerJoinCode": devicePairingMutation(
    (input: Parameters<typeof registerDevicePairingJoinCodeInWorker>[1], { database }) =>
      registerDevicePairingJoinCodeInWorker(database.db, input),
    { publishPairing: false },
  ),
  "devicePairing.redeemJoinCode": devicePairingMutation(
    (input: Parameters<typeof redeemDevicePairingJoinCodeInWorker>[1], { database }) =>
      redeemDevicePairingJoinCodeInWorker(database.db, input),
    { publishPairing: false },
  ),
  "devicePairing.startBrowserRequest": devicePairingMutation(
    (input: Parameters<typeof startBrowserPairRequestInWorker>[1], { database }) =>
      startBrowserPairRequestInWorker(database.db, input),
    { publishPairing: false },
  ),
  "devicePairing.cancelBrowserRequest": devicePairingMutation(
    (input: Parameters<typeof cancelBrowserPairRequestInWorker>[1], { database }) =>
      cancelBrowserPairRequestInWorker(database.db, input),
    { publishPairing: false },
  ),
  "devicePairing.collectBrowserRequest": devicePairingMutation(
    (input: Parameters<typeof collectBrowserPairRequestInWorker>[1], { database }) =>
      collectBrowserPairRequestInWorker(database.db, input),
    { publishPairing: false },
  ),
  "devicePairing.inspectBrowserRequest": devicePairingMutation(
    (input: Parameters<typeof inspectBrowserPairRequestInWorker>[1], { database }) =>
      inspectBrowserPairRequestInWorker(database.db, input),
    { publishPairing: false },
  ),
  "devicePairing.decideBrowserRequest": devicePairingMutation(
    (input: Parameters<typeof decideBrowserPairRequestInWorker>[1], { database }) =>
      decideBrowserPairRequestInWorker(database.db, input),
  ),
  "devicePairing.request": devicePairingMutation(
    (input: { request: Parameters<typeof core.requestDevicePairingInWorker>[0]; nowMs: number }) =>
      core.requestDevicePairingInWorker(input.request, input.nowMs),
  ),
  "devicePairing.reject": devicePairingMutation(
    (
      input: { requestId: string; nowMs: number; permittedPersonalOwner?: string | null },
      { database },
    ) =>
      core.rejectDevicePairingInWorker(
        database,
        input.requestId,
        input.nowMs,
        input.permittedPersonalOwner,
      ),
  ),
  "devicePairing.remove": devicePairingMutation(
    (
      input: { deviceId: string; nowMs: number; permittedPersonalOwner?: string | null },
      { database },
    ) =>
      core.removePairedDeviceInWorker(
        database,
        input.deviceId,
        input.nowMs,
        input.permittedPersonalOwner,
      ),
  ),
  "devicePairing.pruneSilent": devicePairingMutation(
    core.pruneSupersededSilentPairedDevicesInWorker,
  ),
  "devicePairing.removeRole": devicePairingMutation(core.removePairedDeviceRoleInWorker),
  "devicePairing.updateMetadata": devicePairingMutation(
    (input: {
      deviceId: string;
      patch: Parameters<typeof core.updatePairedDeviceMetadataInWorker>[1];
      accessIdentity?: Parameters<typeof core.updatePairedDeviceMetadataInWorker>[2];
      permittedPersonalOwner?: string | null;
    }) =>
      core.updatePairedDeviceMetadataInWorker(
        input.deviceId,
        input.patch,
        input.accessIdentity,
        input.permittedPersonalOwner,
      ),
    { pairedDeviceId: (input) => input.deviceId },
  ),
  "devicePairing.updatePresence": devicePairingMutation(
    (input: {
      deviceId: string;
      patch: Parameters<typeof core.updatePairedDevicePresenceInWorker>[1];
      expectedPairingGeneration: Parameters<typeof core.updatePairedDevicePresenceInWorker>[2];
    }) =>
      core.updatePairedDevicePresenceInWorker(
        input.deviceId,
        input.patch,
        input.expectedPairingGeneration,
      ),
    { pairedDeviceId: (input) => input.deviceId },
  ),
  "devicePairing.approve": devicePairingMutation(
    (input: {
      requestId: string;
      options?: Parameters<typeof approval.approveDevicePairingInWorker>[1];
      nowMs: number;
    }) => approval.approveDevicePairingInWorker(input.requestId, input.options, input.nowMs),
  ),
  "devicePairing.approveBootstrap": devicePairingMutation(
    (
      input: {
        requestId: string;
        bootstrapProfile: Parameters<typeof approval.approveBootstrapDevicePairingInWorker>[1];
        accessMetadata?: NonNullable<
          Parameters<typeof approval.approveBootstrapDevicePairingInWorker>[2]
        >["accessMetadata"];
        nowMs: number;
      },
      { recordTokenReplacement },
    ) => {
      const result = approval.approveBootstrapDevicePairingInWorker(
        input.requestId,
        input.bootstrapProfile,
        { accessMetadata: input.accessMetadata },
        input.nowMs,
      );
      if (result.result?.status === "approved" && result.replacedRoles.length > 0) {
        recordTokenReplacement({
          deviceId: result.result.device.deviceId,
          roles: result.replacedRoles,
        });
      }
      return result;
    },
  ),
  "devicePairing.verifyToken": devicePairingMutation(tokens.verifyDeviceTokenInWorker, {
    pairedDeviceId: (input) => input.deviceId,
  }),
  "devicePairing.ensureToken": devicePairingMutation(
    (input: Parameters<typeof tokens.ensureDeviceTokenInWorker>[0], { database }) => {
      const token = tokens.ensureDeviceTokenInWorker(input);
      if (token?.role === "node" && token.approval) {
        consumeOpenClawIdNodePairingInWorker(database.db, token.approval);
      }
      return token;
    },
    { pairedDeviceId: (input) => input.deviceId },
  ),
  "devicePairing.rotateToken": devicePairingMutation(
    (input: Parameters<typeof tokens.rotateDeviceTokenInWorker>[0], { recordRetiredNodeToken }) =>
      tokens.rotateDeviceTokenInWorker(input, recordRetiredNodeToken),
  ),
  "devicePairing.revokeToken": devicePairingMutation(tokens.revokeDeviceTokenInWorker),
} satisfies WorkerOperationHandlers;

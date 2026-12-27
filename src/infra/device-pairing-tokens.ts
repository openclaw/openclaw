import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { registerOpenClawStateDatabaseAsyncResource } from "../state/openclaw-state-db-cache.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import { deviceTokenActivityDue } from "./device-pairing-access.js";
import type {
  PairedDeviceTokenIdentity,
  RevokeDeviceTokenResult,
  RotateDeviceTokenResult,
} from "./device-pairing-core.types.js";
import type { DevicePairingCommitReceipt } from "./device-pairing-read.types.js";
import { readCurrentPairedDevice } from "./device-pairing-store-readonly.js";
import {
  reusablePairedDeviceToken,
  verifyPairedDeviceToken,
} from "./device-pairing-token-policy.js";
import {
  DevicePairingAuthorityRefusedError,
  executeDevicePairingMutation,
} from "./device-pairing-worker.js";
import type { DeviceAuthToken } from "./device-pairing.types.js";

export {
  summarizeDeviceTokens,
  type DeviceAuthTokenSummary,
} from "./device-pairing-token-utils.js";
export type {
  RevokeDeviceTokenDenyReason,
  RotateDeviceTokenDenyReason,
} from "./device-pairing-core.types.js";

export async function verifyDeviceToken(params: {
  deviceId: string;
  token: string;
  role: string;
  scopes: string[];
  requiredSharedGatewaySessionGeneration?: string;
  baseDir?: string;
}): Promise<{
  ok: boolean;
  reason?: string;
  issuer?: DeviceAuthToken["issuer"];
  person?: DeviceAuthToken["person"];
}> {
  const { baseDir, ...input } = params;
  return readCurrentPairedDevice(
    input.deviceId,
    (device) => {
      const result = verifyPairedDeviceToken(device, input);
      if (result.ok && device) {
        const nowMs = Date.now();
        if (
          (device.lastSeenAtMs ?? 0) > nowMs ||
          deviceTokenActivityDue(device.tokens![input.role.trim()]!, nowMs)
        ) {
          recordDeviceTokenUse(input, nowMs, baseDir);
        }
      }
      return result;
    },
    baseDir,
  );
}

export async function ensureDeviceToken(params: {
  deviceId: string;
  role: string;
  scopes: string[];
  authenticatedToken?: string;
  issuer?: DeviceAuthToken["issuer"];
  person?: DeviceAuthToken["person"];
  approval?: DeviceAuthToken["approval"];
  isIssuanceCurrent?: () => boolean;
  onTokensRetired?: (tokens: NonNullable<DevicePairingCommitReceipt["retiredTokens"]>) => void;
}): Promise<DeviceAuthToken | null> {
  const { isIssuanceCurrent, authenticatedToken, onTokensRetired, ...input } = params;
  return readCurrentPairedDevice(input.deviceId, (device) => {
    if (isIssuanceCurrent?.() === false || !device) {
      return null;
    }
    const reusable = reusablePairedDeviceToken(device, { ...input, authenticatedToken });
    if (reusable || authenticatedToken !== undefined) {
      return reusable;
    }
    return executeDevicePairingMutation(
      { type: "devicePairing.ensureToken", input: { ...input, nowMs: Date.now() } },
      {
        onAuthorityRefused: () => null,
        onTokensRetired,
        assertCurrent: () => {
          if (isIssuanceCurrent?.() === false) {
            throw new DevicePairingAuthorityRefusedError(
              "Device token issuance ended. Reconnect to retry.",
            );
          }
        },
      },
    );
  });
}

export async function rotateDeviceToken(params: {
  deviceId: string;
  role: string;
  scopes?: string[];
  callerScopes?: readonly string[];
  baseDir?: string;
}): Promise<RotateDeviceTokenResult> {
  const { baseDir, ...input } = params;
  return await executeDevicePairingMutation(
    { type: "devicePairing.rotateToken", input: { ...input, nowMs: Date.now() } },
    { baseDir },
  );
}

export async function revokeDeviceToken(params: {
  deviceId: string;
  role: string;
  expectedIdentity?: PairedDeviceTokenIdentity;
  callerScopes?: readonly string[];
  baseDir?: string;
  onTokensRetired?: (tokens: NonNullable<DevicePairingCommitReceipt["retiredTokens"]>) => void;
}): Promise<RevokeDeviceTokenResult> {
  const { baseDir, onTokensRetired, ...input } = params;
  return await executeDevicePairingMutation(
    { type: "devicePairing.revokeToken", input: { ...input, nowMs: Date.now() } },
    { baseDir, onTokensRetired },
  );
}

const uses = resolveGlobalSingleton(Symbol.for("openclaw.deviceTokenUses"), () => {
  const pending = new Map<
    string,
    {
      input?: Parameters<typeof verifyPairedDeviceToken>[1] & { deviceId: string; nowMs: number };
      done: Promise<void>;
    }
  >();
  registerOpenClawStateDatabaseAsyncResource({
    async close(identity) {
      await Promise.all(
        [...pending].flatMap(([key, entry]) =>
          !identity || key.startsWith(`${identity.key}:`) ? [entry.done] : [],
        ),
      );
    },
  });
  return pending;
});
const log = createSubsystemLogger("gateway/device-token");

function recordDeviceTokenUse(
  input: Parameters<typeof verifyPairedDeviceToken>[1] & { deviceId: string },
  nowMs: number,
  baseDir?: string,
): void {
  const context = captureOpenClawStateWorkerContext(
    baseDir ? { env: { ...process.env, OPENCLAW_STATE_DIR: baseDir } } : {},
  );
  const key = `${context.admission.identity.key}:${input.deviceId.trim()}:${input.role.trim()}`;
  const latest = { ...input, nowMs };
  const pending = uses.get(key);
  if (pending) {
    pending.input = latest;
    return;
  }
  const entry: NonNullable<ReturnType<typeof uses.get>> = {
    input: latest,
    done: Promise.resolve(),
  };
  uses.set(key, entry);
  entry.done = (async () => {
    try {
      while (entry.input) {
        const next = entry.input;
        entry.input = undefined;
        try {
          await executeDevicePairingMutation(
            { type: "devicePairing.verifyToken", input: next },
            { context },
          );
        } catch (error) {
          log.warn(`Device token last-use recording failed: ${String(error)}`);
        }
      }
    } finally {
      uses.delete(key);
    }
  })();
}

import { isGatewayClientRequestError } from "openclaw/plugin-sdk/gateway-runtime";
import type { PluginCommandContext } from "openclaw/plugin-sdk/plugin-entry";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { formatPendingRequests } from "./notify.js";

type ManualPairing = NonNullable<
  NonNullable<PluginCommandContext["runtimeContext"]>["devicePairingV1"]
>;
type PendingPairingEntry = Awaited<ReturnType<ManualPairing["list"]>>["pending"][number];
type ApprovedPairingEntry = Awaited<ReturnType<ManualPairing["approve"]>>;

function buildMultiplePendingApprovalReply(pending: PendingPairingEntry[]): { text: string } {
  return {
    text:
      `${formatPendingRequests(pending)}\n\n` +
      "Multiple pending requests found. Approve one explicitly:\n" +
      "/pair approve <requestId>\n" +
      "Or approve the most recent:\n" +
      "/pair approve latest",
  };
}

export function selectPendingApprovalRequest(params: {
  pending: PendingPairingEntry[];
  requested?: string;
}): { pending?: PendingPairingEntry; reply?: { text: string } } {
  const [firstPending, ...remainingPending] = params.pending;
  if (!firstPending) {
    return { reply: { text: "No pending device pairing requests." } };
  }

  if (!params.requested) {
    return remainingPending.length === 0
      ? { pending: firstPending }
      : { reply: buildMultiplePendingApprovalReply(params.pending) };
  }

  if (normalizeLowercaseStringOrEmpty(params.requested) === "latest") {
    let latest = firstPending;
    for (const pending of remainingPending) {
      if ((pending.ts ?? 0) > (latest.ts ?? 0)) {
        latest = pending;
      }
    }
    return { pending: latest };
  }

  return {
    pending: params.pending.find((entry) => entry.requestId === params.requested),
  };
}

function formatApprovedPairingReply(approved: ApprovedPairingEntry): { text: string } {
  const label = normalizeOptionalString(approved.device.displayName) || approved.device.deviceId;
  const platform = normalizeOptionalString(approved.device.platform);
  const platformLabel = platform ? ` (${platform})` : "";
  return { text: `✅ Paired ${label}${platformLabel}.` };
}

/** The Gateway refuses an approval while another live node holds the requested device identity. */
function isDeviceIdentityInUseRefusal(error: unknown): error is Error {
  if (!isGatewayClientRequestError(error) || error.gatewayCode !== "UNAVAILABLE") {
    return false;
  }
  const details = error.details;
  return (
    typeof details === "object" &&
    details !== null &&
    "code" in details &&
    details.code === "DEVICE_IDENTITY_IN_USE"
  );
}

export async function approvePendingPairingRequest(params: {
  requestId: string;
  pairing: ManualPairing;
}): Promise<{ text: string }> {
  try {
    return formatApprovedPairingReply(await params.pairing.approve(params.requestId));
  } catch (error) {
    if (isGatewayClientRequestError(error) && error.gatewayCode === "INVALID_REQUEST") {
      if (error.message === "device pairing approval denied") {
        return {
          text: "⚠️ Device pairing approval was denied. Ask an administrator to review the pending request.",
        };
      }
      return { text: `⚠️ ${error.message}` };
    }
    if (isDeviceIdentityInUseRefusal(error)) {
      // The message names both nodes and how to hand the identity over, without connection details.
      return { text: `⚠️ ${error.message}` };
    }
    throw error;
  }
}

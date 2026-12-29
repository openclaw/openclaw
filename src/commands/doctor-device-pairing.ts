import fs from "node:fs";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { normalizeUniqueSingleOrTrimmedStringList } from "@openclaw/normalization-core/string-normalization";
import { sanitizeTerminalText } from "../../packages/terminal-core/src/safe-text.js";
import {
  formatCliCommand,
  formatNonDevRecoveryCommand,
  formatRecoveryCommand,
} from "../cli/command-format.js";
import { quoteCliArg } from "../cli/quote-cli-arg.js";
import { isDefaultStateDir, resolveStateDir } from "../config/paths.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { HealthFinding } from "../flows/health-checks.js";
import { decodeClientNativeTokenRole } from "../infra/client-credential-operations.js";
import { loadDeviceAuthTokens } from "../infra/device-auth-store.js";
import { loadDeviceIdentityIfPresentAsync } from "../infra/device-identity-async.js";
import type { DeviceIdentity } from "../infra/device-identity-store.js";
import {
  summarizeDeviceTokens,
  type DeviceAuthTokenSummary,
} from "../infra/device-pairing-tokens.js";
import {
  listApprovedPairedDeviceRoles,
  listDevicePairingReadOnly,
  type DevicePairingPendingRequest,
  type PairedDevice,
} from "../infra/device-pairing.js";
import { formatErrorMessage } from "../infra/errors.js";
import { normalizeDeviceAuthScopes, type DeviceAuthEntry } from "../shared/device-auth.js";
import { roleScopesAllow } from "../shared/operator-scope-compat.js";
import { shortenHomeInString } from "../utils.js";

const DEVICE_PAIRING_CHECK_ID = "core/doctor/device-pairing";

type GatewayListedPairedDevice = Omit<PairedDevice, "tokens" | "approvedScopes"> & {
  tokens?: DeviceAuthTokenSummary[];
};

type GatewayDevicePairingPayload = {
  pending: DevicePairingPendingRequest[];
  paired: GatewayListedPairedDevice[];
};

type DoctorPairedDevice = Omit<PairedDevice, "tokens"> & {
  tokenSummaries: DeviceAuthTokenSummary[];
};

type DoctorPairingSnapshot = {
  pending: DevicePairingPendingRequest[];
  paired: DoctorPairedDevice[];
  nativeGatewayOwner: string | null;
};

function normalizeGatewayPairedDevice(device: GatewayListedPairedDevice): DoctorPairedDevice {
  return {
    ...device,
    tokenSummaries: device.tokens ?? [],
  };
}

function normalizeLocalPairedDevice(device: PairedDevice): DoctorPairedDevice {
  return {
    ...device,
    tokenSummaries: summarizeDeviceTokens(device.tokens) ?? [],
  };
}

function resolveNativeLocalGatewayOwner(): string {
  if (isDefaultStateDir(process.env)) {
    return "local";
  }
  let stateDir = resolveStateDir(process.env);
  try {
    stateDir = fs.realpathSync(stateDir);
  } catch {}
  if (process.platform === "darwin") {
    stateDir = stateDir.replace(/^\/private(?=\/(?:etc|tmp|var)(?:\/|$))/, "");
  }
  return `local:${sha256Hex(stateDir.trim())}`;
}

async function loadDoctorPairingSnapshot(params: {
  cfg: OpenClawConfig;
  healthOk: boolean;
}): Promise<DoctorPairingSnapshot | null> {
  if (params.healthOk) {
    try {
      const { bindAgentToolGatewayRequest } = await import("../agents/tools/in-process-gateway.js");
      const requestGateway = bindAgentToolGatewayRequest({ hostedOnly: true });
      const payload = await requestGateway<GatewayDevicePairingPayload>({
        method: "device.pair.list",
        timeoutMs: 5_000,
        sharedStateMode: "read-only",
        config: params.cfg,
      });
      return {
        pending: payload.pending,
        paired: payload.paired.map(normalizeGatewayPairedDevice),
        nativeGatewayOwner:
          params.cfg.gateway?.mode === "remote" || process.env.OPENCLAW_GATEWAY_URL?.trim()
            ? null
            : resolveNativeLocalGatewayOwner(),
      };
    } catch {}
  }
  if (params.cfg.gateway?.mode === "remote") {
    return null;
  }
  const local = await listDevicePairingReadOnly();
  return {
    pending: local.pending,
    paired: local.paired.map(normalizeLocalPairedDevice),
    nativeGatewayOwner: resolveNativeLocalGatewayOwner(),
  };
}

function resolveApprovedScopes(
  device: Pick<DoctorPairedDevice, "approvedScopes" | "scopes">,
): string[] {
  return normalizeDeviceAuthScopes(device.approvedScopes ?? device.scopes);
}

function formatValues(values: string[]): string {
  return values.length > 0 ? values.join(", ") : "none";
}

function formatCliArgs(args: string[]): string {
  return formatRecoveryCommand(args.map(quoteCliArg).join(" "));
}

function formatRotateCommand(deviceId: string, role: string): string {
  return formatCliArgs(["openclaw", "devices", "rotate", "--device", deviceId, "--role", role]);
}

function describeDevice(params: {
  deviceId: string;
  displayName?: string;
  clientId?: string;
}): string {
  const label =
    sanitizeTerminalText(params.displayName?.trim() || "") ||
    sanitizeTerminalText(params.clientId?.trim() || "");
  return label ? `${label} (${params.deviceId})` : params.deviceId;
}

function findTokenSummary(
  device: DoctorPairedDevice,
  role: string,
): DeviceAuthTokenSummary | undefined {
  const normalizedRole = role.trim();
  return device.tokenSummaries.find((entry) => entry.role === normalizedRole && !entry.revokedAtMs);
}

function tokenExceedsApprovedScopes(
  device: DoctorPairedDevice,
  token: DeviceAuthTokenSummary,
): boolean {
  return (
    token.scopes.length > 0 &&
    !roleScopesAllow({
      role: token.role,
      requestedScopes: token.scopes,
      allowedScopes: resolveApprovedScopes(device),
    })
  );
}

function collectPendingPairingFindings(snapshot: DoctorPairingSnapshot): HealthFinding[] {
  const pairedByDeviceId = new Map(snapshot.paired.map((device) => [device.deviceId, device]));
  return snapshot.pending.map((pending): HealthFinding => {
    const paired = pairedByDeviceId.get(pending.deviceId);
    const deviceLabel = describeDevice(pending);
    const approveCommand = formatCliArgs(["openclaw", "devices", "approve", pending.requestId]);
    const inspectCommand = formatCliArgs(["openclaw", "devices", "list"]);
    const fixHint = `Review with ${inspectCommand}, then approve with ${approveCommand}.`;
    const finding = {
      checkId: DEVICE_PAIRING_CHECK_ID,
      severity: "warning" as const,
      category: "fix-now" as const,
      docsUrl: "https://docs.openclaw.ai/cli/devices",
      path: "devices.pending",
      target: `${pending.deviceId}:${pending.requestId}`,
      fixHint,
    };
    if (!paired) {
      return {
        ...finding,
        category: "recommended",
        requirement: "first-time",
        message: `Pending device pairing request ${pending.requestId} for ${deviceLabel}. ${fixHint}`,
      };
    }
    if (paired.publicKey !== pending.publicKey) {
      const removeCommand = formatCliArgs(["openclaw", "devices", "remove", pending.deviceId]);
      const repairHint = `Remove the stale record with ${removeCommand}, then rerun ${inspectCommand} and approve with ${approveCommand}.`;
      return {
        ...finding,
        requirement: "public-key-repair",
        message: `Pending device repair ${pending.requestId} for ${deviceLabel}: the current device identity no longer matches the approved pairing record. This commonly loops on pairing-required for an already paired device. ${repairHint}`,
        fixHint: repairHint,
      };
    }
    const requestedRoles = normalizeUniqueSingleOrTrimmedStringList(
      [pending.roles, pending.role].flat(),
    );
    const approvedRoles = listApprovedPairedDeviceRoles(paired);
    if (requestedRoles.some((role) => !approvedRoles.includes(role))) {
      return {
        ...finding,
        category: "recommended",
        requirement: "role-upgrade",
        message: `Pending role upgrade ${pending.requestId} for ${deviceLabel}: approved roles [${formatValues(approvedRoles)}], requested roles [${formatValues(requestedRoles)}]. ${fixHint}`,
      };
    }
    const approvedScopes = resolveApprovedScopes(paired);
    const requestedScopes = normalizeDeviceAuthScopes(pending.scopes);
    if (
      requestedRoles.some(
        (role) =>
          !roleScopesAllow({
            role,
            requestedScopes: requestedScopes.filter((scope) =>
              role === "operator" ? scope.startsWith("operator.") : !scope.startsWith("operator."),
            ),
            allowedScopes: approvedScopes,
          }),
      )
    ) {
      return {
        ...finding,
        category: "recommended",
        requirement: "scope-upgrade",
        message: `Pending scope upgrade ${pending.requestId} for ${deviceLabel}: approved scopes [${formatValues(approvedScopes)}], requested scopes [${formatValues(requestedScopes)}]. ${fixHint}`,
      };
    }
    return {
      ...finding,
      requirement: "repair",
      message: `Pending device repair ${pending.requestId} for ${deviceLabel}: the device is already paired, but a new approval is still required before the requested auth can be used. ${fixHint}`,
    };
  });
}

function collectPairedRecordFindings(snapshot: DoctorPairingSnapshot): HealthFinding[] {
  const findings: HealthFinding[] = [];
  for (const device of snapshot.paired) {
    const deviceLabel = describeDevice(device);
    const finding = {
      checkId: DEVICE_PAIRING_CHECK_ID,
      severity: "warning" as const,
      category: "fix-now" as const,
      docsUrl: "https://docs.openclaw.ai/cli/devices",
      path: "devices.paired",
      target: device.deviceId,
    };
    const approvedRoles = listApprovedPairedDeviceRoles(device);
    const approvedScopes = resolveApprovedScopes(device);
    if (approvedRoles.includes("operator") && approvedScopes.length === 0) {
      findings.push({
        ...finding,
        requirement: "missing-operator-scope-baseline",
        message: `Paired device ${deviceLabel} is missing its approved operator scope baseline. Scope upgrades can get stuck in pairing-required until the device repairs or is re-approved.`,
        fixHint: `Run ${formatCliArgs(["openclaw", "devices", "list"])} to inspect the device, reconnect it to request the intended scopes, then approve only the scopes you recognize.`,
      });
    }
    for (const role of approvedRoles) {
      const token = findTokenSummary(device, role);
      const rotateCommand = formatRotateCommand(device.deviceId, role);
      if (!token) {
        findings.push({
          ...finding,
          target: role ? `${device.deviceId}:${role}` : device.deviceId,
          requirement: "missing-active-role-token",
          message: `Paired device ${deviceLabel} has no active ${role} device token even though the role is approved. This commonly ends in pairing-required or device-token-mismatch. Rotate a fresh token with ${rotateCommand}.`,
          fixHint: `Rotate a fresh token with ${rotateCommand}.`,
        });
        continue;
      }
      if (tokenExceedsApprovedScopes(device, token)) {
        const recoveryCommand = role === "node" ? `${rotateCommand} --no-scopes` : rotateCommand;
        findings.push({
          ...finding,
          target: role ? `${device.deviceId}:${role}` : device.deviceId,
          requirement: "token-outside-approved-scope",
          message: `Paired device ${deviceLabel} has a ${role} token outside the approved scope baseline [${formatValues(approvedScopes)}]. Rotate it with ${recoveryCommand}.`,
          fixHint: `Rotate it with ${recoveryCommand}.`,
        });
      }
    }
  }
  return findings;
}

function describeLocalDeviceAuthReadFailure(subject: string, error: unknown): HealthFinding {
  const inspectCommand = formatCliArgs(["openclaw", "devices", "list"]);
  return {
    checkId: DEVICE_PAIRING_CHECK_ID,
    severity: "warning",
    category: "fix-now",
    docsUrl: "https://docs.openclaw.ai/cli/devices",
    path: "identity.device-auth",
    requirement: "local-device-auth-unreadable",
    message: `Could not read ${subject}, so local device token scopes were not checked: ${sanitizeTerminalText(shortenHomeInString(formatErrorMessage(error)))}`,
    fixHint: `Keep the client credential store and correct the reported access or corruption error, then rerun ${formatNonDevRecoveryCommand("openclaw doctor")} and inspect the device with ${inspectCommand}.`,
  };
}

async function collectLocalDeviceAuthFindings(
  snapshot: DoctorPairingSnapshot,
): Promise<HealthFinding[]> {
  let identity: DeviceIdentity | null;
  try {
    identity = await loadDeviceIdentityIfPresentAsync({ env: process.env });
  } catch (error) {
    return [describeLocalDeviceAuthReadFailure("the local device identity", error)];
  }
  if (!identity) {
    return [];
  }
  let localTokens: DeviceAuthEntry[];
  try {
    localTokens = await loadDeviceAuthTokens({
      deviceId: identity.deviceId,
      env: process.env,
    });
  } catch (error) {
    return [describeLocalDeviceAuthReadFailure("the local device auth token inventory", error)];
  }
  const paired = snapshot.paired.find((device) => device.deviceId === identity.deviceId);
  if (!paired) {
    return [];
  }
  const deviceLabel = describeDevice(paired);
  const findings: HealthFinding[] = [];
  const approvedRoles = new Set(listApprovedPairedDeviceRoles(paired));
  const reconnectMacApp =
    "Reconnect the OpenClaw Mac app to this Gateway with shared gateway auth to refresh it";
  for (const entry of localTokens) {
    const decoded = decodeClientNativeTokenRole(entry.role.trim());
    const role = decoded.role.trim();
    if (!role) {
      continue;
    }
    const isNative = decoded.gateway !== null;
    if (isNative && decoded.gateway !== snapshot.nativeGatewayOwner) {
      continue;
    }
    const finding = {
      checkId: DEVICE_PAIRING_CHECK_ID,
      severity: "warning" as const,
      category: "fix-now" as const,
      docsUrl: "https://docs.openclaw.ai/cli/devices",
      path: "identity.device-auth",
      target: `${paired.deviceId}:${role}`,
    };
    const pairedToken = findTokenSummary(paired, role);
    if (!pairedToken) {
      if (approvedRoles.has(role)) {
        continue;
      }
      const fixHint = isNative
        ? `${reconnectMacApp}.`
        : `Reconnect with shared gateway auth to refresh local auth, or remove the stale cached ${role} auth entry.`;
      findings.push({
        ...finding,
        requirement: "local-role-no-longer-approved",
        message: `Local cached ${role} device auth for ${deviceLabel} no longer has a matching active gateway token, and that role is no longer approved for this device. ${fixHint}`,
        fixHint,
      });
      continue;
    }
    if (isNative && tokenExceedsApprovedScopes(paired, pairedToken)) {
      continue;
    }
    const rotateCommand = formatRotateCommand(paired.deviceId, role);
    const gatewayIssuedAtMs = pairedToken.rotatedAtMs ?? pairedToken.createdAtMs;
    if (entry.updatedAtMs < gatewayIssuedAtMs) {
      const fixHint = isNative
        ? `${reconnectMacApp}.`
        : `Reconnect with shared gateway auth to refresh it, or rotate again with ${rotateCommand}.`;
      findings.push({
        ...finding,
        requirement: "local-token-stale",
        message: `Local cached ${role} device token for ${deviceLabel} predates the gateway rotation. This is a stale device-token pattern and can fail with device token mismatch. ${fixHint}`,
        fixHint,
      });
      continue;
    }
    const cachedScopes = normalizeDeviceAuthScopes(entry.scopes);
    const pairedScopes = normalizeDeviceAuthScopes(pairedToken.scopes);
    const scopesGrantSameAccess =
      cachedScopes.join("\n") === pairedScopes.join("\n") ||
      (roleScopesAllow({ role, requestedScopes: cachedScopes, allowedScopes: pairedScopes }) &&
        roleScopesAllow({ role, requestedScopes: pairedScopes, allowedScopes: cachedScopes }));
    if (!scopesGrantSameAccess) {
      const fixHint = isNative
        ? `Rotate with ${rotateCommand}, then reconnect the OpenClaw Mac app to this Gateway with shared gateway auth.`
        : `Reconnect with shared gateway auth to refresh it, or rotate with ${rotateCommand}.`;
      findings.push({
        ...finding,
        requirement: "local-scopes-mismatch",
        message: `Local cached ${role} device scopes for ${deviceLabel} differ from the gateway record. Cached scopes [${formatValues(cachedScopes)}], gateway scopes [${formatValues(pairedScopes)}]. ${fixHint}`,
        fixHint,
      });
    }
  }
  return findings;
}

async function collectLegacyPairingStoreFindings(cfg: OpenClawConfig): Promise<HealthFinding[]> {
  if (cfg.gateway?.mode === "remote") {
    return [];
  }
  const { listLegacyPairingStoreFiles } = await import("../infra/pairing-files.js");
  return (await listLegacyPairingStoreFiles()).map((filePath): HealthFinding => ({
    checkId: DEVICE_PAIRING_CHECK_ID,
    severity: "warning",
    category: "fix-now",
    docsUrl: "https://docs.openclaw.ai/cli/devices",
    message: `Legacy pairing store ${filePath} has not been imported into SQLite. Stop the Gateway and run openclaw doctor --fix. Unreadable sources remain in place for repair.`,
    path: "devices.legacy-store",
    requirement: "pairing-store-legacy-file",
    fixHint:
      "Stop the Gateway and run openclaw doctor --fix to import and archive the legacy pairing stores.",
  }));
}

export async function collectDevicePairingHealthFindings(params: {
  cfg: OpenClawConfig;
  healthOk?: boolean;
  env?: NodeJS.ProcessEnv;
}): Promise<HealthFinding[]> {
  const legacyStoreFindings = await collectLegacyPairingStoreFindings(params.cfg);
  const { detectLegacyDeviceAuth } = await import("../infra/state-migrations.device-auth.js");
  const deviceAuth = detectLegacyDeviceAuth({ stateDir: resolveStateDir(params.env) });
  if (deviceAuth.sourcePresent) {
    try {
      await loadDeviceIdentityIfPresentAsync({ env: params.env ?? process.env });
    } catch {
      const fixCommand = formatCliCommand("openclaw doctor --fix", params.env);
      const fixHint = `Stop the Gateway and run ${fixCommand} to finish local credential migration or repair.`;
      legacyStoreFindings.push({
        checkId: DEVICE_PAIRING_CHECK_ID,
        severity: "warning",
        category: "fix-now",
        docsUrl: "https://docs.openclaw.ai/cli/devices",
        message: `Legacy device auth store ${sanitizeTerminalText(deviceAuth.sourcePath)} is still present and local credentials require migration or repair. ${fixHint}`,
        path: "identity.device-auth",
        requirement: "device-auth-store-legacy-file",
        fixHint,
      });
    }
  }
  const snapshot = await loadDoctorPairingSnapshot({
    cfg: params.cfg,
    healthOk: params.healthOk ?? false,
  });
  if (!snapshot) {
    return legacyStoreFindings;
  }
  return [
    ...legacyStoreFindings,
    ...collectPendingPairingFindings(snapshot),
    ...collectPairedRecordFindings(snapshot),
    ...(await collectLocalDeviceAuthFindings(snapshot)),
  ];
}

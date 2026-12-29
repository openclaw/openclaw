import { coerceErrorMessage as normalizeErrorMessage } from "@openclaw/normalization-core/error-coercion";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
  normalizeStringifiedOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import {
  normalizeUniqueTrimmedStringList,
  uniqueStrings,
} from "@openclaw/normalization-core/string-normalization";
import { readConnectPairingRequiredMessage } from "../../packages/gateway-protocol/src/connect-error-details.js";
import { sanitizeForLog } from "../../packages/terminal-core/src/ansi.js";
import { terminalText } from "../../packages/terminal-core/src/safe-text.js";
import {
  getTerminalTableWidth,
  renderTerminalSafeTable,
} from "../../packages/terminal-core/src/table.js";
import { theme } from "../../packages/terminal-core/src/theme.js";
import type { GatewayCallBinding } from "../gateway/call-options.js";
import { formatGatewayTransportErrorJson, gatewayCallBindingFor } from "../gateway/call.js";
import { resolveGatewayUrlOverride } from "../gateway/client-bootstrap.js";
import { projectGatewayUrlForDiagnostics } from "../gateway/connection-details.js";
import type {
  DevicePairingList,
  DeviceTokenSummary,
  PairedDevice,
  PendingDevice,
} from "../gateway/device-pairing-list.types.js";
import { ADMIN_SCOPE, PAIRING_SCOPE, type OperatorScope } from "../gateway/method-scopes.js";
import { isOperatorScope } from "../gateway/operator-scopes.js";
import {
  approveDevicePairing,
  formatDevicePairingForbiddenMessage,
} from "../infra/device-pairing-approval.js";
import { summarizeDeviceTokens } from "../infra/device-pairing-tokens.js";
import {
  listDevicePairing,
  type PairedDevice as InfraPairedDevice,
} from "../infra/device-pairing.js";
import { formatTimeAgo } from "../infra/format-time/format-relative.ts";
import { defaultRuntime } from "../runtime.js";
import { normalizeDeviceAuthScopes } from "../shared/device-auth.js";
import {
  resolvePendingDeviceApprovalState,
  type DevicePairingAccessSummary,
  type PendingDeviceApprovalKind,
} from "../shared/device-pairing-access.js";
import { formatCliCommand } from "./command-format.js";
import {
  assertLocalFallbackMatchesGatewayRequest,
  buildFallbackStateMismatchError,
  resolveLocalPairingFallback,
} from "./devices-cli-fallback.js";
import { callDevicesGateway as callGatewayCli, readUnlessAborted } from "./devices-cli-gateway.js";
import {
  findPairedDevicePendingNodeApprovalNotices,
  formatKeptOpenClawIdNote,
  formatOpenClawIdListNote,
  openclawIdSuffix,
  pairedDeviceMatchesNodeApprovalQuery,
  stringsMatch,
} from "./devices-cli-paired-notices.js";
import { isUnknownRequestIdError } from "./devices-cli.unknown-id.js";
import { ExpectedCliError } from "./expected-cli-error.js";
import { prepareCliGatewayStateAccess } from "./gateway-rpc.runtime.js";
import { runWithLocalStateOwner } from "./local-state-owner.js";
import { formatPairingApproveCommand } from "./pairing-command-format.js";

type DevicesRpcOpts = {
  url?: string;
  token?: string;
  password?: string;
  timeout?: string;
  json?: boolean;
  latest?: boolean;
  yes?: boolean;
  pending?: boolean;
  device?: string;
  role?: string;
  scope?: string[];
  scopes?: boolean;
  name?: string;
};

type ApprovePairingGatewayContext = {
  originalRequest: PendingDevice | null;
  pairingList: DevicePairingList | null;
  scopes?: OperatorScope[];
};

const OPERATOR_ROLE = "operator";
const OPERATOR_SCOPE_PREFIX = "operator.";

function isDevicePairingApprovalDenied(error: unknown): boolean {
  return normalizeLowercaseStringOrEmpty(normalizeErrorMessage(error)).includes(
    "device pairing approval denied",
  );
}

function isScopeUpgradePendingApproval(error: unknown): boolean {
  return (
    readConnectPairingRequiredMessage(normalizeErrorMessage(error))?.reason === "scope-upgrade"
  );
}

function redactLocalPairedDevice(device: InfraPairedDevice): PairedDevice {
  const { tokens, ...rest } = device;
  return {
    ...rest,
    tokens: summarizeDeviceTokens(tokens),
  };
}

type AdminReadFailure = { reason: string; nextStep: string };

function approveCommandFor(requestId: string, opts: DevicesRpcOpts, recovery = false) {
  const given = resolveGatewayUrlOverride({ gatewayUrl: opts.url });
  const fromEnv = given.source === "env";
  const url = fromEnv && !recovery ? undefined : given.url;
  const hideUrl = url !== undefined && projectGatewayUrlForDiagnostics(url) !== url;
  const explicit = normalizeOptionalString(opts.token) ?? normalizeOptionalString(opts.password);
  const envCredential =
    !fromEnv || explicit
      ? undefined
      : normalizeOptionalString(process.env.OPENCLAW_GATEWAY_TOKEN)
        ? ["OPENCLAW_GATEWAY_TOKEN", "--token"]
        : normalizeOptionalString(process.env.OPENCLAW_GATEWAY_PASSWORD)
          ? ["OPENCLAW_GATEWAY_PASSWORD", "--password"]
          : undefined;
  return {
    command: formatPairingApproveCommand("devices", requestId, {
      ...opts,
      url: hideUrl ? "<original-gateway-url>" : url,
    }),
    reuse: [
      ...(fromEnv && (!recovery || hideUrl) ? ["OPENCLAW_GATEWAY_URL"] : []),
      ...(envCredential ? [recovery ? envCredential.join(" as ") : envCredential[0]] : []),
      ...(hideUrl && !fromEnv ? ["--url"] : []),
      ...(normalizeOptionalString(opts.token) ? ["--token"] : []),
      ...(normalizeOptionalString(opts.password) ? ["--password"] : []),
    ],
  };
}

async function readGatewayPairingList(
  opts: DevicesRpcOpts,
  signal: AbortSignal | undefined,
  onAdminReadFailed: ((failure: AdminReadFailure) => void) | undefined,
): Promise<DevicePairingList> {
  const admitted: {
    method?: string;
    scopes?: readonly string[];
    roleAllowsAdmin?: boolean;
    binding?: GatewayCallBinding;
  } = {};
  const list = parseDevicePairingList(
    await callGatewayCli(
      "device.pair.list",
      opts,
      {},
      {
        scopes: [PAIRING_SCOPE],
        signal,
        onHelloOk: (hello) => {
          admitted.method = hello.auth?.method;
          admitted.scopes = hello.auth?.scopes;
          admitted.roleAllowsAdmin = hello.auth?.roleAllowsAdmin;
          admitted.binding = gatewayCallBindingFor(hello);
        },
      },
    ),
  );
  const [own, ...others] = list.paired;
  const ownToken = own?.tokens?.find((token) => token.role === OPERATOR_ROLE && !token.revokedAtMs);
  if (
    !onAdminReadFailed ||
    admitted.method !== "device-token" ||
    admitted.scopes?.includes(ADMIN_SCOPE) ||
    admitted.roleAllowsAdmin === false ||
    others.length > 0 ||
    !ownToken?.scopes?.includes(ADMIN_SCOPE)
  ) {
    return list;
  }
  if (!admitted.binding) {
    onAdminReadFailed({
      reason: "The Gateway's reply did not identify this device sign-in.",
      nextStep: "Pass the Gateway token or password with --token or --password.",
    });
    return list;
  }
  signal?.throwIfAborted();
  const adminRead: { scopes?: readonly string[] } = {};
  try {
    const full = parseDevicePairingList(
      await callGatewayCli(
        "device.pair.list",
        opts,
        {},
        {
          scopes: [ADMIN_SCOPE],
          boundTo: admitted.binding,
          signal,
          onHelloOk: (hello) => {
            adminRead.scopes = hello.auth?.scopes;
          },
        },
      ),
    );
    if (adminRead.scopes?.some((scope) => scope === ADMIN_SCOPE || scope === PAIRING_SCOPE)) {
      return full;
    }
    onAdminReadFailed({
      reason: "The Gateway admitted this device's connection without operator.admin.",
      nextStep:
        "Use a device that is already an administrator, or pass the Gateway token or password with --token or --password.",
    });
    return list;
  } catch (error) {
    signal?.throwIfAborted();
    const [firstLine = ""] = normalizeErrorMessage(error).split(/\r?\n/u, 1);
    onAdminReadFailed({
      reason: projectGatewayUrlForDiagnostics(sanitizeForLog(firstLine)),
      nextStep: "Run the command again to retry.",
    });
    return list;
  }
}

async function listPairingWithFallback(
  opts: DevicesRpcOpts,
  signal?: AbortSignal,
  onAdminReadFailed?: (failure: AdminReadFailure) => void,
): Promise<DevicePairingList> {
  try {
    return await readGatewayPairingList(opts, signal, onAdminReadFailed);
  } catch (error) {
    signal?.throwIfAborted();
    const fallback = await resolveLocalPairingFallback(opts, error, signal);
    signal?.throwIfAborted();
    if (!fallback) {
      throw error;
    }
    await prepareCliGatewayStateAccess();
    const local = await listDevicePairing();
    const list = {
      pending: local.pending as PendingDevice[],
      paired: local.paired.map((device) => redactLocalPairedDevice(device)),
    };
    assertLocalFallbackMatchesGatewayRequest(fallback.details, list);
    if (opts.json !== true) {
      defaultRuntime.log(theme.warn(fallback.notice));
    }
    return list;
  }
}

async function approvePairingWithFallback(
  opts: DevicesRpcOpts,
  requestId: string,
  context: ApprovePairingGatewayContext,
): Promise<Record<string, unknown> | null> {
  const { scopes, originalRequest } = context;
  try {
    return await callGatewayCli(
      "device.pair.approve",
      opts,
      { requestId },
      scopes ? { scopes } : undefined,
    );
  } catch (error) {
    if (isDevicePairingApprovalDenied(error) && !scopes?.includes(ADMIN_SCOPE)) {
      try {
        return await callGatewayCli(
          "device.pair.approve",
          opts,
          { requestId },
          { scopes: [ADMIN_SCOPE] },
        );
      } catch (adminError) {
        if (isUnknownRequestIdError(adminError)) {
          return null;
        }
        throw adminError;
      }
    }
    const fallback = await resolveLocalPairingFallback(opts, error);
    if (!fallback) {
      if (isUnknownRequestIdError(error)) {
        return null;
      }
      throw error;
    }
    return await runWithLocalStateOwner({
      method: "device.pair.approve",
      params: { requestId },
      target: requestId,
      databaseEngine: "configured",
      onForeignOwner: "refuse",
      runLocal: async ({ env, assertCurrent }) => {
        const gatewayRequestId = normalizeOptionalString(fallback.details.requestId);
        let replacement: PendingDevice | null = null;
        if (gatewayRequestId && gatewayRequestId !== requestId) {
          const local = await listDevicePairing(env.OPENCLAW_STATE_DIR);
          const localList = {
            pending: local.pending as PendingDevice[],
            paired: local.paired.map((device) => redactLocalPairedDevice(device)),
          };
          context.pairingList = localList;
          replacement = findSameDeviceReplacementRequest({
            originalRequest,
            originalRequestId: requestId,
            gatewayRequestId,
            pending: localList.pending,
            paired: localList.paired,
          });
          if (!replacement) {
            const hasOriginalPending = Boolean(
              findPendingRequestById(localList.pending, requestId),
            );
            const hasGatewayPending = Boolean(
              findPendingRequestById(localList.pending, gatewayRequestId),
            );
            if (!hasOriginalPending && !hasGatewayPending) {
              return null;
            }
            throw buildFallbackStateMismatchError(fallback.details, []);
          }
        }
        const approvedRequestId = replacement?.requestId ?? requestId;
        const approved = await approveDevicePairing(
          approvedRequestId,
          {
            callerScopes: ["operator.admin"],
            isApprovalCurrent: () => {
              assertCurrent();
              return true;
            },
          },
          env.OPENCLAW_STATE_DIR,
        );
        if (!approved) {
          if (!replacement && gatewayRequestId && gatewayRequestId === requestId) {
            throw buildFallbackStateMismatchError(fallback.details, []);
          }
          return null;
        }
        if (approved.status === "forbidden") {
          throw new Error(formatDevicePairingForbiddenMessage(approved), { cause: error });
        }
        if (opts.json !== true) {
          if (replacement) {
            defaultRuntime.log(
              theme.warn(
                terminalText`Pending request ${sanitizeForLog(requestId)} was replaced by same-device repair ${sanitizeForLog(replacement.requestId)}; approving latest compatible request.`,
              ),
            );
          }
          defaultRuntime.log(theme.warn(fallback.notice));
        }
        return {
          requestId: approvedRequestId,
          ...(replacement
            ? {
                resolved: {
                  kind: "same-device-replacement",
                  requestedRequestId: requestId,
                  approvedRequestId,
                },
              }
            : {}),
          device: redactLocalPairedDevice(approved.device),
        };
      },
    });
  }
}

function parseDevicePairingList(value: unknown): DevicePairingList {
  const obj = typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  return {
    pending: Array.isArray(obj.pending) ? (obj.pending as PendingDevice[]) : [],
    paired: Array.isArray(obj.paired) ? (obj.paired as PairedDevice[]) : [],
  };
}

function normalizeDeviceRoles(request: PendingDevice): string[] {
  return normalizeUniqueTrimmedStringList([...(request.roles ?? []), request.role]);
}

function normalizeOperatorScopes(scopes: string[] | undefined): string[] {
  return normalizeDeviceAuthScopes(scopes).filter((scope) =>
    scope.startsWith(OPERATOR_SCOPE_PREFIX),
  );
}

function findPendingRequestById(
  pending: PendingDevice[] | undefined,
  requestId: string | null | undefined,
): PendingDevice | null {
  const normalizedRequestId = normalizeOptionalString(requestId);
  if (!normalizedRequestId) {
    return null;
  }
  return (
    pending?.find(
      (request) => normalizeOptionalString(request.requestId) === normalizedRequestId,
    ) ?? null
  );
}

function hasExactRoleMatch(original: PendingDevice, replacement: PendingDevice): boolean {
  const originalRoles = normalizeDeviceRoles(original);
  const replacementRoles = normalizeDeviceRoles(replacement);
  if (originalRoles.length !== replacementRoles.length) {
    return false;
  }
  const replacementRoleSet = new Set(replacementRoles);
  return originalRoles.every((role) => replacementRoleSet.has(role));
}

function hasCompatibleClientMetadata(original: PendingDevice, replacement: PendingDevice): boolean {
  return (["clientId", "clientMode"] as const).every((key) => {
    const before = normalizeOptionalString(original[key]);
    const after = normalizeOptionalString(replacement[key]);
    return !before || !after || before === after;
  });
}

function replacementScopesCoverOriginal(
  original: PendingDevice,
  replacement: PendingDevice,
  paired: PairedDevice | undefined,
): boolean {
  const originalScopes = uniqueStrings([
    ...normalizeDeviceAuthScopes(original.scopes),
    ...resolvePendingOperatorApprovalScopes(original, paired),
  ]);
  const replacementScopes = normalizeDeviceAuthScopes(replacement.scopes);
  const replacementScopeSet = new Set(replacementScopes);
  if (!originalScopes.every((scope) => replacementScopeSet.has(scope))) {
    return false;
  }
  return replacementScopes.every(
    (scope) => originalScopes.includes(scope) || scope === PAIRING_SCOPE,
  );
}

function findSameDeviceReplacementRequest(params: {
  originalRequest: PendingDevice | null;
  originalRequestId: string;
  gatewayRequestId: string;
  pending: PendingDevice[] | undefined;
  paired: PairedDevice[] | undefined;
}): PendingDevice | null {
  const originalRequestId = normalizeOptionalString(params.originalRequestId);
  if (!params.originalRequest || !originalRequestId) {
    return null;
  }
  if (normalizeOptionalString(params.originalRequest.requestId) !== originalRequestId) {
    return null;
  }
  const replacement = findPendingRequestById(params.pending, params.gatewayRequestId);
  if (!replacement) {
    return null;
  }
  if (
    !stringsMatch(params.originalRequest.deviceId, replacement.deviceId) ||
    !stringsMatch(params.originalRequest.publicKey, replacement.publicKey)
  ) {
    return null;
  }
  if (!hasExactRoleMatch(params.originalRequest, replacement)) {
    return null;
  }
  if (!hasCompatibleClientMetadata(params.originalRequest, replacement)) {
    return null;
  }
  const pairedByDeviceId = indexPairedDevices(params.paired);
  const originalPaired = lookupPairedDevice(pairedByDeviceId, params.originalRequest);
  const replacementPaired = lookupPairedDevice(pairedByDeviceId, replacement);
  if (!replacementScopesCoverOriginal(params.originalRequest, replacement, originalPaired)) {
    return null;
  }
  if (replacement.isRepair !== true && (!originalPaired || !replacementPaired)) {
    return null;
  }
  return replacement;
}

function resolvePairedOperatorScopes(paired: PairedDevice | undefined): string[] {
  const operatorToken = paired?.tokens?.find((token) => {
    const role = normalizeOptionalString(token.role);
    return role === OPERATOR_ROLE && !token.revokedAtMs;
  });
  return normalizeOperatorScopes(operatorToken?.scopes ?? paired?.scopes);
}

function resolvePendingOperatorApprovalScopes(
  request: PendingDevice,
  paired: PairedDevice | undefined,
): string[] {
  if (!normalizeDeviceRoles(request).includes(OPERATOR_ROLE)) {
    return [];
  }
  const requestedScopes = normalizeOperatorScopes(request.scopes);
  return requestedScopes.length > 0 ? requestedScopes : resolvePairedOperatorScopes(paired);
}

function resolvePairingCallScopes(operatorScopes: string[]): OperatorScope[] | undefined {
  if (operatorScopes.length === 0) {
    return undefined;
  }
  const out = new Set<OperatorScope>([PAIRING_SCOPE]);
  for (const scope of operatorScopes) {
    if (scope === ADMIN_SCOPE || !isOperatorScope(scope)) {
      return [ADMIN_SCOPE];
    }
    out.add(scope);
  }
  return [...out];
}

async function resolveTokenManagementScopes(
  opts: DevicesRpcOpts,
  target: { deviceId: string; role: string },
  requestedScopes?: string[],
): Promise<OperatorScope[] | undefined> {
  if (target.role !== OPERATOR_ROLE) {
    return [ADMIN_SCOPE];
  }
  const list = parseDevicePairingList(await callGatewayCli("device.pair.list", opts, {}));
  const paired = list.paired.find((device) => device.deviceId === target.deviceId);
  if (!paired) {
    return [ADMIN_SCOPE];
  }
  const token = paired.tokens?.find((entry) => entry.role === target.role);
  return resolvePairingCallScopes(
    normalizeOperatorScopes(requestedScopes ?? token?.scopes ?? paired.scopes),
  );
}

function selectLatestPendingRequest(pending: PendingDevice[] | undefined) {
  if (!pending?.length) {
    return null;
  }
  return pending.reduce((latest, current) => {
    const latestTs = typeof latest.ts === "number" ? latest.ts : 0;
    const currentTs = typeof current.ts === "number" ? current.ts : 0;
    return currentTs > latestTs ? current : latest;
  });
}

function formatTokenSummary(tokens: DeviceTokenSummary[] | undefined) {
  if (!tokens || tokens.length === 0) {
    return "none";
  }
  const parts = tokens
    .map((t) => terminalText`${sanitizeForLog(t.role)}${t.revokedAtMs ? " (revoked)" : ""}`)
    .toSorted((a, b) => a.localeCompare(b));
  return parts.join(", ");
}

function formatPendingDeviceIdentity(request: PendingDevice): string {
  return terminalText`${sanitizeForLog(
    normalizeOptionalString(request.displayName) ?? normalizeOptionalString(request.deviceId) ?? "",
  )}`;
}

function formatAccessSummary(access: DevicePairingAccessSummary | null): string {
  if (!access) {
    return "none";
  }
  const roles = access.roles.length > 0 ? access.roles.map(sanitizeForLog).join(", ") : "none";
  const scopes = access.scopes.length > 0 ? access.scopes.map(sanitizeForLog).join(", ") : "none";
  return terminalText`roles: ${roles}; scopes: ${scopes}`;
}

const PENDING_APPROVAL_COPY: Record<PendingDeviceApprovalKind, { label: string; note: string }> = {
  "new-pairing": {
    label: "new pairing",
    note: "First-time device pairing request.",
  },
  "role-upgrade": {
    label: "role upgrade",
    note: "Already paired. Requested role exceeds the current approval, so reconnect stays blocked until you approve this upgrade.",
  },
  "scope-upgrade": {
    label: "scope upgrade",
    note: "Already paired. Requested scopes exceed the current approval, so reconnect stays blocked until you approve this upgrade.",
  },
  "re-approval": {
    label: "re-approval",
    note: "Already paired. Approval-bound device details changed, so OpenClaw created a fresh request instead of silently reusing the old approval.",
  },
};

function indexPairedDevices(paired: PairedDevice[] | undefined): Map<string, PairedDevice> {
  const out = new Map<string, PairedDevice>();
  for (const device of paired ?? []) {
    const deviceId = normalizeOptionalString(device.deviceId);
    if (deviceId) {
      out.set(deviceId, device);
    }
  }
  return out;
}

function lookupPairedDevice(
  pairedByDeviceId: ReadonlyMap<string, PairedDevice>,
  request: Pick<PendingDevice, "deviceId" | "publicKey">,
): PairedDevice | undefined {
  const normalizedDeviceId = normalizeOptionalString(request.deviceId);
  if (!normalizedDeviceId) {
    return undefined;
  }
  const paired = pairedByDeviceId.get(normalizedDeviceId);
  if (!paired) {
    return undefined;
  }
  const requestPublicKey = normalizeOptionalString(request.publicKey);
  const pairedPublicKey = normalizeOptionalString(paired.publicKey);
  if (requestPublicKey && pairedPublicKey && requestPublicKey !== pairedPublicKey) {
    return undefined;
  }
  return paired;
}

function failDevicesCommand(json: boolean | undefined, ...lines: string[]): void {
  if (json) {
    const message = lines.join("\n");
    throw new ExpectedCliError({ message, humanOutput: message, machineOutput: message });
  }
  for (const line of lines) {
    defaultRuntime.error(line);
  }
  defaultRuntime.exit(1);
}

export async function runDevicesListCommand(opts: DevicesRpcOpts): Promise<void> {
  let list: DevicePairingList | null;
  try {
    list = await readUnlessAborted((signal) =>
      listPairingWithFallback(opts, signal, ({ reason, nextStep }) => {
        defaultRuntime.error(
          [
            theme.warn(
              `Could not read other devices with operator.admin, so only this device's entries are shown. ${nextStep}`,
            ),
            terminalText`Reason: ${reason}`,
          ].join("\n"),
        );
      }),
    );
  } catch (error) {
    if (opts.json) {
      const payload = formatGatewayTransportErrorJson(error);
      if (payload) {
        defaultRuntime.writeJson(payload);
        defaultRuntime.exit(1);
        return;
      }
    }
    throw error;
  }
  if (!list) {
    return;
  }
  const pairedByDeviceId = indexPairedDevices(list.paired);
  if (opts.json) {
    defaultRuntime.writeJson(list);
    return;
  }
  if (list.pending.length) {
    const tableWidth = getTerminalTableWidth();
    defaultRuntime.log(`${theme.heading("Pending")} ${theme.muted(`(${list.pending.length})`)}`);
    defaultRuntime.log(
      renderTerminalSafeTable({
        width: tableWidth,
        columns: [
          { key: "Request", header: "Request", minWidth: 10 },
          { key: "Device", header: "Device", minWidth: 16, flex: true },
          { key: "Requested", header: "Requested", minWidth: 20, flex: true },
          { key: "Approved", header: "Approved", minWidth: 20, flex: true },
          { key: "Age", header: "Age", minWidth: 8 },
          { key: "Status", header: "Status", minWidth: 12 },
        ],
        rows: list.pending.map((req) => {
          const approval = resolvePendingDeviceApprovalState(
            req,
            lookupPairedDevice(pairedByDeviceId, req),
          );
          const statusParts = [PENDING_APPROVAL_COPY[approval.kind].label];
          if (req.isRepair) {
            statusParts.push("repair");
          }
          return {
            Request: req.requestId,
            Device: `${formatPendingDeviceIdentity(req)}${req.remoteIp ? terminalText` · ${sanitizeForLog(req.remoteIp)}` : ""}`,
            Requested: formatAccessSummary(approval.requested),
            Approved: formatAccessSummary(approval.approved),
            Age: typeof req.ts === "number" ? formatTimeAgo(Date.now() - req.ts) : "",
            Status: statusParts.join(", "),
          };
        }),
      }).trimEnd(),
    );
  }
  if (list.paired.length) {
    const tableWidth = getTerminalTableWidth();
    const rows = list.paired.map((device) => ({
      Device:
        sanitizeForLog(
          device.operatorLabel || device.displayName || device.clientId || device.deviceId,
        ) + openclawIdSuffix(device),
      "Device ID": sanitizeForLog(device.deviceId),
      Roles: device.roles?.length ? device.roles.map(sanitizeForLog).join(", ") : "",
      Scopes: device.scopes?.length ? device.scopes.map(sanitizeForLog).join(", ") : "",
      Tokens: formatTokenSummary(device.tokens),
      IP: device.remoteIp ? sanitizeForLog(device.remoteIp) : "",
    }));
    defaultRuntime.log(`${theme.heading("Paired")} ${theme.muted(`(${list.paired.length})`)}`);
    defaultRuntime.log(
      renderTerminalSafeTable({
        width: tableWidth,
        columns: [
          { key: "Device", header: "Device", minWidth: 16, flex: true },
          { key: "Device ID", header: "Device ID", minWidth: 12, flex: true },
          { key: "Roles", header: "Roles", minWidth: 12, flex: true },
          { key: "Scopes", header: "Scopes", minWidth: 12, flex: true },
          { key: "Tokens", header: "Tokens", minWidth: 12, flex: true },
          { key: "IP", header: "IP", minWidth: 12 },
        ],
        rows,
      }).trimEnd(),
    );
    defaultRuntime.log(theme.muted("Full device IDs"));
    for (const row of rows) {
      defaultRuntime.log(`  ${row["Device ID"]}  ${row.Device}`);
    }
    const openclawIdNote = formatOpenClawIdListNote(list.paired);
    if (openclawIdNote) {
      defaultRuntime.log(theme.muted(openclawIdNote));
    }
    const nodeApprovalNotices = findPairedDevicePendingNodeApprovalNotices(opts, list.paired);
    for (const notice of nodeApprovalNotices) {
      defaultRuntime.log(theme.warn(notice));
    }
  }
  if (!list.pending.length && !list.paired.length) {
    defaultRuntime.log(theme.muted("No device pairing entries."));
  }
}

export async function runDevicesDeleteCommand(
  operation: "remove" | "reject",
  id: string,
  opts: DevicesRpcOpts,
): Promise<void> {
  const trimmed = operation === "remove" ? id.trim() : normalizeOptionalString(id);
  const field = operation === "remove" ? "deviceId" : "requestId";
  if (!trimmed) {
    failDevicesCommand(
      opts.json,
      terminalText`${field} is required. Run ${formatCliCommand("openclaw devices list")} to choose a ${operation === "remove" ? "paired device" : "pending request"}.`,
    );
    return;
  }
  let result: unknown;
  try {
    result = await callGatewayCli(`device.pair.${operation}`, opts, { [field]: trimmed });
  } catch (error) {
    if (!isUnknownRequestIdError(error, field)) {
      throw error;
    }
    failDevicesCommand(
      opts.json,
      terminalText`No ${operation === "remove" ? "paired device" : "pending device request"} matches ${sanitizeForLog(trimmed)}. Run ${formatCliCommand("openclaw devices list")} and retry with the current ${field}.`,
    );
    return;
  }
  if (opts.json) {
    defaultRuntime.writeJson(result);
    return;
  }
  const deviceId = operation === "remove" ? trimmed : (result as { deviceId?: string })?.deviceId;
  defaultRuntime.log(
    `${theme.warn(operation === "remove" ? "Removed" : "Rejected")} ${theme.command(terminalText`${deviceId ?? "ok"}`)}`,
  );
}

export async function runDevicesClearCommand(opts: DevicesRpcOpts): Promise<void> {
  if (!opts.yes) {
    failDevicesCommand(opts.json, "Refusing to clear pairing table without --yes");
    return;
  }
  const list = parseDevicePairingList(await callGatewayCli("device.pair.list", opts, {}));
  const removedDeviceIds: string[] = [];
  const rejectedRequestIds: string[] = [];
  const keptOpenClawId = list.paired.filter((device) => device.managedBy === "openclaw-id");
  for (const device of list.paired) {
    const deviceId = normalizeOptionalString(device.deviceId) ?? "";
    if (!deviceId || device.managedBy === "openclaw-id") {
      continue;
    }
    await callGatewayCli("device.pair.remove", opts, { deviceId });
    removedDeviceIds.push(deviceId);
  }
  if (opts.pending) {
    for (const req of list.pending) {
      const requestId = normalizeOptionalString(req.requestId) ?? "";
      if (!requestId) {
        continue;
      }
      await callGatewayCli("device.pair.reject", opts, { requestId });
      rejectedRequestIds.push(requestId);
    }
  }
  if (opts.json) {
    defaultRuntime.writeJson({
      removedDevices: removedDeviceIds,
      rejectedPending: rejectedRequestIds,
      ...(keptOpenClawId.length
        ? { keptOpenClawIdDevices: keptOpenClawId.map((device) => device.deviceId) }
        : {}),
    });
    return;
  }
  defaultRuntime.log(
    `${theme.warn("Cleared")} ${removedDeviceIds.length} paired device${removedDeviceIds.length === 1 ? "" : "s"}`,
  );
  if (keptOpenClawId.length) {
    defaultRuntime.log(theme.muted(formatKeptOpenClawIdNote(keptOpenClawId.length)));
  }
  if (opts.pending) {
    defaultRuntime.log(
      `${theme.warn("Rejected")} ${rejectedRequestIds.length} pending request${rejectedRequestIds.length === 1 ? "" : "s"}`,
    );
  }
}

export async function runDevicesApproveCommand(
  requestId: string | undefined,
  opts: DevicesRpcOpts,
): Promise<void> {
  let pairingList: DevicePairingList | null = null;
  let resolvedRequestId = requestId?.trim();
  const usingImplicitSelection = !resolvedRequestId || Boolean(opts.latest);
  let selectedRequest: PendingDevice | null = null;
  if (usingImplicitSelection) {
    const adminRead: { failure?: AdminReadFailure } = {};
    pairingList = await readUnlessAborted((signal) =>
      listPairingWithFallback(opts, signal, (failure) => {
        adminRead.failure = failure;
      }),
    );
    if (!pairingList) {
      return;
    }
    if (adminRead.failure !== undefined) {
      const recovery = approveCommandFor("<requestId>", opts, true);
      const sameAuth =
        recovery.reuse.length === 0 ? "" : ` reuse ${recovery.reuse.join(" and ")}, then`;
      failDevicesCommand(
        opts.json,
        terminalText`Could not read pending requests with operator.admin, so no request was selected. ${adminRead.failure.nextStep} To approve a request you already know,${sameAuth} run: ${recovery.command}`,
        terminalText`Reason: ${adminRead.failure.reason}`,
      );
      return;
    }
    selectedRequest = selectLatestPendingRequest(pairingList.pending);
    resolvedRequestId = selectedRequest?.requestId?.trim();
  }
  if (!resolvedRequestId) {
    failDevicesCommand(opts.json, "No pending device pairing requests to approve");
    return;
  }
  if (usingImplicitSelection) {
    const req = selectedRequest!;
    const approval = resolvePendingDeviceApprovalState(
      req,
      lookupPairedDevice(indexPairedDevices(pairingList?.paired), req),
    );
    const { command: approveCommand, reuse: flags } = approveCommandFor(req.requestId, opts);
    const authReminder =
      flags.length === 0
        ? ""
        : `Reuse the same ${flags.join("/")} option${flags.length === 1 ? "" : "s"} when rerunning.`;
    if (opts.json) {
      defaultRuntime.writeJson({
        selected: req,
        approvalState: {
          kind: approval.kind,
          requested: approval.requested,
          approved: approval.approved,
        },
        approveCommand,
        requiresAuthFlags: {
          token: Boolean(normalizeOptionalString(opts.token)),
          password: Boolean(normalizeOptionalString(opts.password)),
          ...(flags.includes("--url") ? { url: true } : {}),
        },
      });
      defaultRuntime.exit(1);
      return;
    }
    defaultRuntime.log(
      `${theme.warn("Selected pending device request")} ${theme.command(terminalText`${req.requestId}`)}`,
    );
    defaultRuntime.log(`  Device: ${formatPendingDeviceIdentity(req)}`);
    defaultRuntime.log(`  Requested: ${formatAccessSummary(approval.requested)}`);
    if (approval.approved) {
      defaultRuntime.log(`  Approved: ${formatAccessSummary(approval.approved)}`);
    }
    if (req.remoteIp) {
      defaultRuntime.log(terminalText`  IP:     ${sanitizeForLog(req.remoteIp)}`);
    }
    defaultRuntime.log(`  Note:   ${PENDING_APPROVAL_COPY[approval.kind].note}`);
    defaultRuntime.error(terminalText`Approve this exact request with: ${approveCommand}`);
    if (authReminder) {
      defaultRuntime.error(authReminder);
    }
    defaultRuntime.exit(1);
    return;
  }
  let result: Record<string, unknown> | null;
  let approvalContext: ApprovePairingGatewayContext;
  try {
    const list = await listPairingWithFallback(opts);
    const request = findPendingRequestById(list.pending, resolvedRequestId);
    approvalContext = {
      originalRequest: request,
      pairingList: list,
      scopes: request
        ? resolvePairingCallScopes(
            resolvePendingOperatorApprovalScopes(
              request,
              lookupPairedDevice(indexPairedDevices(list.paired), request),
            ),
          )
        : undefined,
    };
  } catch {
    approvalContext = { originalRequest: null, pairingList: null, scopes: undefined };
  }
  try {
    result = await approvePairingWithFallback(opts, resolvedRequestId, approvalContext);
  } catch (error) {
    if (isScopeUpgradePendingApproval(error)) {
      failDevicesCommand(
        opts.json,
        "This device can't approve its own scope upgrade. Approve it from the Control UI or another authorized device.",
      );
      return;
    }
    throw error;
  }
  if (!result) {
    const message = terminalText`No pending device request matches ${sanitizeForLog(resolvedRequestId)}. Run ${formatCliCommand("openclaw devices list")} and retry with the current request ID.`;
    const nodeApprovalNotices = findPairedDevicePendingNodeApprovalNotices(
      opts,
      approvalContext.pairingList?.paired.filter((device) =>
        pairedDeviceMatchesNodeApprovalQuery(device, resolvedRequestId),
      ),
    );
    failDevicesCommand(opts.json, message, ...nodeApprovalNotices);
    return;
  }
  if (opts.json) {
    defaultRuntime.writeJson(result);
    return;
  }
  const resultRequestId = (result as { requestId?: unknown })?.requestId;
  const approvedRequestId =
    typeof resultRequestId === "string" && resultRequestId.trim().length > 0
      ? resultRequestId
      : resolvedRequestId;
  const deviceId = (result as { device?: { deviceId?: string } })?.device?.deviceId;
  defaultRuntime.log(
    `${theme.success("Approved")} ${theme.command(terminalText`${deviceId ?? "ok"}`)} ${theme.muted(terminalText`(${approvedRequestId})`)}`,
  );
}

export async function runDevicesRenameCommand(opts: DevicesRpcOpts): Promise<void> {
  const deviceId = normalizeStringifiedOptionalString(opts.device) ?? "";
  const label = normalizeStringifiedOptionalString(opts.name) ?? "";
  if (!deviceId || !label) {
    failDevicesCommand(
      opts.json,
      terminalText`--device and --name are required. Run ${formatCliCommand("openclaw devices list")} to choose a paired device.`,
    );
    return;
  }
  const result = await callGatewayCli("device.pair.rename", opts, { deviceId, label });
  if (opts.json) {
    defaultRuntime.writeJson(result);
    return;
  }
  defaultRuntime.log(
    `${theme.success("Renamed")} ${theme.command(terminalText`${deviceId}`)} ${theme.muted("→")} ${terminalText`${sanitizeForLog(label)}`}`,
  );
}

export async function runDevicesTokenCommand(
  operation: "rotate" | "revoke",
  opts: DevicesRpcOpts,
): Promise<void> {
  const deviceId = normalizeStringifiedOptionalString(opts.device) ?? "";
  const role = normalizeStringifiedOptionalString(opts.role) ?? "";
  if (!deviceId || !role) {
    failDevicesCommand(
      true,
      `--device and --role are required. Run ${formatCliCommand("openclaw devices list")} to choose a paired device.`,
    );
    return;
  }
  const required = { deviceId, role };
  const requestedScopes =
    operation === "rotate" ? (opts.scopes === false ? [] : opts.scope) : undefined;
  const params = operation === "rotate" ? { ...required, scopes: requestedScopes } : required;
  const scopes = await resolveTokenManagementScopes(opts, required, requestedScopes);
  const result = await callGatewayCli(`device.token.${operation}`, opts, params, { scopes });
  defaultRuntime.writeJson(result);
}

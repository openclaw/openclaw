import * as crypto from "node:crypto";
import type { AgentHarnessSessionRuntimeParamsV1 } from "openclaw/plugin-sdk/codex-mcp-projection";
import { isIncognitoSessionKey } from "openclaw/plugin-sdk/session-key-runtime";
import {
  resolveCodexThreadFingerprintConfig,
  type CodexThreadFingerprintInference,
} from "./inference-provider-config.js";
import {
  isJsonObject,
  type CodexTurn,
  type CodexTurnEnvironmentParams,
  type JsonObject,
  type JsonValue,
} from "./protocol.js";
import { hashCodexAppServerBindingFingerprint } from "./session-binding.js";

export function codexDynamicToolsFingerprint(dynamicTools: readonly JsonValue[]): string {
  return hashCodexAppServerBindingFingerprint(codexLegacyDynamicToolsFingerprint(dynamicTools));
}

export function areCodexDynamicToolFingerprintsCompatible(params: {
  previous?: string;
  next: string;
  nextLegacy?: string;
}): boolean {
  return (
    !params.previous || params.previous === params.next || params.previous === params.nextLegacy
  );
}

export function codexLegacyDynamicToolsFingerprint(dynamicTools: readonly JsonValue[]): string {
  const tools = dynamicTools.map((tool) => JSON.stringify(stabilizeJsonValue(tool)));
  return `[${tools.toSorted((left, right) => left.localeCompare(right)).join(",")}]`;
}

export function legacyFingerprintUserMcpServersConfigPatch(
  configPatch: JsonObject | undefined,
): string | undefined {
  return configPatch ? JSON.stringify(stabilizeJsonValue(configPatch)) : undefined;
}

export function fingerprintUserMcpServersConfigPatch(
  configPatch: JsonObject | undefined,
  previousHeaders?: ReadonlyMap<string, string>,
): string | undefined {
  if (!configPatch) {
    return undefined;
  }
  const stable = stabilizeFingerprintValue(configPatch, true);
  if (previousHeaders && isJsonObject(stable) && isJsonObject(stable.mcp_servers)) {
    for (const [name, digest] of previousHeaders) {
      const server = stable.mcp_servers[name];
      if (
        isJsonObject(server) &&
        isJsonObject(server.http_headers) &&
        typeof server.http_headers.Authorization === "string"
      ) {
        server.http_headers.Authorization = "<redacted:sha256:" + digest + ">";
      }
    }
  }
  return hashCodexAppServerBindingFingerprint(JSON.stringify(stable));
}

function fingerprintUserMcpServersAuthorizationHeader(value: unknown): string {
  return typeof value === "string" && value.length > 0
    ? `<redacted:sha256:${crypto.createHash("sha256").update(value).digest("hex")}>`
    : "<redacted>";
}

export function fingerprintJsonObject(value: JsonObject): string {
  return JSON.stringify(stabilizeJsonValue(value));
}

type NativeAudioPolicyContext = Pick<
  AgentHarnessSessionRuntimeParamsV1,
  | "config"
  | "sessionKey"
  | "messageChannel"
  | "messageProvider"
  | "chatType"
  | "agentAccountId"
  | "currentChannelId"
  | "chatId"
  | "messageThreadId"
  | "senderId"
>;

export function canReuseNativeAudioHistory(
  fingerprint: string | undefined,
  params: NativeAudioPolicyContext,
): boolean {
  return (
    fingerprint === undefined ||
    (Boolean(params.messageChannel || params.messageProvider) &&
      fingerprint === fingerprintNativeAudioPolicy(params))
  );
}

export function fingerprintNativeAudioPolicy(params: NativeAudioPolicyContext): string {
  const audio = params.config?.tools?.media?.audio;
  const channelId =
    params.messageChannel === "telegram" &&
    params.messageProvider === "telegram" &&
    params.chatId &&
    /^-?\d+$/.test(params.chatId) &&
    params.currentChannelId === params.chatId
      ? `telegram:${params.chatId}`
      : params.currentChannelId;
  return crypto
    .createHash("sha256")
    .update(
      JSON.stringify([
        audio?.native ?? "off",
        audio?.scope ?? null,
        params.sessionKey,
        params.messageChannel,
        params.messageProvider,
        params.chatType,
        params.agentAccountId,
        channelId,
        params.chatId,
        params.messageThreadId,
        params.senderId,
      ]),
    )
    .digest("hex");
}

export function fingerprintCodexThreadConfig(
  initialRequest: JsonObject,
  authProfileId?: string,
  dynamicToolsFingerprint?: string,
  selection?: {
    model?: string | null;
    modelProvider?: string | null;
    preserveNativeModel?: boolean;
  },
  inference?: CodexThreadFingerprintInference & { refreshableInstructions?: string },
): string {
  let { modelProvider, requestedModelProvider } = initialRequest;
  if (selection) {
    const preserve = selection.preserveNativeModel;
    requestedModelProvider = preserve ? null : (modelProvider ?? selection.modelProvider ?? null);
    modelProvider = preserve
      ? null
      : selection.modelProvider === undefined
        ? (modelProvider ?? null)
        : selection.modelProvider;
  }
  return hashCodexAppServerBindingFingerprint(
    fingerprintJsonObject({
      authProfileId: authProfileId ?? null,
      dynamicToolsFingerprint: dynamicToolsFingerprint ?? null,
      nativeMultiAgentVersion: null,
      modelProvider: modelProvider ?? null,
      requestedModelProvider:
        requestedModelProvider === undefined ? (modelProvider ?? null) : requestedModelProvider,
      permissions: initialRequest.permissions ?? null,
      baseInstructions: initialRequest.baseInstructions ?? null,
      developerInstructions:
        withoutRefreshableSection(
          initialRequest.developerInstructions,
          inference?.refreshableInstructions,
        ) ?? null,
      config: resolveCodexThreadFingerprintConfig(
        isJsonObject(initialRequest.config) ? initialRequest.config : {},
        inference,
      ),
    }),
  );
}

function withoutRefreshableSection(
  developerInstructions: JsonValue | undefined,
  refreshableInstructions: string | undefined,
): JsonValue | undefined {
  const section = `\n\n${refreshableInstructions}\n</thread_policy>`;
  return typeof developerInstructions === "string" &&
    refreshableInstructions?.trim() &&
    developerInstructions.endsWith(section)
    ? `${developerInstructions.slice(0, -section.length)}\n</thread_policy>`
    : developerInstructions;
}

export function fingerprintRestrictedThreadConfig(
  request: JsonObject,
  authProfileId: string | undefined,
  dynamicToolsFingerprint: string,
  attempt: {
    sessionKey?: string;
    toolsAllow?: readonly string[];
    disableTools?: boolean;
    delegationCapability?: string;
    pluginHarnessToolPolicyRestricted?: boolean;
    pluginHarnessToolPolicyScope?: "conversation" | "turn";
    pluginHarnessToolPolicySafeDeniedTools?: readonly string[];
  },
  hostSystemAgentActive: boolean,
  selection?: Parameters<typeof fingerprintCodexThreadConfig>[3],
  inference?: Parameters<typeof fingerprintCodexThreadConfig>[4],
): string {
  return hashCodexAppServerBindingFingerprint(
    fingerprintJsonObject({
      authProfileId: authProfileId ?? null,
      threadConfigFingerprint: fingerprintCodexThreadConfig(
        isIncognitoSessionKey(attempt.sessionKey)
          ? { ...request, developerInstructions: null }
          : request,
        authProfileId,
        dynamicToolsFingerprint,
        selection,
        inference,
      ),
      hostSystemAgentActive,
      toolsAllow:
        attempt.pluginHarnessToolPolicyScope === "conversation" &&
        attempt.toolsAllow?.some((entry) => entry.trim() === "*")
          ? null
          : attempt.toolsAllow
            ? [...attempt.toolsAllow]
            : null,
      disableTools: attempt.disableTools === true,
      delegationCapability: attempt.delegationCapability ?? null,
      pluginHarnessToolPolicyRestricted: attempt.pluginHarnessToolPolicyRestricted === true,
      pluginHarnessToolPolicySafeDeniedTools: [
        ...(attempt.pluginHarnessToolPolicySafeDeniedTools ?? []),
      ].toSorted(),
    }),
  );
}

export function fingerprintEnvironmentSelection(
  environments: CodexTurnEnvironmentParams[] | undefined,
): string | undefined {
  return environments ? JSON.stringify(environments.map(stabilizeJsonValue)) : undefined;
}

export function stabilizeJsonValue(value: JsonValue): JsonValue {
  return stabilizeFingerprintValue(value, false);
}

function stabilizeFingerprintValue(value: JsonValue, redactMcpHeaders: boolean): JsonValue {
  if (Array.isArray(value)) {
    return value.map((child) => stabilizeFingerprintValue(child, redactMcpHeaders));
  }
  if (!isJsonObject(value)) {
    return value;
  }
  return Object.fromEntries(
    Object.entries(value)
      .toSorted(([left], [right]) => left.localeCompare(right))
      .map(([key, child]) => {
        if (redactMcpHeaders && key === "http_headers" && isJsonObject(child)) {
          const headers = Object.fromEntries(
            Object.entries(child).map(([header, headerValue]) => [
              header,
              header.toLowerCase() === "authorization"
                ? fingerprintUserMcpServersAuthorizationHeader(headerValue)
                : headerValue,
            ]),
          );
          return [key, stabilizeFingerprintValue(headers, false)];
        }
        return [key, stabilizeFingerprintValue(child, redactMcpHeaders)];
      }),
  );
}

export function readActiveCodexTurnIdsFromResume(response: {
  thread: { turns?: Pick<CodexTurn, "id" | "status">[] };
  initialTurnsPage?: { data?: Pick<CodexTurn, "id" | "status">[] } | null;
}): string[] {
  return (response.initialTurnsPage?.data ?? response.thread.turns ?? [])
    .filter((turn) => turn.status === "inProgress" && turn.id.trim().length > 0)
    .map((turn) => turn.id);
}

const LEGACY_EMPTY_DYNAMIC_TOOLS_FINGERPRINT = codexLegacyDynamicToolsFingerprint([]);
const EMPTY_DYNAMIC_TOOLS_FINGERPRINT = hashCodexAppServerBindingFingerprint(
  LEGACY_EMPTY_DYNAMIC_TOOLS_FINGERPRINT,
);

export function areUserMcpServersFingerprintsCompatible(params: {
  previous?: string;
  next?: string;
  nextLegacy?: string;
}): boolean {
  return (
    params.previous === params.next ||
    params.previous === params.nextLegacy ||
    (params.nextLegacy !== undefined &&
      params.previous === hashCodexAppServerBindingFingerprint(params.nextLegacy))
  );
}

export function shouldStartTransientNoToolThread(params: {
  previous: string | undefined;
  nextHasDynamicTools: boolean;
}): boolean {
  return Boolean(
    params.previous &&
    params.previous !== EMPTY_DYNAMIC_TOOLS_FINGERPRINT &&
    params.previous !== LEGACY_EMPTY_DYNAMIC_TOOLS_FINGERPRINT &&
    !params.nextHasDynamicTools,
  );
}

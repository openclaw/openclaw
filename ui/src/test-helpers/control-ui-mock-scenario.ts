import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readSessionMessageIdentity } from "@openclaw/gateway-client/browser";
import type { MessageReactionSummary } from "@openclaw/gateway-protocol";
import { normalizeAgentId } from "@openclaw/normalization-core/agent-id";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { SESSION_ABORT_KEEPS_QUEUE } from "../../../packages/gateway-protocol/src/server-capabilities.js";
import type { ControlUiBootstrapConfig } from "../../../src/gateway/control-ui-bootstrap-contract.js";
import type {
  AgentsListResult,
  ModelCatalogEntry,
  UpdateAvailable,
  UpdateScheduleState,
} from "../api/types.ts";
import {
  nativeHistoryMessageSourceId,
  nativeHistoryMessageSourceIdentity,
} from "../lib/chat/history-message-identity.ts";
import type { MockGatewayRequestSelector } from "./control-ui-e2e-contract.ts";
import {
  defaultControlUiFeatureMethods,
  createControlUiDefaultResponses,
} from "./control-ui-e2e-defaults.ts";
import { getSharedControlUiE2ePreview } from "./control-ui-e2e-shared-preview.ts";
import { normalizeControlUiMockAuth, type ControlUiMockAuth } from "./control-ui-mock-auth.ts";
import type { ControlUiMockPresenceScenario } from "./control-ui-mock-presence.ts";
import type { ControlUiSessionFixture } from "./control-ui-session-fixtures.ts";

export interface ControlUiMockGatewayScenario
  extends ControlUiMockAuth, ControlUiMockPresenceScenario {
  bootstrapPreferences?: ControlUiBootstrapConfig["preferences"];
  awaitInitialRoster?: boolean;
  pluginAssetsRequireAuth?: boolean;
  openclawIdEnabled?: boolean;
  pluginSurfaceUrls?: Record<string, string>;
  attachmentMaxBytes?: number;
  agentModel?: string | null;
  assistantAgentId?: string;
  assistantAvatar?: string;
  assistantName?: string;
  automaticallyFetchFavicons?: boolean;
  communityInvite?: boolean;
  basePath?: string;
  controlUiTabs?: Array<{
    group?: string;
    icon?: string;
    id: string;
    label: string;
    path?: string;
    placement?: string;
    pluginId: string;
    slug?: string;
  }>;
  controlUiLinkReaders?: unknown[];
  controlUiWidgetKinds?: Array<{
    kind: string;
    label: string;
    pluginId: string;
  }>;
  allowedSessionVisibilities?: Array<"shared" | "read-only" | "suggest" | "draft">;
  hasMultipleSessionSharingIdentities?: boolean;
  featureCapabilities?: string[];
  connectCapabilities?: string[];
  defaultAgentId?: string;
  deferredMethods?: string[];
  deferredRequests?: MockGatewayRequestSelector[];
  heldMethods?: string[];
  heldRequests?: MockGatewayRequestSelector[];
  methodDelays?: Record<string, number | "forever">;
  startupPendingResponses?: number;
  devGitBranch?: string;
  serverBuildId?: string;
  gatewayBootId?: string;
  gatewaySuspensionPhase?: "accepting" | "preparing" | "draining" | "prepared";
  updateAvailable?: UpdateAvailable | null;
  updateSchedule?: UpdateScheduleState | null;
  controlUiBuildSource?: "bundled" | "configured";
  serverVersion?: string;
  serverCommit?: string;
  serverBuiltAt?: string;
  featureEvents?: string[];
  featureMethods?: string[];
  omitFeatureMethods?: boolean;
  /** Stored source fixtures; unidentified rows acquire stable IDs at admission. Wire overrides stay exact. */
  historyMessages?: unknown[];
  subscriptionInitialHistory?: boolean;
  sessionReactions?: Record<string, Record<string, MessageReactionSummary[]>>;
  sessionTranscripts?: Record<
    string,
    {
      messages: unknown[];
      hasMore?: boolean;
      olderCursor?: string;
      totalMessages?: number;
      thinkingLevel?: string | null;
      inFlightRun?: ControlUiMockGatewayScenario["inFlightRun"];
    }
  >;
  maxPayload?: number;
  methodResponses?: Record<string, unknown>;
  webSocketPassthroughPrefixes?: string[];
  inFlightRun?: {
    runId: string;
    text?: string;
    startedAt?: number;
    events?: unknown[];
    plan?: unknown;
  } | null;
  repeatingSessionEvents?: {
    events: Array<{ event: "agent" | "session.observer" | "session.tool"; payload: unknown }>;
    intervalMs?: number;
  };
  sessionInfo?: Record<string, unknown> | null;
  sessions?: ControlUiSessionFixture[];
  sessionArchiveFiltering?: boolean;
  models?: ModelCatalogEntry[];
  sessionKey?: string;
  sessionScope?: AgentsListResult["scope"];
  mainSessionKey?: string;
  sessionGroups?: string[];
  sessionGroupDefaults?: Record<string, { cwd?: string; worktree?: boolean }>;
  terminalEnabled?: boolean;
  cliAgentsEnabled?: boolean;
  workspace?: string;
  workspaceGit?: boolean;
}

type ControlUiPluginHello = Required<
  Pick<
    ControlUiMockGatewayScenario,
    "controlUiTabs" | "controlUiWidgetKinds" | "controlUiLinkReaders" | "pluginSurfaceUrls"
  >
>;

export type NormalizedControlUiMockGatewayScenario = Required<
  Omit<
    ControlUiMockGatewayScenario,
    | "awaitInitialRoster"
    | "bootstrapPreferences"
    | "profileActivityViewerId"
    | keyof ControlUiPluginHello
  >
> &
  Pick<ControlUiMockGatewayScenario, "bootstrapPreferences" | "profileActivityViewerId"> & {
    assistantAvatarStatus: "data" | "local" | "none";
    operatorRolePolicy: ReturnType<typeof normalizeControlUiMockAuth>["operatorRolePolicy"];
    controlUiPluginHello: ControlUiPluginHello;
    serverRelease: { version: string; commit?: string; builtAt?: string };
  };

const DEFAULT_MOCK_ASSISTANT_AVATAR = `data:image/svg+xml;base64,${readFileSync(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../public/favicon.svg"),
).toString("base64")}`;

const DEFAULT_MOCK_MAX_PAYLOAD_BYTES = 25 * 1024 * 1024;
const DEFAULT_MOCK_ATTACHMENT_MAX_BYTES = Math.floor(
  ((DEFAULT_MOCK_MAX_PAYLOAD_BYTES - 256 * 1024) * 3) / 4,
);

/** Source declarations own identity; page reads and live events must never invent it. */
export function createMockHistoryMaterializer(reserved: readonly unknown[] = []) {
  const ids = new Set(reserved.map(nativeHistoryMessageSourceId));
  let sequence = 0;
  return (messages: readonly unknown[]): unknown[] => {
    for (const message of messages) {
      ids.add(nativeHistoryMessageSourceId(message));
    }
    return messages.map((message) => {
      const record = asNullableRecord(message);
      if (
        !record ||
        nativeHistoryMessageSourceIdentity(message) !== null ||
        readSessionMessageIdentity(message)?.isImported
      ) {
        return message;
      }
      let id: string;
      do {
        id = `mock-history:${++sequence}`;
      } while (ids.has(id));
      ids.add(id);
      // IDs suffice for source custody. Never fabricate ordering around supplied sequence facts.
      return { ...record, __openclaw: { ...asNullableRecord(record["__openclaw"]), id } };
    });
  };
}

export function normalizeScenario(
  scenario: ControlUiMockGatewayScenario,
): NormalizedControlUiMockGatewayScenario {
  const sharedBuildInfo = getSharedControlUiE2ePreview()?.buildInfo;
  const defaultAgentId = normalizeAgentId(scenario.defaultAgentId);
  const mainSessionKey =
    scenario.mainSessionKey?.trim() ||
    (scenario.sessionScope === "global" ? "global" : `agent:${defaultAgentId}:main`);
  const sessionKey = scenario.sessionKey?.trim() || mainSessionKey;
  const transcripts = scenario.sessionTranscripts ?? {};
  const materializeHistory = createMockHistoryMaterializer([
    ...(scenario.historyMessages ?? []),
    ...Object.values(transcripts).flatMap((transcript) => transcript.messages),
  ]);
  const staticList = scenario.methodResponses?.["sessions.list"] as
    | { sessions?: ControlUiSessionFixture[] }
    | undefined;
  const basePathValue = scenario.basePath?.trim() ?? "";
  const basePathWithSlash = basePathValue
    ? basePathValue.startsWith("/")
      ? basePathValue
      : `/${basePathValue}`
    : "";
  const basePath =
    basePathWithSlash.length > 1 && basePathWithSlash.endsWith("/")
      ? basePathWithSlash.slice(0, -1)
      : basePathWithSlash;
  const assistantName = scenario.assistantName?.trim() || "OpenClaw";
  const featureMethods = scenario.featureMethods ?? [...defaultControlUiFeatureMethods];
  const assistantAvatar =
    scenario.assistantAvatar ?? (assistantName === "OpenClaw" ? DEFAULT_MOCK_ASSISTANT_AVATAR : "");
  return {
    bootstrapPreferences: scenario.bootstrapPreferences,
    pluginAssetsRequireAuth: scenario.pluginAssetsRequireAuth ?? true,
    openclawIdEnabled: scenario.openclawIdEnabled ?? false,
    attachmentMaxBytes: scenario.attachmentMaxBytes ?? DEFAULT_MOCK_ATTACHMENT_MAX_BYTES,
    automaticallyFetchFavicons: scenario.automaticallyFetchFavicons ?? false,
    communityInvite: scenario.communityInvite ?? false,
    agentModel:
      scenario.agentModel === undefined ? "openai/gpt-5.5" : scenario.agentModel?.trim() || null,
    assistantAgentId: scenario.assistantAgentId?.trim() || defaultAgentId,
    assistantAvatar,
    assistantAvatarStatus: assistantAvatar.startsWith("data:")
      ? "data"
      : assistantAvatar.startsWith("/")
        ? "local"
        : "none",
    assistantName,
    basePath,
    controlUiPluginHello: {
      controlUiTabs: scenario.controlUiTabs ?? [],
      controlUiWidgetKinds: scenario.controlUiWidgetKinds ?? [],
      controlUiLinkReaders: scenario.controlUiLinkReaders ?? [],
      pluginSurfaceUrls: scenario.pluginSurfaceUrls ?? {},
    },
    allowedSessionVisibilities: scenario.allowedSessionVisibilities ?? [
      "shared",
      "read-only",
      "suggest",
      "draft",
    ],
    hasMultipleSessionSharingIdentities: scenario.hasMultipleSessionSharingIdentities ?? false,
    featureCapabilities:
      scenario.featureCapabilities ??
      (featureMethods.includes("sessions.abort") ? [SESSION_ABORT_KEEPS_QUEUE] : []),
    connectCapabilities: scenario.connectCapabilities ?? [],
    defaultAgentId,
    deferredMethods: scenario.deferredMethods ?? [],
    deferredRequests: scenario.deferredRequests ?? [],
    heldMethods: scenario.heldMethods ?? [],
    heldRequests: scenario.heldRequests ?? [],
    methodDelays: scenario.methodDelays ?? {},
    startupPendingResponses: scenario.startupPendingResponses ?? 0,
    devGitBranch: scenario.devGitBranch?.trim() || "",
    serverBuildId: scenario.serverBuildId?.trim() || sharedBuildInfo?.buildId || "e2e",
    gatewayBootId: scenario.gatewayBootId?.trim() || "e2e-gateway-boot",
    gatewaySuspensionPhase: scenario.gatewaySuspensionPhase ?? "accepting",
    updateAvailable: scenario.updateAvailable ?? null,
    updateSchedule: scenario.updateSchedule ?? null,
    controlUiBuildSource: scenario.controlUiBuildSource ?? "bundled",
    serverVersion: scenario.serverVersion?.trim() || sharedBuildInfo?.version || "e2e",
    serverCommit: scenario.serverCommit ?? "",
    serverBuiltAt: scenario.serverBuiltAt ?? "",
    serverRelease: {
      version: scenario.serverVersion?.trim() || sharedBuildInfo?.version || "e2e",
      ...(scenario.serverCommit ? { commit: scenario.serverCommit } : {}),
      ...(scenario.serverBuiltAt ? { builtAt: scenario.serverBuiltAt } : {}),
    },
    ...normalizeControlUiMockAuth(scenario),
    featureEvents: scenario.featureEvents ?? [],
    featureMethods,
    omitFeatureMethods: scenario.omitFeatureMethods ?? false,
    historyMessages: materializeHistory(scenario.historyMessages ?? []),
    subscriptionInitialHistory: scenario.subscriptionInitialHistory ?? true,
    sessionReactions: scenario.sessionReactions ?? {},
    sessionTranscripts: Object.fromEntries(
      Object.entries(transcripts).map(([key, transcript]) => [
        key,
        { ...transcript, messages: materializeHistory(transcript.messages) },
      ]),
    ),
    maxPayload: scenario.maxPayload ?? DEFAULT_MOCK_MAX_PAYLOAD_BYTES,
    mainSessionKey,
    methodResponses: { ...createControlUiDefaultResponses(scenario), ...scenario.methodResponses },
    webSocketPassthroughPrefixes: scenario.webSocketPassthroughPrefixes ?? [],
    inFlightRun: scenario.inFlightRun ?? null,
    presenceUsers: scenario.presenceUsers ?? [],
    emitPresenceOnConnect: scenario.emitPresenceOnConnect ?? true,
    models: scenario.models ?? [{ id: "gpt-5.5", name: "gpt-5.5", provider: "openai" }],
    repeatingSessionEvents: scenario.repeatingSessionEvents ?? { events: [] },
    sessionInfo: scenario.sessionInfo ?? null,
    sessions:
      scenario.sessions ??
      staticList?.sessions ??
      (staticList
        ? []
        : [
            {
              key: sessionKey === "main" ? mainSessionKey : sessionKey,
              label: "Main",
              kind:
                (sessionKey === "main" ? mainSessionKey : sessionKey) === "global"
                  ? "global"
                  : "direct",
              updatedAt: Date.now(),
            },
          ]),
    sessionArchiveFiltering: scenario.sessionArchiveFiltering ?? false,
    sessionKey,
    sessionScope: scenario.sessionScope ?? "per-sender",
    sessionGroups: scenario.sessionGroups ?? [],
    sessionGroupDefaults: scenario.sessionGroupDefaults ?? {},
    terminalEnabled: scenario.terminalEnabled ?? false,
    cliAgentsEnabled: scenario.cliAgentsEnabled ?? false,
    workspace: scenario.workspace ?? "",
    workspaceGit: scenario.workspaceGit ?? false,
  };
}

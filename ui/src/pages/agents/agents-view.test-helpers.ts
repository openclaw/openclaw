import type { CronJob } from "../../api/types.ts";
import { agentRoster } from "../../e2e/agent-roster.test-support.ts";
import { githubIdentityViewFixture } from "../../features/github-connections/github-identity.test-support.ts";
import { resolveAgentSettingsAccess } from "../../lib/agents/settings-access.ts";
import { createInitialCronState } from "../../lib/cron/index.ts";
import { createApplicationGatewaySnapshot } from "../../test-helpers/application-context-fixtures.ts";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import type { AgentFiles } from "./panels-files.tsx";
import type { Agents } from "./view.tsx";

type AgentsViewProps = Parameters<typeof Agents>[0];
type AgentFilesProps = Parameters<typeof AgentFiles>[0];

export function primaryModelPicker(container: ParentNode) {
  return container.querySelector<HTMLElement>("openclaw-select-picker:has(#agent-primary-model)");
}

export const inertAgentFileControls = {
  onLoadFiles: () => undefined,
  onSelectFile: () => undefined,
  onFileDraftChange: () => undefined,
  onFileReset: () => undefined,
  onFileSave: () => undefined,
  onFileReload: () => undefined,
  onFileOverwrite: () => undefined,
} satisfies Partial<AgentFilesProps>;

export function createAgentViewTestProps(
  overrides: Partial<AgentsViewProps> = {},
): AgentsViewProps {
  const retired = Promise.withResolvers<void>().promise;
  const data: ReturnType<AgentsViewProps["readData"]> = {
    agentsList: agentRoster({ alpha: "Alpha", beta: "Beta" }, "alpha", "per-sender"),
    agentsSelectedId: "beta",
    agentsPanel: "overview",
    requestGeneration: 0,
    chatModelCatalogRead: null,
    agentFilesLoading: false,
    agentFileRead: null,
    agentFileRestoring: null,
    agentFileOutcome: null,
    agentFilesList: null,
    agentFileActive: null,
    agentFileEditors: {},
    agentFileSaving: false,
    agentFileConflict: null,
    identityDraft: { name: null, emoji: null, avatar: null },
    identitySaving: false,
    identityOutcome: null,
    agentSkillsRead: null,
    agentSkillsReport: null,
    agentSkillsAgentId: null,
    cron: createInitialCronState(),
  };
  return {
    readData: () => data,
    fileDrafts: () => [],
    presentationRetired: () => retired,
    readChannels: () => ({
      channelsSnapshot: null,
      channelsRead: null,
      channelsError: null,
      channelsLastSuccess: null,
    }),
    access: {
      settings: resolveAgentSettingsAccess(
        {
          hello: gatewayHelloForMethods([
            "agents.list",
            "config.get",
            "agents.files.list",
            "agents.files.get",
            "tools.catalog",
            "skills.status",
            "channels.status",
            "cron.list",
            "cron.status",
            "doctor.memory.status",
          ]),
        },
        true,
      ),
      canDeleteAgent: true,
      canCreateAgent: true,
      canPatchConfig: true,
      canUpdateConfig: true,
      canUpdateIdentity: true,
      canWriteFiles: true,
      canRunCron: true,
    },
    basePath: "",
    listRead: null,
    selectedAgentId: "beta",
    unavailableAgentId: null,
    onOpenAgents: () => undefined,
    memoryTarget: {
      read: () => (overrides.selectedAgentId === undefined ? "beta" : overrides.selectedAgentId),
      subscribe: () => () => {},
    },
    config: {
      configForm: null,
      configSnapshot: null,
      configLoading: false,
      configSaving: false,
      configFormDirty: false,
      configAutoSaveStatus: "idle",
      lastError: null,
    },
    channels: {
      onRefresh: () => undefined,
    },
    cron: {
      read: () => ({ status: null, summary: null, jobs: null, refresh: null, command: null }),
      onRefresh: () => undefined,
      onLoadMore: () => undefined,
      onRunNow: () => undefined,
    },
    agentFiles: {
      listRead: null,
      listLoading: false,
      ...inertAgentFileControls,
    },
    agentIdentityById: {},
    overview: {
      modelCatalog: [],
      decisionModels: [],
      modelCatalogRetired: false,
      modelCatalogHasSnapshot: false,
      modelCatalogGateway: createApplicationGatewaySnapshot({
        phase: "connected",
        sessionKey: "main",
      }),
      modelSelectionPolicy: undefined,
      onModelChange: () => false,
      onDecisionModelChange: () => false,
      onUtilityModelChange: () => false,
      onSubagentModelChange: () => false,
      onThinkingDefaultChange: () => false,
      onFastModeDefaultChange: () => false,
      onUtilityFallbacksChange: () => false,
      onModelFallbacksChange: () => false,
      onModelCatalogOpen: () => undefined,
      onIdentityFieldChange: () => undefined,
      onIdentityAvatarSelect: () => undefined,
      onIdentityAvatarSet: () => undefined,
      onIdentityAvatarGenerate: async () => ({ name: "", description: "", svg: "" }),
      onIdentitySave: () => undefined,
    },
    agentSkills: {
      filter: "",
      onFilterChange: () => undefined,
      onRefresh: () => undefined,
      onToggle: () => false,
      onClear: () => undefined,
      onDisableAll: () => false,
    },
    tools: {
      targetAnchorId: "",
      rawDraftPending: false,
      readCatalog: () => null,
      effectiveTools: { result: null, pending: false, failed: false },
      catalogRequest: null,
      onRetryCatalog: () => undefined,
      onOpenGitHubConnections: () => undefined,
      githubIdentity: githubIdentityViewFixture(),
      runtimeSessionKey: "main",
      runtimeSessionTitle: undefined,
      runtimeSessionMatchesSelectedAgent: false,
      onProfileChange: () => undefined,
      onOverridesChange: () => undefined,
      onMachinesChange: () => true,
    },
    pinnedAgentIds: [],
    onRefresh: () => undefined,
    onCreateAgent: () => undefined,
    onSelectPanel: () => undefined,
    onConfigRetry: () => undefined,
    onSetDefault: async () => undefined,
    deletingAgent: false,
    onDeleteAgent: () => undefined,
    onTogglePinnedAgent: () => undefined,
    onOpenMemoryImport: () => undefined,
    onOpenMemorySettings: () => undefined,
    onOpenAgentDefaults: () => undefined,
    ...overrides,
  };
}

export function createCronJob(id: string, overrides: Partial<CronJob> = {}): CronJob {
  return {
    id,
    name: `Scheduled job ${id}`,
    enabled: true,
    createdAtMs: 0,
    updatedAtMs: 0,
    schedule: { kind: "cron", expr: "0 9 * * *" },
    sessionTarget: "main",
    wakeMode: "next-heartbeat",
    payload: { kind: "systemEvent", text: "ping" },
    ...overrides,
  } as CronJob;
}

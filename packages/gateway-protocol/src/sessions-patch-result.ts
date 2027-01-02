export type SessionsPatchResult = {
  ok: true;
  path: string;
  key: string;
  entry: Record<string, unknown>;
  archiveUndoToken?: string;
  permissionModeAppliedToRun?: boolean;
  automationPause?: import("./schema/sessions-patch.js").SessionsPatchManyResult["automationPause"];
  resolved?: {
    modelProvider?: string;
    model?: string;
    agentRuntime?: import("./schema/agents-models-skills.js").GatewayAgentRuntime;
    runtimeSelectionLocked?: boolean;
    contextWindow?: string;
    contextWindows?: Array<{ id: string; label: string; contextWindow: number }>;
    thinkingLevel?: string;
    thinkingLevels?: Array<{ id: string; label: string; fallback?: boolean }>;
  };
};

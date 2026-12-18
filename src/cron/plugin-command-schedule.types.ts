import type { QueuedOperatorRecoverySource } from "../gateway/operator-run-recovery-source.codec.js";

export const PLUGIN_COMMAND_SCHEDULE_MESSAGE = "[plugin-command-scheduled-turn:v1]";

export type PluginCommandSchedule = {
  version: 1;
  pluginId: string;
  pluginIncarnation: string;
  hostProcessId: string;
  pluginSource: string;
  pluginRoot?: string;
  pluginVersion?: string;
  command: string;
  args?: string;
  channel: string;
  parent: {
    agentId: string;
    sessionKey: string;
    sessionId: string;
    lifecycleRevision?: string;
  };
  sourceRunId: string;
  operatorSource: QueuedOperatorRecoverySource;
  toolsAllow: string[];
  deadlineAtMs: number;
  maxRuns: number;
};

export type PluginCommandScheduleBinding = {
  hostProcessId: string;
  pluginIncarnation: string;
  sourceDigest: string;
};

export type PluginCommandScheduleHost = {
  pluginId: string;
  pluginIncarnation: string;
  pluginSource: string;
  pluginRoot?: string;
  pluginVersion?: string;
  sourceDigest: string;
  commands: string[];
};

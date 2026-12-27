import type { DiagnosticTraceContext } from "../infra/diagnostic-trace-context.js";
import type { PluginHookExecRequestOwner } from "./hook-agent-context.types.js";
import type { PluginJsonValue } from "./host-hook-json.js";

export type PluginHookToolKind = "code_mode_exec";
export type PluginHookToolInputKind = "javascript" | "typescript";

export type PluginHookToolRequesterContext = {
  readonly channel?: string;
  readonly accountId?: string;
  readonly senderId?: string;
  readonly senderIsOwner?: boolean;
  readonly roleIds?: readonly string[];
  readonly deviceId?: string;
};

export type PluginHookToolContext = {
  agentId?: string;
  sessionKey?: string;
  sessionId?: string;
  runId?: string;
  abortSignal?: AbortSignal;
  trace?: DiagnosticTraceContext;
  toolName: string;
  toolKind?: PluginHookToolKind;
  toolInputKind?: PluginHookToolInputKind;
  toolCallId?: string;
  getSessionExtension?: (namespace: string) => PluginJsonValue | undefined;
  channelId?: string;
  requester?: PluginHookToolRequesterContext;
  trigger?: string;
  execRequestOwners?: readonly PluginHookExecRequestOwner[];
};

export type PluginHookBeforeToolCallEvent = {
  toolName: string;
  params: Record<string, unknown>;
  toolInputContract?: {
    id: string;
    requestedId?: string;
    required: string[];
    fields: Record<string, string>;
  };
  toolDescriptionLookup?:
    | { id: string; status: "found" | "ambiguous" }
    | {
        id: string;
        status: "unknown";
        candidateId?: string;
        references?: readonly [string, string];
      };
  toolKind?: PluginHookToolKind;
  toolInputKind?: PluginHookToolInputKind;
  runId?: string;
  toolCallId?: string;
  attemptId?: string;
  derivedPaths?: readonly string[];
};

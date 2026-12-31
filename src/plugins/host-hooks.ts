import type { OperatorScope } from "../gateway/operator-scopes.js";
import type { AgentEventPayload, AgentEventStream } from "../infra/agent-events.js";
import type {
  ProcessExecAuditEvent,
  ProcessExecAuthorizeEvaluation,
  ProcessExecPolicyContext,
  ProcessExecPolicyEvaluation,
  ProcessExecPolicyProposedOutcome,
  ProcessExecPolicyRole,
  ProcessExecRestrictEvaluation,
  ProcessExecutionBindingLevel,
  ProcessExecutionRiskSignals,
  ProcessExecutionSubjectAdapter,
  ProcessExecutionSubjectV1,
} from "../infra/process-exec-policy-types.js";
import type { ControlUiLinkReaderMetadata } from "../shared/control-ui-link-reader.js";
import type {
  PluginHookBeforeToolCallEvent,
  PluginHookBeforeToolCallResult,
  PluginHookToolContext,
  PluginToolMatcher,
} from "./hook-types.js";
import type { PluginJsonValue } from "./host-hook-json.js";
import type {
  PluginAgentTurnPrepareResult,
  PluginNextTurnInjectionRecord,
} from "./host-hook-turn-types.js";

export { isPluginJsonValue } from "./host-hook-json.js";
export type { PluginJsonValue } from "./host-hook-json.js";
export type {
  PluginAgentTurnPrepareEvent,
  PluginAgentTurnPrepareResult,
  PluginHeartbeatPromptContributionEvent,
  PluginHeartbeatPromptContributionResult,
  PluginNextTurnInjection,
  PluginNextTurnInjectionEnqueueResult,
  PluginNextTurnInjectionRecord,
} from "./host-hook-turn-types.js";

export type {
  ProcessExecAuditEvent,
  ProcessExecAuthorizeEvaluation,
  ProcessExecPolicyContext,
  ProcessExecPolicyEvaluation,
  ProcessExecPolicyProposedOutcome,
  ProcessExecPolicyRole,
  ProcessExecRestrictEvaluation,
  ProcessExecutionBindingLevel,
  ProcessExecutionRiskSignals,
  ProcessExecutionSubjectAdapter,
  ProcessExecutionSubjectV1,
};

export type PluginHostCleanupReason = "disable" | "reset" | "delete" | "restart";

type PluginSessionExtensionProjectionContext = {
  sessionKey: string;
  sessionId?: string;
  state: PluginJsonValue | undefined;
};

export type PluginSessionExtensionRegistration = {
  namespace: string;
  description: string;
  project?: (ctx: PluginSessionExtensionProjectionContext) => PluginJsonValue | undefined;
  cleanup?: (ctx: { reason: PluginHostCleanupReason; sessionKey?: string }) => void | Promise<void>;
  sessionEntrySlotKey?: string;
  sessionEntrySlotSchema?: PluginJsonValue;
};

export type PluginSessionExtensionProjection = {
  pluginId: string;
  namespace: string;
  value: PluginJsonValue;
};

type PluginToolPolicyDecision =
  | PluginHookBeforeToolCallResult
  | {
      allow?: boolean;
      reason?: string;
    };

export type PluginTrustedToolHookPolicyRegistration = {
  id: string;
  description: string;
  target?: "tool";
  matcher?: PluginToolMatcher;
  evaluate: (
    event: PluginHookBeforeToolCallEvent,
    ctx: PluginHookToolContext,
  ) => PluginToolPolicyDecision | void | Promise<PluginToolPolicyDecision | void>;
};

export type PluginTrustedProcessExecPolicyRegistration = {
  id: string;
  description: string;
  target: "process.exec";
  evaluate?: (
    subject: ProcessExecutionSubjectV1,
    ctx: ProcessExecPolicyContext,
  ) => ProcessExecPolicyEvaluation | void | Promise<ProcessExecPolicyEvaluation | void>;
  observe?: (event: ProcessExecAuditEvent) => void | Promise<void>;
};

export type PluginTrustedToolPolicyRegistration =
  | PluginTrustedToolHookPolicyRegistration
  | PluginTrustedProcessExecPolicyRegistration;

export type PluginToolMetadataRegistration = {
  toolName: string;
  displayName?: string;
  description?: string;
  risk?: "low" | "medium" | "high";
  tags?: string[];
};

type PluginControlUiTabGroup = "control" | "agent";

export type PluginControlUiDescriptor = {
  id: string;
  linkReader?: ControlUiLinkReaderMetadata;
  label: string;
  description?: string;
  placement?: string;
  slug?: string;
  schema?: PluginJsonValue;
  requiredScopes?: OperatorScope[];
  icon?: string;
  path?: string;
  group?: PluginControlUiTabGroup;
  order?: number;
} & (
  | { surface: "inline"; version: number }
  | {
      surface: "session" | "tool" | "run" | "settings" | "tab" | "widget" | "link-reader";
      version?: never;
    }
);

export type PluginSessionActionContext = {
  pluginId: string;
  actionId: string;
  sessionKey?: string;
  agentId?: string;
  payload?: PluginJsonValue;
  client?: {
    connId?: string;
    scopes: string[];
    allowsAgent?: (agentId: string) => boolean;
    isSharedGateway?: () => boolean;
    assertCurrent?: () => void;
  };
};

export type PluginSessionActionResult =
  | {
      ok?: true;
      result?: PluginJsonValue;
      reply?: PluginJsonValue;
      continueAgent?: boolean;
    }
  | {
      ok: false;
      error: string;
      code?: string;
      details?: PluginJsonValue;
    };

export type PluginSessionActionRegistration = {
  id: string;
  description?: string;
  schema?: PluginJsonValue;
  requiredScopes?: OperatorScope[];
  handler: (
    ctx: PluginSessionActionContext,
  ) => PluginSessionActionResult | void | Promise<PluginSessionActionResult | void>;
};

export type PluginRuntimeLifecycleRegistration = {
  id: string;
  description?: string;
  retireBuild?: (ctx: { packageVersion: string }) => void | Promise<void>;
  dispose?: () => void | Promise<void>;
  cleanup?: (ctx: {
    reason: PluginHostCleanupReason;
    sessionKey?: string;
    runId?: string;
  }) => void | Promise<void>;
};

export type PluginAgentEventSubscriptionRegistration = {
  id: string;
  description?: string;
  streams?: AgentEventStream[];
  phases?: string[];
  payload?: "full" | "metadata";
  handle: (
    event: AgentEventPayload,
    ctx: {
      // oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- Run-context JSON reads are caller-typed by namespace.
      getRunContext: <T extends PluginJsonValue = PluginJsonValue>(
        namespace: string,
      ) => T | undefined;
      setRunContext: (namespace: string, value: PluginJsonValue) => void;
      clearRunContext: (namespace?: string) => void;
    },
  ) => void | Promise<void>;
};

export type PluginAgentEventEmitParams = {
  runId: string;
  stream: AgentEventStream;
  data: PluginJsonValue;
  sessionKey?: string;
};

export type PluginAgentEventEmitResult =
  | { emitted: true; stream: AgentEventStream }
  | { emitted: false; reason: string };

export type PluginRunContextPatch = {
  runId: string;
  namespace: string;
  value?: PluginJsonValue;
  unset?: boolean;
};

export type PluginRunContextGetParams = {
  runId: string;
  namespace: string;
};

export type PluginSessionSchedulerJobRegistration = {
  id: string;
  sessionKey: string;
  kind: string;
  description?: string;
  cleanup?: (ctx: {
    reason: PluginHostCleanupReason;
    sessionKey: string;
    jobId: string;
  }) => void | Promise<void>;
};

export type PluginSessionSchedulerJobHandle = {
  id: string;
  pluginId: string;
  sessionKey: string;
  kind: string;
};

type PluginSessionAttachmentFile = {
  path: string;
};

export type PluginAttachmentChannelHints = {
  parseMode?: "HTML";
  silent?: boolean;
  forceDocumentMime?: string;
  threadId?: string | number;
  /** @deprecated Put portable attachment hints directly on `channelHints`. */
  telegram?: {
    parseMode?: "HTML";
    disableNotification?: boolean;
    forceDocumentMime?: string;
  };
  /** @deprecated Use `channelHints.threadId`. */
  slack?: {
    threadTs?: string;
  };
};

export type PluginSessionAttachmentCaptionFormat = "plain" | "html" | "markdown";

export type PluginSessionAttachmentParams = {
  sessionKey: string;
  files: PluginSessionAttachmentFile[];
  text?: string;
  threadId?: string | number;
  forceDocument?: boolean;
  maxBytes?: number;
  captionFormat?: PluginSessionAttachmentCaptionFormat;
  channelHints?: PluginAttachmentChannelHints;
};

export type PluginSessionAttachmentResult =
  | {
      ok: true;
      channel: string;
      deliveredTo: string;
      count: number;
    }
  | { ok: false; error: string };

type PluginSessionTurnScheduleCommonParams = {
  sessionKey: string;
  message: string;
  agentId?: string;
  deliveryMode?: "none" | "announce";
  name?: string;
  tag?: string;
};

export type PluginSessionTurnScheduleParams =
  | ({
      at: string | number | Date;
      deleteAfterRun?: boolean;
    } & PluginSessionTurnScheduleCommonParams)
  | ({
      delayMs: number;
      deleteAfterRun?: boolean;
    } & PluginSessionTurnScheduleCommonParams)
  | ({
      cron: string;
      tz?: string;
      deleteAfterRun?: false;
    } & PluginSessionTurnScheduleCommonParams);

export type PluginSessionTurnUnscheduleByTagParams = {
  sessionKey: string;
  tag: string;
};

export type PluginSessionTurnUnscheduleByTagResult = {
  removed: number;
  failed: number;
};

export function normalizePluginHostHookId(value: string | undefined): string {
  return (value ?? "").trim();
}

export function buildPluginAgentTurnPrepareContext(params: {
  queuedInjections: PluginNextTurnInjectionRecord[];
}): PluginAgentTurnPrepareResult {
  const prepend: string[] = [];
  const append: string[] = [];
  params.queuedInjections.forEach((entry) => {
    const text = entry.text.trim();
    if (text) {
      (entry.placement === "prepend_context" ? prepend : append).push(text);
    }
  });
  return {
    ...(prepend.length > 0 ? { prependContext: prepend.join("\n\n") } : {}),
    ...(append.length > 0 ? { appendContext: append.join("\n\n") } : {}),
  };
}

export function normalizeHostHookString(value: unknown): string {
  return typeof value === "string" ? normalizePluginHostHookId(value) : "";
}

export function normalizeOptionalHostHookString(value: unknown): string | undefined {
  return value === undefined ? undefined : normalizeHostHookString(value);
}

export function normalizeHostHookStringList(value: unknown): string[] | undefined | null {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    return null;
  }
  const normalized: string[] = [];
  for (const item of value) {
    const text = normalizeOptionalHostHookString(item);
    if (!text) {
      return null;
    }
    normalized.push(text);
  }
  return normalized;
}

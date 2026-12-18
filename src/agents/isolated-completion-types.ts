import type { ThinkLevel } from "../auto-reply/thinking.js";
import type { ModelApi } from "../config/types.models.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { AdmittedRunOperatorAuthority } from "./admitted-run-context.js";
import type { prepareAuthProfileModelProbe } from "./auth-profiles/usage.js";
import type { AgentHarnessIsolatedCompletionParamsV2 } from "./harness/types.js";
import type { IsolatedCompletionPurpose } from "./isolated-completion-purpose.js";

export type NativeWebSearchBinding = Readonly<{
  backendId: string;
  provider: string;
  model: string;
  contextWindow?: string;
  authProfileId?: string;
  tools: readonly string[];
}>;

export type RunIsolatedCompletionParams = {
  nativeWebSearch?: NativeWebSearchBinding;
  purpose?: IsolatedCompletionPurpose;
  sessionId?: string;
  sessionKey?: string;
  config?: OpenClawConfig;
  provider: string;
  model: string;
  authProfileId?: string;
  accountProbe?: ReturnType<typeof prepareAuthProfileModelProbe> & { api: ModelApi };
  agentId?: string;
  agentDir?: string;
  workspaceDir?: string;
  agentHarnessRuntimeOverride?: string;
  systemPrompt: string;
  prompt: string;
  timeoutMs: number;
  timeoutError?: Error;
  abortSignal?: AbortSignal;
  preparedModelRuntimeMode?: "isolated-read-only";
  onRequestComplete?: (durationMs: number) => void;
  assertCurrent?: () => void;
  operatorAuthority?: AdmittedRunOperatorAuthority;
  mapOperatorAuthorizationError?: (error: unknown) => Error;
  thinkLevel?: ThinkLevel;
  outputSchema?: AgentHarnessIsolatedCompletionParamsV2["outputSchema"];
  outputTextPolicy?: AgentHarnessIsolatedCompletionParamsV2["outputTextPolicy"];
  answerTokenBudget?: number;
  streamParams?: AgentHarnessIsolatedCompletionParamsV2["streamParams"];
  streamParamsMode?: AgentHarnessIsolatedCompletionParamsV2["streamParamsMode"];
};

import type { EmbeddedRunAttemptParamsV3 } from "openclaw/plugin-sdk/agent-harness-runtime";
import type {
  PluginHarnessScheduledOwnerPolicyOptions,
  ToolGrantOptions,
} from "openclaw/plugin-sdk/agent-harness-tool-runtime";

export type CodexRunAttemptParams = EmbeddedRunAttemptParamsV3 &
  ToolGrantOptions &
  PluginHarnessScheduledOwnerPolicyOptions;

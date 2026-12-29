import type { EmbeddedRunAttemptParamsV3 } from "openclaw/plugin-sdk/agent-harness-runtime";
import type {
  PluginHarnessSenderPolicyOptions,
  ToolGrantOptions,
} from "openclaw/plugin-sdk/agent-harness-tool-runtime";

export type CodexRunAttemptParams = EmbeddedRunAttemptParamsV3 &
  ToolGrantOptions &
  PluginHarnessSenderPolicyOptions;

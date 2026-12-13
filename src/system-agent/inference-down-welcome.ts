import type { SystemAgentChatQuestion } from "../../packages/gateway-protocol/src/index.js";
import type { SetupInferenceFailureStatus } from "../../packages/gateway-protocol/src/schema/setup-inference.js";
import { readConfigFileSnapshot } from "../config/config.js";

const FAILURE_REASONS: Record<SetupInferenceFailureStatus, string> = {
  auth: "The model provider needs a working sign-in or API key.",
  rate_limit: "The model provider has reached a rate limit.",
  billing: "The model provider reported a billing or quota problem.",
  timeout: "The model request timed out.",
  format: "The model provider returned an unusable response.",
  unavailable: "The model provider is unavailable right now.",
  unknown: "I couldn't verify a working model.",
};

export async function buildSystemAgentInferenceDownWelcome(
  status: SetupInferenceFailureStatus,
): Promise<{ reply: string; question: SystemAgentChatQuestion }> {
  const snapshot = await readConfigFileSnapshot();
  const invalidConfig = snapshot.exists && !snapshot.valid;
  const reason = invalidConfig
    ? "Your configuration is invalid. Let's check it before troubleshooting the model."
    : FAILURE_REASONS[status];
  return {
    reply: `I'm OpenClaw. ${reason} I can still check your configuration or show your model setting without a model. These checks won't change anything.`,
    question: {
      id: "system-agent-inference-down",
      header: invalidConfig ? "Check configuration" : "Model unavailable",
      question: "What would you like to check?",
      skipAction: "exit",
      options: [
        { label: "Validate config", reply: "config validate", recommended: invalidConfig },
        { label: "Show model setting", reply: "config get agents.defaults.model" },
      ],
    },
  };
}

import type { ProviderModelAuthSourceClassification } from "../provider-model-auth-source-plan.js";

export type AgentRuntimeCredentialSource = ProviderModelAuthSourceClassification | { kind: "none" };

import type { z } from "zod";
import type { AgentRuntimePolicySchema } from "./zod-schema.agent-entry-base.js";
import type {
  AgentModelOverrideSchema,
  AgentModelSchema,
  AgentToolModelSchema,
} from "./zod-schema.agent-model.js";
import type { AgentSandboxSchema } from "./zod-schema.agent-runtime.js";

export type AgentModelConfig = z.input<typeof AgentModelSchema>;
export type AgentModelOverrideConfig = z.input<typeof AgentModelOverrideSchema>;

export type AgentToolModelConfig = z.input<typeof AgentToolModelSchema>;

export type AgentRuntimePolicyConfig = NonNullable<z.input<typeof AgentRuntimePolicySchema>>;

export type AgentSandboxConfig = NonNullable<z.output<typeof AgentSandboxSchema>>;

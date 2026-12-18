import type { Static } from "typebox";
import type { SchemaContract } from "./schema-contract.js";
import type { SessionCommunicationPolicySchema } from "./schema/sessions-communication.js";

export const SESSION_COMMUNICATION_MODES = ["always", "ask", "never"] as const;
export type SessionCommunicationMode = (typeof SESSION_COMMUNICATION_MODES)[number];

export type SessionCommunicationPolicy = SchemaContract<
  Static<typeof SessionCommunicationPolicySchema>
>;

export type EffectiveSessionCommunicationPolicy = Required<SessionCommunicationPolicy>;

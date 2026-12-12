import { Type } from "typebox";
import { SessionsCreateParamsSchema } from "../../../packages/gateway-protocol/src/schema/sessions-create.js";
import { requesterProfileSchema } from "../schema/typebox.js";

/** Destination choices only; identity, adoption, and execution lineage remain host-owned. */
export const SessionsCreateToolSchema = Type.Object(
  {
    user: requesterProfileSchema({ defaultToTurnOwner: true }),
    message: Type.Optional(
      Type.String({
        minLength: 1,
        description:
          "Initial work brief. Omit to create an idle session; supplied text must not be blank.",
      }),
    ),
    label: SessionsCreateParamsSchema.properties.label,
    agentId: Type.Optional(
      Type.String({
        minLength: 1,
        description: "Destination agent. Default: the requesting agent.",
      }),
    ),
    cwd: Type.Optional(
      Type.String({
        minLength: 1,
        description:
          "Absolute Gateway working directory, subject to existing workspace permissions. Omitted uses destination defaults.",
      }),
    ),
    group: SessionsCreateParamsSchema.properties.category,
    model: SessionsCreateParamsSchema.properties.model,
  },
  { additionalProperties: false },
);

export const OrchestratorSessionsCreateToolSchema = Type.Object(
  {
    ...SessionsCreateToolSchema.properties,
    asUser: Type.Optional(
      Type.Boolean({
        description:
          "Dangerous. Set true to require a top-level session as the owner. This is the default when the owner asks directly in their own top-level chat and user is omitted. Set false to create a child session using normal delegation rules.",
      }),
    ),
  },
  { additionalProperties: false },
);

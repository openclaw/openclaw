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
    projectId: {
      ...SessionsCreateParamsSchema.properties.projectId,
      description: "Registered project for the new session. Mutually exclusive with cwd.",
    },
    worktree: Type.Optional(
      Type.Boolean({
        description:
          "Prepare a managed checkout before work begins; idle creation waits for preparation.",
      }),
    ),
    worktreeName: SessionsCreateParamsSchema.properties.worktreeName,
    worktreeBaseRef: SessionsCreateParamsSchema.properties.worktreeBaseRef,
    group: SessionsCreateParamsSchema.properties.category,
    model: SessionsCreateParamsSchema.properties.model,
  },
  { additionalProperties: false },
);

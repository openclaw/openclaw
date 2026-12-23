import { Type } from "typebox";
import { SessionsCreateParamsSchema } from "../../../packages/gateway-protocol/src/schema/sessions-create.js";
import { requesterProfileSchema } from "../schema/typebox.js";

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
    projectId: Type.Optional(
      Type.String({
        minLength: 1,
        description:
          "Registered project ID from session_project list. The session works in its own new worktree of that project. Omit cwd.",
      }),
    ),
    group: SessionsCreateParamsSchema.properties.category,
    model: SessionsCreateParamsSchema.properties.model,
  },
  { additionalProperties: false },
);

export const WorkerCreateSchema = Type.Omit(SessionsCreateToolSchema, ["user"]);
export const IdleWorkerCreateSchema = Type.Object(
  Type.Omit(WorkerCreateSchema, ["message"]).properties,
);

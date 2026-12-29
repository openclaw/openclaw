import { Type } from "typebox";
import { closedObject } from "./closed-object.js";

/** Model-only runtime context shared by turn assignment and steering. */
export const WorkerRuntimeContextFragmentsSchema = Type.Array(
  closedObject({
    kind: Type.Enum(["runtime-instruction", "conversation-data", "heartbeat-outcome"]),
    text: Type.String(),
  }),
);

import { Type } from "typebox";
import { ScreenSnapshotParamsSchema } from "../../plugins/computer-use-contract.js";

export const ComputerTakeControlParamsSchema = Type.Object(
  {
    action: Type.Literal("__take_control"),
    ...Type.Required(Type.Pick(ScreenSnapshotParamsSchema, ["executionId"])).properties,
  },
  { additionalProperties: false },
);

import { Type, type Static } from "typebox";
import { closedObject } from "./schema/closed-object.js";
import {
  ModelCatalogTargetSchema,
  ModelCatalogRevisionSchema,
  type ConnectParams,
} from "./schema/frames.js";
import { ModelsListResultSchema, type ModelsListParams } from "./schema/model-catalog.js";
import { NonEmptyString } from "./schema/primitives.js";

export type ModelCatalogScope = Pick<ModelsListParams, "agentId" | "sessionKey">;
export type ModelCatalogTarget = NonNullable<ConnectParams["modelCatalog"]>;

const snapshotFields = {
  target: ModelCatalogTargetSchema,
  scope: closedObject({
    agentId: Type.Optional(NonEmptyString),
    sessionKey: Type.Optional(NonEmptyString),
  }),
};

/** One current configured projection, or positive acknowledgment of the same projection. */
export const ModelsSnapshotEventSchema = Type.Union([
  closedObject({
    ...snapshotFields,
    catalog: ModelsListResultSchema,
    revision: Type.Optional(ModelCatalogRevisionSchema),
  }),
  closedObject({
    ...snapshotFields,
    revision: ModelCatalogRevisionSchema,
    unchanged: Type.Literal(true),
  }),
]);
export type ModelsSnapshotEvent = Static<typeof ModelsSnapshotEventSchema>;

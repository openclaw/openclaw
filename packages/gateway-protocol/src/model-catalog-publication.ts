import { Type, type Static } from "typebox";
import { closedObject } from "./schema/closed-object.js";
import {
  ModelCatalogRevisionSchema,
  ModelCatalogTargetSchema,
  type ConnectParams,
} from "./schema/frames.js";
import { ModelsListResultSchema, type ModelsListParams } from "./schema/model-catalog.js";
import { NonEmptyString } from "./schema/primitives.js";

export type ModelCatalogScope = Pick<ModelsListParams, "agentId" | "sessionKey">;
export type ModelCatalogTarget = NonNullable<ConnectParams["modelCatalog"]>;

const fields = {
  target: ModelCatalogTargetSchema,
  scope: closedObject({
    agentId: Type.Optional(NonEmptyString),
    sessionKey: Type.Optional(NonEmptyString),
  }),
};

export const ModelsSnapshotEventSchema = closedObject({
  ...fields,
  catalog: ModelsListResultSchema,
  revision: Type.Optional(ModelCatalogRevisionSchema),
});
export type ModelsSnapshotEvent = Static<typeof ModelsSnapshotEventSchema>;

export const NegotiatedModelsSnapshotEventSchema = Type.Union([
  ModelsSnapshotEventSchema,
  closedObject({ ...fields, unchanged: Type.Literal(true), revision: ModelCatalogRevisionSchema }),
]);
export type NegotiatedModelsSnapshotEvent = Static<typeof NegotiatedModelsSnapshotEventSchema>;

import { Type, type Static } from "typebox";
import { closedObject } from "./closed-object.js";
import { NonEmptyString } from "./primitives.js";

export const PluginDependencyPlanSchema = closedObject({
  root: Type.Optional(
    closedObject({
      id: NonEmptyString,
      ref: NonEmptyString,
      version: NonEmptyString,
      installed: Type.Boolean(),
      enabled: Type.Boolean(),
      runtimeIds: Type.Optional(Type.Array(NonEmptyString)),
      installedPluginId: Type.Optional(NonEmptyString),
    }),
  ),
  plugins: Type.Array(
    closedObject({
      id: NonEmptyString,
      ref: Type.Optional(NonEmptyString),
      version: Type.Optional(NonEmptyString),
      installed: Type.Boolean(),
      enabled: Type.Boolean(),
      name: NonEmptyString,
      runtimeIds: Type.Optional(Type.Array(NonEmptyString)),
      installedPluginId: Type.Optional(NonEmptyString),
      skills: Type.Array(closedObject({ name: NonEmptyString }), { maxItems: 128 }),
      path: Type.Array(NonEmptyString, { maxItems: 32 }),
    }),
    { maxItems: 32 },
  ),
  blockers: Type.Array(
    closedObject({
      path: Type.Array(NonEmptyString, { maxItems: 32 }),
      message: NonEmptyString,
    }),
    { maxItems: 128 },
  ),
});
export type PluginDependencyPlan = Static<typeof PluginDependencyPlanSchema>;

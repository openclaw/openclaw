import type { Static } from "typebox";
import { Type } from "typebox";
import { closedObject } from "./closed-object.js";
import { NonEmptyString } from "./primitives.js";

export const FsListDirParamsSchema = closedObject({
  path: Type.Optional(NonEmptyString),
  nodeId: Type.Optional(NonEmptyString),
});

export const FsDirEntrySchema = closedObject({
  name: NonEmptyString,
  path: NonEmptyString,
  hidden: Type.Optional(Type.Boolean()),
});

export const FsListDirResultSchema = closedObject({
  path: NonEmptyString,
  parent: Type.Optional(NonEmptyString),
  home: NonEmptyString,
  entries: Type.Array(FsDirEntrySchema),
});

export type FsDirEntry = Static<typeof FsDirEntrySchema>;
export type FsListDirParams = Static<typeof FsListDirParamsSchema>;
export type FsListDirResult = Static<typeof FsListDirResultSchema>;

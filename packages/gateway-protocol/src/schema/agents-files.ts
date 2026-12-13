import type { Static } from "typebox";
import { Type } from "typebox";
import { closedObject } from "./closed-object.js";
import { NonEmptyString, Sha256String } from "./primitives.js";

export const AgentsFileEntrySchema = closedObject({
  name: NonEmptyString,
  path: NonEmptyString,
  missing: Type.Boolean(),
  expectedAbsent: Type.Optional(Type.Boolean()),
  size: Type.Optional(Type.Integer({ minimum: 0 })),
  updatedAtMs: Type.Optional(Type.Integer({ minimum: 0 })),
  hash: Type.Optional(Sha256String),
  content: Type.Optional(Type.String()),
});

export const AgentsFilesListParamsSchema = closedObject({
  agentId: NonEmptyString,
});

export const AgentsFilesListResultSchema = closedObject({
  agentId: NonEmptyString,
  workspace: NonEmptyString,
  files: Type.Array(AgentsFileEntrySchema),
  templateScripts: Type.Optional(Type.Array(NonEmptyString)),
});

export const AgentsFilesGetParamsSchema = closedObject({
  agentId: NonEmptyString,
  name: NonEmptyString,
});

export const AgentsFilesGetResultSchema = closedObject({
  agentId: NonEmptyString,
  workspace: NonEmptyString,
  file: AgentsFileEntrySchema,
});

export const AgentsFilesSetParamsSchema = Object.assign(
  closedObject({
    agentId: NonEmptyString,
    name: NonEmptyString,
    content: Type.String(),
    expectedWorkspace: Type.Optional(NonEmptyString),
    expectedHash: Type.Optional(Sha256String),
    expectedMissing: Type.Optional(Type.Literal(true)),
  }),
  { not: { required: ["expectedHash", "expectedMissing"] } },
);

export const AgentsFilesSetResultSchema = closedObject({
  ok: Type.Literal(true),
  agentId: NonEmptyString,
  workspace: NonEmptyString,
  file: AgentsFileEntrySchema,
});

export type AgentsFileEntry = Static<typeof AgentsFileEntrySchema>;
export type AgentsFilesListParams = Static<typeof AgentsFilesListParamsSchema>;
export type AgentsFilesListResult = Static<typeof AgentsFilesListResultSchema>;
export type AgentsFilesGetParams = Static<typeof AgentsFilesGetParamsSchema>;
export type AgentsFilesGetResult = Static<typeof AgentsFilesGetResultSchema>;
export type AgentsFilesSetParams = Static<typeof AgentsFilesSetParamsSchema>;
export type AgentsFilesSetResult = Static<typeof AgentsFilesSetResultSchema>;

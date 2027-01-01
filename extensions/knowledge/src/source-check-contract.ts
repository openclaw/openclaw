import { Type, type Static } from "typebox";

export const SourceCheck = Type.Object(
  {
    status: Type.Union([
      Type.Literal("verified"),
      Type.Literal("changed"),
      Type.Literal("unavailable"),
    ]),
    note: Type.String({ maxLength: 800 }),
  },
  { additionalProperties: false },
);
export type SourceCheck = Static<typeof SourceCheck>;

export const isDocumentClaim = (claim: { kind?: string; attribution?: string }) =>
  claim.kind === "claim" && Boolean(claim.attribution?.startsWith("Document: "));

export const uncheckedSnapshotNote = (attribution?: string) =>
  attribution?.startsWith("Document: ")
    ? " Saved snapshot, not checked against the file; if the current value matters, read the file."
    : "";

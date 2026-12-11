import { Type } from "typebox";
import { REMEMBER_ITEMS_MAX, RememberInput, RememberItem } from "./remember-contract.js";

const MemoryImportPath = Type.String({
  pattern: "^(?:MEMORY\\.md|DREAMS\\.md|memory/[0-9]{4}-[0-9]{2}-[0-9]{2}(?:-[a-z0-9]+)*\\.md)$",
});
const hash = Type.String({ pattern: "^[a-f0-9]{64}$" });
export const MEMORY_IMPORT_CHECK_LIMIT = 100;
const learning = Type.Pick(RememberInput, ["excerpt", "items"], { additionalProperties: false });
const reviewed = Type.Object(
  { noDurableFacts: Type.String({ minLength: 1, maxLength: 500 }) },
  { additionalProperties: false },
);
const file = Type.Object(
  { path: MemoryImportPath, sha256: Type.Optional(hash) },
  { additionalProperties: false },
);
const checkedFile = Type.Required(file);
const offset = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
export const MemoryImportProgressInput = Type.Union([
  Type.Object(
    {
      operation: Type.Literal("check"),
      files: Type.Optional(Type.Array(file, { maxItems: MEMORY_IMPORT_CHECK_LIMIT })),
      cursor: Type.Optional(Type.String()),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      operation: Type.Literal("read"),
      file: checkedFile,
      offset: Type.Optional(offset),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      operation: Type.Literal("review"),
      page: Type.String({ pattern: "^[a-f0-9]{16}$" }),
      items: Type.Array(
        Type.Object(
          {
            ...RememberItem.properties,
            kind: Type.Optional(RememberItem.properties.kind),
            excerpt: Type.Optional(RememberInput.properties.excerpt),
          },
          { additionalProperties: false },
        ),
        { maxItems: REMEMBER_ITEMS_MAX },
      ),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      operation: Type.Literal("review"),
      page: Type.String({ pattern: "^[a-f0-9]{16}$" }),
      ...reviewed.properties,
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      operation: Type.Literal("complete"),
      file: checkedFile,
      result: Type.Optional(Type.Union([learning, reviewed])),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      operation: Type.Literal("save"),
      file: Type.Object(
        { path: MemoryImportPath, sha256: Type.Optional(hash) },
        { additionalProperties: false },
      ),
      result: learning,
    },
    { additionalProperties: false },
  ),
]);
export const MemoryImportProgressOutput = Type.Object({
  files: Type.Optional(Type.Array(file, { maxItems: MEMORY_IMPORT_CHECK_LIMIT })),
  completed: Type.Array(MemoryImportPath, { maxItems: MEMORY_IMPORT_CHECK_LIMIT }),
  nextAction: Type.Optional(Type.String()),
  text: Type.Optional(Type.String()),
  page: Type.Optional(Type.String()),
  sourcePath: Type.Optional(MemoryImportPath),
  offset: Type.Optional(offset),
  nextOffset: Type.Optional(offset),
  saved: Type.Optional(Type.Integer({ minimum: 0 })),
  alreadyKnown: Type.Optional(Type.Integer({ minimum: 0 })),
  noDurableFacts: Type.Optional(reviewed.properties.noDurableFacts),
  unchanged: Type.Optional(Type.Literal(true)),
  nextCursor: Type.Optional(MemoryImportPath),
});

export { MemoryImportPath };

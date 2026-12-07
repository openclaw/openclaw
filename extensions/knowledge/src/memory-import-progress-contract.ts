import { Type } from "typebox";

const MemoryImportPath = Type.String({
  pattern: "^(?:MEMORY\\.md|DREAMS\\.md|memory/[0-9]{4}-[0-9]{2}-[0-9]{2}(?:-[a-z0-9]+)*\\.md)$",
});
const uuid = "[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}";
const source = Type.Union([MemoryImportPath, Type.String({ pattern: `^lancedb:${uuid}$` })]);
const hash = Type.String({ pattern: "^[a-f0-9]{64}$" });
const offset = Type.Integer({ minimum: 0 });
const file = Type.Object(
  { path: MemoryImportPath, sha256: Type.Optional(hash) },
  { additionalProperties: false },
);
export const LanceDbImportPage = Type.Object({
  entries: Type.Array(
    Type.Object({
      id: Type.String({ pattern: `^${uuid}$` }),
      text: Type.String(),
      createdAt: Type.Number(),
    }),
  ),
  nextOffset: Type.Optional(offset),
});

export const MemoryImportProgressInput = Type.Union([
  Type.Object(
    { operation: Type.Literal("check"), files: Type.Array(file, { minItems: 1, maxItems: 100 }) },
    { additionalProperties: false },
  ),
  Type.Object(
    { operation: Type.Literal("lancedb"), offset: Type.Optional(offset) },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      operation: Type.Literal("complete"),
      file: Type.Object({ path: source, sha256: hash }, { additionalProperties: false }),
    },
    { additionalProperties: false },
  ),
]);
export const MemoryImportProgressOutput = Type.Object({
  files: Type.Optional(
    Type.Array(
      Type.Object(
        {
          path: source,
          sha256: Type.Optional(hash),
          text: Type.Optional(Type.String()),
          createdAt: Type.Optional(Type.Number()),
        },
        { additionalProperties: false },
      ),
      { maxItems: 100 },
    ),
  ),
  completed: Type.Array(source, { maxItems: 100 }),
  nextOffset: Type.Optional(offset),
});

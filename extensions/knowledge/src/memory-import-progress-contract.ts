import { Type, type Static } from "typebox";

const datedBasename = "[0-9]{4}-[0-9]{2}-[0-9]{2}(?:-[a-z0-9]+)*\\.md";
export const datedMemoryNote = new RegExp(`^${datedBasename}$`);
const MemoryImportPath = Type.String({
  pattern: `^(?:MEMORY\\.md|DREAMS\\.md|memory/${datedBasename})$`,
});
const uuid = "[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}";
const source = Type.Union([MemoryImportPath, Type.String({ pattern: `^lancedb:${uuid}$` })]);
const hash = Type.String({ pattern: "^[a-f0-9]{64}$" });
const cursor = Type.String({ pattern: `^${uuid}$` });
const file = Type.Object(
  { path: MemoryImportPath, sha256: Type.Optional(hash) },
  { additionalProperties: false },
);
export const LanceDbImportPage = Type.Object({
  entries: Type.Array(
    Type.Object({
      id: cursor,
      text: Type.String(),
      createdAt: Type.Number(),
    }),
  ),
  nextCursor: Type.Optional(cursor),
});

export const MemoryImportProgressInput = Type.Union([
  Type.Object(
    { operation: Type.Literal("check"), files: Type.Array(file, { maxItems: 100 }) },
    { additionalProperties: false },
  ),
  Type.Object(
    { operation: Type.Literal("lancedb"), cursor: Type.Optional(cursor) },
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
const checkedSource = Type.Object(
  {
    path: source,
    sha256: Type.Optional(hash),
    text: Type.Optional(Type.String()),
    createdAt: Type.Optional(Type.Number()),
  },
  { additionalProperties: false },
);
export type CheckedMemorySource = Static<typeof checkedSource>;
export const MemoryImportProgressOutput = Type.Object({
  files: Type.Optional(Type.Array(checkedSource, { maxItems: 100 })),
  completed: Type.Array(source, { maxItems: 100 }),
  nextAction: Type.Optional(Type.String()),
  nextCursor: Type.Optional(cursor),
  lanceDbStatus: Type.Optional(Type.Union([Type.Literal("unavailable"), Type.Literal("failed")])),
});

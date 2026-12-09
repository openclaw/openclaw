import {
  ArrayOptions,
  ObjectOptions,
  Type,
  type Static,
  type TSchema,
  type TProperties,
} from "typebox";
import { RememberInput } from "./remember-contract.js";

const MemoryImportPath = Type.String({
  pattern: "^(?:MEMORY\\.md|DREAMS\\.md|memory/[0-9]{4}-[0-9]{2}-[0-9]{2}\\.md)$",
});
const rowPath = Type.String({ pattern: "^lancedb:" });
const passage = Type.Integer({ minimum: 1 });
const source = Type.Union([MemoryImportPath, rowPath]);
const hash = Type.String({ pattern: "^[a-f0-9]{64}$" });
export const MEMORY_IMPORT_CHECK_LIMIT = 100;
const cursor = Type.String();
const rememberedItems = RememberInput.properties.items;
const claimItem = rememberedItems.items;
const fields = claimItem.properties;
const constraintsOnly = { description: undefined };
const items = Type.Array(
  Type.Object(
    {
      ...fields,
      kind: Type.Enum(
        fields.kind.anyOf.map((choice) => choice.const),
        { type: "string" },
      ),
      text: Type.With(fields.text, constraintsOnly),
      subject: Type.With(fields.subject, constraintsOnly),
      about: Type.With(fields.about, constraintsOnly),
      infer_subject: Type.With(fields.infer_subject, constraintsOnly),
      origin: Type.With(fields.origin, constraintsOnly),
    },
    ObjectOptions(claimItem),
  ),
  ArrayOptions(rememberedItems),
);
const learning = Type.Object(
  {
    excerpt: Type.String({
      ...RememberInput.properties.excerpt,
      description: "Quote this source verbatim.",
    }),
    items,
  },
  { additionalProperties: false },
);
const reviewed = Type.Object(
  { noDurableFacts: Type.String({ minLength: 1, maxLength: 500 }) },
  { additionalProperties: false },
);
const file = Type.Object(
  { path: MemoryImportPath, sha256: Type.Optional(hash) },
  { additionalProperties: false },
);
const lanceDbRecovery = Type.Union([
  Type.Literal("migration-required"),
  Type.Literal("plugin-required"),
]);
export const LanceDbImportRecovery = Type.Object({ lanceDbStatus: lanceDbRecovery });
export const LanceDbImportPage = Type.Object({
  entries: Type.Array(
    Type.Object({
      id: cursor,
      text: Type.String(),
      createdAt: Type.Number(),
      category: Type.String(),
    }),
  ),
  nextCursor: Type.Optional(cursor),
});

const check = Type.Object(
  {
    operation: Type.Literal("check"),
    files: Type.Optional(Type.Array(file, { maxItems: MEMORY_IMPORT_CHECK_LIMIT })),
    cursor: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);
const lanceDb = Type.Object(
  { operation: Type.Literal("lancedb"), cursor: Type.Optional(cursor) },
  { additionalProperties: false },
);
const complete = Type.Object(
  {
    operation: Type.Literal("complete"),
    file: Type.Required(file, ObjectOptions(file)),
    result: Type.Optional(Type.Union([learning, reviewed])),
  },
  { additionalProperties: false },
);
const save = Type.Object(
  {
    operation: Type.Literal("save"),
    file,
    result: learning,
  },
  { additionalProperties: false },
);

export const MemoryImportProgressInput = Type.Union([check, complete, save]);
const present = Type.Unknown();
const optional = Type.Optional(present);
// Some providers drop additionalProperties. The retired row key cannot name a second source.
const retiredRow = Type.Optional(Type.Null());
const allowedFields = (properties: TProperties) =>
  Type.Object({ ...properties, row: retiredRow }, { additionalProperties: false });
const publication = (operation: TSchema, path: TSchema, properties: TProperties) =>
  allowedFields({ operation, file: path, ...properties });
const finish = complete.properties.operation;
// Provider adapters flatten operation variants. Declare the scalar file path on the shared object.
export const SelectedMemoryImportProgressInput = Type.Object(
  {
    operation: Type.Enum(["check", "lancedb", "save", "complete"], { type: "string" }),
    file: Type.Optional(Type.String({ description: "One workspace path or listed lancedb:<id>." })),
    row: retiredRow,
    files: check.properties.files,
    cursor: Type.Optional(cursor),
    sha256: Type.Optional(hash),
    passage: Type.Optional(passage),
    excerpt: Type.Optional(learning.properties.excerpt),
    items: Type.Optional(items),
    noDurableFacts: Type.Optional(reviewed.properties.noDurableFacts),
  },
  {
    additionalProperties: false,
    anyOf: [
      allowedFields(check.properties),
      allowedFields(lanceDb.properties),
      publication(save.properties.operation, MemoryImportPath, {
        sha256: optional,
        excerpt: present,
        items: present,
      }),
      publication(finish, MemoryImportPath, { sha256: present, excerpt: present, items: present }),
      publication(finish, MemoryImportPath, { sha256: present, noDurableFacts: present }),
      publication(finish, Type.String({ pattern: "^DREAMS\\.md$" }), { sha256: present }),
      publication(Type.Enum(["save", "complete"], { type: "string" }), rowPath, {
        passage: optional,
        items: present,
      }),
      publication(finish, rowPath, { passage: optional, noDurableFacts: present }),
    ],
  },
);

export const DirectMemoryImportProgressInput = Type.Union([
  MemoryImportProgressInput,
  SelectedMemoryImportProgressInput,
]);
const checkedSource = Type.Object(
  {
    path: source,
    sha256: Type.Optional(hash),
  },
  { additionalProperties: false },
);
export type CheckedMemorySource = Static<typeof checkedSource> & { text?: string };
export type LanceDbMemorySource = Required<CheckedMemorySource> & {
  createdAt: number;
  category: string;
};
export const MemoryImportProgressOutput = Type.Object({
  files: Type.Optional(Type.Array(checkedSource, { maxItems: MEMORY_IMPORT_CHECK_LIMIT })),
  completed: Type.Array(source, { maxItems: MEMORY_IMPORT_CHECK_LIMIT }),
  nextAction: Type.Optional(Type.String()),
  nextCall: Type.Optional(
    Type.Object(
      {
        operation: Type.Literal("complete"),
        file: MemoryImportPath,
        sha256: hash,
        ...learning.properties,
      },
      { additionalProperties: false },
    ),
  ),
  source: Type.Optional(
    Type.Object({ path: rowPath, passage: Type.Integer({ minimum: 1 }), text: Type.String() }),
  ),
  saved: Type.Optional(Type.Integer({ minimum: 0 })),
  alreadyKnown: Type.Optional(Type.Integer({ minimum: 0 })),
  noDurableFacts: Type.Optional(reviewed.properties.noDurableFacts),
  unchanged: Type.Optional(Type.Literal(true)),
  nextCursor: Type.Optional(cursor),
  lanceDbStatus: Type.Optional(
    Type.Union([Type.Literal("unavailable"), Type.Literal("failed"), lanceDbRecovery]),
  ),
});

export type LanceDbImportStatus = Static<typeof MemoryImportProgressOutput>["lanceDbStatus"];

export { MemoryImportPath };

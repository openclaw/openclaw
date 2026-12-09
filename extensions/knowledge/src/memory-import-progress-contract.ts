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
const retiredRow = Type.Optional(Type.Null());
const allowedFields = (properties: TProperties) =>
  Type.Object({ ...properties, row: retiredRow }, { additionalProperties: false });
const publication = (operation: TSchema, reference: TSchema, properties: TProperties) =>
  allowedFields({ operation, file: reference, ...properties });
const reference = <P extends TSchema, E extends TSchema, F extends TProperties>(
  path: P,
  passage: E,
  members: F,
) => Type.Object({ path, passage, row: retiredRow, ...members }, { additionalProperties: false });
const fileQuote = learning.properties.excerpt;
const checkedQuote = reference(MemoryImportPath, fileQuote, { sha256: hash });
const passageNumber = Type.String({ pattern: "^#[1-9][0-9]*$" });
const rowPassage = reference(rowPath, passageNumber, {});
const finish = complete.properties.operation;
export const SelectedMemoryImportProgressInput = Type.Object(
  {
    operation: Type.Enum(["check", "lancedb", "save", "complete"], { type: "string" }),
    file: Type.Optional(
      Type.Object(
        {
          path: Type.String(),
          passage: Type.String({
            description:
              "Exact supporting workspace quotation, or the displayed #number for a saved database passage.",
          }),
          sha256: Type.Optional(hash),
          row: retiredRow,
        },
        { additionalProperties: false },
      ),
    ),
    row: retiredRow,
    files: check.properties.files,
    cursor: Type.Optional(cursor),
    items: Type.Optional(items),
    noDurableFacts: Type.Optional(reviewed.properties.noDurableFacts),
  },
  {
    additionalProperties: false,
    anyOf: [
      allowedFields(check.properties),
      allowedFields(lanceDb.properties),
      publication(
        save.properties.operation,
        reference(MemoryImportPath, fileQuote, { sha256: Type.Optional(hash) }),
        { items: present },
      ),
      publication(finish, checkedQuote, { items: present }),
      publication(finish, reference(MemoryImportPath, Type.Literal(""), { sha256: hash }), {
        noDurableFacts: present,
      }),
      publication(
        finish,
        reference(Type.Literal("DREAMS.md"), Type.Literal(""), { sha256: hash }),
        {},
      ),
      publication(Type.Enum(["save", "complete"], { type: "string" }), rowPassage, {
        items: present,
      }),
      publication(finish, rowPassage, { noDurableFacts: present }),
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
        file: checkedQuote,
        items,
      },
      { additionalProperties: false },
    ),
  ),
  source: Type.Optional(
    Type.Object({ path: rowPath, passage: passageNumber, text: Type.String() }),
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

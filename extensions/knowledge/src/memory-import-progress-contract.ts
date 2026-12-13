import { MEMORY_IMPORT_PATH_PATTERN } from "openclaw/plugin-sdk/memory-host-markdown";
import { ArrayOptions, ObjectOptions, Type, type Static } from "typebox";
import { RememberInput } from "./remember-contract.js";

const MemoryImportPath = Type.String({ pattern: MEMORY_IMPORT_PATH_PATTERN });
const hash = Type.String({ pattern: "^[a-f0-9]{64}$" });
export const MEMORY_IMPORT_CHECK_LIMIT = 100;
const { items, excerpt } = RememberInput.properties;
const date = Type.Optional(Type.Union([Type.String(), Type.Null()]));
const item = Type.Object(
  {
    ...items.items.properties,
    occurred_at: date,
    due_at: date,
    valid_from: date,
    expires_at: date,
  },
  ObjectOptions(items.items),
);
const learning = Type.Object(
  { excerpt, items: Type.Array(item, ArrayOptions(items)) },
  { additionalProperties: false },
);
export type MemoryImportLearning = Static<typeof learning>;
const reviewed = Type.Object(
  { noDurableFacts: Type.String({ minLength: 1, maxLength: 500 }) },
  { additionalProperties: false },
);
const file = Type.Object(
  { path: MemoryImportPath, sha256: Type.Optional(hash) },
  { additionalProperties: false },
);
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
      operation: Type.Literal("complete"),
      file: Type.Object({ path: MemoryImportPath, sha256: hash }, { additionalProperties: false }),
      readReceipt: Type.Optional(Type.String()),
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
  unresolvedDate: Type.Optional(Type.Literal(true)),
  saved: Type.Optional(Type.Integer({ minimum: 0 })),
  alreadyKnown: Type.Optional(Type.Integer({ minimum: 0 })),
  noDurableFacts: Type.Optional(reviewed.properties.noDurableFacts),
  unchanged: Type.Optional(Type.Literal(true)),
  nextCursor: Type.Optional(MemoryImportPath),
});

export { MemoryImportPath };

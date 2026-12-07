import { Type } from "typebox";

const Scribe = Type.String({ pattern: "^[a-z][a-z0-9-]{0,39}$" });
// Source IDs, Slack timestamps and page IDs; no separators that would blur a prefix read.
const Key = Type.String({ pattern: "^[A-Za-z0-9._:@+-][A-Za-z0-9._:@+/-]{0,199}$" });
const State = Type.Record(
  Type.String({ pattern: "^[A-Za-z][A-Za-z0-9_]{0,39}$" }),
  Type.Union([Type.String({ maxLength: 300 }), Type.Number(), Type.Boolean()]),
  { maxProperties: 12 },
);
const Entry = Type.Object(
  {
    key: Key,
    state: State,
    expiresAt: Type.Optional(Type.String({ pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}$" })),
  },
  { additionalProperties: false },
);

export const ScribeCheckpointInput = Type.Union([
  Type.Object(
    {
      operation: Type.Literal("read"),
      scribe: Scribe,
      prefix: Type.Optional(Key),
      keys: Type.Optional(Type.Array(Key, { minItems: 1, maxItems: 100 })),
      after: Type.Optional(Key),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      operation: Type.Literal("record"),
      scribe: Scribe,
      entries: Type.Array(Entry, { minItems: 1, maxItems: 100 }),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      operation: Type.Literal("remove"),
      scribe: Scribe,
      keys: Type.Array(Key, { minItems: 1, maxItems: 100 }),
    },
    { additionalProperties: false },
  ),
]);

export const ScribeCheckpointOutput = Type.Object({
  entries: Type.Optional(
    Type.Array(
      Type.Object({
        key: Type.String(),
        state: State,
        updatedAt: Type.String(),
        expiresAt: Type.Optional(Type.String()),
      }),
    ),
  ),
  /** Pass as `after` to read the next page. */
  next: Type.Optional(Type.String()),
  recorded: Type.Optional(Type.Integer()),
  removed: Type.Optional(Type.Integer()),
});

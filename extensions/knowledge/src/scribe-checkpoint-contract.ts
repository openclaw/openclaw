import { Type } from "typebox";

const Key = Type.String({ pattern: "^[^~]{1,200}$" });
const State = Type.Record(
  Type.String({ maxLength: 40 }),
  Type.Union([Type.String({ maxLength: 300 }), Type.Number(), Type.Boolean()]),
  { maxProperties: 12 },
);

export const ScribeCheckpointInput = Type.Object(
  {
    operation: Type.Union([Type.Literal("read"), Type.Literal("record"), Type.Literal("remove")]),
    scribe: Type.String({ maxLength: 40 }),
    timezone: Type.Optional(Type.String()),
    prefix: Type.Optional(Key),
    keys: Type.Optional(Type.Array(Key, { maxItems: 100 })),
    after: Type.Optional(Key),
    entries: Type.Optional(
      Type.Array(
        Type.Object(
          {
            key: Key,
            state: State,
            expiresAt: Type.Optional(Type.String({ pattern: "^\\d{4}-\\d{2}-\\d{2}$" })),
          },
          { additionalProperties: false },
        ),
        { maxItems: 100 },
      ),
    ),
  },
  { additionalProperties: false },
);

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
  next: Type.Optional(Type.String()),
  recorded: Type.Optional(Type.Integer()),
  removed: Type.Optional(Type.Integer()),
});

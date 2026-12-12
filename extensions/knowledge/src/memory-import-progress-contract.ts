import { Type, type Static } from "typebox";
import { Evidence } from "./model.js";
import { RememberInput } from "./remember-contract.js";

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
const diaryReview = Type.Object(
  {
    entries: Type.Array(
      Type.Object(
        {
          entry: Type.Integer({ minimum: 1 }),
          observations: Type.Array(
            Type.Object(
              {
                quote: Type.String({
                  minLength: 1,
                  maxLength: 500,
                  description:
                    "The exact words of one grounded assertion, saved as one claim. Preserve its subject, negation and uncertainty.",
                }),
                excerpt: Type.Optional(
                  Type.String({
                    minLength: 1,
                    ...Evidence.properties.quote,
                    description:
                      "Additional verbatim context that locates the quote in this entry.",
                  }),
                ),
              },
              { additionalProperties: false },
            ),
            { maxItems: 20 },
          ),
        },
        { additionalProperties: false },
      ),
      { minItems: 1 },
    ),
  },
  { additionalProperties: false },
);
export type DiaryReview = Static<typeof diaryReview>;
const emptyDiary = Type.Object(
  { noGroundedObservations: reviewed.properties.noDurableFacts },
  {
    additionalProperties: false,
    description:
      "An empty review completes the diary. Use operation complete and the checked file.",
  },
);
const file = Type.Object(
  { path: MemoryImportPath, sha256: Type.Optional(hash) },
  {
    additionalProperties: false,
    description:
      "Pass one checked source as file for every save or complete. Completion requires its checked SHA-256.",
  },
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
      operation: Type.Union([Type.Literal("save"), Type.Literal("complete")]),
      file,
      result: Type.Optional(Type.Union([learning, reviewed, diaryReview, emptyDiary])),
    },
    {
      additionalProperties: false,
      anyOf: [
        Type.Object({ operation: Type.Literal("complete"), file: Type.Object({ sha256: hash }) }),
        Type.Object({
          operation: Type.Literal("save"),
          result: Type.Union([
            Type.Object({ excerpt: Type.String() }),
            Type.Object({ entries: Type.Array(Type.Unknown()) }),
          ]),
        }),
      ],
    },
  ),
]);
export const MemoryImportProgressOutput = Type.Object({
  files: Type.Optional(Type.Array(file, { maxItems: MEMORY_IMPORT_CHECK_LIMIT })),
  completed: Type.Array(MemoryImportPath, { maxItems: MEMORY_IMPORT_CHECK_LIMIT }),
  nextAction: Type.Optional(Type.String()),
  saved: Type.Optional(Type.Integer({ minimum: 0 })),
  alreadyKnown: Type.Optional(Type.Integer({ minimum: 0 })),
  noDurableFacts: Type.Optional(reviewed.properties.noDurableFacts),
  noGroundedObservations: Type.Optional(reviewed.properties.noDurableFacts),
  unchanged: Type.Optional(Type.Literal(true)),
  nextCursor: Type.Optional(MemoryImportPath),
});

export { MemoryImportPath };

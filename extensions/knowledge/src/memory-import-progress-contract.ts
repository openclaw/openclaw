import { Type, type Static } from "typebox";
import { RememberInput, RememberItem } from "./remember-contract.js";

const MemoryImportPath = Type.String({
  pattern: "^(?:MEMORY\\.md|DREAMS\\.md|memory/[0-9]{4}-[0-9]{2}-[0-9]{2}\\.md)$",
});
const hash = Type.String({ pattern: "^[a-f0-9]{64}$" });
export const MEMORY_IMPORT_CHECK_LIMIT = 100;
const learning = Type.Pick(RememberInput, ["excerpt", "items"], { additionalProperties: false });
const reviewed = Type.Object(
  { noDurableFacts: Type.String({ minLength: 1, maxLength: 500 }) },
  { additionalProperties: false },
);
const diaryObservation = Type.Object(
  {
    ...Type.Pick(RememberItem, ["occurred_at", "due_at", "valid_from", "expires_at"]).properties,
    about: Type.String({ minLength: 1, maxLength: 200 }),
    observation: Type.String({ minLength: 1, maxLength: 500 }),
    excerpt: RememberInput.properties.excerpt,
  },
  {
    additionalProperties: false,
    description:
      "Copy the subject and the observation about it from the supporting diary passage, preserving uncertainty.",
  },
);
const diaryReviewed = Type.Object(
  { noGroundedObservations: reviewed.properties.noDurableFacts },
  { additionalProperties: false },
);
const file = Type.Object(
  { path: MemoryImportPath, sha256: Type.Optional(hash) },
  { additionalProperties: false },
);
const importOutcome = Type.Union([learning, diaryObservation, reviewed, diaryReviewed]);

export const MemoryImportProgressInput = Type.Union([
  Type.Object(
    {
      operation: Type.Literal("check"),
      files: Type.Optional(Type.Array(file, { maxItems: MEMORY_IMPORT_CHECK_LIMIT })),
      cursor: Type.Optional(Type.String()),
    },
    { additionalProperties: false },
  ),
  Type.Intersect([
    Type.Object(
      {
        operation: Type.Union([Type.Literal("save"), Type.Literal("complete")]),
        file,
        result: Type.Optional(importOutcome),
      },
      { additionalProperties: false },
    ),
    Type.Union([
      Type.Object({ operation: Type.Literal("complete"), file: Type.Object({ sha256: hash }) }),
      Type.Object({
        operation: Type.Literal("save"),
        result: Type.Object({ excerpt: Type.String() }),
      }),
    ]),
  ]),
]);
export function memoryImportResult(
  path: string,
  result: Static<typeof importOutcome>,
): Static<typeof learning> | Static<typeof reviewed> | Static<typeof diaryReviewed> {
  if (path === "DREAMS.md") {
    if ("observation" in result) {
      const { observation, excerpt, ...details } = result;
      if (![details.about, observation].every((quote) => quote.trim() && excerpt.includes(quote))) {
        throw new Error(
          "The subject or observation does not occur in the supporting passage. Quote both from the diary, or explain why there are no grounded observations.",
        );
      }
      return { excerpt, items: [{ ...details, text: observation, kind: "belief" }] };
    }
    if ("noGroundedObservations" in result && result.noGroundedObservations.trim()) {
      return { noGroundedObservations: result.noGroundedObservations.trim() };
    }
    throw new Error(
      "Give the subject, the quoted observation and their supporting excerpt, or explain in result.noGroundedObservations why the diary contains no grounded observations.",
    );
  }
  if ("items" in result) {
    return result;
  }
  if ("noDurableFacts" in result && result.noDurableFacts.trim()) {
    return { noDurableFacts: result.noDurableFacts.trim() };
  }
  throw new Error(
    "Give the items and their supporting excerpt, or explain in result.noDurableFacts why this Memory file contains no durable facts.",
  );
}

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

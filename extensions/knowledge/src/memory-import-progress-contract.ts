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
const diaryReview = Type.Object(
  {
    observations: Type.Array(
      Type.Object(
        {
          ...Type.Omit(RememberItem, ["text", "kind", "origin"]).properties,
          quote: Type.String({
            ...RememberItem.properties.text,
            description: "Exact words of a grounded diary observation, including its uncertainty.",
          }),
        },
        { additionalProperties: false },
      ),
      {
        maxItems: RememberInput.properties.items.maxItems,
        description:
          "Zero or more observations worth retaining from this passage. An empty list records no grounded observations.",
      },
    ),
    excerpt: Type.Optional(RememberInput.properties.excerpt),
  },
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
      result: Type.Optional(Type.Union([learning, reviewed, diaryReview])),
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
      result: Type.Union([learning, diaryReview]),
    },
    { additionalProperties: false },
  ),
]);
export function memoryImportResult(
  input: Exclude<Static<typeof MemoryImportProgressInput>, { operation: "check" }>,
):
  | Static<typeof learning>
  | Static<typeof reviewed>
  | { noGroundedObservations: string }
  | undefined {
  const result = input.result;
  if (!result) {
    return;
  }
  if (!("observations" in result)) {
    if (input.file.path === "DREAMS.md") {
      throw new Error(
        "Submit diary observations as verbatim quotes in result.observations. Complete with an empty list if there are no grounded observations.",
      );
    }
    if ("noDurableFacts" in result) {
      const reason = result.noDurableFacts.trim();
      if (!reason) {
        throw new Error("Explain the source review in result.noDurableFacts.");
      }
      return { noDurableFacts: reason };
    }
    return result;
  }
  if (input.file.path !== "DREAMS.md") {
    throw new Error("Use result.excerpt and result.items for this Memory file.");
  }
  const first = result.observations[0];
  if (!first) {
    if (input.operation !== "complete") {
      throw new Error("Complete the diary to record no grounded observations.");
    }
    return { noGroundedObservations: "No grounded observations." };
  }
  const excerpt = result.excerpt ?? first.quote;
  const items = result.observations.map(({ quote, ...details }) => {
    if (!quote.trim() || !excerpt.includes(quote)) {
      throw new Error(
        "A quoted observation does not occur in the supporting passage. Give a verbatim excerpt containing each quote in this batch.",
      );
    }
    return { ...details, kind: "belief" as const, text: quote };
  });
  return { excerpt, items };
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

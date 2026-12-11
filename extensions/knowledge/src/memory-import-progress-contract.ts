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
    ...Type.Omit(RememberItem, ["text", "kind", "origin", "about"]).properties,
    about: Type.String({
      minLength: 1,
      maxLength: 200,
      description:
        "The specific person, activity or thing this entry makes an observation about. Copy the name or phrase from the supporting passage.",
    }),
    observation: Type.String({
      ...RememberItem.properties.text,
      description: "Verbatim words of one observation in this diary, including its uncertainty.",
    }),
    excerpt: RememberInput.properties.excerpt,
  },
  { additionalProperties: false },
);
const diaryReviewed = Type.Object(
  {
    noGroundedObservations: Type.String({
      ...reviewed.properties.noDurableFacts,
      description: "Why the entry has no substantive observation to retain.",
    }),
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
      result: Type.Optional(Type.Union([learning, reviewed, diaryObservation, diaryReviewed])),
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
      result: Type.Union([learning, diaryObservation]),
    },
    { additionalProperties: false },
  ),
]);
export function memoryImportResult(
  path: string,
  result: NonNullable<
    Exclude<Static<typeof MemoryImportProgressInput>, { operation: "check" }>["result"]
  >,
): Static<typeof learning> | Static<typeof reviewed> | Static<typeof diaryReviewed> {
  if (path === "DREAMS.md") {
    if ("observation" in result) {
      const { observation, excerpt, ...details } = result;
      if (!observation.trim() || !excerpt.includes(observation)) {
        throw new Error(
          "The observation does not occur in the supporting passage. Quote the diary's exact words.",
        );
      }
      if (!details.about.trim() || !excerpt.includes(details.about)) {
        throw new Error(
          "The subject must occur in the supporting passage. If the entry makes no observation about a specific subject, complete with result.noGroundedObservations.",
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

import { Type, type Static } from "typebox";
import { RememberInput, RememberItem } from "./remember-contract.js";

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
const file = Type.Object(
  { path: MemoryImportPath, sha256: Type.Optional(hash) },
  { additionalProperties: false },
);
const noteOutcome = Type.Union([learning, reviewed]);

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
      result: Type.Optional(noteOutcome),
    },
    {
      additionalProperties: false,
      anyOf: [
        Type.Object({ operation: Type.Literal("complete"), file: Type.Object({ sha256: hash }) }),
        Type.Object({
          operation: Type.Literal("save"),
          result: Type.Object({ excerpt: Type.String() }),
        }),
      ],
    },
  ),
  Type.Object(
    {
      operation: Type.Literal("record_observation"),
      sha256: Type.Optional(hash),
      about: Type.String({
        minLength: 1,
        maxLength: 200,
        description: "Short, exact subject phrase from the diary.",
      }),
      observation: Type.String({
        minLength: 1,
        maxLength: 500,
        description:
          "Quote what the diary says about the subject, including an absence or uncertainty.",
      }),
      excerpt: Type.Optional(RememberInput.properties.excerpt),
      ...Type.Pick(RememberItem, ["occurred_at", "due_at", "valid_from", "expires_at"]).properties,
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      operation: Type.Literal("no_grounded_observations"),
      sha256: hash,
      reason: reviewed.properties.noDurableFacts,
    },
    { additionalProperties: false },
  ),
]);

export function memoryImportWrite(
  input: Exclude<Static<typeof MemoryImportProgressInput>, { operation: "check" }>,
) {
  const sourceFile = "file" in input ? input.file : { path: "DREAMS.md", sha256: input.sha256 };
  const checkpointHash = input.operation === "save" ? undefined : sourceFile.sha256;
  let result: Static<typeof noteOutcome> | { noGroundedObservations: string } | undefined;
  if (input.operation === "record_observation") {
    const {
      operation: _operation,
      sha256: _hash,
      about,
      observation,
      excerpt = observation,
      ...dates
    } = input;
    if (!observation.trim() || !excerpt.includes(observation)) {
      throw new Error(
        "The observation does not occur in the supporting passage. Copy the observation exactly from DREAMS.md.",
      );
    }
    result = { excerpt, items: [{ ...dates, about, text: observation, kind: "belief" }] };
  } else if (input.operation === "no_grounded_observations") {
    const reason = input.reason.trim();
    if (!reason) {
      throw new Error("Give a reason for the empty diary review.");
    }
    result = { noGroundedObservations: reason };
  } else {
    if (input.operation === "complete" && !checkpointHash) {
      throw new Error("Complete the file with the SHA-256 returned by the import check.");
    }
    result = input.result;
    if (sourceFile.path === "DREAMS.md" && result) {
      throw new Error(
        "Use record_observation for a diary observation or no_grounded_observations for an empty diary review.",
      );
    }
    if (result && "noDurableFacts" in result) {
      const reason = result.noDurableFacts.trim();
      if (!reason) {
        throw new Error("Explain why this Memory file contains no durable facts.");
      }
      result = { noDurableFacts: reason };
    }
  }
  return { file: sourceFile, checkpointHash, result };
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

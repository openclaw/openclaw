import { Type, type Static } from "typebox";
import { REMEMBER_EXCERPT_MAX_BYTES, RememberInput, RememberItem } from "./remember-contract.js";

export type DiaryPosition = {
  anchor: string;
  start: number;
  end: number;
  sha256: string;
  unique: "diary" | "entry" | false;
};

export function diaryMarker(line: string, anchor = ""): string | undefined {
  const text = line.trimEnd();
  if (text === "---" || /^<!-- openclaw:dreaming:diary:(?:start|end) -->$/.test(text)) {
    return "";
  }
  if (
    (!anchor.startsWith("*") && /^#{1,6}[ \t]+\S/.test(text)) ||
    /^\*(?:[A-Z][a-z]+ \d{1,2}, \d{4}|\d{4}-\d{2}-\d{2})(?:,? [^*]+)?\*$/.test(text)
  ) {
    return text;
  }
  return undefined;
}

export class DiaryLines {
  private tail = Buffer.alloc(0);
  private start = 0;
  private normalizedStart = 0;
  private number = 1;
  private anchor = "";
  private entry = 0;
  private afterDivider = false;
  private previousByte?: number;

  *read(chunk?: Uint8Array) {
    const bytes =
      chunk && !this.tail.length
        ? Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
        : chunk
          ? Buffer.concat([this.tail, chunk])
          : this.tail;
    let from = 0;
    while (from < bytes.length) {
      const newline = bytes.indexOf(10, from);
      if (chunk && newline < 0 && bytes.length - from <= REMEMBER_EXCERPT_MAX_BYTES) {
        break;
      }
      const end = newline < 0 ? bytes.length : newline + 1;
      const part = bytes.subarray(from, end);
      const line =
        (this.start === 0 || this.previousByte === 10) && part.length <= REMEMBER_EXCERPT_MAX_BYTES
          ? part.toString("utf8")
          : undefined;
      const marker =
        line === undefined
          ? undefined
          : diaryMarker(this.start === 0 ? line.replace(/^\uFEFF/u, "") : line, this.anchor);
      const prose = marker === undefined && (line === undefined || Boolean(line.trim()));
      if (marker !== undefined) {
        if (!(this.afterDivider && marker)) {
          this.entry++;
        }
        this.anchor = marker;
        this.afterDivider = marker === "";
      } else if (prose) {
        this.afterDivider = false;
      }
      yield {
        bytes: part,
        prose,
        start: this.start,
        normalizedStart: this.normalizedStart,
        number: this.number,
        entry: this.entry,
        anchor: this.anchor,
      };
      const crlf = newline >= 0 && (part.length === 1 ? this.previousByte : part.at(-2)) === 13;
      this.start += part.length;
      this.normalizedStart += part.length - Number(crlf);
      if (newline >= 0) {
        this.number++;
      }
      this.previousByte = part.at(-1);
      from = end;
    }
    this.tail = Buffer.from(bytes.subarray(from));
  }
}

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
        description: "Exact subject phrase from the entry text.",
      }),
      observation: Type.String({
        minLength: 1,
        maxLength: 500,
        description:
          "Quote the observed result or experience-based impression about the subject. Preserve negation and uncertainty.",
      }),
      excerpt: Type.Optional(RememberInput.properties.excerpt),
      occurred_at: RememberItem.properties.occurred_at,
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
    const { about, observation, excerpt = observation, occurred_at } = input;
    result = {
      excerpt,
      items: [{ ...(occurred_at && { occurred_at }), about, text: observation, kind: "belief" }],
    };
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

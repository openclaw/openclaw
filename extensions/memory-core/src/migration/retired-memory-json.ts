import { Type, type TProperties } from "typebox";
import { Value } from "typebox/value";

const object = (fields: TProperties) => Type.Object(fields, { additionalProperties: false });
const count = Type.Integer({ minimum: 0 });
const text = Type.String();
const day = Type.String({ pattern: "^\\d{4}-\\d{2}-\\d{2}$" });
const timestamp = Type.String({
  pattern: "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d+)?(?:Z|[+-]\\d{2}:\\d{2})$",
});
const file = { mtimeMs: Type.Number({ minimum: 0 }), size: count };
const version = Type.Literal(1);
const updatedAt = Type.Optional(timestamp);
const daily = object({
  version,
  files: Type.Record(text, object({ ...file, lastDreamingDayIngested: Type.Optional(day) })),
});
const session = object({
  version: Type.Union([version, Type.Literal(2), Type.Literal(3)]),
  files: Type.Record(
    text,
    object({
      ...file,
      contentHash: text,
      lineCount: count,
      lastContentLine: count,
      entryIdsHash: Type.Optional(text),
      excludedReason: Type.Optional(text),
    }),
  ),
  seenMessages: Type.Optional(Type.Record(text, Type.Array(text))),
});
const phase = object({
  version,
  updatedAt,
  entries: Type.Record(
    text,
    object({
      key: text,
      lightHits: count,
      remHits: count,
      lastLightAt: Type.Optional(timestamp),
      lastRemAt: Type.Optional(timestamp),
      lastRemConsideredAt: Type.Optional(timestamp),
    }),
  ),
});
const recall = object({
  version,
  updatedAt,
  entries: Type.Record(
    text,
    object({
      key: text,
      path: text,
      startLine: count,
      endLine: count,
      source: Type.Literal("memory"),
      snippet: text,
      recallCount: count,
      dailyCount: count,
      groundedCount: count,
      totalScore: Type.Number(),
      maxScore: Type.Number(),
      firstRecalledAt: timestamp,
      lastRecalledAt: timestamp,
      queryHashes: Type.Array(text),
      userQueryHashes: Type.Optional(Type.Array(text)),
      recallDays: Type.Array(day),
      conceptTags: Type.Array(text),
      claimHash: Type.Optional(text),
      projectKey: Type.Optional(text),
      promotedAt: Type.Optional(timestamp),
      provenance: Type.Optional(
        object({
          originClass: Type.Union([
            Type.Literal("owner"),
            Type.Literal("agent"),
            Type.Literal("untrusted"),
            Type.Literal("system"),
          ]),
          sessionKind: Type.Union([
            Type.Literal("interactive"),
            Type.Literal("cron"),
            Type.Literal("heartbeat"),
            Type.Literal("subagent"),
            Type.Literal("unknown"),
          ]),
          observedAt: count,
          supersedesKey: Type.Optional(text),
        }),
      ),
    }),
  ),
});
const schemas = new Map([
  ["daily-ingestion", daily],
  ["session-ingestion", session],
  ["phase-signals", phase],
  ["short-term-recall", recall],
]);
export function recognizedJson(name: string, value: unknown) {
  const schema = schemas.get(name);
  return schema !== undefined && Value.Check(schema, value);
}

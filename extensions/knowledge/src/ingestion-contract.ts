import { Type, type Static, type TSchema } from "typebox";
import { ExpectedHash } from "./hash-fence.js";
import { id, text, isObject, schemaErrors } from "./model.js";
import {
  SavePage,
  ClaimInput,
  RelationshipInput,
  Receipt,
  requestId,
} from "./mutation-contract.js";
const hash = Type.String({ pattern: "^[a-f0-9]{64}$" });
export const SourceIdentity = Type.Object(
  {
    provider: Type.String({ minLength: 1, maxLength: 80 }),
    key: Type.String({ minLength: 1, maxLength: 300 }),
    sha256: hash,
  },
  { additionalProperties: false },
);
export type SourceIdentity = Static<typeof SourceIdentity>;
export const SourceCheckInput = SourceIdentity;
export const SourceCheckOutput = Type.Object(
  {
    state: Type.Union([
      Type.Literal("missing"),
      Type.Literal("unchanged"),
      Type.Literal("changed"),
    ]),
    receipt: Type.Union([Receipt, Type.Null()]),
    message: text(1000),
  },
  { additionalProperties: false },
);
// IDs accept @key. Prose/evidence untouched. Static type stays string.
const ref = Type.String({ pattern: "^(?:[a-zA-Z0-9][a-zA-Z0-9_-]{7,95}|@[a-z][a-z0-9_-]{0,39})$" });
function localRefs<T extends TSchema>(schema: T) {
  const visit = (value: TSchema): TSchema => {
    // SAFETY: TSchema is an empty interface; visited values are TypeBox JSON Schemas with these keywords.
    const shape = value as {
      pattern?: string;
      type?: string;
      items?: TSchema;
      properties?: Record<string, TSchema>;
    };
    if (shape.pattern === "^[a-zA-Z0-9][a-zA-Z0-9_-]{7,95}$") {
      const { pattern: _pattern, type: _type, ...rest } = shape;
      return { ...rest, ...ref };
    }
    if (shape.type === "array") {
      // SAFETY: TypeBox array schemas always carry an items schema.
      return { ...value, items: visit(shape.items as TSchema) };
    }
    if (shape.type === "object" && shape.properties) {
      return {
        ...value,
        properties: Object.fromEntries(
          Object.entries(shape.properties).map(([key, child]) => [key, visit(child)]),
        ),
      };
    }
    return value;
  };
  return Type.Unsafe<Static<T>>(visit(schema));
}
const payload = <T extends typeof SavePage | typeof ClaimInput | typeof RelationshipInput>(
  schema: T,
) =>
  localRefs(
    Type.Omit(schema, ["requestId", "expectedVaultId", "expectedOntologyFingerprint", "source"], {
      additionalProperties: false,
    }),
  );
const itemKey = Type.String({ pattern: "^[a-z][a-z0-9_-]{0,39}$" });
const payloads = {
  page: payload(SavePage),
  claim: payload(ClaimInput),
  relationship: payload(RelationshipInput),
};
const batchFields = {
  requestId,
  expectedVaultId: requestId,
  expectedOntologyFingerprint: hash,
  source: Type.Optional(SourceIdentity),
  expectedPreviousRequestId: Type.Optional(requestId),
};
export const BatchInput = Type.Object(
  {
    ...batchFields,
    items: Type.Array(
      Type.Union([
        Type.Object(
          { key: itemKey, kind: Type.Literal("page"), input: payloads.page },
          { additionalProperties: false },
        ),
        Type.Object(
          { key: itemKey, kind: Type.Literal("claim"), input: payloads.claim },
          { additionalProperties: false },
        ),
        Type.Object(
          { key: itemKey, kind: Type.Literal("relationship"), input: payloads.relationship },
          { additionalProperties: false },
        ),
      ]),
      { minItems: 1, maxItems: 25 },
    ),
  },
  { additionalProperties: false },
);
/** The tool schema names each item's input shape instead of repeating all three write inputs; batch() validates BatchInput. */
export const BatchToolInput = Type.Object(
  {
    ...batchFields,
    items: Type.Array(
      Type.Object(
        {
          key: itemKey,
          kind: Type.Union([
            Type.Literal("page"),
            Type.Literal("claim"),
            Type.Literal("relationship"),
          ]),
          input: Type.Object(
            {},
            {
              additionalProperties: true,
              description:
                "The knowledge_save_page, knowledge_create_claim or knowledge_create_relationship input for this kind, without requestId, expectedVaultId, expectedOntologyFingerprint or source. Typed ID fields also accept @key.",
            },
          ),
        },
        { additionalProperties: false },
      ),
      { minItems: 1, maxItems: 25 },
    ),
  },
  { additionalProperties: false },
);
/** Validation failures for a batch, checking each item's input against its own kind. */
export function batchInputErrors(input: unknown): string[] {
  const items = isObject(input) && Array.isArray(input.items) ? input.items : [];
  return [
    ...schemaErrors(BatchToolInput, input),
    ...items.flatMap((item: unknown, index) =>
      isObject(item) &&
      (item.kind === "page" || item.kind === "claim" || item.kind === "relationship")
        ? schemaErrors(payloads[item.kind], item.input, `/items/${index}/input`)
        : [],
    ),
  ];
}
export type BatchInput = Static<typeof BatchInput>;
export const VerifyInput = Type.Object(
  {
    records: Type.Array(
      Type.Object(
        {
          id,
          expectedRevision: Type.Optional(Type.Integer({ minimum: 1 })),
          expectedHash: Type.Optional(ExpectedHash),
          owner: Type.Optional(Type.Union([id, Type.Null()])),
          due_at: Type.Optional(Type.Union([text(40), Type.Null()])),
          occurred_at: Type.Optional(Type.Union([text(40), Type.Null()])),
          expectedLinks: Type.Optional(
            Type.Array(
              Type.Object(
                {
                  id,
                  href: Type.Optional(text(200000)),
                },
                { additionalProperties: false },
              ),
              {
                maxItems: 100,
                description:
                  "Required authored links to stable IDs. Optional href matches the resolver's exact href (wikilinks use #wiki= plus the encoded target). Derived backlinks do not count.",
              },
            ),
          ),
          expectedEntities: Type.Optional(
            Type.Array(id, {
              maxItems: 100,
              description: "Required entity IDs; extra associations are allowed.",
            }),
          ),
          expectedDependencies: Type.Optional(
            Type.Array(id, {
              maxItems: 100,
              description: "Required dependency IDs; extra associations are allowed.",
            }),
          ),
          source_page: Type.Optional(Type.Union([id, Type.Null()])),
          from: Type.Optional(Type.Union([id, Type.Null()])),
          to: Type.Optional(Type.Union([id, Type.Null()])),
          label: Type.Optional(Type.Union([text(64), Type.Null()])),
        },
        { additionalProperties: false },
      ),
      { minItems: 1, maxItems: 100 },
    ),
    offset: Type.Optional(Type.Integer({ minimum: 0 })),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
    snapshot: Type.Optional(hash),
  },
  { additionalProperties: false },
);
export type VerifyInput = Static<typeof VerifyInput>;
export const VerifyOutput = Type.Object(
  {
    checked: Type.Integer(),
    passed: Type.Integer(),
    failed: Type.Integer(),
    problems: Type.Array(
      Type.Object({ id, code: text(80), message: text(300) }, { additionalProperties: false }),
      { maxItems: 50 },
    ),
    totalProblems: Type.Integer(),
    nextOffset: Type.Union([Type.Integer(), Type.Null()]),
    snapshot: hash,
    checkedAt: text(40),
    index: Type.Union([Type.Literal("ready"), Type.Literal("unavailable")]),
    message: text(500),
  },
  { additionalProperties: false },
);
export type VerifyOutput = Static<typeof VerifyOutput>;

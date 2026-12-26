import { Type, type Static } from "typebox";
import { Check } from "typebox/value";
import { occurrencePeriod } from "./claim-occurrence.js";
import { ExpectedHash } from "./hash-fence.js";
import { BODY_INPUT_MAX_CHARS } from "./limits.js";
import {
  text,
  name,
  Evidence,
  Envelope,
  id,
  strings,
  RecordAnnotations,
  CreateAnnotations,
  Recall,
  isObject,
  schemaErrors,
} from "./model.js";
import { PageBudget } from "./page-budget.js";
import { SourceCitation } from "./source-descriptors.js";
export const requestId = Type.String({
  pattern: "^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$",
});
const mutationRequestIdDescription =
  "Fresh lowercase UUID for this write, not a record ID or a previous write’s receipt ID. Reuse only for an identical retry.";
const requiredMutationRequestId = Type.String({
  ...requestId,
  description: mutationRequestIdDescription,
});
export const SavePage = Type.Object(
  {
    ...CreateAnnotations.properties,
    requestId: Type.Optional(
      Type.String({
        ...requiredMutationRequestId,
        description: `${mutationRequestIdDescription} Omit only during a host pre-compaction memory flush; Knowledge derives a stable request ID from the flush and normalized title.`,
      }),
    ),
    title: Type.String({ minLength: 1, maxLength: 200 }),
    body: Type.String({
      maxLength: BODY_INPUT_MAX_CHARS,
      description:
        "One bounded write, not durable capacity. Use knowledge_edit_body for small changes or incremental growth of large pages.",
    }),
    type: Type.Optional(name),
    fields: Type.Optional(
      Type.Record(Type.String(), Type.Unknown(), {
        description:
          "Only domain fields declared by knowledge_ontology view=definitions for this type. Replaces the entire fields object; omit to preserve.",
      }),
    ),
    id: Type.Optional(Type.String({ pattern: "^[a-zA-Z0-9][a-zA-Z0-9_-]{7,95}$" })),
    expectedVaultId: Type.Optional(requestId),
    expectedRevision: Type.Optional(Type.Integer({ minimum: 1 })),
    expectedHash: Type.Optional(ExpectedHash),
    expectedOntologyFingerprint: Type.Optional(Type.String({ pattern: "^[a-f0-9]{64}$" })),
    aliases: Type.Optional(strings),
    tags: Type.Optional(strings),
    dependencies: Envelope.properties.dependencies,
    attachments: Type.Optional(Type.Array(Evidence)),
    source: Type.Optional(
      Type.Object(
        {
          text: Type.String({ minLength: 1 }),
          attribution: Type.String({ minLength: 1, maxLength: 1000 }),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);
type SavePageInput = Static<typeof SavePage>;
export type SavePage = Omit<SavePageInput, "requestId"> & { requestId: string };
const common = {
  ...CreateAnnotations.properties,
  requestId: requiredMutationRequestId,
  expectedVaultId: Type.Optional(requestId),
  expectedOntologyFingerprint: Type.String({ pattern: "^[a-f0-9]{64}$" }),
  title: Type.String({ minLength: 1, maxLength: 200 }),
  body: Type.String({
    maxLength: BODY_INPUT_MAX_CHARS,
    description:
      "One bounded write, not durable capacity. Use knowledge_edit_body for small changes or incremental growth of large pages.",
  }),
  attribution: Type.String({ minLength: 1, maxLength: 1000 }),
  evidence: Type.Array(Evidence, { minItems: 1 }),
  dependencies: Envelope.properties.dependencies,
  valid_from: Envelope.properties.valid_from,
  valid_until: Envelope.properties.valid_until,
  expires_at: Envelope.properties.expires_at,
};
const CreateClaim = Type.Object(
  {
    ...common,
    ...Type.Required(Type.Pick(Envelope, ["claim_kind", "assertion_origin"])).properties,
    entities: Envelope.properties.entities,
    subject_hint: Envelope.properties.subject_hint,
    occurred_at: Type.Optional(
      Type.Union([Envelope.properties.occurred_at, occurrencePeriod], {
        description: "Preserve event precision (YYYY, YYYY-MM, calendar day or offset timestamp).",
      }),
    ),
    owner: Envelope.properties.owner,
    due_at: Envelope.properties.due_at,
  },
  { additionalProperties: false },
);
export const ClaimInput = CreateClaim;
export type ClaimInput = Static<typeof ClaimInput>;
export const RelationshipInput = Type.Object(
  {
    ...common,
    from: id,
    to: id,
    label: name,
    fields: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  },
  { additionalProperties: false },
);
export type RelationshipInput = Static<typeof RelationshipInput>;
const target = {
  requestId,
  id,
  expectedRevision: Type.Integer({ minimum: 1 }),
  expectedHash: ExpectedHash,
  expectedVaultId: Type.Optional(requestId),
  reason: Type.String({ minLength: 1, maxLength: 2000 }),
};
export const AnnotateInput = Type.Object(
  {
    ...target,
    annotations: Type.Optional(RecordAnnotations),
    entities: Type.Optional(
      Type.Array(id, {
        maxItems: 100,
        uniqueItems: true,
        description:
          "Claims only. Replaces the claim's linked entity pages (active pages in this scope); [] unlinks. Assertion text, evidence and lifecycle are unchanged.",
      }),
    ),
    addEvidence: Type.Optional(Type.Array(Evidence, { minItems: 1, maxItems: 100 })),
    aliases: Type.Optional(
      Type.Object(
        {
          add: Type.Optional(Type.Array(text(), { minItems: 1, maxItems: 100 })),
          remove: Type.Optional(Type.Array(text(), { minItems: 1, maxItems: 100 })),
        },
        {
          additionalProperties: false,
          description:
            "Active pages only. Adds or removes names and identity keys (email:<address>, slack:<user id>) while keeping the other aliases, title and body. Matching ignores case.",
        },
      ),
    ),
  },
  { additionalProperties: false },
);
export type AnnotateInput = Static<typeof AnnotateInput>;
export const WithdrawInput = Type.Object(target, { additionalProperties: false });
export type WithdrawInput = Static<typeof WithdrawInput>;
const pageFence = (description: string) =>
  Type.Object(
    {
      id,
      expectedRevision: Type.Integer({ minimum: 1 }),
      expectedHash: ExpectedHash,
    },
    { additionalProperties: false, description },
  );
const mergeCommon = {
  requestId,
  expectedVaultId: Type.Optional(requestId),
  reason: Type.String({ minLength: 1, maxLength: 2000 }),
};
export const MergeInput = Type.Object(
  {
    ...mergeCommon,
    survivor: pageFence(
      "The page that remains. Its ID, current revision and hash from knowledge_record.",
    ),
    absorbed: pageFence(
      "The duplicate page. It becomes merged and its ID resolves to the survivor.",
    ),
    title: Type.Optional(
      Type.String({
        minLength: 1,
        maxLength: 200,
        description: "Rename the survivor; its old title becomes an alias.",
      }),
    ),
    body: Type.Optional(
      Type.String({
        maxLength: BODY_INPUT_MAX_CHARS,
        description:
          "Replacement survivor body. Omit to keep it; the absorbed body stays readable by exact ID.",
      }),
    ),
    evidence: Type.Optional(
      Type.Array(Evidence, {
        minItems: 1,
        maxItems: 20,
        description: "Retained identity evidence (knowledge_attach), added to the survivor.",
      }),
    ),
  },
  { additionalProperties: false },
);
export type MergeInput = Static<typeof MergeInput>;
export const UnmergeInput = Type.Object(
  {
    ...mergeCommon,
    merged: pageFence("The merged page to restore, with its current revision and hash."),
    survivor: pageFence("The page it was merged into, with its current revision and hash."),
  },
  { additionalProperties: false },
);
export type UnmergeInput = Static<typeof UnmergeInput>;
export const ExtractSectionInput = Type.Object(
  {
    requestId,
    expectedVaultId: requestId,
    expectedOntologyFingerprint: Type.String({ pattern: "^[a-f0-9]{64}$" }),
    source: pageFence("The page that keeps a summary line; current revision and hash."),
    sectionStart: Type.Integer({
      minimum: 0,
      description:
        "UTF-16 offset of the section's heading line in the source body, from a page-budget rejection or a fresh full read. The section runs to the next heading of the same or a higher level.",
    }),
    destination: Type.Union([
      pageFence(
        "An existing page connected to the source by a body link or typed relationship. The section is appended to its body.",
      ),
      Type.Object(
        {
          title: Type.String({ minLength: 1, maxLength: 200 }),
          type: name,
          aliases: Type.Optional(strings),
        },
        { additionalProperties: false, description: "Create a new page holding the section." },
      ),
    ]),
    summary: Type.String({
      minLength: 1,
      maxLength: 500,
      pattern: "^(?=.*\\S)[^\\r\\n]+$",
      description:
        "One line that replaces the section body on the source page, followed by a link to the destination.",
    }),
    reason: Type.String({ minLength: 1, maxLength: 2000 }),
    evidence: Type.Optional(
      Type.Array(Evidence, {
        minItems: 1,
        maxItems: 100,
        description:
          "Extra retained citations for the destination. Source-page evidence whose quote, path or filename appears in the section is carried automatically.",
      }),
    ),
  },
  { additionalProperties: false },
);
export type ExtractSectionInput = Static<typeof ExtractSectionInput>;
export const SupersedeInput = Type.Object(
  {
    ...mergeCommon,
    requestId: requiredMutationRequestId,
    by: pageFence(
      "The existing active claim that replaces them (usually the outcome), with its current revision and hash. It is not rewritten.",
    ),
    superseded: Type.Array(
      pageFence("An earlier active claim it replaces, with its current revision and hash."),
      { minItems: 1, maxItems: 25 },
    ),
    undo: Type.Optional(
      Type.Boolean({
        description:
          "Restore the listed claims, superseded by `by` through this tool, to active. Their fences come from the supersede receipt's items or knowledge_record.",
      }),
    ),
  },
  { additionalProperties: false },
);
export type SupersedeInput = Static<typeof SupersedeInput>;
const MergeReport = Type.Object(
  {
    survivorId: id,
    absorbedId: id,
    aliases: Type.Array(text(200), {
      maxItems: 100,
      description: "Aliases the survivor gained (merge) or lost (unmerge).",
    }),
    fieldConflicts: Type.Array(text(200), {
      maxItems: 100,
      description: "Fields both pages set differently; the survivor's values were kept.",
    }),
    redirectedRecords: Type.Integer({
      minimum: 0,
      description:
        "Current records that named the absorbed page and now resolve to the survivor (merge), or back to the restored page (unmerge).",
    }),
  },
  { additionalProperties: false },
);
const recallTarget = {
  requestId,
  id,
  expectedRevision: Type.Integer({ minimum: 1 }),
  expectedHash: ExpectedHash,
};
const RecallSet = Type.Object(
  {
    summary: Recall.properties.summary,
    triggers: Recall.properties.triggers,
    importance: Recall.properties.importance,
    projects: Recall.properties.projects,
  },
  { additionalProperties: false },
);
export const RecallInput = Type.Union([
  Type.Object({ ...recallTarget, set: RecallSet }, { additionalProperties: false }),
  Type.Object({ ...recallTarget, clear: Type.Literal(true) }, { additionalProperties: false }),
]);
export type RecallInput = Static<typeof RecallInput>;
const replacementFences = ["requestId", "expectedVaultId", "expectedOntologyFingerprint"] as const;
const replacements = {
  claim: Type.Object(
    {
      kind: Type.Literal("claim"),
      ...Type.Omit(ClaimInput, replacementFences).properties,
      clear: Type.Optional(Type.Array(name)),
      title: Type.Optional(common.title),
      claim_kind: Envelope.properties.claim_kind,
      assertion_origin: Envelope.properties.assertion_origin,
      attribution: Type.Optional(common.attribution),
      evidence: Type.Array(Type.Union([SourceCitation, Evidence]), { minItems: 1 }),
    },
    { additionalProperties: false },
  ),
  relationship: Type.Object(
    {
      kind: Type.Literal("relationship"),
      ...Type.Omit(RelationshipInput, replacementFences).properties,
    },
    { additionalProperties: false },
  ),
};
const ClaimDateChange = Type.Object(
  {
    kind: Type.Literal("claim"),
    ...Type.Required(Type.Pick(ClaimInput, ["occurred_at"])).properties,
    evidence: Type.Optional(common.evidence),
  },
  { additionalProperties: false },
);
export const ClaimUserExcerpt = Type.String({ minLength: 1, maxLength: 500, pattern: "\\S" });
const ClaimUserStatement = Type.Object(
  {
    kind: Type.Literal("claim"),
    userExcerpt: ClaimUserExcerpt,
  },
  { additionalProperties: false },
);
type ClaimWriteFences = Pick<
  ClaimInput,
  "requestId" | "expectedOntologyFingerprint" | "expectedVaultId"
>;
export type ClaimCorrectionWrite = Extract<CorrectInput["replacement"], { kind: "claim" }> &
  ClaimWriteFences;
const correctFields = {
  ...target,
  expectedOntologyFingerprint: common.expectedOntologyFingerprint,
};
export const CorrectInput = Type.Object(
  {
    ...correctFields,
    replacement: Type.Union([
      replacements.claim,
      replacements.relationship,
      ClaimDateChange,
      ClaimUserStatement,
    ]),
  },
  { additionalProperties: false },
);
export const CorrectToolInput = Type.Object(
  {
    ...correctFields,
    requestId: requiredMutationRequestId,
    replacement: Type.Object(
      {
        kind: Type.Union([Type.Literal("claim"), Type.Literal("relationship")]),
        due_at: ClaimInput.properties.due_at,
        userExcerpt: Type.Optional(ClaimUserStatement.properties.userExcerpt),
      },
      {
        additionalProperties: true,
        description:
          'With a source ID use {kind:"claim",body,evidence:[{source,start_line,end_line}]}. Otherwise use full citations. Include due_at for deadlines. Use {kind:"claim",userExcerpt} for the current user’s exact words or {kind:"claim",occurred_at} for event dates alone. Relationships use create fields without fences.',
      },
    ),
  },
  { additionalProperties: false },
);
export type CorrectToolInput = Static<typeof CorrectToolInput>;
export const CorrectionRef = Type.String({ minLength: 1, maxLength: 232 });
export const CorrectAgentInput = Type.Object(
  {
    ...Type.Partial(CorrectToolInput).properties,
    reason: target.reason,
    replacement: CorrectToolInput.properties.replacement,
    requestId: Type.Optional(
      Type.String({
        ...requestId,
        description: "Generated if omitted. Reuse the receipt UUID for an identical retry.",
      }),
    ),
    correctionRef: Type.Optional(
      Type.String({
        ...CorrectionRef,
        description: "Copy the entire correctionRef from one active knowledge_grep hit.",
      }),
    ),
  },
  { additionalProperties: false },
);

export function correctionRequest(
  input: Static<typeof CorrectAgentInput> & { requestId: string },
): CorrectToolInput {
  if (input.correctionRef === undefined && Check(CorrectToolInput, input)) {
    return input;
  }
  const { correctionRef, requestId: request, reason, replacement, ...fields } = input;
  if (
    !correctionRef ||
    Object.keys(fields).length ||
    !Check(CorrectToolInput.properties.replacement, replacement)
  ) {
    throw new Error(invalidCorrectionRef);
  }
  return { ...correctionTarget(correctionRef, request, reason), replacement };
}

const invalidCorrectionRef =
  "Copy one active hit’s correctionRef unchanged, without id or expected fields, or supply the explicit fields from one verified record.";
const CorrectionTarget = Type.Omit(CorrectToolInput, ["replacement"]);

export function missingClaimFields(
  before: Partial<Envelope>,
  after: Partial<Envelope>,
  quoted = false,
) {
  const missing = new Set<string>();
  for (const [key, value] of Object.entries(before)) {
    if (
      key !== "occurred_at" &&
      Object.hasOwn(Envelope.properties, key) &&
      Object.hasOwn(ClaimInput.properties, key) &&
      !Object.hasOwn(after, key) &&
      (!Array.isArray(value) || value.length > 0)
    ) {
      missing.add(key);
    }
  }
  if (quoted) {
    for (const key of ["source_page", "source_event", "attribution_confidence", "continuity"]) {
      missing.delete(key);
    }
  }
  return missing;
}

export function correctionTarget(ref: string, request: string, reason: string) {
  const [recordId, revision, expectedHash, expectedVaultId, expectedOntologyFingerprint, extra] =
    ref.split(":");
  const expectedRevision = Number(revision);
  const value = {
    requestId: request,
    reason,
    id: recordId,
    expectedRevision,
    expectedHash,
    expectedVaultId,
    expectedOntologyFingerprint,
  };
  if (
    extra !== undefined ||
    !Number.isSafeInteger(expectedRevision) ||
    String(expectedRevision) !== revision ||
    !Check(CorrectionTarget, value)
  ) {
    throw new Error(invalidCorrectionRef);
  }
  return value;
}

export function correctInputErrors(input: unknown): string[] {
  const replacement = isObject(input) ? input.replacement : undefined;
  const kind = isObject(replacement) ? replacement.kind : undefined;
  return [
    ...schemaErrors(CorrectToolInput, input),
    ...(kind === "claim" || kind === "relationship"
      ? schemaErrors(
          kind === "claim" && isObject(replacement) && "userExcerpt" in replacement
            ? ClaimUserStatement
            : kind === "claim" &&
                isObject(replacement) &&
                "occurred_at" in replacement &&
                !("body" in replacement) &&
                !("title" in replacement)
              ? ClaimDateChange
              : replacements[kind],
          replacement,
          "/replacement",
        )
      : []),
  ];
}
export type CorrectInput = Static<typeof CorrectInput>;
const LifecycleImpact = Type.Object(
  {
    items: Type.Array(
      Type.Object(
        { id, title: text(200), kind: text(40), direct: Type.Boolean() },
        { additionalProperties: false },
      ),
      { maxItems: 500 },
    ),
    total: Type.Integer({ minimum: 0 }),
    message: text(1000),
  },
  { additionalProperties: false },
);
export type WriteInput = SavePage | ClaimInput | RelationshipInput;
export type WriteKind = "page" | "claim" | "relationship";
const GitCheckpoint = Type.Object(
  {
    state: Type.Union([
      Type.Literal("pending"),
      Type.Literal("unavailable"),
      Type.Literal("committed"),
    ]),
    commit: Type.Optional(Type.String({ pattern: "^[a-f0-9]{40,64}$" })),
    message: text(500),
  },
  { additionalProperties: false },
);
export const GitStatus = Type.Object(
  {
    state: Type.Union([
      Type.Literal("idle"),
      Type.Literal("read-only"),
      ...GitCheckpoint.properties.state.anyOf,
    ]),
    pending: Type.Integer({ minimum: 0 }),
    message: text(500),
  },
  { additionalProperties: false },
);
export const Receipt = Type.Object(
  {
    requestId,
    state: Type.Union([
      Type.Literal("accepted"),
      Type.Literal("published"),
      Type.Literal("conflict"),
      Type.Literal("rejected"),
    ]),
    id: text(96),
    path: text(500),
    revision: Type.Integer(),
    hash: text(64),
    at: text(40),
    message: text(1000),
    operation: Type.Optional(
      Type.Union([
        Type.Literal("correct"),
        Type.Literal("withdraw"),
        Type.Literal("merge"),
        Type.Literal("unmerge"),
        Type.Literal("extract"),
        Type.Literal("supersede"),
        Type.Literal("unsupersede"),
      ]),
    ),
    merge: Type.Optional(MergeReport),
    items: Type.Optional(
      Type.Array(
        Type.Object(
          { key: text(40), id, path: text(500), revision: Type.Integer(), hash: text(64) },
          { additionalProperties: false },
        ),
        { maxItems: 25 },
      ),
    ),
    targetId: Type.Optional(id),
    replacementId: Type.Optional(id),
    reason: Type.Optional(text(2000)),
    impact: Type.Optional(LifecycleImpact),
    indexed: Type.Literal(false),
    ontologyFingerprint: Type.Optional(
      Type.String({
        maxLength: 64,
        description:
          "The ontology fingerprint this write was validated against; pass it as the next write's expectedOntologyFingerprint.",
      }),
    ),
    git: Type.Optional(GitCheckpoint),
    budget: Type.Optional({
      ...PageBudget,
      description:
        "Present when state is rejected: nothing was saved because these page bodies would grow past their budget. id/path/revision/hash then describe the unchanged target (empty when it would have been created).",
    }),
  },
  { additionalProperties: false },
);
export type Receipt = Static<typeof Receipt>;
export const HistoryEntry = Type.Object(
  {
    sequence: Type.Integer(),
    id: text(96),
    provenance: text(40),
    at: text(40),
    path: text(500),
    revision: Type.Integer(),
    hash: text(64),
  },
  { additionalProperties: false },
);

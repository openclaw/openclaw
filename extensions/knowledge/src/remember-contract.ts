import { Type, type Static } from "typebox";
import { text, id, Envelope, Evidence } from "./model.js";
import { ClaimInput, requestId, Receipt } from "./mutation-contract.js";

/** Largest conversation excerpt one remember call retains; one attachment chunk. */
export const REMEMBER_EXCERPT_MAX_BYTES = 16 * 1024;
/** Most claims one remember call may save. */
const REMEMBER_ITEMS_MAX = 20;

const excerptGuidance = "Copy one continuous passage verbatim, including punctuation.";
const userQuoteSource =
  "Quote the current user message, including steering, or a user message in the prepared flush.";
const claimGrouping =
  "If a sentence supports several facts, quote it whole once and put each fact in items[].text.";
export const MISSING_DOCUMENT_CITATION =
  "Nothing was saved. Provide documentCitation with the retained source ID and line range. Use knowledge_attach_file or knowledge_attach to retain the original.";
export const UNVERIFIED_USER_EXCERPT = `Nothing was saved. The excerpt must match the user's words. ${excerptGuidance} ${userQuoteSource} ${claimGrouping}`;

export const RememberItem = Type.Object(
  {
    text: Type.String({
      minLength: 1,
      maxLength: 500,
      description:
        "One claim in plain words; becomes the claim body (titles longer than 200 characters are shortened).",
    }),
    kind: Type.Required(Type.Pick(Envelope, ["claim_kind"])).properties.claim_kind,
    subject: Type.Optional(
      Type.String({
        minLength: 1,
        maxLength: 200,
        description:
          "Exact page ID, title or alias of what the claim is about. A unique match links the claim; otherwise it is saved unlinked. Omit it to infer the subject from a name in the text. Never creates a page.",
      }),
    ),
    about: Type.Optional(
      Type.String({
        minLength: 1,
        maxLength: 200,
        description:
          'What the claim is about, in your own words from context (e.g. "bundled plugin hot reload"); no lookup needed. Stored with the claim and used to link it now or by later maintenance.',
      }),
    ),
    infer_subject: Type.Optional(
      Type.Boolean({
        description:
          "Default true. When subject is omitted, link the claim to the one entity page its text names by exact title or alias, if no other name competes. False saves it unlinked.",
      }),
    ),
    origin: Type.Optional(
      Type.Union([Type.Literal("source"), Type.Literal("user_belief")], {
        description:
          "Default source: stated in the excerpt. user_belief: the user's own belief. Agent inference is not remembered.",
      }),
    ),
    occurred_at: ClaimInput.properties.occurred_at,
    due_at: Envelope.properties.due_at,
    valid_from: Envelope.properties.valid_from,
    expires_at: Envelope.properties.expires_at,
  },
  { additionalProperties: false },
);
export type RememberItem = Static<typeof RememberItem>;

export const RememberInput = Type.Object(
  {
    requestId: Type.Optional(
      Type.String({
        ...requestId,
        description:
          "Omit for a new save. To recover across calls or Code Mode replays, keep a fresh UUID before saving and reuse it with identical input.",
      }),
    ),
    expectedVaultId: Type.Optional(requestId),
    sourceKind: Type.Optional(
      Type.Union([Type.Literal("user"), Type.Literal("document")], {
        description: "Default user. For document, cite the retained file in documentCitation.",
      }),
    ),
    documentCitation: Type.Optional(
      Type.Required(Type.Pick(Evidence, ["source", "start_line", "end_line"])),
    ),
    attribution: Type.String({
      minLength: 1,
      maxLength: 1000,
      description: "Who said or wrote it, where and when.",
    }),
    excerpt: Type.String({
      minLength: 1,
      maxLength: REMEMBER_EXCERPT_MAX_BYTES,
      description: `${excerptGuidance} ${userQuoteSource}`,
    }),
    items: Type.Array(RememberItem, {
      minItems: 1,
      maxItems: REMEMBER_ITEMS_MAX,
      description: claimGrouping,
    }),
  },
  { additionalProperties: false },
);
export type RememberInput = Static<typeof RememberInput>;

export const ConversationPlanInput = Type.Object(
  {
    sources: Type.Array(
      Type.Object(
        {
          sessionKey: Type.String({ minLength: 1, maxLength: 512, pattern: "^\\S+$" }),
          updatedAt: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
        },
        { additionalProperties: false },
      ),
      { maxItems: 200 },
    ),
  },
  { additionalProperties: false },
);
export type ConversationPlanInput = Static<typeof ConversationPlanInput>;
export const ConversationPlan = Type.Object(
  {
    pending: Type.Array(Type.String()),
    previousCursors: Type.Optional(
      Type.Array(Type.Object({ sessionKey: Type.String(), through: Type.Integer() })),
    ),
    covered: Type.Array(
      Type.Object({
        sessionKey: Type.String(),
        through: Type.Integer(),
        updatedAt: Type.Integer(),
        requestId: Type.Optional(requestId),
      }),
    ),
  },
  { additionalProperties: false },
);

export type ConversationPlan = Static<typeof ConversationPlan>;

export const FinishConversationInput = Type.Object(
  {
    sessionKey: Type.String({
      minLength: 1,
      maxLength: 512,
      pattern: "^\\S+$",
      description: "Exact key from the current in-scope history result.",
    }),
    through: Type.Integer({
      minimum: 0,
      maximum: 8_640_000_000_000_000,
      description: "Timestamp in milliseconds of the last message actually processed.",
    }),
    lessons: Type.Array(
      Type.Object(
        { ...RememberItem.properties, excerpt: RememberInput.properties.excerpt },
        { additionalProperties: false },
      ),
      { maxItems: 24 },
    ),
  },
  { additionalProperties: false },
);
export type FinishConversationInput = Static<typeof FinishConversationInput>;

export const conversationTools = {
  plan_conversations: {
    kind: "query",
    description:
      "Plan a page of this Scribe's in-scope session list. Pass every selected source's exact sessionKey and updatedAt. Knowledge compares the listed activity with the activity recorded at publication. For pending sources with a previous cursor, learn only newer messages. Covered windows need no further work; requestId identifies their original receipt. This does not grant history access or advance any checkpoint.",
    input: ConversationPlanInput,
    output: ConversationPlan,
    tool: { name: "knowledge_plan_conversations", label: "Plan conversation learning" },
  },
  finish_conversation: {
    kind: "action",
    description:
      "Finish one fully read conversation window. Publishes its new, excerpt-backed lessons and its checkpoint together. An empty lessons array means you read the window and found no new lesson. Never call for a missing, incomplete or failed history. No separate checkpoint or claim write; a recovered receipt (alreadyPublished) adds zero claims or pages to this run.",
    input: FinishConversationInput,
    output: Type.Object(
      {
        ...Receipt.properties,
        alreadyPublished: Type.Optional(Type.Literal(true)),
        sessionKey: FinishConversationInput.properties.sessionKey,
        through: FinishConversationInput.properties.through,
      },
      { additionalProperties: false },
    ),
    tool: { name: "knowledge_finish_conversation", label: "Finish learning a conversation" },
  },
} as const;

export const RememberResult = Type.Object(
  {
    status: Type.Union([Type.Literal("inserted"), Type.Literal("duplicate")]),
    id,
    subject: Type.Union([
      Type.Literal("attached"),
      Type.Literal("inferred"),
      Type.Literal("ambiguous"),
      Type.Literal("missing"),
      Type.Literal("none"),
    ]),
    subjectId: Type.Optional(id),
    candidates: Type.Optional(
      Type.Array(Type.Object({ id, title: text(200) }, { additionalProperties: false }), {
        maxItems: 10,
      }),
    ),
  },
  { additionalProperties: false },
);
export type RememberResult = Static<typeof RememberResult>;

export const RememberOutput = Type.Object(
  {
    items: Type.Array(RememberResult, { maxItems: REMEMBER_ITEMS_MAX }),
    receipt: Type.Union([Receipt, Type.Null()]),
    requestId: Type.Optional(requestId),
    message: text(500),
  },
  { additionalProperties: false },
);
export type RememberOutput = Static<typeof RememberOutput>;

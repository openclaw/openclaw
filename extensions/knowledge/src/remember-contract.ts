import { Type, type Static } from "typebox";
import { text, id, Envelope, Evidence } from "./model.js";
import { ClaimInput, CorrectionRef, requestId, Receipt } from "./mutation-contract.js";

export const REMEMBER_EXCERPT_MAX_BYTES = 16 * 1024;
export const REMEMBER_ATTRIBUTION_MAX_CHARS = 1000;
export const REMEMBER_ITEMS_MAX = 20;

const excerptGuidance =
  "Copy one continuous passage directly from the source, preserving capitalization.";
const userQuoteSource =
  "Quote the current user message, including steering, or a user message in the prepared flush.";
const claimGrouping =
  "If a sentence supports several facts, quote it whole once and put each fact in items[].text.";
export const NOTHING_SAVED = "Nothing was saved.";
export const UNVERIFIED_USER_EXCERPT = `${NOTHING_SAVED} The excerpt must match the user's words. ${excerptGuidance} ${userQuoteSource} ${claimGrouping}`;

export const RememberItem = Type.Object(
  {
    text: Type.String({
      minLength: 1,
      maxLength: 500,
      description: "The claim body in plain words. Titles over 200 characters are shortened.",
    }),
    kind: Type.Required(Type.Pick(Envelope, ["claim_kind"])).properties.claim_kind,
    subject: Type.Optional(
      Type.String({
        minLength: 1,
        maxLength: 200,
        description:
          "Existing page ID, title or alias. Link only a unique match. Omit to infer from the text.",
      }),
    ),
    about: Type.Optional(
      Type.String({
        minLength: 1,
        maxLength: 200,
        description: "Topic in your own words. Used for linking now or later. No lookup needed.",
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

const documentLines = Type.Required(Type.Pick(Evidence, ["start_line", "end_line"])).properties;
const attribution = Type.Union([
  Type.String({
    minLength: 1,
    maxLength: REMEMBER_ATTRIBUTION_MAX_CHARS,
    description: "Speaker of the quoted user message.",
  }),
  Type.Object(
    { filePath: text(4096), ...documentLines, sha256: Type.Optional(Evidence.properties.sha256) },
    { additionalProperties: false },
  ),
  Type.Object(
    { ...Type.Required(Type.Pick(Evidence, ["source"])).properties, ...documentLines },
    { additionalProperties: false },
  ),
]);

export const RememberInput = Type.Object(
  {
    requestId: Type.Optional(
      Type.String({
        ...requestId,
        description:
          "Omit for a new save. To retry across calls, reuse the original UUID and input.",
      }),
    ),
    expectedVaultId: Type.Optional(requestId),
    attribution,
    excerpt: Type.String({
      minLength: 1,
      maxLength: REMEMBER_EXCERPT_MAX_BYTES,
      description: `${excerptGuidance} For a speaker, quote the active user input or prepared flush. For a file, quote the cited lines.`,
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
const PreviousCursors = Type.Optional(
  Type.Array(
    Type.Object({
      sessionKey: Type.String(),
      through: Type.Integer(),
      recoverBoundary: Type.Optional(Type.Literal(true)),
    }),
  ),
);
export const ConversationInventory = Type.Object(
  {
    sources: Type.Array(
      Type.Object(
        {
          ...ConversationPlanInput.properties.sources.items.properties,
          createdAt: Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
        },
        { additionalProperties: false },
      ),
    ),
    offset: Type.Optional(Type.Integer({ minimum: 0 })),
    batchLimit: Type.Integer({ minimum: 0, maximum: 200 }),
    previousCursors: PreviousCursors,
    outstanding: Type.Optional(
      Type.Array(ConversationPlanInput.properties.sources.items.properties.sessionKey),
    ),
    unavailable: Type.Optional(Type.Integer({ minimum: 0 })),
  },
  { additionalProperties: false },
);
export const ConversationPlan = Type.Object(
  {
    remaining: Type.Optional(Type.Integer({ minimum: 0 })),
    unavailable: Type.Optional(Type.Integer({ minimum: 0 })),
    coveredCount: Type.Optional(Type.Integer({ minimum: 0 })),
    pending: Type.Array(Type.String()),
    previousCursors: PreviousCursors,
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

const replaces = Type.Array(CorrectionRef, {
  description:
    "For a confirmed change or fulfilled commitment, copy every obsolete claim’s correctionRef from knowledge_grep. Use [] for new facts. Never replace a claim on rumour or proposal.",
  uniqueItems: true,
});
function finishConversationInput<T extends typeof replaces>(targets: T) {
  return Type.Object(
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
        description:
          "Newest processed message timestamp in milliseconds. On refresh, use the saved timestamp verified in history.",
      }),
      lessons: Type.Array(
        Type.Object(
          {
            ...RememberItem.properties,
            excerpt: RememberInput.properties.excerpt,
            replaces: targets,
          },
          { additionalProperties: false },
        ),
        { maxItems: 24 },
      ),
    },
    { additionalProperties: false },
  );
}

export const FinishConversationToolInput = finishConversationInput(replaces);
export const FinishConversationInput = finishConversationInput(Type.Optional(replaces));
export type FinishConversationInput = Static<typeof FinishConversationInput>;

const refreshInstruction =
  "If previousCursors has recoverBoundary: true and a complete read finds only the saved boundary message, refresh listing activity with knowledge_finish_conversation (same sessionKey, saved through, lessons: []). Do not relearn it.";

export const conversationTools = {
  plan_conversations: {
    kind: "query",
    description: `Plan this Scribe's in-scope page with each selected source's exact sessionKey and updatedAt. Read pending sources and learn only from newer messages. ${refreshInstruction} Covered windows need no work; requestId identifies the original receipt. Planning grants no history access and advances no checkpoint.`,
    input: ConversationPlanInput,
    output: ConversationPlan,
    tool: { name: "knowledge_plan_conversations", label: "Plan conversation learning" },
  },
  finish_conversation: {
    kind: "action",
    description: `Publish a fully read window's new excerpt-backed lessons and checkpoint together. Use an empty array if there are no new lessons. ${refreshInstruction} Never call for empty, missing, incomplete or failed history. A recovered receipt (alreadyPublished) adds no lessons. Count a new checkpoint write only when checkpointReceipt is present.`,
    input: FinishConversationInput,
    output: Type.Object(
      {
        ...Receipt.properties,
        alreadyPublished: Type.Optional(Type.Literal(true)),
        checkpointReceipt: Type.Optional(Receipt),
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

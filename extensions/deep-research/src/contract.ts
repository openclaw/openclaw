import { Type, type Static } from "typebox";

type CalculationInput = {
  value: number;
  unit: string;
  asOf: string;
  sourceId: string;
  quote: string;
};

type Calculation = {
  operation: "sum" | "difference" | "ratio" | "percent-change";
  inputs: [CalculationInput, CalculationInput];
  value: number;
  unit: string;
  asOf: string;
};

const text = (maxLength: number) => Type.String({ minLength: 1, maxLength });
const limit = (maximum: number) => Type.Optional(Type.Integer({ minimum: 1, maximum }));
export const researchRequestSchema = Type.Object(
  {
    question: text(8_000),
    engine: Type.Optional(Type.Union([Type.Literal("portable"), Type.Literal("google")])),
    model: Type.Optional(text(256)),
    requiredAuthMode: Type.Optional(Type.Literal("oauth")),
    output: Type.Optional(text(2_000)),
    asOf: Type.Optional(text(64)),
    sources: Type.Optional(
      Type.Object(
        {
          web: Type.Optional(Type.Boolean()),
          urls: Type.Optional(Type.Array(text(2_048), { maxItems: 20 })),
          allowDomains: Type.Optional(Type.Array(text(253), { maxItems: 20 })),
          denyDomains: Type.Optional(Type.Array(text(253), { maxItems: 20 })),
          documents: Type.Optional(
            Type.Array(
              Type.Object(
                {
                  title: text(256),
                  text: text(20_000),
                },
                { additionalProperties: false },
              ),
              { maxItems: 10 },
            ),
          ),
        },
        { additionalProperties: false },
      ),
    ),
    budget: Type.Optional(
      Type.Object(
        {
          modelCalls: limit(30),
          searches: limit(20),
          fetches: limit(40),
          durationMs: limit(900_000),
          parallelism: limit(4),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);
export type ResearchRequest = Static<typeof researchRequestSchema>;
export type ResearchSource = {
  id: string;
  url?: string;
  requestedUrl?: string;
  title: string;
  text: string;
  retrievedAt?: string;
  fingerprint: string;
  extraction: "web-fetch-text-v1" | "supplied-text-v1";
};
export type ResearchFinding = {
  statement: string;
  evidence: Array<{ sourceId: string; quote: string }>;
  calculation?: Calculation;
  support: "quote-matched" | "model-supported";
};
export type ResearchResult = {
  version: 1;
  engine: "portable" | "managed";
  status: "completed" | "partial" | "cancelled";
  report: string;
  findings: ResearchFinding[];
  sources: ResearchSource[];
  gaps: string[];
  limitations: string[];
  usage: {
    modelCalls: number;
    searches: number;
    fetches: number;
    reportedTokens: number;
    tokensComplete: boolean;
  };
  reportCitations?: Array<{ sourceId: string; startByte: number; endByte: number }>;
  providerCitations?: Array<{ url: string; title?: string; startByte?: number; endByte?: number }>;
  route: {
    model: string;
    runtime: "direct-provider" | "isolated-agent-runtime" | "managed-service" | "unobserved";
    owner?: { kind: "provider" | "cli" | "harness"; id: string };
  };
};

export const RESEARCH_ACTIONS = [
  "start",
  "status",
  "result",
  "resume",
  "cancel",
  "capabilities",
] as const;

// Advertised input declaration. The Gateway tool policy narrows a tool's
// actions by reading a top-level string `action` field, so the published
// schema keeps every action on one flat object. Strict per-action argument
// validation is enforced by `researchToolArgsSchema` at execution time.
export const researchToolSchema = Type.Object(
  {
    action: Type.Enum(RESEARCH_ACTIONS, {
      type: "string",
      description: "Start, inspect, resume or cancel evidence-backed research.",
    }),
    idempotencyKey: Type.Optional(text(128)),
    request: Type.Optional(researchRequestSchema),
    jobId: Type.Optional(text(64)),
  },
  { additionalProperties: false },
);

// Strict per-action argument contract. Each action requires exactly the fields
// it consumes (start needs idempotencyKey + request; status/result/resume/cancel
// need jobId; capabilities needs none), preserving the original union semantics.
export const researchToolArgsSchema = Type.Union([
  Type.Object(
    { action: Type.Literal("start"), idempotencyKey: text(128), request: researchRequestSchema },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      action: Type.Union([
        Type.Literal("status"),
        Type.Literal("result"),
        Type.Literal("resume"),
        Type.Literal("cancel"),
      ]),
      jobId: text(64),
    },
    { additionalProperties: false },
  ),
  Type.Object({ action: Type.Literal("capabilities") }, { additionalProperties: false }),
]);

export const researchToolDefinition = {
  name: "deep_research",
  label: "Deep Research",
  description:
    "Start, inspect, resume or cancel evidence-backed research. Portable uses the configured isolated model runtime (explicit OAuth-only uses direct completion) and configured web tools; Google uses an explicitly activated managed research service. Reuse the same idempotency key for a retried start. Results include honest gaps and route-specific evidence.",
  parameters: researchToolSchema,
};

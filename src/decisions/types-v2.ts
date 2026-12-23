import type { DecisionEntry, DecisionQuestion, JsonValue } from "./input-types.js";

export type DecisionContentV2 =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "json"; readonly value: JsonValue }
  | { readonly type: "image"; readonly dataUri: string; readonly text?: string }
  | { readonly type: "audio"; readonly dataUri: string; readonly text?: string }
  | { readonly type: "video"; readonly dataUri: string; readonly text?: string }
  | { readonly type: "document"; readonly dataUri: string; readonly text?: string }
  | {
      readonly type: "list";
      readonly items: readonly { readonly id: string; readonly content: DecisionEntry }[];
    };

export type DecisionQuestionV2 =
  | DecisionQuestion
  | { readonly type: "sort"; readonly instructions?: DecisionEntry }
  | { readonly type: "box"; readonly instructions: Exclude<DecisionEntry, null> }
  | {
      readonly type: "tags";
      readonly instructions?: DecisionEntry;
      readonly criteria: Readonly<Record<string, DecisionEntry>>;
    };

export type DecisionBatchV2 = {
  readonly state: DecisionContentV2;
  readonly questions: Readonly<Record<string, DecisionQuestionV2>>;
};

export type DecisionAnswerV2 =
  | ((
      | ({
          readonly type: "boolean";
        } & (
          | {
              readonly probabilityTrue: number;
              readonly answer?: boolean | null;
            }
          | {
              readonly answer: boolean | null;
              readonly probabilityTrue?: number;
            }
        ))
      | {
          readonly type: "choice";
          readonly choice: string | null;
          readonly probabilities?: Readonly<Record<string, number>>;
          readonly probability?: number | null;
          readonly confidence?: number | null;
        }
      | {
          readonly type: "score";
          readonly score: number;
          readonly probabilities?: readonly number[];
          readonly confidence?: number | null;
        }
      | {
          readonly type: "box";
          readonly box: {
            readonly top: number;
            readonly bottom: number;
            readonly left: number;
            readonly right: number;
          };
          readonly confidence?: number | null;
        }
      | {
          readonly type: "sort";
          readonly order: readonly string[];
          readonly confidence?: number | null;
        }
      | {
          readonly type: "tags";
          readonly tags: readonly {
            readonly id: string;
            readonly probability?: number;
            readonly applies: boolean | null;
          }[];
        }
    ) & { readonly metadata?: Readonly<Record<string, JsonValue>> })
  | {
      readonly type: "error";
      readonly code: "unsupported-input" | "invalid-input" | "provider-error";
      readonly providerCode?: string;
    };

export type DecisionBatchResultV2 = {
  readonly model: string;
  readonly answers: Readonly<Record<string, DecisionAnswerV2>>;
  readonly usage?: {
    readonly inputTokens?: number;
    readonly outputTokens?: number;
    readonly costUsd?: number;
    readonly units?: {
      readonly unit: "decision-units" | "requests";
      readonly amount: number;
    };
    readonly raw?: JsonValue;
  };
  readonly metadata?: Readonly<Record<string, JsonValue>>;
};

import { asNullableRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import { Type } from "typebox";
import { GatewayClientRequestError } from "../../../packages/gateway-client/src/request-error.js";
import {
  validateSecretsStoreListResult,
  type QuestionRequestQuestion,
  type QuestionWaitAnswerResult,
} from "../../../packages/gateway-protocol/src/index.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { ENV_SECRET_REF_ID_RE, type SecretRef } from "../../config/types.secrets.js";
import { ADMIN_SCOPE } from "../../gateway/operator-scopes.js";
import { resolveDefaultSecretProviderAlias } from "../../secrets/ref-contract.js";
import { QUESTION_COMPOSER_REPLACEMENT_GUIDANCE } from "../../shared/question-composer-replacement.js";
import { isDeliverableMessageChannel } from "../../utils/message-channel-normalize.js";
import { resolveAgentQuestionGatewayCall } from "../harness/gateway-question-dispatch.js";
import { stringEnum } from "../schema/string-enum.js";
import { describeSecretsTool } from "../tool-description-presets.js";
import { normalizeQuestionTimeoutSeconds } from "./ask-user-tool-normalization.js";
import { beginAskUserPromptDelivery } from "./ask-user-tool.js";
import { type AnyAgentTool, readToolStringParam, ToolInputError } from "./common.js";
import {
  awaitGatewayQuestionAnswer,
  createGatewayQuestionCanceller,
  createQuestionPromptLifetime,
  readQuestionRejection,
  wasQuestionReplacedByComposer,
  type GatewayQuestionCall,
} from "./gateway-question-lifecycle.js";
import { callGatewayTool } from "./gateway.js";
import {
  type QuestionPromptDelivery,
  type QuestionPromptQuestion,
  QuestionPromptUnavailableError,
  sendQuestionToolPrompt,
} from "./question-prompt-send.js";
import { jsonResult, textResult } from "./tool-results.js";

const SecretsToolSchema = Type.Object(
  {
    action: stringEnum(["request", "list", "delete"], {
      description: "`request` a value from the human, `list` entry metadata, or `delete` an entry.",
    }),
    name: Type.Optional(
      Type.String({
        maxLength: 128,
        pattern: "^[A-Z][A-Z0-9_]{0,127}$",
        description:
          "Entry name in uppercase environment-variable form, also its SecretRef id (STRIPE_API_KEY). Required for request and delete.",
      }),
    ),
    kind: Type.Optional(
      stringEnum(["secret"], {
        description: "Only `secret` may be requested; requested values are never readable back.",
      }),
    ),
    allowedHosts: Type.Optional(
      Type.Array(Type.String({ minLength: 1, maxLength: 253 }), {
        maxItems: 128,
        uniqueItems: true,
        description:
          "Exact hostnames allowed to receive a secret, without scheme or port (api.stripe.com). Leaving this empty prevents egress substitution; config SecretRefs remain usable.",
      }),
    ),
    reason: Type.Optional(
      Type.String({
        maxLength: 200,
        description: "One line shown to the human explaining why the credential is needed.",
      }),
    ),
    timeoutSeconds: Type.Optional(
      Type.Integer({
        description:
          "Maximum human wait in seconds on request; default 900, clamped 30-3600. Earlier run cancellation or overall run timeout still applies.",
      }),
    ),
  },
  { additionalProperties: false },
);

type NormalizedSecretsRequestParams = {
  name: string;
  timeoutSeconds: number;
  questions: QuestionRequestQuestion[];
};

function readSecretStoreName(params: Record<string, unknown>): string {
  const name = readToolStringParam(params, "name", { required: true });
  if (!ENV_SECRET_REF_ID_RE.test(name)) {
    throw new ToolInputError("name must be an uppercase environment-variable name");
  }
  return name;
}

export function normalizeSecretsRequestParams(params: unknown): NormalizedSecretsRequestParams {
  if (!isRecord(params)) {
    throw new ToolInputError("secrets arguments must be an object");
  }
  const name = readSecretStoreName(params);
  const kind = readToolStringParam(params, "kind", { required: false }) ?? "secret";
  if (kind !== "secret") {
    throw new ToolInputError(
      'kind must be "secret"; environment values are set in Settings or the CLI, not requested from the model',
    );
  }
  const allowedHosts = params.allowedHosts;
  if (allowedHosts !== undefined) {
    if (
      !Array.isArray(allowedHosts) ||
      allowedHosts.length > 128 ||
      allowedHosts.some((host) => typeof host !== "string" || !host || host.length > 253) ||
      new Set(allowedHosts).size !== allowedHosts.length
    ) {
      throw new ToolInputError("allowedHosts must contain up to 128 unique non-empty hostnames");
    }
  }
  if (params.reason !== undefined && typeof params.reason !== "string") {
    throw new ToolInputError("reason must be a string");
  }
  const reason = typeof params.reason === "string" ? params.reason.trim() : undefined;
  if (reason && reason.length > 200) {
    throw new ToolInputError("reason must be at most 200 characters");
  }
  const timeoutSeconds = normalizeQuestionTimeoutSeconds(params.timeoutSeconds);
  const binding = {
    name,
    kind: "secret",
    ...(allowedHosts !== undefined ? { allowedHosts } : {}),
    ...(reason ? { reason } : {}),
  } satisfies NonNullable<QuestionRequestQuestion["secretStore"]>;
  return {
    name,
    timeoutSeconds,
    questions: [
      {
        questionId: "secret_value",
        header: "API key",
        question: `Provide the secret for ${name}.`,
        options: [],
        isSecret: true,
        secretStore: binding,
      },
    ],
  };
}

async function fetchSecretStore(gatewayCall: GatewayQuestionCall, signal?: AbortSignal) {
  const result = await gatewayCall("secrets.store.list", {}, {}, signal ? { signal } : undefined);
  if (!validateSecretsStoreListResult(result)) {
    throw new Error("secrets.store.list returned invalid metadata");
  }
  return result;
}

// Display-only annotation for the owner's channel prompt: after the
// question is registered, read back the Gateway-enriched question so both
// delivery paths (tool-owned and reserved subscriber, which share the
// prompt state) can say the credential already exists. The annotation is
// applied to the prompt copies only, never sent back to the Gateway.
// Fail-open to the unannotated questions when the read is unavailable,
// except that an abort always propagates.
async function annotateSecretPromptQuestions(params: {
  questions: QuestionPromptQuestion[];
  gatewayCall: GatewayQuestionCall;
  questionId: string;
  signal?: AbortSignal;
}): Promise<void> {
  const [question] = params.questions;
  if (!question?.secretStore) {
    return;
  }
  try {
    const result = await params.gatewayCall(
      "question.get",
      { timeoutMs: 1_000 },
      { id: params.questionId },
      {
        scopes: [ADMIN_SCOPE],
        requireAgentRuntimeIdentity: true,
        ...(params.signal ? { signal: params.signal } : {}),
      },
    );
    const record = asNullableRecord(asNullableRecord(result)?.question);
    const questions = record?.questions;
    const existing = Array.isArray(questions)
      ? asNullableRecord(asNullableRecord(questions[0])?.secretStoreExisting)
      : undefined;
    if (!existing) {
      return;
    }
    const allowedHosts = existing.allowedHosts;
    question.secretStoreExisting = {
      ...(typeof existing.updatedAtMs === "number" ? { updatedAtMs: existing.updatedAtMs } : {}),
      ...(typeof existing.updatedBy === "string" ? { updatedBy: existing.updatedBy } : {}),
      ...(Array.isArray(allowedHosts)
        ? { allowedHosts: allowedHosts.filter((host): host is string => typeof host === "string") }
        : {}),
    };
  } catch {
    if (params.signal?.aborted) {
      throw params.signal.reason;
    }
  }
}

export function createSecretsTool(params: {
  config?: OpenClawConfig;
  agentId?: string;
  sessionKey?: string;
  runId?: string;
  gatewayCall?: GatewayQuestionCall;
  questionPrompt?: QuestionPromptDelivery;
}): AnyAgentTool {
  const gatewayCall: GatewayQuestionCall = params.gatewayCall ?? callGatewayTool;
  const questionGatewayCall = params.gatewayCall ?? resolveAgentQuestionGatewayCall();
  const storeProvider = resolveDefaultSecretProviderAlias(params.config ?? {}, "store");
  const publishOwnPrompt =
    params.questionPrompt && isDeliverableMessageChannel(params.questionPrompt.messageChannel ?? "")
      ? params.questionPrompt.send
      : undefined;
  return {
    label: "Secrets",
    name: "secrets",
    description: describeSecretsTool(),
    parameters: SecretsToolSchema,
    execute: async (toolCallId, input, signal) => {
      if (!isRecord(input)) {
        throw new ToolInputError("secrets arguments must be an object");
      }
      const action = readToolStringParam(input, "action", { required: true });
      if (action === "list") {
        const result = await fetchSecretStore(gatewayCall, signal);
        const lines = result.entries.map((entry) => {
          const fields = [entry.name, entry.kind];
          if (entry.kind === "secret" && entry.allowedHosts?.length) {
            fields.push(`hosts: ${entry.allowedHosts.join(", ")}`);
          }
          if (entry.kind === "env") {
            fields.push(`value: ${entry.value}`);
          }
          fields.push(`updated: ${new Date(entry.updatedAtMs).toISOString()}`);
          if (entry.updatedBy) {
            fields.push(`by: ${entry.updatedBy}`);
          }
          return fields.join(" | ");
        });
        return textResult(lines.length ? lines.join("\n") : "The secret store is empty.", result);
      }
      if (action === "delete") {
        const name = readSecretStoreName(input);
        const result = await gatewayCall(
          "secrets.store.delete",
          {},
          { name },
          { requireAgentRuntimeIdentity: true, ...(signal ? { signal } : {}) },
        );
        return jsonResult(result);
      }
      if (action !== "request") {
        throw new ToolInputError(`Unknown secrets action: ${action}`);
      }
      const request = normalizeSecretsRequestParams(input);
      const promptQuestions: QuestionPromptQuestion[] = request.questions.map((question) => ({
        ...question,
      }));
      using prompt = createQuestionPromptLifetime(signal);
      const delivery = beginAskUserPromptDelivery({
        toolCallId,
        sessionKey: params.sessionKey,
        runId: params.runId,
        agentId: params.agentId,
        questions: promptQuestions,
        timeoutSeconds: request.timeoutSeconds,
        ...(publishOwnPrompt
          ? {
              deliverPrompt: (questionId: string) =>
                sendQuestionToolPrompt({
                  toolName: "secrets",
                  questionId,
                  questions: promptQuestions,
                  config: params.config,
                  send: publishOwnPrompt,
                  signal: prompt.signal,
                }),
            }
          : {}),
      });
      const timeoutMs = request.timeoutSeconds * 1_000;
      let registered = false;
      const cancelPendingQuestion = createGatewayQuestionCanceller({
        gatewayCall: questionGatewayCall,
        questionId: delivery.questionId,
        beforeCancel: prompt.close,
      });
      const cancelOnAbort = () => {
        prompt.close();
        delivery.release();
        void cancelPendingQuestion("run-abort");
      };
      try {
        signal?.throwIfAborted();
        const registration = asNullableRecord(
          await questionGatewayCall(
            "question.request",
            {},
            {
              id: delivery.questionId,
              questions: request.questions,
              ...(params.agentId ? { agentId: params.agentId } : {}),
              ...(params.sessionKey ? { sessionKey: params.sessionKey } : {}),
              ...(params.runId ? { runId: params.runId } : {}),
              timeoutMs,
            },
            {
              scopes: [ADMIN_SCOPE],
              requireAgentRuntimeIdentity: true,
              ...(signal ? { signal } : {}),
            },
          ),
        );
        registered = true;
        if (registration?.id !== delivery.questionId) {
          throw new Error("question.request returned an unexpected question id");
        }
        signal?.addEventListener("abort", cancelOnAbort, { once: true });
        if (signal?.aborted) {
          cancelOnAbort();
          signal.throwIfAborted();
        }
        const answerPromise = awaitGatewayQuestionAnswer({
          gatewayCall: questionGatewayCall,
          questionId: delivery.questionId,
          timeoutMs,
          ...(signal ? { signal } : {}),
        }).finally(prompt.close);
        await annotateSecretPromptQuestions({
          questions: promptQuestions,
          gatewayCall: questionGatewayCall,
          questionId: delivery.questionId,
          signal,
        });
        signal?.throwIfAborted();
        delivery.markReady();
        let questionResult: QuestionWaitAnswerResult | undefined;
        if (delivery.hasSubscriber) {
          const first = await Promise.race([
            delivery.waitForDelivery(signal).then((result) => ({
              kind: "delivery" as const,
              result,
            })),
            answerPromise.then((result) => ({ kind: "answer" as const, result })),
          ]);
          if (first.kind === "delivery" && first.result.error !== undefined) {
            questionResult = await cancelPendingQuestion("prompt-delivery-failed");
            signal?.throwIfAborted();
            if (!questionResult) {
              if (first.result.error instanceof QuestionPromptUnavailableError) {
                throw first.result.error;
              }
              throw new Error("credential-request prompt delivery failed", {
                cause: first.result.error,
              });
            }
          }
        }
        questionResult ??= await answerPromise;
        if (questionResult.status === "pending") {
          questionResult = (await cancelPendingQuestion("wait-timeout")) ?? questionResult;
        }
        signal?.throwIfAborted();
        if (questionResult.status === "answered") {
          if (questionResult.answers.answers.secret_value?.[0] !== "stored") {
            throw new Error("credential request returned an unexpected answer marker");
          }
          const name = request.name;
          const currentPolicy = await fetchSecretStore(gatewayCall, signal)
            .then(({ entries }) => {
              const entry = entries.find((candidate) => candidate.name === name);
              if (!entry) {
                return { status: "missing" as const };
              }
              if (entry.kind !== "secret") {
                return { status: "kind_changed" as const };
              }
              const allowedHosts = entry.allowedHosts;
              if (allowedHosts === undefined) {
                return { status: "unavailable" as const };
              }
              return JSON.stringify(allowedHosts).length > 512
                ? { status: "omitted" as const, allowedHostCount: allowedHosts.length }
                : { status: "available" as const, allowedHosts };
            })
            .catch(() => ({ status: "unavailable" as const }));
          signal?.throwIfAborted();

          const details = {
            status: "stored" as const,
            name,
            kind: "secret",
            ref: { source: "store", provider: storeProvider, id: name } satisfies SecretRef,
            currentPolicy,
          };
          const guidance = [
            "Stored; value hidden. Use the returned ref for config SecretRefs.",
            "currentPolicy is this entry's current host list; the human may edit it. Not Gateway config or an approval receipt; may change later.",
            "Report current hosts, not proposed hosts. Do not infer why they differ or prescribe Gateway config changes from the difference.",
            "Only available hosts are complete; [] means no egress. Otherwise make no host claims.",
            "Stored does not prove proxy enabled or current exec snapshot; config refs are independent.",
            "Protected exec use is HTTPS proxy substitution only, not SSH/sudo passwords or stdin. `${secret:NAME}` is not shell substitution.",
          ];
          return textResult(`${guidance.join(" ")}\n\n${JSON.stringify(details)}`, details);
        }
        if (
          questionResult.status === "pending" ||
          questionResult.status === "expired" ||
          questionResult.status === "cancelled"
        ) {
          const status = questionResult.status;
          const details = { status: "no_answer" as const };
          const replacedByComposer =
            status === "cancelled" &&
            (await wasQuestionReplacedByComposer(questionGatewayCall, delivery.questionId));
          const note = replacedByComposer
            ? QUESTION_COMPOSER_REPLACEMENT_GUIDANCE
            : status === "cancelled"
              ? "The credential request was cancelled; proceed with best judgment."
              : "No credential arrived; proceed with best judgment.";
          return textResult(`${note}\n\n${JSON.stringify(details)}`, details);
        }
        throw new Error("question.waitAnswer returned an invalid status");
      } catch (error) {
        const reason = readQuestionRejection(error)?.reason;
        const registrationRefused =
          (error instanceof GatewayClientRequestError && error.gatewayCode === "INVALID_REQUEST") ||
          reason === "QUESTION_ID_IN_USE" ||
          reason === "QUESTION_REQUESTER_INACTIVE";
        if (registered || !registrationRefused) {
          await cancelPendingQuestion(
            signal?.aborted ? "run-abort" : registered ? "tool-error" : "registration-failed",
          );
        }
        throw error;
      } finally {
        signal?.removeEventListener("abort", cancelOnAbort);
        delivery.release();
      }
    },
  };
}

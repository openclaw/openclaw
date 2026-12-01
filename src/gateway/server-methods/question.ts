import {
  ErrorCodes,
  errorShape,
  type Question,
  type QuestionRequestParams,
  type QuestionRecord,
  type QuestionResolvedEvent,
  validateQuestionGetParams,
  validateQuestionListParams,
  validateQuestionRequestParams,
  validateQuestionResolveParams,
  validateQuestionWaitAnswerParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { assertAdmittedRunOperatorAuthority } from "../../agents/admitted-run-context.js";
import { registerActiveEmbeddedRunHumanInputWait } from "../../agents/embedded-agent-runner/run-state.js";
import { getAgentRunContext } from "../../infra/agent-run-registry.js";
import type { GatewayScheduler } from "../../infra/gateway-scheduler.js";
import {
  handleQuestionChannelRequested,
  handleQuestionChannelResolved,
} from "../../infra/question-channel-runtime.js";
import { registerSecretValueForRedaction } from "../../logging/secret-redaction-registry.js";
import {
  listSecretStoreEntries,
  SecretStoreValidationError,
} from "../../secrets/store/secret-store.js";
import { QUESTION_COMPOSER_REPLACEMENT } from "../../shared/question-composer-replacement.js";
import { OperatorRefusalError } from "../operator-refusal.js";
import { isNamedOperatorRoleEnforcementEnabled } from "../operator-role-enforcement.js";
import { authorizeGatewaySessionCreation, hasOperatorBoundary } from "../operator-role-policy.js";
import { canSelectQuestion, usesOwnRunQuestionAccess } from "../question-access.js";
import { questionForClient } from "../question-client-presentation.js";
import { QuestionManager, type QuestionObservation } from "../question-manager.js";
import {
  prepareQuestionProducer,
  withQuestionSessionAccess,
  withPreparedQuestionSessions,
  type PreparedQuestionSession,
  questionNotFound,
  prepareQuestionAuthorization,
  prepareQuestionCommitAuthority,
  questionBroadcastOptions,
} from "../question-session-access.js";
import type { QuestionSessionAccess } from "../question-session-access.types.js";
import { questionShapeError } from "../question-validation.js";
import { resolveRequestedSessionAgentId } from "../session-request-agent.js";
import { isGatewayAdmin } from "../session-sharing.js";
import { resolveStoredSessionKeyForAgentStore } from "../session-store-key.js";
import { managerError, QuestionRequestValidationError } from "./question.errors.js";
import { respondError } from "./response.js";
import type { SecretStoreWriteService } from "./secrets.js";
import { readGatewayRequestMutationAuthority } from "./session-mutation-guards.js";
import type { GatewayRequestHandlerOptions, GatewayRequestHandlers } from "./types.js";
import { assertValidParams } from "./validation.js";

const DEFAULT_QUESTION_TIMEOUT_MS = 15 * 60 * 1_000;

async function normalizeQuestions(
  params: QuestionRequestParams,
  assertCurrent: () => void,
): Promise<Question[]> {
  const error = questionShapeError(params.questions, {
    allowPlainSecretQuestions: false,
    validateUrls: true,
  });
  if (error) {
    throw new QuestionRequestValidationError(error);
  }
  const entries = params.questions.some((question) => question.secretStore)
    ? await listSecretStoreEntries({ scope: { kind: "team" }, assertCurrent })
    : [];
  assertCurrent();
  return params.questions.map((question) => {
    const binding = question.secretStore;
    if (binding) {
      const existing = entries.find((entry) => entry.name === binding.name);
      return {
        ...question,
        // Save the policy shown for consent, never inherit unseen hosts at submission.
        secretStore: {
          ...binding,
          allowedHosts: binding.allowedHosts ?? existing?.allowedHosts ?? [],
        },
        ...(existing
          ? {
              secretStoreExisting: {
                updatedAtMs: existing.updatedAtMs,
                ...(existing.updatedBy ? { updatedBy: existing.updatedBy } : {}),
              },
            }
          : {}),
      };
    }
    return question;
  });
}

/** Creates the lazily loaded question RPC surface for one Gateway lifetime. */
export function createQuestionHandlers(
  manager: QuestionManager,
  storeWriteService: SecretStoreWriteService,
  scheduler: GatewayScheduler,
): GatewayRequestHandlers {
  const prepareSelectedQuestion = (
    options: GatewayRequestHandlerOptions,
    id: string,
    access: "read" | "mutate",
  ) => {
    readGatewayRequestMutationAuthority(options).assertCurrent();
    const question = canSelectQuestion(manager, id, options.client) ? manager.get(id) : null;
    if (!question) {
      options.respond(false, undefined, questionNotFound(id));
      return undefined;
    }
    const observation = manager.observe(id, question);
    const authorize = prepareQuestionAuthorization(options, observation, id, access);
    return {
      question,
      observation,
      authorize,
      withCurrent<T>(consume: () => T) {
        return withPreparedQuestionSessions(
          options,
          [authorize.target],
          ([prepared]) => {
            const error = authorize.authorize(prepared);
            if (error) {
              options.respond(false, undefined, error);
              return undefined;
            }
            return consume();
          },
          {
            assertCurrent: authorize.assertCurrent,
          },
        );
      },
    };
  };
  return {
    "question.request": async (options) => {
      const { params, respond, context, client } = options;
      if (!assertValidParams(params, validateQuestionRequestParams, "question.request", respond)) {
        return;
      }
      let request = params;
      const storeBound = request.questions.some((question) => question.secretStore);
      const desktop = request.questions.find((question) => question.desktop)?.desktop;
      const authority = readGatewayRequestMutationAuthority(options);
      authority.assertCurrent();
      const narrow = usesOwnRunQuestionAccess(client);
      let sessionAccess: QuestionSessionAccess | undefined;
      let producer: Awaited<ReturnType<typeof prepareQuestionProducer>>;
      let accepted = false;
      const requiresSharing = () =>
        !isGatewayAdmin(client) && hasOperatorBoundary(client, context.getRuntimeConfig());
      // Store-bound questions end in a secret-store write on resolve. Without
      // this gate any operator.questions client could mint and self-answer one,
      // bypassing the operator.admin requirement on secrets.store.set.
      if (storeBound && !isGatewayAdmin(client)) {
        respondError(
          respond,
          ErrorCodes.INVALID_REQUEST,
          "secret store questions require an operator.admin client",
        );
        return;
      }
      const identity = client?.internal?.agentRuntimeIdentity;
      const validateAuthority = context.validateAgentRuntimeApprovalAuthority;
      if ((storeBound || desktop || narrow) && (!identity || !validateAuthority)) {
        respondError(
          respond,
          ErrorCodes.INVALID_REQUEST,
          storeBound
            ? "secret store questions require trusted agent runtime authority"
            : "question creation requires trusted agent runtime authority",
        );
        return;
      }
      // Capture the admitted identity privately, not the caller's correlation fields.
      // Revalidate this exact claim even if another execution reuses its runId.
      const requester = identity ? structuredClone(identity) : undefined;
      const operatorAuthority = client?.internal?.operatorRunAuthority;
      const isRequesterActive =
        requester && validateAuthority
          ? () => {
              try {
                sessionAccess?.assertSourceCurrent();
                return validateAuthority(requester);
              } catch {
                return false;
              }
            }
          : undefined;
      if (
        narrow &&
        (!operatorAuthority ||
          storeBound ||
          request.questions.some((question) => question.isSecret) ||
          isRequesterActive?.() !== true)
      ) {
        respondError(
          respond,
          ErrorCodes.INVALID_REQUEST,
          "Session-scoped questions require an ordinary question and a live agent requester.",
        );
        return;
      }
      if (requester) {
        request = {
          ...request,
          agentId: requester.agentId,
          sessionKey: requester.sessionKey,
          runId: requester.operationalRunInstance.runId,
        };
      }
      try {
        const requestedSession = request.sessionKey
          ? resolveRequestedSessionAgentId(
              context.getRuntimeConfig(),
              request.sessionKey,
              request.agentId,
            )
          : undefined;
        if (requestedSession && !requestedSession.ok) {
          respond(false, undefined, requestedSession.error);
          return;
        }
        // Every question is a retained producer, including secret and sessionless prompts.
        // Admission failures must not enter the optional session-facts fallback below.
        producer = await prepareQuestionProducer(
          options,
          requestedSession?.ok ? requestedSession.agentId : request.agentId,
        );
        const questions = await normalizeQuestions(request, authority.assertCurrent);
        if (narrow && operatorAuthority) {
          assertAdmittedRunOperatorAuthority(operatorAuthority);
        }
        if (narrow && requestedSession?.ok) {
          // Starting a prompt retains the admitted producer's agent ceiling.
          const agentError = authorizeGatewaySessionCreation({
            cfg: context.getRuntimeConfig(),
            ...(producer ? { authority: producer.authority } : { client }),
            agentId: requestedSession.agentId,
          });
          if (agentError) {
            respond(false, undefined, agentError);
            return;
          }
        }
        const sessionKey =
          request.sessionKey && requestedSession?.ok
            ? resolveStoredSessionKeyForAgentStore({
                cfg: context.getRuntimeConfig(),
                agentId: requestedSession.agentId,
                sessionKey: request.sessionKey,
              })
            : undefined;
        if (desktop) {
          // Admit the presentation target before entering the synchronous question
          // snapshot. Existing attachment/placement owners retain desktop authority.
          if (!requester || isRequesterActive?.() !== true) {
            throw new QuestionRequestValidationError("Desktop handoffs require a live agent task.");
          }
          const service = context.workerEnvironmentService;
          const environmentId = desktop.source.environmentId;
          const attachment = service?.findSessionAttachment(requester);
          let ownerEpoch: number | undefined;
          if (attachment?.environmentId === environmentId) {
            service?.assertSessionAttachment(attachment);
            ownerEpoch = attachment.ownerEpoch;
          } else if (
            requester.delegatedAuthority.kind === "worker" &&
            requester.delegatedAuthority.turnClaim.owner.environmentId === environmentId
          ) {
            ownerEpoch = requester.delegatedAuthority.turnClaim.owner.ownerEpoch;
          } else {
            const run = getAgentRunContext(requester.operationalRunInstance.runId);
            if (
              run?.agentId === requester.agentId &&
              run.sessionKey === requester.sessionKey &&
              run.sessionId
            ) {
              const placements = await context.workerSessionPlacementService?.getManyAsync?.([
                run.sessionId,
              ]);
              const placement = placements?.get(run.sessionId);
              if (
                placement?.state === "active" &&
                placement.agentId === requester.agentId &&
                placement.sessionKey === sessionKey &&
                placement.environmentId === environmentId
              ) {
                ownerEpoch = placement.activeOwnerEpoch;
              }
            }
          }
          authority.assertCurrent();
          const environment = service?.get(environmentId);
          if (
            ownerEpoch === undefined ||
            environment?.ownerEpoch !== ownerEpoch ||
            !environment.desktopAvailable
          ) {
            throw new QuestionRequestValidationError(
              "The required desktop must be attached to or running this task.",
            );
          }
        }
        const create = (prepared?: PreparedQuestionSession) => {
          if (sessionKey && requiresSharing()) {
            const authorizationError = prepared?.authorizeMutation(client);
            if (!prepared?.target || authorizationError) {
              respond(
                false,
                undefined,
                authorizationError ?? errorShape(ErrorCodes.FORBIDDEN, "Session is unavailable."),
              );
              return;
            }
          }
          if (narrow) {
            authority.assertCurrent();
            if (!sessionAccess || !prepared?.canAccess(client, true, sessionAccess)) {
              respondError(
                respond,
                ErrorCodes.FORBIDDEN,
                "Session-scoped questions require your own materialized ordinary session.",
              );
              return;
            }
          }
          const broadcastQuestion = (
            event: string,
            payload: unknown,
            observation: QuestionObservation | null,
            current: PreparedQuestionSession | undefined,
            expectedRecord?: QuestionRecord,
          ) => {
            const scoped =
              sessionKey && isNamedOperatorRoleEnforcementEnabled(context.getRuntimeConfig())
                ? {
                    sessionKeys: [sessionKey],
                    ...(requestedSession?.ok ? { agentId: requestedSession.agentId } : {}),
                  }
                : undefined;
            let publishing = true;
            const retained = questionBroadcastOptions({
              observation,
              prepared: current,
              expectedRecord,
              cfg: context.getRuntimeConfig(),
              isPublishing: () => publishing,
            });
            try {
              if (scoped || retained) {
                context.broadcast(event, payload, { ...scoped, ...retained });
              } else {
                context.broadcast(event, payload);
              }
            } finally {
              publishing = false;
            }
          };
          // Preparation yielded; every caller must still own this initial mutation.
          authority.assertCurrent();
          // The manager awaits returned promises while its public callback type stays void.
          const managerRequest = {
            ...(request.id ? { id: request.id } : {}),
            message: request.message,
            questions,
            ...(requestedSession?.ok
              ? { agentId: requestedSession.agentId }
              : request.agentId
                ? { agentId: request.agentId }
                : {}),
            ...(sessionKey ? { sessionKey } : {}),
            ...(request.runId ? { runId: request.runId } : {}),
            timeoutMs: request.timeoutMs ?? DEFAULT_QUESTION_TIMEOUT_MS,
            isRequesterActive,
            requesterLifetime: producer && {
              signal: producer.authority.signal,
              release: producer.release,
            },
            sessionAccess,
            requesterRun: requester?.operationalRunInstance,
            registerHumanInputWait:
              requester && isRequesterActive
                ? (isPending: () => boolean) =>
                    registerActiveEmbeddedRunHumanInputWait(requester.delegatedAuthority, isPending)
                : undefined,
            onResolved: async (event: QuestionResolvedEvent, observation: QuestionObservation) => {
              handleQuestionChannelResolved(event);
              let consumed = false;
              try {
                await withPreparedQuestionSessions(
                  options,
                  [
                    {
                      ...observation.record,
                      sessionAccess: observation.sessionAccess,
                    },
                  ],
                  ([current]) => {
                    consumed = true;
                    if (!observation.isCurrent()) {
                      return;
                    }
                    broadcastQuestion("question.resolved", event, observation, current);
                  },
                  {
                    assertCurrent: () => {
                      if (!observation.isCurrent()) {
                        throw new Error("Question publication owner retired");
                      }
                    },
                  },
                );
              } catch (error) {
                if (consumed || !observation.isCurrent()) {
                  throw error;
                }
                // A failed optional read grants no narrow access. Publish only to
                // recipients the sharing owner admits with unknown session facts.
                broadcastQuestion("question.resolved", event, observation, undefined);
              }
            },
          };
          const record = manager.request(managerRequest);
          accepted = true;
          handleQuestionChannelRequested(record, scheduler);
          broadcastQuestion(
            "question.requested",
            record,
            manager.observe(record.id, record),
            prepared,
            record,
          );
          respond(true, { id: record.id, expiresAtMs: record.expiresAtMs }, undefined);
        };
        if (sessionKey && requestedSession?.ok) {
          let consumed = false;
          try {
            await withQuestionSessionAccess(
              options,
              sessionKey,
              requestedSession.agentId,
              (access, prepared) => {
                consumed = true;
                sessionAccess = request.questions.some(
                  (question) => question.isSecret || question.secretStore,
                )
                  ? undefined
                  : access;
                try {
                  return create(prepared);
                } finally {
                  if (!sessionAccess) {
                    access?.release();
                  }
                }
              },
              {
                assertCurrent: authority.assertCurrent,
                operatorAuthority: producer?.authority,
              },
            );
          } catch (error) {
            // Broad/system workflows do not acquire narrow grants when optional facts fail.
            // A required sharing check or a started mutation cannot use this outcome.
            if (consumed || narrow || requiresSharing()) {
              throw error;
            }
            create();
          }
        } else {
          create();
        }
      } catch (error) {
        if (error instanceof OperatorRefusalError) {
          respondError(respond, ErrorCodes.FORBIDDEN, error.message);
          return;
        }
        if (error instanceof QuestionRequestValidationError) {
          respondError(respond, ErrorCodes.INVALID_REQUEST, error.message);
          return;
        }
        if (!managerError(error, respond)) {
          if (storeBound) {
            respondError(
              respond,
              ErrorCodes.UNAVAILABLE,
              "Secret store entry metadata is unavailable.",
            );
            return;
          }
          throw error;
        }
      } finally {
        if (!accepted) {
          sessionAccess?.release();
          producer?.release();
        }
      }
    },
    "question.waitAnswer": async (options) => {
      const { params, respond } = options;
      if (
        !assertValidParams(params, validateQuestionWaitAnswerParams, "question.waitAnswer", respond)
      ) {
        return;
      }
      const request = params;
      try {
        const selected = prepareSelectedQuestion(options, request.id, "read");
        if (!selected) {
          return;
        }
        const waiting = await selected.withCurrent(() => ({
          // Register without yielding between final authorization and the exact-entry waiter.
          answer: manager.waitAnswer(request.id, request.timeoutMs, request.includeResolutionId),
        }));
        if (!waiting) {
          return;
        }
        const answer = await waiting.answer;
        await selected.withCurrent(() => {
          respond(true, answer, undefined);
        });
      } catch (error) {
        if (!managerError(error, respond)) {
          throw error;
        }
      }
    },
    "question.resolve": async (options) => {
      const { params, respond, client } = options;
      if (!assertValidParams(params, validateQuestionResolveParams, "question.resolve", respond)) {
        return;
      }
      const request = params;
      try {
        const selected = prepareSelectedQuestion(options, request.id, "mutate");
        if (!selected) {
          return;
        }
        const { question, observation, authorize } = selected;
        let reload: { name: string; result: ReturnType<QuestionManager["resolve"]> } | undefined;
        let save: Promise<void> | undefined;
        await selected.withCurrent(() => {
          if ("cancel" in request) {
            authorize.assertCurrent();
            // Only an accepted chat.send can label a cancellation as replacement input.
            const resolvedBy =
              request.resolvedBy === QUESTION_COMPOSER_REPLACEMENT ? undefined : request.resolvedBy;
            respond(true, manager.cancel(request.id, resolvedBy), undefined);
            return;
          }
          const secretQuestion = question.questions[0];
          const binding = secretQuestion?.secretStore;
          if (!binding) {
            if (request.secretStoreAllowedHosts !== undefined) {
              respondError(
                respond,
                ErrorCodes.INVALID_REQUEST,
                "Secret store allowed hosts require a store-bound question.",
              );
              return;
            }
            authorize.assertCurrent();
            respond(
              true,
              manager.resolve(request.id, request.answers, request.resolvedBy, {
                resolutionId: request.resolutionId,
              }),
              undefined,
            );
            return;
          }
          const submittedAnswers = request.answers.answers;
          const values = Object.hasOwn(submittedAnswers, secretQuestion.questionId)
            ? submittedAnswers[secretQuestion.questionId]
            : undefined;
          const value = values?.[0];
          if (
            Object.keys(submittedAnswers).length !== 1 ||
            values?.length !== 1 ||
            value === undefined
          ) {
            respondError(
              respond,
              ErrorCodes.INVALID_REQUEST,
              `question '${secretQuestion.questionId}' requires exactly one secret value`,
            );
            return;
          }
          registerSecretValueForRedaction(value);
          const allowedHosts = request.secretStoreAllowedHosts ?? binding.allowedHosts;
          save = (async () => {
            let saved = false;
            let authority: Awaited<ReturnType<typeof prepareQuestionCommitAuthority>> | undefined;
            try {
              const currentAuthority = await prepareQuestionCommitAuthority(
                options,
                observation,
                request.id,
              );
              authority = currentAuthority;
              // Only the synthetic marker enters state, fanout, and waiting agents.
              const result = await manager.resolveWithCommit(
                request.id,
                { answers: { [secretQuestion.questionId]: ["stored"] } },
                request.resolvedBy,
                {
                  resolutionId: request.resolutionId,
                  commit: async (assertQuestionCurrent) => {
                    await storeWriteService.write({
                      name: binding.name,
                      value,
                      kind: "secret",
                      ...(allowedHosts !== undefined ? { allowedHosts } : {}),
                      updatedBy: storeWriteService.resolveUpdatedBy(client),
                      assertCurrent: () => {
                        currentAuthority.assertCurrent();
                        assertQuestionCurrent();
                      },
                    });
                    saved = true;
                  },
                },
              );
              currentAuthority.assertCurrent();
              reload = { name: binding.name, result };
            } catch (error) {
              if (!saved && managerError(error, respond)) {
                return;
              }
              respondError(
                respond,
                !saved && error instanceof SecretStoreValidationError
                  ? ErrorCodes.INVALID_REQUEST
                  : ErrorCodes.UNAVAILABLE,
                saved
                  ? "Secret store entry was saved, but runtime refresh failed. Resolve provider errors and retry secrets.reload; do not resubmit this answer."
                  : error instanceof SecretStoreValidationError
                    ? error.message
                    : "Secret store entry could not be saved.",
              );
            } finally {
              authority?.release();
            }
          })();
        });
        await save;
        if (reload) {
          try {
            await storeWriteService.reloadReference(reload.name);
            respond(true, reload.result, undefined);
          } catch {
            respondError(
              respond,
              ErrorCodes.UNAVAILABLE,
              "Secret store entry was saved, but runtime refresh failed. Resolve provider errors and retry secrets.reload; do not resubmit this answer.",
            );
          }
        }
      } catch (error) {
        if (!managerError(error, respond)) {
          throw error;
        }
      }
    },
    "question.get": async (options) => {
      const { params, respond } = options;
      if (!assertValidParams(params, validateQuestionGetParams, "question.get", respond)) {
        return;
      }
      const selected = prepareSelectedQuestion(options, params.id, "read");
      if (!selected) {
        return;
      }
      await selected
        .withCurrent(() => {
          respond(
            true,
            {
              question: questionForClient(
                selected.observation!.record,
                options.client?.connect?.caps,
              ),
            },
            undefined,
          );
        })
        .catch((error: unknown) => {
          if (!managerError(error, respond)) {
            throw error;
          }
        });
    },
    "question.list": async (options) => {
      const { params, respond } = options;
      if (!assertValidParams(params, validateQuestionListParams, "question.list", respond)) {
        return;
      }
      readGatewayRequestMutationAuthority(options).assertCurrent();
      const records = manager
        .list(
          usesOwnRunQuestionAccess(options.client)
            ? (question) => canSelectQuestion(manager, question.id, options.client)
            : undefined,
        )
        .map((question) => {
          const observation = manager.observe(question.id, question);
          return {
            question,
            observation,
            authorize: prepareQuestionAuthorization(options, observation, question.id, "read"),
          };
        });
      await withPreparedQuestionSessions(
        options,
        records.map(({ authorize }) => authorize.target),
        (prepared) => {
          const questions = records.flatMap(({ question, observation, authorize }, index) =>
            observation?.record === question &&
            question.status === "pending" &&
            !authorize.authorize(prepared[index])
              ? [questionForClient(question, options.client?.connect?.caps)]
              : [],
          );
          respond(true, { questions }, undefined);
        },
        { assertCurrent: readGatewayRequestMutationAuthority(options).assertCurrent },
      );
    },
  };
}

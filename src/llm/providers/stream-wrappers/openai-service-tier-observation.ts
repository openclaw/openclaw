import { responsesServiceTierObserver } from "@openclaw/ai/internal/openai";
import type { StreamFn } from "@openclaw/llm-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { ModelServiceTierObservation } from "../../../agents/prepared-model-runtime-auth.js";
import { createSubsystemLogger } from "../../../logging/subsystem.js";
import { supportsOpenAIResponsesFastMode } from "../openai-fast-mode.js";

const log = createSubsystemLogger("llm/providers/stream-wrappers");

type TierRecovery = { rejections: number; until: number; remaining: number };
// A rejection describes the account/model route, not one run: later turns and rebuilt worker
// wrappers share the cooldown instead of paying for the same rejection again. Profile ids are
// per auth store, so the store scope is part of the account identity.
const routeRecoveries = new Map<string, TierRecovery>();
const MAX_ROUTE_RECOVERIES = 256;

/** Account observations remain hints; explicit rejections also cool down the route. */
export function createOpenAIServiceTierObservationWrapper(
  underlying: StreamFn,
  recordObservation: (
    model: Parameters<StreamFn>[0],
    observation: Pick<ModelServiceTierObservation, "requestedTier" | "responseTier">,
  ) => boolean,
  attribution: { runId: string; sessionId: string; authScope: string; accountRoute: string },
  allowedTiers?: readonly string[],
): StreamFn {
  return (model, context, options) => {
    if (model.api !== "openai-responses" || !supportsOpenAIResponsesFastMode(model)) {
      return underlying(model, context, options);
    }
    const route = JSON.stringify([
      attribution.authScope,
      attribution.accountRoute,
      model.id,
      model.api,
      model.baseUrl,
    ]);
    let recovery = routeRecoveries.get(route);
    if (!recovery) {
      // Forgotten cooldowns only mean those routes probe Ultrafast again.
      if (routeRecoveries.size >= MAX_ROUTE_RECOVERIES) {
        routeRecoveries.clear();
      }
      recovery = { rejections: 0, until: 0, remaining: 0 };
      routeRecoveries.set(route, recovery);
    }
    let rejectedTier: string | undefined;
    const observedOptions = { ...options };
    if (
      recovery.remaining > 0 &&
      Date.now() < recovery.until &&
      (!allowedTiers || (allowedTiers.includes("ultrafast") && allowedTiers.includes("priority")))
    ) {
      recovery.remaining--;
      observedOptions.onPayload = async (payload, payloadModel) => {
        const replacement = await options?.onPayload?.(payload, payloadModel);
        const request = replacement ?? payload;
        if (isRecord(request) && request.service_tier === "ultrafast") {
          rejectedTier = "ultrafast";
          request.service_tier = "priority";
        }
        return replacement;
      };
    }
    const previous = options && responsesServiceTierObserver.get(options);
    responsesServiceTierObserver.set(observedOptions, (observation) => {
      previous?.(observation);
      if (!options?.signal?.aborted && observation.requestedTier === "ultrafast") {
        if (observation.rejected) {
          recovery.rejections++;
          if (recovery.rejections >= 2) {
            recovery.until = Date.now() + 10 * 60_000;
            recovery.remaining = 20;
          }
        } else {
          recovery.rejections = 0;
          recovery.until = 0;
          recovery.remaining = 0;
        }
      }
      // Retain the selected tier across both recovery retries and cooldown calls.
      if (observation.rejected) {
        rejectedTier ??= observation.requestedTier;
      }
      const requestedTier = rejectedTier ?? observation.requestedTier;
      if (requestedTier !== "ultrafast" && requestedTier !== "priority") {
        return;
      }
      const responseTier = observation.rejected ? undefined : observation.responseTier;
      // OpenAI can report Fast as "fast" even though the request uses "priority".
      if (requestedTier === "priority" && responseTier === "fast") {
        return;
      }
      const changed = recordObservation(model, { requestedTier, responseTier });
      if (requestedTier !== responseTier) {
        log[changed ? "info" : "debug"](
          `OpenAI ${requestedTier} requested; ${responseTier ? `served as ${responseTier}` : "rejected"} for the selected account/model route.`,
          {
            ...attribution,
            model: model.id,
            provider: model.provider,
            requestedTier,
            wireRequestedTier: observation.requestedTier,
            responseTier,
            requestId: options?.requestId,
            ...(!observation.rejected && {
              responseId: observation.responseId,
              responseModel: observation.responseModel,
              inputTokens: observation.inputTokens,
              cachedTokens: observation.cachedTokens,
            }),
          },
        );
      }
    });
    return underlying(model, context, observedOptions);
  };
}

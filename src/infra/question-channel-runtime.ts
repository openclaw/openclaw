import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { createQuestionChannelRuntime } from "./question-channel-runtime-internal.js";

const log = createSubsystemLogger("gateway/questions");
const questionChannelRuntime = resolveGlobalSingleton(
  Symbol.for("openclaw.questionChannelRuntime"),
  () =>
    createQuestionChannelRuntime({
      onFinalizeError: (error, questionId, deliveryId) => {
        log.warn(`question message finalization failed id=${questionId} delivery=${deliveryId}`, {
          error: String(error),
        });
      },
    }),
  (runtime) => runtime.clear(),
);

export const handleQuestionChannelRequested = questionChannelRuntime.handleRequested;
export const handleQuestionChannelResolved = questionChannelRuntime.handleResolved;
export const runWithQuestionChannelDeliveries = questionChannelRuntime.runWithDeliveries;
export const registerQuestionChannelDelivery = questionChannelRuntime.registerDelivery;
export const retireQuestionChannelGateway = questionChannelRuntime.retireGateway;

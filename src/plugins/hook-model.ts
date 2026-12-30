import { AsyncLocalStorage } from "node:async_hooks";
import { withoutIncognitoLlmContent } from "./hook-agent-observations.js";
import type {
  HookContext,
  HookEvent,
  HookResult,
  ModifyingHookPolicy,
} from "./hook-runner-types.js";

type Policy = "before_model_request";
type Observation = "model_call_started" | "model_call_ended" | "llm_input" | "llm_output";

const modelRequestPolicy = new AsyncLocalStorage<true>();
export const isInsideModelRequestPolicy = () => modelRequestPolicy.getStore() === true;

export function createModelHookBindings(
  bindPolicy: (
    name: Policy,
    policy: ModifyingHookPolicy<Policy>,
  ) => (
    event: HookEvent<Policy>,
    ctx: HookContext<Policy>,
  ) => Promise<HookResult<Policy> | undefined>,
  bindObservation: <K extends Observation>(
    name: K,
  ) => (event: HookEvent<K>, ctx: HookContext<K>) => Promise<void>,
) {
  const runPolicy = bindPolicy("before_model_request", {
    eventForHandler: (event, result) => (result ? { ...event, payload: result.payload } : event),
    mergeResults: (_previous, next) => next,
  });
  return {
    runModelCallStarted: bindObservation("model_call_started"),
    runModelCallEnded: bindObservation("model_call_ended"),
    runBeforeModelRequest: (...args: Parameters<typeof runPolicy>) =>
      modelRequestPolicy.run(true, () => runPolicy(...args)),
    runLlmInput: withoutIncognitoLlmContent(bindObservation("llm_input")),
    runLlmOutput: withoutIncognitoLlmContent(bindObservation("llm_output")),
  };
}

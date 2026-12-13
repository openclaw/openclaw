import {
  recordResponsesContinuationState,
  resolveResponsesContinuationRequest,
  responsesContinuationConnectionIdentity,
  type HttpContinuationIdentity,
  type ResponsesContinuationRequest,
  type ResponsesContinuationState,
} from "./openai-responses-continuation.js";

type ContinuationResponse = Parameters<typeof recordResponsesContinuationState>[2];

export class PersistentResponsesTurn {
  #identity?: string;
  #previous?: ResponsesContinuationState;
  #replay?: readonly unknown[];

  prepare(
    params: HttpContinuationIdentity & {
      request: ResponsesContinuationRequest;
      resumingTool: boolean;
    },
  ) {
    const identity = responsesContinuationConnectionIdentity(params);
    const previous = this.#previous;
    const { request, continuationStatus } = resolveResponsesContinuationRequest(
      previous && params.resumingTool
        ? {
            ...previous,
            lastRequest: { ...previous.lastRequest, service_tier: params.request.service_tier },
          }
        : previous,
      params.request,
    );
    if (
      (this.#identity !== undefined && this.#identity !== identity) ||
      ((this.#identity !== undefined || params.resumingTool) && continuationStatus !== "continued")
    ) {
      throw new Error(
        "Persistent lost the response chain. Check completed tool actions before starting another turn.",
      );
    }
    this.#identity = identity;
    this.#previous = undefined;
    const replay = this.#replay ? [...this.#replay, ...(request.input ?? [])] : undefined;
    const wire = replay ? { ...params.request, input: replay } : request;
    return {
      // On the first request the session may already have a validated stored prefix.
      request: previous ? wire : undefined,
      commit: (response: ContinuationResponse) => {
        this.#previous = recordResponsesContinuationState(previous, params.request, response, true);
        const stored = params.request.store === true && response.store === true;
        this.#replay = stored
          ? undefined
          : [...(replay ?? params.request.input ?? []), ...response.output];
        return stored;
      },
    };
  }
}

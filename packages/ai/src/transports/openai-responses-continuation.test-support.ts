import type { SdkResponse } from "./openai-responses-sdk.test-support.js";
import { completedResponse } from "./openai-stream-cases.test-support.js";

export function completedEvent(responseId: string, content: string) {
  const output = [
    {
      id: `msg_${responseId}`,
      type: "message",
      status: "completed",
      content: [
        {
          annotations: [
            {
              type: "url_citation",
              url: "https://example.test/source",
              title: "source",
              start_index: 0,
              end_index: content.length,
            },
          ],
          logprobs: [{ token: content, logprob: -0.1, bytes: [], top_logprobs: [] }],
          text: content,
          type: "output_text",
        },
      ],
      role: "assistant",
    },
  ];
  return completedResponse(responseId, output, {
    usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 },
  });
}

export function sdkCompletion(responseId: string, content: string): SdkResponse {
  return sdkEvents(completedEvent(responseId, content));
}

/** A completion without url_citation, for tool-flow tests whose replies cite nothing. */
export function sdkUncitedCompletion(responseId: string, content: string): SdkResponse {
  const event = completedEvent(responseId, content);
  for (const item of event.response.output) {
    for (const part of item.content) {
      part.annotations = [];
    }
  }
  return sdkEvents(event);
}

export function sdkEvents(...events: Array<Record<string, unknown>>): SdkResponse {
  return {
    data: (async function* () {
      yield* events;
    })(),
    response: new Response(null, { status: 200 }),
  };
}

export function sdkRateLimited(responseId: string): SdkResponse {
  return sdkEvents(
    { type: "response.created", response: { id: responseId, status: "in_progress", output: [] } },
    {
      type: "response.failed",
      response: {
        id: responseId,
        status: "failed",
        output: [],
        error: { code: "rate_limit_exceeded", message: "Rate limit reached. Try again in 1s." },
      },
    },
  );
}

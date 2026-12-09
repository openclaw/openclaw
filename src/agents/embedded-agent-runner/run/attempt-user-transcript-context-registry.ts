import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { readMessageClientSources } from "../../../chat/message-client-source.js";
import { readTranscriptSenderIdentity } from "../../../chat/sender-identity.js";
import type { AgentMessage } from "../../runtime/index.js";
import type { UserTranscriptContext } from "./attempt-llm-boundary.types.js";

/** Retains attempt-local runtime-to-transcript pairs across queued user turns. */
export function createUserTranscriptContextRegistry() {
  const contexts: UserTranscriptContext[] = [];

  const upsert = (
    runtimeMessage: AgentMessage,
    transcriptMessage: AgentMessage,
    recorder?: UserTranscriptContext["recorder"],
  ) => {
    const context = { runtimeMessage, transcriptMessage, ...(recorder ? { recorder } : {}) };
    const existingIndex = contexts.findIndex(
      (candidate) => candidate.runtimeMessage === runtimeMessage,
    );
    if (existingIndex === -1) {
      contexts.push(context);
    } else {
      contexts[existingIndex] = context;
    }
  };

  return {
    clear: () => {
      contexts.length = 0;
    },
    list: (
      latestRuntimeMessage?: AgentMessage,
      latestTranscriptMessage?: AgentMessage,
      recorder?: UserTranscriptContext["recorder"],
      runtimeMessages?: readonly AgentMessage[],
    ) => {
      if (latestRuntimeMessage && latestTranscriptMessage) {
        upsert(latestRuntimeMessage, latestTranscriptMessage, recorder);
      }
      if (runtimeMessages) {
        // Native replay can adopt a durable input without appending, and prompt
        // projection can replace its runtime object. Only rebind transcript facts
        // already owned by this attempt; never infer authority from prompt bytes.
        const transcripts = new Set(contexts.map(({ transcriptMessage }) => transcriptMessage));
        if (latestTranscriptMessage) {
          transcripts.add(latestTranscriptMessage);
        }
        const bindings = new Map<string, { transcriptMessage: AgentMessage; facts: string }>();
        const ambiguousKeys = new Set<string>();
        for (const transcriptMessage of transcripts) {
          if (transcriptMessage.role !== "user") {
            continue;
          }
          const key = Reflect.get(transcriptMessage, "idempotencyKey");
          if (typeof key !== "string" || !key) {
            continue;
          }
          const canonical = asOptionalRecord(transcriptMessage);
          const metadata = asOptionalRecord(canonical?.["__openclaw"]);
          // Prompt-projection updates may replace a canonical object for the same
          // durable row. Its accepted identity facts must remain unchanged.
          const facts = JSON.stringify([
            canonical?.display === false,
            asOptionalRecord(canonical?.provenance)?.kind,
            metadata?.senderId,
            readTranscriptSenderIdentity(metadata?.senderIdentity),
            readMessageClientSources(transcriptMessage),
          ]);
          const existing = bindings.get(key);
          if (existing && existing.facts !== facts) {
            ambiguousKeys.add(key);
          } else {
            bindings.set(key, { transcriptMessage, facts });
          }
        }
        for (const [key, { transcriptMessage }] of bindings) {
          const matches = runtimeMessages.filter(
            (message) => message.role === "user" && Reflect.get(message, "idempotencyKey") === key,
          );
          // Ambiguous runtime rows cannot acquire a canonical author's binding.
          if (matches.length !== 1) {
            ambiguousKeys.add(key);
          }
          const runtimeMessage = matches[0];
          if (runtimeMessage && !ambiguousKeys.has(key)) {
            upsert(
              runtimeMessage,
              transcriptMessage,
              contexts.find((context) => context.transcriptMessage === transcriptMessage)
                ?.recorder ??
                (transcriptMessage === latestTranscriptMessage ? recorder : undefined),
            );
          }
        }
        return contexts.filter(
          ({ transcriptMessage }) =>
            !ambiguousKeys.has(Reflect.get(transcriptMessage, "idempotencyKey")),
        );
      }
      return contexts as readonly UserTranscriptContext[];
    },
    record: upsert,
  };
}

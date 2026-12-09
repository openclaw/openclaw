import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { isNativeAppUiClient } from "../../../../packages/gateway-protocol/src/client-info.js";
import { readMessageClientSources } from "../../../chat/message-client-source.js";
import { readTranscriptSenderIdentity } from "../../../chat/sender-identity.js";
import type { PluginHookAcceptedInputAuthors } from "../../../plugins/hook-types.js";
import type { UserTurnTranscriptRecorder } from "../../../sessions/user-turn-transcript.types.js";
import type { AgentMessage } from "../../runtime/index.js";
import type { UserTranscriptContext } from "./attempt-llm-boundary.types.js";
import { createUserTranscriptContextRegistry } from "./attempt-user-transcript-context-registry.js";

/**
 * The attempt's existing recorder-backed pairs own attribution. Runtime metadata,
 * prompt text and the latest connection cannot replace an accepted input's author.
 */
export function projectAgentEndInputAuthors(
  messages: readonly unknown[],
  contexts: readonly UserTranscriptContext[] | undefined,
): PluginHookAcceptedInputAuthors {
  const present = new Set(messages);
  const inputs: PluginHookAcceptedInputAuthors["inputs"][number][] = [];
  for (const { runtimeMessage, transcriptMessage } of contexts ?? []) {
    if (
      !present.has(runtimeMessage) ||
      runtimeMessage.role !== "user" ||
      transcriptMessage.role !== "user"
    ) {
      continue;
    }
    const canonical = asOptionalRecord(transcriptMessage);
    const provenance = asOptionalRecord(canonical?.provenance);
    if (canonical?.display === false || (provenance && provenance.kind !== "external_user")) {
      continue;
    }
    const metadata = asOptionalRecord(canonical?.["__openclaw"]);
    if (!readMessageClientSources(transcriptMessage).some(isNativeAppUiClient)) {
      continue;
    }
    const identity = readTranscriptSenderIdentity(metadata?.senderIdentity);
    const author =
      identity?.type === "profile" && identity.id === metadata?.senderId
        ? Object.freeze({ type: "profile" as const, id: identity.id })
        : null;
    inputs.push({ message: runtimeMessage, author });
  }
  return { version: 1, inputs };
}

/**
 * The embedded attempt's agent_end projection. A follow-up-policy or replayed input is
 * admitted (persisted) before its attempt opens and is adopted by idempotency key without
 * an append, so the attempt's recorder row has no runtime pair until the registry's
 * native replay rebinding sees the settled snapshot.
 */
export function projectEmbeddedAgentEndInputAuthors(
  messagesSnapshot: readonly AgentMessage[],
  getUserTranscriptContexts:
    | ((runtimeMessages?: readonly AgentMessage[]) => readonly UserTranscriptContext[] | undefined)
    | undefined,
): PluginHookAcceptedInputAuthors {
  return projectAgentEndInputAuthors(
    messagesSnapshot,
    getUserTranscriptContexts?.(messagesSnapshot),
  );
}

/**
 * Plugin harnesses (Codex app-server, Agents API) have no embedded attempt registry.
 * Pair the run's foreground and accepted steering rows with keyed runtime messages through
 * the registry's native replay rebinding; keyless, ambiguous or absent rows project
 * no input, so the consumer keeps its existing refusal.
 */
export function projectAgentHarnessEndInputAuthors(
  messages: readonly unknown[],
  recorder: Pick<UserTurnTranscriptRecorder, "getPersistedMessage"> | undefined,
  acceptedSteeringRecorders: Iterable<Pick<UserTurnTranscriptRecorder, "getPersistedMessage">> = [],
): PluginHookAcceptedInputAuthors {
  const registry = createUserTranscriptContextRegistry();
  // Seed every accepted row before rebinding so conflicting admissions with the
  // same key are refused together, rather than letting the latest author win.
  for (const source of new Set([recorder, ...acceptedSteeringRecorders])) {
    const transcriptMessage = source?.getPersistedMessage?.();
    if (transcriptMessage) {
      registry.record(transcriptMessage, transcriptMessage);
    }
  }
  return projectAgentEndInputAuthors(
    messages,
    registry.list(undefined, undefined, undefined, messages as readonly AgentMessage[]),
  );
}

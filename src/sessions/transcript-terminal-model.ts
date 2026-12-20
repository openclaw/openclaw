import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { isTranscriptArtifactProvider } from "../../packages/agent-core/src/harness/session/transcript-model.js";
import { projectSessionDisplayMessage } from "../gateway/session-display-projection.js";
import {
  isProgressCardRefreshInputProvenance,
  normalizeInputProvenance,
} from "./input-provenance.js";
import { readSessionTranscriptRunId } from "./transcript-events.js";

export type SessionTranscriptTerminalModel = {
  runId: string;
  modelProvider: string;
  model: string;
};

export function readSessionTranscriptTerminalModel(
  event: unknown,
): SessionTranscriptTerminalModel | null {
  const message = asOptionalRecord(asOptionalRecord(event)?.message);
  const runId = readSessionTranscriptRunId(message);
  return message &&
    runId &&
    (message.stopReason === "stop" || message.stopReason === "length") &&
    message.display !== false &&
    projectSessionDisplayMessage(message, { view: "model-context" })?.role === "assistant" &&
    typeof message.provider === "string" &&
    !isTranscriptArtifactProvider(message.provider) &&
    typeof message.model === "string"
    ? { runId, modelProvider: message.provider, model: message.model }
    : null;
}

export function isSessionTranscriptModelArtifact(value: unknown): boolean {
  const message = asOptionalRecord(value);
  return Boolean(
    message &&
    (isTranscriptArtifactProvider(message.provider) ||
      (message.excludeFromContext === true &&
        asOptionalRecord(message["__openclaw"])?.contextFreeCommand === true)),
  );
}

export function readSessionTranscriptTerminalModelFromTail(
  events: readonly { event: unknown }[],
  newestContiguousEventCount = events.length,
): SessionTranscriptTerminalModel | null {
  const first = events.length - newestContiguousEventCount;
  let pendingHiddenOutput = false;
  for (let index = events.length - 1; index >= first; index -= 1) {
    const event = events[index]?.event;
    const message = asOptionalRecord(asOptionalRecord(event)?.message);
    if (isSessionTranscriptModelArtifact(message)) {
      continue;
    }
    if (message?.display === false) {
      if (
        message.role === "user" &&
        !isProgressCardRefreshInputProvenance(normalizeInputProvenance(message.provenance))
      ) {
        return null;
      }
      pendingHiddenOutput = message.role !== "user";
      continue;
    }
    return pendingHiddenOutput ? null : readSessionTranscriptTerminalModel(event);
  }
  return null;
}

export function isSessionTranscriptTerminalModel(
  value: unknown,
): value is SessionTranscriptTerminalModel {
  const model = asOptionalRecord(value);
  return Boolean(
    model &&
    typeof model.runId === "string" &&
    typeof model.modelProvider === "string" &&
    !isTranscriptArtifactProvider(model.modelProvider) &&
    typeof model.model === "string",
  );
}

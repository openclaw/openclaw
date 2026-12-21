import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { isTranscriptArtifactProvider } from "../../packages/agent-core/src/harness/session/transcript-model.js";
import { projectSessionDisplayMessage } from "../gateway/session-display-projection.js";
import {
  isProgressCardRefreshInputProvenance,
  normalizeInputProvenance,
} from "./input-provenance.js";
import { readSessionTranscriptRunId } from "./transcript-events.js";
import { buildRunUserTurnIdempotencyKey } from "./user-turn-transcript.metadata.js";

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

export function progressRefreshTranscriptKey(
  value: unknown,
  previousKey?: string,
): string | undefined {
  const message = asOptionalRecord(value);
  if (message?.display !== false) {
    return undefined;
  }
  if (message.role === "user") {
    if (!isProgressCardRefreshInputProvenance(normalizeInputProvenance(message.provenance))) {
      return undefined;
    }
    const key = message.idempotencyKey ?? asOptionalRecord(message["__openclaw"])?.idempotencyKey;
    return typeof key === "string" ? key : undefined;
  }
  const runId = readSessionTranscriptRunId(message);
  return previousKey && runId && buildRunUserTurnIdempotencyKey(runId) === previousKey
    ? previousKey
    : undefined;
}

export type SessionTranscriptTerminalEvidence = {
  terminalModel: SessionTranscriptTerminalModel | null;
  refreshInputKey?: string;
};

export function projectSessionTranscriptTerminalEvidence(
  event: unknown,
  previous?: SessionTranscriptTerminalEvidence,
): SessionTranscriptTerminalEvidence | undefined {
  if (asOptionalRecord(event)?.type === "reset") {
    return { terminalModel: null };
  }
  const message = asOptionalRecord(asOptionalRecord(event)?.message);
  if (!message || isSessionTranscriptModelArtifact(message)) {
    return previous;
  }
  const refreshInputKey = progressRefreshTranscriptKey(message, previous?.refreshInputKey);
  if (refreshInputKey) {
    return previous && { terminalModel: previous.terminalModel, refreshInputKey };
  }
  return { terminalModel: readSessionTranscriptTerminalModel(event), refreshInputKey: undefined };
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
  events: readonly { event: unknown; eventSeq?: number }[],
  newestContiguousEventCount = events.length,
  resetSeq?: number,
): SessionTranscriptTerminalModel | null {
  return (
    readSessionTranscriptTerminalEvidence(events, newestContiguousEventCount, resetSeq)
      ?.terminalModel ?? null
  );
}

export function readSessionTranscriptTerminalEvidence(
  events: readonly { event: unknown; eventSeq?: number }[],
  newestContiguousEventCount = events.length,
  resetSeq?: number,
): SessionTranscriptTerminalEvidence | undefined {
  let evidence: SessionTranscriptTerminalEvidence | undefined;
  for (
    let index = Math.max(0, events.length - newestContiguousEventCount);
    index < events.length;
    index++
  ) {
    const row = events[index]!;
    if (resetSeq === undefined || (row.eventSeq !== undefined && row.eventSeq > resetSeq)) {
      evidence = projectSessionTranscriptTerminalEvidence(row.event, evidence);
    }
  }
  return evidence;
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

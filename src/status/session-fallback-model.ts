import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { resolveSelectedAndActiveModel } from "../auto-reply/model-runtime.js";
import type { SessionTranscriptBoundedMessageTailPage } from "../config/sessions/session-accessor.js";
import type { SessionTranscriptReadScope } from "../config/sessions/session-accessor.types.js";
import {
  isSessionTranscriptProjectionUnavailableError,
  SessionTranscriptStorageUnavailableError,
} from "../config/sessions/session-transcript-projection-error.js";
import type { InternalSessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { readSessionTranscriptTerminalModelFromTail } from "../sessions/transcript-terminal-model.js";
import { resolveActiveFallbackState } from "./fallback-notice-state.js";

type SessionTerminalModel = { modelProvider: string; model: string };
type SessionFallbackSource = {
  sessionEntry?: InternalSessionEntry;
  sessionScope?: Pick<SessionTranscriptReadScope, "agentId" | "sessionKey" | "storePath">;
};

type SessionFallbackParams = SessionFallbackSource & {
  selectedProvider: string;
  selectedModel: string;
  parseSelectedProvider?: boolean;
  config?: OpenClawConfig;
};

function resolveCompletedFallbackEntry(params: SessionFallbackParams) {
  const entry = params.sessionEntry;
  if (
    !params.sessionScope?.sessionKey ||
    !entry?.sessionId ||
    entry.status !== "done" ||
    !entry.lastRunId ||
    !entry.fallbackNotice
  ) {
    return undefined;
  }
  const selectedLabel = resolveSelectedAndActiveModel({
    selectedProvider: params.selectedProvider,
    selectedModel: params.selectedModel,
    parseSelectedProvider: params.parseSelectedProvider,
  }).selected.label;
  return normalizeOptionalString(entry.fallbackNotice.selectedModel) === selectedLabel
    ? { entry, scope: params.sessionScope }
    : undefined;
}

function selectCompletedFallbackModel(
  params: SessionFallbackParams,
  entry: InternalSessionEntry,
  terminalModel: SessionTerminalModel | null | undefined,
): SessionTerminalModel | undefined {
  if (!terminalModel) {
    return undefined;
  }
  const { selected, active } = resolveSelectedAndActiveModel({
    ...params,
    sessionEntry: terminalModel,
  });
  return resolveActiveFallbackState({
    selectedModelRef: selected.label,
    activeModelRef: active.label,
    config: params.config,
    state: entry,
  }).active
    ? { modelProvider: active.provider, model: active.model }
    : undefined;
}

export function readSessionFallbackModel(
  params: SessionFallbackParams & { terminalModel: SessionTerminalModel | null },
): SessionTerminalModel | undefined {
  const completed = resolveCompletedFallbackEntry(params);
  return completed
    ? selectCompletedFallbackModel(params, completed.entry, params.terminalModel)
    : undefined;
}

export async function readSessionFallbackModelAsync(
  params: SessionFallbackParams,
): Promise<SessionTerminalModel | undefined> {
  const completed = resolveCompletedFallbackEntry(params);
  if (!completed) {
    return undefined;
  }
  let terminalModel: SessionTerminalModel | undefined;
  const { readSessionTranscriptBoundedMessageTailPageAsync } =
    await import("../gateway/session-transcript-readers.js");
  try {
    const page = await readSessionTranscriptBoundedMessageTailPageAsync(
      { ...completed.scope, sessionId: completed.entry.sessionId },
      {
        maxBytes: 256 * 1024,
        maxMessages: 8,
        offset: 0,
        readOnly: true,
        includeTerminalModel: true,
      },
    );
    terminalModel = selectSessionTerminalFallbackModel(
      completed.entry,
      page.events,
      page.newestContiguousEventCount,
      page,
    );
  } catch (error) {
    if (
      !isSessionTranscriptProjectionUnavailableError(error) &&
      !(error instanceof SessionTranscriptStorageUnavailableError)
    ) {
      throw error;
    }
  }
  return selectCompletedFallbackModel(params, completed.entry, terminalModel);
}

export function selectSessionTerminalFallbackModel(
  entry: InternalSessionEntry,
  events: readonly { event: unknown; eventSeq?: number }[],
  newestContiguousEventCount?: number,
  page?: Pick<SessionTranscriptBoundedMessageTailPage, "snapshot" | "terminalModel">,
): SessionTerminalModel | undefined {
  const terminal =
    page?.terminalModel === undefined
      ? readSessionTranscriptTerminalModelFromTail(
          events,
          newestContiguousEventCount,
          page?.snapshot?.boundarySeq,
        )
      : page.terminalModel;
  return terminal && terminal.runId === entry.lastRunId
    ? { modelProvider: terminal.modelProvider, model: terminal.model }
    : undefined;
}

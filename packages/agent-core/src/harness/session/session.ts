import {
  getOpenClawSystemUpdateKind,
  isSystemPromptUpdateBoundary,
  retireRuntimeContextPromptUpdate,
} from "../../operator-messages.js";
import type { AgentMessage } from "../../types.js";
import { readConsumedBoundary } from "../compaction/compaction-details.js";
import {
  createBranchSummaryMessage,
  createCompactionSummaryMessage,
  createCustomMessage,
} from "../messages.js";
import type { SessionContext, SessionTreeEntry } from "../types.js";
import {
  isPendingBackgroundResultMessage,
  projectPlacedBackgroundResultMessage,
  readBackgroundResultPlacement,
} from "./background-result-placement.js";
import {
  collectImageOmissions,
  type ImageOmission,
  omitMessageImages,
  readImageOmissions,
} from "./image-omission.js";
import { selectResetKeptMessageFacts, type ToolPairingMessageFact } from "./tool-pairing-facts.js";
import {
  collectToolPairingMessageFact,
  hasUnsettledToolStatus,
  selectResetKeptEntries,
} from "./tool-result-pairing.js";
import { isCompletedModelReply, isTranscriptArtifactProvider } from "./transcript-model.js";

const SESSION_HISTORY_PRELUDE = Symbol.for("openclaw.sessionHistoryPrelude");

function isExcludedCustomMessage(entry: Extract<SessionTreeEntry, { type: "custom_message" }>) {
  return entry.excludeFromContext === true || entry.customType === "run-failed-before-reply";
}

function resolveSessionContextWindow(
  entries: readonly { id: string; type: string; firstKeptEntryId?: string }[],
): { boundaryIndex: number; firstKeptIndex: number } {
  const boundaryIndex = entries.findLastIndex(
    (entry) => entry.type === "reset" || entry.type === "compaction",
  );
  const firstKeptIndex = entries.findIndex(
    (entry) => entry.id === entries[boundaryIndex]?.firstKeptEntryId,
  );
  return {
    boundaryIndex,
    firstKeptIndex:
      firstKeptIndex >= 0 && firstKeptIndex < boundaryIndex ? firstKeptIndex : boundaryIndex,
  };
}

export function projectSessionEntryMessage(entry: SessionTreeEntry): AgentMessage | undefined {
  switch (entry.type) {
    case "message":
      return "excludeFromContext" in entry.message && entry.message.excludeFromContext === true
        ? undefined
        : entry.message;
    case "custom_message":
      if (isExcludedCustomMessage(entry)) {
        return undefined;
      }
      return createCustomMessage(
        entry.customType,
        entry.content,
        entry.display,
        entry.details,
        entry.timestamp,
      );
    case "branch_summary":
      return createBranchSummaryMessage(entry.summary, entry.fromId, entry.timestamp);
    case "compaction":
      return createCompactionSummaryMessage(entry.summary, entry.tokensBefore, entry.timestamp);
    default:
      return undefined;
  }
}

export type SessionContextEntryFact = {
  id: string;
  type: SessionTreeEntry["type"];
  firstKeptEntryId?: string;
  role?: AgentMessage["role"];
  pairing?: ToolPairingMessageFact;
  toolStep?: boolean;
  modelReply?: boolean;
  responseId?: string;
  asyncCalls?: boolean;
  failedResult?: boolean;
  consumedBeforeEntryId?: string;
  pendingBackground: boolean;
  excluded: boolean;
  promptBoundary: boolean;
  promptUpdate: boolean;
  placementResultIds?: readonly string[] | { invalid: string };
  imageOmissions?: readonly ImageOmission[];
};

export function collectSessionContextEntryFact(entry: SessionTreeEntry): SessionContextEntryFact {
  let placementResultIds: SessionContextEntryFact["placementResultIds"];
  try {
    placementResultIds = readBackgroundResultPlacement(entry)?.resultEntryIds.slice();
  } catch (error) {
    placementResultIds = { invalid: error instanceof Error ? error.message : String(error) };
  }
  const message = entry.type === "message" ? entry.message : undefined;
  const imageOmissions = readImageOmissions(entry);
  return {
    id: entry.id,
    type: entry.type,
    firstKeptEntryId:
      entry.type === "compaction" || entry.type === "reset" ? entry.firstKeptEntryId : undefined,
    role: message?.role,
    ...toolStepFact(message),
    ...(entry.type === "compaction"
      ? { consumedBeforeEntryId: readConsumedBoundary(entry.details) }
      : {}),
    pendingBackground: isPendingBackgroundResultMessage(message),
    excluded:
      entry.type === "custom_message"
        ? isExcludedCustomMessage(entry)
        : Boolean(
            message && "excludeFromContext" in message && message.excludeFromContext === true,
          ),
    promptBoundary: isSystemPromptUpdateBoundary(entry),
    promptUpdate: getOpenClawSystemUpdateKind(entry) === "prompt-update",
    placementResultIds,
    ...(imageOmissions.length ? { imageOmissions } : {}),
  };
}

export function selectResetKeptContextEntryFacts<T extends SessionContextEntryFact>(
  entries: readonly T[],
  identity: (entry: T) => unknown = (entry) => entry,
): T[] {
  return selectResetKeptMessageFacts(
    entries.flatMap((entry) =>
      entry.type === "message" && entry.role
        ? [
            {
              entry,
              role: entry.role,
              pairing: entry.pairing,
              identity: identity(entry),
            },
          ]
        : [],
    ),
  ).map(({ entry }) => entry);
}

function toolStepFact(message?: AgentMessage) {
  return {
    pairing: message ? collectToolPairingMessageFact(message) : undefined,
    modelReply: message
      ? message.role === "assistant" &&
        typeof message.api === "string" &&
        typeof message.provider === "string" &&
        isCompletedModelReply(message) &&
        !(message.api === "cli" && message.stopReason === "toolUse")
      : false,
    responseId: message?.role === "assistant" ? message.responseId || message.turnId : undefined,
    asyncCalls:
      message?.role === "assistant" &&
      Array.isArray(message.content) &&
      message.content.some((part) => "async" in part && Boolean(part.async)),
    toolStep:
      message?.role === "assistant" &&
      message.stopReason === "toolUse" &&
      typeof message.api === "string" &&
      typeof message.provider === "string" &&
      !isTranscriptArtifactProvider(message.provider),
    failedResult:
      message?.role === "toolResult" &&
      (typeof message.isError !== "boolean" ||
        message.isError ||
        hasUnsettledToolStatus(message.details)),
  };
}

export function consumedToolSteps(
  entries: readonly SessionContextEntryFact[],
  start: number,
  end: number,
  before?: string,
) {
  const consumed = new Set<string>();
  const first = entries[start];
  if (
    start < 0 ||
    !first ||
    first.excluded ||
    (first.role !== "user" && !(first.role === "assistant" && first.toolStep))
  ) {
    return consumed;
  }
  const seen = new Set<string>();
  let pending: SessionContextEntryFact[] = [];
  let calls = new Map<string, string>();
  let eligible = false;
  let reached = false;
  for (let i = start + (first.role === "user" ? 1 : 0); i < end; i++) {
    const item = entries[i];
    if (!item || item.type === "reset" || item.placementResultIds || item.pendingBackground) {
      return new Set<string>();
    }
    if (item.excluded) {
      continue;
    }
    const pair = item.pairing;
    if (pair?.role === "assistant") {
      if (
        !reached &&
        item.modelReply &&
        eligible &&
        calls.size === 0 &&
        (!pending[0]?.asyncCalls ||
          (pending[0].responseId && item.responseId && pending[0].responseId !== item.responseId))
      ) {
        for (const row of pending) {
          consumed.add(row.id);
        }
      }
      if (before && item.id === before) {
        if (!item.toolStep || !pair.calls.length) {
          return new Set<string>();
        }
        reached = true;
      }
      pending = [item];
      calls = new Map();
      eligible = Boolean(item.toolStep && pair.calls.length);
      for (const call of pair.calls) {
        if (seen.has(call.id)) {
          return new Set<string>();
        }
        seen.add(call.id);
        if (!call.id || !call.name) {
          eligible = false;
        }
        calls.set(call.id, call.name ?? "");
      }
    } else if (pair?.role === "toolResult") {
      if (!pair.id || !calls.has(pair.id) || calls.get(pair.id) !== pair.name) {
        return new Set<string>();
      }
      calls.delete(pair.id);
      pending.push(item);
      if (pair.synthetic || item.failedResult) {
        eligible = false;
      }
    } else if (item.type === "message" && calls.size) {
      eligible = false;
    }
  }
  return before && !reached ? new Set<string>() : consumed;
}

export function collectConsumedToolSteps(entries: readonly SessionContextEntryFact[]): Set<string> {
  const { boundaryIndex, firstKeptIndex } = resolveSessionContextWindow(entries);
  const before = entries[boundaryIndex]?.consumedBeforeEntryId;
  return before
    ? consumedToolSteps(entries, firstKeptIndex, boundaryIndex, before)
    : new Set<string>();
}

type ContextEntry = Pick<SessionContextEntryFact, "id" | "type" | "firstKeptEntryId">;
type ContextSelectionSource<T> = {
  fact: (entry: T) => SessionContextEntryFact;
  consumedBefore: (entry: T) => string | undefined;
  promptBoundary: (entry: T) => boolean;
  placement: (entry: T) => readonly string[] | undefined;
  pending: (entry: T) => boolean;
  resetKept: (entries: T[]) => ReadonlySet<ContextEntry>;
  promptUpdate: (entry: T) => boolean;
  excluded: (entry: T) => boolean;
  imageOmissions: (entries: readonly T[]) => ReadonlyMap<string, ImageOmission>;
};

export function* iterateSessionContextEntries<T extends SessionTreeEntry>(
  pathEntries: readonly T[],
) {
  yield* iterateContextSource(pathEntries, {
    fact: collectSessionContextEntryFact,
    consumedBefore: (entry) =>
      entry.type === "compaction" ? readConsumedBoundary(entry.details) : undefined,
    promptBoundary: isSystemPromptUpdateBoundary,
    placement: (entry) => readBackgroundResultPlacement(entry)?.resultEntryIds,
    pending: (entry) => entry.type === "message" && isPendingBackgroundResultMessage(entry.message),
    resetKept: (entries) => new Set(selectResetKeptEntries(entries)),
    promptUpdate: (entry) => getOpenClawSystemUpdateKind(entry) === "prompt-update",
    excluded: (entry) =>
      entry.type === "custom_message"
        ? isExcludedCustomMessage(entry)
        : entry.type === "message" &&
          "excludeFromContext" in entry.message &&
          entry.message.excludeFromContext === true,
    imageOmissions: collectImageOmissions,
  });
}

export function* iterateSessionContextEntryFacts<T extends SessionContextEntryFact>(
  pathEntries: readonly T[],
) {
  yield* iterateContextSource(pathEntries, {
    fact: (entry) => entry,
    consumedBefore: (entry) => entry.consumedBeforeEntryId,
    promptBoundary: (entry) => entry.promptBoundary,
    placement: (entry) => {
      if (entry.placementResultIds && "invalid" in entry.placementResultIds) {
        throw new Error(entry.placementResultIds.invalid);
      }
      return entry.placementResultIds;
    },
    pending: (entry) => entry.pendingBackground,
    resetKept: (entries) => new Set(selectResetKeptContextEntryFacts(entries)),
    promptUpdate: (entry) => entry.promptUpdate,
    excluded: (entry) => entry.excluded,
    imageOmissions: (entries) =>
      new Map(
        entries.flatMap((entry) =>
          (entry.imageOmissions ?? []).map((omission) => [omission.id, omission] as const),
        ),
      ),
  });
}

function* iterateContextSource<T extends ContextEntry>(
  pathEntries: readonly T[],
  source: ContextSelectionSource<T>,
): Generator<{
  entry: T;
  placement?: T;
  context: "current" | "retained" | "reset-retained";
  beforePromptBoundary?: true;
  imageOmission?: ImageOmission;
}> {
  const imageOmissions = source.imageOmissions(pathEntries);
  const { boundaryIndex, firstKeptIndex } = resolveSessionContextWindow(pathEntries);
  const operatorBoundaryIndex = pathEntries.findLastIndex(source.promptBoundary);
  const boundary = pathEntries[boundaryIndex];
  const before = boundary?.type === "compaction" && source.consumedBefore(boundary);
  const consumed = before
    ? consumedToolSteps(
        pathEntries.slice(firstKeptIndex, boundaryIndex).map(source.fact),
        0,
        boundaryIndex - firstKeptIndex,
        before,
      )
    : undefined;
  let byId: Map<string, T> | undefined;
  const placedEntries = (entry: T) => {
    const placement = source.placement(entry);
    if (!placement) {
      return undefined;
    }
    const sourcesById = (byId ??= new Map(
      pathEntries.map((candidate) => [candidate.id, candidate]),
    ));
    return placement.map((id) => {
      const result = sourcesById.get(id);
      if (result?.type !== "message" || !source.pending(result)) {
        throw new Error(`Background result placement payload is unavailable: ${id}`);
      }
      return result;
    });
  };
  const resetKept =
    boundary?.type === "reset"
      ? source.resetKept(
          pathEntries
            .slice(firstKeptIndex, boundaryIndex)
            .flatMap(
              (entry) =>
                placedEntries(entry) ??
                (entry.type === "message" && source.pending(entry) ? [] : [entry]),
            ),
        )
      : undefined;
  if (boundary) {
    yield { entry: boundary, context: "current" };
  }
  let index = -1;
  const placed = new Set<string>();
  for (const entry of pathEntries) {
    index += 1;
    const retained = index < boundaryIndex;
    if (
      index === boundaryIndex ||
      (retained && (index < firstKeptIndex || consumed?.has(entry.id)))
    ) {
      continue;
    }
    const context = retained ? (resetKept ? "reset-retained" : "retained") : "current";
    const results = placedEntries(entry);
    if (results) {
      for (const result of results) {
        if ((!retained || !resetKept || resetKept.has(result)) && !placed.has(result.id)) {
          placed.add(result.id);
          yield { entry: result, placement: entry, context };
        }
      }
      continue;
    }
    if (
      (retained && resetKept && !resetKept.has(entry)) ||
      (entry.type === "message" && source.pending(entry))
    ) {
      continue;
    }
    if (index < operatorBoundaryIndex && source.promptUpdate(entry)) {
      continue;
    }
    const hasMessage =
      entry.type === "message" ||
      entry.type === "custom_message" ||
      entry.type === "branch_summary";
    if (
      !hasMessage ||
      (entry.type === "custom_message" && source.excluded(entry)) ||
      (!resetKept?.has(entry) && entry.type === "message" && source.excluded(entry))
    ) {
      continue;
    }
    const imageOmission = imageOmissions.get(entry.id);
    yield {
      entry,
      context,
      ...(index < operatorBoundaryIndex ? { beforePromptBoundary: true } : {}),
      ...(imageOmission ? { imageOmission } : {}),
    };
  }
}

export function* iterateSessionContextMessages<T extends SessionTreeEntry>(
  pathEntries: readonly T[],
  readEntry: (entry: T) => SessionTreeEntry = (entry) => entry,
): Generator<AgentMessage> {
  for (const selected of iterateSessionContextEntries(pathEntries)) {
    const message = projectSessionContextMessage(selected, readEntry);
    if (message) {
      yield message;
    }
  }
}

export function projectSessionContextMessage<T extends SessionTreeEntry>(
  {
    entry,
    placement,
    context,
    beforePromptBoundary,
    imageOmission,
  }: {
    entry: T;
    placement?: T;
    context: "current" | "retained" | "reset-retained";
    beforePromptBoundary?: true;
    imageOmission?: ImageOmission;
  },
  readEntry: (entry: T) => SessionTreeEntry = (selected) => selected,
): AgentMessage | undefined {
  if (entry.type === "reset") {
    return undefined;
  }
  const hydrated = readEntry(entry);
  if (hydrated.type === "branch_summary" && !hydrated.summary) {
    return undefined;
  }
  let message =
    placement && hydrated.type === "message"
      ? projectPlacedBackgroundResultMessage(hydrated.message)
      : context === "reset-retained" && hydrated.type === "message"
        ? hydrated.message
        : projectSessionEntryMessage(hydrated);
  if (message && beforePromptBoundary && message.role === "custom") {
    message = retireRuntimeContextPromptUpdate(message);
  }
  if (!message) {
    return undefined;
  }
  if (imageOmission) {
    message = omitMessageImages(message, imageOmission);
  }
  if (context === "reset-retained" && (message.role === "user" || message.role === "assistant")) {
    message = { ...message };
    Object.defineProperty(message, SESSION_HISTORY_PRELUDE, {
      configurable: true,
      enumerable: false,
      value: true,
    });
  }
  return message;
}

export function buildSessionContext(pathEntries: readonly SessionTreeEntry[]): SessionContext {
  let thinkingLevel = "off";
  let model: { provider: string; modelId: string } | null = null;
  for (const entry of pathEntries) {
    if (entry.type === "thinking_level_change") {
      thinkingLevel = entry.thinkingLevel;
    } else if (entry.type === "model_change" && !isTranscriptArtifactProvider(entry.provider)) {
      model = { provider: entry.provider, modelId: entry.modelId };
    } else if (
      entry.type === "message" &&
      entry.message.role === "assistant" &&
      !isTranscriptArtifactProvider(entry.message.provider)
    ) {
      model = { provider: entry.message.provider, modelId: entry.message.model };
    }
  }
  return { messages: Array.from(iterateSessionContextMessages(pathEntries)), thinkingLevel, model };
}

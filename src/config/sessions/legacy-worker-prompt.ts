import { stripSystemPromptCacheBoundary as stripCacheBoundary } from "@openclaw/ai/internal/shared";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { asOptionalRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  getOpenClawSystemUpdateKind,
  readRuntimeContextFragments,
} from "../../agents/internal-runtime-context.js";
import type {
  SqliteTranscriptSnapshotDigest,
  SqliteTranscriptSnapshotRow,
} from "./session-accessor.sqlite-read.js";

const SYSTEM_PROMPT_UPDATE_HEADER =
  "System prompt update. The sections below replace their earlier versions; everything else in the system prompt is unchanged.";

function hasPromptUpdate(item: unknown) {
  const entry = asOptionalRecord(item);
  const message = entry?.type === "custom_message" ? { ...entry, role: "custom" } : item;
  return (
    getOpenClawSystemUpdateKind(message) === "prompt-update" ||
    readRuntimeContextFragments(message).some(
      (fragment) =>
        fragment.kind === "runtime-instruction" &&
        fragment.text.startsWith(SYSTEM_PROMPT_UPDATE_HEADER),
    )
  );
}

const WORKER_COMMIT = /^worker-commit-[A-Za-z0-9_-]{43}$/;

type Edit = { seq: number } | { seq: number; suffixLength: number; remove: boolean };
export type LegacyWorkerPromptRepair = {
  sessionId: string;
  snapshot: SqliteTranscriptSnapshotDigest;
  cold: boolean;
  edits: Edit[];
  preserved: boolean;
};
type User = { seq: number; projection: string; canonical: string };

function promptSections(text: string) {
  const sections = new Map<string, string[]>();
  const order = new Set<string>();
  for (const section of stripCacheBoundary(text).split(/(?=^## )/m)) {
    const lineEnd = section.indexOf("\n");
    const heading = section.startsWith("## ")
      ? section.slice(0, lineEnd < 0 ? section.length : lineEnd)
      : "";
    const group = sections.get(heading) ?? [];
    order.add(JSON.stringify([heading, group.length]));
    group.push(section);
    sections.set(heading, group);
  }
  return { sections, order };
}

function legacyPromptDelta(previous: string, current: string): string[] {
  const before = promptSections(previous);
  const after = promptSections(current);
  const beforeOrder = [...before.order].filter((heading) => after.order.has(heading));
  const afterOrder = [...after.order].filter((heading) => before.order.has(heading));
  if (beforeOrder.some((heading, index) => heading !== afterOrder[index])) {
    return [
      "Section order changed. The complete current system prompt below replaces all earlier sections and their order.\n\n" +
        stripCacheBoundary(current),
    ];
  }
  const sections: string[] = [];
  for (const [heading, group] of after.sections) {
    const section = group.join("");
    if (before.sections.get(heading)?.join("") !== section) {
      sections.push(section);
    }
    before.sections.delete(heading);
  }
  for (const heading of before.sections.keys()) {
    sections.push(`${heading}\n(removed)`);
  }
  return sections;
}

function readCheckpoint(data: Record<string, unknown>, historyId: string | null) {
  if (
    typeof data.prefix !== "string" ||
    data.hash !== sha256Hex(data.prefix) ||
    typeof data.renderedPrefix !== "string" ||
    typeof data.routeKey !== "string" ||
    data.historyId !== historyId ||
    typeof data.restart !== "boolean" ||
    Object.hasOwn(data, "permissionNotice") ||
    (data.boundaryCount !== undefined &&
      (typeof data.boundaryCount !== "number" ||
        !Number.isSafeInteger(data.boundaryCount) ||
        data.boundaryCount < 0))
  ) {
    return undefined;
  }
  let route: unknown;
  try {
    route = JSON.parse(data.routeKey);
  } catch {
    return undefined;
  }
  if (
    !Array.isArray(route) ||
    route.length !== 8 ||
    !route.slice(0, 3).every((part) => typeof part === "string" && part.length > 0) ||
    ![3, 5].every((index) => route[index] === null || typeof route[index] === "string") ||
    route[4] !== false ||
    route[6] !== "openclaw" ||
    (route[7] !== "direct" && route[7] !== "code-mode")
  ) {
    return undefined;
  }
  return {
    prefix: data.prefix,
    rendered: data.renderedPrefix,
    routeKey: data.routeKey,
    provider: route[0],
    model: route[1],
    historyId,
  };
}

export function mayContainLegacyWorkerPrompt(bytes: Buffer) {
  return bytes.includes(SYSTEM_PROMPT_UPDATE_HEADER) || bytes.includes("\\u");
}

export function legacyWorkerPromptPlan() {
  const edits: Edit[] = [];
  const ids = new Set<string>();
  let parent: string | null = null;
  let historyId: string | null = null;
  let brokenChain = false;
  let preserved = false;
  let checkpoint: ReturnType<typeof readCheckpoint>;
  let seriesStart = 0;
  let ambiguous = false;
  let candidate = false;
  let user: User | undefined;
  let run: string | undefined;
  let complete = false;
  let invalidTurn = false;

  function finishSeries() {
    if (ambiguous || user) {
      edits.length = seriesStart;
      preserved ||= candidate;
    }
    seriesStart = edits.length;
    ambiguous = false;
    candidate = false;
  }

  function recordCheckpoint(seq: number, data: Record<string, unknown>) {
    const next = readCheckpoint(data, historyId);
    if (data.restart === true) {
      finishSeries();
      checkpoint = next && next.prefix === next.rendered ? next : undefined;
    } else if (
      !checkpoint ||
      !next ||
      next.prefix !== checkpoint.prefix ||
      next.routeKey !== checkpoint.routeKey ||
      next.historyId !== checkpoint.historyId
    ) {
      ambiguous = true;
    } else {
      if (checkpoint.rendered !== next.rendered) {
        if (!user || !complete || invalidTurn) {
          ambiguous = true;
        } else {
          const delta = legacyPromptDelta(checkpoint.rendered, next.rendered);
          const suffix = `\n\n${SYSTEM_PROMPT_UPDATE_HEADER}\n\n${delta.join("\n\n")}`;
          const rest = user.projection.slice(0, -suffix.length);
          if (
            !delta.length ||
            !user.projection.endsWith(suffix) ||
            !rest.includes(user.canonical)
          ) {
            ambiguous = true;
          } else {
            edits.push({
              seq: user.seq,
              suffixLength: suffix.length,
              remove: rest === user.canonical,
            });
          }
        }
      } else if (user) {
        ambiguous = true;
      }
      if (next.rendered !== next.prefix) {
        edits.push({ seq });
      }
      checkpoint = next;
    }
    user = undefined;
    run = undefined;
    complete = false;
    invalidTurn = false;
  }

  function visit({ seq, eventJson }: SqliteTranscriptSnapshotRow) {
    const event: unknown = JSON.parse(eventJson);
    if (!isRecord(event)) {
      brokenChain = true;
      return;
    }
    if (event.type === "session") {
      return;
    }
    if (
      typeof event.id !== "string" ||
      !event.id ||
      event.parentId !== parent ||
      ids.has(event.id) ||
      event.type === "branch_summary" ||
      event.type === "leaf"
    ) {
      brokenChain = true;
      return;
    }
    ids.add(event.id);
    parent = event.id;
    if (event.type === "compaction" || event.type === "reset") {
      historyId = event.id;
    }
    if (event.type === "custom" && event.customType === "openclaw.system-prompt") {
      if (!isRecord(event.data)) {
        brokenChain = true;
        return;
      }
      recordCheckpoint(seq, event.data);
      return;
    }
    const message = event.type === "message" ? asOptionalRecord(event.message) : undefined;
    if (event.type === "custom_message" || message?.role === "custom") {
      ambiguous ||= hasPromptUpdate(message ?? event);
    }
    const meta = asOptionalRecord(message?.["__openclaw"]);
    if (message?.role === "user") {
      if (user) {
        ambiguous = true;
      }
      if (!meta || !Object.hasOwn(meta, "modelPromptProjection")) {
        return;
      }
      const projection = asOptionalRecord(meta.modelPromptProjection);
      if (
        projection?.version !== 1 ||
        typeof projection.text !== "string" ||
        Object.keys(projection).some((key) => key !== "version" && key !== "text")
      ) {
        ambiguous = true;
        candidate = true;
        return;
      }
      if (!projection.text.includes(SYSTEM_PROMPT_UPDATE_HEADER)) {
        return;
      }
      candidate = true;
      const content = message.content;
      const canonical = Array.isArray(content)
        ? content.find((block) => isRecord(block) && block.type === "text")?.text
        : content;
      if (
        !checkpoint ||
        typeof canonical !== "string" ||
        !canonical ||
        WORKER_COMMIT.test(String(message.idempotencyKey))
      ) {
        ambiguous = true;
        return;
      }
      user = { seq, canonical, projection: projection.text };
      return;
    }
    if (!user) {
      return;
    }
    if (
      !message ||
      typeof message.idempotencyKey !== "string" ||
      !WORKER_COMMIT.test(message.idempotencyKey) ||
      complete
    ) {
      invalidTurn = true;
      return;
    }
    if (
      !run &&
      message.role === "custom" &&
      (message.customType === "openclaw.runtime-context" ||
        (message.customType === "openclaw.system-update" &&
          asOptionalRecord(message.details)?.kind === "runtime-context"))
    ) {
      return;
    }
    if (typeof meta?.runId !== "string" || !meta.runId || (run && run !== meta.runId)) {
      invalidTurn = true;
      return;
    }
    run = meta.runId;
    if (message.role === "toolResult") {
      return;
    }
    if (
      message.role !== "assistant" ||
      message.provider !== checkpoint?.provider ||
      message.model !== checkpoint?.model ||
      typeof message.api !== "string" ||
      !message.api ||
      !Array.isArray(message.content) ||
      !["stop", "length", "toolUse"].includes(String(message.stopReason))
    ) {
      invalidTurn = true;
      return;
    }
    complete =
      message.stopReason !== "toolUse" &&
      !message.content.some(
        (block) =>
          isRecord(block) && ["toolCall", "toolUse", "functionCall"].includes(String(block.type)),
      );
  }

  return {
    visit,
    finish() {
      finishSeries();
      return {
        edits: brokenChain ? [] : edits,
        preserved: preserved || (brokenChain && edits.length > 0),
      };
    },
  };
}

export function repairWorkerPromptRow(event: unknown, edit: Edit): string {
  if (!isRecord(event)) {
    throw new Error("Saved worker history is unavailable.");
  }
  if (!("suffixLength" in edit)) {
    if (!isRecord(event.data)) {
      throw new Error("Saved worker instructions are unavailable.");
    }
    event.data.renderedPrefix = event.data.prefix;
  } else {
    const meta = asOptionalRecord(asOptionalRecord(event.message)?.["__openclaw"]);
    const projection = asOptionalRecord(meta?.modelPromptProjection);
    if (!meta || typeof projection?.text !== "string") {
      throw new Error("Saved worker instructions are unavailable.");
    }
    if (edit.remove) {
      delete meta.modelPromptProjection;
    } else {
      projection.text = projection.text.slice(0, -edit.suffixLength);
    }
  }
  return JSON.stringify(event);
}

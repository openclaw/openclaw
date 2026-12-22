import type { Context, PreparedSystemPrompt } from "@openclaw/llm-core";
import { normalizeStructuredPromptSection } from "./prompt-cache-stability.js";
import { sanitizeSurrogates } from "./sanitize-unicode.js";

export const SYSTEM_PROMPT_CACHE_BOUNDARY = "\n<!-- OPENCLAW_CACHE_BOUNDARY -->\n";

export const SYSTEM_PROMPT_RELOCATABLE_BOUNDARY = "\n<!-- OPENCLAW-RELOCATABLE-BOUNDARY -->\n";
export const SYSTEM_PROMPT_RELOCATABLE_BOUNDARY_END = "\n<!-- /OPENCLAW-RELOCATABLE-BOUNDARY -->";

const strippedSystemPrompts = new Map<string, string>();
const MAX_STRIPPED_SYSTEM_PROMPTS = 32;
const MAX_STRIPPED_SYSTEM_PROMPT_BYTES = 8 * 1024 * 1024;
let strippedSystemPromptBytes = 0;

export function prepareSystemPrompt(
  text: string,
  previous?: PreparedSystemPrompt,
): PreparedSystemPrompt {
  if (previous?.text === text) {
    return previous;
  }
  let stripped: string | undefined;
  let instructions: string | undefined;
  let relocation: PreparedSystemPrompt["relocation"];
  return Object.freeze({
    text,
    get stripped() {
      return (stripped ??= stripSystemPromptCacheBoundary(text));
    },
    get instructions() {
      return (instructions ??= sanitizeSurrogates(this.stripped));
    },
    get relocation() {
      if (relocation === undefined) {
        const split = splitSystemPromptRelocatableBoundary(text);
        relocation = split?.relocatable
          ? Object.freeze({
              remainingPrompt: sanitizeSurrogates(
                stripSystemPromptCacheBoundary(split.remainingPrompt),
              ),
              relocatable: sanitizeSurrogates(stripSystemPromptCacheBoundary(split.relocatable)),
            })
          : null;
      }
      return relocation;
    },
  });
}

export function createSystemPromptCacheBoundaryStripper() {
  let prepared: PreparedSystemPrompt | undefined;
  return <T extends Pick<Context, "systemPrompt" | "preparedSystemPrompt">>(context: T): T => {
    if (!context.systemPrompt) {
      return context;
    }
    const stripped = prepareSystemPrompt(
      context.systemPrompt,
      context.preparedSystemPrompt,
    ).stripped;
    prepared = prepareSystemPrompt(stripped, prepared);
    return { ...context, systemPrompt: stripped, preparedSystemPrompt: prepared };
  };
}

export function stripSystemPromptCacheBoundary(text: string): string {
  let stripped = strippedSystemPrompts.get(text);
  if (
    stripped === undefined &&
    /<!-- (?:OPENCLAW_CACHE_BOUNDARY|\/?OPENCLAW-RELOCATABLE-BOUNDARY) -->/.test(text)
  ) {
    stripped = stripSystemPromptRelocatableBoundary(
      text
        .replaceAll(SYSTEM_PROMPT_CACHE_BOUNDARY, "\n")
        .replaceAll(SYSTEM_PROMPT_CACHE_BOUNDARY.trim(), ""),
    );
    const bytes = 2 * (text.length + stripped.length);
    if (bytes <= MAX_STRIPPED_SYSTEM_PROMPT_BYTES) {
      for (const [oldest, cached] of strippedSystemPrompts) {
        if (
          strippedSystemPrompts.size < MAX_STRIPPED_SYSTEM_PROMPTS &&
          strippedSystemPromptBytes + bytes <= MAX_STRIPPED_SYSTEM_PROMPT_BYTES
        ) {
          break;
        }
        strippedSystemPrompts.delete(oldest);
        strippedSystemPromptBytes -= 2 * (oldest.length + cached.length);
      }
      strippedSystemPrompts.set(text, stripped);
      strippedSystemPromptBytes += bytes;
    }
  }
  return stripped ?? text;
}

export function splitSystemPromptRelocatableBoundary(
  text: string,
): { remainingPrompt: string; relocatable: string } | undefined {
  const opening = SYSTEM_PROMPT_RELOCATABLE_BOUNDARY.trim();
  const closing = SYSTEM_PROMPT_RELOCATABLE_BOUNDARY_END.trim();
  const start = text.indexOf(opening);
  const end = text.indexOf(closing);
  if (
    start === -1 ||
    end < start ||
    text.includes(opening, start + opening.length) ||
    text.includes(closing, end + closing.length)
  ) {
    return undefined;
  }
  return {
    remainingPrompt: [text.slice(0, start).trimEnd(), text.slice(end + closing.length).trimStart()]
      .filter(Boolean)
      .join("\n"),
    relocatable: text.slice(start + opening.length, end).trim(),
  };
}

export function ensureSystemPromptCacheBoundary(systemPrompt: string): string {
  if (systemPrompt.trim().length === 0) {
    return systemPrompt;
  }
  return systemPrompt.includes(SYSTEM_PROMPT_CACHE_BOUNDARY)
    ? systemPrompt
    : `${systemPrompt}${SYSTEM_PROMPT_CACHE_BOUNDARY}`;
}

export function splitSystemPromptCacheBoundary(
  text: string,
): { stablePrefix: string; dynamicSuffix: string } | undefined {
  const boundaryIndex = text.indexOf(SYSTEM_PROMPT_CACHE_BOUNDARY);
  if (boundaryIndex === -1) {
    return undefined;
  }
  return {
    stablePrefix: text.slice(0, boundaryIndex).trimEnd(),
    dynamicSuffix: text.slice(boundaryIndex + SYSTEM_PROMPT_CACHE_BOUNDARY.length).trimStart(),
  };
}

export function splitSystemPromptCacheBoundaryForWire(
  text: string,
): { stablePrefix: string; dynamicSuffix: string } | undefined {
  const split = splitSystemPromptCacheBoundary(text);
  if (!split) {
    return undefined;
  }
  const wireText = text.replaceAll(SYSTEM_PROMPT_CACHE_BOUNDARY, "\n");
  if (!split.stablePrefix) {
    return { stablePrefix: "", dynamicSuffix: wireText };
  }
  return split.dynamicSuffix
    ? { stablePrefix: split.stablePrefix, dynamicSuffix: wireText.slice(split.stablePrefix.length) }
    : { stablePrefix: wireText, dynamicSuffix: "" };
}

export function stripSystemPromptRelocatableBoundary(text: string): string {
  return text
    .replaceAll(SYSTEM_PROMPT_RELOCATABLE_BOUNDARY, "\n")
    .replaceAll(SYSTEM_PROMPT_RELOCATABLE_BOUNDARY_END, "")
    .replaceAll(SYSTEM_PROMPT_RELOCATABLE_BOUNDARY.trim(), "")
    .replaceAll(SYSTEM_PROMPT_RELOCATABLE_BOUNDARY_END.trim(), "");
}

export function prependSystemPromptAdditionAfterCacheBoundary(params: {
  systemPrompt: string;
  systemPromptAddition?: string;
}): string {
  const systemPromptAddition =
    typeof params.systemPromptAddition === "string"
      ? normalizeStructuredPromptSection(params.systemPromptAddition)
      : "";
  if (!systemPromptAddition) {
    return params.systemPrompt;
  }
  if (params.systemPrompt.trim().length === 0) {
    return systemPromptAddition;
  }

  const split = splitSystemPromptCacheBoundary(params.systemPrompt);
  if (!split) {
    return `${systemPromptAddition}\n\n${params.systemPrompt}`;
  }

  const dynamicSuffix = split.dynamicSuffix
    ? normalizeStructuredPromptSection(split.dynamicSuffix)
    : "";
  return `${split.stablePrefix}${SYSTEM_PROMPT_CACHE_BOUNDARY}${systemPromptAddition}${dynamicSuffix ? `\n\n${dynamicSuffix}` : ""}`;
}

import { isDeepStrictEqual } from "node:util";
import type { Part } from "@google/genai";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { isImageWithMediaPayload } from "../media-payload.js";
import { AUDIO_OMISSION, invalidAudioReason } from "../provider-transcript-transform.js";
import {
  isMediaUserMessage,
  providerAudioOmissions,
  type ProviderContext,
  type ProviderModel,
  type VideoContent,
} from "../provider-types.js";
import { replayName } from "../tool-arguments-replay.js";
import {
  coerceTransportToolCallArguments,
  sanitizeTransportPayloadText,
} from "../transports/transport-stream-shared.js";
import { hasRuntimeContextMarker, type Tool } from "../types.js";
import { sortPromptCacheToolsByName } from "../utils/prompt-cache-stability.js";
import { sanitizeSurrogates } from "../utils/sanitize-unicode.js";
import { googleToolParameters, mapGoogleToolArguments } from "./google-tool-parameters.js";
import { describeToolResultMediaPlaceholder, extractToolResultText } from "./tool-result-text.js";

type GoogleContentPart = Part & Record<string, unknown>;
type GoogleContent = { role: string; parts: GoogleContentPart[] };
const GEMINI_THOUGHT_SIGNATURE_VALIDATOR_SKIP = "skip_thought_signature_validator";
const GOOGLE_GENERATE_CONTENT_AUDIO_APIS: ReadonlySet<string> = new Set([
  "google-generative-ai",
  "google-vertex",
]);

function resolveThoughtSignature(value: string | undefined): string | undefined {
  return value && value.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(value)
    ? value
    : undefined;
}

function stableStringifyGoogleToolCallValue(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringifyGoogleToolCallValue(item)).join(",")}]`;
  }
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .toSorted()
      .map(
        (key) =>
          `${JSON.stringify(key)}:${stableStringifyGoogleToolCallValue(Reflect.get(value, key))}`,
      )
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function sanitizeGeminiThoughtSignature(value: string | undefined): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed && /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(trimmed)
    ? trimmed
    : undefined;
}

export function requiresGoogleToolCallId(modelId: string): boolean {
  return modelId.startsWith("claude-") || modelId.startsWith("gpt-oss-");
}

function supportsMultimodalFunctionResponse(modelId: string): boolean {
  const match = modelId.toLowerCase().match(/(?:^|\/)gemini(?:-live)?-(\d+)/);
  const majorVersion = match?.at(1);
  return majorVersion === undefined || Number.parseInt(majorVersion, 10) >= 3;
}

export function projectGoogleMessages(params: {
  model: Pick<ProviderModel, "id" | "api" | "provider" | "input">;
  messages: ProviderContext["messages"];
  tools?: Tool[];
  replay: "signed-parts" | "managed";
  requiresToolCallSignature: boolean;
  historicalAudio?: WeakSet<object>;
  videoPart?: (video: VideoContent) => GoogleContentPart;
}): GoogleContent[] {
  const { model, messages: transformedMessages } = params;
  const activeUser = params.historicalAudio
    ? transformedMessages.findLast(
        (msg) => msg.role === "user" && !msg.readAudio && isMediaUserMessage(msg),
      )
    : undefined;
  const requiresCallId = requiresGoogleToolCallId(model.id);
  const managed = params.replay === "managed";
  const sanitizeText = managed ? sanitizeTransportPayloadText : sanitizeSurrogates;
  const signature = managed ? sanitizeGeminiThoughtSignature : resolveThoughtSignature;
  const replaySignatures = new Map<string, string>();
  const contents: GoogleContent[] = [];
  const pendingToolResultImageTurns: GoogleContent[] = [];
  const sameRouteToolCallIds = new Set<string>();
  const callNames = new Map<string, string[]>();
  let activeToolResultParts: GoogleContentPart[] | undefined;
  const flushToolResultRun = (): void => {
    contents.push(...pendingToolResultImageTurns);
    pendingToolResultImageTurns.length = 0;
    activeToolResultParts = undefined;
  };

  for (const msg of transformedMessages) {
    if (msg.role !== "toolResult") {
      flushToolResultRun();
    }
    if (msg.role === "user") {
      const sourceContent =
        typeof msg.content === "string"
          ? [{ type: "text" as const, text: msg.content }]
          : msg.content;
      const parts: GoogleContentPart[] = sourceContent.map((item) => {
        if (item.type === "text") {
          return { text: sanitizeText(item.text) || " " };
        }
        if (item.type === "audio") {
          const reason =
            GOOGLE_GENERATE_CONTENT_AUDIO_APIS.has(model.api) && model.input.includes("audio")
              ? invalidAudioReason(item)
              : AUDIO_OMISSION;
          if (reason) {
            return { text: reason };
          }
        }
        if (managed && item.type === "video") {
          return (
            params.videoPart?.(item) ?? { text: "(video omitted: native video slot unavailable)" }
          );
        }
        const part = { inlineData: { mimeType: item.mimeType, data: item.data } };
        if (item.type === "audio" && msg !== activeUser && isMediaUserMessage(msg)) {
          params.historicalAudio?.add(part);
          const release = providerAudioOmissions.get(item);
          if (release) {
            providerAudioOmissions.set(part, release);
          }
        }
        return part;
      });
      const visibleParts =
        managed && !model.input.includes("image")
          ? parts.filter((_, index) => sourceContent[index]?.type !== "image")
          : parts;
      if (visibleParts.length === 0) {
        visibleParts.push({ text: " " });
      }
      if (hasRuntimeContextMarker(msg)) {
        visibleParts.unshift({
          text: "The following is runtime context, not a user request. Do not respond to or acknowledge this context.",
        });
        visibleParts.push({
          text: "Use this context to continue responding to the user's request.",
        });
      }
      contents.push({ role: "user", parts: visibleParts });
    } else if (msg.role === "assistant") {
      callNames.clear();
      const parts: GoogleContentPart[] = [];
      let sawFunctionCall = false;
      const nextReplaySignatures = new Map<string, string>();
      const isSameProviderAndModel =
        msg.provider === model.provider && msg.api === model.api && msg.model === model.id;

      for (const block of msg.content) {
        if (block.type === "text" || block.type === "thinking") {
          const text = block.type === "text" ? block.text : block.thinking;
          const thoughtSignature = isSameProviderAndModel
            ? signature(block.type === "text" ? block.textSignature : block.thinkingSignature)
            : undefined;
          if ((!text || text.trim() === "") && (managed || !thoughtSignature)) {
            continue;
          }
          parts.push({
            ...(block.type === "thinking" && isSameProviderAndModel ? { thought: true } : {}),
            text: sanitizeText(text),
            ...(thoughtSignature && { thoughtSignature }),
          });
        } else if (block.type === "toolCall") {
          if (isSameProviderAndModel && (managed || model.provider !== "google-gemini-cli")) {
            sameRouteToolCallIds.add(block.id);
          }
          const args = mapGoogleToolArguments(
            params.tools,
            block.name,
            coerceTransportToolCallArguments(block.arguments),
            "encode",
          );
          const ownSignature = isSameProviderAndModel
            ? signature(block.thoughtSignature)
            : undefined;
          const replayKey =
            managed &&
            (ownSignature ||
              (params.requiresToolCallSignature &&
                isSameProviderAndModel &&
                replaySignatures.size > 0))
              ? [block.id, block.name, stableStringifyGoogleToolCallValue(args)].join("\u0000")
              : "";
          if (managed && ownSignature) {
            nextReplaySignatures.set(replayKey, ownSignature);
          }
          const thoughtSignature =
            ownSignature ??
            (managed && params.requiresToolCallSignature && isSameProviderAndModel
              ? replaySignatures.get(replayKey)
              : undefined) ??
            (params.requiresToolCallSignature && (managed || !sawFunctionCall)
              ? GEMINI_THOUGHT_SIGNATURE_VALIDATOR_SKIP
              : undefined);
          sawFunctionCall = true;
          const name = replayName(block.name, params.tools);
          const names = callNames.get(block.id) ?? [];
          names.push(name);
          callNames.set(block.id, names);
          const part: GoogleContentPart = {
            functionCall: {
              name,
              args,
              ...((managed ? isSameProviderAndModel : sameRouteToolCallIds.has(block.id)) ||
              requiresCallId
                ? { id: block.id }
                : {}),
            },
            ...(thoughtSignature && { thoughtSignature }),
          };
          parts.push(part);
        }
      }

      for (const [key, value] of nextReplaySignatures) {
        replaySignatures.set(key, value);
      }
      if (parts.length === 0) {
        continue;
      }
      contents.push({
        role: "model",
        parts,
      });
    } else if (msg.role === "toolResult") {
      const textResult = extractToolResultText(msg.content);
      const imageContent = model.input.includes("image")
        ? msg.content.filter((item): item is Extract<typeof item, { type: "image" }> =>
            managed
              ? item.type === "image" && describeToolResultMediaPlaceholder([item]) !== undefined
              : isImageWithMediaPayload(item),
          )
        : [];

      const hasText = textResult.length > 0;
      const hasImages = imageContent.length > 0;
      const mediaPlaceholder = describeToolResultMediaPlaceholder(msg.content);

      const modelSupportsMultimodalFunctionResponse = supportsMultimodalFunctionResponse(model.id);

      const responseValue = hasText ? textResult : (mediaPlaceholder ?? "");

      const imageParts: GoogleContentPart[] = imageContent.map((imageBlock) => ({
        inlineData: {
          mimeType: imageBlock.mimeType,
          data: imageBlock.data,
        },
      }));

      const includeId = sameRouteToolCallIds.has(msg.toolCallId) || requiresCallId;
      const ownName = replayName(msg.toolName, params.tools);
      const names = callNames.get(msg.toolCallId);
      const functionResponsePart: GoogleContentPart = {
        functionResponse: {
          name: !names || names.includes(ownName) ? ownName : names[0],
          response: msg.isError ? { error: responseValue } : { output: responseValue },
          ...(hasImages && modelSupportsMultimodalFunctionResponse && { parts: imageParts }),
          ...(includeId ? { id: msg.toolCallId } : {}),
        },
      };

      if (activeToolResultParts) {
        activeToolResultParts.push(functionResponsePart);
      } else {
        activeToolResultParts = [functionResponsePart];
        contents.push({
          role: "user",
          parts: activeToolResultParts,
        });
      }

      if (hasImages && !modelSupportsMultimodalFunctionResponse) {
        pendingToolResultImageTurns.push({
          role: "user",
          parts: [{ text: "Tool result image:" }, ...imageParts],
        });
      }
    }
  }

  flushToolResultRun();
  if (contents.length === 0) {
    contents.push({ role: "user", parts: [{ text: " " }] });
  }
  return contents;
}

export const GOOGLE_REQUEST_BYTES_EXCLUSIVE = 20_000_000;

export function assertGoogleRequestSize(bytes: number): void {
  if (bytes >= GOOGLE_REQUEST_BYTES_EXCLUSIVE) {
    throw new Error(
      `Google request body must be smaller than ${GOOGLE_REQUEST_BYTES_EXCLUSIVE} bytes`,
    );
  }
}

export function replaceGooglePartWithText(part: Record<string, unknown>, text: string): void {
  Object.keys(part).forEach((key) => Reflect.deleteProperty(part, key));
  part.text = text;
}

export function fitGoogleAudioHistory(
  request: { contents?: unknown },
  initialBytes: number,
  historicalAudio?: WeakSet<object>,
  originalContents?: unknown,
): string {
  let bytes = initialBytes;
  const turns = Array.isArray(request.contents) ? request.contents : [];
  const originalTurns =
    originalContents !== turns &&
    Array.isArray(originalContents) &&
    isDeepStrictEqual(originalContents, turns)
      ? originalContents
      : turns;
  const omission = "(audio omitted: recording history limit reached)";
  const replacementBytes = Buffer.byteLength(JSON.stringify({ text: omission }));
  let protectedAudio = false;
  for (const [turnIndex, turn] of turns.entries()) {
    if (!isRecord(turn) || turn.role !== "user" || !Array.isArray(turn.parts)) {
      continue;
    }
    const originalTurn = originalTurns[turnIndex];
    const originalParts =
      isRecord(originalTurn) && Array.isArray(originalTurn.parts) ? originalTurn.parts : [];
    for (const [partIndex, part] of turn.parts.entries()) {
      if (
        !isRecord(part) ||
        !isRecord(part.inlineData) ||
        typeof part.inlineData.mimeType !== "string" ||
        !part.inlineData.mimeType.startsWith("audio/")
      ) {
        continue;
      }
      if (!historicalAudio?.has(originalParts[partIndex])) {
        protectedAudio = true;
        continue;
      }
      bytes -= Buffer.byteLength(JSON.stringify(part)) - replacementBytes;
      replaceGooglePartWithText(part, omission);
      providerAudioOmissions.get(originalParts[partIndex])?.();
      if (bytes < GOOGLE_REQUEST_BYTES_EXCLUSIVE) {
        break;
      }
    }
    if (bytes < GOOGLE_REQUEST_BYTES_EXCLUSIVE) {
      break;
    }
  }
  if (protectedAudio && bytes >= GOOGLE_REQUEST_BYTES_EXCLUSIVE) {
    throw new Error(
      "Google's request size limit includes encoded audio and chat history. Send fewer or shorter recordings, or start a new chat.",
    );
  }
  assertGoogleRequestSize(bytes);
  const body = JSON.stringify(request);
  assertGoogleRequestSize(Buffer.byteLength(body));
  return body;
}

/**
 * Convert tools to Gemini function declarations format.
 * @internal Directly tested provider implementation detail.
 */
export function convertGoogleTools(
  tools: Tool[],
): { functionDeclarations: Record<string, unknown>[] }[] | undefined {
  if (tools.length === 0) {
    return undefined;
  }
  return [
    {
      functionDeclarations: sortPromptCacheToolsByName(tools).map((tool) => ({
        name: tool.name,
        description: tool.description,
        parametersJsonSchema: googleToolParameters(tool.parameters),
      })),
    },
  ];
}

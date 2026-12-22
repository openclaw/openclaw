import { type ThinkingConfig, ThinkingLevel } from "@google/genai";
import {
  isGoogleLiveThinkingModel,
  isGoogleLiveTranslateModel,
} from "./realtime-voice-metadata.js";
import { resolveGoogleGemini3ThinkingLevel } from "./thinking-api.js";

export type GoogleLiveThinkingSettings = {
  thinkingLevel?: "minimal" | "low" | "medium" | "high";
  thinkingBudget?: number;
};

function normalizeGoogleLiveModelId(model: string): string {
  return model.startsWith("models/") ? model.slice("models/".length) : model;
}

export function isGemini31LiveModel(model: string): boolean {
  const modelId = normalizeGoogleLiveModelId(model);
  return modelId.startsWith("gemini-3.1-") && modelId.includes("-live");
}

function isGemini38LiveModel(model: string): boolean {
  return normalizeGoogleLiveModelId(model).startsWith("gemini-3.8-live");
}

function isGemini38LiveExtendedThinkingModel(model: string): boolean {
  const modelId = normalizeGoogleLiveModelId(model);
  return modelId.startsWith("gemini-3.8-live") && modelId.includes("extended-thinking");
}

export function usesGoogleLiveBackgroundReasoning(
  model: string,
  config: GoogleLiveThinkingSettings,
): boolean {
  return (
    isGoogleLiveThinkingModel(model) &&
    config.thinkingLevel !== undefined &&
    config.thinkingLevel !== "minimal"
  );
}

export function isResponseDone(
  model: string,
  interactionStatus: string | undefined,
  interrupted: boolean,
  config: GoogleLiveThinkingSettings,
): boolean {
  return (
    interrupted ||
    (!isGemini38LiveExtendedThinkingModel(model) &&
      !usesGoogleLiveBackgroundReasoning(model, config)) ||
    interactionStatus === "IDLE"
  );
}

export function emitsCompleteInputTranscripts(model: string): boolean {
  return (
    isGemini31LiveModel(model) || isGemini38LiveModel(model) || isGoogleLiveThinkingModel(model)
  );
}

export function endsTurnOnAudioStreamEnd(model: string): boolean {
  return !isGemini38LiveModel(model) && !isGoogleLiveTranslateModel(model);
}

export function supportsAsyncFunctionCalling(model: string): boolean {
  return !isGemini31LiveModel(model) && !isGoogleLiveTranslateModel(model);
}

export function modelSupportsToolResultContinuation(
  model: string,
  config: GoogleLiveThinkingSettings,
): boolean {
  return (
    supportsAsyncFunctionCalling(model) &&
    !isGemini38LiveExtendedThinkingModel(model) &&
    !usesGoogleLiveBackgroundReasoning(model, config)
  );
}

export function supportsClientContentInterrupt(model: string): boolean {
  return isGemini38LiveExtendedThinkingModel(model);
}

export function buildGoogleLiveInterruptTurn(): {
  turns: Array<{ role: "user"; parts: Array<{ text: string }> }>;
  turnComplete: true;
} {
  return {
    turns: [
      {
        role: "user",
        parts: [{ text: "[You were interrupted. Stop speaking and wait silently.]" }],
      },
    ],
    turnComplete: true,
  };
}

function resolveGemini38LiveExtendedThinkingLevel(
  config: GoogleLiveThinkingSettings,
): ThinkingLevel | undefined {
  switch (config.thinkingLevel) {
    case "minimal":
    case "low":
      return ThinkingLevel.LOW;
    case "medium":
      return ThinkingLevel.MEDIUM;
    case "high":
      return ThinkingLevel.HIGH;
    default:
      break;
  }
  if (config.thinkingBudget === undefined || config.thinkingBudget < 0) {
    return undefined;
  }
  if (config.thinkingBudget <= 2048) {
    return ThinkingLevel.LOW;
  }
  if (config.thinkingBudget <= 8192) {
    return ThinkingLevel.MEDIUM;
  }
  return ThinkingLevel.HIGH;
}

export function buildThinkingConfig(
  config: GoogleLiveThinkingSettings,
  model: string,
): ThinkingConfig | undefined {
  if (isGoogleLiveThinkingModel(model)) {
    const levels = {
      minimal: ThinkingLevel.MINIMAL,
      low: ThinkingLevel.LOW,
      medium: ThinkingLevel.MEDIUM,
      high: ThinkingLevel.HIGH,
    };
    return config.thinkingLevel ? { thinkingLevel: levels[config.thinkingLevel] } : undefined;
  }
  if (isGemini31LiveModel(model)) {
    const thinkingLevel = resolveGoogleGemini3ThinkingLevel({
      modelId: model,
      thinkingLevel: config.thinkingLevel,
      thinkingBudget: config.thinkingBudget,
    });
    return thinkingLevel ? { thinkingLevel: ThinkingLevel[thinkingLevel] } : undefined;
  }
  if (isGemini38LiveModel(model)) {
    if (!isGemini38LiveExtendedThinkingModel(model)) {
      return undefined;
    }
    const thinkingLevel = resolveGemini38LiveExtendedThinkingLevel(config);
    return thinkingLevel ? { thinkingLevel } : undefined;
  }
  if (config.thinkingBudget !== undefined) {
    return { thinkingBudget: config.thinkingBudget };
  }
  return undefined;
}

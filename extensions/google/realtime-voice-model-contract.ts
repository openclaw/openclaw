import { type ThinkingConfig, ThinkingLevel } from "@google/genai";
import { isGemini4LiveModel, isGoogleLiveTranslateModel } from "./realtime-voice-metadata.js";
import { resolveGoogleGemini3ThinkingLevel } from "./thinking-api.js";

/** The thinking-related provider settings the Live model contracts read. */
export type GoogleLiveThinkingSettings = {
  thinkingLevel?: "minimal" | "low" | "medium" | "high";
  thinkingBudget?: number;
};

function normalizeGoogleLiveModelId(model: string): string {
  return model.startsWith("models/") ? model.slice("models/".length) : model;
}

// Gemini 3.1 Live replaces client-content text and async tools with realtime text
// and sequential function responses; explicit older models keep their prior contract.
export function isGemini31LiveModel(model: string): boolean {
  const modelId = normalizeGoogleLiveModelId(model);
  return modelId.startsWith("gemini-3.1-") && modelId.includes("-live");
}

// Gemini 3.8 Live (`gemini-3.8-live`) keeps the async tool contract but closes the
// session (1007) on any thinking config. Gemini 3.8 Live Extended Thinking
// (`gemini-3.8-live-extended-thinking`) requires NON_BLOCKING tools, closes the session
// (1007) on function response scheduling, drops a call after a `willContinue` interim
// instead of waiting for the final result, and takes `thinkingLevel` low|medium|high.
// Both verified against the live API on 2026-09-19.
function isGemini38LiveModel(model: string): boolean {
  return normalizeGoogleLiveModelId(model).startsWith("gemini-3.8-live");
}

function isGemini38LiveExtendedThinkingModel(model: string): boolean {
  const modelId = normalizeGoogleLiveModelId(model);
  return modelId.startsWith("gemini-3.8-live") && modelId.includes("extended-thinking");
}

// https://aistudio.google.com/docs/live-api/thinking: LOW and above use background
// reasoning, NON_BLOCKING tools and a single unscheduled final function response.
export function usesGemini4BackgroundReasoning(
  model: string,
  config: GoogleLiveThinkingSettings,
): boolean {
  return (
    isGemini4LiveModel(model) &&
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
      !usesGemini4BackgroundReasoning(model, config)) ||
    interactionStatus === "IDLE"
  );
}

// Gemini 3.1, 3.8 and 4 Live send each spoken utterance as one complete inputTranscription
// message and never set `finished` (3.8 verified on the wire on 2026-09-19, including a
// 16 s utterance with a mid-sentence pause; 4 on 2026-12-05 at every thinking level with
// utterances of up to 20 s, each message arriving with the server VAD's ACTIVITY_END),
// so each message is a final user transcript.
export function emitsCompleteInputTranscripts(model: string): boolean {
  return isGemini31LiveModel(model) || isGemini38LiveModel(model) || isGemini4LiveModel(model);
}

// Gemini 3.1 Live ends the user's turn on `audioStreamEnd`. Gemini 3.8 Live ignores it and its
// server VAD only detects the end of speech while trailing audio keeps arriving; once the client
// stops streaming (with or without `audioStreamEnd`) the turn never completes (verified on the
// wire on 2026-09-19). 3.8 therefore needs every silent frame forwarded.
export function endsTurnOnAudioStreamEnd(model: string): boolean {
  return !isGemini38LiveModel(model) && !isGoogleLiveTranslateModel(model);
}

// Verified on the live API on 2026-12-09: Gemini 3.1 Live replies in `speechConfig.languageCode`,
// 3.8 and 4 Live accept and ignore it, and 2.5 native audio closes the session (1007) on any code.
export function supportsSpeechLanguageCode(model: string): boolean {
  return isGemini31LiveModel(model);
}

export function supportsAsyncFunctionCalling(model: string): boolean {
  return !isGemini31LiveModel(model) && !isGoogleLiveTranslateModel(model);
}

// Continuation means an interim `willContinue` response scheduled WHEN_IDLE before the
// final result. Extended Thinking rejects the scheduling and abandons the call after the
// interim, so it gets one final response per call like Gemini 3.1 Live.
export function modelSupportsToolResultContinuation(
  model: string,
  config: GoogleLiveThinkingSettings,
): boolean {
  return (
    supportsAsyncFunctionCalling(model) &&
    !isGemini38LiveExtendedThinkingModel(model) &&
    !usesGemini4BackgroundReasoning(model, config)
  );
}

// Gemini Live has no response.cancel. Extended Thinking documents that a completed
// client-content turn interrupts active generation; the server then emits `interrupted`
// and `turnComplete`. Other Live models only interrupt through server-side VAD on input
// audio.
export function supportsClientContentInterrupt(model: string): boolean {
  return isGemini38LiveExtendedThinkingModel(model);
}

/**
 * A completed client turn interrupts the current Extended Thinking generation: the server
 * answers with `interrupted` (cleared audio) and `turnComplete` (response done). Silence
 * after that is best effort, not a guarantee: an empty turn makes the model resume its task
 * a few seconds later, and this bracketed instruction usually leaves it silent and idle
 * (measured live at thinking level high) but live runs still saw it speak again after the
 * cancelled completion. Callers must tolerate further output.
 */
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
    case "minimal": // MINIMAL is rejected by this model; LOW is the nearest supported level.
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
  if (isGemini4LiveModel(model)) {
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

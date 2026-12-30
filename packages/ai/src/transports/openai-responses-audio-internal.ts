export function toOpenAIResponsesAudioUrlPart(data: string, format: "wav" | "mp3") {
  const mime = format === "wav" ? "audio/wav" : "audio/mpeg";
  return { type: "input_audio" as const, audio_url: `data:${mime};base64,${data}` };
}

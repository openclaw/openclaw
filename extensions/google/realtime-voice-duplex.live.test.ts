import { randomInt } from "node:crypto";
import type { RealtimeVoiceBridge } from "openclaw/plugin-sdk/realtime-voice";
import { REALTIME_VOICE_AUDIO_FORMAT_PCM16_24KHZ as PCM } from "openclaw/plugin-sdk/realtime-voice";
import { isLiveTestEnabled } from "openclaw/plugin-sdk/test-live";
import { expect, it, vi } from "vitest";
import { GOOGLE_LIVE_DUPLEX_MODEL } from "./realtime-voice-metadata.js";
import { buildGoogleRealtimeVoiceProvider } from "./realtime-voice-provider.js";
import { buildGoogleSpeechProvider } from "./speech-provider.js";

const apiKey =
  process.env.GEMINI_API_KEY?.trim() ||
  process.env.GOOGLE_API_KEY?.trim() ||
  process.env.GEMINI_PROVIDER_API_KEY?.trim();

it.runIf(isLiveTestEnabled() && Boolean(apiKey))(
  "hears a spoken question, answers with a private tool result, and acknowledges completion",
  async () => {
    const speech = await buildGoogleSpeechProvider().synthesizeTelephony!({
      text: "Please use the lookup tool to get today's private meeting code and tell me what it is.",
      cfg: {},
      providerConfig: { apiKey },
      timeoutMs: 30_000,
    });
    expect(speech.sampleRate).toBe(24_000);
    expect(speech.outputFormat).toBe("pcm");
    // The code must reach the model through its own call ID before it can speak the answer.
    const codes = ["meadow", "lantern", "orchard", "cactus"];
    const code = codes[randomInt(codes.length)]!;
    let heard = false;
    let answered = false;
    let audible = false;
    const closed = vi.fn();
    const events = new Set<string>();
    const errors: Error[] = [];
    const onToolCall = vi.fn(({ callId, name }: { callId: string; name: string }) => {
      if (name !== "lookup_meeting_code" || !callId) {
        errors.push(new Error("Unexpected Gemini Live Duplex tool call"));
        return;
      }
      void Promise.resolve(bridge.submitToolResult(callId, { meeting_code: code })).catch(() =>
        errors.push(new Error("Gemini Live Duplex tool result could not be sent")),
      );
    });
    const bridge: RealtimeVoiceBridge = buildGoogleRealtimeVoiceProvider().createBridge({
      providerConfig: { model: GOOGLE_LIVE_DUPLEX_MODEL, apiKey, thinkingLevel: "high" },
      audioFormat: PCM,
      language: "en-US",
      instructions:
        "Wait for the caller. The private meeting code changes frequently. You must call lookup_meeting_code for the current code. Speak the code returned by the tool.",
      tools: [
        {
          type: "function",
          name: "lookup_meeting_code",
          description: "Look up today's private meeting code. Only this tool has the code.",
          parameters: { type: "object", properties: {} },
        },
      ],
      onToolCall,
      onClearAudio: () => {},
      onAudio: (chunk) => {
        for (let offset = 0; !audible && offset + 1 < chunk.length; offset += 2) {
          audible = Math.abs(chunk.readInt16LE(offset)) > 128;
        }
      },
      onTranscript: (role, text, final) => {
        if (final) {
          heard ||= role === "user" && /meeting|code/i.test(text);
          answered ||= role === "assistant" && text.toLowerCase().includes(code);
        }
      },
      onEvent: (event) => events.add(event.type),
      onError: (error) => errors.push(error),
      onClose: closed,
    });
    try {
      await bridge.connect();
      expect(events.has("interaction.connected")).toBe(true);
      bridge.sendAudio(speech.audioBuffer);
      await vi.waitFor(
        () => {
          const error = errors.at(0);
          if (error) {
            throw error;
          }
          expect({ heard, answered, audible }).toEqual({
            heard: true,
            answered: true,
            audible: true,
          });
        },
        { timeout: 30_000, interval: 100 },
      );
    } finally {
      await bridge.close();
    }
    expect(errors).toEqual([]);
    expect(onToolCall).toHaveBeenCalledOnce();
    expect(events.has("interaction.completed")).toBe(true);
    expect(closed).toHaveBeenCalledExactlyOnceWith("completed");
  },
  90_000,
);

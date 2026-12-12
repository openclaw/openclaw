import { expect, it } from "vitest";
import { userEvent } from "vitest/browser";
import { createTestGatewayClient } from "../test-helpers/gateway-client.ts";
import { bytesToBase64 } from "./bytes-base64.ts";
import { GatewaySpeechPlayback, type SpeechSegment } from "./speech-playback.ts";

it.each([
  ["pcm_16000", 3_200],
  ["ulaw_8000", 800],
  ["alaw_8000", 800],
] as const)("plays raw ElevenLabs %s at the reported rate", async (outputFormat, size) => {
  const client = createTestGatewayClient(async () => ({
    provider: "elevenlabs",
    outputFormat,
    audioBase64: bytesToBase64(new Uint8Array(size)),
  }));
  const playback = new GatewaySpeechPlayback();
  const button = document.body.appendChild(document.createElement("button"));
  let duration = 0;
  button.addEventListener(
    "click",
    () => {
      const audio = playback.prepare(client);
      audio.addEventListener("ended", () => {
        duration = audio.duration;
      });
    },
    { once: true },
  );
  try {
    await userEvent.click(button);
    const segments = new ReadableStream<SpeechSegment>({
      start(controller) {
        controller.enqueue({ text: "Reply", signal: new AbortController().signal });
        controller.close();
      },
    });
    await playback.speak(client, segments, "talk.speak");
    expect(duration).toBeCloseTo(0.1, 3);
  } finally {
    playback.stop();
    button.remove();
  }
});

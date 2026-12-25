import { expect, it } from "vitest";
import { saveMediaBuffer } from "../../../media/store.js";
import { buildPersistedUserTurnMessage } from "../../../sessions/user-turn-transcript.js";
import { withOpenClawTestState } from "../../../test-utils/openclaw-test-state.js";
import { materializeProviderContext } from "./images.js";

const wav = Buffer.from(
  "524946462800000057415645666d74201000000001000100803e0000007d000002001000646174610400000001000200",
  "hex",
);

it("sends a chat-app recording with its own message only", async () => {
  await withOpenClawTestState({ label: "turn-audio" }, async (state) => {
    const saved = await saveMediaBuffer(wav, "audio/wav", "inbound", wav.length, "clip.wav");
    const voice = buildPersistedUserTurnMessage({
      text: "[Audio] hello",
      timestamp: 1,
      media: [
        {
          url: `media://inbound/${saved.id}`,
          contentType: "audio/wav",
          kind: "audio",
          nativeAudio: true,
          audioUpload: true,
          audioTurnOnly: true,
          transcribed: true,
        },
      ],
    });
    const request = async (later: boolean) =>
      await materializeProviderContext({
        workspaceDir: state.workspaceDir,
        supportsNativeAudio: true,
        context: {
          messages: [
            voice,
            ...(later ? [{ role: "user" as const, content: "thanks", timestamp: 2 }] : []),
          ] as never,
        },
      });
    const audio = { type: "audio", data: wav.toString("base64"), mimeType: "audio/wav" };
    expect((await request(false)).messages[0]?.content).toContainEqual(audio);
    const [earlier] = (await request(true)).messages;
    expect(JSON.stringify(earlier)).toContain("hello");
    expect(JSON.stringify(earlier)).not.toContain(audio.data);
  });
});

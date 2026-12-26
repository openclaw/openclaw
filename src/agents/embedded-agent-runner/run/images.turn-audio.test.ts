import { expect, it } from "vitest";
import { saveMediaBuffer } from "../../../media/store.js";
import { buildPersistedUserTurnMessage } from "../../../sessions/user-turn-transcript.js";
import { withOpenClawTestState } from "../../../test-utils/openclaw-test-state.js";
import { materializeProviderContext } from "./images.js";

const wav = Buffer.from(
  "524946462800000057415645666d74201000000001000100803e0000007d000002001000646174610400000001000200",
  "hex",
);

it("sends a chat-app recording until its turn is answered", async () => {
  await withOpenClawTestState({ label: "turn-audio" }, async (state) => {
    const saved = await saveMediaBuffer(wav, "audio/wav", "inbound", wav.length, "clip.wav");
    const voice = buildPersistedUserTurnMessage({
      idempotencyKey: "voice",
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
    const reply = (content: unknown[], stopReason: string) => ({
      role: "assistant",
      content,
      stopReason,
      timestamp: 2,
    });
    const tool = [
      reply([{ type: "toolCall", id: "t1", name: "status", arguments: {} }], "toolUse"),
      {
        role: "toolResult",
        toolCallId: "t1",
        toolName: "status",
        content: [{ type: "text", text: "ok" }],
        timestamp: 3,
      },
    ];
    const user = { role: "user", content: "and this", timestamp: 4, idempotencyKey: "text" };
    let currentTurnKey: string | undefined;
    const answered = reply([{ type: "text", text: "done" }], "stop");
    const failed = reply([], "error");
    const audio = wav.toString("base64");
    const sends = async (...later: unknown[]) => {
      const request = await materializeProviderContext({
        workspaceDir: state.workspaceDir,
        supportsNativeAudio: true,
        currentTurnKey,
        context: { messages: [voice, ...later] as never },
      });
      expect(JSON.stringify(request.messages[0])).toContain("hello");
      return JSON.stringify(request).includes(audio);
    };
    expect(await sends()).toBe(true);
    expect(await sends(...tool)).toBe(true);
    expect(await sends(...tool, user)).toBe(false);
    expect(await sends(failed)).toBe(true);
    expect(await sends(answered, user)).toBe(false);
    expect(await sends(...tool, answered, user)).toBe(false);
    expect(await sends(failed, user)).toBe(false);
    currentTurnKey = "voice";
    expect(await sends(...tool, user)).toBe(true);
    // The voice turn was interrupted after a tool call; this run answers the later text.
    currentTurnKey = "text";
    expect(await sends(...tool, user)).toBe(false);
  });
});

import { expect, it } from "vitest";
import { saveMediaBuffer } from "../../../media/store.js";
import { buildPersistedUserTurnMessage } from "../../../sessions/user-turn-transcript.js";
import { withOpenClawTestState } from "../../../test-utils/openclaw-test-state.js";
import { materializeProviderContext } from "./images.js";

it("gives the newest video the request budget before retained videos", async () => {
  await withOpenClawTestState({ label: "video-budget" }, async (state) => {
    const message = async (name: string, timestamp: number) => {
      const bytes = Buffer.alloc(9 * 1024 * 1024);
      bytes.write("\0\0\0\x18ftypmp42\0\0\0\0mp42isom", 0, "latin1");
      const saved = await saveMediaBuffer(bytes, "video/mp4", "inbound", bytes.length, name);
      return buildPersistedUserTurnMessage({
        text: name,
        timestamp,
        media: [{ url: `media://inbound/${saved.id}`, contentType: "video/mp4", kind: "video" }],
      });
    };
    const messages = [await message("old.mp4", 1), await message("new.mp4", 2)];
    const request = await materializeProviderContext({
      workspaceDir: state.workspaceDir,
      supportsNativeAudio: false,
      supportsNativeVideo: true,
      context: { messages: messages as never },
    });
    const types = request.messages.map(({ content }) =>
      Array.isArray(content) ? content.map((part) => part.type) : [],
    );
    expect(types[0]).not.toContain("video");
    expect(types[1]).toContain("video");
  });
});

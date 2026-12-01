import fs from "node:fs/promises";
import path from "node:path";
import { readSessionTranscriptRawDelta } from "openclaw/plugin-sdk/session-transcript-runtime";
import { afterAll, describe, expect, it } from "vitest";
import {
  appendTranscriptMessage,
  upsertSessionEntryCore,
} from "../../../config/sessions/session-accessor.js";
import { buildPersistedUserTurnMessage } from "../../../sessions/user-turn-transcript.js";
import { captureEnv, setTestEnvValue } from "../../../test-utils/env.js";
import { useSessionStoreTempDirs } from "../../../test-utils/session-state-cleanup.js";
import { convertToLlm } from "../../sessions/messages.js";
import { SessionManager } from "../../sessions/session-manager.js";
import { materializeProviderContext } from "./images.js";

const tempDirs = useSessionStoreTempDirs(afterAll, "openclaw-video-transcript-replay-");
const MP4 = Buffer.from("0000001c6674797069736f6d0000000069736f6d0000000000000000", "hex");
const WAV = Buffer.from(
  "524946462600000057415645666d74201000000001000100401f0000803e00000200100064617461020000000000",
  "hex",
);

describe("native media transcript replay", () => {
  it.each([
    { kind: "video" as const, mimeType: "video/mp4", file: "history.mp4", bytes: MP4 },
    { kind: "audio" as const, mimeType: "audio/wav", file: "history.wav", bytes: WAV },
  ])(
    "replays native $kind after reopening the canonical transcript",
    async ({ kind, mimeType, file, bytes }) => {
      const stateDir = tempDirs.make();
      const inboundDir = path.join(stateDir, "media", "inbound");
      await fs.mkdir(inboundDir, { recursive: true });
      await fs.writeFile(path.join(inboundDir, file), bytes);
      const env = captureEnv(["OPENCLAW_STATE_DIR"]);
      setTestEnvValue("OPENCLAW_STATE_DIR", stateDir);
      const target = {
        agentId: "main",
        sessionId: "video-replay",
        sessionKey: "agent:main:video-replay",
        storePath: path.join(stateDir, "sessions.json"),
      };
      const persisted = buildPersistedUserTurnMessage({
        text: "inspect historical media",
        media: [
          {
            kind,
            contentType: mimeType,
            sizeBytes: bytes.length,
            url: `media://inbound/${file}`,
            ...(kind === "audio" ? { nativeAudio: true } : { hydrationSuppressed: true }),
          },
        ],
      });
      const serialized = JSON.stringify(persisted);
      expect(serialized).toContain(`media://inbound/${file}`);
      expect(serialized).not.toContain(bytes.toString("base64"));
      expect(serialized).not.toContain(stateDir);

      try {
        await upsertSessionEntryCore(target, {
          sessionId: target.sessionId,
          updatedAt: 1,
        });
        await appendTranscriptMessage(target, {
          cwd: stateDir,
          eventId: "historical-user",
          message: persisted,
          now: 1,
        });

        const reopened = SessionManager.open(target, stateDir).buildSessionContext();
        const provider = await materializeProviderContext({
          context: { systemPrompt: "system", messages: convertToLlm(reopened.messages), tools: [] },
          workspaceDir: stateDir,
          nativeAudio: kind === "audio",
        });
        expect(provider.messages[0]?.content).toEqual([
          { type: "text", text: "inspect historical media" },
          { type: kind, data: bytes.toString("base64"), mimeType },
        ]);

        const raw = await readSessionTranscriptRawDelta({
          ...target,
          maxBytes: 100_000,
          maxEvents: 100,
        });
        expect(JSON.stringify(raw)).toContain(`media://inbound/${file}`);
        expect(JSON.stringify(raw)).not.toContain(bytes.toString("base64"));
      } finally {
        env.restore();
      }
    },
  );
});

import assert from "node:assert/strict";
import { it } from "vitest";
import { expectSoundRecall } from "./audio-recall.test-support.js";

it.runIf(process.env.OPENCLAW_LIVE_TEST === "1" && Boolean(process.env.GEMINI_API_KEY))(
  "ranks synthetic beeps and hums with Gemini Embedding 2",
  async () => {
    const apiKey = process.env.GEMINI_API_KEY;
    assert(apiKey);
    await expectSoundRecall({ config: {}, model: "gemini-embedding-2", remote: { apiKey } });
  },
  90_000,
);

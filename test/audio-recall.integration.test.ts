import assert from "node:assert/strict";
import { withServer } from "openclaw/plugin-sdk/test-env";
import { expect, it } from "vitest";
import { z } from "zod";
import { openSoundRecall } from "../examples/audio-recall/recall.js";
import { expectSoundRecall, googleAdapter } from "./audio-recall.test-support.js";

it("finds different timestamps from sound when the displayed transcripts are identical", async () => {
  // Real Gemini adapter, loopback model fixture. Measure positive crossings
  // in the WAV samples received on the wire, never the locator or clip order.
  const document = z.object({
    requests: z.tuple([
      z.object({
        content: z.object({
          parts: z.tuple([
            z.object({
              inlineData: z.object({ mimeType: z.literal("audio/wav"), data: z.string() }),
            }),
          ]),
        }),
      }),
    ]),
  });
  const query = z.object({
    content: z.object({ parts: z.tuple([z.object({ text: z.string() })]) }),
  });
  await withServer(
    (req, res) => {
      void (async () => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          chunks.push(Buffer.from(chunk));
        }
        const body: unknown = JSON.parse(Buffer.concat(chunks).toString());
        const doc = document.safeParse(body);
        assert.equal(req.method, "POST");
        assert.equal(
          req.url,
          doc.success
            ? "/models/gemini-embedding-2:batchEmbedContents"
            : "/models/gemini-embedding-2:embedContent",
        );
        let high: boolean;
        if (doc.success) {
          const wav = Buffer.from(doc.data.requests[0].content.parts[0].inlineData.data, "base64");
          assert.equal(wav.subarray(8, 12).toString(), "WAVE");
          let crossings = 0;
          for (let i = 46; i < wav.length; i += 2) {
            if (wav.readInt16LE(i - 2) <= 0 && wav.readInt16LE(i) > 0) {
              crossings++;
            }
          }
          high = crossings > 500;
        } else {
          const text = query.parse(body).content.parts[0].text;
          assert.match(text, /repeating beep|steady hum/);
          high = text.includes("repeating beep");
        }
        const values = Array.from({ length: 128 }, (_, i) => Number(i === Number(high)));
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify(doc.success ? { embeddings: [{ values }] } : { embedding: { values } }),
        );
      })().catch(() => {
        res.statusCode = 400;
        res.end("Unexpected fixture input");
      });
    },
    async (baseUrl) => {
      await expectSoundRecall({
        model: "gemini-embedding-2",
        dimensions: 128,
        config: {
          models: {
            providers: { google: { baseUrl, models: [], request: { allowPrivateNetwork: true } } },
          },
        },
        remote: { baseUrl, apiKey: "synthetic-test-key" },
      });
    },
  );
});

it("refuses a text-only model rather than sending it audio", async () => {
  await expect(
    openSoundRecall(
      googleAdapter(),
      { config: {}, model: "gemini-embedding-001" },
      "synthetic-session",
    ),
  ).rejects.toThrow("does not advertise audio");
});

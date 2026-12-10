import { writeFile } from "node:fs/promises";

// OpenAI PCM output is 24 kHz, 16-bit little-endian mono.
const sampleRate = 24000;
const key = process.env.OPENAI_API_KEY?.trim();
const [text, output] = process.argv.slice(2);
if (!text?.trim() || !output || !key) {
  throw new Error("Set OPENAI_API_KEY and run: node make-clip.mjs <spoken text> <output.wav>");
}
const response = await fetch("https://api.openai.com/v1/audio/speech", {
  method: "POST",
  headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
  body: JSON.stringify({
    model: "gpt-4o-mini-tts",
    voice: "alloy",
    input: text,
    response_format: "pcm",
  }),
  signal: AbortSignal.timeout(60_000),
});
if (!response.ok) {
  throw new Error("OpenAI speech synthesis failed (HTTP " + response.status + ")");
}
const speech = Buffer.from(await response.arrayBuffer());
if (!speech.length || speech.length % 2 !== 0) {
  throw new Error("OpenAI speech synthesis did not return complete PCM16 samples");
}
const silence = Buffer.alloc(sampleRate / 2); // 250 ms of PCM16 at each end
const dataBytes = speech.length + silence.length * 2;
const header = Buffer.alloc(44);
header.write("RIFF", 0);
header.writeUInt32LE(dataBytes + 36, 4);
header.write("WAVEfmt ", 8);
header.writeUInt32LE(16, 16);
header.writeUInt16LE(1, 20); // PCM
header.writeUInt16LE(1, 22); // mono
header.writeUInt32LE(sampleRate, 24);
header.writeUInt32LE(sampleRate * 2, 28);
header.writeUInt16LE(2, 32);
header.writeUInt16LE(16, 34);
header.write("data", 36);
header.writeUInt32LE(dataBytes, 40);
await writeFile(output, Buffer.concat([header, silence, speech, silence]), { flag: "wx" });

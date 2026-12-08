import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { Client, CommandInteraction, createInteraction } from "../internal/discord.js";
import { createInternalInteractionPayload } from "../internal/test-builders.test-support.js";
import { createDiscordLoopbackRest } from "../send.test-harness.js";
import {
  deliverDiscordInteractionReply,
  resolveDiscordInteractionReplyOptions,
} from "./native-command-reply.js";

// Two actual GIF frames, enlarged with valid GIF comment blocks rather than trailing junk.
function gif(bytes: number) {
  const image = Buffer.from(
    "47494638396101000100800000000000ffffff" +
      "21ff0b4e45545343415045322e300301000000" +
      "21f904000a0000002c0000000001000100000202440100" +
      "21f904000a0000002c00000000010001000002024c0100",
    "hex",
  );
  const parts = [image, Buffer.from([0x21, 0xfe])];
  let remaining = bytes - image.length - 4;
  while (remaining > 0) {
    const length = Math.min(255, remaining - 1);
    parts.push(Buffer.from([length]), Buffer.alloc(length, 65));
    remaining -= length + 1;
  }
  parts.push(Buffer.from([0, 0x3b]));
  return Buffer.concat(parts);
}

function pdf() {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Contents 4 0 R >>",
    "<< /Length 0 >>\nstream\n\nendstream",
  ];
  let text = "%PDF-1.4\n";
  const offsets = objects.map((body, index) => {
    const offset = text.length;
    text += `${index + 1} 0 obj\n${body}\nendobj\n`;
    return offset;
  });
  const start = text.length;
  text += "xref\n0 5\n0000000000 65535 f \n";
  text += offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("");
  return Buffer.from(text + `trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`);
}

it.each([
  ["control", 5, true],
  ["oversized", 7, false],
] as const)("retains the caption and PDF with a real GIF (%s)", async (_name, gifMb, attachGif) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "discord-slash-media-"));
  const loopback = await createDiscordLoopbackRest();
  const client = new Client({ clientId: "app1", token: "fixture-token" }, { commands: [] });
  client.rest = loopback.rest;
  const interaction = createInteraction(
    client,
    createInternalInteractionPayload({ id: "slash", token: "fixture" }),
  );
  const gifFile = path.join(dir, "animation.gif");
  const pdfFile = path.join(dir, "report.pdf");
  const animation = gif(gifMb * 1024 * 1024);
  const document = pdf();
  try {
    if (!(interaction instanceof CommandInteraction)) {
      throw new Error("Expected a command interaction");
    }
    await fs.writeFile(gifFile, animation);
    await fs.writeFile(pdfFile, document);
    const cfg = { channels: { discord: { mediaMaxMb: 100 } } };
    await deliverDiscordInteractionReply({
      ...resolveDiscordInteractionReplyOptions({
        cfg,
        accountId: "default",
        discordConfig: cfg.channels.discord,
      }),
      interaction,
      mediaLocalRoots: [dir],
      payload: { text: "Slash report ready", mediaUrls: [gifFile, pdfFile] },
    });
    const upload = loopback.requests.find((request) => request.path?.includes("/webhooks/"));
    expect(upload?.body).toContain("Slash report ready");
    expect(upload?.body).toContain('filename="report.pdf"');
    expect(upload?.body.includes('filename="animation.gif"')).toBe(attachGif);
    if (!attachGif) {
      expect(upload?.body).toContain("animation.gif: Delivery failed.");
    }
  } finally {
    await loopback.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

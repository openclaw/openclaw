import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  createTestRegistry,
  resetPluginRuntimeStateForTest,
  setActivePluginRegistry,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { afterEach, beforeEach, expect, it } from "vitest";
import { mergeDiscordAccountConfig } from "../accounts.js";
import { discordSetupPlugin } from "../channel.setup.js";
import { Client, CommandInteraction, createInteraction } from "../internal/discord.js";
import { createInternalInteractionPayload } from "../internal/test-builders.test-support.js";
import { createDiscordLoopbackRest } from "../send.test-harness.js";
import {
  deliverDiscordInteractionReply,
  resolveDiscordInteractionReplyOptions,
} from "./native-command-reply.js";

beforeEach(() =>
  setActivePluginRegistry(
    createTestRegistry([{ pluginId: "discord", source: "test", plugin: discordSetupPlugin }]),
  ),
);
afterEach(resetPluginRuntimeStateForTest);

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
  ["control", 5, 100, true, 20],
  ["configured cap", 7, 100, true, undefined],
  ["default cap", 7, undefined, true, undefined],
  ["account cap exceeded", 7, 6, false, 20],
  ["interaction cap exceeded", 21, undefined, false, 20],
] as const)("retains the caption and PDF (%s)", async (_, gifMb, mediaMaxMb, attachGif, capMb) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "discord-slash-media-"));
  const loopback = await createDiscordLoopbackRest();
  const client = new Client({ clientId: "app1", token: "fixture-token" }, { commands: [] });
  client.rest = loopback.rest;
  const interaction = createInteraction(
    client,
    createInternalInteractionPayload({
      id: "slash",
      token: "fixture",
      attachment_size_limit: capMb === undefined ? undefined : capMb * 1024 * 1024,
    }),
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
    const cfg = {
      channels: {
        discord: {
          ...(mediaMaxMb === undefined ? {} : { mediaMaxMb: 100 }),
          accounts: { test: { mediaMaxMb } },
        },
      },
    };
    await deliverDiscordInteractionReply({
      ...resolveDiscordInteractionReplyOptions({
        cfg,
        accountId: "test",
        discordConfig: mergeDiscordAccountConfig(cfg, "test"),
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
    } else {
      expect(upload?.body).not.toContain("Delivery failed.");
    }
  } finally {
    await loopback.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

it.each([10, 11])(
  "delivers a caption and all %i files within Discord's attachment limit",
  async (count) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "discord-slash-attachments-"));
    const tooManyFiles = (body: string) => [...body.matchAll(/filename="[^"]+"/g)].length > 10;
    const loopback = await createDiscordLoopbackRest({
      status: (request) => (tooManyFiles(request.body) ? 400 : 200),
      respond: (request) =>
        tooManyFiles(request.body)
          ? { code: 30015, message: "Maximum number of attachments in a message reached (10)" }
          : undefined,
    });
    const client = new Client({ clientId: "app1", token: "fixture-token" }, { commands: [] });
    client.rest = loopback.rest;
    const interaction = createInteraction(
      client,
      createInternalInteractionPayload({ id: "slash", token: "fixture" }),
    );
    const expectedFiles = Array.from({ length: count }, (_, index) => ({
      name: `report-${index + 1}.txt`,
      text: `Report ${index + 1}\n`,
    }));
    try {
      if (!(interaction instanceof CommandInteraction)) {
        throw new Error("Expected a command interaction");
      }
      await Promise.all(
        expectedFiles.map((file) => fs.writeFile(path.join(dir, file.name), file.text)),
      );
      await deliverDiscordInteractionReply({
        cfg: {},
        interaction,
        payload: {
          text: "Reports ready",
          mediaUrls: expectedFiles.map((file) => path.join(dir, file.name)),
        },
        mediaLocalRoots: [dir],
        textLimit: 2000,
        chunkMode: "length",
      });
      const receivedFiles: typeof expectedFiles = [];
      const receivedText: string[] = [];
      for (const request of loopback.requests) {
        const form = await new Response(request.body, {
          headers: { "Content-Type": request.contentType ?? "" },
        }).formData();
        const payloadJson = form.get("payload_json");
        if (typeof payloadJson !== "string") {
          throw new Error("Expected multipart payload metadata");
        }
        const payload = JSON.parse(payloadJson) as { content?: string };
        if (payload.content) {
          receivedText.push(payload.content);
        }
        for (const [key, value] of form) {
          if (key.startsWith("files[") && typeof value !== "string") {
            receivedFiles.push({ name: value.name, text: await value.text() });
          }
        }
      }
      expect(receivedText).toEqual(["Reports ready"]);
      expect(receivedFiles).toEqual(expectedFiles);
    } finally {
      await loopback.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  },
);

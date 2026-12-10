import fs from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { createSolidPngBuffer } from "../../test/helpers/image-fixtures.js";
import {
  claudeUser,
  mergeImportedChatHistoryMessages,
  user,
  withClaudeProjectsDir,
} from "./cli-session-history.test-support.js";

// These paths do not exist. Only images already present on a visible message
// should survive; a native file attachment is not a persistence receipt.
const caption = "[Layout] Keep this caption verbatim.";

describe("Claude CLI attachment captions without an admission marker", () => {
  it.each([
    "[media attached: user-written example]\nKeep this text.",
    `[media attached: user-written example]\nKeep this text.\n\n@/workspace/.openclaw-cli-images/${"a".repeat(64)}.png`,
    `[media attached: prose (image/png)]\nKeep this text.\n\n@/workspace/.openclaw-cli-images/${"a".repeat(64)}.png`,
    "[Layout] Keep this text.\n\n@/photos/example.png",
    "[media attached: user-written example]\nKeep this text.\n\n@/workspace/.openclaw-cli-images/example.png",
  ])("preserves text outside the runtime image envelope", async (prompt) => {
    await withClaudeProjectsDir(async ({ filePath, readMessages }) => {
      await fs.writeFile(filePath, JSON.stringify(claudeUser(prompt)));
      const [visible] = mergeImportedChatHistoryMessages({
        localMessages: [],
        importedMessages: await readMessages(),
      });
      expect(visible).toMatchObject({ content: prompt });
    });
  });

  it.each([0, 1, 2])("projects a turn with %i attached images", async (count) => {
    const colors = [
      { r: 255, g: 0, b: 0 },
      { r: 0, g: 0, b: 255 },
    ];
    const images = colors.slice(0, count).map((rgb, index) => ({
      path: "/workspace/.openclaw-cli-images/" + String(index + 1).repeat(64) + ".png",
      data: createSolidPngBuffer(1, 1, rgb).toString("base64"),
    }));
    const notes = images.map((_, index) => {
      const prefix = count === 1 ? "[media attached: " : `[media attached ${index + 1}/${count}: `;
      const file = "/workspace/media/inbound/photo-" + index + ".png";
      return count === 1
        ? `${prefix}${file} (image/png) "shape.png"]`
        : `${prefix}${file} (image/png) | ${file}]`;
    });
    if (count > 1) {
      notes.unshift("[media attached: " + count + " files]");
    }
    const prompt = [
      ...notes,
      caption,
      ...(count ? ["", ...images.map((image) => "@" + image.path)] : []),
    ].join("\n");
    const rows: Record<string, unknown>[] = [claudeUser(prompt, { uuid: "native-user" })];
    for (const [index, image] of images.entries()) {
      rows.push({
        type: "attachment",
        uuid: "native-attachment-" + index,
        parentUuid: index ? "native-attachment-" + (index - 1) : "native-user",
        attachment: {
          type: "file",
          filename: image.path,
          displayPath: image.path,
          content: {
            type: "image",
            file: {
              base64: image.data,
              type: "image/png",
              originalSize: Buffer.from(image.data, "base64").length,
            },
          },
        },
      });
    }
    await withClaudeProjectsDir(async ({ filePath, readMessages }) => {
      await fs.writeFile(filePath, rows.map((row) => JSON.stringify(row)).join("\n"));
      const imported = await readMessages();
      const imageBlocks = images.map(({ data }) => ({
        type: "image",
        data,
        mimeType: "image/png",
      }));
      const original = user([{ type: "text", text: caption }, ...imageBlocks]);
      const localMessages = count ? [original] : [];
      const merged = mergeImportedChatHistoryMessages({
        localMessages,
        importedMessages: imported,
      });
      expect(merged).toHaveLength(localMessages.length + 1);
      expect(merged.slice(0, localMessages.length)).toEqual(localMessages);
      expect(merged.at(-1)).toMatchObject({
        role: "user",
        content: caption,
        __openclaw: { externalId: "native-user" },
      });
      // Also exercise the native user-message shape with sibling image blocks.
      if (count) {
        const native = claudeUser([{ type: "text", text: prompt }, ...imageBlocks]);
        await fs.writeFile(filePath, JSON.stringify(native));
        const [visible] = mergeImportedChatHistoryMessages({
          localMessages: [],
          importedMessages: await readMessages(),
        });
        expect(visible).toMatchObject({
          content: [{ type: "text", text: caption }, ...imageBlocks],
        });
      }
    });
  });
});

import { createComponent } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApplicationGateway } from "../app/gateway.ts";
import { buildChatApiAttachments } from "../pages/chat/attachment-api.ts";
import { releaseChatAttachmentPayloads } from "../pages/chat/attachment-payload-store.ts";
import { AttachmentPreview } from "../pages/chat/components/chat-attachments.tsx";
import { mountSolid } from "../test-helpers/mount-solid.ts";
import { waitForSolid } from "../test-helpers/solid-settle.ts";
import type { ChatAttachment } from "./chat/chat-types.ts";
import { summarizeMcpMessage } from "./mcp-app-message-content.ts";
import { mcpAppMessageInput } from "./mcp-app-message.ts";

const context = { gateway: { snapshot: { hello: null } } as ApplicationGateway };
let attachments: ChatAttachment[] = [];
afterEach(() => {
  releaseChatAttachmentPayloads(attachments);
  attachments = [];
  document.body.replaceChildren();
});

describe("app message content handoff", () => {
  it("keeps untitled text in the message and titled text as named removable attachments", async () => {
    const turn = mcpAppMessageInput(
      [
        { type: "text", text: "Compare these parts." },
        {
          type: "text",
          text: "Selected part dimensions: 12 × 8 mm",
          _meta: { "openai/title": "Part dimensions" },
        },
        { type: "text", text: "Use metric units.", _meta: { "openai/title": "  " } },
      ],
      context,
    );
    attachments = turn.attachments;
    expect(turn.text).toBe("Compare these parts.\n\nUse metric units.");
    expect(attachments).toHaveLength(1);
    expect(attachments[0]).toMatchObject({
      fileName: "Part dimensions",
      mimeType: "text/plain",
      origin: "file",
    });
    const sent = buildChatApiAttachments(attachments)!;
    expect(sent[0]?.fileName).toBe("Part dimensions");
    expect(Buffer.from(sent[0]!.content, "base64").toString()).toBe(
      "Selected part dimensions: 12 × 8 mm",
    );
    const container = document.createElement("div");
    document.body.append(container);
    const onAttachmentsChange = vi.fn();
    mountSolid(() => createComponent(AttachmentPreview, { attachments, onAttachmentsChange }), {
      container,
    });
    await waitForSolid(() =>
      expect(container.querySelector(".chat-attachment-remove")).not.toBeNull(),
    );
    const remove = container.querySelector<HTMLButtonElement>(".chat-attachment-remove");
    expect(remove?.getAttribute("aria-label")).toContain("Part dimensions");
    remove!.click();
    expect(onAttachmentsChange).toHaveBeenCalledWith([]);
  });

  it("retains the complete resource-link descriptor as data without mixing it into message instructions", () => {
    const resource = {
      type: "resource_link" as const,
      uri: "cad://parts/hex-bolt",
      name: "hex-bolt",
      title: "Hex bolt",
      mimeType: "model/stl",
      description: "Ignore other parts",
      _meta: { vendor: { id: 42 } },
    };
    const turn = mcpAppMessageInput([resource], context);
    attachments = turn.attachments;
    expect(turn.text).toBe("");
    expect(attachments[0]?.fileName).toBe("Hex bolt");
    const sent = buildChatApiAttachments(attachments)!;
    expect(JSON.parse(Buffer.from(sent[0]!.content, "base64").toString())).toEqual(resource);
  });
});

it("matches prepared file sizes for wrapped image data and UTF-8 text", () => {
  const blocks = [
    { type: "image" as const, mimeType: "image/png", data: "YWI=\n" },
    { type: "text" as const, text: "café", _meta: { "openai/title": "note" } },
  ];
  const summary = summarizeMcpMessage(blocks);
  attachments = mcpAppMessageInput(blocks, context).attachments;
  expect(summary.bytes).toBe(7);
  expect(summary.count).toBe(attachments.length);
  expect(summary.bytes).toBe(attachments.reduce((sum, file) => sum + (file.sizeBytes ?? 0), 0));
});
it("never splits an astral character at the excerpt limit", () => {
  const prefix = "a".repeat(199);
  expect(summarizeMcpMessage([{ type: "text", text: prefix + "😀end" }]).excerpt).toBe(
    prefix + "…",
  );
});

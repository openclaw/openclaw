import fs from "node:fs/promises";
import path from "node:path";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, describe, expect, it } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import {
  loadTranscriptEvents,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import { readTranscriptEventMessage } from "../../config/sessions/session-accessor.sqlite-read.js";
import { resolveManagedOutgoingMediaArtifactDownload } from "../../gateway/managed-image-attachments.js";
import { listManagedImageRecordEntries } from "../../gateway/managed-image-record-store.js";
import { shouldUseInternalSourceReplySink } from "../../infra/outbound/internal-source-reply.js";
import { readAssistantDisplayContent } from "../../shared/assistant-display-content.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { createMessageTool } from "./message-tool-execution.js";

function createCurrentSourceMessageTool(
  params: NonNullable<Parameters<typeof createMessageTool>[0]> = {},
) {
  const options: NonNullable<Parameters<typeof createMessageTool>[0]> = {
    config: { agents: { entries: { main: {} } } },
    preparedMessageToolCatalog: { version: 0, channels: [], getChannel: () => undefined },
    currentChannelProvider: "webchat",
    sourceReplyDeliveryMode: "automatic",
    agentSessionKey: "agent:main:webchat:dm:dashboard",
    runId: "webchat-run",
    ...params,
  };
  setRuntimeConfigSnapshot(options.config ?? {});
  return createMessageTool(options);
}

afterEach(() => clearRuntimeConfigSnapshot());

describe("explicit current WebChat attachment routing", () => {
  it.each([
    { channel: "webchat" },
    { channel: "webchat", target: "agent:main:dashboard:pdf-downloads" },
    { target: "agent:main:dashboard:pdf-downloads" },
  ])("delivers downloadable PDFs to the explicit current WebChat route %j", async (route) => {
    await withOpenClawTestState(
      { layout: "state-only", prefix: "message-tool-source-pdf-" },
      async (state) => {
        const { stateDir, workspaceDir } = state;
        const sessionKey = "agent:main:dashboard:pdf-downloads";
        const sessionId = "pdf-downloads-session";
        const storePath = path.join(stateDir, "agents", "main", "sessions", "sessions.json");
        const scope = { agentId: "main", sessionKey, sessionId, storePath };
        const config = {
          agents: { entries: { main: { workspace: workspaceDir } } },
          tools: { profile: "full" as const },
        };
        await fs.mkdir(workspaceDir, { recursive: true });
        const names = ["counter.pdf", "header.pdf"];
        const pdf = Buffer.from("%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n");
        for (const name of names) {
          await fs.writeFile(path.join(workspaceDir, name), pdf);
        }
        await replaceSessionEntry(scope, { sessionId, chatType: "direct", updatedAt: 1 });
        const tool = createCurrentSourceMessageTool({
          config,
          workspaceDir,
          agentSessionKey: sessionKey,
          currentChannelId: sessionKey,
          runSessionKey: sessionKey,
          sessionId,
          agentId: "main",
        });
        const result = await tool.execute("publish-pdfs", {
          action: "send",
          ...route,
          attachments: names.map((name) => ({
            media: path.join(workspaceDir, name),
            name,
            mimeType: "application/pdf",
            type: "file",
          })),
        });
        expect(result.details).toMatchObject({
          sourceReplySink: "internal-ui",
          sourceReplyTranscriptOwner: true,
        });
        for (const name of names) {
          await fs.rm(path.join(workspaceDir, name));
        }
        const assistants = (await loadTranscriptEvents(scope))
          .map(readTranscriptEventMessage)
          .filter((message) => message?.role === "assistant");
        expect(assistants).toHaveLength(1);
        const attachments = readAssistantDisplayContent(assistants[0]).filter(
          (block) => block.type === "attachment",
        );
        expect(attachments).toHaveLength(2);
        for (const [index, block] of attachments.entries()) {
          const attachment = asOptionalRecord(block.attachment);
          expect(attachment).toMatchObject({ label: names[index], mimeType: "application/pdf" });
          const download = await resolveManagedOutgoingMediaArtifactDownload({
            sessionKey,
            agentId: "main",
            artifactId: String(attachment?.artifactId),
            stateDir,
          });
          expect(download).toMatchObject({
            type: "file",
            title: names[index],
            url: expect.stringContaining("/api/chat/media/outgoing/"),
          });
        }
        const records = await listManagedImageRecordEntries({ stateDir, sessionKey });
        expect(records).toHaveLength(2);
        for (const { record } of records) {
          const original = record.original;
          await expect(
            fs.readFile(path.join(original.mediaRoot, original.mediaSubdir, original.mediaId)),
          ).resolves.toEqual(pdf);
        }
      },
    );
  });

  it.each([
    { target: "agent:main:dashboard:other" },
    { target: "agent:main:webchat:dm:dashboard", to: "agent:main:dashboard:other" },
    { channelId: "agent:main:dashboard:other" },
    {
      target: "agent:main:webchat:dm:dashboard",
      targets: ["agent:main:webchat:dm:dashboard", "agent:main:dashboard:other"],
    },
  ])(
    "does not redirect an explicit WebChat destination into the current chat: %j",
    async (route) => {
      const tool = createCurrentSourceMessageTool();
      await expect(
        tool.execute("wrong-webchat-route", {
          action: "send",
          channel: "webchat",
          message: "Not for the current chat.",
          ...route,
        }),
      ).rejects.toThrow('Unknown channel "webchat"');
    },
  );

  it.each(["telegram", "webchat"])(
    "keeps an external session out of the private sink despite %s ambient context",
    async (currentChannelProvider) => {
      await expect(
        shouldUseInternalSourceReplySink(
          {
            cfg: {},
            action: "send",
            sourceReplyDeliveryMode: "message_tool_only",
            sessionKey: "agent:main:telegram:direct:123",
            toolContext: { currentChannelProvider, currentChannelId: "123" },
          },
          { channel: "webchat" },
        ),
      ).resolves.toBe(false);
    },
  );
});

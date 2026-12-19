import { createHash } from "node:crypto";
import type { TranscriptEvent } from "../config/sessions/session-accessor.js";

export function createLegacyWorkerPromptFixture(params: {
  text: string;
  imageData?: string;
  rule?: string;
  parentId?: string | null;
}) {
  const prefix = "Base\n<!-- OPENCLAW_CACHE_BOUNDARY -->\n## Rules\nBe brief.\n";
  const rule = params.rule ?? "Use the current rule.";
  const renderedPrefix = `Base\n<!-- OPENCLAW_CACHE_BOUNDARY -->\n## Rules\n${rule}\n`;
  const suffix = `\n\nSystem prompt update. The sections below replace their earlier versions; everything else in the system prompt is unchanged.\n\n## Rules\n${rule}\n`;
  const checkpoint = {
    prefix,
    renderedPrefix: prefix,
    hash: createHash("sha256").update(prefix).digest("hex"),
    routeKey: JSON.stringify(["provider", "model", "api", null, false, null, "openclaw", "direct"]),
    historyId: null,
    boundaryCount: 0,
    restart: true,
    tools: [],
  };
  const metadata = {
    unrelated: "preserved",
    ...(params.imageData === undefined ? {} : { media: [{ path: "/attachment.png" }] }),
  };
  const user = {
    type: "message",
    id: "legacy-user",
    parentId: "base-checkpoint",
    message: {
      role: "user",
      timestamp: 100,
      content: [
        { type: "text", text: params.text },
        ...(params.imageData === undefined
          ? []
          : [{ type: "image", mimeType: "image/png", data: params.imageData }]),
      ],
      __openclaw: {
        ...metadata,
        modelPromptProjection: { version: 1, text: `${params.text}${suffix}` },
      },
    },
  };
  const events: TranscriptEvent[] = [
    {
      type: "custom",
      id: "base-checkpoint",
      parentId: params.parentId ?? null,
      customType: "openclaw.system-prompt",
      data: checkpoint,
    },
    user,
    {
      type: "message",
      id: "answer",
      parentId: user.id,
      message: {
        role: "assistant",
        timestamp: 100,
        content: [{ type: "text", text: "OK" }],
        provider: "provider",
        model: "model",
        api: "api",
        stopReason: "stop",
        idempotencyKey: `worker-commit-${createHash("sha256").update("answer").digest("base64url")}`,
        __openclaw: { runId: "completed-worker-turn" },
      },
    },
    {
      type: "custom",
      id: "changed-checkpoint",
      parentId: "answer",
      customType: "openclaw.system-prompt",
      data: { ...checkpoint, renderedPrefix, restart: false },
    },
  ];
  return { checkpoint, renderedPrefix, metadata, user, events };
}

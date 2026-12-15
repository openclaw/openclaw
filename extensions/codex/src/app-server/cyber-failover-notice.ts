import type { CodexRunAttemptParams } from "./attempt-params.js";
import { emitCodexAppServerEvent } from "./run-attempt-lifecycle.js";

export type CodexCyberNoticeState = "escalated" | "unavailable";

export async function emitCodexCyberNotice(
  params: CodexRunAttemptParams,
  notice: { state: CodexCyberNoticeState; model?: string; fallbackModel: string },
): Promise<void> {
  await emitCodexAppServerEvent(params, {
    stream: "notice",
    data: {
      phase: "provider_policy",
      category: "cyber",
      state: notice.state,
      provider: "openai",
      ...(notice.model ? { model: notice.model } : {}),
      fallbackModel: notice.fallbackModel,
    },
  });
}

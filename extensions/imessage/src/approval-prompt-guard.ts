import { createApprovalReactionTargetStore } from "openclaw/plugin-sdk/approval-reaction-runtime";
import { createPluginStateErrorReporter } from "openclaw/plugin-sdk/plugin-state-runtime";
import { normalizeIMessageGuid } from "./message-guid.js";
import { getOptionalIMessageRuntime } from "./runtime.js";

type ApprovalPromptControls = { messageId?: string; optionIds?: readonly string[] };

const approvalPromptControls = createApprovalReactionTargetStore<{ approvalId: string }>({
  namespace: "imessage.approval-prompt-controls",
  maxEntries: 4000,
  defaultTtlMs: 24 * 60 * 60 * 1000,
  openStore: (params) => getOptionalIMessageRuntime()?.state.openKeyedStoreV2(params),
  logPersistentError: createPluginStateErrorReporter(
    getOptionalIMessageRuntime,
    "imessage",
    "approval-prompt-guard",
    "iMessage persistent approval prompt guard state failed",
  ),
  readPersistedTarget: (value) => {
    const approvalId = (value as { approvalId?: unknown } | undefined)?.approvalId;
    return typeof approvalId === "string" ? { approvalId } : null;
  },
});

function enumerateControlKeys({ messageId, optionIds = [] }: ApprovalPromptControls): string[] {
  const guid = normalizeIMessageGuid(messageId ?? "").toLowerCase();
  const options = optionIds.map((optionId) => optionId.trim().toLowerCase()).filter(Boolean);
  return [...(guid ? [`message:${guid}`] : []), ...options.map((option) => `option:${option}`)];
}

export async function protectIMessageApprovalPrompt(
  params: ApprovalPromptControls & { approvalId: string; ttlMs: number },
): Promise<void> {
  await Promise.all(
    enumerateControlKeys(params).map((key) =>
      approvalPromptControls.register(
        key,
        { approvalId: params.approvalId },
        { ttlMs: params.ttlMs },
      ),
    ),
  );
}

export async function assertNotIMessageApprovalPrompt(
  action: string,
  controls: ApprovalPromptControls,
): Promise<void> {
  for (const key of enumerateControlKeys(controls)) {
    if (await approvalPromptControls.lookup(key)) {
      throw new Error(
        `iMessage ${action} cannot target an approval prompt. An approver must answer it.`,
      );
    }
  }
}

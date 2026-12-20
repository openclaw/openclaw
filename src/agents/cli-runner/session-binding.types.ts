import type { SourceReplyDeliveryMode } from "../../auto-reply/source-reply-delivery-mode.types.js";

export type CliSessionBindingFacts = {
  extraSystemPromptStatic?: string;
  /**
   * The part of `extraSystemPromptStatic` that stays in the reusable CLI system prompt.
   * Backends that can resend a changed system prompt on resume bind to this alone, so
   * turn-only context does not restart them. Other backends keep binding to
   * `extraSystemPromptStatic`: their saved sessions were hashed with it, and a change
   * would invalidate them because they cannot resume through prompt drift.
   */
  persistentExtraSystemPrompt?: string;
  sourceReplyDeliveryMode?: SourceReplyDeliveryMode;
  requireExplicitMessageTarget?: boolean;
};

import type { InputRichMessage } from "grammy/types";
import type {
  InputRichBlock,
  TelegramRichBlocksDegradationReason,
} from "./src/rich-block-model.js";

// The rich wire path is blocks-only: caller-authored HTML (formatting.parseMode
// "HTML") stays on the legacy parse_mode HTML funnel even for rich accounts, so
// literal-newline and chunking semantics match what HTML callers authored against.
export type TelegramInputRichMessage = Omit<InputRichMessage, "blocks"> & {
  blocks: InputRichBlock[];
};

export type TelegramTextDeliveryPage = {
  plainText: string;
  sourceText: string;
  sourceTextMode: "html" | "markdown";
  fullSourceText?: string;
  htmlText?: string;
  /** A code-only page must remain inert even when formatted delivery is rejected. */
  literalOnly?: true;
  richMessage?: TelegramInputRichMessage;
  degradationReasons?: readonly TelegramRichBlocksDegradationReason[];
  fallback?: readonly TelegramTextDeliveryPage[];
};

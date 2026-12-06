import type { SessionPreviewItem } from "../../session-utils.types.js";

/** Default preview-owner fixture for Talk handler tests that do not override the read. */
export const defaultSessionPreviewItems: SessionPreviewItem[] = [
  { role: "user", text: "Earlier question" },
  { role: "assistant", text: "Earlier answer" },
  { role: "tool", text: "internal tool output" },
];

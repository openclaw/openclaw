import type { CliBackendInputImage } from "openclaw/plugin-sdk/cli-backend";

export function createClaudeUserInput(input: {
  text: string;
  uuid: string;
  sessionId?: string;
  hostGenerated?: boolean;
  images?: readonly CliBackendInputImage[];
}) {
  const images = input.images ?? [];
  return {
    type: "user",
    message: {
      role: "user",
      content: images.length
        ? [
            ...(input.text ? [{ type: "text", text: input.text }] : []),
            ...images.map(({ data, mimeType }) => ({
              type: "image",
              source: { type: "base64", media_type: mimeType, data },
            })),
          ]
        : input.text,
    },
    parent_tool_use_id: null,
    uuid: input.uuid,
    ...(input.hostGenerated ? { isSynthetic: true } : {}),
    ...(input.sessionId ? { session_id: input.sessionId } : {}),
  };
}

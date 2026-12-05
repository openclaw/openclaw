import type { Session } from "@muse-code/sdk";
import { buildCurrentInboundPrompt } from "openclaw/plugin-sdk/agent-harness-attempt-runtime";
import type { AgentHarnessAttemptParamsV2 } from "openclaw/plugin-sdk/agent-harness-runtime";

type MuseInputPart = Parameters<Session["sendUserTurn"]>[0]["input"][number];

/** MSP has no system/developer instruction field, so host and turn context ride in user input. */
export function buildMuseTurnInput(
  params: Pick<
    AgentHarnessAttemptParamsV2,
    "currentInboundContext" | "extraSystemPrompt" | "images" | "prompt"
  >,
  sessionContext: string,
): MuseInputPart[] {
  const prompt = buildCurrentInboundPrompt({
    context: params.currentInboundContext,
    prompt: params.prompt,
  });
  return [
    {
      type: "text",
      text: [sessionContext, params.extraSystemPrompt, prompt].filter(Boolean).join("\n\n"),
    },
    ...(params.images ?? []).map((image): MuseInputPart => ({
      type: "image",
      mediaType: image.mimeType,
      base64Data: image.data,
    })),
  ];
}

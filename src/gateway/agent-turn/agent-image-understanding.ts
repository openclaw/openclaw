import type { ActiveMediaModel } from "../../../packages/media-understanding-common/src/active-model.js";
import type { MsgContext } from "../../auto-reply/templating.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { MediaExecutionContext } from "../../media-understanding/provider-execution.js";
import type { MediaFact } from "../../media/media-facts.js";
import type { InputProvenance } from "../../sessions/input-provenance.js";

const GENERATED_IMAGE_UNINSPECTED_NOTE =
  "[Generated image not inspected: no vision model produced a description. Do not claim to have inspected its content; refer to it only by what was requested.]";

function isGeneratedImageCompletion(provenance: InputProvenance | undefined): boolean {
  return (
    provenance?.kind === "inter_session" &&
    provenance.sourceTool?.trim().toLowerCase() === "image_generate"
  );
}

export async function prepareAgentImageUnderstanding(params: {
  message: string;
  media: MediaFact[];
  cfg: OpenClawConfig;
  agentId: string;
  agentDir: string;
  workspaceDir: string;
  sessionKey?: string;
  channel?: string;
  chatType?: string;
  activeModel: ActiveMediaModel;
  execution?: MediaExecutionContext;
  inputProvenance?: InputProvenance;
}): Promise<{ message: string; media: MediaFact[] }> {
  const { message, media, sessionKey, channel, chatType, inputProvenance, ...runtime } = params;
  const ctx: MsgContext = {
    Body: message,
    media,
    SessionKey: sessionKey,
    AgentId: params.agentId,
    Provider: channel,
    ChatType: chatType,
  };
  const { applyMediaUnderstanding } = await import("../../media-understanding/apply.runtime.js");
  await applyMediaUnderstanding({ ...runtime, ctx });
  params.execution?.signal.throwIfAborted();
  if (
    !ctx.MediaUnderstanding?.some(
      (output) => output.kind === "image.description" && output.text.trim(),
    )
  ) {
    if (isGeneratedImageCompletion(inputProvenance)) {
      return {
        message: `${message}\n\n${GENERATED_IMAGE_UNINSPECTED_NOTE}`,
        media: media.map((fact) => Object.assign({}, fact, { hydrationSuppressed: true })),
      };
    }
    throw new Error(
      "Image attachments could not be analyzed. Configure agents.defaults.imageModel or tools.media.models with an available vision model, then retry.",
    );
  }
  return {
    message: ctx.agentText ?? message,
    media: media.map((fact) => Object.assign({}, fact, { hydrationSuppressed: true })),
  };
}

import type { ApplicationContext } from "../../app/context.ts";
import type { SessionCreateParams } from "../../lib/sessions/create.ts";
import { CreationComposer } from "../new-session/creation-composer.ts";
import { buildChatApiAttachments } from "./attachment-api.ts";
import {
  cloneChatAttachmentsForIndependentOwner,
  releaseChatAttachmentPayloads,
} from "./attachment-payload-store.ts";
import { attachmentBatchRejection } from "./components/chat-attachment-admission.ts";
import { foldPastedTextAttachments } from "./pasted-text-card.ts";
import { buildLocalUserMessage } from "./user-message-content.ts";

export type SideChatInput = CreationComposer["inputs"][number];

export type SideChatTurn = {
  message: string;
  mentions: NonNullable<SessionCreateParams["mentions"]>;
  attachments: SessionCreateParams["attachments"];
  preview: ReturnType<typeof buildLocalUserMessage>;
};

export function createSideChatComposer(
  context: ApplicationContext,
  agentId: string,
  assistantName: string,
  onChange: () => void,
): CreationComposer {
  const composer = new CreationComposer(context, agentId, false, onChange);
  composer.assistantName = assistantName;
  return composer;
}

export function takeSideChatInput(composer: CreationComposer): SideChatInput | undefined {
  const input = composer.inputs[0];
  if (input) {
    composer.inputs = [];
  }
  return input;
}

export function restoreSideChatInput(composer: CreationComposer, input: SideChatInput): void {
  composer.setMessage(input.text, input.mentions);
  composer.attachmentDraft.replace(input.attachments);
}

export function prepareSideChatTurn(
  context: ApplicationContext,
  input: SideChatInput,
): SideChatTurn {
  const body = foldPastedTextAttachments(input.text, input.attachments);
  const attachments = body.attachments.filter((item) => !item.selectionAnnotation);
  const rejection = attachmentBatchRejection(attachments, context.gateway.snapshot.hello?.policy);
  if (rejection !== undefined) {
    throw new Error(rejection);
  }
  return {
    message: body.text,
    mentions: (input.mentions ?? []).map(({ profileId, start, end, access }) => ({
      profileId,
      start,
      end,
      access,
    })),
    attachments: attachments.length ? buildChatApiAttachments(attachments) : undefined,
    preview: buildLocalUserMessage(
      {
        text: input.text,
        mentions: input.mentions,
        attachments: input.attachments,
        createdAt: input.createdAt,
      },
      "available",
    ),
  };
}

export function releaseSideChatInput(input: SideChatInput): void {
  releaseChatAttachmentPayloads(input.attachments);
}

export function cloneSideChatInputAttachments(input: SideChatInput) {
  return cloneChatAttachmentsForIndependentOwner(input.attachments);
}

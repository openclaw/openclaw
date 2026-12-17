import type { ApplicationContext } from "../../app/context.ts";
import { t } from "../../i18n/index.ts";
import { registerChatComposerEnglish } from "../../i18n/locales/en-chat-composer.ts";
import { formatChatSelectionQuote } from "../../lib/chat/chat-selection-quote.ts";
import type { ChatAttachment, HumanMention } from "../../lib/chat/chat-types.ts";
import { parseSlashCommand } from "../../lib/chat/commands.ts";
import { resolveCurrentUserIdentity } from "../../lib/chat/current-user-identity.ts";
import { MAX_HUMAN_MENTIONS, trimHumanMentions } from "../../lib/chat/human-mentions.ts";
import { normalizeAgentId } from "../../lib/sessions/session-key.ts";
import { showToast } from "../../lib/toast.ts";
import { buildChatApiAttachments } from "../chat/attachment-api.ts";
import { attachmentBatchRejection } from "../chat/components/chat-attachment-admission.ts";
import { foldPastedTextAttachments } from "../chat/pasted-text-card.ts";
import { prepareBackgroundSessionCompletion } from "./background-session-notice.ts";
import type { NewSessionVisibility } from "./create-params.ts";
import { buildSelectedSessionCreateParams } from "./draft-create-params.ts";
import type { DraftPlaceState } from "./draft-place-state.ts";
import type { DraftStartupResumption } from "./draft-session-startup.ts";
import type { PendingSessionPlacementRecoveryState } from "./session-placement-recovery-state.ts";

registerChatComposerEnglish();

function quoteSelectionAttachments(
  submitted: { text: string; mentions?: readonly HumanMention[] },
  attachments: readonly ChatAttachment[],
) {
  const sources = new Set<string>();
  const parts: string[] = [];
  for (const { selectionAnnotation } of attachments) {
    if (selectionAnnotation) {
      parts.push(formatChatSelectionQuote(selectionAnnotation));
      sources.add(selectionAnnotation.sessionKey);
    }
  }
  if (!parts.length) {
    return submitted;
  }
  parts.push(`From ${[...sources].join(", ")}`);
  if (submitted.text) {
    parts.push(submitted.text);
  }
  const text = parts.join("\n\n");
  const offset = text.length - submitted.text.length;
  return {
    text,
    mentions: submitted.mentions?.map((mention) => ({
      ...mention,
      start: mention.start + offset,
      end: mention.end + offset,
    })),
  };
}

export function prepareDraftSubmission(
  context: ApplicationContext,
  draft: {
    message: string;
    mentions: readonly HumanMention[];
    attachmentDraft: { attachments: ChatAttachment[] };
    pendingPlacement: PendingSessionPlacementRecoveryState;
    visibility: NewSessionVisibility;
  },
  place: DraftPlaceState,
  startup?: DraftStartupResumption,
  background = false,
) {
  const pending = draft.pendingPlacement;
  const pendingPlacement = !startup && Boolean(pending.sessionKey);
  const quoted = quoteSelectionAttachments(
    trimHumanMentions(draft.message, draft.mentions),
    draft.attachmentDraft.attachments,
  );
  const body = foldPastedTextAttachments(
    quoted.text,
    draft.attachmentDraft.attachments,
    quoted.mentions,
  );
  if (!startup && !pendingPlacement && body.mentions.length > MAX_HUMAN_MENTIONS) {
    showToast({ severity: "error", message: t("chat.mentions.limit") });
    return null;
  }
  if (!startup && !pendingPlacement && body.mentions.length && parseSlashCommand(body.text)) {
    showToast({ severity: "error", message: t("chat.mentions.unsupported") });
    return null;
  }
  const message = startup?.params.message ?? (pendingPlacement ? pending.message : body.text);
  const mentions = (
    startup ? startup.params.mentions : pendingPlacement ? pending.mentions : body.mentions
  )?.map(({ profileId, start, end, access }) => ({
    profileId,
    start,
    end,
    access,
  }));
  const attachments = body.attachments.filter((item) => !item.selectionAnnotation);
  if (!startup && !pendingPlacement) {
    const error = attachmentBatchRejection(attachments, context.gateway.snapshot.hello?.policy);
    if (error !== undefined) {
      showToast({ severity: "error", message: error });
      return null;
    }
  }
  const draftAttachments = startup
    ? startup.params.attachments
    : pendingPlacement
      ? undefined
      : buildChatApiAttachments(attachments);
  const apiAttachments = pendingPlacement ? pending.attachments : draftAttachments;
  const submissionAgentId =
    startup?.params.agentId ??
    (pendingPlacement ? pending.agentId : normalizeAgentId(place.agentId));
  const gatewayUrl = pendingPlacement ? pending.gatewayUrl : context.gateway.connection.gatewayUrl;
  const client = context.gateway.snapshot.client;
  if (!client || !context.gateway.snapshot.hello) {
    return null;
  }
  if (!startup && !pendingPlacement) {
    place.modelControl.initializeAccessProgram();
  }
  const completeInBackground = prepareBackgroundSessionCompletion({
    enabled: background,
    agentId: submissionAgentId,
    client,
    context,
  });
  const recoveryScope = pendingPlacement ? pending.recoveryScope : client.recoveryScope;
  const submittedPlacement =
    startup?.params ??
    (pendingPlacement
      ? pending.createParams
      : buildSelectedSessionCreateParams(place, { message, visibility: draft.visibility }));
  const { hello, selfUser } = context.gateway.snapshot;
  return {
    turn: {
      text: message,
      mentions,
      attachments,
      createdAt: startup?.startedAt ?? Date.now(),
      sender: resolveCurrentUserIdentity(hello, client.instanceId, selfUser) ?? undefined,
    },
    consumeWorktreeName:
      submittedPlacement &&
      place.captureSubmittedWorktreeName(
        submittedPlacement,
        submissionAgentId,
        Boolean(startup || pendingPlacement),
      ),
    pendingPlacement,
    message,
    mentions,
    attachments,
    draftAttachments,
    apiAttachments,
    agentId: submissionAgentId,
    gatewayUrl,
    client,
    recoveryScope,
    completeInBackground,
    hasInitialTurn: Boolean(message || apiAttachments?.length),
  };
}

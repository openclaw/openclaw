import { formatUnknownError } from "./errors.js";
import { buildFileInfoCard, parseFileConsentInvoke, uploadToConsentUrl } from "./file-consent.js";
import { normalizeMSTeamsConversationId } from "./inbound.js";
import type { MSTeamsMonitorLogger } from "./monitor-types.js";
import { getPendingUploadFs, removePendingUploadFs } from "./pending-uploads-fs.js";
import type { MSTeamsTimeoutSettings } from "./request-timeout.js";
import type { MSTeamsTurnContext } from "./sdk-types.js";

export async function runMSTeamsFileConsentInvokeHandler(
  context: MSTeamsTurnContext,
  log: MSTeamsMonitorLogger,
  cfg?: MSTeamsTimeoutSettings,
): Promise<void> {
  try {
    const expiredUploadMessage =
      "The file upload request has expired. Please try sending the file again.";
    const activity = context.activity;
    if (activity.type !== "invoke" || activity.name !== "fileConsent/invoke") {
      return;
    }

    const consentResponse = parseFileConsentInvoke(activity);
    if (!consentResponse) {
      log.debug?.("invalid file consent invoke");
      return;
    }

    const uploadId =
      typeof consentResponse.context?.uploadId === "string"
        ? consentResponse.context.uploadId
        : undefined;
    const pendingFile = await getPendingUploadFs(uploadId);
    if (pendingFile) {
      const pendingConversationId = normalizeMSTeamsConversationId(pendingFile.conversationId);
      const invokeConversationId = normalizeMSTeamsConversationId(activity.conversation?.id ?? "");
      if (!invokeConversationId || pendingConversationId !== invokeConversationId) {
        log.info("file consent conversation mismatch", {
          uploadId,
          expectedConversationId: pendingConversationId,
          receivedConversationId: invokeConversationId || undefined,
        });
        if (consentResponse.action === "accept") {
          await context.sendActivity(expiredUploadMessage);
        }
        return;
      }
    }

    if (consentResponse.action === "accept" && consentResponse.uploadInfo) {
      if (pendingFile) {
        try {
          await uploadToConsentUrl({
            cfg,
            url: consentResponse.uploadInfo.uploadUrl,
            buffer: pendingFile.buffer,
            contentType: pendingFile.contentType,
          });

          const fileInfoCard = buildFileInfoCard({
            filename: consentResponse.uploadInfo.name,
            contentUrl: consentResponse.uploadInfo.contentUrl,
            uniqueId: consentResponse.uploadInfo.uniqueId,
            fileType: consentResponse.uploadInfo.fileType,
          });

          const fileActivity = { type: "message", attachments: [fileInfoCard] };
          if (pendingFile.consentCardActivityId) {
            try {
              await context.updateActivity({
                ...fileActivity,
                id: pendingFile.consentCardActivityId,
              });
            } catch {
              await context.sendActivity(fileActivity);
            }
          } else {
            await context.sendActivity(fileActivity);
          }
        } catch (err) {
          log.error("file upload failed", { uploadId, error: formatUnknownError(err) });
          await context.sendActivity("File upload failed. Please try again.");
        } finally {
          await removePendingUploadFs(uploadId);
        }
      } else {
        log.debug?.("pending file not found for consent", { uploadId });
        await context.sendActivity(expiredUploadMessage);
      }
    } else {
      log.debug?.("user declined file consent", { uploadId });
      await removePendingUploadFs(uploadId);
    }
  } catch (err) {
    log.debug?.("file consent handler error", { error: formatUnknownError(err) });
  }
}

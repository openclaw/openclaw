import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { GATEWAY_OWNER_PROFILE_ID } from "../../packages/gateway-protocol/src/schema/user-profile-constants.js";
import { formatErrorMessage } from "../infra/errors.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { sanitizeForPromptLiteral } from "./sanitize-for-prompt.js";
import { getInProcessGatewayToolContext } from "./tools/in-process-gateway.js";

const AUTOMATIONS_PROMPT_LIMIT = 200;
const AUTOMATION_PURPOSE_MAX_CHARS = 300;

const AUTOMATIONS_GUIDANCE =
  'The user\'s active automations, each with its id and why it exists. When the user says something that changes the plan behind one, take care of it in the same reply and tell them what you did. If its purpose lives on in a changed form, get it and update whatever no longer fits, description included: automations {"action":"update","jobId":"<id>","job":{<changed fields>}}. If its purpose is gone, turn it off with "job":{"enabled":false}. Leave the rest as they are, and mention them only when relevant.';

const log = createSubsystemLogger("agents/automations-prompt");

const promptLine = (text: string) => sanitizeForPromptLiteral(text.replace(/\s+/gu, " ")).trim();

export async function prepareAutomationsPrompt(params: {
  chatType?: string;
  senderIsOwner?: boolean;
  profileId?: string;
}): Promise<string | undefined> {
  const { profileId } = params;
  const owner = params.senderIsOwner === true;
  const seesAll = owner && (!profileId || profileId === GATEWAY_OWNER_PROFILE_ID);
  const cron = getInProcessGatewayToolContext()?.cron;
  if (!cron || params.chatType !== "direct" || (!owner && !profileId)) {
    return undefined;
  }
  try {
    const jobs = (await cron.list())
      .filter(
        (job) =>
          !job.idleOnly &&
          (seesAll ||
            (!job.ownerProfileId || job.ownerProfileId === GATEWAY_OWNER_PROFILE_ID
              ? owner
              : job.ownerProfileId === profileId)),
      )
      .toSorted((a, b) => a.createdAtMs - b.createdAtMs || (a.id < b.id ? -1 : 1));
    if (jobs.length === 0) {
      return undefined;
    }
    const rows = jobs.slice(0, AUTOMATIONS_PROMPT_LIMIT).map((job) => {
      const task =
        "message" in job.payload
          ? job.payload.message
          : "text" in job.payload
            ? job.payload.text
            : "";
      const purpose = truncateUtf16Safe(
        promptLine(job.description?.trim() || task),
        AUTOMATION_PURPOSE_MAX_CHARS,
      );
      return `## Automation: ${promptLine(job.name)} [${job.id}]\nPurpose: ${purpose || "not recorded"}`;
    });
    const hidden = jobs.length - rows.length;
    return [
      "## Automations",
      AUTOMATIONS_GUIDANCE,
      ...rows,
      ...(hidden > 0 ? [`(+${hidden} more: \`automations\` list.)`] : []),
    ].join("\n");
  } catch (error) {
    log.warn(`could not list automations for this chat: ${formatErrorMessage(error)}`);
    return undefined;
  }
}

import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { GATEWAY_OWNER_PROFILE_ID } from "../../packages/gateway-protocol/src/schema/user-profile-constants.js";
import type { SessionParticipant } from "../config/sessions/session-entry-provenance.js";
import type { SessionParticipantIdentity } from "../config/sessions/session-participant-identity.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { decideChannelOwnerPrincipal } from "../gateway/operator-admission.js";
import { formatErrorMessage } from "../infra/errors.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { DEFAULT_ACCOUNT_ID } from "../routing/account-id.js";
import { readCanonicalUserChannelIdentityProfileId } from "../state/user-channel-identity-operations.js";
import { readUserProfileIdentity } from "../state/user-profile-list.js";
import { sanitizeForPromptLiteral } from "./sanitize-for-prompt.js";
import { getInProcessGatewayToolContext } from "./tools/in-process-gateway.js";

const AUTOMATIONS_PROMPT_LIMIT = 200;
const AUTOMATION_PURPOSE_MAX_CHARS = 300;

const AUTOMATIONS_GUIDANCE =
  'The user\'s active automations, each with its id and why it exists. When the user says something that changes the plan behind one, take care of it in the same reply and tell them what you did. If its purpose lives on in a changed form, get it and update whatever no longer fits, description included: automations {"action":"update","jobId":"<id>","job":{<changed fields>}}. If its purpose is gone, turn it off with "job":{"enabled":false}. Leave the rest as they are, and mention them only when relevant.';

const log = createSubsystemLogger("agents/automations-prompt");

const promptLine = (text: string) => sanitizeForPromptLiteral(text.replace(/\s+/gu, " ")).trim();
const canonicalProfileId = (id: string) => readUserProfileIdentity(id)?.profileId ?? id;

async function resolveChatPerson(config: OpenClawConfig, identity: SessionParticipantIdentity) {
  if (identity.type === "profile") {
    return canonicalProfileId(identity.id);
  }
  if (
    identity.type === "agent" ||
    (identity.type === "observation" && identity.senderKind === "bot")
  ) {
    return undefined;
  }
  if (identity.type === "observation") {
    if (!identity.pluginId) {
      return GATEWAY_OWNER_PROFILE_ID;
    }
    const sender = {
      channelId: identity.pluginId,
      accountId: identity.accountId ?? DEFAULT_ACCOUNT_ID,
      senderId: identity.id,
    };
    const linkedProfileId = await readCanonicalUserChannelIdentityProfileId(sender);
    if (linkedProfileId) {
      return linkedProfileId;
    }
    if (decideChannelOwnerPrincipal(config, sender)) {
      return GATEWAY_OWNER_PROFILE_ID;
    }
  }
  return JSON.stringify(identity);
}

export async function preparePrivateChatPeople(params: {
  chatType?: string;
  config: OpenClawConfig;
  profileId?: string;
  readParticipants: () => Promise<readonly SessionParticipant[] | undefined>;
}): Promise<ReadonlySet<string> | undefined> {
  if (params.chatType !== "direct") {
    return undefined;
  }
  const { config, profileId } = params;
  const named = profileId !== undefined && profileId !== GATEWAY_OWNER_PROFILE_ID;
  const people = new Set(named ? [canonicalProfileId(profileId)] : []);
  for (const { identity } of (await params.readParticipants()) ?? []) {
    const person = await resolveChatPerson(config, identity);
    if (person) {
      people.add(person);
    }
  }
  return people;
}

export async function prepareAutomationsPrompt(params: {
  people: ReadonlySet<string> | undefined;
  senderIsOwner?: boolean;
  profileId?: string;
}): Promise<string | undefined> {
  const { people, profileId } = params;
  const cron = getInProcessGatewayToolContext()?.cron;
  const isGatewayOwner =
    params.senderIsOwner === true && (!profileId || profileId === GATEWAY_OWNER_PROFILE_ID);
  if (!cron || !people || people.size > 1 || (!isGatewayOwner && !profileId)) {
    return undefined;
  }
  try {
    const jobs = (await cron.list())
      .filter((job) => {
        const owner = canonicalProfileId(job.ownerProfileId ?? GATEWAY_OWNER_PROFILE_ID);
        return (
          !job.idleOnly && (owner === GATEWAY_OWNER_PROFILE_ID ? isGatewayOwner : people.has(owner))
        );
      })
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

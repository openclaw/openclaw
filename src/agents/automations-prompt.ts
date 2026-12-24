import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { GATEWAY_OWNER_PROFILE_ID } from "../../packages/gateway-protocol/src/schema/user-profile-constants.js";
import { parseAccountQualifiedCommandOwner } from "../config/command-owner-selectors.js";
import type { SessionParticipant } from "../config/sessions/session-entry-provenance.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { decideChannelOwnerPrincipal } from "../gateway/operator-admission.js";
import { formatErrorMessage } from "../infra/errors.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { DEFAULT_ACCOUNT_ID } from "../routing/account-id.js";
import { listCanonicalUserChannelIdentities } from "../state/user-channel-identity-operations.js";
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

type ChatAudience = { shared: boolean; profileIds: ReadonlySet<string> };

export async function preparePrivateChatAudience(params: {
  chatType?: string;
  config: OpenClawConfig;
  account?: { channel?: string; accountId?: string | null };
  actorProfileId?: string;
  readParticipants: () => Promise<readonly SessionParticipant[] | undefined>;
}): Promise<ChatAudience | undefined> {
  if (params.chatType !== "direct") {
    return undefined;
  }
  const identities = ((await params.readParticipants()) ?? []).map(({ identity }) => identity);
  const named = new Set(
    identities.flatMap((identity) =>
      identity.type === "profile" ? [canonicalProfileId(identity.id)] : [],
    ),
  );
  if (params.actorProfileId && identities.length > 0) {
    named.add(canonicalProfileId(params.actorProfileId));
  }
  let hasOwner = named.delete(GATEWAY_OWNER_PROFILE_ID);
  const senders = identities.filter(
    (identity) =>
      identity.type !== "profile" &&
      identity.type !== "agent" &&
      !(identity.type === "observation" && identity.senderKind === "bot") &&
      !(identity.type === "remote" && identity.idKind.startsWith("bot")) &&
      !(
        identity.type === "legacy" &&
        (identity.actorType !== "human" ||
          identities.some((other) => other !== identity && other.id === identity.id))
      ),
  );
  const links = senders.length
    ? (
        await Promise.all(
          [...named].map(async (id) => await listCanonicalUserChannelIdentities(id)),
        )
      ).flat()
    : [];
  const ownerAccountIds = [
    DEFAULT_ACCOUNT_ID,
    ...(params.config.commands?.ownerAllowFrom ?? []).flatMap(
      (entry) => parseAccountQualifiedCommandOwner(String(entry))?.accountId ?? [],
    ),
  ];
  const ownerProfileIds = new Set<string>([GATEWAY_OWNER_PROFILE_ID]);
  const ownerSenders = new Map<string | null | undefined, string>();
  const strangers = new Set<string>();
  for (const sender of senders) {
    const channel = "pluginId" in sender ? sender.pluginId : undefined;
    const senderId = sender.id.toLowerCase();
    const link = links.find(
      ({ identity }) =>
        identity.channelId === channel && identity.senderId.toLowerCase() === senderId,
    );
    if (
      channel === null ||
      (channel &&
        ("accountId" in sender
          ? [sender.accountId ?? DEFAULT_ACCOUNT_ID]
          : params.account?.channel === channel
            ? [params.account.accountId ?? DEFAULT_ACCOUNT_ID]
            : ownerAccountIds
        ).some((accountId) =>
          decideChannelOwnerPrincipal(params.config, {
            channelId: channel,
            accountId,
            senderId: sender.id,
          }),
        ))
    ) {
      hasOwner = true;
      if ((ownerSenders.get(channel) ?? senderId) !== senderId) {
        strangers.add(JSON.stringify([channel, senderId]));
      }
      ownerSenders.set(channel, senderId);
      if (link) {
        ownerProfileIds.add(link.profileId);
      }
    } else if (!link) {
      strangers.add(JSON.stringify([channel, senderId]));
    }
  }
  if (ownerProfileIds.size === 2) {
    ownerProfileIds.forEach((id) => named.delete(id));
  }
  const people = named.size + strangers.size + (hasOwner ? 1 : 0);
  if (people > 1) {
    return { shared: true, profileIds: new Set() };
  }
  return { shared: false, profileIds: hasOwner ? ownerProfileIds : named };
}

export async function prepareAutomationsPrompt(
  profileIds: ReadonlySet<string> | undefined,
): Promise<string | undefined> {
  const cron = getInProcessGatewayToolContext()?.cron;
  if (!cron || !profileIds?.size) {
    return undefined;
  }
  try {
    const jobs = (await cron.list())
      .filter(
        (job) =>
          !job.idleOnly &&
          profileIds.has(canonicalProfileId(job.ownerProfileId ?? GATEWAY_OWNER_PROFILE_ID)),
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

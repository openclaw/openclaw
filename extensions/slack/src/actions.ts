import type { Block, KnownBlock, WebClient } from "@slack/web-api";
import { normalizeAccountId } from "openclaw/plugin-sdk/account-resolution";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { resolveMarkdownTableMode } from "openclaw/plugin-sdk/markdown-table-runtime";
import { requireRuntimeConfig } from "openclaw/plugin-sdk/plugin-config-runtime";
import { logVerbose } from "openclaw/plugin-sdk/runtime-env";
import {
  asOptionalObjectRecord,
  isRecord,
  normalizeOptionalString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { z } from "zod";
import { resolveDefaultSlackAccountId, resolveSlackAccount } from "./accounts.js";
import type { SlackActionClientOpts } from "./action-context.js";
import { SLACK_PRIVATE_ACTION_DELIVERY_RESULT } from "./action-threading.js";
import {
  appendSlackNativeDataFallbackText,
  buildSlackBlocksFallbackText,
  hasSlackNativeDataBlock,
  stripSlackNativeDataBlocks,
} from "./blocks-fallback.js";
import { validateSlackBlocksArray } from "./blocks-input.js";
import { slackComparisonText } from "./client-delivery.js";
import { createSlackLookupClient, createSlackWriteClient, getSlackWriteClient } from "./client.js";
import {
  listSlackConversationsWithClient,
  resolveSlackTokenWorkspaceWithClient,
  type SlackConversationListOptions,
} from "./conversation-list.js";
import {
  openSlackConversationWithClient,
  parseSlackConversationOpenInput,
  slackTeamIdSchema,
} from "./conversation-open.js";
import { assertSlackDetachedTargetAllowed } from "./detached-target-admission.js";
import { buildSlackEditTextPayload } from "./edit-text.js";
import { markdownToSlackMessages, normalizeSlackOutboundText } from "./format.js";
import { SLACK_EDIT_TEXT_MAX_BYTES } from "./limits.js";
import { hasSlackMessageTableBlock, resolveSlackMessageText } from "./monitor/block-text.js";
import { resolveSlackMedia } from "./monitor/media.js";
import type { SlackMediaResult } from "./monitor/media.js";
import { escapeSlackMrkdwn } from "./monitor/mrkdwn.js";
import { isSlackInvalidBlocksError } from "./native-data-blocks.js";
import { buildSlackNativeDataDeliveryPlan } from "./native-data-fallback.js";
import { sendMessageSlack } from "./send.js";
import { formatSlackTarget } from "./target-parsing.js";
import { resolveSlackBotToken } from "./token.js";
import { countSlackTextUtf8Bytes, truncateSlackTextByUtf8Bytes } from "./truncate.js";
import type { SlackAttachment } from "./types.js";
import { addSlackUserProfiles, type SlackMessageUserProfile } from "./user-profiles.js";

export type { SlackActionClientOpts } from "./action-context.js";

export type SlackMessageSummary = {
  ts?: string;
  text?: string;
  user?: string;
  user_profile?: SlackMessageUserProfile;
  thread_ts?: string;
  blocks?: unknown[];
  attachments?: SlackAttachment[];
  reply_count?: number;
  reactions?: Array<{
    name?: string;
    count?: number;
    users?: string[];
  }>;
  files?: Array<{
    id?: string;
    name?: string;
    mimetype?: string;
  }>;
};

function renderSlackReadMessageText(message: SlackMessageSummary): SlackMessageSummary {
  if (!hasSlackMessageTableBlock(message)) {
    return message;
  }
  const text = resolveSlackMessageText(message, { preserveMessageTextWhitespace: true });
  return text && text !== message.text ? { ...message, text } : message;
}

export type SlackPin = {
  type?: string;
  message?: { ts?: string; text?: string };
  file?: { id?: string; name?: string };
};

function resolveToken(explicit?: string, accountId?: string, cfg?: OpenClawConfig): string {
  if (explicit?.trim()) {
    const token = resolveSlackBotToken(explicit);
    if (token) {
      return token;
    }
  }
  if (!cfg) {
    throw new Error(
      "Slack actions requires a resolved runtime config. Load and resolve config at the command or gateway boundary, then pass cfg through the runtime path.",
    );
  }
  const resolvedCfg = requireRuntimeConfig(cfg, "Slack actions");
  const account = resolveSlackAccount({ cfg: resolvedCfg, accountId });
  const token = resolveSlackBotToken(account.botToken ?? undefined);
  if (!token) {
    logVerbose(
      `slack actions: missing bot token for account=${account.accountId} explicit=${Boolean(
        explicit,
      )} source=${account.botTokenSource ?? "unknown"}`,
    );
    throw new Error("SLACK_BOT_TOKEN or channels.slack.botToken is required for Slack actions");
  }
  return token;
}

const SLACK_EMOJI_SKIN_TONE_MODIFIER_RE = /[\u{1F3FB}-\u{1F3FF}]/u;
const SLACK_EMOJI_VARIATION_SELECTOR_RE = /[\uFE0E\uFE0F]/g;
const SLACK_EMOJI_SKIN_TONE_BY_MODIFIER = new Map([
  ["🏻", 2],
  ["🏼", 3],
  ["🏽", 4],
  ["🏾", 5],
  ["🏿", 6],
]);

// Slack's reactions.add/remove accept only shortcode names, never a raw
// Unicode glyph. Models keep passing the glyph because the `emoji` param
// reads as "an emoji"; map the common ones so the reaction is not silently
// dropped. Unknown glyphs still pass through unchanged (no regression).
const SLACK_EMOJI_SHORTNAME_BY_GLYPH = new Map([
  ["✅", "white_check_mark"],
  ["❌", "x"],
  ["👍", "thumbsup"],
  ["👎", "thumbsdown"],
  ["🎉", "tada"],
  ["❤", "heart"],
  ["😄", "smile"],
  ["😂", "joy"],
  ["🚀", "rocket"],
  ["👀", "eyes"],
  ["🙏", "pray"],
  ["🔥", "fire"],
  ["💯", "100"],
  ["⚠", "warning"],
  ["➕", "heavy_plus_sign"],
  ["➖", "heavy_minus_sign"],
  ["🤔", "thinking_face"],
  ["👨‍💻", "male-technologist"],
  ["👨💻", "male-technologist"],
  ["👩‍💻", "female-technologist"],
  ["⚡", "zap"],
  ["🌐", "globe_with_meridians"],
  ["😱", "scream"],
  ["🥱", "yawning_face"],
  ["😨", "fearful"],
  ["⏳", "hourglass_flowing_sand"],
  ["✍", "writing_hand"],
  ["🗜", "compression"],
  ["🧠", "brain"],
  ["🛠", "hammer_and_wrench"],
  ["💻", "computer"],
]);

function normalizeSlackEmojiName(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("Emoji is required for Slack reactions");
  }
  const withoutColons = trimmed.replace(/^:+|:+$/g, "");
  const modifier = withoutColons.match(SLACK_EMOJI_SKIN_TONE_MODIFIER_RE)?.[0];
  const glyphKey = withoutColons
    .replace(SLACK_EMOJI_SKIN_TONE_MODIFIER_RE, "")
    .replace(SLACK_EMOJI_VARIATION_SELECTOR_RE, "");
  const shortname = SLACK_EMOJI_SHORTNAME_BY_GLYPH.get(glyphKey);
  const skinTone = modifier ? SLACK_EMOJI_SKIN_TONE_BY_MODIFIER.get(modifier) : undefined;
  if (!shortname || !skinTone) {
    return shortname ?? withoutColons;
  }
  return `${shortname}::skin-tone-${skinTone}`;
}

const SLACK_TIMESTAMP_RE = /^\d+(?:\.\d+)?$/;
const ISO_8601_TIMESTAMP_SCHEMA = z.iso.datetime({ offset: true });

function formatEpochSeconds(milliseconds: number): string {
  const seconds = milliseconds / 1000;
  if (Number.isInteger(seconds)) {
    return String(seconds);
  }
  return seconds.toFixed(3).replace(/0+$/, "").replace(/\.$/, "");
}

function normalizeSlackReadTimestamp(
  raw: string | undefined,
  field: "before" | "after",
): string | undefined {
  if (!raw?.trim()) {
    return undefined;
  }
  const trimmed = raw.trim().replace(/^"(.*)"$/u, "$1");
  if (SLACK_TIMESTAMP_RE.test(trimmed)) {
    return trimmed;
  }
  const parsed = ISO_8601_TIMESTAMP_SCHEMA.safeParse(trimmed).success
    ? Date.parse(trimmed)
    : Number.NaN;
  if (!Number.isFinite(parsed)) {
    throw new Error(
      `Invalid Slack read ${field} timestamp "${trimmed}": expected a Slack timestamp or ISO-8601 date string`,
    );
  }
  return formatEpochSeconds(parsed);
}

function resolveActionAccountId(opts: SlackActionClientOpts): string {
  return opts.cfg
    ? resolveSlackAccount({
        cfg: requireRuntimeConfig(opts.cfg, "Slack actions"),
        accountId: opts.accountId,
      }).accountId
    : normalizeAccountId(opts.accountId);
}

async function getClient(opts: SlackActionClientOpts = {}, mode: "read" | "write" = "read") {
  if (opts.client && !opts.assertDirectAdapterHandoff) {
    return opts.client;
  }
  const accountId = resolveActionAccountId(opts);
  assertSlackDetachedTargetAllowed(accountId, opts.teamId);
  const token = resolveToken(opts.token, opts.accountId, opts.cfg);
  const clientTeamId = opts.omitTeamId ? undefined : opts.teamId;
  if (mode === "write") {
    if (opts.assertDirectAdapterHandoff) {
      return createSlackWriteClient(
        token,
        { teamId: clientTeamId },
        opts.assertDirectAdapterHandoff,
      );
    }
    return getSlackWriteClient(token, { teamId: clientTeamId });
  }
  return createSlackLookupClient(token, { teamId: clientTeamId }, opts.assertDirectAdapterHandoff);
}

async function resolveBotUserId(client: WebClient) {
  const auth = await client.auth.test();
  if (!auth?.user_id) {
    throw new Error("Failed to resolve Slack bot user id");
  }
  return auth.user_id;
}

export function parseSlackChannelCreateInput(
  name: unknown,
  teamId?: string,
  inviteUserId?: string,
) {
  return {
    name: z
      .string()
      .trim()
      .regex(/^[a-z0-9][a-z0-9_-]{0,79}$/)
      .parse(name),
    teamId: slackTeamIdSchema.parse(teamId),
    inviteUserId:
      inviteUserId === undefined
        ? undefined
        : z
            .string()
            .trim()
            .regex(/^[UW][A-Z0-9]+$/i)
            .parse(inviteUserId),
  };
}

export async function createSlackChannel(name: unknown, opts: SlackActionClientOpts = {}) {
  const input = parseSlackChannelCreateInput(name, opts.teamId, opts.inviteUserId);
  const client = await getClient(opts, "write");
  const result = await client.conversations.create({ name: input.name, team_id: input.teamId });
  const channelId = result.channel?.id?.trim();
  if (!channelId || !/^C[A-Z0-9]+$/i.test(channelId)) {
    throw new Error("Slack conversations.create did not return a valid public channel ID.");
  }
  let inviteWarning: string | undefined;
  if (input.inviteUserId) {
    try {
      // conversations.create needs the selected workspace, but Slack does not
      // accept team_id on conversations.invite. Do not reuse the workspace-
      // scoped WebClient here: its default teamId is injected into every API
      // request by the SDK.
      const inviteClient = await getClient({ ...opts, omitTeamId: true }, "write");
      await inviteClient.conversations.invite({
        channel: channelId,
        users: input.inviteUserId,
      });
    } catch (error) {
      const reason =
        error instanceof Error && /missing_scope/i.test(error.message)
          ? "Slack is missing the invitation permission"
          : "Slack rejected the invitation";
      inviteWarning = `${reason}; the requesting user can join the returned public channel, or an operator can reauthorize the Slack app and retry.`;
    }
  }
  return {
    channelId,
    name: result.channel?.name?.trim() || input.name,
    target: formatSlackTarget({
      teamId: input.teamId,
      kind: "channel",
      id: channelId,
      explicitKind: true,
    }),
    ...(input.inviteUserId && !inviteWarning ? { invitedUserId: input.inviteUserId } : {}),
    ...(inviteWarning ? { inviteWarning } : {}),
  };
}

function createSlackReactionUpdater(method: "add" | "remove", unchangedError: string) {
  return async (
    channelId: string,
    messageId: string,
    emoji: string,
    opts: SlackActionClientOpts = {},
  ) => {
    const client = await getClient(opts, "write");
    try {
      await client.reactions[method]({
        channel: channelId,
        timestamp: messageId,
        name: normalizeSlackEmojiName(emoji),
      });
    } catch (err) {
      if (asOptionalObjectRecord(asOptionalObjectRecord(err)?.data)?.error !== unchangedError) {
        throw err;
      }
    }
  };
}

export const reactSlackMessage = createSlackReactionUpdater("add", "already_reacted");
export const removeSlackReaction = createSlackReactionUpdater("remove", "no_reaction");

export async function removeOwnSlackReactions(
  channelId: string,
  messageId: string,
  opts: SlackActionClientOpts = {},
): Promise<string[]> {
  const client = await getClient(opts, "write");
  const userId = await resolveBotUserId(client);
  const reactions = await listSlackReactions(channelId, messageId, { client });
  const toRemove = new Set<string>();
  for (const reaction of reactions ?? []) {
    const name = reaction?.name;
    if (!name) {
      continue;
    }
    const users = reaction?.users ?? [];
    if (users.includes(userId)) {
      toRemove.add(name);
    }
  }
  await Promise.all(
    Array.from(toRemove, (name) => removeSlackReaction(channelId, messageId, name, { client })),
  );
  return Array.from(toRemove);
}

export async function listSlackReactions(
  channelId: string,
  messageId: string,
  opts: SlackActionClientOpts = {},
): Promise<SlackMessageSummary["reactions"]> {
  const client = await getClient(opts);
  const result = await client.reactions.get({
    channel: channelId,
    timestamp: messageId,
    full: true,
  });
  return result.message?.reactions ?? [];
}

export async function sendSlackMessage(
  to: string,
  content: string,
  opts: Omit<SlackActionClientOpts, "cfg"> &
    Pick<
      Parameters<typeof sendMessageSlack>[2],
      | "cfg"
      | "mediaUrl"
      | "forceDocument"
      | "mediaAccess"
      | "mediaLocalRoots"
      | "mediaReadFile"
      | "threadTs"
      | "replyBroadcast"
      | "uploadFileName"
      | "uploadTitle"
      | "blocks"
      | "authoredTextPlacement"
      | "nativeDataFallbackBaseText"
      | "textIsSlackMrkdwn"
      | "textIsSlackPlainText"
    >,
) {
  const onDeliveryResult = Object.getOwnPropertyDescriptor(
    opts,
    SLACK_PRIVATE_ACTION_DELIVERY_RESULT,
  )?.value;
  return await sendMessageSlack(to, content, {
    ...opts,
    uploadFileName: opts.uploadFileName || undefined,
    uploadTitle: opts.uploadTitle || undefined,
    onDeliveryResult: typeof onDeliveryResult === "function" ? onDeliveryResult : undefined,
  });
}

export async function editSlackMessage(
  channelId: string,
  messageId: string,
  content: string,
  opts: SlackActionClientOpts & { blocks?: (Block | KnownBlock)[] } = {},
) {
  await applySlackMessageEdit(channelId, messageId, content, opts);
}

function slackNativeEditLimitError(options?: ErrorOptions): Error {
  return new Error(
    `Slack native chart or table fallback exceeds the ${String(SLACK_EDIT_TEXT_MAX_BYTES)}-byte edit limit. Send a new message instead.`,
    options,
  );
}

// Finalized previews already contain Slack mrkdwn; a second Markdown render changes its meaning.
export async function editSlackRenderedMessage(
  channelId: string,
  messageId: string,
  content: string,
  opts: SlackActionClientOpts & {
    blocks?: (Block | KnownBlock)[];
    nativeListBlocks?: (Block | KnownBlock)[];
  } = {},
) {
  await applySlackMessageEdit(channelId, messageId, content, {
    ...opts,
    preparedEditText: content,
    contentIsSlackMrkdwn: true,
  });
}

/** Return final-comparison text for the successful update, including its native-block retry. */
export async function applySlackMessageEdit(
  channelId: string,
  messageId: string,
  content: string,
  opts: SlackActionClientOpts & {
    blocks?: (Block | KnownBlock)[];
    nativeListBlocks?: (Block | KnownBlock)[];
    preparedEditText?: string;
    contentIsSlackMrkdwn?: boolean;
  },
): Promise<string> {
  let renderedContent = opts.preparedEditText;
  let nativeListBlocks = opts.blocks == null ? opts.nativeListBlocks : undefined;
  const derivesNativeLists =
    opts.blocks == null && nativeListBlocks === undefined && !opts.contentIsSlackMrkdwn;
  if (renderedContent === undefined || derivesNativeLists) {
    const accountId =
      opts.accountId ?? (opts.cfg ? resolveDefaultSlackAccountId(opts.cfg) : undefined);
    const tableMode = resolveMarkdownTableMode({ cfg: opts.cfg, channel: "slack", accountId });
    const message = derivesNativeLists
      ? markdownToSlackMessages(content, Number.POSITIVE_INFINITY, { tableMode })[0]
      : undefined;
    renderedContent ??= message?.text ?? normalizeSlackOutboundText(content, { tableMode });
    // Native blocks must describe the same render as the prepared fallback text.
    if (message?.blocks && message.text === renderedContent) {
      nativeListBlocks = message.blocks;
    }
  }
  const client = await getClient(opts, "write");
  const blocks = opts.blocks == null ? undefined : validateSlackBlocksArray(opts.blocks);
  const editText = buildSlackEditTextPayload(renderedContent, blocks);
  const hasNativeData = hasSlackNativeDataBlock(blocks);
  const nativeFallbackText = hasNativeData
    ? appendSlackNativeDataFallbackText(editText, blocks)
    : editText;
  if (hasNativeData && countSlackTextUtf8Bytes(nativeFallbackText) > SLACK_EDIT_TEXT_MAX_BYTES) {
    throw slackNativeEditLimitError();
  }
  // buildSlackEditTextPayload owns normalization; do not re-trim an edit that already fits.
  const text =
    countSlackTextUtf8Bytes(nativeFallbackText) <= SLACK_EDIT_TEXT_MAX_BYTES
      ? nativeFallbackText
      : truncateSlackTextByUtf8Bytes(nativeFallbackText, SLACK_EDIT_TEXT_MAX_BYTES);
  // Native lists need complete fallback text; a truncated edit keeps the text-only path.
  const listBlocks = text === nativeFallbackText ? nativeListBlocks : undefined;
  const update = {
    channel: channelId,
    ts: messageId,
    text,
    ...(blocks ? { blocks } : listBlocks ? { blocks: listBlocks } : {}),
  };
  try {
    const response = await client.chat.update(update);
    return blocks
      ? text
      : slackComparisonText(
          response.message?.text ?? response.text ?? text,
          renderedContent,
          content,
        );
  } catch (error) {
    if (!isSlackInvalidBlocksError(error)) {
      throw error;
    }
    if (listBlocks) {
      logVerbose("slack edit: native list blocks rejected, retrying with text fallback");
      const retry = await client.chat.update({ ...update, blocks: [] });
      return slackComparisonText(
        retry.message?.text ?? retry.text ?? text,
        renderedContent,
        content,
      );
    }
    if (!hasNativeData) {
      throw error;
    }
    logVerbose("slack edit: native data block rejected, retrying with text fallback");
    const survivorBlocks = stripSlackNativeDataBlocks(blocks);
    const survivorText = buildSlackBlocksFallbackText(survivorBlocks);
    const authoredEditText = renderedContent.trim();
    const baseText =
      authoredEditText && !survivorText.includes(authoredEditText) ? authoredEditText : "";
    const fallbackPlan = buildSlackNativeDataDeliveryPlan({
      baseText,
      blocks: blocks ?? [],
    });
    if (fallbackPlan.fallbackMessages.length !== 1) {
      throw new Error(
        "Slack native chart or table edit fallback requires multiple messages. Send a new message instead.",
        { cause: error },
      );
    }
    const fallback = fallbackPlan.fallbackMessages[0];
    if (!fallback || countSlackTextUtf8Bytes(fallback.text) > SLACK_EDIT_TEXT_MAX_BYTES) {
      throw slackNativeEditLimitError({ cause: error });
    }
    const fallbackText = fallback.blocks
      ? escapeSlackMrkdwn(fallback.text)
      : truncateSlackTextByUtf8Bytes(
          appendSlackNativeDataFallbackText(editText, blocks),
          SLACK_EDIT_TEXT_MAX_BYTES,
        );
    if (countSlackTextUtf8Bytes(fallbackText) > SLACK_EDIT_TEXT_MAX_BYTES) {
      throw slackNativeEditLimitError({ cause: error });
    }
    await client.chat.update({
      channel: channelId,
      ts: messageId,
      text: fallbackText,
      ...(fallback.blocks ? { blocks: fallback.blocks } : {}),
    });
    return fallbackText;
  }
}

export async function deleteSlackMessage(
  channelId: string,
  messageId: string,
  opts: SlackActionClientOpts = {},
) {
  const client = await getClient(opts, "write");
  await client.chat.delete({
    channel: channelId,
    ts: messageId,
  });
}

export async function openSlackConversation(userIds: unknown, opts: SlackActionClientOpts = {}) {
  const input = parseSlackConversationOpenInput(userIds, opts.teamId);
  const client = await getClient({ ...opts, teamId: input.teamId }, "write");
  return await openSlackConversationWithClient(client, input);
}

export async function readSlackMessages(
  channelId: string,
  opts: SlackActionClientOpts & {
    limit?: number;
    before?: string;
    after?: string;
    threadId?: string;
    messageId?: string;
    /**
     * Adds each author's Slack profile names as `user_profile` and answers mentioned users' names as
     * `userProfiles`, one `users.info` per distinct uncached user.
     */
    includeUserProfiles?: boolean;
  } = {},
): Promise<{
  messages: SlackMessageSummary[];
  hasMore: boolean;
  userProfiles?: Record<string, SlackMessageUserProfile>;
}> {
  const exactMessageId = opts.messageId?.trim();
  const readLimit = exactMessageId ? 1 : opts.limit;
  const exactBounds = exactMessageId
    ? {
        inclusive: true,
        latest: exactMessageId,
        oldest: exactMessageId,
      }
    : {
        latest: normalizeSlackReadTimestamp(opts.before, "before"),
        oldest: normalizeSlackReadTimestamp(opts.after, "after"),
      };
  const client = await getClient(opts);

  const query = {
    channel: channelId,
    limit: readLimit,
    ...exactBounds,
  };
  const result = opts.threadId
    ? await client.conversations.replies({
        ...query,
        ts: opts.threadId,
        // Exclude the root before it consumes the replies-only page limit.
        oldest: exactMessageId
          ? exactMessageId
          : exactBounds.oldest && Number(exactBounds.oldest) > Number(opts.threadId)
            ? exactBounds.oldest
            : opts.threadId,
      })
    : await client.conversations.history(query);
  const messages = ((result.messages ?? []) as SlackMessageSummary[])
    .filter((message) =>
      exactMessageId
        ? message.ts === exactMessageId
        : !opts.threadId || message.ts !== opts.threadId,
    )
    .map(renderSlackReadMessageText);
  const hasMore = exactMessageId ? false : Boolean(result.has_more);
  if (!opts.includeUserProfiles) {
    return { messages, hasMore };
  }
  const named = await addSlackUserProfiles({
    accountId: resolveActionAccountId(opts),
    teamId: opts.teamId,
    token: opts.client ? opts.token : resolveToken(opts.token, opts.accountId, opts.cfg),
    client,
    messages,
  });
  const mentioned = Object.keys(named.mentioned).length ? { userProfiles: named.mentioned } : {};
  return { messages: named.messages, hasMore, ...mentioned };
}

export async function listSlackConversations(
  opts: SlackActionClientOpts & SlackConversationListOptions,
) {
  slackTeamIdSchema.parse(opts.teamId);
  return await listSlackConversationsWithClient(await getClient(opts), opts);
}

export const resolveSlackTokenWorkspace = async (opts: SlackActionClientOpts = {}) =>
  await resolveSlackTokenWorkspaceWithClient(await getClient(opts));

export async function getSlackMemberInfo(userId: string, opts: SlackActionClientOpts = {}) {
  const client = await getClient(opts);
  return await client.users.info({ user: userId });
}

export async function listSlackEmojis(opts: SlackActionClientOpts = {}) {
  const client = await getClient(opts);
  return await client.emoji.list();
}

function createSlackPinUpdater(method: "add" | "remove") {
  return async (channelId: string, messageId: string, opts: SlackActionClientOpts = {}) => {
    const client = await getClient(opts, "write");
    await client.pins[method]({ channel: channelId, timestamp: messageId });
  };
}

export const pinSlackMessage = createSlackPinUpdater("add");
export const unpinSlackMessage = createSlackPinUpdater("remove");

export async function listSlackPins(
  channelId: string,
  opts: SlackActionClientOpts = {},
): Promise<SlackPin[]> {
  const client = await getClient(opts);
  const result = await client.pins.list({ channel: channelId });
  return (result.items ?? []) as SlackPin[];
}

type SlackFileInfoSummary = {
  id?: string;
  name?: string;
  mimetype?: string;
  url_private?: string;
  url_private_download?: string;
  channels?: unknown;
  groups?: unknown;
  ims?: unknown;
  shares?: unknown;
};

function hasSlackScopeProof(params: {
  file: SlackFileInfoSummary;
  channelId: string;
  threadId?: string;
}): boolean {
  const channelId = normalizeOptionalString(params.channelId);
  if (!channelId) {
    return false;
  }
  const threadId = normalizeOptionalString(params.threadId);
  const { file } = params;
  if (
    !threadId &&
    [file.channels, file.groups, file.ims].some(
      (group) =>
        Array.isArray(group) && group.some((entry) => normalizeOptionalString(entry) === channelId),
    )
  ) {
    return true;
  }
  if (!isRecord(file.shares)) {
    return false;
  }
  return [file.shares.public, file.shares.private].some(
    (shareMap) =>
      isRecord(shareMap) &&
      Object.entries(shareMap).some(
        ([sharedChannelId, entries]) =>
          normalizeOptionalString(sharedChannelId) === channelId &&
          Array.isArray(entries) &&
          entries.some((entry) => {
            if (!isRecord(entry)) {
              return false;
            }
            const ts = normalizeOptionalString(entry.ts);
            const threadTs = normalizeOptionalString(entry.thread_ts);
            return threadId ? ts === threadId || threadTs === threadId : Boolean(ts || threadTs);
          }),
      ),
  );
}

/**
 * Downloads a Slack file by ID and saves it to the local media store.
 * Fetches a fresh download URL via files.info to avoid using stale private URLs.
 * Returns null when the file cannot be found or downloaded.
 */
export async function downloadSlackFile(
  fileId: string,
  opts: SlackActionClientOpts & { maxBytes: number; channelId: string; threadId?: string },
): Promise<SlackMediaResult | null> {
  const token = resolveToken(opts.token, opts.accountId, opts.cfg);
  const client = await getClient(opts);
  const isFileAllowed = (file: SlackFileInfoSummary) =>
    hasSlackScopeProof({ file, channelId: opts.channelId, threadId: opts.threadId });

  const info = await client.files.info({ file: fileId });
  const file = info.file as SlackFileInfoSummary | undefined;

  if (!file?.url_private_download && !file?.url_private) {
    return null;
  }
  if (!isFileAllowed(file)) {
    return null;
  }

  const results = await resolveSlackMedia({
    files: [
      {
        id: file.id,
        name: file.name,
        mimetype: file.mimetype,
        url_private: file.url_private,
        url_private_download: file.url_private_download,
      },
    ],
    client,
    isRefreshedFileAllowed: isFileAllowed,
    token,
    maxBytes: opts.maxBytes,
  });

  return results?.[0] ?? null;
}

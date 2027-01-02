import type { AgentToolResult } from "openclaw/plugin-sdk/agent-core";
import {
  createActionGate,
  jsonResult,
  readPositiveIntegerParam,
  readReactionParams,
  readStringArrayParam,
  readStringParam,
  ToolAuthorizationError,
} from "openclaw/plugin-sdk/channel-actions";
import type { ChannelMessageActionContext } from "openclaw/plugin-sdk/channel-contract";
import { timestampMsToIsoString } from "openclaw/plugin-sdk/number-runtime";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalLowercaseString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveMatrixAccountConfig } from "./matrix/accounts.js";
import {
  deleteMatrixMessage,
  editMatrixMessage,
  readMatrixMessage,
  readMatrixMessages,
} from "./matrix/actions/messages.js";
import { pinMatrixMessage, unpinMatrixMessage, listMatrixPins } from "./matrix/actions/pins.js";
import { voteMatrixPoll } from "./matrix/actions/polls.js";
import {
  listMatrixEmojis,
  listMatrixReactions,
  removeMatrixReactions,
} from "./matrix/actions/reactions.js";
import { getMatrixMemberInfo, getMatrixRoomInfo } from "./matrix/actions/room.js";
import type { MatrixMessageSummary } from "./matrix/actions/types.js";
import {
  bootstrapMatrixVerification,
  acceptMatrixVerification,
  cancelMatrixVerification,
  confirmMatrixVerificationReciprocateQr,
  confirmMatrixVerificationSas,
  generateMatrixVerificationQr,
  getMatrixEncryptionStatus,
  getMatrixRoomKeyBackupStatus,
  getMatrixVerificationStatus,
  getMatrixVerificationSas,
  listMatrixVerifications,
  mismatchMatrixVerificationSas,
  requestMatrixVerification,
  restoreMatrixRoomKeyBackup,
  scanMatrixVerificationQr,
  startMatrixVerification,
  verifyMatrixRecoveryKey,
} from "./matrix/actions/verification.js";
import { resolveMatrixAuthContext } from "./matrix/client.js";
import { withAuthorizedMatrixReadTarget } from "./matrix/read-policy.js";
import type { MatrixClient } from "./matrix/sdk.js";
import { reactMatrixMessage, sendMessageMatrix } from "./matrix/send.js";
import { applyMatrixProfileUpdate } from "./profile-update.js";
import type { CoreConfig, MatrixAccountConfig } from "./types.js";

const MATRIX_ACTION_DISABLED_MESSAGES = {
  messages: "Matrix messages are disabled.",
  reactions: "Matrix reactions are disabled.",
  pins: "Matrix pins are disabled.",
  profile: "Matrix profile updates are disabled.",
  memberInfo: "Matrix member info is disabled.",
  channelInfo: "Matrix room info is disabled.",
  verification: "Matrix verification actions are disabled.",
} satisfies Record<keyof NonNullable<MatrixAccountConfig["actions"]>, string>;

function projectMatrixMessagesForDisplay(messages: readonly MatrixMessageSummary[]) {
  return messages.map((message) => {
    const ts = timestampMsToIsoString(message.timestamp);
    return {
      ...message,
      ...(message.eventId ? { id: message.eventId } : {}),
      ...(message.sender ? { authorTag: message.sender } : {}),
      ...(message.body !== undefined ? { content: message.body } : {}),
      ...(ts ? { ts } : {}),
    };
  });
}

const MATRIX_READ_PAGE_TOKEN_PREFIX = "omxp1.";

function encodeMatrixReadPageToken(nextBatch: string): string {
  return `${MATRIX_READ_PAGE_TOKEN_PREFIX}${Buffer.from(nextBatch, "utf8").toString("base64url")}`;
}

function decodeMatrixReadPageToken(pageToken: string, cursor: string | undefined): string {
  if (cursor) {
    throw new Error("Matrix read accepts pageToken or before/after, not both.");
  }
  const encoded = pageToken.startsWith(MATRIX_READ_PAGE_TOKEN_PREFIX)
    ? pageToken.slice(MATRIX_READ_PAGE_TOKEN_PREFIX.length)
    : "";
  const before = encoded ? Buffer.from(encoded, "base64url").toString("utf8") : "";
  if (!before || encodeMatrixReadPageToken(before) !== pageToken) {
    throw new Error(
      "Matrix read pageToken must be the nextPageToken from a previous read. To page with a raw nextBatch, pass it as before for older messages or after for newer messages.",
    );
  }
  return before;
}

function readRoomId(params: Record<string, unknown>): string {
  return (
    readStringParam(params, "roomId") ??
    readStringParam(params, "channelId") ??
    readStringParam(params, "to", { required: true })
  );
}

function readConversationRoomId(params: Record<string, unknown>, action: string): string {
  const roomId =
    readStringParam(params, "roomId") ??
    readStringParam(params, "channelId") ??
    readStringParam(params, "chatId");
  if (!roomId) {
    throw new Error(
      `Matrix ${action} requires a room id: pass channelId (for example "!room:example.org").`,
    );
  }
  return roomId;
}

function readPollOptionIndexes(params: Record<string, unknown>): number[] {
  const key = Object.hasOwn(params, "pollOptionIndexes")
    ? "pollOptionIndexes"
    : "poll_option_indexes";
  const raw = Object.hasOwn(params, key) ? params[key] : undefined;
  if (raw == null) {
    return [];
  }
  return (Array.isArray(raw) ? raw : [raw]).flatMap((value) => {
    if (value == null || value === "") {
      return [];
    }
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (!trimmed) {
        return [];
      }
      if (!/^[+-]?(?:(?:\d+\.?\d*)|(?:\.\d+))(?:e[+-]?\d+)?$/i.test(trimmed)) {
        return [];
      }
    }
    const index = readPositiveIntegerParam({ pollOptionIndexes: value }, "pollOptionIndexes", {
      message: "pollOptionIndexes must contain positive integers.",
    });
    return index === undefined ? [] : [index];
  });
}

export async function handleMatrixAction(
  ctx: ChannelMessageActionContext,
): Promise<AgentToolResult<unknown>> {
  const { action, params } = ctx;
  const cfg = ctx.cfg as CoreConfig;

  const prepareAction = (gate?: keyof typeof MATRIX_ACTION_DISABLED_MESSAGES) => {
    const accountParams =
      action === "poll-vote" || action === "permissions"
        ? { ...params, ...(ctx.accountId ? { accountId: ctx.accountId } : {}) }
        : { accountId: ctx.accountId };
    const accountId = readStringParam(accountParams, "accountId");
    const isActionEnabled = createActionGate(
      resolveMatrixAccountConfig({ cfg, accountId }).actions,
    );
    if (gate && !isActionEnabled(gate)) {
      throw new Error(MATRIX_ACTION_DISABLED_MESSAGES[gate]);
    }
    const clientOpts = { cfg, ...(accountId ? { accountId } : {}) };
    const withReadTarget = <T>(
      roomId: string,
      run: (roomId: string, opts: typeof clientOpts & { client: MatrixClient }) => Promise<T>,
    ) =>
      withAuthorizedMatrixReadTarget({
        cfg,
        accountId,
        roomId,
        context: {
          accountId: ctx.accountId,
          requesterAccountId: ctx.requesterAccountId,
          currentChannelId: ctx.toolContext?.currentChannelId,
          currentChannelProvider: ctx.toolContext?.currentChannelProvider,
          currentChatType: ctx.toolContext?.currentChatType,
          conversationReadOrigin: ctx.conversationReadOrigin,
        },
        opts: clientOpts,
        run: ({ roomId: resolvedRoomId, client }) => run(resolvedRoomId, { ...clientOpts, client }),
      });
    return { accountId, clientOpts, withReadTarget };
  };

  if (action === "send") {
    const to = readStringParam(params, "to", { required: true });
    const mediaUrl =
      readStringParam(params, "media", { trim: false }) ??
      readStringParam(params, "mediaUrl", { trim: false }) ??
      readStringParam(params, "filePath", { trim: false }) ??
      readStringParam(params, "path", { trim: false });
    const content = readStringParam(params, "message", {
      required: !mediaUrl,
      allowEmpty: true,
      trim: false,
    });
    const replyToId = readStringParam(params, "replyTo");
    const threadId = readStringParam(params, "threadId");
    const audioAsVoice =
      typeof params.asVoice === "boolean"
        ? params.asVoice
        : typeof params.audioAsVoice === "boolean"
          ? params.audioAsVoice
          : undefined;
    const { clientOpts } = prepareAction("messages");
    const result = await sendMessageMatrix(to, content, {
      mediaUrl,
      ...(ctx.mediaAccess ? { mediaAccess: ctx.mediaAccess } : {}),
      mediaLocalRoots: ctx.mediaLocalRoots,
      replyToId,
      threadId,
      audioAsVoice,
      ...clientOpts,
    });
    return jsonResult({ ok: true, result });
  }

  if (action === "react") {
    const messageId = readStringParam(params, "messageId", { required: true });
    const emojiValue = readStringParam(params, "emoji", { allowEmpty: true });
    const removeValue = typeof params.remove === "boolean" ? params.remove : undefined;
    const roomId = readRoomId(params);
    const { withReadTarget } = prepareAction("reactions");
    const { emoji, remove, isEmpty } = readReactionParams(
      { emoji: emojiValue, remove: removeValue },
      { removeErrorMessage: "Emoji is required to remove a Matrix reaction." },
    );
    if (remove || isEmpty) {
      const result = await withReadTarget(roomId, (resolvedRoom, actionOpts) =>
        removeMatrixReactions(resolvedRoom, messageId, {
          ...actionOpts,
          emoji: remove ? emoji : undefined,
        }),
      );
      return jsonResult({ ok: true, removed: result.removed });
    }
    await withReadTarget(roomId, (resolvedRoom, actionOpts) =>
      reactMatrixMessage(resolvedRoom, messageId, emoji, actionOpts),
    );
    return jsonResult({ ok: true, added: emoji });
  }

  if (action === "reactions") {
    const messageId = readStringParam(params, "messageId", { required: true });
    const limit = readPositiveIntegerParam(params, "limit", {
      message: "limit must be a positive integer.",
    });
    const roomId = readRoomId(params);
    const { withReadTarget } = prepareAction("reactions");
    const reactions = await withReadTarget(roomId, (resolvedRoom, actionOpts) =>
      listMatrixReactions(resolvedRoom, messageId, {
        ...actionOpts,
        limit,
      }),
    );
    return jsonResult({ ok: true, reactions });
  }

  if (action === "emoji-list") {
    const roomId =
      readStringParam(params, "roomId") ??
      readStringParam(params, "channelId") ??
      readStringParam(params, "to") ??
      (ctx.toolContext?.currentChannelProvider === "matrix"
        ? ctx.toolContext.currentChannelId
        : undefined);
    if (!roomId) {
      throw new Error("Matrix emoji-list requires a roomId or current Matrix conversation.");
    }
    const limit = readPositiveIntegerParam(params, "limit", {
      message: "limit must be a positive integer.",
    });
    const { withReadTarget } = prepareAction("reactions");
    const resolvedRoomId = readRoomId({ roomId });
    const emojis = await withReadTarget(resolvedRoomId, (resolvedRoom, actionOpts) =>
      listMatrixEmojis(resolvedRoom, {
        ...actionOpts,
        limit,
      }),
    );
    return jsonResult({ ok: true, emojis });
  }

  if (action === "read") {
    const limit = readPositiveIntegerParam(params, "limit", {
      message: "limit must be a positive integer.",
    });
    const messageId = readStringParam(params, "messageId");
    const pageToken = messageId ? undefined : readStringParam(params, "pageToken");
    const after = readStringParam(params, "after");
    const before = pageToken
      ? decodeMatrixReadPageToken(pageToken, readStringParam(params, "before") ?? after)
      : readStringParam(params, "before");
    const roomId = readRoomId(params);
    const threadId = readStringParam(params, "threadId");
    const { withReadTarget } = prepareAction("messages");
    const result = await withReadTarget(roomId, async (resolvedRoom, actionOpts) => {
      if (messageId) {
        const message = await readMatrixMessage(resolvedRoom, messageId, actionOpts);
        return {
          messages: projectMatrixMessagesForDisplay([message]),
          roomId: resolvedRoom,
        };
      }
      const messages = await readMatrixMessages(resolvedRoom, {
        limit,
        before,
        after,
        threadId,
        ...actionOpts,
      });
      return {
        ...messages,
        messages: projectMatrixMessagesForDisplay(messages.messages),
        roomId: resolvedRoom,
        ...(threadId ? { threadId } : {}),
        ...(!after && messages.nextBatch
          ? { nextPageToken: encodeMatrixReadPageToken(messages.nextBatch) }
          : {}),
      };
    });
    return jsonResult({ ok: true, ...result });
  }

  if (action === "edit") {
    const messageId = readStringParam(params, "messageId", { required: true });
    const content = readStringParam(params, "message", { required: true, trim: false });
    const roomId = readRoomId(params);
    const { withReadTarget } = prepareAction("messages");
    const result = await withReadTarget(roomId, (resolvedRoom, actionOpts) =>
      editMatrixMessage(resolvedRoom, messageId, content, actionOpts),
    );
    return jsonResult({ ok: true, result });
  }

  if (action === "delete") {
    const messageId = readStringParam(params, "messageId", { required: true });
    const roomId = readRoomId(params);
    const { withReadTarget } = prepareAction("messages");
    await withReadTarget(roomId, (resolvedRoom, actionOpts) =>
      deleteMatrixMessage(resolvedRoom, messageId, {
        reason: undefined,
        ...actionOpts,
      }),
    );
    return jsonResult({ ok: true, deleted: true });
  }

  if (action === "pin" || action === "unpin" || action === "list-pins") {
    const request =
      action === "list-pins"
        ? { kind: "list" as const }
        : { kind: action, messageId: readStringParam(params, "messageId", { required: true }) };
    const limit = action === "list-pins" ? readPositiveIntegerParam(params, "limit") : undefined;
    const roomId = readRoomId(params);
    const { withReadTarget } = prepareAction("pins");
    return await withReadTarget(roomId, async (resolvedRoom, actionOpts) => {
      if (request.kind !== "list") {
        const updatePin = request.kind === "pin" ? pinMatrixMessage : unpinMatrixMessage;
        const result = await updatePin(resolvedRoom, request.messageId, actionOpts);
        return jsonResult({ ok: true, pinned: result.pinned });
      }
      const result = await listMatrixPins(resolvedRoom, { ...actionOpts, limit });
      return jsonResult({
        ok: true,
        pinned: result.pinned,
        events: result.events,
        pins: projectMatrixMessagesForDisplay(result.events),
      });
    });
  }

  if (action === "set-profile") {
    if (ctx.senderIsOwner !== true) {
      throw new ToolAuthorizationError("Matrix profile updates require owner access.");
    }
    const avatarPath =
      readStringParam(params, "avatarPath") ??
      readStringParam(params, "path") ??
      readStringParam(params, "filePath");
    const displayName = readStringParam(params, "displayName") ?? readStringParam(params, "name");
    const avatarUrl = readStringParam(params, "avatarUrl");
    const contextAccountId = readStringParam({ accountId: ctx.accountId }, "accountId");
    const accountId = contextAccountId ?? resolveMatrixAuthContext({ cfg }).accountId;
    const profileEnabled = createActionGate(resolveMatrixAccountConfig({ cfg, accountId }).actions);
    if (!profileEnabled("profile")) {
      throw new Error(MATRIX_ACTION_DISABLED_MESSAGES.profile);
    }
    const result = await applyMatrixProfileUpdate({
      cfg,
      account: accountId,
      displayName,
      avatarUrl,
      avatarPath,
      mediaLocalRoots: ctx.mediaLocalRoots,
    });
    return jsonResult({ ok: true, ...result });
  }

  if (action === "member-info") {
    const userId = readStringParam(params, "userId", { required: true });
    const roomId = readConversationRoomId(params, "member-info");
    const { withReadTarget } = prepareAction("memberInfo");
    const result = await withReadTarget(roomId, (resolvedRoom, actionOpts) =>
      getMatrixMemberInfo(userId, { roomId: resolvedRoom, ...actionOpts }),
    );
    return jsonResult({ ok: true, member: result });
  }

  if (action === "channel-info") {
    const roomId = readConversationRoomId(params, "channel-info");
    const { withReadTarget } = prepareAction("channelInfo");
    const result = await withReadTarget(roomId, getMatrixRoomInfo);
    return jsonResult({ ok: true, room: result });
  }

  if (action === "poll-vote") {
    const { withReadTarget } = prepareAction();
    const roomId = readRoomId(params);
    const pollId = readStringParam(params, "pollId") ?? readStringParam(params, "messageId");
    if (!pollId) {
      throw new Error("pollId required");
    }
    const optionId = readStringParam(params, "pollOptionId");
    const optionIndex = readPositiveIntegerParam(params, "pollOptionIndex", {
      message: "pollOptionIndex must be a positive integer.",
    });
    const optionIds = [
      ...(readStringArrayParam(params, "pollOptionIds") ?? []),
      ...(optionId ? [optionId] : []),
    ];
    const optionIndexes = [
      ...readPollOptionIndexes(params),
      ...(optionIndex !== undefined ? [optionIndex] : []),
    ];
    const result = await withReadTarget(roomId, (resolvedRoom, actionOpts) =>
      voteMatrixPoll(resolvedRoom, pollId, {
        ...actionOpts,
        optionIds,
        optionIndexes,
      }),
    );
    return jsonResult({ ok: true, result });
  }

  if (action === "permissions") {
    if (ctx.senderIsOwner !== true) {
      throw new ToolAuthorizationError("Matrix verification actions require owner access.");
    }
    const operation = normalizeLowercaseStringOrEmpty(
      readStringParam(params, "operation") ??
        readStringParam(params, "mode") ??
        "verification-list",
    );
    const operations: Record<string, () => Promise<AgentToolResult<unknown>>> = {
      "encryption-status": async () =>
        jsonResult({
          ok: true,
          status: await getMatrixEncryptionStatus({
            includeRecoveryKey: params.includeRecoveryKey === true,
            ...clientOpts,
          }),
        }),
      "verification-status": async () =>
        jsonResult({
          ok: true,
          status: await getMatrixVerificationStatus({
            includeRecoveryKey: params.includeRecoveryKey === true,
            ...clientOpts,
          }),
        }),
      "verification-bootstrap": async () => {
        const result = await bootstrapMatrixVerification({
          recoveryKey: readRecoveryKey(),
          forceResetCrossSigning: params.forceResetCrossSigning === true,
          ...clientOpts,
        });
        return jsonResult({ ok: result.success, result });
      },
      "verification-recovery-key": async () => {
        const recoveryKey = readRecoveryKey();
        const result = await verifyMatrixRecoveryKey(
          readStringParam({ recoveryKey }, "recoveryKey", { required: true, trim: false }),
          clientOpts,
        );
        return jsonResult({ ok: result.success, result });
      },
      "verification-backup-status": async () =>
        jsonResult({ ok: true, status: await getMatrixRoomKeyBackupStatus(clientOpts) }),
      "verification-backup-restore": async () => {
        const result = await restoreMatrixRoomKeyBackup({
          recoveryKey: readRecoveryKey(),
          ...clientOpts,
        });
        return jsonResult({ ok: result.success, result });
      },
      "verification-list": async () =>
        jsonResult({ ok: true, verifications: await listMatrixVerifications(clientOpts) }),
      "verification-request": async () => {
        const userId = readStringParam(params, "userId");
        const deviceId = readStringParam(params, "deviceId");
        const roomId = readStringParam(params, "roomId") ?? readStringParam(params, "channelId");
        const ownUser = typeof params.ownUser === "boolean" ? params.ownUser : undefined;
        const verification = await requestMatrixVerification({
          ownUser,
          userId,
          deviceId,
          roomId,
          ...clientOpts,
        });
        return jsonResult({ ok: true, verification });
      },
      "verification-accept": () => runVerification(acceptMatrixVerification),
      "verification-cancel": () => {
        const reason = readStringParam(params, "reason");
        const code = readStringParam(params, "code");
        return runVerification((id, opts) =>
          cancelMatrixVerification(id, { reason, code, ...opts }),
        );
      },
      "verification-start": () => {
        const method = normalizeOptionalLowercaseString(readStringParam(params, "method"));
        if (method && method !== "sas") {
          throw new Error(
            "Matrix verificationStart only supports method=sas; use verificationGenerateQr/verificationScanQr for QR flows.",
          );
        }
        return runVerification((id, opts) =>
          startMatrixVerification(id, { method: "sas", ...opts }),
        );
      },
      "verification-generate-qr": async () => {
        const qr = await generateMatrixVerificationQr(requireRequestId(), clientOpts);
        return jsonResult({ ok: true, ...qr });
      },
      "verification-scan-qr": () => {
        const qrDataBase64 =
          readStringParam(params, "qrDataBase64") ??
          readStringParam(params, "qrData") ??
          readStringParam(params, "qr");
        return runVerification((id, opts) =>
          scanMatrixVerificationQr(
            id,
            readStringParam({ qrDataBase64 }, "qrDataBase64", { required: true }),
            opts,
          ),
        );
      },
      "verification-sas": async () =>
        jsonResult({
          ok: true,
          sas: await getMatrixVerificationSas(requireRequestId(), clientOpts),
        }),
      "verification-confirm": () => runVerification(confirmMatrixVerificationSas),
      "verification-mismatch": () => runVerification(mismatchMatrixVerificationSas),
      "verification-confirm-qr": () => runVerification(confirmMatrixVerificationReciprocateQr),
    };
    const runOperation = Object.hasOwn(operations, operation) ? operations[operation] : undefined;
    if (!runOperation) {
      throw new Error(
        `Unsupported Matrix permissions operation: ${operation}. Supported values: ${Object.keys(
          operations,
        ).join(", ")}`,
      );
    }
    const { clientOpts } = prepareAction("verification");
    const requestId =
      readStringParam(params, "requestId") ??
      readStringParam(params, "verificationId") ??
      readStringParam(params, "id");
    const requireRequestId = () => readStringParam({ requestId }, "requestId", { required: true });
    const readRecoveryKey = () =>
      readStringParam(params, "recoveryKey", { trim: false }) ??
      readStringParam(params, "key", { trim: false });
    const runVerification = async (run: typeof acceptMatrixVerification) =>
      jsonResult({ ok: true, verification: await run(requireRequestId(), clientOpts) });
    return await runOperation();
  }

  throw new Error(`Action ${action} is not supported for provider matrix.`);
}

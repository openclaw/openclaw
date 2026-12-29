import type { RoomMessageEventContent } from "matrix-js-sdk/lib/@types/events.js";
import { EventType, MatrixError, MsgType, Preset } from "matrix-js-sdk/lib/matrix.js";
import { EventStatus } from "matrix-js-sdk/lib/models/event-status.js";
import type { Direction } from "matrix-js-sdk/lib/models/event-timeline.js";
import { PlatformMessageNotDispatchedError } from "openclaw/plugin-sdk/error-runtime";
import { sha256Hex } from "openclaw/plugin-sdk/node-crypto-runtime";
import type { MatrixSyncIngressHandler } from "../client/file-sync-store.js";
import { formatMatrixErrorReason } from "../errors.js";
import { MATRIX_REACTION_EVENT_TYPE } from "../reaction-common.js";
import { MatrixClientBase } from "./client-base.js";
import { matrixEventToRaw, parseMxc } from "./event-helpers.js";
import { noop } from "./logger.js";
import type { MatrixMessageWireDispatch } from "./message-wire-dispatch.js";
import {
  captureMatrixSendContext,
  MatrixUnsentPlaintextError,
  withMatrixSendCurrentness,
  withoutMatrixSendCurrentness,
} from "./send-currentness.js";
import type { HttpMethod, QueryParams } from "./transport.js";
import type { MatrixRawEvent, MatrixRelationsPage, MessageEventContent } from "./types.js";

function isUnsupportedAuthenticatedMediaEndpointError(err: unknown): boolean {
  const statusCode = (err as { statusCode?: number })?.statusCode;
  if (statusCode === 404 || statusCode === 405 || statusCode === 501) {
    return true;
  }
  const message = formatMatrixErrorReason(err);
  return (
    message.includes("m_unrecognized") ||
    message.includes("unrecognized request") ||
    message.includes("method not allowed") ||
    message.includes("not implemented")
  );
}

export abstract class MatrixClientCore extends MatrixClientBase {
  async getUserId(): Promise<string> {
    const fromClient = this.client.getUserId();
    if (fromClient) {
      this.selfUserId = fromClient;
      return fromClient;
    }
    if (this.selfUserId) {
      return this.selfUserId;
    }
    const whoami = (await this.doRequest("GET", "/_matrix/client/v3/account/whoami")) as {
      user_id?: string;
    };
    const resolved = whoami.user_id?.trim();
    if (!resolved) {
      throw new Error("Matrix whoami did not return user_id");
    }
    this.selfUserId = resolved;
    return resolved;
  }

  async getJoinedRooms(): Promise<string[]> {
    const joined = (await this.doRequest("GET", "/_matrix/client/v3/joined_rooms")) as {
      joined_rooms?: unknown;
    };
    return Array.isArray(joined.joined_rooms) ? joined.joined_rooms : [];
  }

  async getTransactionScopeId(): Promise<string> {
    captureMatrixSendContext(this)?.assertCurrent();
    if (this.transactionScopeId) {
      return this.transactionScopeId;
    }
    const active =
      this.transactionScopePromise ??
      withoutMatrixSendCurrentness(async () => {
        const configuredUserId = this.client.getUserId()?.trim() || this.selfUserId;
        const configuredDeviceId =
          this.transactionScopeDeviceId || this.client.getDeviceId()?.trim() || null;
        const whoami = (await this.doRequest("GET", "/_matrix/client/v3/account/whoami")) as {
          user_id?: string;
          device_id?: string;
        };
        const userId = whoami.user_id?.trim() || null;
        const deviceId = whoami.device_id?.trim() || null;
        if (!userId) {
          throw new Error("Matrix whoami did not return user_id");
        }
        if (configuredUserId && configuredUserId !== userId) {
          throw new Error("Matrix access token user does not match the configured userId");
        }
        if (configuredDeviceId && deviceId && configuredDeviceId !== deviceId) {
          throw new Error("Matrix access token device does not match the configured deviceId");
        }
        this.selfUserId = userId;
        this.transactionScopeDeviceId = deviceId;
        return sha256Hex(
          `${this.transactionScopeHomeserver}\0${userId}\0${deviceId ?? ""}\0${this.transactionScopeAccessTokenHash}`,
        );
      });
    this.transactionScopePromise = active;
    try {
      const resolved = await active;
      this.transactionScopeId = resolved;
      return resolved;
    } finally {
      if (this.transactionScopePromise === active) {
        this.transactionScopePromise = null;
      }
    }
  }

  async getJoinedRoomMembers(roomId: string): Promise<string[]> {
    const members = await this.client.getJoinedRoomMembers(roomId);
    const joined = members?.joined;
    if (!joined || typeof joined !== "object") {
      return [];
    }
    return Object.keys(joined);
  }

  hasSyncedJoinedRoomMember(roomId: string, userId: string): boolean {
    return this.client.getRoom(roomId)?.getMember(userId)?.membership === "join";
  }

  async getRoomStateEvent(
    roomId: string,
    eventType: string,
    stateKey = "",
  ): Promise<Record<string, unknown>> {
    const state = await this.client.getStateEvent(roomId, eventType, stateKey);
    return (state ?? {}) as Record<string, unknown>;
  }

  async getAccountData(eventType: string): Promise<Record<string, unknown> | undefined> {
    return (
      ((await this.client.getAccountDataFromServer(eventType as never)) as Record<
        string,
        unknown
      > | null) ?? undefined
    );
  }

  async setAccountData(eventType: string, content: Record<string, unknown>): Promise<void> {
    await this.client.setAccountData(eventType as never, content as never);
    await this.refreshDmCache().catch(noop);
  }

  async resolveRoom(aliasOrRoomId: string): Promise<string | null> {
    if (!aliasOrRoomId.startsWith("#")) {
      return aliasOrRoomId;
    }
    try {
      const resolved = await this.client.getRoomIdForAlias(aliasOrRoomId);
      return resolved.room_id ?? null;
    } catch {
      return null;
    }
  }

  async createDirectRoom(
    remoteUserId: string,
    opts: { encrypted?: boolean } = {},
  ): Promise<string> {
    const initialState = opts.encrypted
      ? [
          {
            type: "m.room.encryption",
            state_key: "",
            content: {
              algorithm: "m.megolm.v1.aes-sha2",
            },
          },
        ]
      : undefined;
    const result = await this.client.createRoom({
      invite: [remoteUserId],
      is_direct: true,
      preset: Preset.TrustedPrivateChat,
      initial_state: initialState,
    });
    return result.room_id;
  }

  async sendMessage(
    roomId: string,
    content: MessageEventContent,
    transactionId?: string,
    beforeWireDispatch?: (dispatch: MatrixMessageWireDispatch) => Promise<void>,
  ): Promise<string> {
    const assertCurrent = captureMatrixSendContext(this)?.assertCurrent;
    const wireTransactionId =
      transactionId ?? (beforeWireDispatch || assertCurrent ? this.client.makeTxnId() : undefined);
    return await this.sendQueue.enqueue(roomId, () =>
      this.messageWireDispatchGuards.run({
        transactionId: wireTransactionId,
        guard: beforeWireDispatch,
        assertCurrent,
        run: async () => {
          if (wireTransactionId) {
            const room = this.client.getRoom(roomId);
            const existing = room?.getEventForTxnId?.(wireTransactionId);
            if (existing) {
              const existingId = existing.getId();
              if (
                existing.status === EventStatus.SENT &&
                existingId &&
                !existingId.startsWith("~")
              ) {
                return existingId;
              }
              if (existing.status === EventStatus.NOT_SENT && room) {
                // Reuse the SDK's transaction and local echo. Only a refused first
                // preparation may switch to a freshly encrypted attachment.
                const replace = existing.error instanceof MatrixUnsentPlaintextError;
                const payload: MessageEventContent = replace ? content : existing.getContent();
                const resent = await this.withPreparedRoom(roomId, payload, () => {
                  if (replace) {
                    const clear = existing.getOriginalContent();
                    const fresh = Object.getOwnPropertyDescriptors(content);
                    for (const key of Object.keys(clear)) {
                      delete clear[key];
                    }
                    existing.event.type = existing.getType();
                    existing.event.content = Object.defineProperties(clear, fresh);
                  }
                  return this.client.resendEvent(existing, room);
                });
                return resent.event_id;
              }
              throw new Error(
                `Matrix transaction ${wireTransactionId} is already active with status ${existing.status ?? "unknown"}`,
              );
            }
          }
          let sendStarted = false;
          const sent = await this.withPreparedRoom(roomId, content, () => {
            sendStarted = true;
            return this.client.sendMessage(
              roomId,
              { ...content } as RoomMessageEventContent,
              wireTransactionId,
            );
          }).catch((error: unknown) => {
            if (
              !sendStarted &&
              error instanceof MatrixError &&
              error.httpStatus === 403 &&
              error.errcode === "M_FORBIDDEN"
            ) {
              throw new PlatformMessageNotDispatchedError(error.message, {
                cause: error,
                retryable: false,
              });
            }
            throw error;
          });
          return sent.event_id;
        },
      }),
    );
  }

  private async withPreparedRoom<T>(
    roomId: string,
    content: MessageEventContent,
    send: () => Promise<T>,
  ): Promise<T> {
    const context = captureMatrixSendContext(this);
    if ((await this.prepareRoomForMessageSend(roomId, content)) === "m.room.encrypted") {
      return await this.withLiveEncryptedRoom(roomId, send, context);
    }
    // SDK 45 chooses encryption at dequeue. A changed room needs fresh media
    // and live sync preparation outside the SDK queue, even for unscoped sends.
    const room = this.client.getRoom(roomId);
    const crypto = this.client.getCrypto();
    let encrypted = false;
    return await withMatrixSendCurrentness(
      this,
      context?.assertCurrent ?? noop,
      send,
      context?.abortSignal,
      {
        // Sync updates the crypto store before it publishes the room state event.
        refresh: async () => {
          encrypted ||= await this.hasLocalRoomEncryption(roomId);
        },
        isCurrent: () =>
          !encrypted &&
          this.client.getRoom(roomId) === room &&
          this.client.getCrypto() === crypto &&
          !room?.hasEncryptionStateEvent(),
      },
    );
  }

  private async hasLocalRoomEncryption(roomId: string): Promise<boolean> {
    return (
      this.client.getRoom(roomId)?.hasEncryptionStateEvent() === true ||
      (await this.client.getCrypto()?.isEncryptionEnabledInRoom(roomId)) === true
    );
  }

  async getMessageWireEventType(roomId: string): Promise<"m.room.message" | "m.room.encrypted"> {
    if (await this.hasLocalRoomEncryption(roomId)) {
      return "m.room.encrypted";
    }
    try {
      await this.getRoomStateEvent(roomId, "m.room.encryption", "");
      return "m.room.encrypted";
    } catch (error) {
      if (
        error instanceof MatrixError &&
        error.httpStatus === 404 &&
        error.errcode === "M_NOT_FOUND"
      ) {
        return "m.room.message";
      }
      throw error;
    }
  }

  async prepareRoomForMessageSend(
    roomId: string,
    content?: MessageEventContent,
  ): Promise<"m.room.message" | "m.room.encrypted"> {
    if ((await this.getMessageWireEventType(roomId)) === "m.room.message") {
      return "m.room.message";
    }
    const crypto = this.client.getCrypto();
    if (!crypto) {
      throw new Error("Encrypted Matrix room: enable encryption before sending messages");
    }
    const room = this.client.getRoom(roomId);
    if (
      !room ||
      (!room.hasEncryptionStateEvent() && !(await crypto.isEncryptionEnabledInRoom(roomId)))
    ) {
      throw new Error("Encrypted Matrix room is not ready: wait for room sync before sending");
    }
    if (
      content &&
      (((content.msgtype === MsgType.Image ||
        content.msgtype === MsgType.Audio ||
        content.msgtype === MsgType.Video ||
        content.msgtype === MsgType.File) &&
        typeof content.url === "string") ||
        (content.info &&
          "thumbnail_url" in content.info &&
          typeof content.info.thumbnail_url === "string"))
    ) {
      throw new Error("Encrypted Matrix room contains unencrypted media; retry the send");
    }
    return "m.room.encrypted";
  }

  async sendEvent(
    roomId: string,
    eventType: string,
    content: Record<string, unknown>,
  ): Promise<string> {
    return await this.sendQueue.enqueue(roomId, async () => {
      if (
        eventType === EventType.RoomMessageEncrypted.toString() ||
        eventType === EventType.RoomRedaction.toString()
      ) {
        throw new Error(
          eventType === EventType.RoomRedaction.toString()
            ? "Matrix redaction wire events must use redactEvent"
            : "Matrix encrypted wire events must be generated by the SDK",
        );
      }
      const send = () => this.client.sendEvent(roomId, eventType as never, content as never);
      const sent =
        eventType === MATRIX_REACTION_EVENT_TYPE
          ? await send()
          : await this.withPreparedRoom(roomId, content, send);
      return sent.event_id;
    });
  }

  async sendStateEvent(
    roomId: string,
    eventType: string,
    stateKey: string,
    content: Record<string, unknown>,
  ): Promise<string> {
    const sent = await this.client.sendStateEvent(
      roomId,
      eventType as never,
      content as never,
      stateKey,
    );
    return sent.event_id;
  }

  async redactEvent(roomId: string, eventId: string, reason?: string): Promise<string> {
    const sent = await this.client.redactEvent(
      roomId,
      eventId,
      undefined,
      reason?.trim() ? { reason } : undefined,
    );
    return sent.event_id;
  }

  async doRequest(
    method: HttpMethod,
    endpoint: string,
    qs?: QueryParams,
    body?: unknown,
    opts?: { allowAbsoluteEndpoint?: boolean },
  ): Promise<unknown> {
    return await this.httpClient.requestJson({
      method,
      endpoint,
      qs,
      body,
      timeoutMs: this.localTimeoutMs,
      allowAbsoluteEndpoint: opts?.allowAbsoluteEndpoint,
    });
  }

  async getUserProfile(userId: string): Promise<{ displayname?: string; avatar_url?: string }> {
    return await this.client.getProfileInfo(userId);
  }

  async setDisplayName(displayName: string): Promise<void> {
    await this.client.setDisplayName(displayName);
  }

  async setAvatarUrl(avatarUrl: string): Promise<void> {
    await this.client.setAvatarUrl(avatarUrl);
  }

  async joinRoom(roomId: string): Promise<void> {
    await this.client.joinRoom(roomId);
  }

  async downloadContent(
    mxcUrl: string,
    opts: {
      allowRemote?: boolean;
      maxBytes?: number;
      readIdleTimeoutMs?: number;
    } = {},
  ): Promise<Buffer> {
    const parsed = parseMxc(mxcUrl);
    if (!parsed) {
      throw new Error(`Invalid Matrix content URI: ${mxcUrl}`);
    }
    const encodedServer = encodeURIComponent(parsed.server);
    const encodedMediaId = encodeURIComponent(parsed.mediaId);
    const request = async (endpoint: string): Promise<Buffer> =>
      await this.httpClient.requestRaw({
        method: "GET",
        endpoint,
        qs: { allow_remote: opts.allowRemote ?? true },
        timeoutMs: this.localTimeoutMs,
        maxBytes: opts.maxBytes,
        readIdleTimeoutMs: opts.readIdleTimeoutMs,
      });

    const authenticatedEndpoint = `/_matrix/client/v1/media/download/${encodedServer}/${encodedMediaId}`;
    try {
      return await request(authenticatedEndpoint);
    } catch (err) {
      if (!isUnsupportedAuthenticatedMediaEndpointError(err)) {
        throw err;
      }
    }

    const legacyEndpoint = `/_matrix/media/v3/download/${encodedServer}/${encodedMediaId}`;
    return await request(legacyEndpoint);
  }

  async uploadContent(file: Buffer, contentType?: string, filename?: string): Promise<string> {
    const uploaded = await this.client.uploadContent(new Uint8Array(file), {
      type: contentType || "application/octet-stream",
      name: filename,
      includeFilename: Boolean(filename),
    });
    return uploaded.content_uri;
  }

  async getEvent(roomId: string, eventId: string): Promise<MatrixRawEvent> {
    const rawEvent = await this.client.fetchRoomEvent(roomId, eventId);
    if (rawEvent.type !== "m.room.encrypted") {
      // SAFETY: This endpoint returns a complete room event despite the SDK Partial<IEvent> type.
      return rawEvent as MatrixRawEvent;
    }

    const mapper = this.client.getEventMapper();
    const event = mapper(rawEvent);
    await this.client.decryptEventIfNeeded(event);
    return matrixEventToRaw(event);
  }

  async getRelations(
    roomId: string,
    eventId: string,
    relationType: string | null,
    eventType?: string | null,
    opts: {
      dir?: Direction;
      from?: string;
      limit?: number;
    } = {},
  ): Promise<MatrixRelationsPage> {
    const result = await this.client.relations(roomId, eventId, relationType, eventType, opts);
    const events = result.originalEvent ? [result.originalEvent, ...result.events] : result.events;
    await Promise.all(events.map((event) => this.client.decryptEventIfNeeded(event)));
    return {
      originalEvent: result.originalEvent ? matrixEventToRaw(result.originalEvent) : null,
      events: result.events.map((event) => matrixEventToRaw(event)),
      nextBatch: result.nextBatch ?? null,
      prevBatch: result.prevBatch ?? null,
    };
  }

  async bindSyncIngress(handler: MatrixSyncIngressHandler): Promise<() => void> {
    if (!this.syncStore) {
      throw new Error("Matrix sync ingress requires a persistent sync store");
    }
    return await this.syncStore.bindSyncIngress(async (sync, context) => {
      try {
        await handler(sync, context);
      } catch (error) {
        const failure = error instanceof Error ? error : new Error(String(error));
        this.emitter.emit("sync.unexpected_error", failure);
        throw failure;
      }
    });
  }

  async hydrateEvents(
    roomId: string,
    events: Array<Record<string, unknown>>,
  ): Promise<MatrixRawEvent[]> {
    if (events.length === 0) {
      return [];
    }

    const mapper = this.client.getEventMapper();
    const mappedEvents = events.map((event) =>
      mapper({
        room_id: roomId,
        ...event,
      }),
    );
    await Promise.all(mappedEvents.map((event) => this.client.decryptEventIfNeeded(event)));
    return mappedEvents.map((event) => matrixEventToRaw(event));
  }

  async setTyping(roomId: string, typing: boolean, timeoutMs: number): Promise<void> {
    await this.client.sendTyping(roomId, typing, timeoutMs);
  }

  async sendReadReceipt(roomId: string, eventId: string): Promise<void> {
    await this.httpClient.requestJson({
      method: "POST",
      endpoint: `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/receipt/m.read/${encodeURIComponent(
        eventId,
      )}`,
      body: {},
      timeoutMs: this.localTimeoutMs,
    });
  }
}

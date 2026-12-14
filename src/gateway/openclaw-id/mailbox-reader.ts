import {
  DISCOVERY_SIGNATURE_MAX_SKEW,
  isRandomId,
  MAILBOX_MAX_WAIT_SECONDS,
  MAILBOX_TTL_SECONDS,
  parseStatement,
  type AuthorityEvent,
  type MailboxMessage,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import type { AuthorityAccepted, AuthorityRefusal } from "./authority-result.js";
import type { OpenClawIdAuthority, RedemptionSender } from "./authority.js";
import type { MailboxAck } from "./claw-store.js";
import type { DiscoveryClient } from "./discovery-client.js";

const MAILBOX_PAGE_SIZE = 100;
const BACKOFF_INITIAL_MS = 5_000;
const BACKOFF_MAX_MS = 60_000;

export type MailboxSink = {
  submit: (statement: unknown) => Promise<AuthorityAccepted | AuthorityRefusal>;
  redeem: (
    redemption: unknown,
    sender: RedemptionSender,
  ) => Promise<AuthorityAccepted | AuthorityRefusal>;
  redeemNode: (redemption: unknown) => Promise<AuthorityAccepted | AuthorityRefusal>;
  memberBrowserRequest?: (message: MailboxMessage) => Promise<AuthorityAccepted | AuthorityRefusal>;
  pendingAck?: MailboxAck;
  saveCursor: (cursor: string | null, pendingAck?: MailboxAck) => Promise<void>;
};

type ReaderLogger = { info: (message: string) => void; warn: (message: string) => void };

export function createMailboxSink(owner: OpenClawIdAuthority, clawId: string): MailboxSink {
  return {
    get pendingAck() {
      const current = owner.current();
      return current?.claw_id === clawId ? current.discovery.pending_mailbox_ack : undefined;
    },
    submit: (statement) => owner.submit(statement, "mailbox"),
    redeem: (redemption, sender) => owner.redeem(redemption, sender),
    redeemNode: (redemption) => owner.redeemNode(redemption),
    memberBrowserRequest: (message) => owner.memberBrowserRequest(message),
    saveCursor: (cursor, pendingAck) =>
      owner.recordDiscovery({ mailbox_cursor: cursor, pending_mailbox_ack: pendingAck }, clawId),
  };
}

export async function applyMailboxMessage(
  message: MailboxMessage,
  sink: Pick<MailboxSink, "submit" | "redeem" | "redeemNode" | "memberBrowserRequest">,
  settle: (result: AuthorityAccepted | AuthorityRefusal) => Promise<void> = async () => {},
  signal?: AbortSignal,
): Promise<Array<AuthorityAccepted | AuthorityRefusal>> {
  const payload = message.payload;
  const results: Array<AuthorityAccepted | AuthorityRefusal> = [];
  const record = async (result: AuthorityAccepted | AuthorityRefusal) => {
    results.push(result);
    await settle(result);
  };
  if (payload.kind === "invite_redemption") {
    if (message.from.account_id === null) {
      await record({
        ok: false,
        code: "audience_mismatch",
        detail: "redeeming account is not the invite audience",
      });
      return results;
    }
    await record(
      await sink.redeem(payload.redemption, {
        account_id: message.from.account_id,
        email: message.from.email,
        display_name: message.from.display_name,
        location_hint: message.location_hint,
      }),
    );
  } else if (payload.kind === "member_browser_request" && sink.memberBrowserRequest) {
    await record(await sink.memberBrowserRequest(message));
  } else if (payload.kind === "node_redemption") {
    await record(await sink.redeemNode(payload.redemption));
  } else if (payload.kind === "member_recovery") {
    const parsed = parseStatement(payload.statement, "MembershipChange");
    if (!parsed.ok || parsed.statement.body.target.op !== "add_member_device") {
      await record({
        ok: false,
        code: "unsupported",
        detail: "member recovery adds only a member browser",
      });
    } else {
      await record(await sink.submit(parsed.statement));
    }
  } else if (payload.kind === "revocation") {
    await record(await sink.submit(payload.revocation));
  } else if (payload.kind === "root_statement") {
    for (const statement of payload.statements) {
      if (signal?.aborted) {
        break;
      }
      await record(await sink.submit(statement));
    }
  } else {
    await record({
      ok: false,
      code: "unsupported",
      detail: `mailbox kind ${payload.kind} is not for the Gateway`,
    });
  }
  return results;
}

function emailReceipt(message: MailboxMessage, cursor: string, clawId: string) {
  if (
    typeof cursor !== "string" ||
    !/^[0-9]{1,15}$/.test(cursor) ||
    message.claw_id !== clawId ||
    message.to !== "gateway" ||
    !isRandomId(message.message_id) ||
    !Number.isSafeInteger(message.received_at) ||
    message.received_at > Date.now() / 1000 + DISCOVERY_SIGNATURE_MAX_SKEW ||
    !Number.isSafeInteger(message.expires_at) ||
    message.expires_at > message.received_at + MAILBOX_TTL_SECONDS
  ) {
    throw new Error("Invalid mailbox receipt");
  }
  return { id: message.message_id, expiresAt: message.expires_at };
}

export function startMailboxReader(params: {
  clawId: string;
  client: DiscoveryClient;
  sink: MailboxSink;
  cursor: string | null;
  onEffects: (events: AuthorityEvent[]) => Promise<void>;
  onRefused?: (message: MailboxMessage, refusal: AuthorityRefusal) => Promise<void>;
  onConnected?: () => void;
  log: ReaderLogger;
}) {
  const controller = new AbortController();
  let cursor = params.cursor;
  const loop = async () => {
    let backoff = BACKOFF_INITIAL_MS;
    let connected = false;
    let pendingAck = params.sink.pendingAck;
    let needsSave = false;
    while (!controller.signal.aborted) {
      try {
        if (pendingAck) {
          const now = Date.now() / 1000;
          const live = pendingAck.incorrectEmail.filter(({ expiresAt }) => expiresAt > now);
          if (needsSave || live.length !== pendingAck.incorrectEmail.length) {
            const next = { cursor: pendingAck.cursor, incorrectEmail: live };
            await params.sink.saveCursor(cursor, live.length ? next : undefined);
            pendingAck = next;
            needsSave = false;
            continue;
          }
        }
        if (pendingAck && pendingAck.cursor !== null) {
          await params.client.ackMail(
            params.clawId,
            pendingAck.cursor,
            pendingAck.incorrectEmail.map(({ id }) => id),
          );
          if (controller.signal.aborted) {
            return;
          }
          await params.sink.saveCursor(pendingAck.cursor);
          cursor = pendingAck.cursor;
          pendingAck = undefined;
          backoff = BACKOFF_INITIAL_MS;
          continue;
        }
        const batch = await params.client.receiveMail(
          params.clawId,
          cursor,
          MAILBOX_MAX_WAIT_SECONDS,
          controller.signal,
        );
        if (controller.signal.aborted) {
          return;
        }
        if (!connected) {
          connected = true;
          params.onConnected?.();
        }
        if (!Array.isArray(batch.messages) || batch.messages.length > MAILBOX_PAGE_SIZE) {
          throw new Error("Invalid mailbox page size");
        }
        const prior = pendingAck?.incorrectEmail;
        const incorrectEmail: MailboxAck["incorrectEmail"] = [];
        for (const message of batch.messages) {
          if (controller.signal.aborted) {
            return;
          }
          if (
            message.payload.kind === "invite_redemption" &&
            prior?.some(
              ({ id, expiresAt }) => id === message.message_id && expiresAt === message.expires_at,
            )
          ) {
            incorrectEmail.push(emailReceipt(message, batch.cursor, params.clawId));
            continue;
          }
          await applyMailboxMessage(
            message,
            params.sink,
            async (result) => {
              if (!result.ok) {
                if (
                  message.payload.kind === "invite_redemption" &&
                  result.code === "incorrect_email"
                ) {
                  incorrectEmail.push(emailReceipt(message, batch.cursor, params.clawId));
                  pendingAck = {
                    cursor: message === batch.messages.at(-1) ? batch.cursor : null,
                    incorrectEmail: [...incorrectEmail],
                  };
                  needsSave = true;
                  await params.sink.saveCursor(cursor, pendingAck);
                  needsSave = false;
                }
                const detail =
                  message.payload.kind === "invite_redemption" && result.code === "invite_used"
                    ? `: ${result.detail}`
                    : "";
                params.log.warn(
                  `openclaw-id: mailbox ${message.payload.kind} refused (${result.code})${detail}`,
                );
                await params
                  .onRefused?.(message, result)
                  .catch((error: unknown) =>
                    params.log.warn(
                      `openclaw-id: mailbox refusal handling failed: ${String(error)}`,
                    ),
                  );
              }
              if (result.ok) {
                await params.onEffects(result.events);
              }
            },
            controller.signal,
          );
        }
        if (batch.messages.length > 0) {
          needsSave = incorrectEmail.length > 0 && pendingAck?.cursor !== batch.cursor;
          pendingAck = { cursor: batch.cursor, incorrectEmail };
        } else {
          cursor = batch.cursor;
          backoff = BACKOFF_INITIAL_MS;
        }
      } catch (error) {
        if (controller.signal.aborted) {
          return;
        }
        connected = false;
        params.log.warn(
          `openclaw-id: mailbox read failed: ${error instanceof Error ? error.message : String(error)}`,
        );
        const now = Date.now();
        const expiries = (pendingAck?.incorrectEmail ?? [])
          .map(({ expiresAt }) => expiresAt * 1000 - now)
          .filter((remaining) => remaining > 0);
        await new Promise<void>((resolve) => {
          setTimeout(resolve, Math.min(backoff, ...expiries)).unref();
        });
        backoff = Math.min(BACKOFF_MAX_MS, backoff * 2);
      }
    }
  };
  void loop();
  return {
    stop(): void {
      controller.abort();
    },
  };
}

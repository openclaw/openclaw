import {
  DISCOVERY_SIGNATURE_MAX_SKEW,
  isRandomId,
  MAILBOX_MAX_WAIT_SECONDS,
  MAILBOX_TTL_SECONDS,
  parseStatement,
  type AuthorityEvent,
  type MailboxMessage,
  type ReceiveMailResponse,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import type { AuthorityAccepted, AuthorityRefusal } from "./authority-result.js";
import type { OpenClawIdAuthority, RedemptionSender } from "./authority.js";
import type { MailboxAck, MailboxReceipt } from "./claw-store.js";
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
  memberBrowserRequest?: OpenClawIdAuthority["memberBrowserRequest"];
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
    memberBrowserRequest: owner.memberBrowserRequest,
    saveCursor: (cursor, pendingAck) =>
      owner.recordDiscovery({ mailbox_cursor: cursor, pending_mailbox_ack: pendingAck }, clawId),
  };
}

export async function applyMailboxMessage(
  message: MailboxMessage,
  sink: Pick<MailboxSink, "submit" | "redeem" | "redeemNode" | "memberBrowserRequest">,
  settle: (result: AuthorityAccepted | AuthorityRefusal) => Promise<void> = async () => {},
  signal?: AbortSignal,
  noticeAck?: MailboxAck,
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
    await record(await sink.memberBrowserRequest(message, noticeAck));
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

function receiptExpiry(message: MailboxMessage) {
  return message.payload.kind === "member_browser_request"
    ? Math.min(message.expires_at, message.payload.expires_at)
    : message.expires_at;
}

function mailboxReceipt(message: MailboxMessage, cursor: string, clawId: string) {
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
  return { id: message.message_id, expiresAt: receiptExpiry(message) };
}

function receiptCount(ack: MailboxAck) {
  return ack.incorrectEmail.length + (ack.processed?.length ?? 0);
}

function mailboxAck(
  cursor: string | null,
  incorrectEmail: MailboxReceipt[],
  processed?: MailboxReceipt[],
): MailboxAck {
  return { cursor, incorrectEmail, ...(processed?.length ? { processed } : {}) };
}

function filterReceipts(ack: MailboxAck, keep: (receipt: MailboxReceipt) => boolean): MailboxAck {
  return mailboxAck(ack.cursor, ack.incorrectEmail.filter(keep), ack.processed?.filter(keep));
}

function matches(message: MailboxMessage, receipt: MailboxReceipt) {
  return receipt.id === message.message_id && receipt.expiresAt === receiptExpiry(message);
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
  const read = async (after: string | null, wait: number) => {
    const batch = await params.client.receiveMail(params.clawId, after, wait, controller.signal);
    if (!Array.isArray(batch.messages) || batch.messages.length > MAILBOX_PAGE_SIZE) {
      throw new Error("Invalid mailbox page size");
    }
    if (
      wait === 0 &&
      batch.messages.length &&
      (typeof batch.cursor !== "string" ||
        !/^[0-9]{1,15}$/.test(batch.cursor) ||
        Number(batch.cursor) <= Number(after))
    ) {
      throw new Error("Invalid mailbox continuation");
    }
    return batch;
  };
  const loop = async () => {
    let backoff = BACKOFF_INITIAL_MS;
    let connected = false;
    let pendingAck = params.sink.pendingAck;
    let needsSave = false;
    let retry = false;
    let complete = false;
    while (!controller.signal.aborted) {
      try {
        if (pendingAck) {
          const now = Date.now() / 1000;
          const next = filterReceipts(pendingAck, ({ expiresAt }) => expiresAt > now);
          if (needsSave || receiptCount(next) !== receiptCount(pendingAck)) {
            await params.sink.saveCursor(cursor, receiptCount(next) ? next : undefined);
            pendingAck = next;
            needsSave = false;
            continue;
          }
        }
        let batch: ReceiveMailResponse | undefined;
        if (retry && pendingAck && pendingAck.cursor !== null) {
          retry = false;
          const next = await read(pendingAck.cursor, 0).catch((error: unknown) => {
            params.log.warn(`openclaw-id: mailbox retry read failed: ${String(error)}`);
          });
          if (controller.signal.aborted) {
            return;
          }
          if (!next?.messages.length) {
            continue;
          }
          batch = next;
        } else if (pendingAck && pendingAck.cursor !== null) {
          retry = true;
          await params.client.ackMail(
            params.clawId,
            pendingAck.cursor,
            pendingAck.incorrectEmail.slice(0, MAILBOX_PAGE_SIZE).map(({ id }) => id),
          );
          retry = false;
          if (controller.signal.aborted) {
            return;
          }
          let remaining: MailboxAck | undefined;
          if (!complete && receiptCount(pendingAck)) {
            const next = await read(pendingAck.cursor, 0);
            if (controller.signal.aborted) {
              return;
            }
            batch = next;
            const live = filterReceipts(pendingAck, (receipt) =>
              next.messages.some((message) => matches(message, receipt)),
            );
            if (receiptCount(live)) {
              remaining = { ...live, cursor: null };
            }
          }
          await params.sink.saveCursor(pendingAck.cursor, remaining);
          cursor = pendingAck.cursor;
          pendingAck = remaining;
          backoff = BACKOFF_INITIAL_MS;
          if (!batch?.messages.length) {
            continue;
          }
        }
        batch ??= await read(cursor, MAILBOX_MAX_WAIT_SECONDS);
        if (controller.signal.aborted) {
          return;
        }
        if (!connected) {
          connected = true;
          params.onConnected?.();
        }
        let page: MailboxAck = pendingAck ?? { cursor: null, incorrectEmail: [] };
        let deferred = page.incorrectEmail.length > MAILBOX_PAGE_SIZE;
        for (const message of batch.messages) {
          if (controller.signal.aborted) {
            return;
          }
          const invite = message.payload.kind === "invite_redemption";
          const request =
            message.payload.kind === "member_browser_request" &&
            message.payload.action === "request" &&
            params.sink.memberBrowserRequest !== undefined;
          if (
            (invite && page.incorrectEmail.some((receipt) => matches(message, receipt))) ||
            (request && page.processed?.some((receipt) => matches(message, receipt)))
          ) {
            continue;
          }
          if ((deferred && !invite && !request) || receiptCount(page) >= 2 * MAILBOX_PAGE_SIZE) {
            deferred = true;
            break;
          }
          const noticeAck =
            request && receiptCount(page)
              ? mailboxAck(page.cursor, page.incorrectEmail, [
                  ...(page.processed ?? []),
                  mailboxReceipt(message, batch.cursor, params.clawId),
                ])
              : undefined;
          await applyMailboxMessage(
            message,
            params.sink,
            async (result) => {
              if (!result.ok) {
                if (
                  message.payload.kind === "invite_redemption" &&
                  result.code === "incorrect_email"
                ) {
                  const incorrectEmail = [
                    ...page.incorrectEmail,
                    mailboxReceipt(message, batch.cursor, params.clawId),
                  ];
                  deferred = incorrectEmail.length > MAILBOX_PAGE_SIZE;
                  complete = !deferred && message === batch.messages.at(-1);
                  page = mailboxAck(
                    complete ? batch.cursor : page.cursor,
                    incorrectEmail,
                    page.processed,
                  );
                  pendingAck = page;
                  needsSave = true;
                  await params.sink.saveCursor(cursor, pendingAck);
                  needsSave = false;
                } else if (deferred) {
                  return;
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
              if (result.ok && noticeAck) {
                complete = false;
                page = noticeAck;
                pendingAck = page;
              }
              if (result.ok && (!deferred || result.events.length > 0)) {
                await params.onEffects(result.events);
              }
            },
            controller.signal,
            noticeAck,
          );
        }
        if (deferred) {
          continue;
        }
        if (batch.messages.length > 0) {
          complete = true;
          needsSave = receiptCount(page) > 0 && page.cursor !== batch.cursor;
          pendingAck = { ...page, cursor: batch.cursor };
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
        const expiries = [...(pendingAck?.incorrectEmail ?? []), ...(pendingAck?.processed ?? [])]
          .map(({ expiresAt }) => expiresAt * 1000 - now)
          .filter((remaining) => remaining > 0);
        await new Promise<void>((resolve) => {
          const finish = () => {
            clearTimeout(timer);
            controller.signal.removeEventListener("abort", finish);
            resolve();
          };
          const timer = setTimeout(finish, Math.min(backoff, ...expiries)).unref();
          controller.signal.addEventListener("abort", finish, { once: true });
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

import {
  DISCOVERY_SIGNATURE_MAX_SKEW,
  GATEWAY_MAILBOX_KINDS,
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
import type { MailboxAck, MailboxReceipt, MailboxReceipts } from "./claw-store.js";
import type { DiscoveryClient } from "./discovery-client.js";

const MAILBOX_PAGE_SIZE = 100;
const MAX_RECEIPTS = 2 * MAILBOX_PAGE_SIZE;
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
  mayNeedEmailReceipt?: (message: MailboxMessage) => boolean;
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
    mayNeedEmailReceipt(message) {
      if (message.payload.kind !== "invite_redemption" || !message.from.email) {
        return false;
      }
      const current = owner.current();
      if (current?.claw_id !== clawId || !current.authority) {
        return true;
      }
      const body = message.payload.redemption?.body;
      const cap = isRandomId(body?.invite_id)
        ? current.authority.invites[body.invite_id]?.cap
        : undefined;
      return (
        cap?.audience.kind === "email" &&
        cap.audience.value !== message.from.email &&
        body.account_id === message.from.account_id &&
        cap.expires_at > Date.now() / 1000
      );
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

function receiptGroups(ack: MailboxAck) {
  return [ack, ...(ack.covered ? [ack.covered] : []), ...(ack.earlier ?? [])];
}

function receiptCount(ack: MailboxAck) {
  return receiptGroups(ack).reduce(
    (count, group) => count + group.incorrectEmail.length + (group.processed?.length ?? 0),
    0,
  );
}

function liveReceipts(group: MailboxReceipts, now: number): MailboxReceipts {
  const live = (entry: MailboxReceipt) => entry.expiresAt > now;
  const processed = group.processed?.filter(live);
  return {
    incorrectEmail: group.incorrectEmail.filter(live),
    ...(processed?.length ? { processed } : {}),
  };
}

function withEarlier(ack: MailboxAck, earlier?: MailboxAck["earlier"]): MailboxAck {
  return earlier?.length ? { ...ack, earlier } : ack;
}

function openPage(ack?: MailboxAck): MailboxAck {
  if (!ack) {
    return { cursor: null, incorrectEmail: [] };
  }
  if (ack.cursor === null || ack.covered) {
    return ack;
  }
  const { cursor, earlier, ...covered } = ack;
  return withEarlier({ cursor, incorrectEmail: [], covered }, earlier);
}

function needsSeparateAck(page: MailboxAck) {
  return (
    page.incorrectEmail.length + (page.covered?.incorrectEmail.length ?? 0) > MAILBOX_PAGE_SIZE
  );
}

function finishPage(page: MailboxAck, cursor: string): MailboxAck {
  const { covered, earlier, cursor: previous, ...current } = page;
  if (!covered || previous === null) {
    return { ...current, cursor };
  }
  if (needsSeparateAck(page)) {
    return { ...current, cursor, earlier: [...(earlier ?? []), { ...covered, cursor: previous }] };
  }
  const processed = [...(covered.processed ?? []), ...(current.processed ?? [])];
  return withEarlier(
    {
      cursor,
      incorrectEmail: [...covered.incorrectEmail, ...current.incorrectEmail],
      ...(processed.length ? { processed } : {}),
    },
    earlier,
  );
}

function matchesReceipt(message: MailboxMessage, receipt: MailboxReceipt) {
  return receipt.id === message.message_id && receipt.expiresAt === receiptExpiry(message);
}

function hasReceipt(page: MailboxAck, kind: keyof MailboxReceipts, message: MailboxMessage) {
  const matches = (receipt: MailboxReceipt) => matchesReceipt(message, receipt);
  return receiptGroups(page).some((group) => group[kind]?.some(matches));
}

function withReceipt(
  page: MailboxAck,
  kind: keyof MailboxReceipts,
  receipt: MailboxReceipt,
): MailboxAck {
  return { ...page, [kind]: [...(page[kind] ?? []), receipt] };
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
  const receiptKind = (message: MailboxMessage): keyof MailboxReceipts | undefined => {
    if (message.payload.kind === "invite_redemption") {
      return "incorrectEmail";
    }
    if (
      message.payload.kind === "member_browser_request" &&
      (message.payload.action === "request" || message.payload.action === "cancel") &&
      params.sink.memberBrowserRequest
    ) {
      return "processed";
    }
    return undefined;
  };
  const loop = async () => {
    let backoff = BACKOFF_INITIAL_MS;
    let connected = false;
    let pendingAck = params.sink.pendingAck;
    let needsSave = false;
    let retry = false;
    pages: while (!controller.signal.aborted) {
      try {
        if (pendingAck) {
          const now = Date.now() / 1000;
          const earlier = pendingAck.earlier
            ?.map((group) => ({ cursor: group.cursor, ...liveReceipts(group, now) }))
            .filter((group) => receiptCount(group) > 0);
          const next = withEarlier(
            {
              cursor: pendingAck.cursor,
              ...liveReceipts(pendingAck, now),
              ...(pendingAck.covered ? { covered: liveReceipts(pendingAck.covered, now) } : {}),
            },
            earlier,
          );
          if (
            !pendingAck.covered &&
            !pendingAck.processed &&
            pendingAck.cursor !== null &&
            pendingAck.incorrectEmail.length > MAILBOX_PAGE_SIZE &&
            receiptCount(next)
          ) {
            const forward = await read(pendingAck.cursor, 0);
            if (controller.signal.aborted) {
              return;
            }
            const unfinished = (receipt: MailboxReceipt) =>
              forward.messages.some((message) => matchesReceipt(message, receipt));
            pendingAck = {
              cursor: pendingAck.cursor,
              incorrectEmail: next.incorrectEmail.filter(unfinished),
              covered: {
                incorrectEmail: next.incorrectEmail.filter((receipt) => !unfinished(receipt)),
              },
            };
            needsSave = true;
            continue;
          }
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
          if (receiptCount(pendingAck) >= MAX_RECEIPTS) {
            continue;
          }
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
          const { earlier, ...latest } = pendingAck;
          const { covered, ...current } = latest;
          const first = earlier?.[0];
          const through = first?.cursor ?? pendingAck.cursor;
          const receipts = first ?? covered ?? current;
          const remaining = first
            ? withEarlier(latest, earlier?.slice(1))
            : covered && receiptCount(current)
              ? { ...current, cursor: null }
              : undefined;
          if (receipts.incorrectEmail.length > MAILBOX_PAGE_SIZE) {
            throw new Error("Invalid mailbox acknowledgment size");
          }
          retry = true;
          await params.client.ackMail(
            params.clawId,
            through,
            receipts.incorrectEmail.map(({ id }) => id),
          );
          retry = false;
          if (controller.signal.aborted) {
            return;
          }
          await params.sink.saveCursor(through, remaining);
          cursor = through;
          pendingAck = remaining;
          backoff = BACKOFF_INITIAL_MS;
          continue;
        }
        batch ??= await read(cursor, MAILBOX_MAX_WAIT_SECONDS);
        if (controller.signal.aborted) {
          return;
        }
        if (!connected) {
          connected = true;
          params.onConnected?.();
        }
        let page = openPage(pendingAck);
        const reservations =
          receiptCount(page) + batch.messages.length > MAX_RECEIPTS
            ? new Set(
                batch.messages.filter((message) => {
                  const kind = receiptKind(message);
                  return (
                    kind &&
                    !hasReceipt(page, kind, message) &&
                    (kind === "processed" || (params.sink.mayNeedEmailReceipt?.(message) ?? true))
                  );
                }),
              )
            : undefined;
        for (const message of batch.messages) {
          if (controller.signal.aborted) {
            return;
          }
          const kind = receiptKind(message);
          if (kind && hasReceipt(page, kind, message)) {
            continue;
          }
          if (reservations) {
            const slotsNeeded = kind ? Number(reservations.delete(message)) : reservations.size;
            if (receiptCount(page) + slotsNeeded > MAX_RECEIPTS) {
              continue pages;
            }
          }
          if (
            needsSeparateAck(page) &&
            !GATEWAY_MAILBOX_KINDS.some((supported) => supported === message.payload.kind)
          ) {
            continue pages;
          }
          const noticeAck =
            kind === "processed"
              ? withReceipt(page, kind, mailboxReceipt(message, batch.cursor, params.clawId))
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
                  if (receiptCount(page) >= MAX_RECEIPTS) {
                    throw new Error("Mailbox refusal exceeds receipt capacity");
                  }
                  const receipt = mailboxReceipt(message, batch.cursor, params.clawId);
                  page = withReceipt(page, "incorrectEmail", receipt);
                  pendingAck =
                    message === batch.messages.at(-1) ? finishPage(page, batch.cursor) : page;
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
                if (noticeAck) {
                  page = noticeAck;
                  pendingAck = page;
                }
                await params.onEffects(result.events);
              }
            },
            controller.signal,
            noticeAck,
          );
        }
        if (controller.signal.aborted) {
          return;
        }
        if (batch.messages.length > 0) {
          needsSave = receiptCount(page) > 0 && pendingAck?.cursor !== batch.cursor;
          pendingAck = finishPage(page, batch.cursor);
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
        const expiries = (pendingAck ? receiptGroups(pendingAck) : [])
          .flatMap((group) => group.incorrectEmail.concat(group.processed ?? []))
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

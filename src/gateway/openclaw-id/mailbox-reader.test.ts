import { afterEach, describe, expect, it, vi } from "vitest";
import {
  fingerprint,
  formatEd25519PublicKey,
  formatIrohEndpointKey,
  generateEd25519Signer,
  MAILBOX_TTL_SECONDS,
  OWNER_CAPABILITIES,
  randomBytes,
  ROOT_EPOCH,
  signStatement,
  verifyDiscoveryRequest,
  type MailboxMessage,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import { createOpenClawIdAuthority } from "./authority.js";
import { createDiscoveryClient } from "./discovery-client.js";
import {
  applyMailboxMessage,
  createMailboxSink,
  startMailboxReader,
  type MailboxSink,
} from "./mailbox-reader.js";
import {
  linkedClaw,
  memoryStore,
  ownerInvite,
  redemptionMail,
} from "./openclaw-id.test-support.js";

const rootMail: MailboxMessage = {
  message_id: "m1",
  claw_id: "c1",
  to: "gateway",
  from: {
    account_id: "a",
    email: null,
    display_name: null,
    device_fp: "fp:dev",
    reported_by: "openclaw-id",
  },
  location_hint: null,
  payload: { kind: "root_statement", statements: [{} as never] },
  received_at: 0,
  expires_at: 0,
};

describe("mailbox reader callbacks", () => {
  let reader: { stop(): void } | undefined;
  afterEach(() => {
    reader?.stop();
    vi.useRealTimers();
  });

  async function mailboxFixture() {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const claw = await linkedClaw();
    const sink = createMailboxSink(claw.authority, claw.clawId);
    const register = async (expiresIn?: number, accountId = "invited") => {
      const invite = await ownerInvite(claw, { email: `${accountId}@example.test`, expiresIn });
      await claw.authority.registerInvite({ cap: invite.cap, proofKey: invite.proofKey }, "tunnel");
      return invite;
    };
    const mail = async (
      invite: Awaited<ReturnType<typeof ownerInvite>>,
      accountId: string,
    ): Promise<MailboxMessage> => {
      const { message, signer } = await redemptionMail({
        ...invite,
        clawId: claw.clawId,
        accountId,
        email: `${accountId}@example.test`,
      });
      return {
        ...message,
        message_id: crypto.randomUUID().replaceAll("-", ""),
        from: {
          ...message.from,
          device_fp: await fingerprint(formatEd25519PublicKey(signer.publicKey)),
        },
      };
    };
    let owner = claw.authority;
    const state = () => owner.current()!;
    const pages = new Map<string | null, { cursor: string; messages: MailboxMessage[] }>();
    const page = (after: string | null, cursor: string, ...messages: MailboxMessage[]) =>
      pages.set(after, { cursor, messages });
    const reads: (string | null)[] = [];
    const selectionTime = vi.fn(() => Date.now());
    const acks: Request[] = [];
    const accepted: Request[] = [];
    const saved = Promise.withResolvers<void>();
    let failed = Promise.withResolvers<string>();
    let online = false;
    const signer = await generateEd25519Signer();
    const client = createDiscoveryClient({
      baseUrl: "https://discovery.example.test",
      signer,
      fetchImpl: async (input, init) => {
        const request = new Request(input, init);
        const url = new URL(request.url);
        if (request.method === "POST") {
          acks.push(request);
          if (online) {
            accepted.push(request);
          }
          return new Response(null, { status: online ? 204 : 503 });
        }
        const after = url.searchParams.get("after");
        reads.push(after);
        const batch = pages.get(after);
        if (batch) {
          const now = selectionTime() / 1000;
          return Response.json({
            ...batch,
            messages: batch.messages.filter((m) => m.expires_at > now),
          });
        }
        if (!online && pages.size) {
          return Response.json({ messages: [], cursor: after });
        }
        if (online && url.searchParams.get("wait") !== "0") {
          saved.resolve();
        }
        return new Response(null, { status: online ? 502 : 503 });
      },
    });
    const expectAck = async (cursor: string, ids: string[], request = acks.at(-1)!) => {
      const url = new URL(request.url);
      expect(url.pathname).toBe(`/v1/claws/${claw.clawId}/mailbox/ack`);
      expect(url.searchParams.getAll("incorrect_email")).toEqual(ids);
      const body = new Uint8Array(await request.clone().arrayBuffer());
      expect(JSON.parse(new TextDecoder().decode(body))).toEqual({ cursor });
      expect(
        await verifyDiscoveryRequest(
          { method: "POST", path: url.pathname + url.search, body },
          request.headers.get("openclaw-signature"),
          Math.floor(Date.now() / 1000),
        ),
      ).toEqual({ ok: true, keyid: formatEd25519PublicKey(signer.publicKey) });
    };
    const onEffects = vi.fn<Parameters<typeof startMailboxReader>[0]["onEffects"]>(async () => {});
    const onRefused = vi.fn<NonNullable<Parameters<typeof startMailboxReader>[0]["onRefused"]>>(
      async () => {},
    );
    const run = () => {
      reader = startMailboxReader({
        clawId: claw.clawId,
        cursor: state().discovery.mailbox_cursor,
        sink: createMailboxSink(owner, claw.clawId),
        client,
        onEffects,
        onRefused,
        log: {
          info: vi.fn(),
          warn: (line) => {
            if (line.includes("mailbox read failed")) {
              failed.resolve(line);
            }
          },
        },
      });
    };
    const restore = async () => {
      reader?.stop();
      reader = undefined;
      owner = createOpenClawIdAuthority(claw.store);
      return (await owner.load())!;
    };
    const outage = async (ms = 0) => {
      if (ms) {
        await vi.advanceTimersByTimeAsync(ms);
      } else {
        run();
      }
      expect(await failed.promise).toContain("503");
      failed = Promise.withResolvers<string>();
    };
    const settle = async (cursor: string, ids: string[]) => {
      const before = structuredClone(state().authority?.invites);
      const effectCount = onEffects.mock.calls.length;
      online = true;
      if (reader) {
        await vi.advanceTimersByTimeAsync(10_000);
      } else {
        run();
      }
      await saved.promise;
      await expectAck(cursor, ids);
      expect(state().authority?.invites).toEqual(before);
      expect(onEffects).toHaveBeenCalledTimes(effectCount);
      expect(state().discovery.mailbox_cursor).toBe(cursor);
      expect(state().discovery).not.toHaveProperty("pending_mailbox_ack");
    };
    return {
      claw,
      sink,
      register,
      mail,
      state,
      page,
      reads,
      selectionTime,
      acks,
      accepted,
      expectAck,
      onEffects,
      onRefused,
      run,
      restore,
      outage,
      settle,
    };
  }

  it("retries a wrong-email ACK after invite expiry and restart", async () => {
    const f = await mailboxFixture();
    const before = f.state().discovery;
    const invite = await f.register();
    expect(await applyMailboxMessage(await f.mail(invite, "invited"), f.sink)).toMatchObject([
      { status: "pending" },
    ]);
    const reservation = structuredClone(f.state().authority?.invites[invite.inviteId]);
    const older = await f.mail(invite, "other");
    older.expires_at = older.received_at + MAILBOX_TTL_SECONDS;
    const message = {
      ...older,
      message_id: crypto.randomUUID().replaceAll("-", ""),
      received_at: older.received_at + 60,
      expires_at: older.expires_at + 60,
    };
    f.page(null, "2", older, message);
    vi.setSystemTime((invite.cap.body.expires_at - 2) * 1000);
    await f.outage();
    await f.expectAck("2", [older.message_id, message.message_id]);
    await f.outage(10_000);
    expect(Date.now() / 1000).toBeGreaterThanOrEqual(invite.cap.body.expires_at);
    expect(Date.now() / 1000).toBeLessThan(message.expires_at);
    await f.expectAck("2", [message.message_id]);
    expect((await f.restore()).discovery).toEqual({
      ...before,
      pending_mailbox_ack: {
        cursor: "2",
        incorrectEmail: [{ id: message.message_id, expiresAt: message.expires_at }],
      },
    });
    await f.settle("2", [message.message_id]);
    await vi.advanceTimersByTimeAsync(5000);
    expect(f.accepted).toHaveLength(1);
    expect(f.reads.filter((after) => after === null)).toHaveLength(1);
    expect((await f.claw.store.read())?.discovery).toEqual({ ...before, mailbox_cursor: "2" });
    expect(f.state().authority?.invites[invite.inviteId]).toEqual(reservation);
  });

  const ids = (count: number, start = 0) =>
    Array.from({ length: count }, (_, i) => (i + start).toString(16).padStart(32, "0"));
  type Fixture = Awaited<ReturnType<typeof mailboxFixture>>;

  async function seed(f: Fixture, saved: string[], second?: string[]) {
    const expiresAt = Math.floor(Date.now() / 1000) + 86400;
    const receipt = (id: string) => ({ id, expiresAt });
    const first = { cursor: "1", incorrectEmail: saved.map(receipt) };
    await f.sink.saveCursor(
      null,
      second ? { cursor: "2", incorrectEmail: second.map(receipt), earlier: [first] } : first,
    );
  }

  async function deliver(f: Fixture, id: string, effects = 1, late = false) {
    await f.outage();
    await f.outage(5_000);
    if (late) {
      expect(f.state().authority?.invites[id]?.pending).toBeNull();
      await f.outage(10_000);
    }
    expect(f.state().authority?.invites[id]?.pending?.account_id).toBe("invited");
    expect(f.state().discovery.mailbox_cursor).toBeNull();
    expect(f.onEffects).toHaveBeenCalledTimes(effects);
    expect(f.onEffects).toHaveBeenCalledWith([
      { type: "notify_owners", event: "redemption_pending", ref: id },
    ]);
  }

  const refusal = (message: MailboxMessage, code = "incorrect_email") => [
    message,
    expect.objectContaining({ code }),
  ];

  it.each([
    ["wrong email", 0, "incorrect_email"],
    ["missing email", 0, "audience_mismatch"],
    ["unknown", 100, "invite_unknown"],
    ["restart near capacity", 98, null],
    ["last receipt", 99, "incorrect_email"],
    ["overflow", 100, "incorrect_email"],
  ] as const)(
    "delivers the intended redemption during an ACK outage: %s",
    async (_, count, code) => {
      const f = await mailboxFixture();
      const invite = await f.register(10);
      const unknown = code === "invite_unknown";
      const other = await f.mail(
        unknown ? await ownerInvite(f.claw, { email: "other@example.test" }) : invite,
        "other",
      );
      if (code === "audience_mismatch") {
        other.from.email = null;
      }
      const prefix = ids(count);
      const suffix = other.from.email && !unknown ? [other.message_id] : [];
      const combined = prefix.concat(suffix);
      const later = [await f.mail(invite, "invited")];
      if (count === 98) {
        later.push(await f.mail(await f.register(10, "second"), "second"));
      }
      if (count) {
        await seed(f, code ? prefix : combined);
      } else {
        f.page(null, "1", other);
      }
      f.page("1", "2", ...(count ? [other, ...later] : later));
      await deliver(f, invite.inviteId, later.length);
      const split = combined.length > 100;
      await f.expectAck(split ? "1" : "2", split ? prefix : combined);
      if (!combined.length) {
        expect(f.sink.pendingAck).toBeUndefined();
      }
      if (split) {
        await f.restore();
      }
      await f.settle("2", split ? suffix : combined);
      expect(f.onRefused.mock.calls).toEqual(code ? [refusal(other, code)] : []);
    },
  );

  it.each(["invitation", "browser request"])(
    "rechecks a blocked %s after expiry with all receipts still live",
    async (kind) => {
      const f = await memberFixture();
      const second = ids(99, 100);
      await seed(f, ids(100), second);
      const wrong = await f.mail(await f.register(60, "first"), "other");
      const blocked =
        kind === "invitation"
          ? await f.mail(await f.register(10, "second"), "other")
          : f.browserRequest(wrong, "request", 10);
      const invite = await f.register(20);
      f.page("2", "3", wrong, blocked, await f.mail(invite, "invited"));
      await deliver(f, invite.inviteId, 1, true);
      expect(f.onRefused.mock.calls).toEqual([refusal(wrong), refusal(blocked, "expired")]);
      await f.restore();
      await f.settle("3", [...second, wrong.message_id]);
      await f.expectAck("1", ids(100), f.accepted[0]);
    },
  );

  it.each(["before", "after"])(
    "resumes a page selected %s its prefix expires in flight",
    async (when) => {
      const f = await mailboxFixture();
      const second = ids(100, 100);
      await seed(f, ids(100), second);
      const unknown = await ownerInvite(f.claw, { email: "unknown@example.test" });
      const first = await f.mail(unknown, "first");
      const secondMail = await f.mail(unknown, "second");
      first.expires_at = first.received_at + 16;
      secondMail.expires_at = secondMail.received_at + 18;
      const blocked = await f.mail(await f.register(10, "blocked"), "other");
      const invite = await f.register(20);
      f.page("2", "3", first, secondMail, blocked, await f.mail(invite, "invited"));
      await f.outage();
      await f.outage(5_000);
      const select = () => {
        const start = Date.now();
        vi.setSystemTime(start + 2_000);
        return when === "before" ? start : Date.now();
      };
      f.selectionTime.mockImplementationOnce(select).mockImplementationOnce(select);
      await f.outage(10_000);
      expect(f.state().authority?.invites[invite.inviteId]?.pending?.account_id).toBe("invited");
      expect(f.onRefused.mock.calls).toEqual([
        refusal(first, "invite_unknown"),
        refusal(secondMail, "invite_unknown"),
        refusal(blocked, "expired"),
      ]);
      await f.restore();
      await f.settle("3", second);
    },
  );

  async function memberFixture() {
    const f = await mailboxFixture();
    const member = {
      op: "add" as const,
      account_id: "member",
      role: "viewer",
      peer_keys: [formatIrohEndpointKey(randomBytes(32))],
      invite_id: null,
    };
    const change = async (target: Parameters<typeof f.claw.sign>[0]) =>
      expect(await f.claw.authority.submit(await f.claw.sign(target), "tunnel")).toMatchObject({
        ok: true,
      });
    await change(member);
    const remove = () => change({ op: "remove", account_id: member.account_id });
    const rejoin = async () => {
      await remove();
      await change(member);
      await f.restore();
    };
    const browserRequest = (other: MailboxMessage, action: "request" | "cancel", ttl = 60) =>
      ({
        ...other,
        message_id: "f".repeat(32),
        from: { ...other.from, account_id: "member" },
        payload: {
          kind: "member_browser_request",
          action,
          request_id: "d".repeat(32),
          member_account_id: "member",
          label: "New browser",
          expires_at: other.received_at + ttl,
        },
      }) satisfies MailboxMessage;
    return { ...f, remove, rejoin, browserRequest };
  }

  it("refuses a removed member's queued browser request with no receipt space", async () => {
    const f = await memberFixture();
    const invite = await f.register(10);
    const intended = await f.mail(invite, "invited");
    const request = f.browserRequest(intended, "request");
    const second = ids(100, 100);
    await seed(f, ids(100), second);
    f.page("2", "3", request, intended);
    await f.remove();
    await deliver(f, invite.inviteId);
    expect(f.onRefused.mock.calls).toEqual([refusal(request, "not_member")]);
    await f.restore();
    await f.settle("3", second);
    await f.expectAck("1", ids(100), f.accepted[0]);
  });

  it.each(["first browser request", "member rejoined", "browser cancellation"])(
    "retains browser delivery across %s",
    async (scenario) => {
      const f = await memberFixture();
      const first = scenario === "first browser request";
      const cancel = scenario === "browser cancellation";
      const invite = await f.register(10);
      const other = await f.mail(invite, "other");
      const request = f.browserRequest(other, cancel ? "cancel" : "request");
      if (cancel) {
        expect(
          await f.claw.authority.memberBrowserRequest({
            ...request,
            message_id: "e".repeat(32),
            payload: { ...request.payload, action: "request" },
          }),
        ).toMatchObject({ ok: true });
        request.from.account_id = "owner";
      }
      const checkpoints: unknown[] = [];
      const off = f.claw.authority.onPeopleChanged(() => {
        const state = f.state();
        if (!state.authority?.invites[invite.inviteId]?.pending) {
          checkpoints.push([
            Boolean(state.member_browser_requests?.member?.notice),
            state.discovery.pending_mailbox_ack?.processed,
          ]);
        }
      });
      const intended = await f.mail(invite, "invited");
      if (first) {
        f.page(null, "1", request);
        f.page("1", "2", intended);
        const committed = Promise.withResolvers<void>();
        f.onEffects.mockImplementationOnce(async () => {
          reader?.stop();
          committed.resolve();
        });
        f.run();
        await committed.promise;
        off();
        expect(f.acks).toHaveLength(0);
        await f.rejoin();
      } else {
        await seed(f, ids(100));
        request.received_at += 5;
        f.page("1", "2", other, request, intended);
      }
      await deliver(f, invite.inviteId, 2);
      if (first) {
        expect(f.reads.slice(0, 2)).toEqual([null, null]);
        expect(f.state().member_browser_requests?.member?.notice).toBeUndefined();
      }
      expect(f.onEffects).toHaveBeenNthCalledWith(1, []);
      expect(checkpoints).toEqual([
        [!cancel, [{ id: request.message_id, expiresAt: request.payload.expires_at }]],
      ]);
      if (first) {
        await f.expectAck("2", []);
        await f.restore();
      } else {
        await f.expectAck("1", ids(100));
        if (!cancel) {
          await f.rejoin();
        }
      }
      await f.settle("2", first ? [] : [other.message_id]);
      expect(f.state().member_browser_requests?.member?.notice).toBe(cancel ? null : undefined);
      expect(f.onRefused.mock.calls).toEqual(first ? [] : [refusal(other)]);
    },
  );

  it.each(["same page", "later arrival", "one slot", "two refusals", "full", "full mixed"])(
    "settles a signed removal before the invitation: %s",
    async (scenario) => {
      const f = await memberFixture();
      const late = scenario === "later arrival";
      const mixed = scenario === "full mixed";
      const full = scenario === "full" || mixed;
      const partial = scenario === "two refusals";
      const second = full
        ? ids(100, 100)
        : partial || scenario === "one slot"
          ? ids(99, 100)
          : undefined;
      const invite = await f.register(late ? 20 : 10);
      const intended = await f.mail(invite, "invited");
      const other = await f.mail(second ? await f.register(60, "unrelated") : invite, "other");
      const root = {
        ...rootMail,
        message_id: "c".repeat(32),
        claw_id: f.claw.clawId,
        received_at: other.received_at,
        expires_at: mixed ? other.received_at + 8 : other.expires_at,
        payload: {
          kind: "root_statement",
          statements: [await f.claw.sign({ op: "remove", account_id: "member" }, f.claw.root)],
        },
      } satisfies MailboxMessage;
      await seed(f, ids(100), second);
      const tail: MailboxMessage[] = [];
      if (mixed) {
        tail.push(other);
      } else if (partial) {
        tail.push(other, await f.mail(await f.register(60, "third"), "another"));
      } else if (scenario === "one slot") {
        tail.push(
          await f.mail(await ownerInvite(f.claw, { email: "unknown@example.test" }), "other"),
          other,
        );
      }
      if (second) {
        f.page("2", "3", root, intended, ...tail);
      } else if (late) {
        f.page("1", "2", other, root);
        f.page("2", "3", intended);
      } else {
        f.page("1", "2", other, root, intended);
      }
      await deliver(f, invite.inviteId, 2, late);
      expect(f.state().authority?.members.member).toBeUndefined();
      expect(f.onEffects.mock.calls[0]?.[0]).toContainEqual({
        type: "cancel_runs",
        account_id: "member",
      });
      await f.expectAck("1", ids(100));
      if (partial) {
        expect(f.onRefused.mock.calls).toEqual([refusal(other)]);
      }
      if (mixed) {
        expect(f.onRefused).not.toHaveBeenCalled();
        vi.setSystemTime(Date.now() + 10_000);
      }
      await f.restore();
      const wrong = partial || mixed ? tail : full ? [] : [other];
      const results = wrong.map((m) => refusal(m));
      if (scenario === "one slot") {
        results.unshift(refusal(tail[0]!, "invite_unknown"));
      }
      await f.settle(second || late ? "3" : "2", [
        ...(partial || mixed ? [] : (second ?? [])),
        ...wrong.map((m) => m.message_id),
      ]);
      if (partial || mixed) {
        await f.expectAck("2", second!, f.accepted[1]);
      }
      expect(f.onRefused.mock.calls).toEqual(results);
    },
  );

  it.each(["refusal", "effect", "extended effect"])(
    "retries after a stop in the %s callback",
    async (stopAt) => {
      const f = await mailboxFixture();
      const finalRefusal = stopAt === "refusal";
      const extended = stopAt === "extended effect";
      const prior = { id: "a".repeat(32), expiresAt: Math.floor(Date.now() / 1000) + 300 };
      if (extended) {
        await f.sink.saveCursor(null, { cursor: "1", incorrectEmail: [prior] });
      }
      const wrong = await f.mail(await f.register(extended ? 7 : 2), "other");
      const messages = [wrong];
      if (!finalRefusal) {
        messages.push(await f.mail(await f.register(60), "invited"));
      }
      const cursor = extended ? "3" : "2";
      f.page(extended ? "1" : null, cursor, ...messages);
      const failed = Promise.withResolvers<void>();
      f.onEffects.mockImplementationOnce(async () => {
        failed.resolve();
        throw new Error("effect failed");
      });
      if (finalRefusal) {
        f.onRefused.mockImplementationOnce(async () => {
          reader?.stop();
          failed.resolve();
        });
      }
      if (extended) {
        await f.outage();
        await vi.advanceTimersByTimeAsync(5000);
      } else {
        f.run();
      }
      await failed.promise;
      reader?.stop();
      vi.setSystemTime(Date.now() + 3000);
      const { message_id: id, expires_at: expiresAt } = wrong;
      expect((await f.restore()).discovery.pending_mailbox_ack).toEqual({
        cursor: finalRefusal ? "2" : extended ? "1" : null,
        ...(extended ? { covered: { incorrectEmail: [prior] } } : {}),
        incorrectEmail: [{ id, expiresAt }],
      });
      await f.settle(cursor, [id]);
      if (extended) {
        await f.expectAck("1", [prior.id], f.accepted[0]);
      }
      expect(f.onRefused.mock.calls.map(([, result]) => result.code)).toEqual(
        finalRefusal ? ["incorrect_email"] : ["incorrect_email", "invite_used"],
      );
    },
  );

  it("clears the last expired refusal during an outage without advancing the cursor", async () => {
    const f = await mailboxFixture();
    const expiresAt = Math.floor(Date.now() / 1000) + 2;
    await f.sink.saveCursor("1", {
      cursor: "2",
      incorrectEmail: [{ id: "a".repeat(32), expiresAt }],
    });
    await f.outage();
    await vi.advanceTimersByTimeAsync(2000);
    const discovery = (await f.claw.store.read())!.discovery;
    expect(discovery.mailbox_cursor).toBe("1");
    expect(discovery).not.toHaveProperty("pending_mailbox_ack");
  });

  it("reports the first read and each recovery as connected, and refusals with their message", async () => {
    vi.useFakeTimers();
    const replies: Array<() => Promise<unknown>> = [
      async () => ({ messages: [], cursor: "1" }),
      async () => {
        throw new TypeError("fetch failed");
      },
      async () => ({ messages: [rootMail], cursor: "2" }),
      async () => ({ messages: [], cursor: "2" }),
    ];
    const client = {
      receiveMail: vi.fn(async () =>
        replies.length > 0 ? await replies.shift()!() : await new Promise(() => {}),
      ),
      ackMail: vi.fn(async () => {}).mockRejectedValueOnce(new Error("ACK failed")),
    };
    const onConnected = vi.fn();
    const onRefused = vi.fn(async () => {});
    reader = startMailboxReader({
      clawId: "c1",
      client: client as never,
      cursor: null,
      sink: {
        submit: async () => ({ ok: false, code: "seq_conflict", detail: "expected seq 3" }),
        redeem: vi.fn(),
        redeemNode: vi.fn(),
        saveCursor: async () => {},
      },
      onEffects: async () => {},
      onRefused,
      onConnected,
      log: { info: vi.fn(), warn: vi.fn() },
    });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(onConnected).toHaveBeenCalledTimes(3);
    expect(client.ackMail).toHaveBeenCalledTimes(2);
    expect(onRefused).toHaveBeenCalledExactlyOnceWith(rootMail, {
      ok: false,
      code: "seq_conflict",
      detail: "expected seq 3",
    });
    expect(client.ackMail).toHaveBeenCalledWith("c1", "2", []);
  });

  it("quietly accepts an approved browser replay after reload and diagnoses new keys", async () => {
    const store = memoryStore();
    const write = vi.fn(store.write);
    const claw = await linkedClaw({ ...store, write });
    const invite = await ownerInvite(claw, { email: "bob@example.test" });
    expect(
      await claw.authority.registerInvite({ cap: invite.cap, proofKey: invite.proofKey }, "tunnel"),
    ).toMatchObject({ ok: true });
    const params = {
      clawId: claw.clawId,
      inviteId: invite.inviteId,
      proofKey: invite.proofKey,
      accountId: "acct-bob",
      email: "bob@example.test",
    };
    const mail = await redemptionMail(params);
    const sink: Pick<MailboxSink, "submit" | "redeem" | "redeemNode"> = {
      submit: (statement) => claw.authority.submit(statement, "mailbox"),
      redeem: (redemption, sender) => claw.authority.redeem(redemption, sender),
      redeemNode: (redemption) => claw.authority.redeemNode(redemption),
    };
    expect(await applyMailboxMessage(mail.message, sink)).toMatchObject([
      { ok: true, status: "pending" },
    ]);
    expect(
      await claw.authority.submit(
        await claw.sign({
          op: "add",
          account_id: params.accountId,
          role: "operator",
          peer_keys: [mail.peerKey],
          invite_id: invite.inviteId,
        }),
        "tunnel",
      ),
    ).toMatchObject({ ok: true });
    const authority = createOpenClawIdAuthority({ ...store, write });
    await authority.load();
    const before = authority.current();
    write.mockClear();
    const changed = await redemptionMail(params);
    const log = { info: vi.fn(), warn: vi.fn<(message: string) => void>() };
    const onRefused = vi.fn(async () => {});
    const onEffects = vi.fn(async () => {});
    const settled = Promise.withResolvers<void>();
    const ackMail = vi.fn(async () => {});
    reader = startMailboxReader({
      clawId: claw.clawId,
      cursor: null,
      client: {
        receiveMail: vi
          .fn()
          .mockResolvedValueOnce({ messages: [mail.message, changed.message], cursor: "replayed" })
          .mockImplementation(() => new Promise(() => {})),
        ackMail,
      } as never,
      sink: {
        ...sink,
        redeem: (redemption, sender) => authority.redeem(redemption, sender),
        saveCursor: async () => {
          settled.resolve();
        },
      },
      onEffects,
      onRefused,
      log,
    });
    await settled.promise;
    expect(onEffects).toHaveBeenCalledExactlyOnceWith([]);
    expect(onRefused).toHaveBeenCalledExactlyOnceWith(
      changed.message,
      expect.objectContaining({ ok: false, code: "invite_used" }),
    );
    expect(write).not.toHaveBeenCalled();
    expect(authority.current()).toBe(before);
    expect(ackMail).toHaveBeenCalledExactlyOnceWith(claw.clawId, "replayed", []);
    expect(log.warn).toHaveBeenCalledTimes(1);
    const warning = log.warn.mock.calls[0]?.[0];
    expect(warning).toContain(`invite_id=${invite.inviteId}`);
    expect(warning).toContain("already_member=true");
    expect(warning).toContain("keys_match=false");
    expect(warning).not.toContain(mail.message.payload.redemption.body.proof);
    expect(warning).not.toContain(params.email);
  });

  it.each(["node_redemption", "enrollment"] as const)(
    "settles %s before acknowledging and saving its cursor",
    async (kind) => {
      const node = await generateEd25519Signer();
      const message: MailboxMessage = {
        ...rootMail,
        from: {
          ...rootMail.from,
          account_id: null,
          email: null,
          display_name: null,
          device_fp: await fingerprint(formatEd25519PublicKey(node.publicKey)),
        },
        payload: {
          kind: "node_redemption",
          redemption: await signStatement(
            "NodeRedemption",
            {
              claw_id: "a".repeat(32),
              invite_id: "b".repeat(32),
              peer_key: formatIrohEndpointKey(node.publicKey),
              requested_at: 0,
              proof: "0".repeat(64),
              description: { display_name: "node", platform: "linux", commands: [], caps: [] },
            },
            node,
          ),
        },
      };
      if (kind === "enrollment") {
        message.payload = { kind, request_id: "request", step: "start", data: {} };
      }
      const order: string[] = [];
      const redeemNode = vi.fn(async () => ({
        ok: true as const,
        status: "pending" as const,
        events: [],
      }));
      const { promise, resolve } = Promise.withResolvers<void>();
      const submit = vi.fn();
      const redeem = vi.fn();
      const onRefused = vi.fn(async () => {
        order.push("refused");
      });
      reader = startMailboxReader({
        clawId: "c1",
        cursor: null,
        client: {
          receiveMail: vi
            .fn()
            .mockResolvedValueOnce({ messages: [message], cursor: "2" })
            .mockImplementation(() => new Promise(() => {})),
          ackMail: async () => {
            order.push("ack");
          },
        } as never,
        sink: {
          submit,
          redeem,
          redeemNode,
          saveCursor: async () => {
            order.push("cursor");
            resolve();
          },
        },
        onEffects: async () => {
          order.push("pending");
        },
        onRefused,
        log: { info: vi.fn(), warn: vi.fn() },
      });
      await promise;
      if (message.payload.kind === "node_redemption") {
        expect(redeemNode).toHaveBeenCalledExactlyOnceWith(message.payload.redemption);
        expect(onRefused).not.toHaveBeenCalled();
        expect(order).toEqual(["pending", "ack", "cursor"]);
      } else {
        expect(redeemNode).not.toHaveBeenCalled();
        expect(onRefused).toHaveBeenCalledExactlyOnceWith(message, {
          ok: false,
          code: "unsupported",
          detail: "mailbox kind enrollment is not for the Gateway",
        });
        expect(order).toEqual(["refused", "ack", "cursor"]);
      }
      expect(submit).not.toHaveBeenCalled();
      expect(redeem).not.toHaveBeenCalled();
    },
  );

  it("applies nothing from a batch that arrives after stop", async () => {
    let release: (batch: unknown) => void = () => {};
    const client = {
      receiveMail: vi.fn(
        () =>
          new Promise((resolve) => {
            release = resolve;
          }),
      ),
      ackMail: vi.fn(async () => {}),
    };
    const submit = vi.fn(async () => ({ ok: false as const, code: "unused", detail: "unused" }));
    reader = startMailboxReader({
      clawId: "c1",
      client: client as never,
      cursor: null,
      sink: { submit, redeem: vi.fn(), redeemNode: vi.fn(), saveCursor: vi.fn(async () => {}) },
      onEffects: vi.fn(async () => {}),
      log: { info: vi.fn(), warn: vi.fn() },
    });
    await vi.waitFor(() => expect(client.receiveMail).toHaveBeenCalled());
    reader.stop();
    release({ messages: [rootMail], cursor: "2" });
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
    expect(submit).not.toHaveBeenCalled();
    expect(client.ackMail).not.toHaveBeenCalled();
  });

  it("settles a committed statement's effects before a later statement fails", async () => {
    const message = {
      ...rootMail,
      payload: { kind: "root_statement" as const, statements: [{} as never, {} as never] },
    };
    const removal = [{ type: "disconnect" as const, peer_keys: ["iroh:bob"] }];
    const submit = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, status: "accepted", events: removal })
      .mockRejectedValueOnce(new Error("disk full"));
    const settled: unknown[] = [];
    await expect(
      applyMailboxMessage(
        message,
        { submit, redeem: vi.fn(), redeemNode: vi.fn() },
        async (result) => {
          settled.push(result);
        },
      ),
    ).rejects.toThrow("disk full");
    expect(settled).toEqual([{ ok: true, status: "accepted", events: removal }]);
  });

  it("submits no further statement of a message once the reader is stopped", async () => {
    const message = {
      ...rootMail,
      payload: { kind: "root_statement" as const, statements: [{} as never, {} as never] },
    };
    const stop = new AbortController();
    const submit = vi.fn(async () => ({
      ok: true as const,
      status: "applied" as const,
      events: [],
    }));
    await applyMailboxMessage(
      message,
      { submit, redeem: vi.fn(), redeemNode: vi.fn() },
      async () => {
        stop.abort();
      },
      stop.signal,
    );
    expect(submit).toHaveBeenCalledTimes(1);
  });
});

it("settles accountless member redemptions as refused without blocking the next valid message", async () => {
  const { message } = await redemptionMail({
    clawId: "a".repeat(32),
    inviteId: "b".repeat(32),
    proofKey: new Uint8Array(32),
    accountId: "acct-bob",
    email: "bob@example.test",
  });
  const accountless: MailboxMessage = {
    ...message,
    from: {
      ...message.from,
      account_id: null,
      email: null,
      display_name: null,
      device_fp: "fp:node",
    },
  };
  const refused = {
    ok: false,
    code: "audience_mismatch",
    detail: "redeeming account is not the invite audience",
  };
  const accepted = { ok: true as const, status: "pending" as const, events: [] };
  const redeem = vi.fn(async () => accepted);
  const submit = vi.fn();
  const settle = vi.fn(async () => {});
  expect(
    await applyMailboxMessage(accountless, { redeem, submit, redeemNode: vi.fn() }, settle),
  ).toEqual([refused]);
  expect(settle).toHaveBeenCalledWith(refused);
  expect(redeem).not.toHaveBeenCalled();
  expect(submit).not.toHaveBeenCalled();
  expect(
    await applyMailboxMessage(message, { redeem, submit, redeemNode: vi.fn() }, settle),
  ).toEqual([accepted]);
  expect(redeem).toHaveBeenCalledExactlyOnceWith(message.payload.redemption, {
    account_id: "acct-bob",
    email: "bob@example.test",
    display_name: "Bob",
    location_hint: message.location_hint,
  });
});

describe("mailbox revocation replay", () => {
  it("refuses a captured revocation replayed after the device is approved again", async () => {
    const claw = await linkedClaw();
    const now = Math.floor(Date.now() / 1000);
    const laptop = await generateEd25519Signer();
    const peer = formatIrohEndpointKey(randomBytes(32));
    const body = {
      device_pub: formatEd25519PublicKey(laptop.publicKey),
      peer_keys: [peer],
      label: "laptop",
      scope: "owner" as const,
      caps: [...OWNER_CAPABILITIES],
      issued_at: now,
      expires_at: null,
      root_epoch: ROOT_EPOCH,
    };
    const cert = await signStatement("OwnerDeviceCert", body, claw.device);
    const approve = async () =>
      expect(
        await claw.authority.submit(await claw.sign({ op: "add_owner_device", cert }), "tunnel"),
      ).toMatchObject({ ok: true });
    await approve();
    const revocation = await signStatement(
      "Revocation",
      {
        claw_id: claw.clawId,
        seq: (await claw.authority.load())!.authority!.seq,
        target_fp: await fingerprint(body.device_pub),
        target_kind: "owner_device" as const,
        reason: "lost",
        root_epoch: ROOT_EPOCH,
        issued_at: now,
      },
      claw.device,
    );
    const message = {
      ...rootMail,
      claw_id: claw.clawId,
      payload: { kind: "revocation" as const, revocation },
    };
    const sink = {
      submit: (s: unknown) => claw.authority.submit(s, "mailbox"),
      redeem: vi.fn(),
      redeemNode: vi.fn(),
    };
    const [removed] = await applyMailboxMessage(message, sink);
    expect(removed).toMatchObject({ ok: true });
    expect(removed?.ok && removed.events).toContainEqual({
      type: "invalidate_tokens",
      peer_keys: [peer],
    });
    await approve();
    const [replayed] = await applyMailboxMessage(message, sink);
    expect(replayed).toMatchObject({ ok: false, code: "seq_conflict" });
    expect((await claw.authority.admittedPeerKeys()).admitted).toContain(peer);
  });
});

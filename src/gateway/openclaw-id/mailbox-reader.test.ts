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
    return { claw, sink, register, mail };
  }

  it("retries a wrong-email ACK after invite expiry and restart", async () => {
    const { claw, sink, register, mail } = await mailboxFixture();
    const before = claw.authority.current()!.discovery;
    const invite = await register();
    const intended = await mail(invite, "invited");
    expect(await applyMailboxMessage(intended, sink)).toMatchObject([{ status: "pending" }]);
    const reservation = structuredClone(
      claw.authority.current()?.authority?.invites[invite.inviteId],
    );
    const older = await mail(invite, "other");
    older.expires_at = older.received_at + MAILBOX_TTL_SECONDS;
    const message = {
      ...older,
      message_id: crypto.randomUUID().replaceAll("-", ""),
      received_at: older.received_at + 60,
      expires_at: older.expires_at + 60,
    };
    vi.setSystemTime((invite.cap.body.expires_at - 2) * 1000);
    const signer = await generateEd25519Signer();
    let ack = Promise.withResolvers<Request>();
    let available = false;
    let accepted = 0;
    const saved = Promise.withResolvers<void>();
    let deliveries = 0;
    const options = {
      clawId: claw.clawId,
      cursor: null,
      sink,
      client: createDiscoveryClient({
        baseUrl: "https://discovery.example.test",
        signer,
        fetchImpl: async (input, init) => {
          const request = new Request(input, init);
          const url = new URL(request.url);
          if (url.pathname.endsWith("/ack")) {
            ack.resolve(request);
            if (available) {
              accepted++;
            }
            return new Response(null, { status: available ? 204 : 503 });
          }
          if (url.searchParams.has("after")) {
            if (!available) {
              return Response.json({ messages: [], cursor: "2" });
            }
            saved.resolve();
            return new Response(null, { status: 502 });
          }
          deliveries++;
          return Response.json({
            messages: [older, message].filter((item) => item.expires_at > Date.now() / 1000),
            cursor: "2",
          });
        },
      }),
      onEffects: vi.fn(),
      log: { info: vi.fn(), warn: vi.fn() },
    };
    reader = startMailboxReader(options);
    const original = await ack.promise;
    expect(new URL(original.url).searchParams.getAll("incorrect_email")).toEqual([
      older.message_id,
      message.message_id,
    ]);
    ack = Promise.withResolvers<Request>();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(Date.now() / 1000).toBeGreaterThanOrEqual(invite.cap.body.expires_at);
    expect(Date.now() / 1000).toBeLessThan(message.expires_at);
    expect(new URL((await ack.promise).url).searchParams.getAll("incorrect_email")).toEqual([
      message.message_id,
    ]);
    reader.stop();
    const restored = createOpenClawIdAuthority(claw.store);
    const record = (await restored.load())!;
    ack = Promise.withResolvers<Request>();
    available = true;
    reader = startMailboxReader({
      ...options,
      cursor: record.discovery.mailbox_cursor,
      sink: createMailboxSink(restored, claw.clawId),
    });
    const acknowledgment = await ack.promise;
    const url = new URL(acknowledgment.url);
    expect(url.searchParams.getAll("incorrect_email")).toEqual([message.message_id]);
    const body = new Uint8Array(await acknowledgment.arrayBuffer());
    expect(JSON.parse(new TextDecoder().decode(body))).toEqual({ cursor: "2" });
    expect(
      await verifyDiscoveryRequest(
        { method: "POST", path: url.pathname + url.search, body },
        acknowledgment.headers.get("openclaw-signature"),
        Math.floor(Date.now() / 1000),
      ),
    ).toEqual({ ok: true, keyid: formatEd25519PublicKey(signer.publicKey) });
    await saved.promise;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(accepted).toBe(1);
    expect(deliveries).toBe(1);
    expect(record.discovery).toEqual({
      ...before,
      pending_mailbox_ack: {
        cursor: "2",
        incorrectEmail: [{ id: message.message_id, expiresAt: message.expires_at }],
      },
    });
    expect((await claw.store.read())?.discovery).toEqual({ ...before, mailbox_cursor: "2" });
    expect(restored.current()?.authority?.invites[invite.inviteId]).toEqual(reservation);
  });

  const deliveries = [
    "wrong email",
    "missing email",
    "restart near capacity",
    "restart after overflow",
    "last receipt",
    "overflow",
    "member rejoined",
    "first browser request",
    "browser cancellation",
    "root operation",
    "arrival after root operation",
    "one slot after root operation",
    "unknown",
  ];
  it.each(deliveries)(
    "delivers the intended redemption while the preceding ACK fails: %s",
    async (scenario) => {
      const { claw, sink, register, mail } = await mailboxFixture();
      const late = scenario === "arrival after root operation";
      const oneSlot = scenario === "one slot after root operation";
      const last = late || oneSlot ? "3" : "2";
      const invite = await register(late ? 20 : 10);
      const unknown = scenario === "unknown";
      const first = scenario === "first browser request";
      const cancel = scenario === "browser cancellation";
      const rejoin = scenario === "member rejoined" || first;
      const control = scenario === "root operation" || late || oneSlot;
      const savedOverflow = scenario === "restart after overflow";
      const overflow =
        scenario === "overflow" ||
        scenario === "member rejoined" ||
        cancel ||
        savedOverflow ||
        control;
      const other = await mail(
        unknown
          ? await ownerInvite(claw, { email: "other@example.test" })
          : oneSlot
            ? await register(60, "unrelated")
            : invite,
        "other",
      );
      const restart = scenario === "restart near capacity";
      if (scenario === "missing email") {
        other.from.email = null;
      }
      const intended = await mail(invite, "invited");
      const full = unknown || overflow;
      const ids = other.from.email && !full && !first ? [other.message_id] : [];
      let initial = other;
      const later: MailboxMessage[] = late ? [] : [intended];
      const secondIds = oneSlot
        ? Array.from({ length: 99 }, (_, i) => (100 + i).toString(16).padStart(32, "0"))
        : [];
      const member = {
        op: "add" as const,
        account_id: "member",
        role: "viewer",
        peer_keys: [formatIrohEndpointKey(randomBytes(32))],
        invite_id: null,
      };
      const change = async (target: Parameters<typeof claw.sign>[0]) => {
        expect(await claw.authority.submit(await claw.sign(target), "tunnel")).toMatchObject({
          ok: true,
        });
      };
      const checkpoints: unknown[] = [];
      if (control) {
        await change(member);
        later.unshift({
          ...rootMail,
          claw_id: claw.clawId,
          payload: {
            kind: "root_statement",
            statements: [
              await claw.sign({ op: "remove", account_id: member.account_id }, claw.root),
            ],
          },
        });
      }
      if (rejoin || cancel) {
        await change(member);
        const request = {
          ...other,
          message_id: "f".repeat(32),
          from: { ...other.from, account_id: member.account_id },
          payload: {
            kind: "member_browser_request",
            action: cancel ? "cancel" : "request",
            request_id: "d".repeat(32),
            member_account_id: member.account_id,
            label: "New browser",
            expires_at: other.received_at + 60,
          },
        } satisfies MailboxMessage;
        if (cancel) {
          expect(
            await claw.authority.memberBrowserRequest({
              ...request,
              message_id: "e".repeat(32),
              payload: { ...request.payload, action: "request" },
            }),
          ).toMatchObject({ ok: true });
          request.from.account_id = "owner";
        }
        if (first) {
          initial = request;
        } else {
          request.received_at += 5;
          later.unshift(request);
        }
        claw.authority.onPeopleChanged(() => {
          const state = claw.authority.current()!;
          if (!state.authority?.invites[invite.inviteId]?.pending) {
            checkpoints.push([
              Boolean(state.member_browser_requests?.member?.notice),
              state.discovery.pending_mailbox_ack?.processed,
            ]);
          }
        });
      }
      if (restart) {
        later.push(await mail(await register(10, "second"), "second"));
      }
      if (restart || scenario === "last receipt" || full) {
        if (oneSlot) {
          const another = await ownerInvite(claw, { email: "unregistered@example.test" });
          later.push(await mail(another, "other"), other);
        } else {
          later.unshift(other);
        }
        const count = full ? 100 : 99;
        ids.unshift(
          ...Array.from({ length: restart ? 98 : count }, (_, i) =>
            i.toString(16).padStart(32, "0"),
          ),
        );
        const savedIds = savedOverflow ? [...ids, other.message_id] : ids.slice(0, count);
        const receipt = (id: string) => ({ id, expiresAt: other.expires_at });
        const previous = { cursor: "1", incorrectEmail: savedIds.map(receipt) };
        await sink.saveCursor(
          null,
          oneSlot
            ? { cursor: "2", incorrectEmail: secondIds.map(receipt), earlier: [previous] }
            : previous,
        );
      }
      let failed = Promise.withResolvers<void>();
      const saved = Promise.withResolvers<void>();
      const ackMail = vi.fn().mockRejectedValue(new Error("unavailable"));
      const onEffects = vi.fn();
      const onRefused = vi.fn(async () => {});
      let owner = claw.authority;
      const run = () =>
        startMailboxReader({
          clawId: claw.clawId,
          cursor: owner.current()!.discovery.mailbox_cursor,
          sink: createMailboxSink(owner, claw.clawId),
          client: {
            ...createDiscoveryClient({
              baseUrl: "https://discovery.example.test",
              signer: claw.device,
            }),
            receiveMail: async (_, after, wait) => {
              if (!after) {
                return { messages: [initial], cursor: "1" };
              }
              if (after === (oneSlot ? "2" : "1")) {
                return { messages: later, cursor: oneSlot ? last : "2" };
              }
              if (late && after === "2") {
                return { messages: [intended], cursor: last };
              }
              if (wait !== 0) {
                saved.resolve();
                return new Promise<never>(() => {});
              }
              throw new Error("read failed");
            },
            ackMail,
          },
          onEffects,
          onRefused,
          log: {
            info: vi.fn(),
            warn: (line) => {
              if (line.includes("unavailable")) {
                failed.resolve();
              }
            },
          },
        });
      reader = run();
      await failed.promise;
      failed = Promise.withResolvers<void>();
      await vi.advanceTimersByTimeAsync(5_000);
      await failed.promise;
      if (late) {
        expect(owner.current()?.authority?.invites[invite.inviteId]?.pending).toBeNull();
        failed = Promise.withResolvers<void>();
        await vi.advanceTimersByTimeAsync(10_000);
        await failed.promise;
      }
      const reservation = structuredClone(
        claw.authority.current()?.authority?.invites[invite.inviteId],
      );
      expect(reservation?.pending?.account_id).toBe("invited");
      expect(claw.authority.current()?.discovery.mailbox_cursor).toBeNull();
      expect(ackMail).toHaveBeenLastCalledWith(claw.clawId, overflow ? "1" : "2", ids);
      if (rejoin || cancel) {
        expect(checkpoints).toEqual([
          [!cancel, [{ id: "f".repeat(32), expiresAt: other.received_at + 60 }]],
        ]);
      } else if (!ids.length) {
        expect(sink.pendingAck).toBeUndefined();
      }
      if (rejoin || control) {
        reader.stop();
        if (rejoin) {
          await change({ op: "remove", account_id: member.account_id });
          await change(member);
        } else {
          expect(claw.authority.current()?.authority?.members.member).toBeUndefined();
          expect(onEffects.mock.calls[0]?.[0]).toContainEqual({
            type: "cancel_runs",
            account_id: member.account_id,
          });
        }
        owner = createOpenClawIdAuthority(claw.store);
        await owner.load();
      }
      ackMail.mockResolvedValue(undefined);
      if (rejoin || control) {
        reader = run();
      }
      await vi.advanceTimersByTimeAsync(10_000);
      await saved.promise;
      expect(owner.current()?.discovery.mailbox_cursor).toBe(last);
      expect(owner.current()?.member_browser_requests?.member?.notice).toBe(
        cancel ? null : undefined,
      );
      expect(ackMail).toHaveBeenLastCalledWith(
        claw.clawId,
        last,
        overflow ? [...secondIds, other.message_id] : ids,
      );
      expect(owner.current()?.discovery.pending_mailbox_ack).toBeUndefined();
      expect(owner.current()?.authority?.invites[invite.inviteId]).toEqual(reservation);
      if (restart || first) {
        expect(onRefused).not.toHaveBeenCalled();
      } else if (control) {
        if (oneSlot) {
          expect(onRefused).toHaveBeenNthCalledWith(
            1,
            later.at(-2),
            expect.objectContaining({ code: "invite_unknown" }),
          );
        }
        expect(onRefused).toHaveBeenCalledTimes(oneSlot ? 2 : 1);
        expect(onRefused).toHaveBeenLastCalledWith(
          other,
          expect.objectContaining({ code: "incorrect_email" }),
        );
      } else if (savedOverflow) {
        expect(onRefused).not.toHaveBeenCalledWith(other, expect.anything());
      } else if (!overflow) {
        const code = other.from.email ? "incorrect_email" : "audience_mismatch";
        expect(onRefused).toHaveBeenCalledExactlyOnceWith(
          other,
          expect.objectContaining({ code: unknown ? "invite_unknown" : code }),
        );
      }
      expect(onEffects).toHaveBeenCalledTimes(restart || rejoin || cancel || control ? 2 : 1);
      if (rejoin || cancel) {
        expect(onEffects).toHaveBeenNthCalledWith(1, []);
      }
      expect(onEffects).toHaveBeenCalledWith([
        { type: "notify_owners", event: "redemption_pending", ref: invite.inviteId },
      ]);
    },
  );

  const stops = ["refusal", "effect", "extended effect"];
  it.each(stops)("retries after a stop in the %s callback", async (stopAt) => {
    const { claw, sink, register, mail } = await mailboxFixture();
    const finalRefusal = stopAt === "refusal";
    const extended = stopAt === "extended effect";
    const prior = { id: "a".repeat(32), expiresAt: Math.floor(Date.now() / 1000) + 300 };
    if (extended) {
      await sink.saveCursor(null, { cursor: "1", incorrectEmail: [prior] });
    }
    const messages = [await mail(await register(extended ? 7 : 2), "other")];
    if (!finalRefusal) {
      messages.push(await mail(await register(60), "invited"));
    }
    const failed = Promise.withResolvers<void>();
    const ack = Promise.withResolvers<string[]>();
    const outage = Promise.withResolvers<void>();
    const recovered: string[] = [];
    const refusals: string[] = [];
    const run = (owner: typeof claw.authority) =>
      startMailboxReader({
        clawId: claw.clawId,
        cursor: owner.current()!.discovery.mailbox_cursor,
        sink: createMailboxSink(owner, claw.clawId),
        client: createDiscoveryClient({
          baseUrl: "https://discovery.example.test",
          signer: claw.device,
          fetchImpl: async (input, init) => {
            const req = new Request(input, init);
            const url = new URL(req.url);
            if (req.method === "POST") {
              const ids = url.searchParams.getAll("incorrect_email");
              if ((await req.json()).cursor === "1") {
                if (owner === claw.authority) {
                  return new Response(null, { status: 503 });
                }
                recovered.push(...ids);
              } else {
                ack.resolve(ids);
              }
              return new Response(null, { status: 204 });
            }
            const cursor = extended ? "3" : "2";
            return Response.json({
              messages: url.searchParams.get("after") === cursor ? [] : messages,
              cursor,
            });
          },
        }),
        onEffects: async () => {
          failed.resolve();
          throw new Error("effect failed");
        },
        onRefused: async (_, result) => {
          refusals.push(result.code);
          if (finalRefusal && owner === claw.authority) {
            reader?.stop();
            failed.resolve();
          }
        },
        log: {
          info: vi.fn(),
          warn: (line) => {
            if (line.includes("503")) {
              outage.resolve();
            }
          },
        },
      });
    reader = run(claw.authority);
    if (extended) {
      await outage.promise;
      await vi.advanceTimersByTimeAsync(5_000);
    }
    await failed.promise;
    reader.stop();
    vi.setSystemTime(Date.now() + 3_000);
    const restored = createOpenClawIdAuthority(claw.store);
    const { message_id: id, expires_at: expiresAt } = messages[0]!;
    expect((await restored.load())!.discovery.pending_mailbox_ack).toEqual({
      cursor: finalRefusal ? "2" : extended ? "1" : null,
      ...(extended ? { covered: { incorrectEmail: [prior] } } : {}),
      incorrectEmail: [{ id, expiresAt }],
    });
    reader = run(restored);
    expect(await ack.promise).toEqual([id]);
    if (extended) {
      expect(recovered).toEqual([prior.id]);
    }
    expect(refusals).toEqual(
      finalRefusal ? ["incorrect_email"] : ["incorrect_email", "invite_used"],
    );
  });

  it("clears the last expired refusal during an outage without advancing the cursor", async () => {
    vi.useFakeTimers();
    const claw = await linkedClaw();
    const sink = createMailboxSink(claw.authority, claw.clawId);
    const expiresAt = Math.floor(Date.now() / 1000) + 2;
    await sink.saveCursor("1", {
      cursor: "2",
      incorrectEmail: [{ id: "a".repeat(32), expiresAt }],
    });
    const failed = Promise.withResolvers<string>();
    reader = startMailboxReader({
      clawId: claw.clawId,
      cursor: "1",
      sink,
      client: createDiscoveryClient({
        baseUrl: "https://discovery.example.test",
        signer: claw.device,
        fetchImpl: async () => new Response(null, { status: 503 }),
      }),
      onEffects: vi.fn(),
      log: { info: vi.fn(), warn: failed.resolve },
    });
    expect(await failed.promise).toContain("503");
    await vi.advanceTimersByTimeAsync(2_000);
    const discovery = (await claw.store.read())!.discovery;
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
    ];
    const client = {
      receiveMail: vi.fn(async () =>
        replies.length > 0 ? await replies.shift()!() : await new Promise(() => {}),
      ),
      ackMail: vi.fn(async () => {}),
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
    await vi.advanceTimersByTimeAsync(10_000);
    expect(onConnected).toHaveBeenCalledTimes(2);
    expect(onRefused).toHaveBeenCalledWith(rootMail, {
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

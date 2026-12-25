import { deserialize } from "node:v8";
import { Worker } from "node:worker_threads";
import { observeHostDataSql } from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  bodyHash,
  computeApprovalDigest,
  generateIdentity,
  REEF_ENVELOPE_MAX_AGE_SECONDS,
  type Verdict,
} from "../protocol/index.js";
import { MemoryReplayStore } from "../protocol/memory-stores.test-support.js";
import { openReefAuditStore } from "./audit-state.js";
import { isPermanentReefOutboundRejection, prepareReefMessageId, ReefMessageFlow } from "./flow.js";
import {
  allow,
  config,
  envelope,
  flowStores,
  guard,
  inbox,
  peerTrust,
  reefKeys,
  resetFlowStoresForTests,
} from "./flow.test-helpers.js";
import { getReefReviewOperationState } from "./state.js";
import { beforeNextStateOperation } from "./state.test-support.js";
import { ReefTransportClient } from "./transport.js";
import { openReefTrustStore } from "./trust-store.js";

describe("Reef worker outbound composition", () => {
  const cfg = config();
  const peer = generateIdentity();
  const keys = reefKeys();
  const classify = guard(allow);
  const fetcher = vi.fn<typeof fetch>(async () => Response.json({ id: "sent", status: "queued" }));
  let stores: ReturnType<typeof flowStores>;
  let trusted: ReturnType<typeof openReefTrustStore>;
  let audit: ReturnType<typeof openReefAuditStore>;
  let flow: ReefMessageFlow;

  const makeFlow = (reviews = stores.reviews, adapter = classify) =>
    new ReefMessageFlow({
      config: cfg,
      trust: trusted,
      keys,
      transport: new ReefTransportClient(cfg.relayUrl, cfg.handle!, keys, fetcher),
      guard: adapter,
      audit,
      replay: new MemoryReplayStore(),
      reviews,
      delivered: stores.delivered,
      onIngress: async () => {},
      onOwnerNotice: async () => {},
    });

  beforeAll(async () => {
    stores = flowStores(undefined, 2);
    trusted = openReefTrustStore(stores.runtime, cfg);
    audit = openReefAuditStore(stores.runtime, new Uint8Array(32).fill(1));
    await trusted.set("alice", peerTrust(peer));
    flow = makeFlow();
    await flow.send("alice", "warm the operation owners");
  });
  beforeEach(async () => {
    await getReefReviewOperationState(stores.reviews)!.store.clear();
    await trusted.set("alice", peerTrust(peer));
    classify.classify.mockReset().mockResolvedValue(allow);
    fetcher.mockClear();
  });
  afterEach(() => vi.restoreAllMocks());
  afterAll(resetFlowStoresForTests);

  const send = (id: string) => flow.send("alice", "private coordination", { messageId: id });
  const resend = (target = flow) => target.send("alice", "private coordination");
  const reviewRecords = () => getReefReviewOperationState(stores.reviews)!.store;
  async function legacyRecord(digest: string) {
    const current = await reviewRecords().lookup(digest);
    return { review: current!.review };
  }
  async function requestReview() {
    const id = prepareReefMessageId();
    classify.classify.mockResolvedValueOnce({ ...allow, decision: "review" });
    await expect(send(id)).rejects.toMatchObject({ reviewOutcome: "pending" });
    const [review] = await stores.reviews.list();
    expect(review?.id).toBe(id);
    return { id, digest: review!.approvalDigest };
  }
  async function events(id: string) {
    return (await audit.entries())
      .filter((entry) => isRecord(entry.event.payload) && entry.event.payload.id === id)
      .map((entry) => entry.event.type);
  }

  function recordDispatches() {
    const dispatched: unknown[] = [];
    // oxlint-disable-next-line typescript/unbound-method -- call supplies the intercepted worker receiver.
    const nativePost = Worker.prototype.postMessage;
    vi.spyOn(Worker.prototype, "postMessage").mockImplementation(function (
      this: Worker,
      message: unknown,
      transferList,
    ) {
      const commands: unknown[] = [];
      if (isRecord(message) && message.type === "execute" && message.input instanceof Uint8Array) {
        const command: unknown = deserialize(message.input);
        commands.push(isRecord(command) ? command.type : "invalid command");
      }
      nativePost.call(this, message, transferList);
      dispatched.push(...commands);
    });
    return () => dispatched;
  }

  it("persists proposal, verdict, envelope and exact delivery in two worker commands without host SQL", async () => {
    const id = prepareReefMessageId();
    const commands = recordDispatches();
    const hostSql = observeHostDataSql();
    const firstSecond = Math.floor(Date.now() / 1000);
    try {
      expect(await send(id)).toBe(id);
      expect(commands()).toEqual(["pluginState.executeOperation", "pluginState.executeOperation"]);
      for (const call of hostSql.calls) {
        expect(call).not.toHaveBeenCalled();
      }
    } finally {
      hostSql.restore();
    }
    expect(fetcher).toHaveBeenCalledOnce();
    const entries = (await audit.entries()).filter(
      (entry) => isRecord(entry.event.payload) && entry.event.payload.id === id,
    );
    expect(entries.map((entry) => entry.event.type)).toEqual([
      "proposal",
      "guard_verdict",
      "envelope",
    ]);
    for (const entry of entries) {
      expect(entry.event.ts).toBeGreaterThanOrEqual(firstSecond);
      expect(entry.event.ts).toBeLessThanOrEqual(Math.floor(Date.now() / 1000));
    }
    const delivery = (await trusted.readOutboundDelivery("alice", id))?.delivery;
    expect(delivery).toMatchObject({
      recipient: { keyEpoch: 1, ed25519PublicKey: peer.signing.publicKey },
    });
    expect(delivery?.bodyHash).toMatch(/^[a-f0-9]{64}$/u);
    expect(delivery?.textHash).toMatch(/^[a-f0-9]{64}$/u);
  });

  it("refuses deterministic denial before classification or relay dispatch", async () => {
    const id = prepareReefMessageId();
    await expect(
      flow.send(
        "alice",
        "mailto:review@example.org?next=https://github.com/openclaw/openclaw/blob/430f975aacee445525c4663aa88ed1590f2f08b1/README.md",
        {
          messageId: id,
        },
      ),
    ).rejects.toMatchObject({ stage: "deterministic" });
    expect(classify.classify).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
    expect(await trusted.readOutboundDelivery("alice", id)).toBeUndefined();
  });

  it.each([
    [
      "content denial",
      allow.model,
      { ...allow, decision: "deny", category: "confidential" },
      "confidential",
    ],
    ["wrong model", allow.model, { ...allow, model: "other-2026-07-12" }, "guard_failure"],
    ["floating model", "mock-latest", { ...allow, model: "mock-latest" }, "guard_failure"],
    ["wrong policy", allow.model, { ...allow, policyVersion: "v2" }, "guard_failure"],
    ["unknown decision", allow.model, { ...allow, decision: "maybe" }, "guard_failure"],
  ] as const)(
    "refuses %s before recording delivery or dispatching",
    async (_name, model, verdict, category) => {
      const adapter = { ...guard(allow), pinnedModel: model };
      adapter.classify.mockResolvedValue(verdict as Verdict);
      const id = prepareReefMessageId();
      const onPlatformSendDispatch = vi.fn(async () => {});
      await expect(
        makeFlow(stores.reviews, adapter).send("alice", "private coordination", {
          messageId: id,
          onPlatformSendDispatch,
        }),
      ).rejects.toMatchObject({
        stage: "guard",
        verdict: { decision: "deny", category },
        ...(category === "confidential"
          ? { message: expect.stringContaining("Do not retry or rephrase it automatically") }
          : {}),
      });
      expect(onPlatformSendDispatch).not.toHaveBeenCalled();
      expect(fetcher).not.toHaveBeenCalled();
      expect(await trusted.readOutboundDelivery("alice", id)).toBeUndefined();
    },
  );

  it("does not reuse a durable approval across recipients", async () => {
    await trusted.set("carol", peerTrust(generateIdentity()));
    classify.classify.mockResolvedValue({ ...allow, decision: "review" });
    const id = prepareReefMessageId();
    await expect(flow.send("alice", "identical body", { messageId: id })).rejects.toMatchObject({
      reviewOutcome: "pending",
    });
    const [review] = await stores.reviews.list();
    expect(review).toMatchObject({ id, from: "bob#1", to: "alice#1", direction: "outbound" });
    await stores.reviews.decide(review!.approvalDigest, true);
    await expect(flow.send("carol", "identical body", { messageId: id })).rejects.toMatchObject({
      reviewOutcome: "pending",
    });
    const reviews = await stores.reviews.list();
    const carolReview = reviews.find((entry) => entry.to === "carol#1");
    expect(carolReview).toMatchObject({ id, direction: "outbound" });
    expect(carolReview?.approvalDigest).not.toBe(review!.approvalDigest);
    expect((await stores.reviews.observeDecision(carolReview!.approvalDigest)).value).toBe(
      "pending",
    );
    expect(fetcher).not.toHaveBeenCalled();
    expect(await trusted.readOutboundDelivery("alice", id)).toBeUndefined();
    expect(await trusted.readOutboundDelivery("carol", id)).toBeUndefined();
  });

  it.each([
    ["wrong model", { ...allow, model: "wrong-2026-07-12" }, "guard_failure"],
    ["content denial", { ...allow, decision: "deny", category: "confidential" }, "confidential"],
  ] as const)("admits the post-approval verdict again: %s", async (_name, verdict, category) => {
    const { id, digest } = await requestReview();
    await stores.reviews.decide(digest, true);
    classify.classify.mockResolvedValue(verdict);
    await expect(send(id)).rejects.toMatchObject({
      stage: "guard",
      verdict: { decision: "deny", category },
    });
    expect(fetcher).not.toHaveBeenCalled();
    expect(await trusted.readOutboundDelivery("alice", id)).toBeUndefined();
  });

  it("settles a denied review in one command without classifying again", async () => {
    const { id, digest } = await requestReview();
    await stores.reviews.decide(digest, false);
    classify.classify.mockClear();
    const commands = recordDispatches();
    await expect(send(id)).rejects.toMatchObject({ reviewOutcome: "denied" });
    expect(commands()).toEqual(["pluginState.executeOperation"]);
    expect(classify.classify).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("reclassifies an approved review once and commits its approved send in two commands", async () => {
    const { id, digest } = await requestReview();
    classify.classify.mockResolvedValue({ ...allow, decision: "review" });
    await stores.reviews.decide(digest, true);
    classify.classify.mockClear();
    const commands = recordDispatches();
    expect(await send(id)).toBe(id);
    expect(commands()).toHaveLength(2);
    expect(classify.classify).toHaveBeenCalledOnce();
    expect(fetcher).toHaveBeenCalledOnce();
    expect(await events(id)).toEqual([
      "proposal",
      "guard_verdict",
      "proposal",
      "review_approval",
      "guard_verdict",
      "envelope",
    ]);
  });

  it("finds a held message behind later events without returning the whole audit", async () => {
    const { id, digest } = await requestReview();
    const ts = Math.floor(Date.now() / 1000);
    await audit.appendEvents(
      Array.from({ length: 130 }, () => ({ type: "read", payload: {}, ts })),
    );
    const readAll = vi.spyOn(audit, "entries");
    await expect(flow.reviewMessage(digest)).resolves.toBe("private coordination");
    await expect(resend()).rejects.toMatchObject({ approvalDigest: digest });
    await expect(flow.decideReview(digest, true)).resolves.toMatchObject({ id });
    expect(fetcher).toHaveBeenCalledOnce();
    expect(readAll).not.toHaveBeenCalled();
  });

  it("does not confirm a denial that lost to a committed send", async () => {
    const { digest } = await requestReview();
    beforeNextStateOperation(stores.runtime, async () => {
      await makeFlow().decideReview(digest, true);
    });
    await expect(flow.decideReview(digest, false)).resolves.toBeUndefined();
    expect(fetcher).toHaveBeenCalledOnce();
    expect((await stores.reviews.observeDecision(digest)).value).toEqual({ approved: true });
  });

  it("expires a held proposal even when the audit still contains the message", async () => {
    const { digest } = await requestReview();
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + REEF_ENVELOPE_MAX_AGE_SECONDS * 1000);
    await expect(flow.reviewMessage(digest)).resolves.toBeUndefined();
    await expect(flow.decideReview(digest, true)).rejects.toThrow("new review");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("requires a new review after a policy change even if the new guard would allow", async () => {
    const { digest } = await requestReview();
    const changed = makeFlow();
    changed.options.config = { ...cfg, guard: { ...cfg.guard!, policyVersion: "v2" } };
    classify.classify.mockResolvedValue({ ...allow, policyVersion: "v2" });
    await expect(changed.decideReview(digest, true)).rejects.toThrow("new review");
    expect(await stores.reviews.list()).toEqual([]);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("keeps the one-rephrase limit after an upgrade and a safety check outage", async () => {
    const id = prepareReefMessageId();
    const body = { text: "meeting at noon", replyTo: prepareReefMessageId() };
    const from = "bob#1";
    const to = "alice#1";
    const digest = computeApprovalDigest(id, from, to, "outbound", bodyHash(body), "v1");
    const proposal = { id, from, to, bodyHash: bodyHash(body), approvalDigest: digest };
    await audit.appendEvent("proposal", { ...proposal, body });
    await reviewRecords().register(digest, {
      review: { ...proposal, direction: "outbound", verdict: { ...allow, decision: "review" } },
      recipient: {
        key: `${trusted.operationState.identityScope}:alice`,
        revision: (await trusted.snapshot("alice")).revision,
      },
    });
    classify.classify.mockResolvedValueOnce({
      ...allow,
      decision: "deny",
      category: "guard_failure",
    });
    await expect(flow.decideReview(digest, true)).rejects.toThrow("Approve again");
    expect(fetcher).not.toHaveBeenCalled();
    await makeFlow().decideReview(digest, true);
    expect((await trusted.readOutboundDelivery("alice", id))?.delivery.resendDisabled).toBe(true);
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("does not leave a usable approval after the final safety check blocks a send", async () => {
    const { digest } = await requestReview();
    classify.classify.mockResolvedValueOnce({
      ...allow,
      decision: "deny",
      category: "confidential",
    });
    await expect(flow.decideReview(digest, true)).rejects.toThrow("safety check");
    classify.classify.mockResolvedValueOnce({ ...allow, decision: "review" });
    await expect(resend()).rejects.toMatchObject({ reviewOutcome: "pending" });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("does not use an approval decided after the friend was removed and re-paired with the same keys", async () => {
    const { id, digest } = await requestReview();
    await trusted.remove("alice");
    await trusted.set("alice", peerTrust(peer));
    await expect(flow.decideReview(digest, true)).rejects.toThrow("new review");
    await stores.reviews.decide(digest, true);
    await expect(send(id)).rejects.toSatisfy(isPermanentReefOutboundRejection);
    classify.classify.mockResolvedValueOnce({ ...allow, decision: "review" });
    await expect(resend()).rejects.toMatchObject({ reviewOutcome: "pending" });
    expect(fetcher).not.toHaveBeenCalled();
    expect(await trusted.readOutboundDelivery("alice", id)).toBeUndefined();
  });

  it("asks again for a legacy-format approval and delivers the new approval once after recreating the flow", async () => {
    const { id, digest } = await requestReview();
    await reviewRecords().register(digest, await legacyRecord(digest));
    await stores.reviews.decide(digest, true);
    classify.classify.mockResolvedValue({ ...allow, decision: "review" });
    await expect(resend(makeFlow())).rejects.toMatchObject({ reviewOutcome: "pending" });
    const [fresh] = await stores.reviews.list();
    expect(fresh?.id).not.toBe(id);
    await stores.reviews.decide(fresh!.approvalDigest, true);
    expect(await resend(makeFlow())).toBe(fresh!.id);
    expect(fetcher).toHaveBeenCalledOnce();
    expect(
      (await trusted.readOutboundDelivery("alice", fresh!.id))?.delivery.recipient,
    ).toMatchObject({
      ed25519PublicKey: peer.signing.publicKey,
    });
    expect(await trusted.readOutboundDelivery("alice", id)).toBeUndefined();
  });

  it("keeps a lost send response distinct from a refusal without approving twice", async () => {
    const { digest } = await requestReview();
    fetcher.mockRejectedValueOnce(new Error("Connection lost"));
    await expect(flow.decideReview(digest, true)).rejects.toThrow("confirm the send");
    expect((await stores.reviews.observeDecision(digest)).value).toEqual({
      approved: true,
      sendFailure: "unconfirmed",
    });
    expect(await makeFlow().decideReview(digest, true)).toBeUndefined();
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("stops retrying a reviewed turn when the relay refuses the message", async () => {
    const { id, digest } = await requestReview();
    const relay = Promise.withResolvers<Response>();
    const dispatched = Promise.withResolvers<void>();
    fetcher.mockImplementationOnce(() => {
      dispatched.resolve();
      return relay.promise;
    });
    const sendResult = expect(flow.decideReview(digest, true)).rejects.toThrow("Reef rejected");
    await dispatched.promise;
    const savedChat = flow.reviewDecision(digest);
    relay.resolve(Response.json({ error: "not_friends" }, { status: 403 }));
    await sendResult;
    expect((await savedChat).value).toEqual({
      approved: true,
      sendFailure: "rejected",
    });
    await expect(send(id)).rejects.toSatisfy(isPermanentReefOutboundRejection);
    const changed = makeFlow();
    changed.options.config = { ...cfg, guard: { ...cfg.guard!, policyVersion: "v2" } };
    classify.classify.mockResolvedValue({ ...allow, policyVersion: "v2" });
    await expect(changed.send("alice", "private coordination", { messageId: id })).rejects.toThrow(
      "new review",
    );
    classify.classify.mockResolvedValueOnce({ ...allow, decision: "review" });
    await expect(resend()).rejects.toMatchObject({ reviewOutcome: "pending" });
    const [fresh] = await stores.reviews.list();
    expect(fresh?.id).not.toBe(id);
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("delivers one approval once when a normal resend races its saved-ID retry", async () => {
    const { id, digest } = await requestReview();
    await stores.reviews.decide(digest, true);
    const classifying = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let started = 0;
    classify.classify.mockImplementation(async () => {
      if (++started === 2) {
        classifying.resolve();
      }
      await release.promise;
      return allow;
    });
    const runs = [resend(), send(id)];
    await Promise.race([classifying.promise, ...runs.map((run) => run.catch(() => {}))]);
    release.resolve();
    const results = await Promise.allSettled(runs);
    expect(results.filter((result) => result.status === "fulfilled")).toEqual([
      { status: "fulfilled", value: id },
    ]);
    expect(fetcher).toHaveBeenCalledOnce();
    expect(await trusted.readOutboundDelivery("alice", id)).toBeDefined();
  });

  it.each<Verdict>([allow, { ...allow, decision: "review" }])(
    "refuses removal and reapproval with identical keys while a $decision verdict is pending",
    async (verdict) => {
      classify.classify.mockImplementationOnce(async () => {
        await trusted.remove("alice");
        await trusted.set("alice", peerTrust(peer));
        return verdict;
      });
      await expect(flow.send("alice", "private coordination")).rejects.toThrow(
        "changed trust before dispatch",
      );
      expect(fetcher).not.toHaveBeenCalled();
      expect(await stores.reviews.list()).toEqual([]);
    },
  );

  it("refuses a committed binding's effect when a sanctioned mutation invalidates its receipt", async () => {
    const result = await flow
      .send("alice", "private coordination", {
        onPlatformSendDispatch: async () => {
          await trusted.remove("alice");
        },
      })
      .catch((error: unknown) => error);
    expect(result).toBeInstanceOf(Error);
    expect(isPermanentReefOutboundRejection(result)).toBe(true);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("keeps the guard audit on a review-capacity refusal without recording delivery", async () => {
    const denied = await requestReview();
    await stores.reviews.decide(denied.digest, false);
    await requestReview();
    const id = prepareReefMessageId();
    classify.classify.mockResolvedValue({ ...allow, decision: "review" });
    const commands = recordDispatches();
    const refused = send(id);
    await expect(refused).rejects.toThrow("review list is full");
    await expect(refused).rejects.toSatisfy(isPermanentReefOutboundRejection);
    expect(commands()).toHaveLength(2);
    expect(fetcher).not.toHaveBeenCalled();
    expect(await events(id)).toEqual(["proposal", "guard_verdict"]);
    expect(await trusted.readOutboundDelivery("alice", id)).toBeUndefined();
    await expect(send(denied.id)).rejects.toMatchObject({ reviewOutcome: "denied" });

    const ack = vi.spyOn(flow.options.transport, "acknowledge");
    const incoming = await envelope(peer, keys, prepareReefMessageId(), "review me");
    await flow.processEntries([inbox(incoming)]);
    expect(ack.mock.calls[0]?.[2].status).toBe("rejected");
  });

  it("reserves an in-flight message id without another worker request", async () => {
    const started = Promise.withResolvers<void>();
    const verdict = Promise.withResolvers<Verdict>();
    classify.classify.mockImplementationOnce(() => {
      started.resolve();
      return verdict.promise;
    });
    const id = prepareReefMessageId();
    const commands = recordDispatches();
    const first = send(id);
    try {
      await started.promise;
      await expect(send(id)).rejects.toThrow("Duplicate outbound");
      expect(commands()).toHaveLength(1);
    } finally {
      verdict.resolve(allow);
      await first;
    }
    expect(commands()).toHaveLength(2);
    expect(fetcher).toHaveBeenCalledOnce();
  });
});

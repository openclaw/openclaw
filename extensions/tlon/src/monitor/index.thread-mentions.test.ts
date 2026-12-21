import {
  consumeChannelAdmissionEvidence,
  readChannelContextAdmissionEvidence,
  withRegisteredChannelIngress,
} from "openclaw/plugin-sdk/channel-ingress-test-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { withOpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { tlonPlugin } from "../channel.js";
import { setTlonRuntime } from "../runtime.js";
import { messageEssay, useTlonMonitorFixture } from "./monitor.test-harness.js";
const {
  configureTlon,
  withMonitor,
  getSubscription,
  authenticateMock,
  sseClientMock,
  ingressMock,
  inboundRuntimeMock,
  realUrbitFixture,
  settingsManagerMock,
} = useTlonMonitorFixture();
beforeEach(() => {
  vi.useFakeTimers();
  authenticateMock.mockResolvedValueOnce("urbauth-~zod=proof");
  settingsManagerMock.load.mockResolvedValue({});
  ingressMock.receive.mockResolvedValue({ kind: "ignored" });
  sseClientMock.scry.mockReset().mockResolvedValue({});
});
async function runMonitor(run: () => Promise<void>) {
  await withMonitor(
    async (runtime) => {
      await run();
      expect(runtime.error).not.toHaveBeenCalled();
    },
    { accountId: "default", waitForStart: true },
  );
}
type CitationCase = readonly ["chat" | "channels", string, string, boolean, boolean];
const citedEssay = { essay: { content: [{ inline: ["CITED-CONTENT"] }] } };
async function checkCitationCase(sourceNest: string, row: CitationCase) {
  const [source, sender, cited, admitted, expands] = row;
  sseClientMock.scry.mockReset().mockResolvedValue(citedEssay);
  inboundRuntimeMock.dispatch.mockClear();
  const essay = messageEssay(sender, [
    { block: { cite: { chan: { nest: cited, where: "/msg/~bus/12345" } } } },
    { inline: ["~zod inspect this citation"] },
  ]);
  await getSubscription(source).event(
    source === "chat"
      ? { whom: sender, id: cited, response: { add: { essay } } }
      : { nest: sourceNest, response: { post: { id: cited, "r-post": { set: { essay } } } } },
  );
  expect(inboundRuntimeMock.dispatch).toHaveBeenCalledTimes(admitted ? 1 : 0);
  expect(sseClientMock.scry.mock.calls.map(([path]) => [path])).toEqual(
    expands ? [[`/channels/v4/${cited}/posts/post/12345.json`]] : [],
  );
  if (expands) {
    expect(inboundRuntimeMock.buildContext.mock.calls.at(-1)?.[0].message.rawBody).toContain(
      "CITED-CONTENT",
    );
  }
}
describe("monitorTlonProvider bot-owned thread mention policy", () => {
  it.each(["open", "restricted"] as const)(
    "binds the admitted post root in the final host context only for replies (%s)",
    async (mode) => {
      const nest = "chat/~host/general";
      configureTlon({
        ownerShip: "~nec",
        groupChannels: [nest],
        authorization: { channelRules: { [nest]: { mode, allowedShips: ["~nec"] } } },
      });
      await withOpenClawTestState({ scenario: "minimal" }, async () => {
        await withRegisteredChannelIngress(
          { plugin: tlonPlugin, config: realUrbitFixture.config ?? {}, setRuntime: setTlonRuntime },
          async ({ channel }) => {
            inboundRuntimeMock.resolveStable.mockImplementation(
              channel.inbound.ingress.resolveStable,
            );
            inboundRuntimeMock.buildContext.mockImplementation(channel.inbound.buildContext);
            await runMonitor(async () => {
              const subscription = getSubscription("channels");
              const essay = messageEssay("~nec", "~zod /whoami");
              sseClientMock.scry.mockResolvedValue({
                replies: [{ memo: messageEssay("~bus", "context only") }],
              });
              const reply = {
                id: "5678",
                "r-reply": { set: { memo: essay, seal: { "parent-id": "1234" } } },
              };
              await subscription.event({
                nest,
                response: { post: { id: "1.234", "r-post": { reply } } },
              });
              await subscription.event({
                nest,
                response: { post: { id: "9012", "r-post": { set: { essay } } } },
              });
              await getSubscription("chat").event({
                whom: "~nec",
                id: "~nec/3456",
                response: { add: { essay } },
              });
              await getSubscription("chat").event({
                whom: "~nec",
                id: "~nec/3.456",
                response: {
                  reply: {
                    id: "~nec/5.678",
                    meta: null,
                    delta: { add: { memo: essay, time: "5.678" } },
                  },
                },
              });
              const contexts = inboundRuntimeMock.dispatch.mock.calls.map(
                ([call]) => call.ctxPayload,
              );
              expect(contexts).toHaveLength(4);
              for (const context of contexts) {
                // An open group records the sender without checking an allowlist.
                // The owner DM and a restricted group both enforce the sender match.
                expect(
                  consumeChannelAdmissionEvidence(readChannelContextAdmissionEvidence(context)),
                ).toMatchObject({
                  ingressState: "present",
                  invoker: {
                    state: "present",
                    kind: "person",
                    rawPrincipalRef: JSON.stringify(["tlon", "default", "~nec"]),
                  },
                  decisionCoverage:
                    mode === "open" && context.ChatType === "group"
                      ? "attribution-only"
                      : "enforced",
                });
              }
              const [thread, post, dm, dmReply] = contexts;
              expect(thread).toMatchObject({
                MessageSid: "5678",
                ChatType: "group",
                CommandBody: "/whoami",
                MessageThreadId: "1234",
                ReplyToId: "1234",
                OriginatingTo: `tlon:${nest}`,
                ThreadParentId: nest,
              });
              expect(post).toMatchObject({ MessageSid: "9012", ChatType: "group" });
              expect(dm).toMatchObject({
                ChatType: "direct",
                To: "tlon:~zod",
                OriginatingTo: "tlon:~nec",
              });
              expect(dmReply).toMatchObject({
                MessageSid: "~nec/5.678",
                ChatType: "direct",
                To: "tlon:~zod",
                OriginatingTo: "tlon:~nec",
                MessageThreadId: "~nec/3.456",
                ReplyToId: "~nec/3.456",
                ThreadParentId: "~nec",
              });
              expect(dmReply.ReplyDeliveryTo ?? dmReply.OriginatingTo).toBe("tlon:~nec");
              for (const context of [post, dm]) {
                expect(context.MessageThreadId).toBeUndefined();
                expect(context.ThreadParentId).toBeUndefined();
              }
            });
          },
        );
      });
    },
  );

  it("uses the selected Tlon post for queued replies, direct delivery and participation", async () => {
    const nest = "chat/~host/general";
    configureTlon({
      groupChannels: [nest],
      authorization: { channelRules: { [nest]: { mode: "open" } } },
    });
    await runMonitor(async () => {
      const subscription = getSubscription("channels");
      const receive = (parent: string, id: string, body: string, sealed = true) =>
        subscription.event({
          nest,
          response: {
            post: {
              id: parent,
              "r-post": {
                reply: {
                  id,
                  "r-reply": {
                    set: {
                      memo: messageEssay("~nec", body),
                      ...(sealed ? { seal: { "parent-id": parent } } : {}),
                    },
                  },
                },
              },
            },
          },
        });
      await receive("1234", "5678", "~zod hello", false);
      expect(inboundRuntimeMock.buildContext).toHaveBeenCalledWith(
        expect.objectContaining({
          messageId: "5678",
          conversation: expect.objectContaining({ id: nest, threadId: "1234" }),
          reply: expect.objectContaining({
            replyToId: "1234",
            messageThreadId: "1234",
            threadParentId: nest,
          }),
        }),
      );
      expect(inboundRuntimeMock.dispatch).toHaveBeenCalledOnce();
      const delivery = inboundRuntimeMock.dispatch.mock.calls[0]?.[0].delivery;
      const info = { kind: "final" };
      const prepare = (replyToId: string, replyToTag: boolean, replyToCurrent = false) =>
        delivery.preparePayload(
          { text: "hello back", replyToId, replyToTag, replyToCurrent },
          info,
        );
      const other = await prepare("2.345", true, true);
      expect(other.replyToId).toBe("2345");
      expect(await delivery.durable(other, info)).toEqual({
        to: nest,
        threadId: "2345",
        replyToId: "2345",
      });
      for (const reply of [
        await prepare("5678", true),
        await prepare("5678", false),
        await prepare("5.678", true, true),
      ]) {
        expect(reply.replyToId).toBe("1234");
        expect(await delivery.durable(reply, info)).toEqual({
          to: nest,
          threadId: "1234",
          replyToId: "1234",
        });
      }
      sseClientMock.poke.mockClear();
      const result = await delivery.deliver(other, info);
      expect(sseClientMock.poke).toHaveBeenCalledOnce();
      expect(sseClientMock.poke.mock.calls[0]?.[0]).toMatchObject({
        mark: "channel-action-1",
        json: { channel: { nest, action: { post: { reply: { id: "2.345" } } } } },
      });
      expect(result).toMatchObject({ visibleReplySent: true, replyToId: "2345" });
      delivery.onDelivered(other, info, result);
      inboundRuntimeMock.dispatch.mockClear();
      await receive("1234", "5679", "original without a mention");
      expect(inboundRuntimeMock.dispatch).not.toHaveBeenCalled();
      await receive("2.345", "5680", "follow up without a mention");
      expect(inboundRuntimeMock.dispatch).toHaveBeenCalledOnce();
      inboundRuntimeMock.dispatch.mockClear();
      await receive("2345", "5681", "another follow up without a mention");
      expect(inboundRuntimeMock.dispatch).toHaveBeenCalledOnce();
      inboundRuntimeMock.dispatch.mockClear();
      await receive("1.23", "5682", "~zod malformed root");
      expect(inboundRuntimeMock.dispatch).not.toHaveBeenCalled();
    });
  });

  it.each(["direct", "queued", "bare", "mismatch"])(
    "records a top-level Tlon quote only after the matching post is confirmed (%s)",
    async (kind) => {
      const nest = "chat/~host/general";
      const other = "chat/~host/other";
      configureTlon({
        groupChannels: [nest, other],
        authorization: { channelRules: { [nest]: { mode: "open" }, [other]: { mode: "open" } } },
      });
      await runMonitor(async () => {
        const sub = getSubscription("channels");
        await sub.event({
          nest,
          response: {
            post: { id: "5678", "r-post": { set: { essay: messageEssay("~nec", "~zod hello") } } },
          },
        });
        expect(inboundRuntimeMock.dispatch).toHaveBeenCalledOnce();
        const delivery = inboundRuntimeMock.dispatch.mock.calls[0]?.[0].delivery;
        const info = { kind: "final" };
        const prepare = (replyToId?: string) =>
          delivery.preparePayload(
            { text: "hello", replyToId, replyToTag: Boolean(replyToId) },
            info,
          );
        await expect(async () => prepare("2.34")).rejects.toThrow(/numeric/);
        const bare = kind === "bare";
        const payload = await prepare(bare ? undefined : "2.345");
        const root = bare ? undefined : "2345";
        expect(payload.replyToId).toBe(root);
        expect(await delivery.durable(payload, info)).toEqual({
          to: nest,
          threadId: root,
          replyToId: root,
        });
        sseClientMock.poke.mockClear();
        if (kind === "direct") {
          const result = await delivery.deliver(payload, info);
          expect(sseClientMock.poke).toHaveBeenCalledOnce();
          expect(sseClientMock.poke.mock.calls[0]?.[0]).toMatchObject({
            json: { channel: { nest, action: { post: { reply: { id: "2.345" } } } } },
          });
          expect(result).toMatchObject({ visibleReplySent: true, replyToId: "2345" });
          delivery.onDelivered(payload, info, result);
        } else {
          delivery.onDelivered(payload, info, {
            visibleReplySent: true,
            threadId: kind === "mismatch" ? "2346" : "2345",
          });
        }
        inboundRuntimeMock.dispatch.mockClear();
        const follow = (channel: string, parent: string, id: string) =>
          sub.event({
            nest: channel,
            response: {
              post: {
                id: parent,
                "r-post": {
                  reply: { id, "r-reply": { set: { memo: messageEssay("~nec", "follow up") } } },
                },
              },
            },
          });
        await follow(other, "2345", "5679");
        await follow(nest, "2346", "5680");
        expect(inboundRuntimeMock.dispatch).not.toHaveBeenCalled();
        await follow(nest, "2.345", "5681");
        expect(inboundRuntimeMock.dispatch).toHaveBeenCalledTimes(
          kind === "direct" || kind === "queued" ? 1 : 0,
        );
      });
    },
  );

  it.each(["summary", "rejected", "different", "suppressed", "durable", "unconfirmed"])(
    "checks participation against the delivered channel post for %s",
    async (kind) => {
      const nest = "chat/~host/general";
      const other = "chat/~host/other";
      configureTlon({
        groupChannels: [nest, other],
        authorization: { channelRules: { [nest]: { mode: "open" }, [other]: { mode: "open" } } },
      });
      await withMonitor(
        async (runtime) => {
          const subscription = getSubscription("channels");
          const receive = (
            id: string,
            body: string,
            parent = "1234",
            channel = nest,
            author: string | { ship: string; nickname: string } = "~nec",
          ) =>
            subscription.event({
              nest: channel,
              response: {
                post: {
                  id: parent,
                  "r-post": {
                    reply: {
                      id,
                      "r-reply": {
                        set: {
                          memo: { ...messageEssay("~nec", body), author },
                          seal: { "parent-id": parent },
                        },
                      },
                    },
                  },
                },
              },
            });
          await receive("5001", "earlier activity", "1.234", nest, {
            ship: "~zod",
            nickname: "~bus",
          });
          await receive("5002", "no mention");
          expect(inboundRuntimeMock.dispatch).not.toHaveBeenCalled();
          sseClientMock.poke.mockClear();
          if (kind === "summary" || kind === "rejected") {
            const request = () => receive("5003", "~zod summarize this channel", "1.234");
            if (kind === "rejected") {
              sseClientMock.poke
                .mockRejectedValueOnce(new Error("notice failed"))
                .mockRejectedValueOnce(new Error("notice unavailable"));
              await expect(request()).rejects.toThrow("notice unavailable");
              expect(runtime.error).toHaveBeenCalledOnce();
            } else {
              await request();
              expect(sseClientMock.poke).toHaveBeenCalledOnce();
              expect(sseClientMock.poke.mock.calls[0]?.[0]).toMatchObject({
                json: { channel: { nest, action: { post: { reply: { id: "1.234" } } } } },
              });
            }
            expect(inboundRuntimeMock.dispatch).not.toHaveBeenCalled();
          } else {
            await receive("5003", "~zod hello", "1.234");
            expect(inboundRuntimeMock.dispatch).toHaveBeenCalledOnce();
            const delivery = inboundRuntimeMock.dispatch.mock.calls[0]?.[0].delivery;
            delivery.onDelivered(
              { text: "hello" },
              {},
              kind === "unconfirmed"
                ? undefined
                : {
                    visibleReplySent: kind !== "suppressed",
                    threadId: kind === "different" ? "1235" : "1.234",
                    replyToId: "1234",
                  },
            );
            inboundRuntimeMock.dispatch.mockClear();
          }
          await receive("5004", "other channel", "1234", other);
          await receive("5005", "other thread", "1235");
          expect(inboundRuntimeMock.dispatch).not.toHaveBeenCalled();
          await receive(
            "5006",
            "follow up",
            "1234",
            nest,
            kind === "durable" ? { ship: "~nec", nickname: "~bus" } : "~nec",
          );
          expect(inboundRuntimeMock.dispatch).toHaveBeenCalledTimes(
            kind === "summary" || kind === "durable" ? 1 : 0,
          );
        },
        { accountId: "default", waitForStart: true },
      );
    },
  );

  it.each([
    { parallelPost: true, rawReplyId: " reply-stable ", admitted: true },
    { rootAuthor: "~bus" },
    { rootAuthor: { ship: "~zod", nickname: "~bus" }, admitted: true },
    { rootAuthor: { ship: "~bus", nickname: "~zod" } },
    { sealId: "1235" },
    { sealId: null },
    { lookupFails: true },
    { policy: true, participate: true },
    { policy: true, participate: true, sealId: null },
    { policy: true, participate: true, sealId: "1235" },
    { policy: true, participate: true, rootAuthor: "~bus", admitted: true },
    { policy: true, participate: true, lookupFails: true, admitted: true },
    { policy: undefined, participate: true, sealId: null, pauseAt: "ingress", latePolicy: true },
    { channelPolicy: true, settingsRule: { mode: "open" }, participate: true },
    { channelPolicy: false, settingsRule: { allowedShips: [] } },
    { revokeDuringLookup: true },
    { pauseAt: "ingress", latePolicy: true, historyMention: true },
    { pauseAt: "ingress", latePolicy: true, mentioned: true, admitted: true },
    {
      restricted: true,
      allowedShips: ["~nec"],
      pauseAt: "ingress",
      latePolicy: false,
      lateAllowedShips: [],
    },
    { pauseAt: "ingress", latePolicy: false, lateAllowedShips: ["~nec"], admitted: true },
    {
      ownerShip: "~nec",
      pauseAt: "ingress",
      latePolicy: false,
      lateAllowedShips: [],
      admitted: true,
    },
    { policy: undefined, participate: true, pauseAt: "ingress", latePolicy: true },
    { pauseAt: "summary", latePolicy: true, summary: true, directReply: false },
    { pauseAt: "summary", latePolicy: false, summary: true, directReply: true },
    { parentId: "../../settings" },
  ])("applies ownership and authorization for %j", async (scenario) => {
    const row = { policy: false, rootAuthor: "~zod", admitted: false, ...scenario };
    const channelNest = "chat/~host/general";
    const parentId = row.parentId ?? "1234";
    const botShip = "~zod";
    const rootPath = `/channels/v4/${channelNest}/posts/post/id/1.234.json`;
    const paused = createDeferred<void>();
    const resume = createDeferred<void>();
    configureTlon({
      ownerShip: row.ownerShip,
      groupChannels: [channelNest],
      requireMentionInBotThreads: row.policy,
      authorization: {
        channelRules: {
          [channelNest]: {
            mode: row.restricted ? "restricted" : "open",
            allowedShips: row.allowedShips,
            requireMentionInBotThreads: row.channelPolicy,
          },
        },
      },
    });
    settingsManagerMock.load.mockResolvedValueOnce(
      row.settingsRule ? { channelRules: { [channelNest]: row.settingsRule } } : {},
    );
    sseClientMock.scry.mockImplementation(async (path) => {
      if (row.pauseAt === "summary" && path.endsWith("/posts/newest/50/outline.json")) {
        paused.resolve();
        await resume.promise;
        return [];
      }
      if (row.historyMention && path.endsWith("/replies/newest/20.json")) {
        return [{ memo: { author: "~nec", content: [{ inline: ["~zod earlier message"] }] } }];
      }
      if (path !== rootPath) {
        return {};
      }
      if (row.lookupFails) {
        throw new Error("post unavailable");
      }
      if (row.revokeDuringLookup) {
        settingsManagerMock.startSubscription.mock.calls[0]?.[0]({
          channelRules: { [channelNest]: { mode: "restricted", allowedShips: [] } },
        });
      }
      return {
        essay: { author: row.rootAuthor },
        seal: row.sealId === null ? undefined : { id: row.sealId ?? "1.234" },
      };
    });

    const replyEvent = (text: string) => ({
      nest: channelNest,
      response: {
        post: {
          id: parentId,
          "r-post": {
            ...(row.parallelPost
              ? { set: { essay: messageEssay("~bus", "parent essay"), seal: { parent: "9999" } } }
              : {}),
            reply: {
              id: row.rawReplyId ?? "5678",
              "r-reply": {
                set: { memo: messageEssay("~nec", text), seal: { "parent-id": parentId } },
              },
            },
          },
        },
      },
    });
    await runMonitor(async () => {
      const subscription = getSubscription("channels");
      if (row.participate) {
        await subscription.event(replyEvent(`${botShip} hello`));
        const delivery = inboundRuntimeMock.dispatch.mock.calls[0]?.[0].delivery;
        expect(delivery).toBeDefined();
        const reply = { text: "hello back" };
        const result = await delivery.deliver(reply);
        delivery.onDelivered(reply, {}, result);
        inboundRuntimeMock.dispatch.mockClear();
      }
      if (row.pauseAt === "ingress") {
        const resolveStable = inboundRuntimeMock.resolveStable.getMockImplementation();
        if (!resolveStable) {
          throw new Error("expected ingress resolver");
        }
        inboundRuntimeMock.resolveStable.mockImplementationOnce(async (params) => {
          const access = await resolveStable(params);
          paused.resolve();
          await resume.promise;
          return access;
        });
      }
      const followupText = row.summary ? "summarize this channel" : "follow up without a mention";
      const handling = subscription.event(
        replyEvent(row.mentioned ? `${botShip} ${followupText}` : followupText),
      );
      if (row.pauseAt) {
        await paused.promise;
        expect(inboundRuntimeMock.dispatch).not.toHaveBeenCalled();
        settingsManagerMock.startSubscription.mock.calls[0]?.[0]({
          channelRules: {
            [channelNest]: {
              mode: row.lateAllowedShips === undefined ? "open" : "restricted",
              allowedShips: row.lateAllowedShips,
              requireMentionInBotThreads: row.latePolicy,
            },
          },
        });
        resume.resolve();
      }
      await handling;

      expect(inboundRuntimeMock.dispatch).toHaveBeenCalledTimes(row.admitted ? 1 : 0);
      if (row.rawReplyId) {
        expect(inboundRuntimeMock.buildContext).toHaveBeenCalledWith(
          expect.objectContaining({
            messageId: row.rawReplyId,
            conversation: expect.objectContaining({ id: channelNest, threadId: "1234" }),
            reply: expect.objectContaining({
              replyToId: "1234",
              messageThreadId: "1234",
              threadParentId: channelNest,
            }),
            extra: expect.objectContaining({
              ReplyThreading: { implicitCurrentMessage: "deny" },
            }),
          }),
        );
      }
      if (row.summary) {
        const replies = sseClientMock.poke.mock.calls.filter(
          ([value]) => value.mark === "channel-action-1",
        );
        expect(replies).toHaveLength(row.directReply ? 1 : 0);
        if (row.directReply) {
          expect(replies[0]?.[0]).toMatchObject({
            json: { channel: { nest: channelNest, action: { post: { reply: { id: "1.234" } } } } },
          });
        }
      }
      const shouldReadRoot =
        (row.policy !== undefined ||
          row.channelPolicy !== undefined ||
          row.latePolicy !== undefined) &&
        !row.mentioned &&
        !row.parentId;
      const rootLookups = sseClientMock.scry.mock.calls.filter(
        ([path]) => path.includes("/posts/post/id/") && !path.includes("/replies/"),
      );
      expect(rootLookups).toEqual(shouldReadRoot ? [[rootPath]] : []);
    });
  });
});
it("applies explicit and automatic citation scopes", async () => {
  const nest = "chat/~zod/citations";
  const settingsNest = "chat/~zod/announcements";
  for (const auto of [false, true]) {
    const cases: readonly CitationCase[] = auto
      ? [
          ["channels", "~bus", "diary/~private/notes", true, true],
          ["channels", "~bus", "heap/~private/gallery", true, true],
        ]
      : [
          ["chat", "~nec", nest, false, false],
          ["channels", "~nec", nest, false, false],
          ["channels", "~bus", nest, true, true],
          ["channels", "~bus", settingsNest, true, true],
          ["chat", "~bus", "chat/~zod/new", true, true],
          ["channels", "~bus", "chat/~private/leadership", true, false],
          ["channels", "~bus", "diary/~private/notes", true, false],
          ["chat", "~bus", nest, true, true],
          ["chat", "~bus", "chat/~private/leadership", true, false],
        ];
    settingsManagerMock.load.mockResolvedValueOnce(auto ? {} : { groupChannels: [settingsNest] });
    configureTlon({
      autoDiscoverChannels: auto,
      autoAcceptGroupInvites: true,
      dmAllowlist: ["~bus"],
      defaultAuthorizedShips: ["~bus"],
      groupChannels: [nest],
    });
    await runMonitor(async () => {
      if (!auto) {
        await getSubscription("groups", "/groups/ui").event({ channels: { "chat/~zod/new": {} } });
      }
      for (const row of cases) {
        await checkCitationCase(nest, row);
      }
      const update = auto ? { autoDiscoverChannels: false } : { groupChannels: [] };
      sseClientMock.poke.mockImplementationOnce(async () => {
        settingsManagerMock.startSubscription.mock.calls.at(-1)?.[0](update);
      });
      await getSubscription("groups", "/groups/ui").event({ channels: { "chat/~zod/race": {} } });
      const revoked = auto ? "diary/~private/notes" : settingsNest;
      await checkCitationCase(nest, ["chat", "~bus", revoked, true, false]);
    });
  }
});
it("keeps non-owner citations to their source channel when cross-channel citations are off", async () => {
  const nest = "chat/~zod/citations";
  const listed = "chat/~zod/announcements";
  for (const auto of [false, true]) {
    configureTlon({
      autoDiscoverChannels: auto,
      crossChannelCitations: false,
      ownerShip: "~nec",
      dmAllowlist: ["~bus"],
      defaultAuthorizedShips: ["~bus"],
      groupChannels: [nest, listed],
    });
    await runMonitor(async () => {
      for (const row of [
        ["channels", "~bus", nest, true, true],
        ["channels", "~bus", listed, true, false],
        ["channels", "~bus", "diary/~private/notes", true, false],
        ["chat", "~bus", nest, true, false],
        ["chat", "~nec", "diary/~private/notes", true, true],
      ] as const) {
        await checkCitationCase(nest, row);
      }
    });
  }
});
const ownerNotices = () =>
  JSON.stringify(
    sseClientMock.poke.mock.calls.filter(([payload]) => payload.mark === "chat-dm-action"),
  );
const ownerReply = (id: string, text: string) =>
  getSubscription("chat").event({
    whom: "~nec",
    id,
    response: { add: { essay: messageEssay("~nec", text) } },
  });
it("does not guess which restricted channel mention a bare approval targets", async () => {
  const nest = "chat/~host/general";
  configureTlon({ ownerShip: "~nec", groupChannels: [nest] });
  const channelRuleWrites = () =>
    sseClientMock.poke.mock.calls
      .map(([payload]) => payload.json?.["put-entry"])
      .filter((entry) => entry?.["entry-key"] === "channelRules");
  await runMonitor(async () => {
    const subscription = getSubscription("channels");
    await subscription.event({
      nest,
      response: {
        post: { id: "mention-bus", "r-post": { set: { essay: messageEssay("~bus", "~zod hi") } } },
      },
    });
    await subscription.event({
      nest,
      response: {
        post: {
          id: "mention-sampel",
          "r-post": { set: { essay: messageEssay("~sampel", "~zod hello") } },
        },
      },
    });
    const approvalIds = [...new Set(ownerNotices().match(/channel-\d+-[a-f0-9]+/g) ?? [])];
    expect(approvalIds).toHaveLength(2);
    await ownerReply("bare-approve", "approve");
    expect(ownerNotices()).toContain("Multiple approvals are pending");
    expect(channelRuleWrites()).toEqual([]);
    expect(inboundRuntimeMock.dispatch).not.toHaveBeenCalled();
    await ownerReply("explicit-approve", `approve ${approvalIds[0]}`);
    expect(channelRuleWrites()).toHaveLength(1);
    expect(JSON.parse(String(channelRuleWrites()[0]?.value))).toEqual({
      [nest]: { mode: "restricted", allowedShips: ["~bus"] },
    });
  });
});
it("does not guess which queued group invite a bare approval targets", async () => {
  configureTlon({ ownerShip: "~nec" });
  const groupJoins = () =>
    sseClientMock.poke.mock.calls
      .map(([payload]) => payload)
      .filter((payload) => payload.mark === "group-join");
  await runMonitor(async () => {
    await getSubscription("groups", "/v1/foreigns").event({
      "~bus/club": { invites: [{ valid: true, from: "~bus" }] },
      "~sampel/club": { invites: [{ valid: true, from: "~sampel" }] },
    });
    const approvalIds = [...new Set(ownerNotices().match(/group-\d+-[a-f0-9]+/g) ?? [])];
    expect(approvalIds).toHaveLength(2);

    await ownerReply("bare-approve", "approve");
    expect(ownerNotices()).toContain("Multiple approvals are pending");
    expect(groupJoins()).toEqual([]);

    await ownerReply("explicit-approve", `approve ${approvalIds[0]}`);
    expect(groupJoins().map((payload) => payload.json)).toEqual([
      { flag: "~bus/club", "join-all": true },
    ]);
  });
});

it("retires terminal group invites without forgetting unrelated foreigns deltas", async () => {
  configureTlon({
    autoAcceptGroupInvites: true,
    groupInviteAllowlist: ["~bus"],
  });
  await runMonitor(async () => {
    const subscription = getSubscription("groups", "/v1/foreigns");
    sseClientMock.poke.mockClear();
    const active = { invites: [{ valid: true, from: "~bus" }] };
    const unrelated = { "~bus/unrelated": active };
    await subscription.event(unrelated);
    const expectedJoins = ["~bus/unrelated"];
    for (const [state, terminal] of [
      ["revoked", { invites: [{ valid: false, from: "~bus" }] }],
      ["removed", { invites: [] }],
      ["done", { ...active, progress: "done" }],
    ] as const) {
      const groupFlag = `~bus/${state}`;
      const invite = { [groupFlag]: active };
      await subscription.event(invite);
      expectedJoins.push(groupFlag);
      await subscription.event(unrelated);
      await subscription.event(invite);
      await subscription.event({ [groupFlag]: terminal });
      await subscription.event(unrelated);
      await subscription.event(invite);
      expectedJoins.push(groupFlag);
      expect(sseClientMock.poke.mock.calls.map(([call]) => call.json.flag)).toEqual(expectedJoins);
    }
    await subscription.event({ "~nec/blocked": { invites: [{ valid: true, from: "~nec" }] } });
    expect(sseClientMock.poke.mock.calls).toEqual(
      expectedJoins.map((flag) => [
        { app: "groups", mark: "group-join", json: { flag, "join-all": true } },
      ]),
    );
  });
});
